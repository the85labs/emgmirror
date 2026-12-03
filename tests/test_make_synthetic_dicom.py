"""The synthetic CT DICOM generator for the end-to-end upload test (ANN-74), checked through the app's own intake.

``scripts/make_synthetic_dicom.py`` writes a ZIP the Playwright spec uploads; the spec's expected positions come
from the generator's ``--json`` description. This test proves that description matches what intake reads:
geometry (size, spacing, origin, direction in LPS) and HU at each landmark, within ``HU_EXPECTED``.
"""
from __future__ import annotations

import importlib.util
import json
import zipfile
from pathlib import Path

import numpy as np
import pydicom
import pytest
import SimpleITK as sitk

from emgmirror.ct.validate import HU_EXPECTED
from emgmirror.ctapp.intake import normalize_upload

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "make_synthetic_dicom.py"
_spec = importlib.util.spec_from_file_location("make_synthetic_dicom", SCRIPT)
gen = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gen)

BAND = {"air": "air", "fat": "fat", "muscle": "muscle", "bone": "cortical"}


@pytest.fixture(scope="module")
def series(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("synthetic")
    out = tmp / "synthetic.zip"
    desc = gen.write_series(out)
    job = tmp / "job"
    job.mkdir()
    nifti = job / "ct.nii.gz"
    info = normalize_upload(out, job, nifti, max_expanded_bytes=50 * 1024 * 1024)
    return out, desc, info, sitk.ReadImage(str(nifti))


def test_zip_is_small_and_deterministic(series, tmp_path):
    out, desc, _, _ = series
    assert out.stat().st_size <= 2 * 1024 * 1024
    again = tmp_path / "again.zip"
    assert gen.write_series(again) == desc
    assert again.read_bytes() == out.read_bytes()


def test_one_series_without_patient_data(series):
    out, desc, _, _ = series
    with zipfile.ZipFile(out) as zf:
        names = zf.namelist()
        assert len(names) == desc["dimensions_xyz"][2]
        headers = [pydicom.dcmread(zf.open(n), stop_before_pixels=True) for n in names]
    assert len({h.SeriesInstanceUID for h in headers}) == 1
    assert len({h.SOPInstanceUID for h in headers}) == len(headers)
    for h in headers:
        assert str(h.PatientName) == "ANONYMOUS^SYNTHETIC"
        assert h.PatientID == "SYNTHETIC-PHANTOM"
        assert not h.PatientBirthDate and not h.StudyDate and not h.SeriesDate
        assert h.Modality == "CT"
        assert (h.RescaleSlope, h.RescaleIntercept) == (1, -1024)


def test_intake_reads_the_described_geometry(series):
    _, desc, info, img = series
    assert info["adapter"] == "dicom-series" and info["modality"] == "CT"
    assert list(img.GetSize()) == desc["dimensions_xyz"]
    np.testing.assert_allclose(img.GetSpacing(), desc["spacing_mm_xyz"], atol=1e-6)
    np.testing.assert_allclose(img.GetOrigin(), desc["origin_mm"], atol=1e-6)
    np.testing.assert_allclose(img.GetDirection(), desc["direction"], atol=1e-9)
    assert list(info["canonical_dimensions_xyz"]) == desc["dimensions_xyz"]
    np.testing.assert_allclose(info["canonical_origin_mm"], desc["origin_mm"], atol=1e-6)
    np.testing.assert_allclose(info["canonical_direction"], desc["direction"], atol=1e-9)
    # every landmark's voxel index maps back to within half a voxel of its LPS point
    for lm in desc["landmarks"].values():
        p = img.TransformIndexToPhysicalPoint([int(v) for v in lm["ijk"]])
        assert np.all(np.abs(np.subtract(p, lm["lps_mm"])) <= np.array(desc["spacing_mm_xyz"]) / 2 + 1e-6)


def test_landmark_hu_is_in_the_expected_tissue_band(series):
    _, desc, info, img = series
    arr = sitk.GetArrayViewFromImage(img)  # z, y, x
    for name, lm in desc["landmarks"].items():
        i, j, k = lm["ijk"]
        hu = float(arr[k, j, i])
        lo, hi = HU_EXPECTED[BAND[lm["tissue"]]]
        assert lo <= hu <= hi, (name, hu)
        assert hu == lm["hu"]
    # left/right is not symmetric: the mirrored point of the left rod (patient right) is soft tissue
    i, j, k = desc["landmarks"]["bone_left_rod"]["ijk"]
    mirrored = int(round((-desc["landmarks"]["bone_left_rod"]["lps_mm"][0] - desc["origin_mm"][0])
                         / desc["spacing_mm_xyz"][0]))
    assert float(arr[k, j, mirrored]) < 500
    # the app's own HU check (ANN-61) finds air, fat, muscle and cortical bone in their bands
    assert info["hu_check"]["status"] == "ok"
    assert all(v["ok"] for k, v in info["hu_check"]["measured"]["0"].items() if isinstance(v, dict))


def test_cli_json(tmp_path, capsys):
    assert gen.main([str(tmp_path / "s.zip"), "--slices", "12", "--json"]) == 0
    doc = json.loads(capsys.readouterr().out)
    assert doc["dimensions_xyz"] == [160, 128, 12]
    assert doc["zip_bytes"] == (tmp_path / "s.zip").stat().st_size
