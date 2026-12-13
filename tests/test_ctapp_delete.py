"""Delete, audit log, scheduled retention and scrubbed logs (ANN-30, ACs 5-14). Synthetic data only.

AC 8 proof of deletion, X-ray first: (i) a completed synthetic X-ray job, (ii) failed and in-progress synthetic
X-ray jobs with the original still on disk, (iii) a synthetic CT job (segmentation and meshing mocked). Each one
uploads through the API, deletes, then asserts that no file under the data root is named with or contains the job
id and that every result URL (``xray.png`` included) answers 404.

The DICOM inputs carry fake identifying values (``test_ctapp_xray.PHI``); AC 13 greps every log and the audit log
for them.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import zipfile
from datetime import datetime
from pathlib import Path

import numpy as np
import pydicom
import pytest

sitk = pytest.importorskip("SimpleITK")
pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import audit, auth, server  # noqa: E402
from emgmirror.ctseg import ontology  # noqa: E402
from test_ctapp_xray import PHI, PHI_STRINGS, write_xray_dicom  # noqa: E402

from ctapp_helpers import CONSENT  # noqa: E402  (ANN-77: every job is created with a consent record)

REPO = Path(__file__).resolve().parents[1]
ALICE = {"X-Auth-Request-Email": "alice@example.org"}
ALICE_EMAIL = "alice@example.org"
FEMUR = ontology.label("femur_left").id


class _Queue:
    def __init__(self):
        self.items: list[str] = []

    def put(self, job):
        self.items.append(job)

    def qsize(self):
        return len(self.items)


@pytest.fixture
def data(tmp_path, monkeypatch):
    """A fresh data root (``CTAPP_DATA``): ``jobs/`` and ``audit.log``; production (proxy header) mode."""
    root = tmp_path / "data"
    (root / "jobs").mkdir(parents=True)
    monkeypatch.setattr(server, "JOBS", root / "jobs")
    monkeypatch.setattr(server, "AUDIT_LOG", root / "audit.log")
    monkeypatch.setattr(server, "work", _Queue())
    monkeypatch.setattr(server, "DRAFT", False)
    monkeypatch.delenv("CTAPP_DEV", raising=False)
    for k in ("CTAPP_PROXY_SECRET", "CTAPP_RETENTION_DAYS", "CTAPP_KEEP_CONSENT_AFTER_DELETE"):
        monkeypatch.delenv(k, raising=False)
    return root


@pytest.fixture
def client():
    return TestClient(server.app)


# ------------------------------------------------------------------ helpers
def _upload(client, data: bytes, name: str, **params) -> str:
    r = client.post("/api/jobs", params={"name": name, **CONSENT, **params}, headers=ALICE)
    assert r.status_code == 200, r.text
    job = r.json()["job"]
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=data, headers=ALICE).status_code == 200
    return job


def _start(client, job):
    assert client.post(f"/api/jobs/{job}/start", headers=ALICE).status_code == 200


def _xray_dicom_bytes(tmp_path: Path) -> bytes:
    return write_xray_dicom(tmp_path / "src" / "xray.dcm", "DX").read_bytes()


def _ct_dicom_zip(tmp_path: Path) -> bytes:
    """``scripts/make_synthetic_dicom.py``'s phantom series, re-written with the fake identifying values."""
    spec = importlib.util.spec_from_file_location("make_synthetic_dicom", REPO / "scripts" / "make_synthetic_dicom.py")
    gen = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gen)
    src = tmp_path / "src" / "ct.zip"
    gen.write_series(src, slices=12, rows=48, cols=48, spacing=(2.0, 2.0, 2.5))
    out = io.BytesIO()
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            ds = pydicom.dcmread(io.BytesIO(zin.read(info)))
            for key, value in PHI.items():
                setattr(ds, key, value)
            buf = io.BytesIO()
            ds.save_as(buf, enforce_file_format=True)
            zout.writestr(info.filename, buf.getvalue())
    return out.getvalue()


