#!/usr/bin/env python3
"""Fetch one public test case from the test-data registry and verify its SHA-256 checksums (ANN-17).

    python scripts/fetch_test_data.py --list                      # cases, licence, demo-OK flag, size
    python scripts/fetch_test_data.py CASE_ID OUT_DIR             # download + verify one case
    python scripts/fetch_test_data.py CASE_ID OUT_DIR --check     # ... and scan DICOM headers for PHI
    python scripts/fetch_test_data.py --check PATH                # PHI scan only (file, directory or .zip)

The registry is ``docs/ct_platform/test_data_registry.json`` (human-readable table:
``docs/ct_platform/TEST_DATA_REGISTRY.md``). Each case names one source:

* ``http``        - one file at a URL;
* ``zip_member``  - one member of a large remote ZIP (e.g. the TotalSegmentator archive on Zenodo), read with HTTP
                    range requests (``HttpRangeFile`` from ``scripts/ctmesh_fetch_totalseg.py``) so only that
                    member's bytes are transferred;
* ``zip_members`` - every member under one or more folder prefixes of a remote ZIP (e.g. a DICOM series inside a
                    Zenodo archive), also read with HTTP range requests; files keep their path below the prefix's
                    parent folder;
* ``zip_series``  - a URL that returns a ZIP of a DICOM series (TCIA NBIA ``getImage``). The archive itself is
                    generated on request and not byte-stable, so the checksum is over the *contents*.

Single-file cases are verified by SHA-256 and size per file (``files``). Multi-file cases (``zip_members``,
``zip_series``) are verified by ``content_sha256`` - every file's SHA-256, sorted, joined with newlines, hashed
again - plus ``file_count``.

Files are written to a ``.part`` name and renamed only after the checksum matches; a mismatch deletes the
download and exits with status 2. Cases in the registry's ``pending`` list (licence or checksum not verified)
are refused unless ``--allow-unverified`` is given; that mode downloads and prints the computed checksums but
verifies nothing. ``--print-checksums`` prints the computed checksums of a verified case as JSON (curation aid).

Exit status: 0 ok, 1 usage/lookup/network error, 2 checksum mismatch, 3 PHI findings.
Research and test use only, not for diagnosis or surgical planning.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import struct
import sys
import urllib.error
import urllib.request
import zipfile
import zlib
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
REGISTRY = HERE.parent / "docs" / "ct_platform" / "test_data_registry.json"
USER_AGENT = "emgmirror-test-data-fetch/1.0"
CHUNK = 1 << 20

sys.path.insert(0, str(HERE))
from ctmesh_fetch_totalseg import HttpRangeFile  # noqa: E402  (shared range-read implementation)


class FetchError(RuntimeError):
    """A download or lookup failed (exit status 1)."""


class ChecksumMismatch(RuntimeError):
    """Downloaded bytes do not match the registry (exit status 2)."""


# --------------------------------------------------------------------------------------------- registry


def load_registry(path: Path = REGISTRY) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def find_case(reg: dict, case_id: str) -> tuple[dict, bool]:
    """Return (case, verified). ``verified`` is False for an entry of the ``pending`` list."""
    for c in reg.get("cases", []):
        if c["id"] == case_id:
            return c, True
    for c in reg.get("pending", []):
        if c["id"] == case_id:
            return c, False
    known = [c["id"] for c in reg.get("cases", [])] + [c["id"] for c in reg.get("pending", [])]
    raise FetchError(f"unknown case id {case_id!r}; known: {', '.join(known)}")


def content_digest(file_digests: list[str]) -> str:
    """Order-independent digest of a set of files: SHA-256 over their sorted hex SHA-256s, one per line."""
    return hashlib.sha256("\n".join(sorted(file_digests)).encode()).hexdigest()


# --------------------------------------------------------------------------------------------- transport


def _open(url: str, timeout: float = 120, headers: dict | None = None):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        raise FetchError(f"HTTP {e.code} from {url}: {e.reason}") from e
    except (urllib.error.URLError, OSError) as e:
        raise FetchError(f"cannot reach {url}: {getattr(e, 'reason', e)}") from e


def _stream_to(src, dst: Path) -> tuple[str, int]:
    h, n = hashlib.sha256(), 0
    with open(dst, "wb") as out:
        while True:
            b = src.read(CHUNK)
            if not b:
                break
            h.update(b)
            out.write(b)
            n += len(b)
    return h.hexdigest(), n


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def _verify_file(name: str, digest: str, size: int, want: dict | None) -> None:
    if want is None:
        return
    if want.get("size") is not None and size != want["size"]:
        raise ChecksumMismatch(f"{name}: size {size} != registry {want['size']}")
    if digest != want["sha256"]:
        raise ChecksumMismatch(f"{name}: sha256 {digest} != registry {want['sha256']}")


def _urls(src: dict) -> list[str]:
    return [src["url"], *src.get("mirrors", [])]


def _try_urls(src: dict, fn):
    errors = []
    for url in _urls(src):
        try:
            result = fn(url)
            print("fetched from", url, file=sys.stderr)
            return result
        except FetchError as e:
            errors.append(str(e))
            print("warning:", e, file=sys.stderr)
    raise FetchError("all sources failed: " + " | ".join(errors))


def fetch_http(src: dict, out: Path, files: list[dict] | None) -> list[dict]:
    name = src["filename"]
    want = files[0] if files else None
    part = out / (name + ".part")

    def go(url):
        with _open(url) as r:
            return _stream_to(r, part)

    try:
        digest, size = _try_urls(src, go)
        _verify_file(name, digest, size, want)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    os.replace(part, out / name)
    return [{"name": name, "sha256": digest, "size": size}]


def _open_remote_zip(url: str) -> tuple[HttpRangeFile, zipfile.ZipFile]:
    """Open a remote ZIP over HTTP range requests; any failure (including a server that ignores ``Range``) is a
    FetchError."""
    try:
        rf = HttpRangeFile(url)
        return rf, zipfile.ZipFile(rf)
    except urllib.error.HTTPError as e:
        raise FetchError(f"cannot open remote zip {url}: HTTP {e.code} {e.reason}") from e
    except (AttributeError, IndexError, KeyError, TypeError, ValueError) as e:
        raise FetchError(f"cannot open remote zip {url}: server did not answer the range request ({e!r})") from e
    except (urllib.error.URLError, OSError, zipfile.BadZipFile) as e:
        raise FetchError(f"cannot open remote zip {url}: {e}") from e


def remote_member_span(url: str, member: str) -> tuple[zipfile.ZipInfo, int]:
    """Locate one member of a remote ZIP: (its ZipInfo, absolute offset of its compressed data).

    Only the central directory and the member's local header are read (a few small range requests).
    """
    rf, z = _open_remote_zip(url)
    try:
        info = z.getinfo(member)
    except KeyError as e:
        raise FetchError(f"member {member!r} not in {url}") from e
    try:
        rf.seek(info.header_offset)
        hdr = rf.read(30)
    except (urllib.error.URLError, OSError) as e:
        raise FetchError(f"cannot read local header of {member!r} in {url}: {e}") from e
    if len(hdr) != 30 or hdr[:4] != b"PK\x03\x04":
        raise FetchError(f"bad local header for {member!r} in {url}")
    name_len, extra_len = struct.unpack("<HH", hdr[26:30])
    return info, info.header_offset + 30 + name_len + extra_len


def _stream_member(url: str, info: zipfile.ZipInfo, start: int, dst: Path) -> tuple[str, int]:
    """Fetch the member's compressed bytes in ONE range request, inflate while streaming, check CRC-32."""
    end = start + info.compress_size - 1
    req_headers = {"Range": f"bytes={start}-{end}"}
    if info.compress_type == zipfile.ZIP_DEFLATED:
        inflate = zlib.decompressobj(-15)
    elif info.compress_type == zipfile.ZIP_STORED:
        inflate = None
    else:
        raise FetchError(f"unsupported zip compression {info.compress_type} for {info.filename}")
    h, n, crc = hashlib.sha256(), 0, 0
    with _open(url, timeout=600, headers=req_headers) as r, open(dst, "wb") as out:
        if getattr(r, "status", 206) != 206:
            raise FetchError(f"{url} ignored the range request (HTTP {r.status})")
        while True:
            b = r.read(CHUNK)
            if not b:
                break
            if inflate is not None:
                b = inflate.decompress(b)
            h.update(b)
            crc = zlib.crc32(b, crc)
            out.write(b)
            n += len(b)
        if inflate is not None:
            tail = inflate.flush()
            h.update(tail)
            crc = zlib.crc32(tail, crc)
            out.write(tail)
            n += len(tail)
    if n != info.file_size or crc != info.CRC:
        raise FetchError(f"{info.filename}: truncated or corrupt transfer ({n} of {info.file_size} bytes, crc "
                         f"{crc:08x} vs {info.CRC:08x})")
    return h.hexdigest(), n


