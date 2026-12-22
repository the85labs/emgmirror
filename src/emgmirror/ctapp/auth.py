"""Who is asking: identity for the upload app (ANN-30).

Two ways to sign in. ``CTAPP_AUTH=session`` (chosen for the launch): doctors sign in with Google Identity
Platform and the server keeps a signed session cookie, see ``session.py``. ``CTAPP_AUTH=proxy`` (the default): sign-in
is delegated to an authenticating reverse proxy (oauth2-proxy, Google IAP, ...) and this module reads the identity
the proxy asserts, as described below.

Production (the default)
    The user's identity is the e-mail address in a trusted request header set by the proxy:

    * ``CTAPP_AUTH_HEADER`` (default ``X-Auth-Request-Email``, oauth2-proxy's header), or
    * ``X-Goog-Authenticated-User-Email`` (Google IAP; its ``accounts.google.com:`` prefix is stripped).

    **The server must only be reachable through that proxy.** Anyone who can reach the app directly can set the
    header themselves. As a second line of defence, set ``CTAPP_PROXY_SECRET`` to a random value and configure the
    proxy to send it in ``CTAPP_PROXY_SECRET_HEADER`` (default ``X-Ctapp-Proxy-Secret``); requests without the
    matching value are then treated as anonymous (401), so a direct hit that bypasses the proxy is rejected.

    A request with no identity gets 401 on every job route (``requires_user``).

Development (``CTAPP_DEV=1`` only)
    Requests without a proxy header act as a fixed local user (``DEV_USER``). In this mode the server refuses to
    bind to, or serve on, anything but a loopback address (``check_bind_host``, ``serving_on_loopback``). The
    check reads the address the connection was accepted on (the socket), never the ``Host`` header.

    A request that a local forwarder relayed from elsewhere (it carries ``CF-Connecting-IP``, ``CF-Ray``,
    ``X-Forwarded-For``, ``X-Forwarded-Host``, ``Forwarded`` or ``X-Real-IP``, see ``FORWARD_HEADERS``) also
    arrives on the loopback socket, but it comes from another machine. Dev mode refuses it (403) unless
    ``CTAPP_DEV_TUNNEL=1`` is set too (``dev_tunnel``): the Demo 003 opt-in for a Cloudflare quick tunnel
    (``cloudflared tunnel --url http://localhost:PORT``, see ``docs/ct_platform/DEMO_003_RUNBOOK.md``). With it,
    anyone who has the tunnel address acts as the one dev user, so the server prints a warning at startup.
    ``CTAPP_DEV_TUNNEL`` has no effect without ``CTAPP_DEV=1``; production sign-in never reads it.

Each job stores ``owner_id``, a salted hash of the identity (``owner_id()``), never the e-mail address itself.
``CTAPP_OWNER_SALT`` sets the salt (keep it stable: changing it orphans existing jobs).
"""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import os
import re

DEV_USER = "dev-user@localhost"
DEFAULT_HEADER = "X-Auth-Request-Email"
IAP_HEADER = "X-Goog-Authenticated-User-Email"
IAP_PREFIX = "accounts.google.com:"
DEFAULT_SECRET_HEADER = "X-Ctapp-Proxy-Secret"
_DEFAULT_SALT = "ctapp-owner-v1"
# Every X-ray / CT / MR job route: upload, status, series, start, retry, the X-ray confirm call and anything
# added later under /api/jobs, plus every result file. Matched by prefix so new routes are covered by default.
PROTECTED_PREFIXES = ("/api/jobs", "/results/")
_JOB_PATH = re.compile(r"^/(?:api/jobs|results)/([^/]+)(?:/|$)")
# Starlette's TestClient reports this as the server address; a real socket always reports an IP address.
_LOOPBACK_NAMES = {"localhost", "testserver"}


def dev_mode() -> bool:
    """True only with an explicit ``CTAPP_DEV=1`` (read per call, so tests and operators can switch it)."""
    return os.environ.get("CTAPP_DEV", "") == "1"


# Headers a forwarder adds when it relays a request from another machine (Cloudflare Tunnel, nginx, ...).
FORWARD_HEADERS = ("cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip")


def dev_tunnel() -> bool:
    """``CTAPP_DEV=1`` and ``CTAPP_DEV_TUNNEL=1``: dev mode also serves requests a local tunnel relays (Demo 003)."""
    return dev_mode() and os.environ.get("CTAPP_DEV_TUNNEL", "") == "1"