def _fake_pipeline(cmd, job, d, ok_if=None, env=None):
    """Mock segmentation + meshing (``server._run``): bone labels from a threshold and a manifest with one mesh."""
    server._check_cancel(job)
    if "emgmirror.ctseg" in cmd:
        seg = Path(cmd[cmd.index("--out") + 1])
        seg.mkdir(parents=True, exist_ok=True)
        ct = sitk.ReadImage(str(cmd[cmd.index("--input") + 1]))
        labels = sitk.Cast(ct > 300, sitk.sitkUInt8) * FEMUR
        labels.CopyInformation(ct)
        sitk.WriteImage(labels, str(seg / "labels.nii.gz"), True)
        (seg / "labels.json").write_text(json.dumps({"labels": [{"id": FEMUR, "name": "femur_left"}], "qc": {}}))
        (seg / "provenance.json").write_text(json.dumps({"plan": {"base": "total"}, "models": []}))
        with (d / "log.txt").open("a") as fh:
            fh.write("[ctseg] synthetic segmentation done\n")
        return
    res = Path(cmd[-2])
    res.mkdir(parents=True, exist_ok=True)
    (res / "femur_left.glb").write_bytes(b"glTF-synthetic")
    (res / "manifest.json").write_text(json.dumps({
        "version": 1, "units": "m", "axes": "glTF", "lps_to_gltf": np.eye(4).tolist(),
        "structures": [{"id": FEMUR, "name": "femur_left", "rgb": [240, 230, 210],
                        "files": {"web": "femur_left.glb"}}],
        "combined": {"web": "femur_left.glb"},
    }))


def _result_urls(job: str, d: Path) -> list[str]:
    files = sorted(p.relative_to(d / "result").as_posix() for p in (d / "result").rglob("*") if p.is_file()) \
        if (d / "result").is_dir() else []
    return [f"/results/{job}/{f}" for f in files]


def _api_urls(job: str) -> list[tuple[str, str]]:
    return [("GET", f"/api/jobs/{job}"), ("GET", f"/api/jobs/{job}/series"), ("POST", f"/api/jobs/{job}/start"),
            ("POST", f"/api/jobs/{job}/retry"), ("POST", f"/api/jobs/{job}/xray/confirm"),
            ("GET", f"/api/jobs/{job}/workspace"), ("PUT", f"/api/jobs/{job}/workspace"),
            ("DELETE", f"/api/jobs/{job}")]


def _assert_gone(client, root: Path, job: str, urls: list[str]) -> None:
    """AC 8: no file under the data root contains or is named with the job id; every URL of the job is 404."""
    needle = job.encode()
    for f in root.rglob("*"):
        assert job not in f.name, f"{f} is named with the job id"
        if f.is_file():
            assert needle not in f.read_bytes(), f"{f.relative_to(root)} still contains the job id"
    assert not (root / "jobs" / job).exists()
    for url in urls:
        r = client.get(url, headers=ALICE)
        assert r.status_code == 404, (url, r.status_code)
    for method, url in _api_urls(job):
        assert client.request(method, url, headers=ALICE).status_code == 404, (method, url)


def _delete(client, job) -> str:
    t0 = time.time()
    r = client.delete(f"/api/jobs/{job}", headers=ALICE)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["deleted"] == job
    when = datetime.fromisoformat(body["deleted_at"])
    assert when.tzinfo is not None and abs(when.timestamp() - t0) < 30
    assert r.headers["cache-control"] == "no-store"
    return body["deleted_at"]


def _job_side_files(d: Path) -> None:
    """Files other stories add to a job folder: the X-ray confirmation and its history (ANN-66/67), draft log,
    exports. A delete must take them too."""
    (d / "xray_confirmed.json").write_text(json.dumps({"region": "knee", "view": "AP", "side": "left"}))
    (d / "xray_confirm_history.jsonl").write_text('{"region": "hand"}\n{"region": "knee"}\n')
    (d / "log_draft.txt").write_text("draft log\n")


# ------------------------------------------------------------------ AC 8 (i): completed X-ray
def test_delete_completed_xray_job(data, client, tmp_path):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    d = data / "jobs" / job
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    _job_side_files(d)
    urls = _result_urls(job, d)
    assert f"/results/{job}/xray.png" in urls and f"/results/{job}/manifest.json" in urls
    for url in urls:
        assert client.get(url, headers=ALICE).status_code == 200, url
    _delete(client, job)
    _assert_gone(client, data, job, urls)


# ------------------------------------------------------------------ AC 8 (ii): failed / in-progress X-ray
def test_delete_failed_xray_job_with_original_on_disk(data, client):
    job = _upload(client, b"\0" * 128 + b"DICM" + b"\x01" * 40, "image.dcm")
    _start(client, job)
    server._process(job)
    d = data / "jobs" / job
    st = json.loads((d / "status.json").read_text())
    # ANN-65 R5: the failure already deleted the original; the job (status, side files) is still deletable
    assert st["state"] == "failed" and st["upload_deleted"] is True and not (d / "upload.dcm").exists()
    (d / "upload.dcm").write_bytes(b"\0" * 128 + b"DICM")  # an original left by an older version is removed too
    _job_side_files(d)
    _delete(client, job)
    _assert_gone(client, data, job, [f"/results/{job}/xray.png", f"/results/{job}/manifest.json"])


