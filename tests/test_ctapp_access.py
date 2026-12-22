"""Sign-in and per-upload access (ANN-30, ACs 1-4). Synthetic data only.

Production mode reads the identity from the authenticating reverse proxy's header; ``CTAPP_DEV=1`` (set for
every test by ``conftest.py``) is removed here wherever the production behaviour is under test.
"""
from __future__ import annotations

import io
import json
import os
import tempfile
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
from PIL import Image  # noqa: E402

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import audit, auth, server  # noqa: E402

from ctapp_helpers import CONSENT  # noqa: E402  (ANN-77: every job is created with a consent record)

ALICE = {"X-Auth-Request-Email": "alice@example.org"}
BOB = {"X-Auth-Request-Email": "bob@example.org"}
MISSING = "0123456789abcdef01234567"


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


class _Queue:
    def __init__(self):
        self.items = []

    def put(self, job):
        self.items.append(job)

    def qsize(self):
        return len(self.items)


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (16, 12), 80).save(buf, format="PNG")
    return buf.getvalue()


def _done_xray(client: TestClient, headers: dict) -> str:
    """Upload a synthetic PNG X-ray as ``headers``' user and finish it (worker run in-line)."""
    job = client.post("/api/jobs", params={"name": "image.png", **CONSENT}, headers=headers).json()["job"]
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=_png(), headers=headers).status_code == 200
    assert client.post(f"/api/jobs/{job}/start", headers=headers).status_code == 200
    server._process(job)
    assert client.get(f"/api/jobs/{job}", headers=headers).json()["state"] == "done"
    return job


def _job_urls(job: str) -> list[tuple[str, str]]:
    return [
        ("GET", f"/api/jobs/{job}"),
        ("GET", f"/api/jobs/{job}/series"),
        ("PUT", f"/api/jobs/{job}/part?n=0"),
        ("GET", f"/api/jobs/{job}/workspace"),  # ANN-85: the doctor workspace is owner-only by the same pattern
        ("PUT", f"/api/jobs/{job}/workspace"),
        ("POST", f"/api/jobs/{job}/start"),
        ("POST", f"/api/jobs/{job}/retry"),
        ("POST", f"/api/jobs/{job}/xray/confirm"),  # ANN-30 AC 1: covered by pattern, whether or not merged yet
        ("DELETE", f"/api/jobs/{job}"),
        ("GET", f"/results/{job}/xray.png"),
        ("GET", f"/results/{job}/manifest.json"),
    ]


# ------------------------------------------------------------------ AC 1: sign-in required (401)
def test_every_job_route_needs_a_signed_in_user(data):
    client = TestClient(server.app)
    job = _done_xray(client, ALICE)
    assert client.post("/api/jobs", params={"name": "image.png", **CONSENT}).status_code == 401
    for method, url in [*_job_urls(job), *_job_urls(MISSING)]:
        r = client.request(method, url)
        assert r.status_code == 401, (method, url, r.status_code)
        assert r.headers["cache-control"] == "no-store"
    # nothing was changed by the refused calls
    assert client.get(f"/results/{job}/xray.png", headers=ALICE).status_code == 200


def test_viewer_app_demo_and_public_endpoints_stay_public(data):
    client = TestClient(server.app)
    assert client.get("/api/health").status_code == 200
    cfg = client.get("/api/config")
    assert cfg.status_code == 200 and cfg.json()["auth"] == "proxy"
    assert cfg.headers["cache-control"] == "no-store"
    assert not auth.requires_user("/") and not auth.requires_user("/demo/whole-skeleton/manifest.json")
    assert not auth.requires_user("/assets/index.js") and auth.requires_user("/results/x/y")


def test_identity_headers(data, monkeypatch):
    from starlette.datastructures import Headers

    assert auth.identity(Headers({"X-Auth-Request-Email": " alice@example.org "})) == "alice@example.org"
    iap = Headers({"X-Goog-Authenticated-User-Email": "accounts.google.com:alice@example.org"})
    assert auth.identity(iap) == "alice@example.org"
    assert auth.identity(Headers({})) is None
    monkeypatch.setenv("CTAPP_AUTH_HEADER", "X-Forwarded-Email")
    assert auth.identity(Headers({"X-Forwarded-Email": "carol@example.org"})) == "carol@example.org"
    assert auth.identity(Headers({"X-Auth-Request-Email": "alice@example.org"})) is None