def fetch_zip_member(src: dict, out: Path, files: list[dict] | None) -> list[dict]:
    name = src["filename"]
    want = files[0] if files else None
    part = out / (name + ".part")

    def go(url):
        info, start = remote_member_span(url, src["member"])
        return _stream_member(url, info, start, part)

    try:
        digest, size = _try_urls(src, go)
        _verify_file(name, digest, size, want)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    os.replace(part, out / name)
    return [{"name": name, "sha256": digest, "size": size}]


def fetch_zip_series(src: dict, out: Path, case: dict | None) -> dict:
    """Download a series ZIP, extract its files into OUT/<dirname>, verify the content digest and count."""
    dest = out / src["dirname"]
    part = out / (src["dirname"] + ".part")
    tmpzip = out / (src["dirname"] + ".zip.part")
    shutil.rmtree(part, ignore_errors=True)
    try:
        def go(url):
            with _open(url, timeout=600) as r:
                return _stream_to(r, tmpzip)

        _try_urls(src, go)
        digests, total = [], 0
        try:
            z = zipfile.ZipFile(tmpzip)
        except zipfile.BadZipFile as e:
            raise FetchError(f"source did not return a zip archive: {e}") from e
        with z:
            part.mkdir(parents=True)
            for info in z.infolist():
                if info.is_dir():
                    continue
                base = Path(info.filename).name
                if not base or base.startswith(".") or base in ("LICENSE", "LICENSE.txt"):
                    continue
                data = z.read(info)
                d = hashlib.sha256(data).hexdigest()
                digests.append(d)
                total += len(data)
                # name by digest prefix: stable and collision-free whatever the server called the file
                (part / f"{d[:16]}.dcm").write_bytes(data)
        got = {"content_sha256": content_digest(digests), "file_count": len(digests), "size": total}
        _verify_content(src["dirname"], got, case)
    except BaseException:
        shutil.rmtree(part, ignore_errors=True)
        raise
    finally:
        tmpzip.unlink(missing_ok=True)
    shutil.rmtree(dest, ignore_errors=True)
    os.replace(part, dest)
    return got


