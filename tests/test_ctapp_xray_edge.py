"""X-ray confirm API and intake edge states (ANN-67 E4-E11, F2/F3/F5) and hospital CD-export ZIPs (ANN-80).

Synthetic data only, generated in the tests (pydicom / Pillow). Shared fixtures come from test_ctapp_xray.
"""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import numpy as np
import pydicom
import pytest
from PIL import Image
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

from test_ctapp_xray import (  # noqa: F401 - jobs is a fixture
    COLS, PHI, ROWS, _MustNotRun, assert_no_phi, display, jobs, phantom, png_chunks, regions, write_xray_dicom,
)

from emgmirror.ctapp import failures, intake, modality, server, xray_confirm, xray_regions

from ctapp_helpers import dev_owner  # ANN-30: job folders written here belong to the CTAPP_DEV user

JOB = "cd" * 12


def _zip(path: Path, members: dict) -> Path:
    """Write a ZIP from {member name: bytes or a source Path}."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as zf:
        for name, data in members.items():
            if isinstance(data, Path):
                zf.write(data, name)
            else:
                zf.writestr(name, data)
    return path


def _intake(upload: Path, hint: str | None = None) -> dict:
    return intake.normalize_upload(upload, upload.parent, upload.parent / "ct.nii.gz", 10**9, modality_hint=hint)


def _non_image_dicom(path: Path, sop: str, mod: str, *, with_rows: bool = False) -> Path:
    """A presentation state / report-like DICOM object (no pixel data)."""
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID, meta.MediaStorageSOPInstanceUID = sop, generate_uid()
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = meta
    ds.SOPClassUID, ds.SOPInstanceUID = sop, meta.MediaStorageSOPInstanceUID
    ds.Modality = mod
    ds.PatientName = PHI["PatientName"]
    if with_rows:  # some exports carry image-like attributes on non-image objects; the SOP class decides
        ds.Rows, ds.Columns = 10, 10
    path.parent.mkdir(parents=True, exist_ok=True)
    ds.save_as(path, enforce_file_format=True)
    return path


def _dicomdir(path: Path) -> Path:
    return _non_image_dicom(path, "1.2.840.10008.1.3.10", "")


def _png_bytes(size=(30, 20), value=90) -> bytes:
    buf = io.BytesIO()
    Image.new("L", size, value).save(buf, format="PNG")
    return buf.getvalue()


# a HEIC file starts with an ISO-BMFF 'ftyp' box with a HEIF brand
HEIC_BYTES = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + b"\x00" * 64


# ------------------------------------------------------------------ manifest contract (scope 1)
def _done_xray_job(jobs: Path, monkeypatch, writer) -> Path:
    monkeypatch.setattr(server, "_run", _MustNotRun())
    d = jobs / JOB
    d.mkdir()
    writer(d)
    server._status(d, state="queued", step="received", modality_hint=None, created=0, owner_id=dev_owner())
    server._process(JOB)
    return d


def test_manifest_carries_resolved_notices_image_and_is_photo(jobs, monkeypatch):
    d = _done_xray_job(jobs, monkeypatch, lambda d: write_xray_dicom(
        d / "upload.dcm", "DX", phi=False, extra={"BurnedInAnnotation": "NO", "PatientOrientation": ["A", "F"]}))
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done", st
    x = json.loads((d / "result" / "manifest.json").read_text())["xray"]
    assert x["resolved"] == xray_regions.resolve({"BodyPartExamined": "KNEE", "ViewPosition": "AP",
                                                  "ImageLaterality": "L", "Laterality": "L"})
    assert (x["resolved"]["region"], x["resolved"]["view"], x["resolved"]["side"]) == ("knee", "AP", "L")
    assert x["notices"] == []
    assert x["image"] == {"file": "xray.png", "width": COLS, "height": ROWS}
    assert x["is_photo"] is False and x["PatientOrientation"] == ["A", "F"]
    assert x["BodyPartExamined"] == "KNEE"  # existing fields kept
    assert set(x["notices"]) <= set(intake.XRAY_NOTICES)


def test_free_text_only_suggests(tmp_path):
    """A3 server side: "KNEE LAT RT" in SeriesDescription is a suggestion; the text itself is not stored."""
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", phi=False, extra={
        "BodyPartExamined": "", "ImageLaterality": "", "Laterality": "", "ViewPosition": "",
        "SeriesDescription": "KNEE LAT RT"})
    info = _intake(up)
    r = info["resolved"]
    assert (r["region"], r["side"], r["view"]) == (None, None, "unknown")
    assert r["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}
    assert "KNEE LAT RT" not in (tmp_path / "j" / "intake.json").read_text()


# ------------------------------------------------------------------ E4 side conflict
def test_e4_side_conflict_notice(tmp_path):
    info = _intake(write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX",
                                    extra={"ImageLaterality": "L", "Laterality": "R"}))
    assert "side_conflict" in info["notices"]
    assert info["resolved"]["side"] is None and info["resolved"]["needs_confirmation"]


def test_e4_no_conflict_for_midline_region(tmp_path):
    info = _intake(write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra={
        "BodyPartExamined": "PELVIS", "ImageLaterality": "L", "Laterality": "R"}))
    assert "side_conflict" not in info["notices"]


# ------------------------------------------------------------------ E5 CT / MR in the X-ray flow
def test_e5_single_ct_slice_refused(tmp_path):
    with pytest.raises(ValueError) as err:
        _intake(write_xray_dicom(tmp_path / "j" / "upload.dcm", "CT"))
    assert str(err.value) == "This looks like a CT or MRI scan, not an X-ray."
    assert failures.classify_exception(err.value, JOB).error_class == failures.INPUT_REFUSED


def test_e5_single_ct_slice_in_a_zip_refused(tmp_path):
    src = write_xray_dicom(tmp_path / "src" / "IM1", "CT")
    with pytest.raises(ValueError) as err:
        _intake(_zip(tmp_path / "j" / "upload.zip", {"IM1": src}))
    assert str(err.value) == intake.XRAY_VOLUME_SLICE


def test_e5_volume_in_xray_continues_on_the_ct_path(tmp_path):
    from test_ctapp_modality import _write_series, _zip_dir

    _write_series(tmp_path / "src", (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16), mod="CT")
    job = tmp_path / "job"
    job.mkdir()
    info = _intake(_zip_dir(tmp_path / "src", job / "upload.zip"), hint="DX")  # X-ray hint is ignored for DICOM
    assert info["adapter"] == "dicom-series" and info["modality"] == "CT" and info.get("kind") != "xray_2d"
    assert modality.route_for(job) == "CT" and not (job / "result" / "xray.png").exists()


# ------------------------------------------------------------------ E6 multi-frame
def test_e6_multiframe_first_frame_only(tmp_path):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX")
    ds = pydicom.dcmread(up)
    first = np.frombuffer(ds.PixelData, dtype=np.uint16).reshape(ROWS, COLS)
    flat = np.full_like(first, 100)
    ds.NumberOfFrames = 3
    ds.PixelData = np.stack([first, flat, flat]).tobytes()
    ds.save_as(up, enforce_file_format=True)
    info = _intake(up)
    assert info["frames"] == 3 and "multiframe" in info["notices"]
    assert intake.XRAY_MULTIFRAME_WARNING in info["warnings"]
    img, r = display(tmp_path / "j"), regions()
    assert img.shape == (ROWS, COLS) and img[r["bone"]].mean() > img[r["background"]].mean() + 100  # frame 1


# ------------------------------------------------------------------ E7 for processing
def test_e7_for_processing_default_window(tmp_path):
    info = _intake(write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX",
                                    extra={"PresentationIntentType": "FOR PROCESSING"}))
    assert "for_processing" in info["notices"]
    assert info["display"]["window"]["method"].startswith("percentile")  # default window
    assert display(tmp_path / "j")[regions()["bone"]].mean() > 200


# ------------------------------------------------------------------ E8 undecodable
def _jpeg2000_garbage(path: Path) -> Path:
    from pydicom.encaps import encapsulate

    up = write_xray_dicom(path, "DX")
    ds = pydicom.dcmread(up)
    ds.file_meta.TransferSyntaxUID = pydicom.uid.JPEG2000
    ds.PixelData = encapsulate([b"\xff\x4f\xff\x51" + b"\x13" * 200])
    ds["PixelData"].VR = "OB"
    ds.save_as(up, enforce_file_format=True)
    return up


def test_e8_undecodable_unsupported_transfer_syntax(tmp_path):
    with pytest.raises(ValueError) as err:
        _intake(_jpeg2000_garbage(tmp_path / "j" / "upload.dcm"))
    assert str(err.value) == "We couldn't read the image in this file."
    assert not (tmp_path / "j" / "result" / "xray.png").exists()


@pytest.mark.parametrize("case", ["transfer_syntax", "corrupt_png"])
def test_e8_undecodable_job_is_input_refused_not_a_server_error(jobs, monkeypatch, case):
    def writer(d):
        if case == "transfer_syntax":
            _jpeg2000_garbage(d / "upload.dcm")
        else:
            (d / "upload.png").write_bytes(_png_bytes()[:-30] + b"\x00" * 30)  # damaged IDAT / IEND

    d = _done_xray_job(jobs, monkeypatch, writer)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused", st
    assert st["error"] == intake.XRAY_UNREADABLE
    assert not (d / "result" / "manifest.json").exists()


def test_e8_unexpected_decoder_error_becomes_refusal(tmp_path, monkeypatch):
    def boom(*a, **k):
        raise IndexError("decoder internals")

    monkeypatch.setattr(intake, "_xray_from_bitmap", boom)
    (tmp_path / "j").mkdir()
    (tmp_path / "j" / "upload.png").write_bytes(_png_bytes())
    with pytest.raises(ValueError, match="^We couldn't read the image in this file.$"):
        _intake(tmp_path / "j" / "upload.png")


# ------------------------------------------------------------------ E9 phone photo
def test_e9_phone_photo_jpeg_with_exif_gps(jobs, monkeypatch):
    def writer(d):
        exif = Image.Exif()
        exif[0x010F], exif[0x0110] = "PHIPHONEMAKE", "PHIPHONEMODEL"
        gps = exif.get_ifd(0x8825)
        gps[1], gps[2], gps[3], gps[4] = "N", (12.0, 34.0, 56.0), "E", (77.0, 35.0, 1.0)
        Image.fromarray(np.clip(phantom() / 16, 0, 255).astype(np.uint8)).convert("RGB").save(
            d / "upload.jpg", exif=exif.tobytes(), quality=95)
        with Image.open(d / "upload.jpg") as im:
            assert im.getexif().get_ifd(0x8825)  # the fixture really carries GPS

    d = _done_xray_job(jobs, monkeypatch, writer)
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    x = json.loads((d / "result" / "manifest.json").read_text())["xray"]
    assert x["is_photo"] is True and "phone_photo" in x["notices"] and "orientation_missing" in x["notices"]
    assert x["resolved"]["region"] is None and x["resolved"]["side"] is None  # region and side always asked
    out = (d / "result" / "xray.png").read_bytes()
    assert png_chunks(d / "result" / "xray.png") == ["IHDR", "IDAT", "IEND"]
    assert b"Exif" not in out and b"GPS" not in out and b"PHIPHONE" not in out
    with Image.open(d / "result" / "xray.png") as im:
        assert not im.getexif()
    assert_no_phi(d, skip_upload=False, extra=["PHIPHONEMAKE", "PHIPHONEMODEL"])


# ------------------------------------------------------------------ E10 burned-in annotation
@pytest.mark.parametrize("value,expected", [("YES", True), (None, True), ("NO", False)])
def test_e10_burned_in(tmp_path, value, expected):
    extra = {"BurnedInAnnotation": value} if value else {}
    info = _intake(write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra=extra))
    assert ("burned_in" in info["notices"]) is expected


# ------------------------------------------------------------------ E11 more than one image
def test_e11_multi_upload_rejected_before_processing(tmp_path):
    members = {f"x{k}.dcm": write_xray_dicom(tmp_path / "src" / f"x{k}.dcm", "DX") for k in range(3)}
    up = _zip(tmp_path / "j" / "upload.zip", members)
    listing = intake.list_candidates(up, up.parent, 10**9)
    assert listing["error"] == "One X-ray at a time for now. Upload the next one after this."
    assert listing["candidates"][0]["usable"] is False
    with pytest.raises(ValueError) as err:
        _intake(up)
    assert str(err.value) == intake.XRAY_MULTIPLE
    assert not (up.parent / "result").exists() and not (up.parent / "intake.json").exists()


def test_e11_multi_upload_job_fails_input_refused(jobs, monkeypatch, tmp_path):
    members = {f"x{k}.png": _png_bytes(value=40 * k + 10) for k in range(3)}
    d = _done_xray_job(jobs, monkeypatch, lambda d: _zip(d / "upload.zip", members))
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused" and st["error"] == intake.XRAY_MULTIPLE
    assert not (d / "result").exists()


# ------------------------------------------------------------------ HEIC (P4)
@pytest.mark.parametrize("name", ["upload.heic", "upload.HEIF", "upload.jpg"])
def test_heic_refused(tmp_path, name):
    (tmp_path / "j").mkdir()
    up = tmp_path / "j" / name
    up.write_bytes(HEIC_BYTES)
    with pytest.raises(ValueError) as err:
        _intake(up)
    assert str(err.value) == ("iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG "
                              "and upload it again.")


def test_heic_in_zip_refused(tmp_path):
    with pytest.raises(ValueError, match="HEIC"):
        _intake(_zip(tmp_path / "j" / "upload.zip", {"IMG_0001.HEIC": HEIC_BYTES, "notes.txt": b"x"}))


def test_heic_api(jobs):
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    job = client.post("/api/jobs", params={"name": "IMG_0001.HEIC"}).json()["job"]
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=HEIC_BYTES).status_code == 200
    r = client.get(f"/api/jobs/{job}/series")
    assert r.status_code == 422 and r.json()["detail"] == intake.XRAY_HEIC


# ------------------------------------------------------------------ F2 / F3 / F5 privacy
def test_f2_f3_sex_age_birthdate_never_read_or_stored(tmp_path, monkeypatch):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra={
        "PatientSex": "F", "PatientAge": "007Y", "PatientBirthDate": "20190101"})
    parsed = []
    real = pydicom.dcmread

    def spy(*a, **k):
        ds = real(*a, **k)
        parsed.append(ds)
        return ds

    monkeypatch.setattr(pydicom, "dcmread", spy)
    _intake(up)
    full = [ds for ds in parsed if "PixelData" in ds]
    assert full, "the decoder read the file"
    for ds in parsed:
        for keyword in ("PatientSex", "PatientAge", "PatientBirthDate", "PatientName"):
            assert keyword not in ds  # never parsed
    text = (tmp_path / "j" / "intake.json").read_text()
    for needle in ("PatientSex", "PatientAge", "BirthDate", "007Y", "20190101", '"sex"', '"age"'):
        assert needle not in text


INTAKE_KEYS = {"adapter", "kind", "source_format", "package_format", "modality", "modality_source", "sop_class",
               "frames", "intensity_units", "xray", "display", "warnings", "is_photo", "resolved", "notices",
               "privacy", "selection", "modality_hint_ignored", "xray_confirmed", "xray_confirm_history"}
XRAY_KEYS = {"modality", "BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality", "unrecognised",
             "PixelSpacing",
             "ImagerPixelSpacing", "PatientOrientation", "rows", "columns"}


def test_f5_intake_whitelisted_keys_and_original_deleted(jobs, monkeypatch):
    d = _done_xray_job(jobs, monkeypatch, lambda d: write_xray_dicom(d / "upload.dcm", "CR", extra={
        "PatientSex": "M", "PatientAge": "045Y"}))
    info = json.loads((d / "intake.json").read_text())
    assert set(info) <= INTAKE_KEYS, set(info) - INTAKE_KEYS
    assert set(info["xray"]) == XRAY_KEYS
    assert not list(d.glob("upload.*")) and not (d / "input_package").exists()
    assert_no_phi(d, skip_upload=False)


# ------------------------------------------------------------------ ANN-80 hospital CD exports
def _cd_export(tmp_path: Path, n_xrays: int = 1, extra: dict | None = None) -> dict:
    members: dict = {
        "README.TXT": b"Patient CD. Run the viewer.",
        "AUTORUN.INF": b"[autorun]\nopen=viewer/viewer.exe\n",
        "viewer/viewer.exe": b"MZ\x90\x00" + b"\x00" * 200,
        "viewer/index.html": b"<html><body>Viewer</body></html>",
        "viewer/icons/logo.png": _png_bytes((16, 16), 200),  # viewer asset, not the X-ray
        "viewer/thumbs/IM000001.jpg": b"\xff\xd8\xff\xe0" + b"\x00" * 50,
        "viewer/plugins.zip": _zip_bytes({"inner.exe": b"MZ", "inner.dcm": b"x"}),
        "DICOMDIR": _dicomdir(tmp_path / "parts" / "DICOMDIR").read_bytes(),
        "DICOM/PR000001": _non_image_dicom(tmp_path / "parts" / "pr", "1.2.840.10008.5.1.4.1.1.11.1", "PR",
                                           with_rows=True).read_bytes(),
        "DICOM/SR000001": _non_image_dicom(tmp_path / "parts" / "sr", "1.2.840.10008.5.1.4.1.1.88.11",
                                           "SR").read_bytes(),
    }
    for k in range(n_xrays):
        members[f"DICOM/IM00000{k + 1}"] = write_xray_dicom(tmp_path / "parts" / f"im{k}", "DX", "MONOCHROME1")
    members.update(extra or {})
    return members


def _zip_bytes(members: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    return buf.getvalue()


def test_z1_cd_export_with_one_xray_is_accepted(tmp_path):
    up = _zip(tmp_path / "j" / "upload.zip", _cd_export(tmp_path))
    listing = intake.list_candidates(up, up.parent, 10**9)
    assert listing["kind"] == "xray" and listing["error"] is None
    info = _intake(up)
    assert info["kind"] == "xray_2d" and info["modality"] == "DX" and info["package_format"] == "ZIP"
    assert display(up.parent)[regions()["bone"]].mean() > 200


def test_z2_cd_export_with_two_xrays_is_rejected(tmp_path):
    up = _zip(tmp_path / "j" / "upload.zip", _cd_export(tmp_path, n_xrays=2))
    assert intake.list_candidates(up, up.parent, 10**9)["error"] == intake.XRAY_MULTIPLE
    with pytest.raises(ValueError, match="^One X-ray at a time for now. Upload the next one after this.$"):
        _intake(up)


def test_z2_two_photos_are_two_images(tmp_path):
    # PNG / JPEG are ignored only next to a DICOM X-ray (CD viewer assets); on their own, two photos are two images
    up = _zip(tmp_path / "j" / "upload.zip", {"a.png": _png_bytes(), "b.jpg": _jpeg_bytes(), "x.txt": b"x"})
    with pytest.raises(ValueError, match="One X-ray at a time"):
        _intake(up)


def _jpeg_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (20, 20), 50).save(buf, format="JPEG")
    return buf.getvalue()


def test_z3_zip_with_no_image(tmp_path):
    members = {k: v for k, v in _cd_export(tmp_path, n_xrays=0).items() if not k.startswith("viewer/icons")
               and not k.startswith("viewer/thumbs")}
    up = _zip(tmp_path / "j" / "upload.zip", members)
    with pytest.raises(ValueError) as err:
        _intake(up, hint="XR")
    assert str(err.value) == "We couldn't find an X-ray image in this file."
    assert not (up.parent / "input_package").exists() or not any((up.parent / "input_package").rglob("*.*"))


def test_z3_zip_with_only_non_image_dicom(tmp_path):
    up = _zip(tmp_path / "j" / "upload.zip", {
        "DICOMDIR": _dicomdir(tmp_path / "p" / "DICOMDIR").read_bytes(),
        "PR1": _non_image_dicom(tmp_path / "p" / "pr", "1.2.840.10008.5.1.4.1.1.11.1", "PR").read_bytes()})
    with pytest.raises(ValueError, match="^We couldn't find an X-ray image in this file.$"):
        _intake(up, hint="DX")


def test_z4_ignored_files_are_not_stored(tmp_path):
    up = _zip(tmp_path / "j" / "upload.zip", _cd_export(tmp_path))
    job = up.parent
    intake.list_candidates(up, job, 10**9)  # the series listing prunes too
    kept = sorted(p.relative_to(job / "input_package").as_posix() for p in (job / "input_package").rglob("*")
                  if p.is_file())
    assert kept == ["DICOM/IM000001"]
    _intake(up)
    kept = sorted(p.relative_to(job).as_posix() for p in job.rglob("*") if p.is_file())
    assert kept == ["input_package.json", "input_package/DICOM/IM000001", "intake.json", "result/xray.png",
                    "upload.zip"]
    for name in ("README.TXT", "viewer.exe", "index.html", "logo.png", "plugins.zip", "inner.exe", "DICOMDIR",
                 "PR000001", "SR000001", "AUTORUN.INF"):
        assert not list(job.rglob(name)), name  # never stored, nested archive never unpacked


def test_z4_server_job_folder_holds_no_ignored_file(jobs, monkeypatch, tmp_path):
    members = _cd_export(tmp_path)
    d = _done_xray_job(jobs, monkeypatch, lambda d: _zip(d / "upload.zip", members))
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    files = {p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_file()}
    assert files == {"status.json", "intake.json", "result/xray.png", "result/manifest.json",
                     "summary.json", "result/thumb.png"}  # ANN-82: case library summary and thumbnail


def test_z4_rejected_cd_export_keeps_no_ignored_file(tmp_path):
    up = _zip(tmp_path / "j" / "upload.zip", _cd_export(tmp_path, n_xrays=2))
    with pytest.raises(ValueError):
        _intake(up)
    names = {p.name for p in up.parent.rglob("*") if p.is_file()}
    assert not names & {"README.TXT", "viewer.exe", "index.html", "logo.png", "plugins.zip", "DICOMDIR"}


def test_ct_dicom_zip_with_cd_junk_still_goes_to_ct(tmp_path):
    from test_ctapp_modality import _write_series, _zip_dir

    src = tmp_path / "src"
    _write_series(src, (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16), mod="CT")
    (src / "README.TXT").write_bytes(b"notes")
    (src / "viewer.exe").write_bytes(b"MZ")
    _dicomdir(src / "DICOMDIR")
    job = tmp_path / "job"
    job.mkdir()
    info = _intake(_zip_dir(src, job / "upload.zip"))
    assert info["adapter"] == "dicom-series" and info["modality"] == "CT"
    assert (job / "input_package" / "README.TXT").exists()  # CT packages are left exactly as before


# ------------------------------------------------------------------ vocabulary and confirm API
@pytest.fixture
def client(jobs):
    from fastapi.testclient import TestClient

    return TestClient(server.app)


def test_regions_vocabulary(client):
    r = client.get("/api/xray/regions")
    assert r.status_code == 200
    doc = r.json()
    ids = [x["id"] for x in doc["regions"]]
    assert ids == list(xray_regions.regions()) and len(ids) == 13
    sided = {x["id"] for x in doc["regions"] if x["laterality"] == "required"}
    assert sided == {"knee", "hip", "shoulder", "elbow", "wrist", "hand", "ankle", "foot"}
    knee = next(x for x in doc["regions"] if x["id"] == "knee")
    assert set(knee) >= {"id", "name", "laterality", "bones_template", "typical_views"}
    assert knee["name"] == "Knee" and any("{s}" in b for b in knee["bones_template"])
    lumbar = next(x for x in doc["regions"] if x["id"] == "spine_lumbar")
    assert "vertebra_l6" in lumbar["bones_template"]
    assert [v["id"] for v in doc["views"]] == ["AP", "PA", "LAT", "OBL", "OTHER"]
    assert [s["id"] for s in doc["sides"]] == ["L", "R", "B"]
    # the viewer reads this payload only (no copy of the vocabulary file): framing hints and context bones too
    assert knee["focus"] == {"femur_{s}": "distal", "tibia_{s}": "proximal", "fibula_{s}": "proximal"}
    chest = next(x for x in doc["regions"] if x["id"] == "chest")
    assert "vertebra_t1" in chest["dimmed_bones"] and set(chest["dimmed_bones"]) <= set(chest["bones_template"])


@pytest.fixture
def done_job(jobs, monkeypatch):
    return _done_xray_job(jobs, monkeypatch, lambda d: write_xray_dicom(d / "upload.dcm", "DX"))  # knee AP L


def test_confirm_matching_file_values_is_file_confirmed(client, done_job):
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", json={"region": "knee", "view": "AP", "side": "L",
                                                         "flipped": False})
    assert r.status_code == 200, r.text
    entry = r.json()["xray_confirmed"]
    assert entry["by"] == "file_confirmed" and entry["at"].endswith("Z")
    assert entry["side_differs_from_file"] is False
    info = json.loads((done_job / "intake.json").read_text())
    assert info["xray_confirmed"] == entry and info["xray_confirm_history"] == [entry]
    manifest = json.loads((done_job / "result" / "manifest.json").read_text())
    assert manifest["xray"]["confirmed"] == entry


def test_e4_user_overriding_the_file_side_is_logged(client, done_job):
    client.post(f"/api/jobs/{JOB}/xray/confirm", json={"region": "knee", "view": "AP", "side": "L", "flipped": False})
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", json={"region": "knee", "view": "AP", "side": "R",
                                                         "flipped": True})
    entry = r.json()["xray_confirmed"]
    assert entry["by"] == "user" and entry["flipped"] is True
    assert entry["file_side"] == {"ImageLaterality": "L", "Laterality": "L"} and entry["side_differs_from_file"]
    history = json.loads((done_job / "intake.json").read_text())["xray_confirm_history"]
    assert [h["side"] for h in history] == ["L", "R"] and all(h["at"] for h in history)


def test_confirm_on_conflicting_file_records_both_tags(jobs, monkeypatch, client):
    d = _done_xray_job(jobs, monkeypatch, lambda d: write_xray_dicom(
        d / "upload.dcm", "DX", extra={"ImageLaterality": "L", "Laterality": "R"}))
    entry = client.post(f"/api/jobs/{JOB}/xray/confirm",
                        json={"region": "knee", "view": "AP", "side": "R", "flipped": False}).json()["xray_confirmed"]
    assert entry["by"] == "user"  # the file had no single side
    assert entry["file_side"] == {"ImageLaterality": "L", "Laterality": "R"} and entry["side_differs_from_file"]
    assert "side_conflict" in json.loads((d / "result" / "manifest.json").read_text())["xray"]["notices"]


@pytest.mark.parametrize("body,fragment", [
    ({"region": "skull", "view": "AP", "side": None, "flipped": False}, "body area"),
    ({"region": "knee", "view": "SIDEWAYS", "side": "L", "flipped": False}, "view"),
    ({"region": "knee", "view": "AP", "side": None, "flipped": False}, "side"),
    ({"region": "knee", "view": "AP", "flipped": False}, "side"),
    ({"region": "knee", "view": "AP", "side": "X", "flipped": False}, "side"),
    ({"region": "pelvis", "view": "AP", "side": "L", "flipped": False}, "no side"),
    ({"region": "chest", "view": "PA", "side": "B", "flipped": False}, "no side"),
    ({"region": "knee", "view": "AP", "side": "L", "flipped": "yes"}, "flipped"),
    ({"region": "knee", "view": "AP", "side": "L", "flipped": False, "extra": 1}, "Unknown field"),
    (["knee"], "JSON object"),
])
def test_confirm_invalid_body_is_400(client, done_job, body, fragment):
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", json=body)
    assert r.status_code == 400 and fragment in r.json()["detail"], r.text
    assert "xray_confirmed" not in json.loads((done_job / "intake.json").read_text())


def test_confirm_malformed_json_is_400(client, done_job):
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", content=b"{not json", headers={"content-type": "application/json"})
    assert r.status_code == 400


def test_confirm_midline_region_with_null_side(client, done_job):
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", json={"region": "pelvis", "view": "AP", "side": None,
                                                         "flipped": False})
    assert r.status_code == 200 and r.json()["xray_confirmed"]["by"] == "user"
    assert "file_side" not in r.json()["xray_confirmed"]


def test_confirm_unknown_job_is_404(client):
    body = {"region": "knee", "view": "AP", "side": "L", "flipped": False}
    assert client.post(f"/api/jobs/{'ab' * 12}/xray/confirm", json=body).status_code == 404
    assert client.post("/api/jobs/nope/xray/confirm", json=body).status_code == 404


def test_confirm_non_xray_or_unfinished_job_is_409(client, jobs):
    body = {"region": "knee", "view": "AP", "side": "L", "flipped": False}
    d = jobs / JOB
    d.mkdir()
    server._status(d, state="done", step="done", owner_id=dev_owner())  # owned by the CTAPP_DEV user (ANN-30)
    (d / "intake.json").write_text(json.dumps({"adapter": "dicom-series", "modality": "CT"}))
    assert client.post(f"/api/jobs/{JOB}/xray/confirm", json=body).status_code == 409
    (d / "intake.json").write_text(json.dumps({"kind": "xray_2d", "xray": {}}))
    server._status(d, state="running", step="reading")
    r = client.post(f"/api/jobs/{JOB}/xray/confirm", json=body)
    assert r.status_code == 409 and "finished X-ray" in r.json()["detail"]


def test_confirm_validate_unit():
    assert xray_confirm.validate({"region": "hip", "view": "OTHER", "side": "B"}) == {
        "region": "hip", "view": "OTHER", "side": "B", "flipped": False}