def forwarded(headers) -> bool:
    """The request was relayed by a forwarder (it names another client or host)."""
    return any(headers.get(h) for h in FORWARD_HEADERS)


TUNNEL_WARNING = (
    "WARNING: CTAPP_DEV=1 with CTAPP_DEV_TUNNEL=1. There is NO sign-in: anyone who has the tunnel address can "
    "upload and act as the one development user. Use this only for a supervised demo, keep the address private, "
    "delete the demo uploads afterwards and stop the tunnel when the demo ends."
)


def startup_warning() -> str | None:
    """The loud startup banner for the tunnel opt-in (``None`` when it is not on)."""
    if not dev_tunnel():
        return None
    bar = "!" * 100
    return f"{bar}\n{TUNNEL_WARNING}\n{bar}"


def _identity_from_headers(headers) -> str | None:
    name = os.environ.get("CTAPP_AUTH_HEADER", DEFAULT_HEADER)
    value = (headers.get(name) or "").strip()
    if not value:
        value = (headers.get(IAP_HEADER) or "").strip()
        if value.startswith(IAP_PREFIX):
            value = value[len(IAP_PREFIX):]
    value = value.strip()
    return value or None


def proxy_secret_ok(headers) -> bool:
    """With ``CTAPP_PROXY_SECRET`` set, the request must carry it (constant-time compare)."""
    secret = os.environ.get("CTAPP_PROXY_SECRET", "")
    if not secret:
        return True
    got = headers.get(os.environ.get("CTAPP_PROXY_SECRET_HEADER", DEFAULT_SECRET_HEADER)) or ""
    return hmac.compare_digest(got.encode(), secret.encode())


def identity(headers) -> str | None:
    """The signed-in user's identity (an e-mail address), or ``None`` (401).

    With ``CTAPP_AUTH=session`` it comes only from the signed session cookie (``session.py``); proxy headers are
    then ignored, because nothing in front of the app would strip a forged one."""
    from emgmirror.ctapp import session  # noqa: PLC0415 - avoids an import cycle at module load

    if session.enabled():
        user = session.identity_from_headers(headers)
        return user or (DEV_USER if dev_mode() else None)
    if not proxy_secret_ok(headers):
        return None
    user = _identity_from_headers(headers)
    if user:
        return user
    return DEV_USER if dev_mode() else None


def owner_id(user: str) -> str:
    """Salted SHA-256 of the normalised identity: what a job stores as ``owner_id`` (never the raw e-mail)."""
    salt = os.environ.get("CTAPP_OWNER_SALT", _DEFAULT_SALT)
    return hmac.new(salt.encode(), user.strip().lower().encode(), hashlib.sha256).hexdigest()[:32]


def job_ref(job: str) -> str:
    """A one-way reference to a job id for records that outlive the job (the audit log). Operators can compute
    it from a job id they know; the job id cannot be read back from it, so a deleted job leaves no file naming it."""
    return hashlib.sha256(f"ctapp-job:{job}".encode()).hexdigest()[:24]


def requires_user(path: str) -> bool:
    return path.startswith(PROTECTED_PREFIXES)


def job_in_path(path: str) -> str | None:
    """The ``{job}`` segment of ``/api/jobs/{job}/...`` or ``/results/{job}/...`` (``None`` for ``/api/jobs``)."""
    m = _JOB_PATH.match(path)
    return m.group(1) if m else None


def _is_loopback(host: str | None) -> bool:
    if not host:
        return False
    h = host.strip("[]").lower()
    if h in _LOOPBACK_NAMES:
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def check_bind_host(host: str) -> None:
    """Refuse to start in dev mode on a non-loopback address (``CTAPP_DEV=1`` has no sign-in)."""
    if dev_mode() and (host == "testserver" or not _is_loopback(host)):
        raise SystemExit(f"CTAPP_DEV=1 runs without sign-in and may only bind to localhost, not {host!r}. "
                         "Use --host 127.0.0.1, or run behind the authenticating proxy without CTAPP_DEV.")


def serving_on_loopback(scope) -> bool:
    """The address this connection was accepted on is loopback (guards dev mode when started by plain uvicorn).

    ``scope["server"]`` is the socket's local address under uvicorn; the ``Host`` header plays no part (a tunnel
    sends ``Host: <name>.trycloudflare.com`` to ``127.0.0.1``)."""
    server = scope.get("server")
    if not server:
        return False
    return _is_loopback(str(server[0]))
