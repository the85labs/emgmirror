"""Series / volume choice for uploads with several candidates (ANN-25). Synthetic data only.

Covers ``intake.list_candidates``, ``normalize_upload(selection=...)``, ``GET /api/jobs/{job}/series`` and
``POST /api/jobs/{job}/start?series=<id>``.
"""
from __future__ import annotations

import json
import os
import queue
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import pytest
import SimpleITK as sitk

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import intake  # noqa: E402
from emgmirror.ctapp import server  # noqa: E402

# ANN-77: every job is created with the consent record the upload notice sends
CONSENT = {"consent_at": "2026-12-06T10:00:00.000Z", "notice_version": "test-notice"}

from test_ctapp_intake_large import write_ct_dicom_zip  # noqa: E402


def multi_series_zip(path: Path) -> Path:
    """Series 2: thin bone (24 x 0.5 mm); series 3: soft 2 mm (10 slices); series 4: a 3-slice localizer."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as zf:
        write_ct_dicom_zip(path, 24, 32, series_number=2, description="Bone 0.5", kernel="FC30",
                           spacing=(0.7, 0.7, 0.5), zf=zf, prefix="bone")
        write_ct_dicom_zip(path, 10, 32, series_number=3, description="Soft 2.0", kernel="FC03",
                           spacing=(0.7, 0.7, 2.0), zf=zf, prefix="soft")
        write_ct_dicom_zip(path, 3, 32, series_number=4, description="Scout", kernel="FC03",
                           spacing=(0.7, 0.7, 5.0), zf=zf, prefix="scout")
    return path


def _nifti_bytes(arr: np.ndarray, spacing=(1.0, 1.0, 1.0)) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / "v.nii.gz"
        img = sitk.GetImageFromArray(arr)
        img.SetSpacing(spacing)
        sitk.WriteImage(img, str(f), True)
        return f.read_bytes()


def multi_volume_zip(path: Path) -> Path:
    """A CT volume plus two label masks, as research exports often ship."""
    ct = np.full((20, 24, 28), -1000, np.int16)
    ct[5:15, 6:18, 7:21] = 300
    mask = (ct > 0).astype(np.uint8)
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("case/ct.nii.gz", _nifti_bytes(ct, (0.8, 0.8, 1.5)))
        zf.writestr("case/masks/liver_mask.nii.gz", _nifti_bytes(mask, (0.8, 0.8, 1.5)))
        zf.writestr("case/seg.nii.gz", _nifti_bytes(mask.astype(np.int16) * 3, (0.8, 0.8, 1.5)))
    return path


# ------------------------------------------------------------------ intake: DICOM series
def test_listing_reports_series_and_the_automatic_choice(tmp_path):
    up = multi_series_zip(tmp_path / "upload.zip")
    listing = intake.list_candidates(up, tmp_path, 10**9)
    assert listing["kind"] == "dicom" and listing["selectable"] is True and listing["error"] is None
    assert listing["default"] == "2" and "finest voxel volume" in listing["default_reason"]
    by_id = {c["id"]: c for c in listing["candidates"]}
    assert set(by_id) == {"2", "3", "4"}
    bone = by_id["2"]
    assert bone == {**bone, "series_number": 2, "description": "Bone 0.5", "kernel": "FC30", "modality": "CT",
                    "rows": 32, "cols": 32, "slices": 24, "loaded_slices": 24, "slice_thickness_mm": 0.5,
                    "slice_spacing_mm": 0.5, "usable": True, "default": True}
    assert by_id["3"]["usable"] and not by_id["3"]["default"] and by_id["3"]["slice_thickness_mm"] == 2.0
    assert not by_id["4"]["usable"] and any(">= 8 slices" in p for p in by_id["4"]["problems"])
    # the listing extracted the package once; intake reuses it
    assert (tmp_path / "input_package.json").is_file()


def test_auto_selection_is_recorded(tmp_path):
    up = multi_series_zip(tmp_path / "upload.zip")
    info = intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)
    assert info["selection"] == "auto" and info["selected_series_number"] == 2 and info["selected_candidate"] == "2"
    saved = json.loads((tmp_path / "intake.json").read_text())
    assert saved["selection"] == "auto"
    assert [a["selected"] for a in saved["available_series"]] == [True, False, False]


def test_user_selection_overrides_and_keeps_geometry_and_hu(tmp_path):
    up = multi_series_zip(tmp_path / "upload.zip")
    info = intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9, selection="3")
    assert info["selection"] == "user" and info["selected_series_number"] == 3
    assert "chosen by the user" in info["selection_reason"]
    out = sitk.ReadImage(str(tmp_path / "ct.nii.gz"))
    assert out.GetSize() == (32, 32, 10) and out.GetPixelID() == sitk.sitkInt16
    assert np.allclose(out.GetSpacing(), (0.7, 0.7, 2.0), atol=1e-5)
    arr = sitk.GetArrayViewFromImage(out)
    assert arr[0, 0, 0] == -1000 and arr[9, 16, 16] == 909
    assert json.loads((tmp_path / "intake.json").read_text())["selection"] == "user"


@pytest.mark.parametrize("choice,msg", [("4", "cannot be processed"), ("99", "not in this upload")])
def test_invalid_user_selection_is_explained(tmp_path, choice, msg):
    up = multi_series_zip(tmp_path / "upload.zip")
    with pytest.raises(ValueError, match=msg):
        intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9, selection=choice)


def test_duplicate_series_numbers_get_distinct_ids(tmp_path):
    up = tmp_path / "upload.zip"
    with zipfile.ZipFile(up, "w") as zf:
        write_ct_dicom_zip(up, 12, 16, series_number=5, zf=zf, prefix="a")
        write_ct_dicom_zip(up, 12, 16, series_number=5, spacing=(0.7, 0.7, 1.0), zf=zf, prefix="b")
    ids = [c["id"] for c in intake.list_candidates(up, tmp_path, 10**9)["candidates"]]
    assert sorted(ids) == ["5", "5-2"]


def test_missing_slices_warn_with_what_was_loaded(tmp_path):
    up = write_ct_dicom_zip(tmp_path / "upload.zip", 30, 16, skip=(20,))
    entry = intake.list_candidates(up, tmp_path, 10**9)["candidates"][0]
    assert entry["slices"] == 29 and entry["loaded_slices"] == 20
    assert any("gaps in slice positions" in p for p in entry["problems"])
    info = intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)
    assert "only the longest contiguous part (20 of 29 slices)" in info["warnings"][0]


def test_no_loadable_series_lists_what_was_found(tmp_path):
    up = write_ct_dicom_zip(tmp_path / "upload.zip", 3, 16, series_number=7, description="Scout")
    listing = intake.list_candidates(up, tmp_path, 10**9)
    assert listing["default"] is None and "series 7" in listing["error"]
    with pytest.raises(ValueError, match=r"no volumetric CT series found.*Found series 7 \(CT, 3 slices, 'Scout'\)"):
        intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)


def test_zip_without_images_is_explained(tmp_path):
    up = tmp_path / "upload.zip"
    with zipfile.ZipFile(up, "w") as zf:
        zf.writestr("notes.txt", "nothing here")
    with pytest.raises(ValueError, match="no DICOM images and no 3D volume"):
        intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)


def test_damaged_zip_is_explained(tmp_path):
    up = tmp_path / "upload.zip"
    up.write_bytes(b"PK\x03\x04 not really a zip")
    with pytest.raises(ValueError, match="damaged or incomplete"):
        intake.list_candidates(up, tmp_path, 10**9)


# ------------------------------------------------------------------ intake: several volumes in one ZIP
def test_multi_volume_zip_lists_and_defaults_to_the_ct(tmp_path):
    up = multi_volume_zip(tmp_path / "upload.zip")
    listing = intake.list_candidates(up, tmp_path, 10**9)
    assert listing["kind"] == "volumes" and listing["selectable"] is True
    assert listing["default"] == "case/ct.nii.gz"
    by_id = {c["id"]: c for c in listing["candidates"]}
    assert by_id["case/masks/liver_mask.nii.gz"]["looks_like_mask"]
    assert by_id["case/seg.nii.gz"]["looks_like_mask"] and not by_id["case/ct.nii.gz"]["looks_like_mask"]
    assert by_id["case/ct.nii.gz"]["dimensions_xyz"] == [28, 24, 20]


def test_multi_volume_zip_no_longer_fails_and_honours_the_choice(tmp_path):
    up = multi_volume_zip(tmp_path / "upload.zip")
    info = intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)
    assert info["selection"] == "auto" and info["selected_candidate"] == "case/ct.nii.gz"
    assert sitk.ReadImage(str(tmp_path / "ct.nii.gz")).GetPixelID() == sitk.sitkInt16

    job2 = tmp_path / "j2"
    job2.mkdir()
    up2 = multi_volume_zip(job2 / "upload.zip")
    info = intake.normalize_upload(up2, job2, job2 / "ct.nii.gz", 10**9, selection="case/masks/liver_mask.nii.gz")
    assert info["selection"] == "user" and info["selected_candidate"] == "case/masks/liver_mask.nii.gz"
    assert sitk.ReadImage(str(job2 / "ct.nii.gz")).GetPixelID() == sitk.sitkUInt8
    with pytest.raises(ValueError, match="is not a volume in this upload"):
        intake.normalize_upload(up2, job2, job2 / "ct2.nii.gz", 10**9, selection="case/other.nii.gz")


def test_single_volume_listing_is_not_selectable(tmp_path):
    img = sitk.Image([8, 8, 8], sitk.sitkInt16)
    sitk.WriteImage(img, str(tmp_path / "upload.nii.gz"))
    listing = intake.list_candidates(tmp_path / "upload.nii.gz", tmp_path, 10**9)
    assert listing["kind"] == "volume" and listing["selectable"] is False and listing["candidates"][0]["usable"]
    with pytest.raises(ValueError, match="applies only to ZIP uploads"):
        intake.normalize_upload(tmp_path / "upload.nii.gz", tmp_path, tmp_path / "ct.nii.gz", 10**9, selection="x")


# ------------------------------------------------------------------ API
@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    monkeypatch.setattr(server, "JOBS", tmp_path)
    monkeypatch.setattr(server, "work", queue.Queue())  # keep the background worker out of these tests
    return TestClient(server.app)


def _upload(client, data: bytes, name: str = "scan.zip") -> str:
    job = client.post("/api/jobs", params={**CONSENT, "name": name}).json()["job"]
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=data).status_code == 200
    return job


def test_api_series_listing_and_user_choice(client, tmp_path):
    data = multi_series_zip(tmp_path / "src.zip").read_bytes()
    job = _upload(client, data)
    r = client.get(f"/api/jobs/{job}/series")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["job"] == job and body["kind"] == "dicom" and body["selectable"] and body["default"] == "2"
    assert body["selected"] is None
    assert [c["id"] for c in body["candidates"] if c["usable"]] == ["2", "3"]

    bad = client.post(f"/api/jobs/{job}/start", params={"series": "4"})
    assert bad.status_code == 400 and "Choose one of: 2, 3" in bad.json()["detail"]
    r = client.post(f"/api/jobs/{job}/start", params={"series": "3"})
    assert r.status_code == 200 and r.json()["series"] == "3"
    d = tmp_path / job
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "queued" and st["series_selection"] == "3"
    assert client.get(f"/api/jobs/{job}/series").json()["selected"] == "3"

    server._to_nifti(job, d)  # what the worker runs first
    info = json.loads((d / "intake.json").read_text())
    assert info["selection"] == "user" and info["selected_series_number"] == 3


def test_api_start_without_series_uses_the_automatic_choice(client, tmp_path):
    job = _upload(client, multi_series_zip(tmp_path / "src.zip").read_bytes())
    assert client.post(f"/api/jobs/{job}/start").status_code == 200
    d = tmp_path / job
    assert json.loads((d / "status.json").read_text())["series_selection"] is None
    server._to_nifti(job, d)
    info = json.loads((d / "intake.json").read_text())
    assert info["selection"] == "auto" and info["selected_series_number"] == 2


def test_api_multi_volume_choice(client, tmp_path):
    job = _upload(client, multi_volume_zip(tmp_path / "src.zip").read_bytes())
    body = client.get(f"/api/jobs/{job}/series").json()
    assert body["kind"] == "volumes" and body["default"] == "case/ct.nii.gz"
    assert client.post(f"/api/jobs/{job}/start", params={"series": "case/seg.nii.gz"}).status_code == 200
    server._to_nifti(job, tmp_path / job)
    assert json.loads((tmp_path / job / "intake.json").read_text())["selected_candidate"] == "case/seg.nii.gz"


def test_api_series_errors(client, tmp_path):
    job = client.post("/api/jobs", params={**CONSENT, "name": "scan.zip"}).json()["job"]
    assert client.get(f"/api/jobs/{job}/series").status_code == 409  # nothing uploaded yet
    client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=b"PK\x03\x04 truncated")
    r = client.get(f"/api/jobs/{job}/series")
    assert r.status_code == 422 and "damaged or incomplete" in r.json()["detail"]
    assert client.get("/api/jobs/" + "0" * 24 + "/series").status_code == 404


def test_api_new_part_invalidates_an_earlier_listing(client, tmp_path):
    data = multi_series_zip(tmp_path / "src.zip").read_bytes()
    job = client.post("/api/jobs", params={**CONSENT, "name": "scan.zip"}).json()["job"]
    half = len(data) // 2
    client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=data[:half])
    assert client.get(f"/api/jobs/{job}/series").status_code == 422  # too early: the ZIP is incomplete
    client.put(f"/api/jobs/{job}/part", params={"n": 1}, content=data[half:])
    r = client.get(f"/api/jobs/{job}/series")
    assert r.status_code == 200 and r.json()["default"] == "2"


def test_api_single_nifti_flow_unchanged(client, tmp_path):
    img = sitk.Image([8, 8, 8], sitk.sitkInt16)
    sitk.WriteImage(img, str(tmp_path / "v.nii.gz"))
    job = _upload(client, (tmp_path / "v.nii.gz").read_bytes(), name="v.nii.gz")
    body = client.get(f"/api/jobs/{job}/series").json()
    assert body["kind"] == "volume" and body["selectable"] is False
    assert client.post(f"/api/jobs/{job}/start", params={"series": "x"}).status_code == 400
    assert client.post(f"/api/jobs/{job}/start").status_code == 200
