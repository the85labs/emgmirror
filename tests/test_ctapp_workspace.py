"""Doctor workspace API (ANN-85 DW-4): ``GET`` / ``PUT /api/jobs/{job}/workspace``. Synthetic data only.

Owner-only (ANN-30 middleware: 401 signed out, 404 for another user or an unknown job), validated and size-limited,
stored in the job folder (never served under ``/results``), deleted with the job, refused for X-ray jobs (ANN-67
C4) and the doctor's free text never reaches a log or the audit log.
"""
from __future__ import annotations

import copy
import json
import os
import tempfile

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import audit, auth, server, workspace  # noqa: E402

from ctapp_helpers import ALICE, BOB, CONSENT  # noqa: E402

MISSING = "0123456789abcdef01234567"
SECRET_NOTE = "zebra-note-7f3a check the left side again"

DOC = {
    "version": 1,
    "measurements": [
        {"id": "m1", "kind": "distance", "view": "slices", "plane": 0, "points": [[1.5, -2, 30], [11.5, -2, 30]],
         "label": ""},
        {"id": "m2", "kind": "angle", "view": "model", "points": [[0, 0, 0], [10, 0, 0], [10, 10, 0]]},
    ],
    "annotations": [{"id": "a1", "lps": [4, 5, 6], "text": SECRET_NOTE}],
    "bookmarks": [{"id": "b1", "name": "Front view", "state": {"tab": "model", "camera": {"position": [0, 0, 3]},
                                                              "window": {"centre": 40, "width": 400}}}],
}


class _Queue:
    def __init__(self):
        self.items = []

    def put(self, job):
        self.items.append(job)

    def qsize(self):
        return len(self.items)


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path / "jobs")
    (tmp_path / "jobs").mkdir()
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    monkeypatch.setattr(server, "work", _Queue())
    monkeypatch.delenv("CTAPP_DEV", raising=False)
    for k in ("CTAPP_PROXY_SECRET", "CTAPP_AUTH_HEADER", "CTAPP_OWNER_SALT"):
        monkeypatch.delenv(k, raising=False)
    return tmp_path


@pytest.fixture
def client():
    return TestClient(server.app)


def _job(client, headers=ALICE, kind="CT") -> str:
    job = client.post("/api/jobs", params={"name": "scan.zip", **CONSENT}, headers=headers).json()["job"]
    if kind:
        server._status(server.JOBS / job, kind=kind, state="done", step="done")
    return job


def _url(job: str) -> str:
    return f"/api/jobs/{job}/workspace"


def test_empty_workspace_then_round_trip(data, client):
    job = _job(client)
    r = client.get(_url(job), headers=ALICE)
    assert r.status_code == 200 and r.json() == workspace.empty()
    assert r.headers["cache-control"] == "no-store"
    r = client.put(_url(job), json=DOC, headers=ALICE)
    assert r.status_code == 200, r.text
    assert r.json()["ok"] is True and r.json()["saved_at"].endswith("Z")
    got = client.get(_url(job), headers=ALICE).json()
    assert got["annotations"][0]["text"] == SECRET_NOTE
    assert got["measurements"][0]["points"] == [[1.5, -2.0, 30.0], [11.5, -2.0, 30.0]]
    assert got["measurements"][0]["plane"] == 0 and "plane" not in got["measurements"][1]
    assert got["bookmarks"][0]["state"]["camera"]["position"] == [0, 0, 3]
    # stored in the job folder, never in the served result folder
    d = data / "jobs" / job
    assert (d / workspace.FILE).is_file()
    assert client.get(f"/results/{job}/{workspace.FILE}", headers=ALICE).status_code == 404
    assert client.get(f"/results/{job}/../{workspace.FILE}", headers=ALICE).status_code == 404


def test_owner_only_401_and_404(data, client):
    job = _job(client)
    assert client.put(_url(job), json=DOC, headers=ALICE).status_code == 200
    for method, kw in (("GET", {}), ("PUT", {"json": DOC})):
        assert client.request(method, _url(job), **kw).status_code == 401
        r = client.request(method, _url(job), headers=BOB, **kw)
        assert r.status_code == 404
        missing = client.request(method, _url(MISSING), headers=BOB, **kw)
        assert missing.status_code == 404 and missing.json() == r.json()
        assert client.request(method, _url(MISSING), headers=ALICE, **kw).status_code == 404
    # Bob's refused PUT changed nothing
    assert client.get(_url(job), headers=ALICE).json()["annotations"][0]["text"] == SECRET_NOTE
    denied = [e for e in audit.read(data / "audit.log") if e["action"] == "denied"]
    assert len(denied) == 2 and all(e["who"] == auth.owner_id("bob@example.org") for e in denied)


def _bad(mutate):
    doc = copy.deepcopy(DOC)
    mutate(doc)
    return doc


