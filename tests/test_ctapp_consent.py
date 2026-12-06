"""ANN-77 N4/N5: consent is recorded with every job, and the notice's retention period comes from server config.

Requests carry a signed-in user (ANN-30's proxy header) so the consent checks run in production mode, where a
job without consent is refused; ``CTAPP_DEV=1`` is switched on only where the dev-mode exception is under test.
The retention period has one source of truth, ANN-30's ``CTAPP_RETENTION_DAYS``: the sweeper uses it and
``/api/config`` reports it as ``retention_days``, which the notice words.
"""
from __future__ import annotations

import json
import os
import queue
import re
import tempfile
import time
from pathlib import Path

import pytest

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import server  # noqa: E402

from ctapp_helpers import ALICE, CONSENT  # noqa: E402

NOTICE_TS = Path(__file__).resolve().parents[1] / "web" / "ct-viewer" / "src" / "upload" / "noticeCopy.ts"


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    monkeypatch.setattr(server, "JOBS", tmp_path)
    monkeypatch.setattr(server, "work", queue.Queue())
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path.parent / "audit.log")
    monkeypatch.delenv("CTAPP_DEV", raising=False)  # production mode: consent is required
    monkeypatch.delenv("CTAPP_PROXY_SECRET", raising=False)
    monkeypatch.delenv("CTAPP_RETENTION_DAYS", raising=False)
    return TestClient(server.app, headers=ALICE)  # signed in through the proxy header (ANN-30)


def _status(tmp_path: Path, job: str) -> dict:
    return json.loads((tmp_path / job / "status.json").read_text())


@pytest.mark.parametrize("name,modality", [("knee.png", None), ("chest.dcm", None), ("scan.zip", None),
                                           ("head.nii.gz", "MR"), ("body.nii.gz", "CT")])
def test_consent_is_stored_with_every_kind_of_job(client, tmp_path, name, modality):
    params = {**CONSENT, "name": name, **({"modality": modality} if modality else {})}
    r = client.post("/api/jobs", params=params)
    assert r.status_code == 200, r.text
    job = r.json()["job"]
    st = _status(tmp_path, job)
    assert st["notice_version"] == CONSENT["notice_version"]
    assert st["consent_at"] == "2026-12-06T10:00:00+00:00"
    # the status endpoint (and so ANN-30's access/deletion work) sees the same record
    assert client.get(f"/api/jobs/{job}").json()["consent_at"] == st["consent_at"]


@pytest.mark.parametrize("params", [{}, {"consent_at": CONSENT["consent_at"]}, {"notice_version": "v1"},
                                    {"consent_at": " ", "notice_version": " "}])
def test_job_without_consent_is_refused(client, tmp_path, params):
    r = client.post("/api/jobs", params={"name": "knee.png", **params})
    assert r.status_code == 400
    assert r.json()["detail"] == server.CONSENT_REQUIRED
    assert list(tmp_path.iterdir()) == []  # no job was created


@pytest.mark.parametrize("consent_at,version", [("yesterday", "v1"), ("2026-12-06T10:00:00", "v1"),
                                                (CONSENT["consent_at"], "v1 <script>"), (CONSENT["consent_at"], "v" * 65)])
def test_malformed_consent_is_refused(client, tmp_path, consent_at, version):
    r = client.post("/api/jobs", params={"name": "knee.png", "consent_at": consent_at, "notice_version": version})
    assert r.status_code == 400
    assert "notice" in r.json()["detail"]
    assert list(tmp_path.iterdir()) == []


def test_dev_mode_allows_a_job_without_consent_but_still_checks_values(client, tmp_path, monkeypatch):
    monkeypatch.setenv("CTAPP_DEV", "1")
    r = client.post("/api/jobs", params={"name": "knee.png"})
    assert r.status_code == 200
    st = _status(tmp_path, r.json()["job"])
    assert st["consent_at"] is None and st["notice_version"] is None
    bad = client.post("/api/jobs", params={"name": "knee.png", "consent_at": "nope", "notice_version": "v1"})
    assert bad.status_code == 400
    monkeypatch.setenv("CTAPP_DEV", "0")
    assert client.post("/api/jobs", params={"name": "knee.png"}).status_code == 400


def test_client_notice_version_is_accepted_by_the_server():
    """The single NOTICE_VERSION constant in the viewer has a shape the server stores."""
    m = re.search(r"export const NOTICE_VERSION = '([^']+)'", NOTICE_TS.read_text(encoding="utf-8"))
    assert m, "NOTICE_VERSION constant not found"
    assert server._consent(CONSENT["consent_at"], m.group(1))["notice_version"] == m.group(1)


# ------------------------------------------------------------------ N5: retention comes from config
def test_config_reports_the_cleanup_retention(client, monkeypatch):
    """The notice's period is the sweeper's period (ANN-30 ``CTAPP_RETENTION_DAYS``), reported once."""
    cfg = client.get("/api/config").json()
    assert cfg["retention_days"] is None  # unset: no automatic deletion, and the notice shows no period
    assert "retention_hours" not in cfg  # one value, one unit
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "3")
    assert client.get("/api/config").json()["retention_days"] == 3.0


def test_config_grievance_contact(client, monkeypatch):
    monkeypatch.delenv("CTAPP_GRIEVANCE_CONTACT", raising=False)
    assert client.get("/api/config").json()["grievance_contact"] is None
    monkeypatch.setenv("CTAPP_GRIEVANCE_CONTACT", "privacy@example.org")
    assert client.get("/api/config").json()["grievance_contact"] == "privacy@example.org"


@pytest.mark.parametrize("raw,days", [(None, None), ("2", 2.0), ("0.5", 0.5), ("0", None), ("off", None), ("", None),
                                      ("-1", None), ("nan", None)])
def test_retention_setting(raw, days, monkeypatch):
    if raw is None:
        monkeypatch.delenv("CTAPP_RETENTION_DAYS", raising=False)
    else:
        monkeypatch.setenv("CTAPP_RETENTION_DAYS", raw)
    assert server.retention_days() == days


def test_cleanup_uses_the_same_value(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path)
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path.parent / "audit.log")
    old = tmp_path / ("a" * 24)
    old.mkdir()
    server._status(old, state="done", step="done", created=time.time() - 48 * 3600)
    monkeypatch.delenv("CTAPP_RETENTION_DAYS", raising=False)  # unset: nothing is removed, and the notice shows no period
    server.sweep()
    assert old.exists()
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "3")
    server.sweep()
    assert old.exists()
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "1")
    server.sweep()
    assert not old.exists()