def test_delete_in_progress_xray_job_uploading_and_queued(data, client, tmp_path):
    raw = _xray_dicom_bytes(tmp_path)
    # still uploading: the original is on disk, nothing processed yet
    uploading = _upload(client, raw, "image.dcm")
    assert (data / "jobs" / uploading / "upload.dcm").stat().st_size == len(raw)
    _delete(client, uploading)
    _assert_gone(client, data, uploading, [f"/results/{uploading}/xray.png"])
    # queued for the worker: deleted before it runs; the worker then drops it and recreates nothing
    queued = _upload(client, raw, "image.dcm")
    _start(client, queued)
    assert server.work.items == [queued]
    _delete(client, queued)
    server._process(queued)
    assert not server._cancelled(queued)
    _assert_gone(client, data, queued, [f"/results/{queued}/xray.png", f"/results/{queued}/manifest.json"])


def test_delete_while_the_xray_worker_is_writing(data, client, tmp_path, monkeypatch):
    """The delete lands while the worker is inside the job: it stops there and leaves nothing behind."""
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    real = server._to_nifti

    def to_nifti_then_delete(j, d):
        out = real(j, d)
        assert client.delete(f"/api/jobs/{j}", headers=ALICE).status_code == 200  # mid-processing
        return out

    monkeypatch.setattr(server, "_to_nifti", to_nifti_then_delete)
    server._process(job)
    _assert_gone(client, data, job, [f"/results/{job}/xray.png", f"/results/{job}/manifest.json"])


# ------------------------------------------------------------------ AC 8 (iii): CT job
def test_delete_ct_job(data, client, tmp_path, monkeypatch):
    monkeypatch.setattr(server, "_run", _fake_pipeline)
    monkeypatch.setattr(server, "DEVICE", "cpu")
    monkeypatch.setattr(server, "FAST", False)
    monkeypatch.setattr(server, "DRAFT", True)  # the draft folder is part of what a delete must remove
    job = _upload(client, _ct_dicom_zip(tmp_path), "scan.zip")
    assert client.get(f"/api/jobs/{job}/series", headers=ALICE).status_code == 200
    _start(client, job)
    server._process(job)
    d = data / "jobs" / job
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done" and st["kind"] == "CT", st
    assert st["draft"]["ready"] is True
    (d / "result" / "exports").mkdir()
    (d / "result" / "exports" / "model.stl").write_bytes(b"solid synthetic")
    _job_side_files(d)
    urls = _result_urls(job, d)
    for name in ("preview.json", "ct.nii.gz", "ct_render.nii.gz", "labels.nii.gz", "manifest.json",
                 "analysis.json", "draft/manifest.json", "exports/model.stl", "femur_left.glb"):
        assert f"/results/{job}/{name}" in urls, name
    for url in urls:
        assert client.get(url, headers=ALICE).status_code == 200, url
    assert (d / "upload.zip").is_file() and (d / "log.txt").is_file()
    # ANN-85: the doctor's measurements, notes and bookmarks are part of the job and go with it
    ws = {"version": 1, "annotations": [{"id": "a1", "lps": [1, 2, 3], "text": "doctor note " + job}],
          "measurements": [{"id": "m1", "kind": "distance", "view": "slices", "points": [[0, 0, 0], [1, 0, 0]]}],
          "bookmarks": [{"id": "b1", "name": "View", "state": {"tab": "slices"}}]}
    assert client.put(f"/api/jobs/{job}/workspace", json=ws, headers=ALICE).status_code == 200
    assert (d / "workspace.json").is_file()
    assert client.get(f"/api/jobs/{job}/workspace", headers=ALICE).json()["annotations"][0]["lps"] == [1, 2, 3]
    _delete(client, job)
    _assert_gone(client, data, job, [*urls, f"/results/{job}/xray.png"])


