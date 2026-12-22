"""Second-opinion access (ANN-86 DW-5): read-only grants of one case to one named signed-in user, behind
``CTAPP_SHARING=1``. Synthetic data only. Production identity mode (proxy header) throughout.
"""
from __future__ import annotations

import io
import json
import os
import tempfile

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
from PIL import Image  # noqa: E402

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import audit, auth, server, sharing  # noqa: E402

from ctapp_helpers import ALICE, BOB, CONSENT  # noqa: E402

CAROL = {"X-Auth-Request-Email": "carol@example.org"}
BOB_EMAIL = "bob@example.org"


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
    monkeypatch.setenv("CTAPP_SHARING", "1")
    return tmp_path


@pytest.fixture
def client(data):
    return TestClient(server.app)


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (16, 12), 80).save(buf, format="PNG")
    return buf.getvalue()


def _done_xray(client: TestClient, headers: dict) -> str:
    job = client.post("/api/jobs", params={"name": "image.png", **CONSENT}, headers=headers).json()["job"]
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=_png(), headers=headers).status_code == 200
    assert client.post(f"/api/jobs/{job}/start", headers=headers).status_code == 200
    server._process(job)
    assert client.get(f"/api/jobs/{job}", headers=headers).json()["state"] == "done"
    return job


def _share(client, job, email=BOB_EMAIL, headers=ALICE):
    return client.post(f"/api/jobs/{job}/shares", json={"email": email}, headers=headers)


def _log(data):
    return audit.read(data / "audit.log")


WRITE_ROUTES = [
    ("DELETE", "/api/jobs/{job}"),
    ("PUT", "/api/jobs/{job}/part?n=0"),
    ("POST", "/api/jobs/{job}/start"),
    ("POST", "/api/jobs/{job}/retry"),
    ("POST", "/api/jobs/{job}/xray/confirm"),  # label / region change
    ("POST", "/api/jobs/{job}/shares"),  # share further
    ("DELETE", "/api/jobs/{job}/shares"),
    ("PUT", "/api/jobs/{job}/workspace"),  # any workspace write added later is refused by the method rule
    ("PATCH", "/api/jobs/{job}"),
    ("PATCH", "/api/cases/{job}"),  # rename / last view in the owner's case library (ANN-82)
]


# ------------------------------------------------------------------ grant and read-only access
def test_grantee_can_view_the_case_and_its_result_files(client, data):
    job = _done_xray(client, ALICE)
    r = _share(client, job)
    assert r.status_code == 200 and r.json()["created"] is True
    assert r.json()["share"]["grantee"] == auth.owner_id(BOB_EMAIL)
    st = client.get(f"/api/jobs/{job}", headers=BOB)
    assert st.status_code == 200 and st.json()["state"] == "done" and st.json()["access"] == "shared"
    # the grantee never sees who owns the case, the owner's consent record or the grant list
    for key in ("owner_id", "consent_at", "notice_version", "shares"):
        assert key not in st.json(), key
    assert client.get(f"/results/{job}/xray.png", headers=BOB).status_code == 200
    assert client.get(f"/results/{job}/manifest.json", headers=BOB).status_code == 200
    assert client.get(f"/results/{job}/xray.png", headers=BOB).headers["cache-control"] == "no-store"
    assert client.get(f"/api/jobs/{job}", headers=ALICE).json()["access"] == "owner"


@pytest.mark.parametrize("method,url", WRITE_ROUTES)
def test_grantee_cannot_change_anything(client, data, method, url):
    job = _done_xray(client, ALICE)
    _share(client, job)
    r = client.request(method, url.format(job=job), headers=BOB, json={"email": "dave@example.org"})
    assert r.status_code == 403, (method, url, r.status_code)
    assert r.json()["detail"] == "This case was shared with you to view only."
    # nothing changed: the case and its single grant are intact
    assert client.get(f"/results/{job}/xray.png", headers=ALICE).status_code == 200
    assert [g["grantee"] for g in sharing.read(data / "jobs" / job)] == [auth.owner_id(BOB_EMAIL)]
    denied = [e for e in _log(data) if e["action"] == "shared-denied"]
    assert denied and denied[-1]["who"] == auth.owner_id(BOB_EMAIL) and denied[-1]["status"] == 403