@pytest.mark.parametrize("doc", [
    None, [], "x", {"version": 2},
    _bad(lambda d: d.update(measurements="nope")),
    _bad(lambda d: d["measurements"][0].update(kind="area")),
    _bad(lambda d: d["measurements"][0].update(view="xray")),
    _bad(lambda d: d["measurements"][0].update(points=[[0, 0, 0]])),
    _bad(lambda d: d["measurements"][1].update(points=[[0, 0, 0], [1, 1, 1]])),
    _bad(lambda d: d["measurements"][0]["points"][0].__setitem__(0, "1")),
    _bad(lambda d: d["measurements"][0]["points"][0].__setitem__(0, 1e9)),
    _bad(lambda d: d["measurements"][0]["points"][0].__setitem__(0, True)),
    _bad(lambda d: d["measurements"][0].update(plane=4)),
    _bad(lambda d: d["measurements"][0].update(id="../x")),
    _bad(lambda d: d["measurements"][1].update(id="m1")),
    _bad(lambda d: d["annotations"][0].update(text="")),
    _bad(lambda d: d["annotations"][0].update(text="x" * (workspace.MAX_TEXT + 1))),
    _bad(lambda d: d["annotations"][0].update(text="bell\x07")),
    _bad(lambda d: d["annotations"][0].update(lps=[1, 2])),
    _bad(lambda d: d["bookmarks"][0].update(name="")),
    _bad(lambda d: d["bookmarks"][0].update(state="x")),
    _bad(lambda d: d["bookmarks"][0].update(state={"a": {"b": {"c": {"d": {"e": {"f": {"g": 1}}}}}}})),
    _bad(lambda d: d["bookmarks"][0].update(state={"blob": [1.0] * 400 + ["x" * 199] * 60})),
    _bad(lambda d: d.update(annotations=[{"id": f"a{i}", "lps": [0, 0, 0], "text": "t"}
                                         for i in range(workspace.MAX_ANNOTATIONS + 1)])),
], ids=lambda d: "invalid")
def test_validation_rejects_bad_documents(data, client, doc):
    job = _job(client)
    r = client.put(_url(job), content=json.dumps(doc), headers=ALICE)
    assert r.status_code == 400, r.text
    assert r.json()["detail"].startswith("Invalid workspace")
    assert SECRET_NOTE not in r.text
    assert not (data / "jobs" / job / workspace.FILE).exists()


def test_not_json_and_too_large(data, client):
    job = _job(client)
    assert client.put(_url(job), content=b"{not json", headers=ALICE).status_code == 400
    big = b'{"version":1,"annotations":[],"x":"' + b"a" * workspace.MAX_BYTES + b'"}'
    assert client.put(_url(job), content=big, headers=ALICE).status_code == 413


def test_unknown_keys_are_dropped(data, client):
    job = _job(client)
    doc = {**copy.deepcopy(DOC), "tracking": "x"}
    doc["annotations"][0]["colour"] = "red"
    assert client.put(_url(job), json=doc, headers=ALICE).status_code == 200
    got = client.get(_url(job), headers=ALICE).json()
    assert "tracking" not in got and "colour" not in got["annotations"][0]


def test_no_workspace_for_xray_jobs(data, client):
    job = _job(client, kind="xray")
    assert client.get(_url(job), headers=ALICE).status_code == 409
    assert client.put(_url(job), json=DOC, headers=ALICE).status_code == 409
    assert not (data / "jobs" / job / workspace.FILE).exists()


def test_free_text_is_never_logged_or_audited(data, client, capfd, caplog):
    caplog.set_level("DEBUG")
    job = _job(client)
    assert client.put(_url(job), json=DOC, headers=ALICE).status_code == 200
    client.get(_url(job), headers=ALICE)
    bad = copy.deepcopy(DOC)
    bad["annotations"][0]["lps"] = [0, 0]
    assert client.put(_url(job), json=bad, headers=ALICE).status_code == 400
    out = capfd.readouterr()
    log = (data / "audit.log").read_text()
    for text in (out.out, out.err, caplog.text, log):
        assert "zebra-note" not in text and "Front view" not in text
    actions = [e["action"] for e in audit.read(data / "audit.log")]
    assert "workspace" in actions and "view" in actions
    assert all(set(e) <= {"time", "who", "job", "action", "status"} for e in audit.read(data / "audit.log"))


def test_workspace_is_deleted_with_the_job(data, client):
    job = _job(client)
    assert client.put(_url(job), json=DOC, headers=ALICE).status_code == 200
    assert client.delete(f"/api/jobs/{job}", headers=ALICE).status_code == 200
    assert not (data / "jobs" / job).exists()
    for f in data.rglob("*"):
        if f.is_file():
            assert b"zebra-note" not in f.read_bytes(), f
    assert client.get(_url(job), headers=ALICE).status_code == 404
    assert client.put(_url(job), json=DOC, headers=ALICE).status_code == 404