@pytest.mark.skipif(not Path("/proc").is_dir(), reason="process lookup uses /proc")
def test_delete_running_ct_job_stops_its_worker(data, client, tmp_path, monkeypatch):
    """A delete during segmentation stops the running engine process and the worker, then removes everything."""
    vol = np.full((24, 24, 24), -1000, np.int16)
    vol[6:18, 6:18, 6:18] = 900
    img = sitk.GetImageFromArray(vol)
    img.SetSpacing((1.5, 1.5, 1.5))
    sitk.WriteImage(img, str(tmp_path / "v.nii.gz"), True)
    job = _upload(client, (tmp_path / "v.nii.gz").read_bytes(), "v.nii.gz", modality="CT")
    _start(client, job)
    real_run = server._run
    d = data / "jobs" / job

    def slow_engine(cmd, j, dd, ok_if=None, env=None):  # a real child process, as the engine would be
        real_run([sys.executable, "-c", "import time; time.sleep(120)", str(dd / "seg")], j, dd)

    monkeypatch.setattr(server, "_run", slow_engine)
    worker = threading.Thread(target=server._process, args=(job,), daemon=True)
    worker.start()
    deadline = time.time() + 60
    while not server._job_processes(job):
        assert time.time() < deadline and worker.is_alive(), "the engine process never started"
        time.sleep(0.05)
    pids = server._job_processes(job)
    urls = _result_urls(job, d)
    assert f"/results/{job}/preview.json" in urls
    t0 = time.time()
    _delete(client, job)
    worker.join(30)
    assert not worker.is_alive() and time.time() - t0 < 30
    for pid in pids:
        assert server._gone(pid), pid
    assert server._CURRENT["job"] is None and not server._cancelled(job)
    _assert_gone(client, data, job, urls)


# ------------------------------------------------------------------ AC 10: audit log
def test_audit_log_records_access_and_delete_without_image_data(data, client, tmp_path):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    client.get(f"/api/jobs/{job}", headers=ALICE)
    client.get(f"/results/{job}/xray.png", headers=ALICE)
    _delete(client, job)
    entries = audit.read(data / "audit.log")
    actions = [e["action"] for e in entries]
    for a in ("create", "upload", "start", "view", "download", "delete"):
        assert a in actions, a
    assert actions[-1] == "delete"
    owner = auth.owner_id(ALICE_EMAIL)
    for e in entries:
        assert set(e) <= {"time", "who", "job", "action", "status"}, e
        assert e["who"] == owner and e["job"] == auth.job_ref(job)
        assert datetime.fromisoformat(e["time"]).tzinfo is not None
    raw = (data / "audit.log").read_text()
    assert job not in raw and ALICE_EMAIL not in raw and "xray.png" not in raw
    for needle in PHI_STRINGS:
        assert needle.lower() not in raw.lower()
    # append-only: a second job adds lines, never rewrites earlier ones
    before = raw
    _upload(client, b"x", "image.png")
    assert (data / "audit.log").read_text().startswith(before)


def test_audit_write_drops_unknown_fields(tmp_path):
    e = audit.write(tmp_path / "a.log", "who", "ref", "view", status=200, path="/results/x/femur.glb",
                    series_description="KNEE")
    assert set(e) == {"time", "who", "job", "action", "status"}
    with pytest.raises(AssertionError):
        audit.write(tmp_path / "a.log", "who", "ref", "something-else")


# ------------------------------------------------------------------ AC 14: consent record on the job
def test_consent_record_is_stored_and_deleted_with_the_job_by_default(data, client):
    job = _upload(client, b"x", "image.png", consent_at="2026-12-06T10:00:00Z", notice_version="xray-notice-v1")
    st = json.loads((data / "jobs" / job / "status.json").read_text())
    # ANN-77 stores the consent time normalised to ISO 8601 with an explicit offset
    assert st["consent_at"] == "2026-12-06T10:00:00+00:00" and st["notice_version"] == "xray-notice-v1"
    _delete(client, job)
    raw = (data / "audit.log").read_text()
    assert "consent" not in raw and "xray-notice-v1" not in raw
    _assert_gone(client, data, job, [])


def test_consent_record_kept_after_delete_when_configured(data, client, monkeypatch):
    monkeypatch.setenv("CTAPP_KEEP_CONSENT_AFTER_DELETE", "1")
    job = _upload(client, b"x", "image.png", consent_at="2026-12-06T10:00:00Z", notice_version="xray-notice-v1")
    deleted_at = _delete(client, job)
    kept = [e for e in audit.read(data / "audit.log") if e["action"] == "consent-kept"]
    assert len(kept) == 1
    k = kept[0]
    assert k["job_id_hash"] == auth.job_ref(job) and k["consent_at"] == "2026-12-06T10:00:00+00:00"
    assert k["notice_version"] == "xray-notice-v1" and k["deleted_at"] == deleted_at
    assert client.get("/api/config").json()["keep_consent_after_delete"] is True
    _assert_gone(client, data, job, [])


