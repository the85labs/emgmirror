"""Modality router + MR intake tests (ANN-56). Synthetic data only, generated in the test."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import zipfile

import numpy as np
import pydicom
import pytest
import SimpleITK as sitk
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import intake, modality  # noqa: E402
from emgmirror.ctapp import server  # noqa: E402

# ANN-77: every job is created with the consent record the upload notice sends
CONSENT = {"consent_at": "2026-12-06T10:00:00.000Z", "notice_version": "test-notice"}

SOP_CLASS = {
    "CT": pydicom.uid.CTImageStorage,
    "MR": pydicom.uid.MRImageStorage,
    "DX": pydicom.uid.DigitalXRayImageStorageForPresentation,
    "CR": pydicom.uid.ComputedRadiographyImageStorage,
}


def _write_series(root, vol, *, mod, spacing=(1.0, 1.0, 1.0), with_geometry=True):
    """vol is [slice, row, col] uint16; spacing is (col, row, slice) mm."""
    root.mkdir(parents=True, exist_ok=True)
    uid = generate_uid()
    for k, plane in enumerate(vol):
        meta = FileMetaDataset()
        meta.MediaStorageSOPClassUID = SOP_CLASS[mod]
        meta.MediaStorageSOPInstanceUID = generate_uid()
        meta.TransferSyntaxUID = ExplicitVRLittleEndian
        ds = Dataset()
        ds.file_meta = meta
        ds.SOPClassUID, ds.SOPInstanceUID = meta.MediaStorageSOPClassUID, meta.MediaStorageSOPInstanceUID
        ds.Modality, ds.SeriesInstanceUID, ds.SeriesNumber = mod, uid, 3
        ds.SeriesDescription = f"synthetic {mod}"
        ds.Rows, ds.Columns = plane.shape
        ds.PixelSpacing = [float(spacing[1]), float(spacing[0])]
        if with_geometry:
            ds.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
            ds.ImagePositionPatient = [0.0, 0.0, float(k * spacing[2])]
        ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
        ds.BitsAllocated = ds.BitsStored = 16
        ds.HighBit, ds.PixelRepresentation = 15, 0
        if mod == "CT":
            ds.RescaleSlope, ds.RescaleIntercept = 1.0, -1024.0
        ds.PixelData = plane.astype(np.uint16).tobytes()
        ds.save_as(root / f"img{k:04d}.dcm", enforce_file_format=True)


def _zip_dir(src, dst):
    with zipfile.ZipFile(dst, "w") as zf:
        for p in sorted(src.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(src).as_posix())
    return dst


def _mr_volume(nz, ny=16, nx=16, seed=0):
    rng = np.random.default_rng(seed)
    vol = np.zeros((nz, ny, nx), np.uint16)
    vol[:, 3:-3, 3:-3] = rng.integers(200, 1200, size=(nz, ny - 6, nx - 6))
    return vol


def _write_nifti(path, arr, spacing):
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing(spacing)
    sitk.WriteImage(img, str(path), True)


# ------------------------------------------------------------------ classifier
def test_classifier_isotropic_120_slices_is_volumetric():
    c = modality.classify_mr((1.0, 1.0, 1.0), (256, 256, 120))
    assert c["classification"] == "volumetric"
    assert c["measured"]["slice_count"] == 120
    assert c["thresholds"] == {"max_slice_to_inplane_ratio": 2.0, "min_slices": 40}
    assert "rule" in c


def test_classifier_thick_slices_is_2d_multislice():
    c = modality.classify_mr((0.5, 0.5, 5.0), (512, 512, 24))
    assert c["classification"] == "2d_multislice"
    assert c["measured"]["slice_to_inplane_ratio"] == pytest.approx(10.0)
    assert c["measured"]["slice_axis"] == "z"


def test_classifier_few_isotropic_slices_is_2d_multislice():
    assert modality.classify_mr((1.0, 1.0, 1.0), (256, 256, 20))["classification"] == "2d_multislice"


def test_classifier_slice_axis_follows_largest_spacing():
    c = modality.classify_mr((4.0, 0.5, 0.5), (30, 256, 256))
    assert c["measured"]["slice_axis"] == "x" and c["classification"] == "2d_multislice"


def test_normalize_modality():
    assert modality.normalize_modality(None) == "CT"
    assert modality.normalize_modality("mri") == "MR"
    assert modality.normalize_modality("", default=None) is None
    with pytest.raises(ValueError):
        modality.normalize_modality("PET")


# ------------------------------------------------------------------ DICOM detection
def test_dicom_mr_detected_from_modality_tag(tmp_path):
    _write_series(tmp_path / "src", _mr_volume(12), mod="MR", spacing=(0.5, 0.5, 5.0))
    job = tmp_path / "job"
    job.mkdir()
    up = _zip_dir(tmp_path / "src", job / "upload.zip")
    info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9, modality_hint="CT")
    assert info["modality"] == "MR"
    assert info["modality_hint_ignored"] == "CT"
    assert info["intensity_units"].startswith("MR signal") and "HU from" not in info["intensity_units"]
    assert info["mr_classification"]["classification"] == "2d_multislice"
    hints = info["display_window_hints"]
    assert 200 <= hints["low"] < hints["high"] <= 1200
    on_disk = json.loads((job / "intake.json").read_text())
    assert on_disk["modality"] == "MR" and on_disk["mr_classification"]["measured"]["slice_count"] == 12


def test_dicom_ct_unchanged(tmp_path):
    vol = (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16)
    _write_series(tmp_path / "src", vol, mod="CT")
    job = tmp_path / "job"
    job.mkdir()
    up = _zip_dir(tmp_path / "src", job / "upload.zip")
    info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
    assert info["modality"] == "CT"
    assert info["intensity_units"] == "HU from DICOM rescale slope/intercept"
    assert "mr_classification" not in info and "display_window_hints" not in info
    assert info["selection_reason"].startswith("Selected by the existing primary")


@pytest.mark.parametrize("mod", ["DX", "CR"])
def test_dicom_xray_zip_goes_to_the_xray_adapter(tmp_path, mod):
    # ANN-65 replaced the "X-ray coming soon" refusal: one radiograph becomes a 2D display image, no volume
    _write_series(tmp_path / "src", _mr_volume(1, 32, 32), mod=mod, with_geometry=False)
    job = tmp_path / "job"
    job.mkdir()
    up = _zip_dir(tmp_path / "src", job / "upload.zip")
    info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
    assert info["kind"] == "xray_2d" and info["modality"] == mod
    assert (job / "result" / "xray.png").is_file()
    assert not (job / "ct.nii.gz").exists()
    assert modality.route_for(job) == "xray"


def test_dicom_xray_mixed_series_still_refused(tmp_path):
    # X-ray images that do not reach the X-ray adapter keep a plain refusal (never a CT/MR pipeline run)
    with pytest.raises(ValueError, match="Upload one X-ray at a time"):
        modality.select_dicom_series([type("S", (), {"modality": "DX", "volumetric": False,
                                                       "slice_spacing": None})()])


def test_nifti_defaults_to_ct(tmp_path):
    _write_nifti(tmp_path / "upload.nii.gz", np.zeros((8, 8, 8), np.int16), (1.0, 1.0, 1.0))
    info = intake.normalize_upload(tmp_path / "upload.nii.gz", tmp_path, tmp_path / "ct.nii.gz", 10**9)
    assert info["modality"] == "CT" and info["modality_source"].startswith("default")
    assert "mr_classification" not in info


# ------------------------------------------------------------------ server routing
@pytest.fixture
def jobs(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path)
    return tmp_path


def _new_job(jobs, arr, spacing, hint):
    job = "ab" * 12
    d = jobs / job
    d.mkdir()
    _write_nifti(d / "upload.nii.gz", arr, spacing)
    server._status(d, state="queued", step="received", modality_hint=hint)
    return job, d


def _no_subprocess(*a, **k):
    raise AssertionError("no subprocess may run for this modality")


def test_server_mr_nifti_volume_only_manifest(jobs, monkeypatch):
    # ANN-84: volumetric MR is segmented by default; with MR segmentation switched off it stays volume-only
    monkeypatch.setenv("CTAPP_MR_SEGMENTATION", "0")
    monkeypatch.setattr(subprocess, "run", _no_subprocess)
    job, d = _new_job(jobs, _mr_volume(120, 24, 24).astype(np.int16), (1.0, 1.0, 1.0), "MR")
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done", st
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["modality"] == "MR" and m["kind"] == "volume_only"
    assert m["volumes"] == {"ct": "ct.nii.gz", "image": "ct.nii.gz"}
    assert (d / "result" / "ct.nii.gz").is_file()
    assert m["classification"]["classification"] == "volumetric"
    assert m["warnings"] == [] and m["structures"] == []
    assert m["display_window_hints"]["width"] > 0
    assert m["intensity_units"].startswith("MR signal")


def test_server_mr_2d_multislice_warns(jobs, monkeypatch):
    monkeypatch.setattr(subprocess, "run", _no_subprocess)
    job, d = _new_job(jobs, _mr_volume(24, 24, 24).astype(np.int16), (0.5, 0.5, 5.0), "MR")
    server._process(job)
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["classification"]["classification"] == "2d_multislice"
    assert m["warnings"] == ["Limited 3D: this series is not volumetric"]


def test_server_xray_hint_fails_with_plain_message(jobs, monkeypatch):
    # a 3D volume file uploaded with an X-ray hint is refused plainly (the X-ray route takes 2D images only)
    monkeypatch.setattr(subprocess, "run", _no_subprocess)
    job, d = _new_job(jobs, np.zeros((4, 8, 8), np.int16), (1.0, 1.0, 1.0), "DX")
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused"
    assert st["error"] == ("This file is a 3D volume, not an X-ray. Upload the X-ray as a single DICOM file, "
                           "PNG or JPEG.")


def test_server_ct_still_runs_segmentation_and_meshing(jobs, monkeypatch):
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        if "emgmirror.ctseg" in cmd:
            seg = cmd[cmd.index("--out") + 1]
            os.makedirs(seg, exist_ok=True)
            ref = sitk.ReadImage(cmd[cmd.index("--input") + 1])
            lab = sitk.Image(ref.GetSize(), sitk.sitkUInt8)
            lab.CopyInformation(ref)
            sitk.WriteImage(lab, os.path.join(seg, "labels.nii.gz"), True)
            for name, doc in (("labels.json", {"labels": [], "qc": {}}), ("provenance.json", {"plan": {}})):
                with open(os.path.join(seg, name), "w") as fh:
                    json.dump(doc, fh)
        else:
            res = cmd[-2]
            os.makedirs(res, exist_ok=True)
            with open(os.path.join(res, "manifest.json"), "w") as fh:
                json.dump({"version": 1, "structures": [], "combined": {"web": "model.glb"}}, fh)
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(subprocess, "run", fake_run)
    job, d = _new_job(jobs, np.zeros((8, 8, 8), np.int16), (1.0, 1.0, 1.0), None)
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done", st
    # ANN-73: on CPU a draft segmentation + mesh pass runs first, then the full pass
    if server._draft_enabled():
        assert len(calls) == 4 and "emgmirror.ctseg" in calls[0] and "--fast" in calls[0]
        calls = calls[2:]
    assert len(calls) == 2 and "emgmirror.ctseg" in calls[0]
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["combined"] == {"web": "model.glb"} and m["volumes"]["ct"] == "ct.nii.gz"
    # ANN-55 adds a top-level modality to every final manifest (CT and MR alike).
    assert m["intake"]["modality"] == "CT" and m["modality"] == "CT"


def test_api_modality_hint(jobs):
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    assert client.post("/api/jobs", params={**CONSENT, "name": "a.nii.gz", "modality": "PET"}).status_code == 400
    r = client.post("/api/jobs", params={**CONSENT, "name": "a.nii.gz", "modality": "mri"})
    assert r.status_code == 200
    st = json.loads((jobs / r.json()["job"] / "status.json").read_text())
    assert st["modality_hint"] == "MR"
    r = client.post("/api/jobs", params={**CONSENT, "name": "a.nii.gz"})
    assert json.loads((jobs / r.json()["job"] / "status.json").read_text())["modality_hint"] is None
