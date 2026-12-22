"""Doctor sign-in with Google Identity Platform (Firebase Auth) and a server session cookie (ANN-30, launch plan).

Turned on with ``CTAPP_AUTH=session``. The sign-in page (``/signin.html``) signs the doctor in with Google,
Microsoft or an e-mail link through Identity Platform in the browser, then posts the resulting ID token to
``POST /api/session``. The server verifies the token itself (no Admin SDK, no service-account key):

* RS256, signed by a key from ``CERTS_URL`` (cached per its ``Cache-Control: max-age``);
* ``aud`` = ``CTAPP_FIREBASE_PROJECT_ID``, ``iss`` = ``https://securetoken.google.com/<project>``;
* ``exp`` in the future, ``iat`` and ``auth_time`` in the past, ``sub`` non-empty;
* an e-mail address that the provider verified (``email_verified``), and, when ``CTAPP_ALLOWED_EMAILS`` is set,
  on that allowlist (full addresses or ``@domain`` entries, comma separated): the invite-only pilot.

It then sets ``SESSION_COOKIE``: the e-mail address and an expiry, signed with HMAC-SHA256 under
``CTAPP_SESSION_SECRET``. The cookie is ``HttpOnly``, ``Secure``, ``SameSite=Lax`` and lasts ``CTAPP_SESSION_HOURS``
(default 12). Every request then carries it automatically, including image, mesh and volume loads that cannot set
an ``Authorization`` header. In this mode the proxy identity headers are ignored, so they cannot be forged.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
import urllib.request
from http.cookies import SimpleCookie

CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com"
SESSION_COOKIE = "__Host-ctapp_session"
_MAX_AGE = re.compile(r"max-age=(\d+)")
_certs: dict = {"keys": None, "until": 0.0}
_certs_lock = threading.Lock()


class SignInError(Exception):
    """The ID token or the account is not accepted. ``status`` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 401):
        super().__init__(message)
        self.status = status


def enabled() -> bool:
    return os.environ.get("CTAPP_AUTH", "proxy").strip().lower() == "session"


def project_id() -> str:
    return os.environ.get("CTAPP_FIREBASE_PROJECT_ID", "").strip()


def _secret() -> bytes:
    s = os.environ.get("CTAPP_SESSION_SECRET", "")
    if len(s) < 32:
        raise RuntimeError("CTAPP_AUTH=session needs CTAPP_SESSION_SECRET (at least 32 random characters).")
    return s.encode()


def session_hours() -> float:
    try:
        return min(72.0, max(0.25, float(os.environ.get("CTAPP_SESSION_HOURS", "12"))))
    except ValueError:
        return 12.0


def check_config() -> None:
    """Refuse to start in session mode without the settings it needs."""
    if not enabled():
        return
    _secret()
    if not project_id():
        raise RuntimeError("CTAPP_AUTH=session needs CTAPP_FIREBASE_PROJECT_ID.")


def public_config() -> dict:
    """What the sign-in page needs (all public values; the API key of a web app is not a secret)."""
    return {
        "mode": "session" if enabled() else "proxy",
        "firebase": {
            "apiKey": os.environ.get("CTAPP_FIREBASE_API_KEY", ""),
            "authDomain": os.environ.get("CTAPP_FIREBASE_AUTH_DOMAIN", ""),
            "projectId": project_id(),
        } if enabled() else None,
        "providers": [p.strip() for p in os.environ.get("CTAPP_SIGNIN_PROVIDERS", "google,microsoft,email").split(",")
                      if p.strip()],
    }


# ------------------------------------------------------------------ ID token verification
def _fetch_certs() -> tuple[dict, float]:
    with urllib.request.urlopen(CERTS_URL, timeout=10) as r:  # noqa: S310 - fixed https URL
        body = json.loads(r.read().decode())
        m = _MAX_AGE.search(r.headers.get("Cache-Control", ""))
    return body, float(m.group(1)) if m else 3600.0