# ------------------------------------------------------------------ AC 12: scheduled retention
def test_retention_schedule_removes_an_expired_job_without_any_upload(data, client, tmp_path, monkeypatch):
    old = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, old)
    server._process(old)
    fresh = _upload(client, b"x", "image.png")
    st_file = data / "jobs" / old / "status.json"
    st = json.loads(st_file.read_text())
    st["created"] = time.time() - 3 * 86400  # three days old
    st_file.write_text(json.dumps(st))
    urls = _result_urls(old, data / "jobs" / old)
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "2")
    assert client.get("/api/config").json()["retention_days"] == 2
    creates = sum(e["action"] == "create" for e in audit.read(data / "audit.log"))
    thread, stop = server.start_sweeper(interval=0.1)  # the schedule alone: no request is made from here on
    try:
        deadline = time.time() + 10
        while (data / "jobs" / old).exists():
            assert time.time() < deadline, "the schedule did not remove the expired job"
            time.sleep(0.05)
    finally:
        stop.set()
        thread.join(5)
    assert (data / "jobs" / fresh).is_dir()  # not expired
    entries = audit.read(data / "audit.log")
    assert sum(e["action"] == "create" for e in entries) == creates  # no upload happened meanwhile
    sweeps = [e for e in entries if e["action"] == "sweep-delete"]
    assert len(sweeps) == 1 and sweeps[0]["who"] == "system" and sweeps[0]["job"] == auth.job_ref(old)
    _assert_gone(client, data, old, urls)


def test_no_automatic_deletion_until_retention_is_configured(data, client, monkeypatch):
    job = _upload(client, b"x", "image.png")
    st_file = data / "jobs" / job / "status.json"
    st = json.loads(st_file.read_text())
    st["created"] = 0  # 1970
    st_file.write_text(json.dumps(st))
    for value in (None, "", "0", "-3", "soon", "inf"):
        if value is None:
            monkeypatch.delenv("CTAPP_RETENTION_DAYS", raising=False)
        else:
            monkeypatch.setenv("CTAPP_RETENTION_DAYS", value)
        assert server.retention_days() is None
        assert server.sweep() == [] and (data / "jobs" / job).is_dir()
        assert client.get("/api/config").json()["retention_days"] is None


def test_uploads_no_longer_trigger_clean_up(data, client, monkeypatch):
    monkeypatch.setenv("CTAPP_RETENTION_DAYS", "1")
    old = _upload(client, b"x", "image.png")
    st_file = data / "jobs" / old / "status.json"
    st = json.loads(st_file.read_text())
    st["created"] = 0
    st_file.write_text(json.dumps(st))
    _upload(client, b"x", "image.png")
    assert (data / "jobs" / old).is_dir()  # only the schedule deletes
    assert server.sweep() == [old]


def test_sweep_interval_config(monkeypatch):
    monkeypatch.delenv("CTAPP_SWEEP_INTERVAL_S", raising=False)
    assert server.sweep_interval_s() == 3600
    monkeypatch.setenv("CTAPP_SWEEP_INTERVAL_S", "600")
    assert server.sweep_interval_s() == 600


# ------------------------------------------------------------------ AC 13: logs scrubbed
def test_logs_and_audit_carry_no_identifying_values(data, client, tmp_path, monkeypatch, capfd, caplog):
    """Fake patient name, ID, birth date and institution in a synthetic X-ray and a synthetic CT DICOM series:
    none of them appears in the server's output, any log file, or the audit log."""
    caplog.set_level("DEBUG")
    monkeypatch.setattr(server, "_run", _fake_pipeline)
    xray = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    ct = _upload(client, _ct_dicom_zip(tmp_path), "scan.zip")
    client.get(f"/api/jobs/{ct}/series", headers=ALICE)
    caplog.clear()  # writing the fixtures above logs pydicom's own validation of the fake values
    capfd.readouterr()
    for job in (xray, ct):
        _start(client, job)
        server._process(job)
        assert json.loads((data / "jobs" / job / "status.json").read_text())["state"] == "done"
    logs = [f for f in data.rglob("*") if f.is_file() and (f.suffix in (".txt", ".log") or "log" in f.name)]
    texts = {str(f.relative_to(data)): f.read_text(errors="replace") for f in logs}
    for job in (xray, ct):
        client.get(f"/results/{job}/manifest.json", headers=ALICE)
        _delete(client, job)
    out = capfd.readouterr()
    texts.update(stdout=out.out, stderr=out.err, logging=caplog.text,
                 audit=(data / "audit.log").read_text())
    assert "audit" in texts and any(k.endswith("log.txt") for k in texts)
    birth = PHI["PatientBirthDate"]
    for where, text in texts.items():
        low = text.lower()
        for needle in [*PHI_STRINGS, birth, "1901-02-03", ALICE_EMAIL]:
            assert needle.lower() not in low, f"{needle!r} in {where}"
