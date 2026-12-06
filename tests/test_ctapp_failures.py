"""Failure classes, partial-run flags and the retry endpoint of the upload app (ANN-29).

``subprocess.run`` is mocked with return codes and log tails; no model runs and no patient data is used.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import auth, failures, server  # noqa: E402
from emgmirror.ctapp.modality import XRAY_MESSAGE  # noqa: E402

JOB = "0123456789abcdef01234567"
THIN_SLICE_HINT = "thinner-slice"


@pytest.fixture
def job_dir(tmp_path, monkeypatch):
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    monkeypatch.setattr(server, "JOBS", jobs)
    d = jobs / JOB
    d.mkdir()
    (d / "upload.nii.gz").write_bytes(b"stored upload")
    server._status(d, state="running", step="segmenting", owner_id=auth.owner_id(auth.DEV_USER))
    return d


def _status(d: Path) -> dict:
    return json.loads((d / "status.json").read_text())


def _fake_subprocess(monkeypatch, returncode: int, log: str):
    def run(cmd, stdout, stderr, timeout, env):
        stdout.write(log)
        return SimpleNamespace(returncode=returncode)

    monkeypatch.setattr(server.subprocess, "run", run)


def _run_failure(job_dir, monkeypatch, returncode: int, log: str) -> failures.JobFailure:
    _fake_subprocess(monkeypatch, returncode, log)
    with pytest.raises(failures.JobFailure) as exc:
        server._run(["engine"], JOB, job_dir)
    return exc.value


def _process_failure(job_dir, monkeypatch, exc: BaseException) -> dict:
    """Run ``_process`` with intake raising ``exc``; returns the stored status."""
    def fake_to_nifti(job, d):
        raise exc

    monkeypatch.setattr(server, "_to_nifti", fake_to_nifti)
    server._process(JOB)
    return _status(job_dir)


# ------------------------------------------------------------------ one test per class
def test_input_refused_keeps_engine_text(job_dir, monkeypatch):
    f = _run_failure(job_dir, monkeypatch, 2, "[ctseg] reading\nrefused: slice thickness 6.0 mm exceeds 5 mm\n")
    assert f.error_class == "input_refused"
    assert f.message == "slice thickness 6.0 mm exceeds 5 mm"
    assert f.action == "Upload a different series."
    assert f.retryable is False


@pytest.mark.parametrize("exc", [ValueError(XRAY_MESSAGE), ValueError("Unsupported upload format.")])
def test_intake_errors_are_input_refused_with_their_text(job_dir, monkeypatch, exc):
    st = _process_failure(job_dir, monkeypatch, exc)
    assert st["state"] == "failed"
    assert st["error_class"] == "input_refused" and st["error"] == str(exc)
    assert st["action"] == "Upload a different series." and st["retryable"] is False


@pytest.mark.parametrize("code,log", [
    (-9, "[ctseg] running total\n"),
    (137, "[ctseg] running total\n"),
    (1, "Traceback (most recent call last):\nMemoryError\n"),
    (1, "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB\n"),
    (1, "OSError: [Errno 12] Cannot allocate memory\n"),
])
def test_out_of_memory(job_dir, monkeypatch, code, log):
    f = _run_failure(job_dir, monkeypatch, code, log)
    assert f.error_class == "out_of_memory"
    assert "too large for the current processing worker" in f.message
    assert f.action == "Retry later, or upload a smaller series."
    assert THIN_SLICE_HINT not in f.message


def test_timeout(job_dir, monkeypatch):
    def run(*a, **k):
        raise subprocess.TimeoutExpired(cmd="engine", timeout=3 * 3600)

    monkeypatch.setattr(server.subprocess, "run", run)
    with pytest.raises(failures.JobFailure) as exc:
        server._run(["engine"], JOB, job_dir)
    assert exc.value.error_class == "timeout" and exc.value.retryable


@pytest.mark.parametrize("log", [
    # the EM's reproduction: a torch / torchvision mismatch at import time on a 1.5 mm scan
    "Traceback (most recent call last):\n  File \"x.py\"\nRuntimeError: operator torchvision::nms does not exist\n",
    "ModuleNotFoundError: No module named 'totalsegmentator'\n",
    "FileNotFoundError: [Errno 2] No such file or directory: '/w/nnUNet_results/Dataset291/checkpoint_final.pth'\n",
    "ValueError: model weights not found in /models\n",
])
def test_model_unavailable_never_blames_the_scan(job_dir, monkeypatch, log):
    f = _run_failure(job_dir, monkeypatch, 1, log)
    assert f.error_class == "model_unavailable"
    assert JOB in f.message and "not a problem with your scan" in f.message
    assert THIN_SLICE_HINT not in f.message


def test_internal_never_blames_the_scan(job_dir, monkeypatch):
    f = _run_failure(job_dir, monkeypatch, 1, "Traceback (most recent call last):\nKeyError: 'spacing'\n")
    assert f.error_class == "internal"
    assert f.message == f"Something went wrong on our side (reference {JOB})."
    assert THIN_SLICE_HINT not in f.message


def test_skipped_optional_model_in_progress_lines_does_not_decide_the_class(job_dir, monkeypatch):
    log = "[ctseg] moose:clin_ct_peripheral_bones unavailable: ModuleNotFoundError: No module named 'moosez'\nKeyError: 'x'\n"
    assert _run_failure(job_dir, monkeypatch, 1, log).error_class == "internal"


def test_process_stores_class_message_and_action(job_dir, monkeypatch):
    st = _process_failure(job_dir, monkeypatch, KeyError("boom"))
    assert st["state"] == "failed" and st["error_class"] == "internal"
    assert st["error"] == f"Something went wrong on our side (reference {JOB})."
    assert st["action"] and st["retryable"] is True
    st = _process_failure(job_dir, monkeypatch, MemoryError())
    assert st["error_class"] == "out_of_memory"


def test_failed_step_logs_diagnostics(job_dir, monkeypatch, capsys):
    _run_failure(job_dir, monkeypatch, 1, "KeyError: 'spacing'\n")
    out = capsys.readouterr().out
    assert f"job={JOB} | KeyError: 'spacing'" in out
    assert "internal" in out


# ------------------------------------------------------------------ partial runs
def test_partial_reasons_from_provenance_and_coverage():
    provenance = {"models": [
        {"source": "totalsegmentator:total", "status": "ok"},
        {"source": "moose:clin_ct_peripheral_bones", "status": "unavailable"},
    ]}
    labels = {"qc": {"anatomy_coverage": [
        {"anatomy_id": "humerus_left", "name": "Left humerus", "status": "unavailable",
         "scheduled_models": ["moose:clin_ct_peripheral_bones"]},
        {"anatomy_id": "femur_left", "name": "Left femur", "status": "segmented",
         "scheduled_models": ["totalsegmentator:total"]},
        {"anatomy_id": "patella", "name": "Patella", "status": "unavailable", "scheduled_models": []},
    ]}}
    reasons = failures.partial_reasons(provenance, labels)
    assert [r["code"] for r in reasons] == ["model_unavailable"]
    assert reasons[0]["source"] == "moose:clin_ct_peripheral_bones"
    assert reasons[0]["structures"] == ["Left humerus"]
    assert failures.partial_reasons({"models": [{"source": "a", "status": "ok"}]}, {}) == []


# ------------------------------------------------------------------ retry endpoint
def test_retry_requeues_failed_job_from_stored_upload(job_dir, monkeypatch):
    queued: list[str] = []
    monkeypatch.setattr(server, "work", SimpleNamespace(put=queued.append, qsize=lambda: len(queued)))
    server._status(job_dir, state="failed", **failures.internal(JOB).status(),
                   preview={"ready": True, "file": "preview.json"})
    (job_dir / "result").mkdir()
    (job_dir / "result" / "preview.json").write_text("{}")
    client = TestClient(server.app)

    r = client.post(f"/api/jobs/{JOB}/retry")
    assert r.status_code == 200 and r.json()["state"] == "queued"
    assert queued == [JOB]
    st = _status(job_dir)
    assert st["state"] == "queued" and st["step"] == "received" and st["retries"] == 1
    assert not {"error", "error_class", "action", "preview"} & st.keys()
    assert not (job_dir / "result").exists()  # the failed attempt's outputs cannot be shown as this one's
    assert (job_dir / "upload.nii.gz").read_bytes() == b"stored upload"

    assert client.post(f"/api/jobs/{JOB}/retry").status_code == 409  # not failed any more


def test_retry_refuses_refused_input_and_unknown_jobs(job_dir, monkeypatch):
    monkeypatch.setattr(server, "work", SimpleNamespace(put=lambda j: None, qsize=lambda: 0))
    server._status(job_dir, state="failed", **failures.refused("slice thickness too large").status())
    client = TestClient(server.app)
    assert client.post(f"/api/jobs/{JOB}/retry").status_code == 409
    assert client.post("/api/jobs/ffffffffffffffffffffffff/retry").status_code == 404


def test_retry_is_capped(job_dir, monkeypatch):
    monkeypatch.setattr(server, "work", SimpleNamespace(put=lambda j: None, qsize=lambda: 0))
    server._status(job_dir, state="failed", retries=server.MAX_RETRIES, **failures.timeout().status())
    assert TestClient(server.app).post(f"/api/jobs/{JOB}/retry").status_code == 409