def _verify_content(name: str, got: dict, case: dict | None) -> None:
    if case is None:
        return
    if got["file_count"] != case["file_count"]:
        raise ChecksumMismatch(f"{name}: {got['file_count']} files != registry {case['file_count']}")
    if got["content_sha256"] != case["content_sha256"]:
        raise ChecksumMismatch(f"{name}: content sha256 {got['content_sha256']} != registry {case['content_sha256']}")


def _safe_relpath(member: str, prefix: str) -> PurePosixPath:
    """Path of ``member`` below the parent folder of ``prefix``; refuses absolute paths and ``..``."""
    parent = str(PurePosixPath(prefix.rstrip("/")).parent)
    rel = PurePosixPath(member[len(parent) + 1:] if parent not in ("", ".") else member)
    if rel.is_absolute() or ".." in rel.parts or not rel.parts:
        raise FetchError(f"refusing unsafe zip member path {member!r}")
    return rel


def fetch_zip_members(src: dict, out: Path, case: dict | None) -> dict:
    """Fetch every file under ``src['prefixes']`` of a remote ZIP into OUT/<dirname> (range reads)."""
    dest = out / src["dirname"]
    part = out / (src["dirname"] + ".part")
    shutil.rmtree(part, ignore_errors=True)

    def go(url):
        _, z = _open_remote_zip(url)
        members = [i for i in z.infolist() if not i.is_dir()
                   and any(i.filename.startswith(p) for p in src["prefixes"])]
        if not members:
            raise FetchError(f"no members under {src['prefixes']} in {url}")
        shutil.rmtree(part, ignore_errors=True)
        digests, total = [], 0
        for info in members:
            prefix = next(p for p in src["prefixes"] if info.filename.startswith(p))
            dst = part / _safe_relpath(info.filename, prefix)
            dst.parent.mkdir(parents=True, exist_ok=True)
            try:
                with z.open(info) as r:  # zipfile checks the CRC-32 at end of stream
                    d, n = _stream_to(r, dst)
            except (urllib.error.URLError, OSError, zipfile.BadZipFile) as e:
                raise FetchError(f"{info.filename}: transfer failed: {e}") from e
            digests.append(d)
            total += n
        return {"content_sha256": content_digest(digests), "file_count": len(digests), "size": total}

    try:
        got = _try_urls(src, go)
        _verify_content(src["dirname"], got, case)
    except BaseException:
        shutil.rmtree(part, ignore_errors=True)
        raise
    shutil.rmtree(dest, ignore_errors=True)
    os.replace(part, dest)
    return got