def test_iap_header_owns_the_same_jobs_as_the_proxy_header(data):
    client = TestClient(server.app)
    job = _done_xray(client, ALICE)
    iap = {"X-Goog-Authenticated-User-Email": "accounts.google.com:Alice@Example.org"}
    assert client.get(f"/api/jobs/{job}", headers=iap).status_code == 200


def test_proxy_secret_rejects_direct_hits(data, monkeypatch):
    monkeypatch.setenv("CTAPP_PROXY_SECRET", "s3cret-for-tests")
    client = TestClient(server.app)
    assert client.post("/api/jobs", params={"name": "a.png", **CONSENT}, headers=ALICE).status_code == 401
    bad = {**ALICE, "X-Ctapp-Proxy-Secret": "wrong"}
    assert client.post("/api/jobs", params={"name": "a.png", **CONSENT}, headers=bad).status_code == 401
    ok = {**ALICE, "X-Ctapp-Proxy-Secret": "s3cret-for-tests"}
    assert client.post("/api/jobs", params={"name": "a.png", **CONSENT}, headers=ok).status_code == 200
    # dev mode does not bypass the secret either
    monkeypatch.setenv("CTAPP_DEV", "1")
    assert client.post("/api/jobs", params={"name": "a.png", **CONSENT}).status_code == 401


# ------------------------------------------------------------------ AC 2/3: per-upload access (404 for others)
def test_owner_id_is_a_hash_not_the_email(data):
    client = TestClient(server.app)
    job = client.post("/api/jobs", params={"name": "image.png", **CONSENT}, headers=ALICE).json()["job"]
    raw = (data / "jobs" / job / "status.json").read_text()
    st = json.loads(raw)
    assert st["owner_id"] == auth.owner_id("alice@example.org") and len(st["owner_id"]) == 32
    assert "alice" not in raw.lower() and "example.org" not in raw
    assert auth.owner_id("Alice@Example.org ") == auth.owner_id("alice@example.org")
    assert auth.owner_id("alice@example.org") != auth.owner_id("bob@example.org")


def test_other_users_get_404_on_every_route(data):
    client = TestClient(server.app)
    job = _done_xray(client, ALICE)
    for method, url in _job_urls(job):
        r = client.request(method, url, headers=BOB)
        assert r.status_code == 404, (method, url, r.status_code)
        # same answer as a job that does not exist: ids cannot be probed
        missing = client.request(method, url.replace(job, MISSING), headers=BOB)
        assert missing.status_code == 404 and missing.json() == r.json()
    # the refused delete removed nothing; Alice still sees her upload
    assert client.get(f"/results/{job}/xray.png", headers=ALICE).status_code == 200
    denied = [e for e in audit.read(data / "audit.log") if e["action"] == "denied"]
    assert len(denied) == len(_job_urls(job)) and all(e["who"] == auth.owner_id("bob@example.org") for e in denied)


def test_confirm_route_is_owner_only_by_pattern(data):
    """The X-ray confirm call (ANN-30 AC 2: only the owner can confirm or change the region) is protected by
    the path pattern, so it is covered when its route is merged. Here a stand-in route proves the pattern."""
    from fastapi import FastAPI

    calls = []

    @server.app.post("/api/jobs/{job}/xray/confirm-test-only")
    def _confirm(job: str):
        calls.append(job)
        return {"ok": True}

    routes = server.app.router.routes
    routes.insert(0, routes.pop())  # ahead of the static viewer mount at "/", as a real route would be
    try:
        client = TestClient(server.app)
        job = _done_xray(client, ALICE)
        url = f"/api/jobs/{job}/xray/confirm-test-only"
        assert client.post(url).status_code == 401
        assert client.post(url, headers=BOB).status_code == 404
        assert client.post(url, headers=ALICE).status_code == 200 and calls == [job]
    finally:
        server.app.router.routes = [r for r in server.app.router.routes
                                    if getattr(r, "path", "") != "/api/jobs/{job}/xray/confirm-test-only"]
    assert isinstance(server.app, FastAPI)


