"""DW-2 (ANN-83) caching of result files, with ANN-30 access kept. Synthetic data only.

* result files: strong content-hash ETag; ``private, max-age=31536000, immutable`` only for ``?v=<that hash>``,
  otherwise ``private, no-cache`` (revalidated, so access is re-checked); 304 on ``If-None-Match``;
* JSON documents list ``file_versions`` and are always revalidated; gzip when accepted;
* API answers, refusals and errors stay ``no-store``; other users still get 404, the signed-out 401;
* delete answers ``Clear-Site-Data: "cache"`` and every result URL (versioned or not) is 404 afterwards;
* ``/api/config`` gives a per-user ``cache_key``; ``/api/session/clear-cache`` clears the browser cache;
* the preview publishes the small progressive volume ``ct_small``.
"""
from __future__ import annotations

import gzip
import io
import json
import os
import tempfile

import numpy as np
import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
from PIL import Image  # noqa: E402

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import http_cache, server  # noqa: E402

from ctapp_helpers import ALICE, BOB, CONSENT  # noqa: E402

IMMUTABLE = "private, max-age=31536000, immutable"
REVALIDATE = "private, no-cache"


class _Queue:
    def __init__(self):
        self.items = []

    def put(self, job):
        self.items.append(job)

    def qsize(self):
        return len(self.items)


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path / "jobs")
    (tmp_path / "jobs").mkdir()
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    monkeypatch.setattr(server, "work", _Queue())
    monkeypatch.delenv("CTAPP_DEV", raising=False)  # production mode: identities from the proxy header
    return TestClient(server.app)


def _png() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (16, 12), 80).save(buf, format="PNG")
    return buf.getvalue()


def _job(client, headers=ALICE) -> str:
    """A finished X-ray job, plus a compressible stand-in model file and a sub-folder file in its result."""
    job = client.post("/api/jobs", params={"name": "image.png", **CONSENT}, headers=headers).json()["job"]
    client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=_png(), headers=headers)
    client.post(f"/api/jobs/{job}/start", headers=headers)
    server._process(job)
    res = server.JOBS / job / "result"
    (res / "combined_web.glb").write_bytes(b"glTF" + bytes(range(256)) * 400)
    (res / "draft").mkdir()
    (res / "draft" / "combined_web.glb").write_bytes(b"draft" * 500)
    (res / "draft" / "manifest.json").write_text(json.dumps({"version": 1, "stage": "draft"}))
    return job


def test_result_file_headers_etag_and_immutable_only_for_the_content_version(client):
    job = _job(client)
    url = f"/results/{job}/xray.png"
    r = client.get(url, headers=ALICE)
    assert r.status_code == 200
    tag = r.headers["etag"].strip('"')
    assert len(tag) == 32 and tag == http_cache.etag_for(server.JOBS / job / "result" / "xray.png")
    assert r.headers["cache-control"] == REVALIDATE and "pragma" not in r.headers
    v = client.get(url, params={"v": tag}, headers=ALICE)
    assert v.status_code == 200 and v.headers["cache-control"] == IMMUTABLE and v.content == r.content
    stale = client.get(url, params={"v": "0" * 32}, headers=ALICE)  # e.g. after a retry rewrote the file
    assert stale.headers["cache-control"] == REVALIDATE
    # conditional request: unchanged -> 304 with no body, same caching headers
    nm = client.get(url, headers={**ALICE, "If-None-Match": r.headers["etag"]})
    assert nm.status_code == 304 and nm.content == b"" and nm.headers["cache-control"] == REVALIDATE


