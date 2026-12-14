"""App intake of NIfTI volumes with slightly non-orthonormal direction cosines.

ITK refuses such headers ("orthonormal" in its error); TotalSegmentator dataset files (e.g. s1438 ct.nii.gz)
deviate by ~2e-4 from rounding in the writer. Intake repairs them with the helper ctseg uses and records a
warning in intake.json; genuine shear is still refused. Synthetic data only.
"""
from __future__ import annotations

import json
import os
import tempfile
import zipfile

import nibabel as nib
import numpy as np
import pytest
import SimpleITK as sitk

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import intake  # noqa: E402


def _sheared_nifti(path, shear: float, dtype=np.int16, scl=None):
    data = np.full((20, 24, 16), -1000, dtype)
    data[5:15, 6:18, 4:12] = 40
    aff = np.diag([-0.8, -0.8, 1.5, 1.0])
    aff[:3, 3] = (10.0, 20.0, -30.0)
    aff[0, 1] = -0.8 * shear  # x axis leans slightly into y: ~shear deviation from orthonormal
    img = nib.Nifti1Image(data, aff)
    if scl is not None:
        img.header.set_slope_inter(*scl)
    nib.save(img, str(path))
    return path


def test_itk_refuses_the_synthetic_header(tmp_path):
    """Guards the premise: the synthetic file really triggers ITK's orthonormal refusal."""
    p = _sheared_nifti(tmp_path / "upload.nii.gz", 2e-4)
    with pytest.raises(RuntimeError, match="orthonormal"):
        sitk.ReadImage(str(p))


def test_slightly_non_orthonormal_nifti_is_repaired_with_a_warning(tmp_path):
    up = _sheared_nifti(tmp_path / "upload.nii.gz", 2e-4)
    out = tmp_path / "ct.nii.gz"
    info = intake.normalize_upload(up, tmp_path, out, 10**9)

    assert info["adapter"] == "simpleitk-volume"
    assert info["direction_repaired"]["deviation"] == pytest.approx(2e-4, rel=0.05)
    assert any("non-perpendicular" in w for w in info["warnings"])
    assert any("orthonormal" in h["operation"] for h in info["conversion_history"])

    record = json.loads((tmp_path / "intake.json").read_text())
    assert record["warnings"] == info["warnings"]
    assert record["direction_repaired"]["deviation"] == pytest.approx(2e-4, rel=0.05)

    img = sitk.ReadImage(str(out))  # the canonical file is readable by ITK again
    D = np.array(img.GetDirection()).reshape(3, 3)
    assert np.allclose(D.T @ D, np.eye(3), atol=1e-6)
    assert np.allclose(D, np.eye(3), atol=1e-3)  # RAS (-x,-y) in LPS: close to identity
    assert img.GetSize() == (20, 24, 16)
    assert img.GetSpacing() == pytest.approx((0.8, 0.8, 1.5), abs=1e-6)
    assert img.GetOrigin() == pytest.approx((-10.0, -20.0, -30.0), abs=1e-4)
    assert img.GetPixelID() == sitk.sitkInt16
    assert img.GetPixel(10, 12, 8) == 40 and img.GetPixel(0, 0, 0) == -1000


def test_scaled_values_are_kept(tmp_path):
    up = _sheared_nifti(tmp_path / "upload.nii.gz", 2e-4, dtype=np.int16, scl=(1.0, -1024.0))
    info = intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)
    img = sitk.ReadImage(str(tmp_path / "ct.nii.gz"))
    assert info["direction_repaired"]
    assert img.GetPixel(10, 12, 8) == pytest.approx(40 - 1024) and img.GetPixel(0, 0, 0) == pytest.approx(-2024)


def test_repaired_volume_in_a_zip_is_listed_as_usable(tmp_path):
    vol = _sheared_nifti(tmp_path / "ct.nii.gz", 2e-4)
    up = tmp_path / "upload.zip"
    with zipfile.ZipFile(up, "w") as zf:
        zf.write(vol, "study/ct.nii.gz")
    job = tmp_path / "job"
    job.mkdir()
    info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
    assert info["direction_repaired"] and info["package_format"] == "ZIP"


def test_sheared_nifti_is_still_refused(tmp_path):
    up = _sheared_nifti(tmp_path / "upload.nii.gz", 0.3)
    with pytest.raises(ValueError, match="not perpendicular"):
        intake.normalize_upload(up, tmp_path, tmp_path / "ct.nii.gz", 10**9)
    assert not (tmp_path / "ct.nii.gz").exists()