def test_job_responses_are_not_cached(data):
    """Job API answers are never cached. Result files (DW-2, ANN-83, revising this AC) are cached privately only:
    revalidated each time unless the URL names the content hash; the full contract is in test_ctapp_cache.py."""
    client = TestClient(server.app)
    job = _done_xray(client, ALICE)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).headers["cache-control"] == "no-store"
    for url in (f"/results/{job}/xray.png", f"/results/{job}/manifest.json"):
        cc = client.get(url, headers=ALICE).headers["cache-control"]
        assert cc == "private, no-cache", url  # never public/shared; revalidated, so access is re-checked


# ------------------------------------------------------------------ AC 4: dev mode only by flag, localhost only
def test_dev_mode_is_a_fixed_local_user(data, monkeypatch):
    client = TestClient(server.app)
    assert client.post("/api/jobs", params={"name": "a.png", **CONSENT}).status_code == 401
    monkeypatch.setenv("CTAPP_DEV", "1")
    job = client.post("/api/jobs", params={"name": "a.png", **CONSENT}).json()["job"]
    st = json.loads((data / "jobs" / job / "status.json").read_text())
    assert st["owner_id"] == auth.owner_id(auth.DEV_USER)
    assert client.get("/api/config").json()["auth"] == "dev"
    monkeypatch.setenv("CTAPP_DEV", "true")  # only the exact value "1" enables it
    assert not auth.dev_mode()


@pytest.mark.parametrize("host", ["0.0.0.0", "10.1.2.3", "::", "example.org"])
def test_dev_mode_refuses_a_public_bind(monkeypatch, host):
    monkeypatch.setenv("CTAPP_DEV", "1")
    with pytest.raises(SystemExit, match="localhost"):
        auth.check_bind_host(host)
    monkeypatch.setattr(server.sys, "argv", ["uvicorn", "emgmirror.ctapp.server:app", "--host", host])
    with pytest.raises(SystemExit):
        server._refuse_dev_on_public_host()
    started = []
    monkeypatch.setenv("HOST", host)
    monkeypatch.setitem(__import__("sys").modules, "uvicorn",
                        type("U", (), {"run": staticmethod(lambda *a, **k: started.append(k))}))
    with pytest.raises(SystemExit):
        server.main()
    assert started == []


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "::1"])
def test_dev_mode_allows_localhost(monkeypatch, host):
    monkeypatch.setenv("CTAPP_DEV", "1")
    auth.check_bind_host(host)
    monkeypatch.delenv("CTAPP_DEV")
    auth.check_bind_host("0.0.0.0")  # production mode binds anywhere (behind the proxy)


def test_main_defaults_to_localhost_in_dev_mode(monkeypatch):
    monkeypatch.setenv("CTAPP_DEV", "1")
    monkeypatch.delenv("HOST", raising=False)
    started = []
    monkeypatch.setitem(__import__("sys").modules, "uvicorn",
                        type("U", (), {"run": staticmethod(lambda app, **k: started.append(k))}))
    server.main()
    assert started and started[0]["host"] == "127.0.0.1"


def test_dev_mode_does_not_answer_on_a_public_address(data, monkeypatch):
    """Started some other way on a public interface, dev mode still serves no job route there."""
    monkeypatch.setenv("CTAPP_DEV", "1")
    public = TestClient(server.app, base_url="http://10.1.2.3")
    assert public.post("/api/jobs", params={"name": "a.png", **CONSENT}).status_code == 403
    assert public.get(f"/results/{MISSING}/xray.png").status_code == 403
    local = TestClient(server.app, base_url="http://127.0.0.1")
    assert local.post("/api/jobs", params={"name": "a.png", **CONSENT}).status_code == 200


def test_job_in_path():
    assert auth.job_in_path("/api/jobs") is None
    assert auth.job_in_path("/api/jobs/abc") == "abc"
    assert auth.job_in_path("/api/jobs/abc/xray/confirm") == "abc"
    assert auth.job_in_path("/results/abc/draft/manifest.json") == "abc"
    assert Path(server.AUDIT_LOG).name == "audit.log"