def test_json_documents_list_file_versions_and_are_always_revalidated(client):
    job = _job(client)
    r = client.get(f"/results/{job}/manifest.json", headers=ALICE)
    doc = r.json()
    assert r.headers["cache-control"] == REVALIDATE
    res = server.JOBS / job / "result"
    assert doc["file_versions"]["xray.png"] == http_cache.etag_for(res / "xray.png")
    assert doc["file_versions"]["combined_web.glb"] == http_cache.etag_for(res / "combined_web.glb")
    assert doc["file_versions"]["draft/combined_web.glb"]
    assert not any(k.endswith(".json") for k in doc["file_versions"])  # documents are never immutable
    # even with a v parameter a document is revalidated
    assert client.get(f"/results/{job}/manifest.json", params={"v": "x"}, headers=ALICE).headers["cache-control"] == REVALIDATE
    # the draft's document lists its files relative to the draft folder, as the viewer resolves them
    d = client.get(f"/results/{job}/draft/manifest.json", headers=ALICE).json()
    assert set(d["file_versions"]) == {"combined_web.glb"}
    nm = client.get(f"/results/{job}/manifest.json", headers={**ALICE, "If-None-Match": r.headers["etag"]})
    assert nm.status_code == 304


def test_gzip_when_accepted_with_its_own_etag(client):
    job = _job(client)
    url = f"/results/{job}/combined_web.glb"
    raw = (server.JOBS / job / "result" / "combined_web.glb").read_bytes()
    plain = client.get(url, headers={**ALICE, "Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.content == raw
    packed = client.get(url, headers={**ALICE, "Accept-Encoding": "gzip, br"})
    assert packed.headers["content-encoding"] == "gzip" and packed.content == raw  # httpx decodes it
    assert packed.headers["etag"] != plain.headers["etag"] and packed.headers["vary"] == "Accept-Encoding"
    assert int(packed.headers["content-length"]) < len(raw)
    assert packed.headers["content-type"] == "model/gltf-binary"
    # the gzip copy lives outside result/ and is not served by name
    assert list((server.JOBS / job / http_cache.CACHE_DIR).glob("*.gz"))
    assert client.get(f"/results/{job}/../{http_cache.CACHE_DIR}/x.gz", headers=ALICE).status_code == 404
    # already-compressed formats are sent as they are
    png = client.get(f"/results/{job}/xray.png", headers={**ALICE, "Accept-Encoding": "gzip"})
    assert "content-encoding" not in png.headers
    js = client.get(f"/results/{job}/manifest.json", headers={**ALICE, "Accept-Encoding": "gzip"})
    assert "file_versions" in js.json()


def test_other_users_and_signed_out_requests_get_no_cacheable_answer(client):
    job = _job(client)
    tag = http_cache.etag_for(server.JOBS / job / "result" / "xray.png")
    for url in (f"/results/{job}/xray.png?v={tag}", f"/results/{job}/manifest.json", f"/results/{job}/combined_web.glb"):
        r = client.get(url, headers=BOB)
        assert r.status_code == 404 and r.headers["cache-control"] == "no-store", url
        assert "etag" not in r.headers
        anon = client.get(url)
        assert anon.status_code == 401 and anon.headers["cache-control"] == "no-store"
    missing = client.get(f"/results/{job}/nope.bin", headers=ALICE)
    assert missing.status_code == 404 and missing.headers["cache-control"] == "no-store"
    st = client.get(f"/api/jobs/{job}", headers=ALICE)
    assert st.headers["cache-control"] == "no-store"


def test_delete_clears_the_browser_cache_and_every_url_404s(client):
    job = _job(client)
    tag = http_cache.etag_for(server.JOBS / job / "result" / "xray.png")
    assert client.get(f"/results/{job}/combined_web.glb", headers={**ALICE, "Accept-Encoding": "gzip"}).status_code == 200
    r = client.delete(f"/api/jobs/{job}", headers=ALICE)
    assert r.status_code == 200
    assert r.headers["clear-site-data"] == '"cache"' and r.headers["cache-control"] == "no-store"
    assert not (server.JOBS / job).exists()  # result, gzip copies and all
    for url in (f"/results/{job}/xray.png", f"/results/{job}/xray.png?v={tag}", f"/results/{job}/manifest.json"):
        g = client.get(url, headers=ALICE)
        assert g.status_code == 404 and g.headers["cache-control"] == "no-store"
        assert client.get(url, headers={**ALICE, "If-None-Match": f'"{tag}"'}).status_code == 404


def test_retry_drops_the_gzip_copies(client):
    job = _job(client)
    client.get(f"/results/{job}/combined_web.glb", headers={**ALICE, "Accept-Encoding": "gzip"})
    d = server.JOBS / job
    st = json.loads((d / "status.json").read_text())
    st.update(state="failed", error_class="internal")
    (d / "status.json").write_text(json.dumps(st))
    (d / "upload.png").write_bytes(_png())
    assert client.post(f"/api/jobs/{job}/retry", headers=ALICE).status_code == 200
    assert not (d / http_cache.CACHE_DIR).exists() and not (d / "result").exists()


def test_config_cache_key_is_per_user_and_clear_cache_endpoint(client):
    a = client.get("/api/config", headers=ALICE).json()["cache_key"]
    b = client.get("/api/config", headers=BOB).json()["cache_key"]
    assert a and b and a != b and len(a) == 16
    assert "alice" not in a and client.get("/api/config", headers=ALICE).json()["cache_key"] == a
    assert client.get("/api/config").json()["cache_key"] is None
    r = client.post("/api/session/clear-cache")
    assert r.status_code == 204 and r.headers["clear-site-data"] == '"cache"'


def test_preview_publishes_the_small_progressive_volume(tmp_path, monkeypatch):
    import SimpleITK as sitk

    monkeypatch.setattr(server, "JOBS", tmp_path / "jobs")
    job = "ab" * 12
    d = tmp_path / "jobs" / job
    d.mkdir(parents=True)
    arr = (np.random.default_rng(1).normal(0, 50, (300, 160, 200)) + 40).astype(np.int16)
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing((0.8, 0.8, 1.0))
    sitk.WriteImage(img, str(d / "ct.nii.gz"), True)
    server._write_preview(job, d, d / "ct.nii.gz", 0.0)
    p = json.loads((d / "result" / "preview.json").read_text())
    assert p["volumes"]["ct_small"] == "ct_small.nii.gz"
    small = sitk.ReadImage(str(d / "result" / "ct_small.nii.gz"))
    size = small.GetSize()
    assert max(size) <= server.SMALL_MAX_DIM and np.prod(size) <= server.SMALL_MAX_VOXELS
    assert small.GetPixelID() == sitk.sitkInt16  # HU kept: the bone / soft-tissue presets apply unchanged
    # same physical extent (block means keep the field of view)
    ext = [n * s for n, s in zip(img.GetSize(), img.GetSpacing())]
    sext = [n * s for n, s in zip(size, small.GetSpacing())]
    assert np.allclose(ext, sext, rtol=0.05)
    assert p["small_volume"]["bytes"] < (d / "result" / "ct_render.nii.gz").stat().st_size


def test_small_volume_is_skipped_for_a_volume_that_is_already_small(tmp_path):
    import SimpleITK as sitk

    img = sitk.Image([40, 40, 30], sitk.sitkInt16)
    assert server._small_volume(img, tmp_path / "s.nii.gz") is None
    assert not (tmp_path / "s.nii.gz").exists()


def test_gzip_copy_is_skipped_when_it_does_not_pay(tmp_path):
    f = tmp_path / "x.glb"
    f.write_bytes(os.urandom(4096))
    assert http_cache.gzip_copy(f, http_cache.etag_for(f), tmp_path / "c") is None
    assert http_cache.accepts_gzip("gzip;q=0") is False and http_cache.accepts_gzip("br, gzip") is True
    assert gzip.decompress(gzip.compress(b"a" * 2000)) == b"a" * 2000


def test_content_hashes_survive_a_server_restart(client, monkeypatch):
    job = _job(client)
    f = server.JOBS / job / "result" / "xray.png"
    tag = http_cache.etag_for(f)
    monkeypatch.setattr(http_cache, "_HASHES", type(http_cache._HASHES)())  # a restarted server
    calls = []
    real = http_cache.hashlib.sha256
    monkeypatch.setattr(http_cache.hashlib, "sha256", lambda *a: calls.append(1) or real(*a))
    assert http_cache.etag_for(f) == tag and calls == []  # read back from <job>/http_cache/etags/, not re-hashed
    f.write_bytes(f.read_bytes() + b"x")  # changed content: hashed again
    assert http_cache.etag_for(f) != tag and calls
