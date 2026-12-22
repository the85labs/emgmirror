"""Instant 3D preview contract of the upload app (ANN-55).

The segmentation and mesh subprocesses are mocked: these tests cover only what the server publishes
and when, using a small synthetic volume (no patient data).
"""
from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

import numpy as np
import pytest

sitk = pytest.importorskip("SimpleITK")
pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import auth, server  # noqa: E402

JOB = "0123456789abcdef01234567"


def _volume(size=(40, 30, 20), spacing=(0.8, 0.8, 2.0)) -> "sitk.Image":
    arr = np.full(size[::-1], -1000, dtype=np.int16)
    arr[4:-4, 6:-6, 8:-8] = 40  # soft tissue block
    arr[8:-8, 12:-12, 15:-15] = 900  # bone block
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing(spacing)
    img.SetOrigin((-10.0, 20.0, -30.0))
    return img


@pytest.fixture
def job_dir(tmp_path, monkeypatch):
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    monkeypatch.setattr(server, "JOBS", jobs)
    d = jobs / JOB
    d.mkdir()
    (d / "upload.nii.gz").write_bytes(b"x")
    (d / "intake.json").write_text(json.dumps({"adapter": "synthetic"}), encoding="utf-8")
    server._status(d, state="queued", step="received", owner_id=auth.owner_id(auth.DEV_USER))

    def fake_to_nifti(job, d):
        out = d / "ct.nii.gz"
        sitk.WriteImage(_volume(), str(out), True)
        return out

    monkeypatch.setattr(server, "_to_nifti", fake_to_nifti)
    return d


def _status(d: Path) -> dict:
    return json.loads((d / "status.json").read_text())


def _fake_segmentation(d: Path) -> None:
    seg = d / "seg"
    seg.mkdir(exist_ok=True)
    ct = sitk.ReadImage(str(d / "ct.nii.gz"))
    labels = sitk.Cast(ct > 500, sitk.sitkUInt8)
    labels.CopyInformation(ct)
    sitk.WriteImage(labels, str(seg / "labels.nii.gz"), True)
    (seg / "labels.json").write_text(json.dumps({"labels": [{"id": 1, "name": "femur_left"}], "qc": {}}))
    (seg / "provenance.json").write_text(json.dumps({"plan": {"base": "total"}, "models": []}))


def _fake_mesh(res: Path) -> None:
    res.mkdir(exist_ok=True)
    (res / "manifest.json").write_text(json.dumps({
        "version": 1, "units": "m", "axes": "glTF", "lps_to_gltf": np.eye(4).tolist(),
        "structures": [{"id": 1, "name": "femur_left", "rgb": [240, 230, 210], "files": {}}],
        "combined": {"web": "combined_web.glb"},
    }))


def test_preview_is_published_before_segmentation(job_dir, monkeypatch):
    seen = {}

    def fake_run(cmd, job, d, ok_if=None, env=None):
        if "emgmirror.ctseg" in cmd:
            # what a polling viewer sees while segmentation runs
            seen["status"] = _status(d)
            seen["preview"] = json.loads((d / "result" / "preview.json").read_text())
            seen["files"] = sorted(p.name for p in (d / "result").iterdir())
            raise RuntimeError("stop after the segmentation call")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)

    st = seen["status"]
    assert st["state"] == "running"
    assert st["step"] == "segmenting"
    assert st["preview"]["ready"] is True
    assert st["preview"]["file"] == "preview.json"
    assert st["preview"]["url"] == f"/results/{JOB}/"
    assert st["preview"]["seconds"] >= 0
    # no manifest.json yet; thumb.png is the case library's picture (ANN-82), made with the preview
    assert seen["files"] == ["ct.nii.gz", "ct_render.nii.gz", "preview.json", "thumb.png"]

    p = seen["preview"]
    assert p["version"] == 1 and p["stage"] == "preview" and p["modality"] == "CT"
    assert p["volumes"] == {"ct": "ct.nii.gz", "ct_render": "ct_render.nii.gz"}
    assert p["grid"]["dimensions_xyz"] == [40, 30, 20]
    assert p["grid"]["spacing_mm_xyz"] == pytest.approx([0.8, 0.8, 2.0])
    assert p["intake"] == {"adapter": "synthetic"}
    assert p["study"]["study_hash"] == JOB[:12]
    assert p["render_volume"]["resampled"] is False  # small volume: copied as is


def test_segmentation_failure_keeps_preview_served(job_dir, monkeypatch):
    def fake_run(cmd, job, d, ok_if=None, env=None):
        raise RuntimeError("segmentation crashed")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)

    st = _status(job_dir)
    assert st["state"] == "failed"
    # an unrecognised failure is ours, never the scan's (ANN-29)
    assert st["error_class"] == "internal" and JOB in st["error"]
    assert st["preview"]["ready"] is True

    client = TestClient(server.app)
    api = client.get(f"/api/jobs/{JOB}").json()
    assert api["state"] == "failed" and api["preview"]["ready"] is True
    assert api["steps"].index("preview_ready") == api["steps"].index("reading") + 1
    r = client.get(f"/results/{JOB}/preview.json")
    assert r.status_code == 200 and r.json()["stage"] == "preview"
    assert client.get(f"/results/{JOB}/ct.nii.gz").status_code == 200
    assert client.get(f"/results/{JOB}/ct_render.nii.gz").status_code == 200
    assert client.get(f"/results/{JOB}/manifest.json").status_code == 404


def test_mesh_failure_is_not_masked_by_the_preview(job_dir, monkeypatch):
    """The mesher's ok_if is result/manifest.json; the preview must not satisfy it."""

    def fake_run(cmd, job, d, ok_if=None, env=None):
        if "emgmirror.ctseg" in cmd:
            _fake_segmentation(d)
            return
        assert ok_if is not None and not ok_if.exists()
        raise RuntimeError("mesh failed")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)
    st = _status(job_dir)
    assert st["state"] == "failed" and st["preview"]["ready"] is True
    assert (job_dir / "result" / "preview.json").exists()