def fetch_case(case: dict, out: Path, verify: bool = True) -> dict:
    """Download one case into ``out``; returns the computed checksums. Raises ChecksumMismatch/FetchError."""
    out.mkdir(parents=True, exist_ok=True)
    src = case["source"]
    kind = src["kind"]
    if kind == "http":
        return {"files": fetch_http(src, out, case.get("files") if verify else None)}
    if kind == "zip_member":
        return {"files": fetch_zip_member(src, out, case.get("files") if verify else None)}
    if kind == "zip_members":
        return fetch_zip_members(src, out, case if verify else None)
    if kind == "zip_series":
        return fetch_zip_series(src, out, case if verify else None)
    raise FetchError(f"unknown source kind {kind!r}")


# --------------------------------------------------------------------------------------------- PHI check

# Header attributes that identify a person or a site. A non-empty value that does not look anonymised is a
# finding. Dates other than the birth date are not listed: de-identified collections (TCIA) keep shifted dates.
PHI_TAGS = (
    "PatientName", "PatientID", "PatientBirthDate", "PatientBirthTime", "PatientAddress",
    "PatientTelephoneNumbers", "PatientMotherBirthName", "OtherPatientIDs", "OtherPatientNames",
    "MilitaryRank", "MedicalRecordLocator", "InstitutionName", "InstitutionAddress",
    "InstitutionalDepartmentName", "ReferringPhysicianName", "ReferringPhysicianAddress",
    "ReferringPhysicianTelephoneNumbers", "PerformingPhysicianName", "NameOfPhysiciansReadingStudy",
    "PhysiciansOfRecord", "OperatorsName", "RequestingPhysician", "AccessionNumber",
)
ANONYMISED = re.compile(
    r"^\s*$|anon|de-?ident|removed|redacted|synthetic|phantom"
    r"|^\W*(unknown|none|n/?a|null|x+|0+|\*+|patient|test)\W*$"
    r"|^(1900|0000|1800)0101$",  # placeholder birth dates written by de-identification tools
    re.I)


def _iter_dicom_blobs(path: Path):
    """Yield (display_name, bytes) for every file under ``path`` (a file, a directory or a .zip)."""
    path = Path(path)
    if path.is_dir():
        for p in sorted(path.rglob("*")):
            if p.is_file():
                yield from _iter_dicom_blobs(p)
    elif zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                if not info.is_dir():
                    yield f"{path}!{info.filename}", z.read(info)
    else:
        yield str(path), path.read_bytes()


def check_phi(path: Path, pseudonym_regex: str | None = None, accept: dict | None = None) -> dict:
    """Scan DICOM headers under ``path`` for identifying values. Non-DICOM files are counted and skipped.

    ``pseudonym_regex``: values of PatientName/PatientID/OtherPatientIDs that fully match it are accepted as
    the dataset's own pseudonyms (e.g. ``STS_\\d{3}`` for TCIA Soft-tissue-Sarcoma).
    ``accept``: ``{tag: regex}`` for replacement values a de-identification tool wrote into other tags (e.g. a
    hashed AccessionNumber); only a full match on that one tag is accepted. Each use must be justified in the
    registry (``phi_notes``).
    """
    import pydicom
    from pydicom.multival import MultiValue

    pseudo = re.compile(pseudonym_regex) if pseudonym_regex else None
    accepted = {tag: re.compile(rx) for tag, rx in (accept or {}).items()}
    findings, scanned, skipped = [], 0, 0
    for name, blob in _iter_dicom_blobs(path):
        try:
            ds = pydicom.dcmread(io.BytesIO(blob), stop_before_pixels=True)
        except Exception:  # noqa: BLE001 - InvalidDicomError or anything unreadable is "not DICOM"
            skipped += 1
            continue
        if "SOPClassUID" not in ds and "PatientName" not in ds and "Modality" not in ds:
            skipped += 1
            continue
        scanned += 1
        for tag in PHI_TAGS:
            if tag not in ds:
                continue
            v = ds.get(tag)
            text = "\\".join(map(str, v)) if isinstance(v, (list, tuple, MultiValue)) else str(v)
            if ANONYMISED.search(text):
                continue
            if pseudo and tag in ("PatientName", "PatientID", "OtherPatientIDs") and pseudo.fullmatch(text):
                continue
            if tag in accepted and accepted[tag].fullmatch(text):
                continue
            findings.append({"file": name, "tag": tag, "value": text})
        if str(ds.get("BurnedInAnnotation", "")).upper() == "YES":
            findings.append({"file": name, "tag": "BurnedInAnnotation", "value": "YES"})
        if str(ds.get("PatientIdentityRemoved", "")).upper() not in ("", "YES"):
            findings.append({"file": name, "tag": "PatientIdentityRemoved",
                             "value": str(ds.get("PatientIdentityRemoved"))})
    return {"dicom_files": scanned, "non_dicom_files": skipped, "findings": findings}