@pytest.mark.parametrize("url", ["/api/jobs/{job}/series", "/api/jobs/{job}/workspace", "/api/jobs/{job}/shares", "/results/{job}/../status.json"])
def test_grantee_reads_only_status_and_results(client, data, url):
    job = _done_xray(client, ALICE)
    _share(client, job)
    assert client.get(url.format(job=job), headers=BOB).status_code == 404


def test_a_third_user_still_gets_404(client, data):
    job = _done_xray(client, ALICE)
    _share(client, job)
    for method, url in [("GET", f"/api/jobs/{job}"), ("GET", f"/results/{job}/xray.png"), *[
            (m, u.format(job=job)) for m, u in WRITE_ROUTES]]:
        r = client.request(method, url, headers=CAROL)
        assert r.status_code == 404, (method, url, r.status_code)
    assert client.get("/api/shared", headers=CAROL).json() == {"cases": []}


def test_shared_with_me_lists_only_my_grants(client, data):
    a = _done_xray(client, ALICE)
    b = _done_xray(client, ALICE)
    _share(client, a)
    r = client.get("/api/shared", headers=BOB)
    assert r.status_code == 200
    cases = r.json()["cases"]
    assert [c["job"] for c in cases] == [a]
    assert cases[0]["state"] == "done" and cases[0]["access"] == "shared" and "owner_id" not in cases[0]
    assert b not in json.dumps(r.json())
    assert client.get("/api/shared", headers=ALICE).json() == {"cases": []}
    assert client.get("/api/shared").status_code == 401  # signed in only


def test_owner_lists_and_revokes_and_access_ends_immediately(client, data):
    job = _done_xray(client, ALICE)
    _share(client, job)
    shares = client.get(f"/api/jobs/{job}/shares", headers=ALICE).json()["shares"]
    assert [s["grantee"] for s in shares] == [auth.owner_id(BOB_EMAIL)]
    assert client.get(f"/results/{job}/xray.png", headers=BOB).status_code == 200
    r = client.request("DELETE", f"/api/jobs/{job}/shares", json={"email": "Bob@Example.org "}, headers=ALICE)
    assert r.status_code == 200
    # the very next request is refused, with the same 404 as any other user's
    assert client.get(f"/results/{job}/xray.png", headers=BOB).status_code == 404
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 404
    assert client.get("/api/shared", headers=BOB).json() == {"cases": []}
    assert client.request("DELETE", f"/api/jobs/{job}/shares", json={"email": BOB_EMAIL},
                          headers=ALICE).status_code == 404
    # revoke by grantee hash (from the grant list) works too
    _share(client, job)
    gid = auth.owner_id(BOB_EMAIL)
    assert client.delete(f"/api/jobs/{job}/shares", params={"grantee": gid}, headers=ALICE).status_code == 200
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 404


def test_deleting_the_case_removes_its_grants(client, data):
    job = _done_xray(client, ALICE)
    _share(client, job)
    _share(client, job, "carol@example.org")
    assert client.delete(f"/api/jobs/{job}", headers=ALICE).status_code == 200
    assert not (data / "jobs" / job).exists()
    for who in (BOB, CAROL):
        assert client.get(f"/api/jobs/{job}", headers=who).status_code == 404
        assert client.get("/api/shared", headers=who).json() == {"cases": []}
    unshared = [e for e in _log(data) if e["action"] == "unshare"]
    assert {e["grantee"] for e in unshared} == {auth.owner_id(BOB_EMAIL), auth.owner_id("carol@example.org")}


def test_retention_sweep_removes_grants_too(client, data, monkeypatch):
    job = _done_xray(client, ALICE)
    _share(client, job)
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "1")
    assert server.sweep(now=10 ** 12) == [job]
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 404


def test_share_input_checks(client, data):
    job = _done_xray(client, ALICE)
    assert _share(client, job, "not-an-email").status_code == 400
    assert client.post(f"/api/jobs/{job}/shares", content=b"{", headers=ALICE).status_code == 400
    assert client.post(f"/api/jobs/{job}/shares", json={"grantee": "x" * 32}, headers=ALICE).status_code == 400
    assert _share(client, job, "Alice@Example.org").status_code == 400  # own case
    # idempotent
    assert _share(client, job).json()["created"] is True
    assert _share(client, job).json()["created"] is False
    assert len(sharing.read(data / "jobs" / job)) == 1
    # only finished cases
    pending = client.post("/api/jobs", params={"name": "image.png", **CONSENT}, headers=ALICE).json()["job"]
    assert _share(client, pending).status_code == 409
    # someone else's case: 404 like every other route
    assert _share(client, job, "dave@example.org", headers=CAROL).status_code == 404
    assert client.post("/api/jobs/0123456789abcdef01234567/shares", json={"email": BOB_EMAIL},
                       headers=ALICE).status_code == 404