def test_success_extends_preview_into_full_manifest(job_dir, monkeypatch):
    def fake_run(cmd, job, d, ok_if=None, env=None):
        if "emgmirror.ctseg" in cmd:
            _fake_segmentation(d)
        else:
            _fake_mesh(d / "result")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)

    st = _status(job_dir)
    assert st["state"] == "done" and st["step"] == "done"
    assert st["preview"]["ready"] is True
    res = job_dir / "result"
    m = json.loads((res / "manifest.json").read_text())
    # existing final contract is unchanged ...
    assert m["version"] == 1
    assert m["combined"] == {"web": "combined_web.glb"}
    assert m["volumes"]["ct"] == "ct.nii.gz" and m["volumes"]["labels"] == "labels.nii.gz"
    assert m["intake"] == {"adapter": "synthetic"}
    assert m["processing"]["geometry"]["viewer_volume"] == "ct.nii.gz"
    assert m["analysis"] == {"file": "analysis.json"}
    # finding analysis is out of MVP scope: not_scheduled is recorded but does not make the run partial (ANN-29)
    assert json.loads((res / "analysis.json").read_text())["status"] == "not_scheduled"
    assert m["processing"]["partial"] is False and m["processing"]["partial_reasons"] == []
    assert m["study"]["study_hash"] == JOB[:12]
    # ... with additive keys
    assert m["stage"] == "complete" and m["modality"] == "CT"
    assert m["volumes"]["ct_render"] == "ct_render.nii.gz"
    assert (res / "ct.nii.gz").exists() and (res / "preview.json").exists()
    assert not list(res.glob("*.tmp"))


def test_render_volume_downsamples_and_keeps_extent(tmp_path):
    img = _volume(size=(300, 40, 520), spacing=(0.5, 0.7, 0.6))
    src = tmp_path / "ct.nii.gz"
    sitk.WriteImage(img, str(src), True)
    info = server._render_volume(src, tmp_path / "render.nii.gz", max_voxels=1_000_000, max_dim=256)
    out = sitk.ReadImage(str(tmp_path / "render.nii.gz"))
    assert info["resampled"] is True
    assert max(out.GetSize()) <= 256
    assert out.GetNumberOfPixels() <= 1_000_000
    # near-isotropic output: no axis more than 1.5x coarser than another
    assert max(out.GetSpacing()) / min(out.GetSpacing()) <= 1.5
    assert out.GetDirection() == pytest.approx(img.GetDirection())
    # physical extent is kept to within one source voxel per axis
    for n0, s0, n1, s1 in zip(img.GetSize(), img.GetSpacing(), out.GetSize(), out.GetSpacing()):
        assert abs(n0 * s0 - n1 * s1) <= s1


def test_render_factors_keep_long_axis_for_whole_body_scans():
    # 512x512x800 at 0.7x0.7x1.0 mm: the old 256-per-axis cap gave factors 2,2,4 (1.4x1.4x4.0 mm, visible banding)
    f = server._render_factors((512, 512, 800), (0.7, 0.7, 1.0))
    out = [n // k for n, k in zip((512, 512, 800), f)]
    spacing = [s * k for s, k in zip((0.7, 0.7, 1.0), f)]
    assert f[2] < 4  # the long axis is no longer shrunk twice as hard as the others
    assert out[0] * out[1] * out[2] <= server.RENDER_MAX_VOXELS
    assert max(spacing) / min(spacing) <= 1.5
    # small scans are left alone
    assert server._render_factors((256, 256, 120), (0.8, 0.8, 1.0)) == [1, 1, 1]
    # the per-axis ceiling still applies
    assert server._render_factors((100, 100, 2000), (1.0, 1.0, 0.5))[2] >= 4


def test_preview_failure_does_not_block_segmentation(job_dir, monkeypatch):
    calls = []

    def broken_render(src, dst, *a, **kw):
        raise OSError("disk full")

    def fake_run(cmd, job, d, ok_if=None, env=None):
        calls.append(cmd)
        raise RuntimeError("stop")

    monkeypatch.setattr(server, "_render_volume", broken_render)
    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)
    assert calls and "emgmirror.ctseg" in calls[0]
    st = _status(job_dir)
    assert "preview" not in st
    assert st["state"] == "failed"


def test_unavailable_moose_run_makes_the_result_partial(job_dir, monkeypatch):
    moose = "moose:clin_ct_peripheral_bones"

    def fake_run(cmd, job, d, ok_if=None, env=None):
        if "emgmirror.ctseg" in cmd:
            _fake_segmentation(d)
            seg = d / "seg"
            (seg / "provenance.json").write_text(json.dumps({"plan": {"base": "total", "moose": [moose]}, "models": [
                {"source": "totalsegmentator:total", "status": "ok"},
                {"source": moose, "status": "unavailable", "error": "ModuleNotFoundError: No module named 'moosez'"},
            ]}))
            (seg / "labels.json").write_text(json.dumps({"labels": [{"id": 1, "name": "femur_left"}], "qc": {
                "anatomy_coverage": [{"anatomy_id": "humerus_left", "name": "Left humerus", "status": "unavailable",
                                      "scheduled_models": [moose]}]}}))
        else:
            _fake_mesh(d / "result")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)
    m = json.loads((job_dir / "result" / "manifest.json").read_text())
    assert m["processing"]["partial"] is True
    (reason,) = m["processing"]["partial_reasons"]
    assert reason["code"] == "model_unavailable" and reason["source"] == moose
    assert reason["structures"] == ["Left humerus"]
