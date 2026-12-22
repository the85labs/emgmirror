"""GPU step on a Cloud Run Job (ANN-51): the web service converts the upload and hands the CT step to a separate
GPU worker through the job bucket; the viewer's polls then see the worker's progress and result. The bucket is an
in-memory fake and the Cloud Run API a fake session; no cloud access. Synthetic data only.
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

from emgmirror.ctapp import auth, gpu_dispatch, gpu_worker, server, storage  # noqa: E402
from test_ctapp_delete import ALICE, _Queue, _ct_dicom_zip, _fake_pipeline, _start, _upload  # noqa: E402
from test_ctapp_storage import FakeBucket  # noqa: E402

GPU_JOB = "projects/demo-project/locations/asia-south2/jobs/ct-gpu"
EXECUTION = f"{GPU_JOB}/executions/ct-gpu-abc12"


class Web:
    """The web service and the GPU worker share this module in a test; each has its own local disk."""

    def __init__(self, tmp_path: Path, bucket: FakeBucket, monkeypatch):
        self.bucket, self.mp = bucket, monkeypatch
        self.web_root = tmp_path / "web" / "jobs"
        self.worker_root = tmp_path / "gpu" / "jobs"
        for r in (self.web_root, self.worker_root):
            r.mkdir(parents=True)
        self.web_store = storage.MirroredStorage(self.web_root, bucket, "env1")
        self.started: list[tuple[str, str]] = []
        self.cancelled: list[str] = []
        monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "web" / "audit.log")
        monkeypatch.setattr(server, "work", _Queue())
        monkeypatch.setattr(server, "DRAFT", False)
        monkeypatch.setattr(server, "GPU_JOB", GPU_JOB)
        monkeypatch.setattr(server, "_run", _fake_pipeline)
        monkeypatch.setattr(server, "_REFRESHED", {})
        monkeypatch.setattr(server, "_EXECUTIONS", {})
        monkeypatch.setattr(server, "_GONE_CHECKED", {})
        monkeypatch.setattr(gpu_dispatch, "start", lambda name, job: self.started.append((name, job)) or EXECUTION)
        monkeypatch.setattr(gpu_dispatch, "cancel", lambda execution, timeout=30: self.cancelled.append(execution))
        monkeypatch.delenv("CTAPP_DEV", raising=False)
        for k in ("CTAPP_PROXY_SECRET", "CTAPP_RETENTION_DAYS", "CTAPP_KEEP_CONSENT_AFTER_DELETE"):
            monkeypatch.delenv(k, raising=False)
        self.as_web()

    def as_web(self):
        self.mp.setattr(server, "ROLE", "web")
        self.mp.setattr(server, "JOBS", self.web_root)
        self.mp.setattr(server, "_STORES", {self.web_root: self.web_store})

    def run_worker(self, job: str) -> int:
        """One Cloud Run Job execution: a fresh machine (empty disk) on the same bucket."""
        shutil.rmtree(self.worker_root)
        self.worker_root.mkdir()
        self.mp.setattr(server, "ROLE", "worker")
        self.mp.setattr(server, "JOBS", self.worker_root)
        self.mp.setattr(server, "_STORES", {self.worker_root: storage.MirroredStorage(self.worker_root, self.bucket, "env1")})
        self.mp.setattr(server, "_CANCELLED", set())
        self.mp.setattr(server, "_GONE_CHECKED", {})
        try:
            return gpu_worker.main({"CTAPP_ROLE": "worker", "CTAPP_WORKER_JOB": job})
        finally:
            self.as_web()


@pytest.fixture
def bucket():
    return FakeBucket()


@pytest.fixture
def env(tmp_path, bucket, monkeypatch):
    return Web(tmp_path, bucket, monkeypatch)


@pytest.fixture
def client():
    return TestClient(server.app)


def _job_keys(bucket, job):
    return [k for k in bucket.objects if f"/jobs/{job}/" in k]


def test_ct_scan_is_segmented_by_the_gpu_worker(env, client, tmp_path, bucket):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)

    assert env.started == [(GPU_JOB, job)]
    st = client.get(f"/api/jobs/{job}", headers=ALICE).json()
    assert st["state"] == "running" and st["worker"] == "gpu" and st["step"] == "segmenting"
    # the preview is already there, and the worker gets the converted scan through the bucket
    assert f"env1/jobs/{job}/ct.nii.gz" in bucket.objects
    assert client.get(f"/results/{job}/manifest.json", headers=ALICE).status_code == 404
    assert not (env.web_root / job / "seg").exists()

    assert env.run_worker(job) == 0

    server._REFRESHED.clear()
    st = client.get(f"/api/jobs/{job}", headers=ALICE).json()
    assert st["state"] == "done", st
    manifest = client.get(f"/results/{job}/manifest.json", headers=ALICE)
    assert manifest.status_code == 200 and manifest.json()["stage"] == "complete"
    assert client.get(f"/results/{job}/labels.nii.gz", headers=ALICE).status_code == 200
    # still only the owner
    assert client.get(f"/api/jobs/{job}", headers={"X-Auth-Request-Email": "bob@example.org"}).status_code == 404


def test_result_file_written_by_the_worker_is_fetched_on_demand(env, client, tmp_path):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    client.get(f"/api/jobs/{job}", headers=ALICE)  # a poll just before the worker finishes
    env.run_worker(job)
    # no status poll in between: the result URL itself pulls the new files
    assert client.get(f"/results/{job}/manifest.json", headers=ALICE).status_code == 200


def test_web_restart_while_on_the_gpu_still_gets_the_result(env, client, tmp_path):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    shutil.rmtree(env.web_root)  # the web service scaled to zero meanwhile
    env.web_root.mkdir()
    env.web_store = storage.MirroredStorage(env.web_root, env.bucket, "env1")
    env.as_web()
    env.run_worker(job)
    assert client.get(f"/api/jobs/{job}", headers=ALICE).json()["state"] == "done"


def test_delete_before_the_worker_starts_leaves_nothing(env, client, tmp_path, bucket):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    assert client.delete(f"/api/jobs/{job}", headers=ALICE).status_code == 200
    assert env.cancelled == [EXECUTION]
    assert env.run_worker(job) == 0
    assert _job_keys(bucket, job) == []
    assert client.get(f"/api/jobs/{job}", headers=ALICE).status_code == 404
    # the stop marker names the job only by its one-way reference
    assert all(job not in k for k in bucket.objects)
    assert f"env1/deleted/{auth.job_ref(job)}" in bucket.objects


def test_delete_while_the_worker_runs_leaves_nothing(env, client, tmp_path, bucket, monkeypatch):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)

    def delete_during_segmentation(cmd, j, d, ok_if=None, env_=None, **kw):
        # the doctor deletes on the web service while the GPU is busy; the worker then uploads its next stage
        bucket.delete_prefix(f"env1/jobs/{job}/")
        env.web_store.mark_deleted(auth.job_ref(job))
        server._GONE_CHECKED.clear()
        return _fake_pipeline(cmd, j, d, ok_if=ok_if, env=kw.get("env"))

    monkeypatch.setattr(server, "_run", delete_during_segmentation)
    assert env.run_worker(job) == 0
    assert _job_keys(bucket, job) == []


def test_lost_worker_is_reported_as_a_timeout(env, client, tmp_path, monkeypatch):
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    monkeypatch.setattr(server, "GPU_DEADLINE_S", 0)
    time.sleep(0.01)
    st = client.get(f"/api/jobs/{job}", headers=ALICE).json()
    assert st["state"] == "failed" and st["error_class"] == "timeout" and st["retryable"] is True


def test_refused_dispatch_fails_the_job_plainly(env, client, tmp_path, monkeypatch):
    def refuse(name, job):
        raise gpu_dispatch.DispatchError("Cloud Run Jobs refused the run (403)")

    monkeypatch.setattr(gpu_dispatch, "start", refuse)
    job = _upload(client, _ct_dicom_zip(tmp_path), "ct.zip")
    _start(client, job)
    server._process(job)
    st = client.get(f"/api/jobs/{job}", headers=ALICE).json()
    assert st["state"] == "failed" and st["error_class"] == "internal"
    assert "403" not in st["error"]


def test_gpu_job_needs_the_bucket(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "GPU_JOB", GPU_JOB)
    with pytest.raises(RuntimeError, match="CTAPP_STORAGE=gcs"):
        server._check_gpu_config(storage.LocalDiskStorage(tmp_path))
    monkeypatch.setattr(server, "GPU_JOB", "")
    server._check_gpu_config(storage.LocalDiskStorage(tmp_path))  # no GPU job: local disk is fine


def test_worker_refuses_to_run_without_its_settings():
    assert gpu_worker.main({"CTAPP_WORKER_JOB": "a" * 24}) == 2
    assert gpu_worker.main({"CTAPP_ROLE": "worker", "CTAPP_WORKER_JOB": "../etc"}) == 2


def test_job_name_is_validated():
    assert gpu_dispatch.job_name({}) == ""
    assert gpu_dispatch.job_name({"CTAPP_GPU_JOB": GPU_JOB}) == GPU_JOB
    with pytest.raises(ValueError):
        gpu_dispatch.job_name({"CTAPP_GPU_JOB": "https://evil.example/jobs/x"})


class _Resp:
    def __init__(self, code, body):
        self.status_code, self._body = code, body

    def json(self):
        return self._body


class _Session:
    def __init__(self, code=200, body=None):
        self.code, self.body, self.calls = code, body or {}, []

    def post(self, url, json=None, timeout=None):
        self.calls.append((url, json))
        return _Resp(self.code, self.body)


def test_start_sends_only_the_job_id():
    s = _Session(body={"name": "operations/x", "metadata": {"name": EXECUTION}})
    assert gpu_dispatch.start(GPU_JOB, "a" * 24, session=s) == EXECUTION
    url, body = s.calls[0]
    assert url == f"https://run.googleapis.com/v2/{GPU_JOB}:run"
    assert body == {"overrides": {"taskCount": 1, "containerOverrides": [
        {"env": [{"name": "CTAPP_WORKER_JOB", "value": "a" * 24}]}]}}
    with pytest.raises(gpu_dispatch.DispatchError):
        gpu_dispatch.start(GPU_JOB, "a" * 24, session=_Session(code=403))


def test_cancel_only_accepts_an_execution_name():
    s = _Session()
    assert gpu_dispatch.cancel(EXECUTION, session=s) is True
    assert s.calls[0][0] == f"https://run.googleapis.com/v2/{EXECUTION}:cancel"
    assert gpu_dispatch.cancel("projects/x/../../evil", session=s) is False
    assert len(s.calls) == 1
