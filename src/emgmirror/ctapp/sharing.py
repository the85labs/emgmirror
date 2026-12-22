"""Second-opinion access (ANN-86 DW-5): an owner lets one named signed-in user view one case, read-only.

Off unless ``CTAPP_SHARING=1`` (read per request). Off, every share endpoint answers 404 and a stored grant is
ignored: access is exactly the ANN-30 owner-only model.

Model
    A grant names the grantee by ``auth.owner_id(email)``: the same salted hash a job stores as ``owner_id``, so
    the e-mail address is never stored. Grants live in the job folder (``shares.json``), so deleting the job (by
    the owner or the retention sweep) deletes its grants with it. Every request re-reads the file: a revoke cuts
    access on the next request.

What a grantee may do (``grantee_may``)
    ``GET``/``HEAD`` of the job status (``/api/jobs/{job}``, returned without ``owner_id``, consent or grant
    fields) and of result files (``/results/{job}/...``). Nothing else: any other method (delete, upload parts,
    start, retry, X-ray confirm / label changes, grants, and anything added later under ``/api/jobs/{job}/``) is
    refused with 403; any other ``GET`` (e.g. the upload's series listing, the grant list) with 404. The rule is an
    allowlist so routes added later are read-only-denied by default.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path

SHARES_FILE = "shares.json"
MAX_GRANTS = 20
_LOCK = threading.Lock()
# a deliberately loose check: the identity is whatever the authenticating proxy asserts, normalised by owner_id
_EMAIL = re.compile(r"^[^@\s]{1,128}@[^@\s]{1,253}$")
_STATUS_PATH = re.compile(r"^/api/jobs/[0-9a-f]{24}/?$")
_RESULT_PATH = re.compile(r"^/results/[0-9a-f]{24}/")
# status fields a grantee never sees: who owns it, the owner's consent record, the grant list
PRIVATE_STATUS_KEYS = ("owner_id", "consent_at", "notice_version", "shares", "modality_hint", "series_selection",
                       "retries")


def enabled() -> bool:
    """``CTAPP_SHARING=1`` only (default off)."""
    return os.environ.get("CTAPP_SHARING", "") == "1"


def valid_email(value: str | None) -> bool:
    return bool(value) and bool(_EMAIL.match(value.strip()))


def _file(job_dir: Path) -> Path:
    return Path(job_dir) / SHARES_FILE


def read(job_dir: Path) -> list[dict]:
    """The job's grants: ``[{"grantee": <owner_id hash>, "granted_at": <epoch s>}]`` (empty when none)."""
    try:
        doc = json.loads(_file(job_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    grants = doc.get("grants") if isinstance(doc, dict) else None
    return [g for g in grants or [] if isinstance(g, dict) and isinstance(g.get("grantee"), str)]


def _write(job_dir: Path, grants: list[dict]) -> None:
    f = _file(job_dir)
    if not grants:
        f.unlink(missing_ok=True)
        return
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps({"version": 1, "grants": grants}), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(f)


def is_grantee(job_dir: Path, who: str) -> bool:
    return any(g["grantee"] == who for g in read(job_dir))


def grant(job_dir: Path, grantee: str) -> tuple[dict, bool]:
    """Add a grant; returns ``(grant, created)``. Idempotent for an existing grantee."""
    with _LOCK:
        grants = read(job_dir)
        for g in grants:
            if g["grantee"] == grantee:
                return g, False
        if len(grants) >= MAX_GRANTS:
            raise ValueError(f"A case can be shared with at most {MAX_GRANTS} people.")
        g = {"grantee": grantee, "granted_at": time.time()}
        _write(job_dir, [*grants, g])
        return g, True


def revoke(job_dir: Path, grantee: str) -> bool:
    """Remove a grant; ``True`` when one was removed."""
    with _LOCK:
        grants = read(job_dir)
        keep = [g for g in grants if g["grantee"] != grantee]
        if len(keep) == len(grants):
            return False
        _write(job_dir, keep)
        return True


def grantee_may(method: str, path: str) -> bool:
    """Read-only allowlist for a grantee (see the module docstring)."""
    if method not in ("GET", "HEAD"):
        return False
    return bool(_STATUS_PATH.match(path) or _RESULT_PATH.match(path))


def public_status(st: dict) -> dict:
    """The job status as a grantee sees it."""
    return {k: v for k, v in st.items() if k not in PRIVATE_STATUS_KEYS}
