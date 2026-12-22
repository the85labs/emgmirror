"""Doctor sign-in with Identity Platform and the session cookie (CTAPP_AUTH=session). No network: tokens are
signed with a throwaway RSA key and the public certificate is injected in place of Google's."""
from __future__ import annotations

import datetime as dt
import json
import os
import tempfile
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
crypto = pytest.importorskip("cryptography")
pytest.importorskip("google.auth")
os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402
from cryptography.x509.oid import NameOID  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from google.auth import crypt, jwt  # noqa: E402

from emgmirror.ctapp import auth, server, session  # noqa: E402
from ctapp_helpers import CONSENT  # noqa: E402

PROJECT = "emg-test"
KID = "k1"
SECRET = "s" * 40


def _keypair():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "test")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now - dt.timedelta(days=1)).not_valid_after(now + dt.timedelta(days=1))
            .sign(key, hashes.SHA256()))
    pem_key = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode()
    return pem_key, cert.public_bytes(serialization.Encoding.PEM).decode()


PEM_KEY, PEM_CERT = _keypair()


def token(**over) -> str:
    now = int(time.time())
    claims = {"iss": f"https://securetoken.google.com/{PROJECT}", "aud": PROJECT, "sub": "uid-1", "iat": now - 5,
              "exp": now + 3600, "auth_time": now - 5, "email": "Doc@Hospital.org", "email_verified": True}
    claims.update(over)
    claims = {k: v for k, v in claims.items() if v is not None}
    signer = crypt.RSASigner.from_string(PEM_KEY, key_id=KID)
    return jwt.encode(signer, claims).decode()


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    root = tmp_path / "data"
    (root / "jobs").mkdir(parents=True)
    monkeypatch.setattr(server, "JOBS", root / "jobs")
    monkeypatch.setattr(server, "AUDIT_LOG", root / "audit.log")
    if hasattr(server, "_STORES"):
        monkeypatch.setattr(server, "_STORES", {})
    monkeypatch.setenv("CTAPP_AUTH", "session")
    monkeypatch.setenv("CTAPP_SESSION_SECRET", SECRET)
    monkeypatch.setenv("CTAPP_FIREBASE_PROJECT_ID", PROJECT)
    monkeypatch.setenv("CTAPP_FIREBASE_API_KEY", "web-key")
    for k in ("CTAPP_DEV", "CTAPP_ALLOWED_EMAILS", "CTAPP_PROXY_SECRET"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(session, "_fetch_certs", lambda: ({KID: PEM_CERT}, 3600.0))
    session._certs.update(keys=None, until=0.0)
    return root


@pytest.fixture
def client():
    return TestClient(server.app, base_url="https://testserver")


def _sign_in(client, tok=None):
    return client.post("/api/session", json={"id_token": tok or token()}, headers={"Origin": "https://testserver"})


def test_valid_token_sets_a_secure_httponly_cookie(client):
    r = _sign_in(client)
    assert r.status_code == 200, r.text
    assert r.json()["email"] == "doc@hospital.org"
    c = r.headers["set-cookie"]
    assert c.startswith(session.SESSION_COOKIE + "=")
    for part in ("HttpOnly", "Secure", "SameSite=lax", "Path=/"):
        assert part.lower() in c.lower()
    assert client.get("/api/session").json() == {"signed_in": True, "email": "doc@hospital.org"}


@pytest.mark.parametrize("over,status", [
    ({"aud": "other"}, 401),
    ({"iss": "https://securetoken.google.com/other"}, 401),
    ({"exp": int(time.time()) - 600}, 401),
    ({"auth_time": int(time.time()) + 3600}, 401),
    ({"sub": ""}, 401),
    ({"email_verified": False}, 403),
    ({"email": None}, 403),
])
def test_bad_tokens_are_refused(client, over, status):
    r = _sign_in(client, token(**over))
    assert r.status_code == status, r.text
    assert "set-cookie" not in r.headers


def test_token_signed_by_another_key_is_refused(client, monkeypatch):
    other_key, _ = _keypair()
    signer = crypt.RSASigner.from_string(other_key, key_id=KID)
    now = int(time.time())
    forged = jwt.encode(signer, {"iss": f"https://securetoken.google.com/{PROJECT}", "aud": PROJECT, "sub": "x",
                                 "iat": now, "exp": now + 600, "auth_time": now, "email": "a@b.c",
                                 "email_verified": True}).decode()
    assert _sign_in(client, forged).status_code == 401


def test_garbage_and_missing_tokens(client):
    assert _sign_in(client, "not-a-jwt").status_code == 401
    assert client.post("/api/session", json={}, headers={"Origin": "https://testserver"}).status_code == 400


def test_cross_site_sign_in_is_refused(client):
    r = client.post("/api/session", json={"id_token": token()}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403


def test_allowlist_limits_the_pilot(client, monkeypatch):
    monkeypatch.setenv("CTAPP_ALLOWED_EMAILS", "someone@else.org, @clinic.in")
    assert _sign_in(client).status_code == 403
    assert _sign_in(client, token(email="dr@clinic.in")).status_code == 200
    # a cookie issued before the allowlist changed stops working
    monkeypatch.setenv("CTAPP_ALLOWED_EMAILS", "someone@else.org")
    assert client.get("/api/session").json()["signed_in"] is False


def test_proxy_headers_are_ignored_in_session_mode(client):
    r = client.post("/api/jobs", params={"name": "x.png", **CONSENT},
                    headers={"X-Auth-Request-Email": "attacker@example.org",
                             "X-Goog-Authenticated-User-Email": "accounts.google.com:attacker@example.org"})
    assert r.status_code == 401


def test_jobs_belong_to_the_signed_in_doctor(client):
    _sign_in(client)
    r = client.post("/api/jobs", params={"name": "x.png", **CONSENT})
    assert r.status_code == 200, r.text
    job = r.json()["job"]
    assert client.get(f"/api/jobs/{job}").status_code == 200
    other = TestClient(server.app, base_url="https://testserver")
    _sign_in(other, token(email="other@hospital.org", sub="uid-2"))
    assert other.get(f"/api/jobs/{job}").status_code == 404
    anon = TestClient(server.app, base_url="https://testserver")
    assert anon.get(f"/api/jobs/{job}").status_code == 401


def test_tampered_or_expired_cookie_is_rejected(monkeypatch):
    value, _ = session.make_cookie_value("doc@hospital.org")
    assert session.read_cookie_value(value) == "doc@hospital.org"
    body, sig = value.split(".")
    forged_body = session._b64(json.dumps({"e": "boss@hospital.org", "x": 2**40}).encode())
    assert session.read_cookie_value(f"{forged_body}.{sig}") is None
    assert session.read_cookie_value(value, now=time.time() + 13 * 3600) is None
    monkeypatch.setenv("CTAPP_SESSION_SECRET", "t" * 40)
    assert session.read_cookie_value(value) is None


def test_sign_out_clears_the_cookie(client):
    _sign_in(client)
    r = client.delete("/api/session")
    assert r.status_code == 200 and session.SESSION_COOKIE in r.headers["set-cookie"]
    assert client.get("/api/session").json()["signed_in"] is False


def test_sign_in_and_out_are_audited_without_the_email(client, env):
    _sign_in(client)
    client.delete("/api/session")
    log = (env / "audit.log").read_text()
    assert '"sign-in"' in log and '"sign-out"' in log and "hospital.org" not in log.lower()


def test_config_exposes_only_public_sign_in_settings(client):
    cfg = client.get("/api/config").json()
    assert cfg["auth"] == "session"
    assert cfg["signin"]["firebase"] == {"apiKey": "web-key", "authDomain": "", "projectId": PROJECT}
    assert SECRET not in json.dumps(cfg)


def test_session_mode_needs_a_secret_and_project(monkeypatch):
    monkeypatch.setenv("CTAPP_SESSION_SECRET", "short")
    with pytest.raises(RuntimeError, match="CTAPP_SESSION_SECRET"):
        session.check_config()
    monkeypatch.setenv("CTAPP_SESSION_SECRET", SECRET)
    monkeypatch.setenv("CTAPP_FIREBASE_PROJECT_ID", "")
    with pytest.raises(RuntimeError, match="PROJECT_ID"):
        session.check_config()


def test_proxy_mode_is_unchanged(monkeypatch):
    monkeypatch.setenv("CTAPP_AUTH", "proxy")
    assert auth.identity({"X-Auth-Request-Email": "a@b.c"}) == "a@b.c"
    assert auth.identity({"cookie": f"{session.SESSION_COOKIE}=x.y"}) is None
