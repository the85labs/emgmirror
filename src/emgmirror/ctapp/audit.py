"""Append-only audit log of job access and deletion (ANN-30, AC 10).

One JSON object per line in ``CTAPP_DATA/audit.log``::

    {"time": "2026-12-06T10:00:00.123+00:00", "who": "<owner hash>", "job": "<job ref>", "action": "view"}

* ``who``    - ``auth.owner_id`` of the signed-in user (a salted hash, never the e-mail address);
               ``"system"`` for the retention sweep and for deleting a failed X-ray job's upload (R5).
* ``job``    - ``auth.job_ref(job id)``: a one-way reference, so the log is the only record left after a delete
               and still names no job id (an operator who knows a job id can compute its reference).
* ``action`` - one of ``ACTIONS``.
* optional ``status`` (the HTTP status of the request), ``grantee`` (``auth.owner_id`` hash of the user a case
  is shared with, ANN-86) and, for a kept consent record (AC 14), ``consent_at``,
  ``notice_version`` and ``deleted_at``.

Nothing image-derived is ever written: no file names, result paths, structure names, DICOM metadata or sizes.
Unknown fields are dropped (``ALLOWED_EXTRA``). The file is opened in append mode for every entry and never
rewritten or rotated by the app.
"""
from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path

ACTIONS = ("create", "upload", "start", "retry", "view", "download", "confirm", "delete", "sweep-delete",
           "denied", "consent-kept",
           "failed-xray-delete", "case-update", "workspace",
           # ANN-86 second-opinion access: grant / revoke by the owner, and every request by a grantee
           "share", "unshare", "shared-view", "shared-download", "shared-denied")
ALLOWED_EXTRA = ("status", "consent_at", "notice_version", "deleted_at", "job_id_hash", "grantee")
_LOCK = threading.Lock()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def write(path: Path, who: str, job: str, action: str, /, **extra) -> dict:
    assert action in ACTIONS, action
    entry = {"time": now_iso(), "who": who, "job": job, "action": action}
    entry.update({k: v for k, v in extra.items() if k in ALLOWED_EXTRA and v is not None})
    line = json.dumps(entry, separators=(",", ":")) + "\n"
    path = Path(path)
    with _LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
    return entry


def read(path: Path) -> list[dict]:
    try:
        return [json.loads(ln) for ln in Path(path).read_text(encoding="utf-8").splitlines() if ln.strip()]
    except FileNotFoundError:
        return []
