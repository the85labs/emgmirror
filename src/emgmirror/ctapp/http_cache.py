"""HTTP caching of result files (DW-2, ANN-83): content-hash ETags, immutable versioned URLs, gzip transfer.

Result files are written once per attempt, but a retry (``POST /api/jobs/{job}/retry``) rewrites the same names
with new content, and the JSON documents (``preview.json``, ``manifest.json``, ``draft/manifest.json``) change as
the job advances. So the URL alone is not immutable; the URL *plus the content hash* is:

* every result file gets a strong ETag, the first 32 hex digits of the SHA-256 of its bytes (``etag_for``);
* every JSON document is served with ``file_versions``, the ETag of each non-JSON file of the result folder
  (``file_versions``), and the viewer requests those files as ``<name>?v=<etag>``;
* a request whose ``v`` is the file's current ETag is answered with ``Cache-Control: private, max-age=31536000,
  immutable`` (the bytes behind that URL can never change); without ``v``, or with a stale ``v``, the answer is
  ``private, no-cache`` (the browser must revalidate: a 304 when unchanged, and access is re-checked each time).

``private`` keeps responses out of shared caches (proxies, CDNs): access stays per owner (ANN-30), and a browser
only ever holds what its signed-in user was allowed to read. Deleting a job answers with
``Clear-Site-Data: "cache"`` so that browser's HTTP cache drops it too (ANN-30 AC 9; Cache Storage and the offline
pins are cleared by the viewer, ``web/ct-viewer/src/lib/pin.ts``).

Compressible files (JSON, GLB, STL, text) are sent gzip-encoded when the browser accepts it. A meshopt GLB still
shrinks by about a fifth with gzip (meshopt's codecs are designed to be followed by a general-purpose
compressor). The gzip copy of a file is made once and kept in the job folder's ``http_cache/`` (outside
``result/``, never served by name, deleted with the job).

Research use, not for diagnosis or surgical planning.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import threading
from collections import OrderedDict
from pathlib import Path

IMMUTABLE = "private, max-age=31536000, immutable"
REVALIDATE = "private, no-cache"
GZIP_SUFFIXES = (".json", ".glb", ".stl", ".txt", ".csv")
GZIP_MIN_BYTES = 1024
CACHE_DIR = "http_cache"  # in the job folder, next to result/

_LOCK = threading.Lock()
_HASHES: "OrderedDict[tuple[str, int, int], str]" = OrderedDict()
_MAX_ENTRIES = 4096


def _key(path: Path) -> tuple[str, int, int]:
    st = path.stat()
    return (str(path), st.st_size, st.st_mtime_ns)


def _sidecar(path: Path) -> Path | None:
    """Where the hash of a result file is kept on disk: ``<job>/http_cache/etags/<name>.json`` (deleted with the
    job; survives a server restart, so the first request after one does not re-hash every result file)."""
    for parent in path.parents:
        if parent.name == "result":
            rel = path.relative_to(parent).as_posix().replace("/", "__")
            return parent.parent / CACHE_DIR / "etags" / f"{rel}.json"
    return None


def etag_for(path: Path) -> str:
    """The content hash of ``path`` (32 hex digits of SHA-256), memoised by path, size and modification time (in
    memory, and on disk for files of a job's ``result/`` folder)."""
    key = _key(path)
    with _LOCK:
        hit = _HASHES.get(key)
        if hit is not None:
            _HASHES.move_to_end(key)
            return hit
    side = _sidecar(path)
    if side is not None:
        try:
            rec = json.loads(side.read_text())
            if rec.get("size") == key[1] and rec.get("mtime_ns") == key[2]:
                with _LOCK:
                    _HASHES[key] = rec["etag"]
                return rec["etag"]
        except (OSError, ValueError, KeyError):
            pass
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    tag = h.hexdigest()[:32]
    if side is not None:
        try:
            side.parent.mkdir(parents=True, exist_ok=True)
            tmp = side.with_name(f"{side.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(json.dumps({"size": key[1], "mtime_ns": key[2], "etag": tag}))
            tmp.replace(side)
        except OSError:
            pass
    with _LOCK:
        _HASHES[key] = tag
        while len(_HASHES) > _MAX_ENTRIES:
            _HASHES.popitem(last=False)
    return tag


def _servable(f: Path) -> bool:
    return f.is_file() and not f.name.endswith(".tmp") and not f.name.startswith(".")


def file_versions(root: Path, relative_to: Path | None = None) -> dict[str, str]:
    """``{relative path: etag}`` for every non-JSON file under ``root`` (paths relative to ``relative_to``, default
    ``root``; files outside it are left out). JSON documents are not listed: they change as the job advances and
    are always revalidated."""
    base = (relative_to or root).resolve()
    out: dict[str, str] = {}
    for f in sorted(root.rglob("*")):
        if not _servable(f) or f.suffix == ".json":
            continue
        try:
            rel = f.resolve().relative_to(base).as_posix()
        except ValueError:
            continue
        try:
            out[rel] = etag_for(f)
        except OSError:  # removed while listing (a retry or a delete)
            continue
    return out


def with_file_versions(raw: bytes, root: Path, doc_dir: Path) -> bytes:
    """A result JSON document with ``file_versions`` added (keys relative to the document's folder, as the
    viewer resolves file names). Anything that is not a JSON object is returned unchanged."""
    try:
        doc = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return raw
    if not isinstance(doc, dict):
        return raw
    doc["file_versions"] = file_versions(root, doc_dir) if doc_dir.resolve() == root.resolve() else \
        file_versions(doc_dir, doc_dir)
    return json.dumps(doc, separators=(",", ":")).encode()


def accepts_gzip(accept_encoding: str | None) -> bool:
    for part in (accept_encoding or "").split(","):
        token, _, params = part.strip().partition(";")
        if token.strip().lower() in ("gzip", "*"):
            q = params.strip()
            return not (q.startswith("q=") and q[2:].strip() in ("0", "0.0", "0.00", "0.000"))
    return False


def compressible(f: Path) -> bool:
    return f.suffix.lower() in GZIP_SUFFIXES


def gzip_copy(f: Path, tag: str, cache_dir: Path) -> Path | None:
    """The gzip-encoded copy of ``f`` (content ``tag``), made once in ``cache_dir``; ``None`` when compression does
    not pay (small files, or less than 3 % saved)."""
    out = cache_dir / f"{tag}.gz"
    if out.exists():
        return out
    skip = cache_dir / f"{tag}.raw"
    if skip.exists() or f.stat().st_size < GZIP_MIN_BYTES:
        return None
    cache_dir.mkdir(parents=True, exist_ok=True)
    data = f.read_bytes()
    packed = gzip.compress(data, compresslevel=6, mtime=0)
    if len(packed) > 0.97 * len(data):
        skip.touch()
        return None
    tmp = out.with_name(f"{out.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_bytes(packed)
    tmp.replace(out)
    return out


def warm(result_dir: Path, cache_dir: Path) -> None:
    """Hash every result file and make the gzip copies now (in the worker), so a viewer's first request does not
    pay for it. Best effort."""
    try:
        for rel, tag in file_versions(result_dir).items():
            f = result_dir / rel
            if compressible(f):
                gzip_copy(f, tag, cache_dir)
    except OSError:
        pass


def if_none_match(header: str | None, etag: str) -> bool:
    """True when ``If-None-Match`` names ``etag`` (a quoted strong ETag) or is ``*``."""
    if not header:
        return False
    tags = [t.strip() for t in header.split(",")]
    return "*" in tags or etag in tags or f"W/{etag}" in tags