def print_phi_report(rep: dict, limit: int = 20) -> None:
    print(f"PHI check: {rep['dicom_files']} DICOM file(s) scanned, {rep['non_dicom_files']} non-DICOM skipped, "
          f"{len(rep['findings'])} finding(s)")
    by_tag: dict[str, set] = {}
    for f in rep["findings"]:
        by_tag.setdefault(f["tag"], set()).add(f["value"])
    for tag, vals in sorted(by_tag.items()):
        shown = sorted(vals)[:3]
        print(f"  {tag}: {len(vals)} distinct value(s), e.g. {shown}")
    for f in rep["findings"][:limit]:
        print(f"    {f['file']}: {f['tag']}={f['value']!r}")


# --------------------------------------------------------------------------------------------- CLI


def _fmt_size(n) -> str:
    if not n:
        return "?"
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024


def cmd_list(reg: dict) -> None:
    w = max([len(c["id"]) for c in reg["cases"]] + [4])
    print(f"{'case':{w}} {'mod':4} {'licence':22} {'demo':5} {'size':>9}  region")
    for c in reg["cases"]:
        size = c.get("size") or sum(f.get("size", 0) for f in c.get("files", []))
        lic = c["licence"]["name"]
        lic = lic if len(lic) <= 22 else lic[:21] + "~"
        print(f"{c['id']:{w}} {c['modality']:4} {lic:22} "
              f"{'yes' if c['allowed_use']['commercial_demo'] else 'NO':5} {_fmt_size(size):>9}  {c['body_region']}")
    if reg.get("pending"):
        print("\npending (not usable: licence or checksum not verified; fetch needs --allow-unverified):")
        for c in reg["pending"]:
            print(f"  {c['id']:32} {c['modality']:5} {c.get('reason', '')[:90]}")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("case", nargs="?", help="case id (see --list), or a path with --check alone")
    ap.add_argument("out", nargs="?", type=Path, help="output directory")
    ap.add_argument("--list", action="store_true", help="list registry cases")
    ap.add_argument("--check", action="store_true", help="scan DICOM headers for PHI (after fetch, or on a path)")
    ap.add_argument("--registry", type=Path, default=REGISTRY)
    ap.add_argument("--allow-unverified", action="store_true",
                    help="allow fetching a pending case (no checksum verification)")
    ap.add_argument("--print-checksums", action="store_true", help="print computed checksums as JSON")
    a = ap.parse_args(argv)

    try:
        if a.check and a.case and a.out is None and not a.list:
            target = Path(a.case)
            if not target.exists():
                raise FetchError(f"--check: no such path {target}")
            rep = check_phi(target)
            print_phi_report(rep)
            return 3 if rep["findings"] else 0

        reg = load_registry(a.registry)
        if a.list:
            cmd_list(reg)
            return 0
        if not a.case or a.out is None:
            ap.error("give CASE_ID OUT_DIR, or --list, or --check PATH")
        case, verified = find_case(reg, a.case)
        if not verified and not a.allow_unverified:
            raise FetchError(f"{a.case} is pending ({case.get('reason', 'not verified')}); "
                             "pass --allow-unverified to download it without checksum verification")
        out = a.out / case["id"]
        got = fetch_case(case, out, verify=verified)
        status = "verified" if verified else "NOT verified (pending case)"
        print(f"ok {case['id']} -> {out} (sha256 {status})")
        if a.print_checksums or not verified:
            print(json.dumps(got, indent=2))
        (out / "SOURCE.txt").write_text(
            f"{case.get('dataset', '')}\ncase {case['id']}\nlicence: {case['licence']['name']} "
            f"{case['licence'].get('url', '')}\nattribution: {case.get('attribution', '')}\n"
            f"registry: docs/ct_platform/TEST_DATA_REGISTRY.md\n", encoding="utf-8")
        if a.check:
            rep = check_phi(out, case.get("phi_pseudonym_regex"), case.get("phi_accept"))
            print_phi_report(rep)
            if rep["findings"]:
                return 3
        return 0
    except ChecksumMismatch as e:
        print("checksum mismatch:", e, file=sys.stderr)
        return 2
    except FetchError as e:
        print("error:", e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
