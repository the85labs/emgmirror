"""Shared helpers for the upload-app API tests (MVP-3 integration of ANN-30 sign-in and ANN-77 consent).

Every job route needs a signed-in user (ANN-30) and ``POST /api/jobs`` needs a consent record outside
``CTAPP_DEV=1`` (ANN-77). Tests that create jobs through the API send ``CONSENT``; tests that write a job folder
directly give it an owner with ``owner_status``.
"""
from __future__ import annotations

from emgmirror.ctapp import auth

# A consent record in the shape the viewer sends (ISO 8601 with a time zone, a notice version the server accepts).
CONSENT = {"consent_at": "2026-12-06T10:00:00.000Z", "notice_version": "2026-12-06.draft-1"}
# The same instant as the server stores it (``datetime.isoformat()``).
CONSENT_AT_STORED = "2026-12-06T10:00:00+00:00"

ALICE = {"X-Auth-Request-Email": "alice@example.org"}
BOB = {"X-Auth-Request-Email": "bob@example.org"}


def dev_owner() -> str:
    """``owner_id`` of the fixed ``CTAPP_DEV=1`` user (the default identity in tests, see ``conftest.py``)."""
    return auth.owner_id(auth.DEV_USER)


def create_job(client, name: str = "image.png", headers: dict | None = None, **params) -> str:
    """``POST /api/jobs`` as ``headers``' user (dev user when omitted) with a valid consent record."""
    r = client.post("/api/jobs", params={"name": name, **CONSENT, **params}, headers=headers or {})
    assert r.status_code == 200, r.text
    return r.json()["job"]