def _certs_now(fetch=None) -> dict:
    with _certs_lock:
        if _certs["keys"] is None or time.time() >= _certs["until"]:
            keys, max_age = (fetch or _fetch_certs)()
            _certs["keys"], _certs["until"] = keys, time.time() + max_age
        return _certs["keys"]


def allowed(email: str) -> bool:
    raw = os.environ.get("CTAPP_ALLOWED_EMAILS", "").strip()
    if not raw:
        return True
    email = email.strip().lower()
    for entry in (e.strip().lower() for e in raw.split(",")):
        if entry and (email == entry or (entry.startswith("@") and email.endswith(entry))):
            return True
    return False


def verify_id_token(token: str, *, now: float | None = None, fetch=None) -> str:
    """The verified e-mail address in an Identity Platform ID token; raises ``SignInError`` otherwise."""
    from google.auth import exceptions as gexc  # noqa: PLC0415 - only needed in session mode
    from google.auth import jwt as gjwt  # noqa: PLC0415

    project = project_id()
    if not project:
        raise SignInError("Sign-in is not configured.", 503)
    try:
        header = gjwt.decode_header(token)
    except (ValueError, gexc.GoogleAuthError) as e:
        raise SignInError("Invalid sign-in token.") from e
    if header.get("alg") != "RS256":
        raise SignInError("Invalid sign-in token.")
    certs = _certs_now(fetch)
    if header.get("kid") not in certs:  # keys rotate: refresh once
        with _certs_lock:
            _certs["until"] = 0.0
        certs = _certs_now(fetch)
        if header.get("kid") not in certs:
            raise SignInError("Invalid sign-in token.")
    try:
        claims = gjwt.decode(token, certs=certs, audience=project, clock_skew_in_seconds=60)
    except (ValueError, gexc.GoogleAuthError) as e:
        raise SignInError("Invalid or expired sign-in token.") from e
    t = time.time() if now is None else now
    if claims.get("iss") != f"https://securetoken.google.com/{project}":
        raise SignInError("Invalid sign-in token.")
    if not claims.get("sub") or not isinstance(claims.get("sub"), str):
        raise SignInError("Invalid sign-in token.")
    if float(claims.get("auth_time", t + 3600)) > t + 60:
        raise SignInError("Invalid sign-in token.")
    email = (claims.get("email") or "").strip()
    if not email or claims.get("email_verified") is not True:
        raise SignInError("This account has no verified e-mail address.", 403)
    if not allowed(email):
        raise SignInError("This account is not invited to the pilot yet.", 403)
    return email.lower()


# ------------------------------------------------------------------ session cookie
def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def make_cookie_value(email: str, now: float | None = None) -> tuple[str, int]:
    exp = int((time.time() if now is None else now) + session_hours() * 3600)
    body = _b64(json.dumps({"e": email, "x": exp}, separators=(",", ":")).encode())
    sig = _b64(hmac.new(_secret(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}", exp


def read_cookie_value(value: str, now: float | None = None) -> str | None:
    """The e-mail address in a valid, unexpired session cookie value, else ``None``."""
    try:
        body, sig = value.split(".", 1)
        want = _b64(hmac.new(_secret(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, want):
            return None
        data = json.loads(_unb64(body))
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict) or int(data.get("x", 0)) <= (time.time() if now is None else now):
        return None
    email = data.get("e")
    if not isinstance(email, str) or not email or not allowed(email):
        return None
    return email


def identity_from_headers(headers) -> str | None:
    raw = headers.get("cookie") or ""
    if not raw:
        return None
    jar = SimpleCookie()
    try:
        jar.load(raw)
    except Exception:  # noqa: BLE001 - a malformed cookie header is just "not signed in"
        return None
    morsel = jar.get(SESSION_COOKIE)
    return read_cookie_value(morsel.value) if morsel else None


def set_cookie(response, value: str, exp: int) -> None:
    response.set_cookie(SESSION_COOKIE, value, max_age=max(0, exp - int(time.time())), path="/", secure=True,
                        httponly=True, samesite="lax")


def clear_cookie(response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/", secure=True, httponly=True, samesite="lax")
