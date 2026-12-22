"""Persistent job storage (ANN-30, AC 11): jobs mirrored to a bucket survive a restart, and delete and the
retention sweep remove the bucket copy too. The bucket is an in-memory fake; no cloud access. Synthetic data only.
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")
os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import server, storage  # noqa: E402
from test_ctapp_delete import ALICE, _Queue, _ct_dicom_zip, _fake_pipeline, _start, _upload, _xray_dicom_bytes  # noqa: E402


class FakeBucket:
    def __init__(self):
        self.objects: dict[str, tuple[bytes, float]] = {}
        self.uploads = 0

    def list(self, prefix):
        return iter([(k, len(v[0])) for k, v in sorted(self.objects.items()) if k.startswith(prefix)])

    def list_prefixes(self, prefix):
        return iter(sorted({k[len(prefix):].split("/", 1)[0] for k in self.objects if k.startswith(prefix)}))

    def upload(self, key, src):
        self.objects[key] = (Path(src).read_bytes(), time.time())
        self.uploads += 1

    def download(self, key, dst):
        Path(dst).write_bytes(self.objects[key][0])

    def read_bytes(self, key):
        return self.objects[key][0] if key in self.objects else None

    def updated(self, key):
        return self.objects[key][1] if key in self.objects else None

    def delete(self, key):
        self.objects.pop(key, None)

    def delete_prefix(self, prefix):
        for k in [k for k in self.objects if k.startswith(prefix)]:
            del self.objects[k]


@pytest.fixture
def bucket():
    return FakeBucket()


@pytest.fixture
def data(tmp_path, monkeypatch, bucket):
    root = tmp_path / "data"
    (root / "jobs").mkdir(parents=True)
    monkeypatch.setattr(server, "JOBS", root / "jobs")
    monkeypatch.setattr(server, "AUDIT_LOG", root / "audit.log")
    monkeypatch.setattr(server, "work", _Queue())
    monkeypatch.setattr(server, "DRAFT", False)
    monkeypatch.setattr(server, "_STORES", {root / "jobs": storage.MirroredStorage(root / "jobs", bucket, "env1")})
    monkeypatch.delenv("CTAPP_DEV", raising=False)
    for k in ("CTAPP_PROXY_SECRET", "CTAPP_RETENTION_DAYS", "CTAPP_KEEP_CONSENT_AFTER_DELETE"):
        monkeypatch.delenv(k, raising=False)
    return root


@pytest.fixture
def client():
    return TestClient(server.app)


def _restart(data: Path, bucket, monkeypatch):
    """A redeploy: the instance disk is empty, a new store points at the same bucket."""
    shutil.rmtree(data)
    (data / "jobs").mkdir(parents=True)
    monkeypatch.setattr(server, "_STORES", {data / "jobs": storage.MirroredStorage(data / "jobs", bucket, "env1")})


def test_xray_job_survives_a_restart(data, client, tmp_path, bucket, monkeypatch):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).json()["state"] == "done"
    png = client.get(f"/results/{job}/xray.png", headers=ALICE)
    assert png.status_code == 200
    assert any(k.startswith(f"env1/jobs/{job}/") for k in bucket.objects)
    assert "env1/audit.log" in bucket.objects

    _restart(data, bucket, monkeypatch)
    assert not (data / "jobs" / job).exists()
    st = client.get(f"/api/jobs/{job}", headers=ALICE)
    assert st.status_code == 200 and st.json()["state"] == "done"
    again = client.get(f"/results/{job}/xray.png", headers=ALICE)
    assert again.status_code == 200 and again.content == png.content
    # still only the owner
    assert client.get(f"/api/jobs/{job}", headers={"X-Auth-Request-Email": "bob@example.org"}).status_code == 404


def test_ct_job_survives_a_restart(data, client, tmp_path, bucket, monkeypatch):
    monkeypatch.setattr(server, "_run", _fake_pipeline)
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).json()["state"] == "done"
    manifest = client.get(f"/results/{job}/manifest.json", headers=ALICE)
    assert manifest.status_code == 200

    _restart(data, bucket, monkeypatch)
    assert client.get(f"/results/{job}/manifest.json", headers=ALICE).content == manifest.content


def test_delete_removes_the_bucket_copy(data, client, tmp_path, bucket, monkeypatch):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    assert client.delete(f"/api/jobs/{job}", headers=ALICE).status_code == 200
    assert not [k for k in bucket.objects if job in k]
    assert all(job not in v[0].decode("utf-8", "replace") for v in bucket.objects.values())
    _restart(data, bucket, monkeypatch)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).status_code == 404
    assert client.get(f"/results/{job}/xray.png", headers=ALICE).status_code == 404


def test_sweep_deletes_expired_jobs_that_exist_only_in_the_bucket(data, client, tmp_path, bucket, monkeypatch):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    _restart(data, bucket, monkeypatch)
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "1")
    assert server.sweep(now=time.time()) == []  # not expired yet
    assert server.sweep(now=time.time() + 2 * 86400) == [job]
    assert not [k for k in bucket.objects if job in k]


def test_sync_uploads_only_new_or_changed_files(tmp_path, bucket):
    store = storage.MirroredStorage(tmp_path / "jobs", bucket)
    (tmp_path / "jobs").mkdir()
    d = store.create("a" * 24)
    (d / "status.json").write_text("{}")
    (d / "big.bin").write_bytes(b"x" * 1000)
    (d / "status.tmp").write_text("partial")
    assert store.sync("a" * 24) == 2
    assert store.sync("a" * 24) == 0
    (d / "status.json").write_text('{"state": "done"}')
    assert store.sync("a" * 24) == 1
    assert "jobs/" + "a" * 24 + "/status.tmp" not in bucket.objects


def test_restore_never_writes_outside_the_job_folder(tmp_path, bucket):
    job = "b" * 24
    bucket.objects[f"jobs/{job}/status.json"] = (b"{}", time.time())
    bucket.objects[f"jobs/{job}/../../escape.txt"] = (b"no", time.time())
    store = storage.MirroredStorage(tmp_path / "jobs", bucket)
    assert store.restore(job)
    assert (tmp_path / "jobs" / job / "status.json").exists()
    assert not (tmp_path / "escape.txt").exists() and not (tmp_path / "jobs" / "escape.txt").exists()


def test_from_env(tmp_path):
    assert type(storage.from_env(tmp_path, {})) is storage.LocalDiskStorage
    assert type(storage.from_env(tmp_path, {"CTAPP_STORAGE": "local"})) is storage.LocalDiskStorage
    with pytest.raises(RuntimeError, match="CTAPP_GCS_BUCKET"):
        storage.from_env(tmp_path, {"CTAPP_STORAGE": "gcs"})
    with pytest.raises(RuntimeError, match="must be"):
        storage.from_env(tmp_path, {"CTAPP_STORAGE": "s3"})


def test_a_file_removed_locally_is_removed_from_the_bucket(data, client, tmp_path, bucket, monkeypatch):
    """E.g. the last share revoked deletes shares.json: after a restart it must not come back from the bucket."""
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    extra = data / "jobs" / job / "shares.json"
    extra.write_text('{"grants": [{"grantee": "x"}]}')
    server._sync(job)
    assert f"env1/jobs/{job}/shares.json" in bucket.objects
    extra.unlink()
    server._sync(job)
    assert f"env1/jobs/{job}/shares.json" not in bucket.objects
    _restart(data, bucket, monkeypatch)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).status_code == 200
    assert not (data / "jobs" / job / "shares.json").exists()


def test_a_change_through_a_job_route_reaches_the_bucket_at_once(data, client, tmp_path, bucket, monkeypatch):
    """Notes, shares or a confirmed region written by a POST/PUT are mirrored when the request ends."""
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)

    def _note(job: str):
        (server.JOBS / job / "workspace.json").write_text("{}")
        return {"ok": True}

    server.app.add_api_route("/api/jobs/{job}/test-note", _note, methods=["POST"])
    route = server.app.router.routes.pop()
    server.app.router.routes.insert(0, route)  # ahead of the static catch-all
    try:
        assert client.post(f"/api/jobs/{job}/test-note", headers=ALICE).status_code == 200
    finally:
        server.app.router.routes.remove(route)
    assert f"env1/jobs/{job}/workspace.json" in bucket.objects


def test_small_files_are_read_from_the_bucket_without_restoring_the_job(data, client, tmp_path, bucket, monkeypatch):
    """A case list after a restart reads each job's summary, not its scan."""
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    (data / "jobs" / job / "summary.json").write_text('{"kind": "xray"}')
    server._sync(job)
    _restart(data, bucket, monkeypatch)
    store = server._storage()
    assert list(store.list_jobs()) == [job]
    assert store.read_file(job, "summary.json") == b'{"kind": "xray"}'
    assert store.read_file(job, "../other/status.json") is None
    assert not (data / "jobs" / job).exists()  # nothing downloaded but the one file
