"""Demo 003 (ANN-33): the CTAPP_DEV=1 server behind a Cloudflare quick tunnel. Synthetic data only.

``cloudflared tunnel --url http://localhost:PORT`` connects to the server on the loopback socket and relays the
phone's request with ``Host: <random>.trycloudflare.com``, ``CF-Connecting-IP``, ``CF-Ray``, ``X-Forwarded-For``
and ``X-Forwarded-Proto: https``. These tests start the REAL server (``python -m emgmirror.ctapp.server``, the
runbook command, a real uvicorn socket) and send exactly such requests:

* dev mode decides "localhost only" from the socket the request arrived on, never from the ``Host`` header;
* relayed requests (forwarding headers) are refused in plain dev mode and served with ``CTAPP_DEV_TUNNEL=1``,
  which prints a loud warning at startup;
* production sign-in is not weakened: without ``CTAPP_DEV`` a relayed request still needs the proxy identity.
"""
from __future__ import annotations

import io
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pytest
from PIL import Image

from ctapp_helpers import CONSENT

pytest.importorskip("uvicorn")

SRC = Path(__file__).resolve().parents[1] / "src"
TUNNEL = {
    "Host": "random-words-example.trycloudflare.com",
    "CF-Connecting-IP": "203.0.113.7",
    "CF-Ray": "8f0c0ffee0000000-BOM",
    "CF-IPCountry": "IN",
    "X-Forwarded-For": "203.0.113.7",
    "X-Forwarded-Proto": "https",
    "CF-Visitor": '{"scheme":"https"}',
}


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self, tmp: Path, **env: str):
        self.port = _free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.log = tmp / f"server-{self.port}.log"
        full = {k: v for k, v in os.environ.items() if k not in ("CTAPP_DEV", "CTAPP_DEV_TUNNEL", "HOST")}
        full.update(PYTHONPATH=str(SRC), CTAPP_DATA=str(tmp / f"data-{self.port}"), PORT=str(self.port),
                    PYTHONUNBUFFERED="1", CTAPP_WEB=str(tmp / "web"), **env)
        (tmp / "web").mkdir(exist_ok=True)
        (tmp / "web" / "index.html").write_text("<!doctype html><title>viewer</title>")
        if "CTAPP_DEV" not in env:
            full["HOST"] = "127.0.0.1"
        self.fh = self.log.open("w")
        self.proc = subprocess.Popen([sys.executable, "-m", "emgmirror.ctapp.server"], env=full, stdout=self.fh,
                                     stderr=subprocess.STDOUT)
        t0 = time.time()
        while True:
            if self.proc.poll() is not None:
                raise AssertionError(f"server exited: {self.log.read_text()}")
            try:
                if self.request("GET", "/api/health")[0] == 200:
                    break
            except OSError:
                pass
            if time.time() - t0 > 60:
                raise AssertionError(f"server did not start: {self.log.read_text()}")
            time.sleep(0.2)

    def request(self, method: str, path: str, headers: dict | None = None, body: bytes | None = None):
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.fh.close()


@pytest.fixture
def start(tmp_path):
    servers = []

    def _start(**env):
        s = Server(tmp_path, **env)
        servers.append(s)
        return s

    yield _start
    for s in servers:
        s.stop()


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (40, 30), 90).save(buf, format="PNG")
    return buf.getvalue()


def _create(s: Server, headers: dict) -> tuple[int, dict]:
    q = urllib.parse.urlencode({"name": "xray.png", **CONSENT})
    code, body = s.request("POST", f"/api/jobs?{q}", headers)
    return code, json.loads(body or b"{}")



def test_dev_mode_checks_the_socket_not_the_host_header(start):
    s = start(CTAPP_DEV="1")
    # a Host header naming a public tunnel host, but no forwarding headers: still this computer's own request
    code, body = _create(s, {"Host": TUNNEL["Host"]})
    assert code == 200, body
    assert "WARNING" not in s.log.read_text()


def test_dev_mode_refuses_tunnel_traffic_without_the_opt_in(start):
    s = start(CTAPP_DEV="1")
    code, body = _create(s, TUNNEL)
    assert code == 403
    assert "CTAPP_DEV_TUNNEL=1" in body["detail"]
    for name in ("CF-Connecting-IP", "X-Forwarded-For", "CF-Ray"):  # any one forwarding header is enough
        assert _create(s, {"Host": TUNNEL["Host"], name: TUNNEL[name]})[0] == 403, name
    # the page itself and the public endpoints still load (the upload then shows the message above)
    assert s.request("GET", "/", TUNNEL)[0] == 200
    assert s.request("GET", "/api/config", TUNNEL)[0] == 200


def test_dev_tunnel_opt_in_serves_the_whole_xray_flow_and_warns_loudly(start):
    s = start(CTAPP_DEV="1", CTAPP_DEV_TUNNEL="1")
    log = s.log.read_text()
    assert "CTAPP_DEV_TUNNEL=1" in log and "NO sign-in" in log and "!" * 50 in log
    code, body = _create(s, TUNNEL)
    assert code == 200, body
    job = body["job"]
    assert s.request("PUT", f"/api/jobs/{job}/part?n=0", TUNNEL, _png())[0] == 200
    assert s.request("POST", f"/api/jobs/{job}/start", TUNNEL)[0] == 200
    t0 = time.time()
    while True:
        st = json.loads(s.request("GET", f"/api/jobs/{job}", TUNNEL)[1])
        if st["state"] in ("done", "failed"):
            break
        assert time.time() - t0 < 60
        time.sleep(0.2)
    assert st["state"] == "done", st
    assert s.request("GET", f"/results/{job}/xray.png", TUNNEL)[0] == 200
    confirm = json.dumps({"region": "knee", "view": "AP", "side": "L", "flipped": False}).encode()
    code, body = s.request("POST", f"/api/jobs/{job}/xray/confirm", {**TUNNEL, "content-type": "application/json"},
                           confirm)
    assert code == 200, body
    assert s.request("DELETE", f"/api/jobs/{job}", TUNNEL)[0] == 200
    assert s.request("GET", f"/api/jobs/{job}", TUNNEL)[0] == 404


def test_tunnel_flag_does_not_weaken_production_sign_in(start):
    s = start(CTAPP_DEV_TUNNEL="1")  # no CTAPP_DEV: production mode, the flag means nothing
    assert "WARNING" not in s.log.read_text()
    assert _create(s, TUNNEL)[0] == 401
    assert _create(s, {})[0] == 401
    code, body = _create(s, {**TUNNEL, "X-Auth-Request-Email": "alice@example.org"})
    assert code == 200, body  # the authenticating proxy's identity is still what signs a user in


def test_tunnel_opt_in_needs_dev_mode_and_its_exact_value(monkeypatch):
    from emgmirror.ctapp import auth

    monkeypatch.setenv("CTAPP_DEV_TUNNEL", "1")
    monkeypatch.delenv("CTAPP_DEV", raising=False)
    assert not auth.dev_tunnel() and auth.startup_warning() is None
    monkeypatch.setenv("CTAPP_DEV", "1")
    assert auth.dev_tunnel() and "NO sign-in" in auth.startup_warning()
    monkeypatch.setenv("CTAPP_DEV_TUNNEL", "yes")
    assert not auth.dev_tunnel()
    assert auth.forwarded({"x-forwarded-for": "1.2.3.4"}) and not auth.forwarded({"host": "a.trycloudflare.com"})