def test_grant_limit(client, data, monkeypatch):
    monkeypatch.setattr(sharing, "MAX_GRANTS", 2)
    job = _done_xray(client, ALICE)
    assert _share(client, job, "a@example.org").status_code == 200
    assert _share(client, job, "b@example.org").status_code == 200
    assert _share(client, job, "c@example.org").status_code == 409


# ------------------------------------------------------------------ audit: every grant, revoke and access
def test_grants_revokes_and_grantee_access_are_audited_with_hashes_only(client, data):
    job = _done_xray(client, ALICE)
    _share(client, job)
    client.get(f"/api/jobs/{job}", headers=BOB)
    client.get(f"/results/{job}/xray.png", headers=BOB)
    client.post(f"/api/jobs/{job}/retry", headers=BOB)
    client.request("DELETE", f"/api/jobs/{job}/shares", json={"email": BOB_EMAIL}, headers=ALICE)
    client.get(f"/api/jobs/{job}", headers=BOB)
    log = _log(data)
    alice, bob = auth.owner_id("alice@example.org"), auth.owner_id(BOB_EMAIL)
    acts = [(e["who"], e["action"]) for e in log if e["action"] in
            ("share", "unshare", "shared-view", "shared-download", "shared-denied", "denied")]
    assert acts == [(alice, "share"), (bob, "shared-view"), (bob, "shared-download"), (bob, "shared-denied"),
                    (alice, "unshare"), (bob, "denied")]
    for e in log:
        if e["action"] in ("share", "unshare"):
            assert e["grantee"] == bob
    raw = (data / "audit.log").read_text()
    assert "example.org" not in raw and "bob" not in raw.lower() and job not in raw
    stored = (data / "jobs" / job / sharing.SHARES_FILE)
    assert not stored.exists()  # the last grant was revoked
    _share(client, job)
    assert "example.org" not in stored.read_text() and bob in stored.read_text()


# ------------------------------------------------------------------ flag off: no endpoints, no behaviour change
def test_flag_off_share_endpoints_are_404(client, data, monkeypatch):
    job = _done_xray(client, ALICE)
    monkeypatch.delenv("CTAPP_SHARING")
    for method, url in [("GET", "/api/shared"), ("GET", f"/api/jobs/{job}/shares"),
                        ("POST", f"/api/jobs/{job}/shares"), ("DELETE", f"/api/jobs/{job}/shares")]:
        for who in (ALICE, BOB, {}):
            r = client.request(method, url, headers=who, json={"email": BOB_EMAIL})
            assert r.status_code == 404, (method, url, who, r.status_code)
    assert not (data / "jobs" / job / sharing.SHARES_FILE).exists()
    assert client.get("/api/config").json()["sharing"] is False


def test_flag_off_ignores_existing_grants(client, data, monkeypatch):
    job = _done_xray(client, ALICE)
    _share(client, job)
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 200
    monkeypatch.setenv("CTAPP_SHARING", "0")
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 404
    assert client.get(f"/results/{job}/xray.png", headers=BOB).status_code == 404
    # the owner is unaffected
    assert client.get(f"/results/{job}/xray.png", headers=ALICE).status_code == 200
    monkeypatch.setenv("CTAPP_SHARING", "1")
    assert client.get(f"/api/config").json()["sharing"] is True
    assert client.get(f"/api/jobs/{job}", headers=BOB).status_code == 200


def test_grantee_logic_unit():
    assert sharing.grantee_may("GET", "/api/jobs/0123456789abcdef01234567")
    assert sharing.grantee_may("HEAD", "/results/0123456789abcdef01234567/a/b.nii.gz")
    assert not sharing.grantee_may("GET", "/api/jobs/0123456789abcdef01234567/series")
    assert not sharing.grantee_may("POST", "/api/jobs/0123456789abcdef01234567")
    assert not sharing.grantee_may("OPTIONS", "/results/0123456789abcdef01234567/x")
    assert sharing.valid_email("a@b") and not sharing.valid_email("a b@c") and not sharing.valid_email(None)
    assert sharing.public_status({"owner_id": "x", "state": "done", "consent_at": "t"}) == {"state": "done"}
