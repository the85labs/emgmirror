"""Public test-data registry and its fetch script (ANN-17), without network access.

* the registry schema: every usable case has a verified licence (record URL + date), a demo-OK flag and a
  checksum; the human-readable table lists every case;
* ``scripts/fetch_test_data.py`` against a local HTTP server that supports range requests: whole files, one
  member of a ZIP (range reads: far fewer bytes than the archive), a folder of a ZIP, a series ZIP; a checksum
  mismatch fails with status 2 and leaves no file behind;
* the ``--check`` PHI scan on the synthetic CT series (clean) and on copies with injected fake PHI.
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import re
import threading
import zipfile
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pydicom
import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


fetch = _load("fetch_test_data")
synth = _load("make_synthetic_dicom")

REGISTRY = fetch.load_registry()
DOC = (ROOT / "docs" / "ct_platform" / "TEST_DATA_REGISTRY.md").read_text(encoding="utf-8")
HEX64 = re.compile(r"^[0-9a-f]{64}$")


# ------------------------------------------------------------------------------------------- registry schema


def test_registry_meets_the_minimum_case_mix():
    by_mod = {}
    for c in REGISTRY["cases"]:
        by_mod.setdefault(c["modality"], []).append(c)
    assert len(by_mod.get("CT", [])) >= 3
    assert len(by_mod.get("MR", [])) >= 2
    assert len(by_mod.get("XR", [])) >= 3
    regions = " ".join(c["body_region"] for c in by_mod["XR"])
    for region in ("knee", "hand", "chest"):
        assert region in regions
    ct_regions = " ".join(c["body_region"] for c in by_mod["CT"])
    for region in ("whole body", "upper limb", "lower limb"):
        assert region in ct_regions


def test_case_ids_are_unique_and_safe():
    ids = [c["id"] for c in REGISTRY["cases"] + REGISTRY.get("pending", [])]
    assert len(ids) == len(set(ids))
    for i in ids:
        assert re.fullmatch(r"[a-z0-9][a-z0-9-]+", i), i


@pytest.mark.parametrize("case", REGISTRY["cases"], ids=lambda c: c["id"])
def test_every_case_has_licence_demo_flag_and_checksum(case):
    lic = case["licence"]
    assert lic["name"] and lic["url"].startswith("https://")
    assert lic["verified_from"].startswith("https://")
    verified = date.fromisoformat(lic["verified_on"])
    assert date(2026, 1, 1) <= verified <= date.today()
    assert lic["evidence"]
    use = case["allowed_use"]
    assert isinstance(use["commercial_demo"], bool)
    assert isinstance(use["research"], bool)
    if not use["commercial_demo"]:
        assert use["notes"], "a case excluded from the demo must say why"
    assert case["modality"] in ("CT", "MR", "XR")
    assert case["body_region"] and case["dataset"] and case["attribution"]
    assert case["fetch"] == f"python scripts/fetch_test_data.py {case['id']} OUT_DIR"
    assert date.fromisoformat(case["downloaded_on"])
    assert case["dimensions"] and "spacing_mm" in case
    kind = case["source"]["kind"]
    assert kind in ("http", "zip_member", "zip_members", "zip_series")
    assert case["source"]["url"].startswith("https://")
    if kind in ("http", "zip_member"):
        assert len(case["files"]) == 1
        f = case["files"][0]
        assert HEX64.match(f["sha256"]) and f["size"] > 0
        assert f["name"] == case["source"]["filename"]
    else:
        assert HEX64.match(case["content_sha256"]) and case["file_count"] > 0 and case["size"] > 0


def test_noncommercial_licences_are_never_demo_ok():
    for c in REGISTRY["cases"]:
        if "NC" in c["licence"]["name"].upper().replace("-", " ").split() or "-NC" in c["licence"]["name"].upper():
            assert c["allowed_use"]["commercial_demo"] is False, c["id"]


def test_pending_cases_say_why():
    for c in REGISTRY.get("pending", []):
        assert c["reason"], c["id"]


def test_markdown_table_lists_every_case_with_its_demo_flag():
    for c in REGISTRY["cases"]:
        row = next((ln for ln in DOC.splitlines() if ln.startswith("|") and f"`{c['id']}`" in ln), None)
        assert row, f"{c['id']} missing from TEST_DATA_REGISTRY.md"
        assert ("yes" if c["allowed_use"]["commercial_demo"] else "NO") in row
        assert c["licence"]["verified_from"] in row


def test_synthetic_generators_exist():
    syn = REGISTRY["synthetic"]
    assert syn
    for s in syn:
        path = s["generator"].split("::")[0]
        assert (ROOT / path).is_file(), path
        if "::" in s["generator"]:
            assert f"def {s['generator'].split('::')[1]}(" in (ROOT / path).read_text(encoding="utf-8")


# ------------------------------------------------------------------------------------------- local server


class _Handler(BaseHTTPRequestHandler):
    root: Path
    ranges = True
    served: list  # (path, bytes sent)

    def log_message(self, *a):  # quiet
        pass

    def do_GET(self):
        p = self.root / self.path.lstrip("/").split("?")[0]
        if not p.is_file():
            self.send_error(404)
            return
        data = p.read_bytes()
        rng = self.headers.get("Range")
        if rng and self.ranges:
            lo, hi = rng.split("=")[1].split("-")
            lo, hi = int(lo), min(int(hi) if hi else len(data) - 1, len(data) - 1)
            body = data[lo:hi + 1]
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {lo}-{hi}/{len(data)}")
        else:
            body = data
            self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.served.append((self.path, len(body)))


@pytest.fixture
def server(tmp_path):
    root = tmp_path / "www"
    root.mkdir()
    handler = type("H", (_Handler,), {"root": root, "served": [], "ranges": True})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    yield root, f"http://127.0.0.1:{httpd.server_address[1]}", handler
    httpd.shutdown()


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _registry(tmp_path: Path, cases: list[dict], pending: list[dict] = ()) -> Path:
    p = tmp_path / "registry.json"
    p.write_text(json.dumps({"schema_version": 1, "cases": cases, "pending": list(pending)}), encoding="utf-8")
    return p


def _case(cid: str, source: dict, **extra) -> dict:
    return {"id": cid, "modality": "CT", "body_region": "test", "dataset": "test", "attribution": "test",
            "licence": {"name": "CC0-1.0", "url": "https://example.org"}, "allowed_use": {"commercial_demo": True},
            "source": source, **extra}


def _big_zip(path: Path) -> tuple[bytes, bytes]:
    """A ZIP with a large incompressible padding member, a deflated target and a stored target."""
    rnd = hashlib.sha256(b"seed").digest() * (3 * 1024 * 1024 // 32)  # 3 MB, poorly compressible
    deflated = b"volume-bytes " * 50_000
    stored = bytes(range(256)) * 400
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(zipfile.ZipInfo("ds/padding.bin"), rnd, compress_type=zipfile.ZIP_STORED)
        z.writestr("ds/s0001/ct.nii.gz", deflated, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("ds/s0001/raw.bin", stored, compress_type=zipfile.ZIP_STORED)
        z.writestr("ds/series/a.dcm", b"A" * 1000, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("ds/series/sub/b.dcm", b"B" * 2000, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("ds/masks/m1.png", b"M" * 10, compress_type=zipfile.ZIP_DEFLATED)
    return deflated, stored


def test_http_case_verified_and_written(server, tmp_path):
    root, base, _ = server
    payload = b"radiograph" * 1000
    (root / "img.jpg").write_bytes(payload)
    reg = _registry(tmp_path, [_case("x", {"kind": "http", "url": f"{base}/img.jpg", "filename": "img.jpg"},
                                     files=[{"name": "img.jpg", "sha256": _sha(payload), "size": len(payload)}])])
    out = tmp_path / "out"
    assert fetch.main(["x", str(out), "--registry", str(reg)]) == 0
    assert (out / "x" / "img.jpg").read_bytes() == payload
    assert not list((out / "x").glob("*.part"))
    assert "licence: CC0-1.0" in (out / "x" / "SOURCE.txt").read_text()


def test_checksum_mismatch_fails_with_status_2_and_leaves_nothing(server, tmp_path, capsys):
    root, base, _ = server
    (root / "img.jpg").write_bytes(b"tampered")
    reg = _registry(tmp_path, [_case("x", {"kind": "http", "url": f"{base}/img.jpg", "filename": "img.jpg"},
                                     files=[{"name": "img.jpg", "sha256": "0" * 64, "size": 8}])])
    out = tmp_path / "out"
    assert fetch.main(["x", str(out), "--registry", str(reg)]) == 2
    assert "checksum mismatch" in capsys.readouterr().err
    assert not list((out / "x").iterdir())


def test_size_mismatch_is_a_checksum_failure(server, tmp_path):
    root, base, _ = server
    data = b"abc"
    (root / "f").write_bytes(data)
    reg = _registry(tmp_path, [_case("x", {"kind": "http", "url": f"{base}/f", "filename": "f"},
                                     files=[{"name": "f", "sha256": _sha(data), "size": 4}])])
    assert fetch.main(["x", str(tmp_path / "o"), "--registry", str(reg)]) == 2


@pytest.mark.parametrize("member", ["ds/s0001/ct.nii.gz", "ds/s0001/raw.bin"])
def test_zip_member_uses_range_reads(server, tmp_path, member):
    root, base, handler = server
    deflated, stored = _big_zip(root / "big.zip")
    want = deflated if member.endswith(".gz") else stored
    reg = _registry(tmp_path, [_case("z", {"kind": "zip_member", "url": f"{base}/big.zip", "member": member,
                                           "filename": "out.bin"},
                                     files=[{"name": "out.bin", "sha256": _sha(want), "size": len(want)}])])
    out = tmp_path / "out"
    assert fetch.main(["z", str(out), "--registry", str(reg)]) == 0
    assert (out / "z" / "out.bin").read_bytes() == want
    zip_size = (root / "big.zip").stat().st_size
    sent = sum(n for _, n in handler.served)
    # central directory blocks + one range for the member; the 3 MB padding member is never transferred whole
    assert sent < zip_size, (sent, zip_size)


def test_zip_member_checksum_mismatch(server, tmp_path):
    root, base, _ = server
    _big_zip(root / "big.zip")
    reg = _registry(tmp_path, [_case("z", {"kind": "zip_member", "url": f"{base}/big.zip",
                                           "member": "ds/s0001/ct.nii.gz", "filename": "ct.nii.gz"},
                                     files=[{"name": "ct.nii.gz", "sha256": "f" * 64}])])
    assert fetch.main(["z", str(tmp_path / "o"), "--registry", str(reg)]) == 2
    assert not (tmp_path / "o" / "z" / "ct.nii.gz").exists()


def test_zip_member_missing_member_is_a_clear_error(server, tmp_path, capsys):
    root, base, _ = server
    _big_zip(root / "big.zip")
    reg = _registry(tmp_path, [_case("z", {"kind": "zip_member", "url": f"{base}/big.zip",
                                           "member": "ds/nope.nii.gz", "filename": "x"},
                                     files=[{"name": "x", "sha256": "f" * 64}])])
    assert fetch.main(["z", str(tmp_path / "o"), "--registry", str(reg)]) == 1
    assert "not in" in capsys.readouterr().err


def test_server_without_range_support_is_a_clear_error(server, tmp_path, capsys):
    root, base, handler = server
    handler.ranges = False
    _big_zip(root / "big.zip")
    reg = _registry(tmp_path, [_case("z", {"kind": "zip_member", "url": f"{base}/big.zip",
                                           "member": "ds/s0001/ct.nii.gz", "filename": "x"},
                                     files=[{"name": "x", "sha256": "f" * 64}])])
    assert fetch.main(["z", str(tmp_path / "o"), "--registry", str(reg)]) == 1
    assert "cannot open remote zip" in capsys.readouterr().err


def test_zip_members_folder_with_content_digest(server, tmp_path):
    root, base, _ = server
    _big_zip(root / "big.zip")
    files = [b"A" * 1000, b"B" * 2000, b"M" * 10]
    src = {"kind": "zip_members", "url": f"{base}/big.zip", "prefixes": ["ds/series/", "ds/masks/"],
           "dirname": "series"}
    good = _case("m", src, content_sha256=fetch.content_digest([_sha(b) for b in files]), file_count=3)
    reg = _registry(tmp_path, [good])
    out = tmp_path / "out"
    assert fetch.main(["m", str(out), "--registry", str(reg)]) == 0
    d = out / "m" / "series"
    assert (d / "series" / "sub" / "b.dcm").read_bytes() == b"B" * 2000
    assert (d / "masks" / "m1.png").exists()
    bad = _case("m", src, content_sha256=good["content_sha256"], file_count=4)
    assert fetch.main(["m", str(tmp_path / "o2"), "--registry", str(_registry(tmp_path, [bad]))]) == 2
    assert not (tmp_path / "o2" / "m" / "series").exists()


def test_unsafe_member_paths_are_refused():
    with pytest.raises(fetch.FetchError):
        fetch._safe_relpath("ds/series/../../etc/passwd", "ds/series/")
    assert str(fetch._safe_relpath("ds/series/a/b.dcm", "ds/series/")) == "series/a/b.dcm"


def test_zip_series_content_digest_is_order_and_name_independent(server, tmp_path):
    root, base, _ = server
    blobs = [b"one" * 10, b"two" * 20]
    with zipfile.ZipFile(root / "series.zip", "w") as z:
        z.writestr("2.dcm", blobs[1])
        z.writestr("1.dcm", blobs[0])
        z.writestr("LICENSE", b"license text is not part of the digest")
    src = {"kind": "zip_series", "url": f"{base}/series.zip?SeriesInstanceUID=1.2.3", "dirname": "s"}
    reg = _registry(tmp_path, [_case("s", src, content_sha256=fetch.content_digest([_sha(b) for b in blobs[::-1]]),
                                     file_count=2)])
    out = tmp_path / "out"
    assert fetch.main(["s", str(out), "--registry", str(reg)]) == 0
    assert len(list((out / "s" / "s").iterdir())) == 2
    assert not list((out / "s").glob("*.part"))


def test_mirror_is_used_when_the_primary_url_fails(server, tmp_path, capsys):
    root, base, _ = server
    (root / "f").write_bytes(b"data")
    src = {"kind": "http", "url": f"{base}/missing", "mirrors": [f"{base}/f"], "filename": "f"}
    reg = _registry(tmp_path, [_case("x", src, files=[{"name": "f", "sha256": _sha(b"data"), "size": 4}])])
    assert fetch.main(["x", str(tmp_path / "o"), "--registry", str(reg)]) == 0
    assert "HTTP 404" in capsys.readouterr().err


def test_network_errors_exit_1_with_message(tmp_path, capsys):
    src = {"kind": "http", "url": "http://127.0.0.1:9/nothing", "filename": "f"}
    reg = _registry(tmp_path, [_case("x", src, files=[{"name": "f", "sha256": "0" * 64}])])
    assert fetch.main(["x", str(tmp_path / "o"), "--registry", str(reg)]) == 1
    assert "all sources failed" in capsys.readouterr().err


def test_pending_case_refused_unless_allowed(server, tmp_path, capsys):
    root, base, _ = server
    (root / "f").write_bytes(b"data")
    pend = _case("p", {"kind": "http", "url": f"{base}/f", "filename": "f"}, reason="licence not verified")
    reg = _registry(tmp_path, [], [pend])
    assert fetch.main(["p", str(tmp_path / "o"), "--registry", str(reg)]) == 1
    assert "pending" in capsys.readouterr().err
    assert fetch.main(["p", str(tmp_path / "o"), "--registry", str(reg), "--allow-unverified"]) == 0
    printed = capsys.readouterr().out
    assert _sha(b"data") in printed and "NOT verified" in printed


def test_unknown_case_and_list(tmp_path, capsys):
    assert fetch.main(["no-such-case", str(tmp_path)]) == 1
    assert "unknown case id" in capsys.readouterr().err
    assert fetch.main(["--list"]) == 0
    out = capsys.readouterr().out
    for c in REGISTRY["cases"]:
        assert c["id"] in out
    if any(not c["allowed_use"]["commercial_demo"] for c in REGISTRY["cases"]):
        assert " NO " in out


# ------------------------------------------------------------------------------------------- PHI check


@pytest.fixture(scope="module")
def synthetic_zip(tmp_path_factory):
    out = tmp_path_factory.mktemp("syn") / "synthetic.zip"
    synth.write_series(out, slices=8, rows=16, cols=16)
    return out


def _inject(src_zip: Path, dst_dir: Path, **tags) -> Path:
    """Unpack the synthetic series and set ``tags`` on the first slice."""
    dst_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(src_zip) as z:
        names = sorted(n for n in z.namelist() if n.endswith(".dcm"))
        for i, n in enumerate(names):
            ds = pydicom.dcmread(io.BytesIO(z.read(n)))
            if i == 0:
                for k, v in tags.items():
                    setattr(ds, k, v)
            ds.save_as(dst_dir / Path(n).name, enforce_file_format=True)
    return dst_dir


def test_synthetic_series_is_clean(synthetic_zip, tmp_path):
    rep = fetch.check_phi(synthetic_zip)
    assert rep["dicom_files"] == 8 and rep["findings"] == []
    (tmp_path / "notes.txt").write_text("not dicom")
    rep = fetch.check_phi(_inject(synthetic_zip, tmp_path / "d"))
    assert rep["findings"] == [] and rep["dicom_files"] == 8


FAKE_PHI = {
    "PatientName": "ZZFAKE^PERSON",
    "PatientID": "MRN-123456",
    "PatientBirthDate": "19750412",
    "InstitutionName": "FAKE GENERAL HOSPITAL",
    "ReferringPhysicianName": "DOCTOR^FAKE",
    "AccessionNumber": "ACC998877",
    "OperatorsName": "TECH^FAKE",
    "OtherPatientIDs": "OTHER-1",
}


def test_injected_phi_is_reported_per_tag(synthetic_zip, tmp_path):
    rep = fetch.check_phi(_inject(synthetic_zip, tmp_path / "d", **FAKE_PHI))
    found = {f["tag"]: f["value"] for f in rep["findings"]}
    assert found == FAKE_PHI
    assert all(f["file"].endswith("IM0001.dcm") for f in rep["findings"])


def test_anonymised_placeholders_are_not_findings(synthetic_zip, tmp_path):
    d = _inject(synthetic_zip, tmp_path / "d", PatientName="Anonymized", PatientID="ANON0001",
                PatientBirthDate="19000101", InstitutionName="REMOVED", AccessionNumber="", PatientIdentityRemoved="YES")
    assert fetch.check_phi(d)["findings"] == []


def test_identity_not_removed_and_burned_in_annotation_are_findings(synthetic_zip, tmp_path):
    d = _inject(synthetic_zip, tmp_path / "d", PatientIdentityRemoved="NO", BurnedInAnnotation="YES")
    assert {f["tag"] for f in fetch.check_phi(d)["findings"]} == {"PatientIdentityRemoved", "BurnedInAnnotation"}


def test_dataset_pseudonyms_are_accepted_only_with_the_regex(synthetic_zip, tmp_path):
    d = _inject(synthetic_zip, tmp_path / "d", PatientName="STS_010", PatientID="STS_010")
    assert {f["tag"] for f in fetch.check_phi(d)["findings"]} == {"PatientName", "PatientID"}
    assert fetch.check_phi(d, r"STS_\d{3}")["findings"] == []
    # the pseudonym pattern never whitelists other tags
    d2 = _inject(synthetic_zip, tmp_path / "d2", PatientName="STS_010", InstitutionName="STS_010")
    assert [f["tag"] for f in fetch.check_phi(d2, r"STS_\d{3}")["findings"]] == ["InstitutionName"]


def test_accepted_replacement_values_are_per_tag_and_full_match(synthetic_zip, tmp_path):
    d = _inject(synthetic_zip, tmp_path / "d", AccessionNumber="2585932640097344", InstitutionName="2585932640097344")
    accept = {"AccessionNumber": r"\d{16}"}
    assert [f["tag"] for f in fetch.check_phi(d, accept=accept)["findings"]] == ["InstitutionName"]
    d2 = _inject(synthetic_zip, tmp_path / "d2", AccessionNumber="X258593264009734")
    assert [f["tag"] for f in fetch.check_phi(d2, accept=accept)["findings"]] == ["AccessionNumber"]


def test_registry_phi_exceptions_are_justified():
    for c in REGISTRY["cases"]:
        if c.get("phi_accept") or c.get("phi_pseudonym_regex"):
            assert c.get("phi_notes"), c["id"]
        for tag in c.get("phi_accept", {}):
            assert tag in fetch.PHI_TAGS


def test_check_cli_exit_codes(synthetic_zip, tmp_path, capsys):
    assert fetch.main(["--check", str(synthetic_zip)]) == 0
    assert "0 finding(s)" in capsys.readouterr().out
    d = _inject(synthetic_zip, tmp_path / "d", **FAKE_PHI)
    assert fetch.main(["--check", str(d)]) == 3
    assert "ZZFAKE^PERSON" in capsys.readouterr().out
    assert fetch.main(["--check", str(tmp_path / "missing")]) == 1


def test_fetch_then_check_uses_the_case_pseudonym(server, synthetic_zip, tmp_path):
    root, base, _ = server
    d = _inject(synthetic_zip, tmp_path / "d", PatientName="STS_001", PatientID="STS_001")
    with zipfile.ZipFile(root / "series.zip", "w") as z:
        for p in sorted(d.iterdir()):
            z.write(p, p.name)
    digests = [_sha(p.read_bytes()) for p in d.iterdir()]
    src = {"kind": "zip_series", "url": f"{base}/series.zip", "dirname": "s"}
    case = _case("s", src, content_sha256=fetch.content_digest(digests), file_count=8)
    reg = _registry(tmp_path, [case])
    assert fetch.main(["s", str(tmp_path / "o"), "--registry", str(reg), "--check"]) == 3
    case["phi_pseudonym_regex"] = r"STS_\d{3}"
    reg = _registry(tmp_path, [case])
    assert fetch.main(["s", str(tmp_path / "o2"), "--registry", str(reg), "--check"]) == 0
