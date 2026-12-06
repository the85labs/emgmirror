"""X-ray intake adapter + job type tests (ANN-65). Synthetic data only, generated in the test.

The DICOM files carry fake identifying values (``PHI``); every test that writes outputs checks that none of
them appears in any file the adapter or the server wrote.
"""

from __future__ import annotations

import io
import json
import os
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import pydicom
import pytest
from PIL import Image
from PIL.PngImagePlugin import PngInfo
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import failures, intake, modality  # noqa: E402
from emgmirror.ctapp import server  # noqa: E402

SOP = {
    "CR": pydicom.uid.ComputedRadiographyImageStorage,
    "DX": pydicom.uid.DigitalXRayImageStorageForPresentation,
    "CT": pydicom.uid.CTImageStorage,
    "MG": pydicom.uid.DigitalMammographyXRayImageStorageForPresentation,
}

# Fake identifying values. Each is distinctive so a substring search over the outputs cannot hit by chance.
PHI = {
    "PatientName": "ZZPHINAME^QQGIVEN",
    "PatientID": "PHIID-778899",
    "PatientBirthDate": "19010203",
    "InstitutionName": "PHI GENERAL HOSPITAL XQ",
    "InstitutionAddress": "42 PHISTREET LANE",
    "ReferringPhysicianName": "PHIREFDOC^ALBERT",
    "AccessionNumber": "ACCPHI4242",
    "StudyDescription": "PHISTUDYDESC KNEE",
    "SeriesDescription": "PHISERIESDESC LEFT",
    "OperatorsName": "PHIOPERATOR^JANE",
    "StudyID": "PHISTUDY77",
    "OtherPatientIDs": "PHIOTHER-5511",
}
PHI_STRINGS = [*PHI.values(), "ZZPHINAME", "QQGIVEN", "PHIID", "PHIREFDOC", "PHI GENERAL", "PHISTREET"]
EXIF_PHI = ["PHIEXIFARTIST", "PHIEXIFDESCRIPTION", "PHIPNGTEXTAUTHOR", "PHIPNGCOMMENT"]

ROWS, COLS = 64, 48
MAXV = 4095


def phantom(rows: int = ROWS, cols: int = COLS) -> np.ndarray:
    """Attenuation-like values (MONOCHROME2 sense: high = bright): background, soft tissue and a bone bar."""
    v = np.full((rows, cols), 300.0)
    v[rows // 8: -rows // 8, cols // 6: -cols // 6] = 1500.0  # soft tissue
    v[rows // 4: -rows // 4, cols // 2 - cols // 10: cols // 2 + cols // 10] = 3500.0  # bone
    v += np.linspace(0, 40, cols)[None, :]  # a gentle gradient so percentiles are not degenerate
    return v


def regions(rows: int = ROWS, cols: int = COLS) -> dict:
    return {
        "bone": (slice(rows // 4 + 2, -rows // 4 - 2), slice(cols // 2 - cols // 10 + 1, cols // 2 + cols // 10 - 1)),
        "soft": (slice(rows // 8 + 2, rows // 4 - 2), slice(cols // 6 + 2, -cols // 6 - 2)),
        "background": (slice(0, rows // 8 - 1), slice(0, cols)),
    }


def write_xray_dicom(path: Path, mod: str = "DX", photometric: str = "MONOCHROME2", *, values=None,
                     window: tuple[float, float] | None = None, extra: dict | None = None, phi: bool = True) -> Path:
    values = phantom() if values is None else values
    stored = values if photometric == "MONOCHROME2" else MAXV - values
    stored = np.clip(np.rint(stored), 0, MAXV).astype(np.uint16)
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = SOP[mod]
    meta.MediaStorageSOPInstanceUID = generate_uid()
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = meta
    ds.SOPClassUID, ds.SOPInstanceUID = meta.MediaStorageSOPClassUID, meta.MediaStorageSOPInstanceUID
    ds.Modality = mod
    ds.StudyInstanceUID, ds.SeriesInstanceUID = generate_uid(), generate_uid()
    ds.SeriesNumber, ds.InstanceNumber = 1, 1
    if phi:
        for key, value in PHI.items():
            setattr(ds, key, value)
    ds.BodyPartExamined = "KNEE"
    ds.ViewPosition = "AP"
    ds.ImageLaterality = "L"
    ds.Laterality = "L"
    ds.PixelSpacing = [0.15, 0.2]
    ds.ImagerPixelSpacing = [0.143, 0.19]
    ds.PresentationIntentType = "FOR PRESENTATION"
    ds.Rows, ds.Columns = stored.shape
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, photometric
    ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 12, 11, 0
    ds.RescaleSlope, ds.RescaleIntercept = 1.0, 0.0
    if window is not None:
        ds.WindowCenter, ds.WindowWidth = window
    for key, value in (extra or {}).items():
        setattr(ds, key, value)
    ds.PixelData = stored.tobytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    ds.save_as(path, enforce_file_format=True)
    return path


def run_intake(tmp_path: Path, upload: Path):
    job = upload.parent
    info = intake.normalize_upload(upload, job, job / "ct.nii.gz", 10**9)
    return info, job


def display(job: Path) -> np.ndarray:
    with Image.open(job / "result" / "xray.png") as im:
        assert im.mode == "L"
        return np.asarray(im, dtype=np.float64)


def png_chunks(path: Path) -> list[str]:
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos, kinds = 8, []
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        kinds.append(data[pos + 4:pos + 8].decode("latin-1"))
        pos += 12 + length
    return kinds


def assert_no_phi(root: Path, skip_upload: bool = True, extra: list[str] = ()) -> list[Path]:
    """Grep every file under ``root`` (bytes, case-insensitive) for the fake identifying values."""
    needles = [s.lower().encode() for s in [*PHI_STRINGS, *extra]]
    checked = []
    for f in sorted(root.rglob("*")):
        if not f.is_file():
            continue
        rel = f.relative_to(root).parts
        if skip_upload and (rel[0].startswith("upload.") or rel[0] in ("input_package", "input_package.json")):
            continue
        blob = f.read_bytes().lower()
        for needle in needles:
            assert needle not in blob, f"{needle!r} found in {f.relative_to(root)}"
        checked.append(f)
    assert checked
    return checked


# ------------------------------------------------------------------ DICOM: inversion, windowing, metadata
@pytest.mark.parametrize("mod", ["CR", "DX"])
@pytest.mark.parametrize("window", [None, (2000.0, 3600.0)])
def test_monochrome1_matches_monochrome2_twin(tmp_path, mod, window):
    outs = {}
    for photometric in ("MONOCHROME2", "MONOCHROME1"):
        w = window
        if window is not None and photometric == "MONOCHROME1":  # the twin's window is on inverted stored values
            w = (MAXV - window[0], window[1])
        up = write_xray_dicom(tmp_path / photometric / "upload.dcm", mod, photometric, window=w)
        info, job = run_intake(tmp_path, up)
        assert info["kind"] == "xray_2d" and info["modality"] == mod
        assert info["display"]["inverted"] is (photometric == "MONOCHROME1")
        assert info["display"]["window"]["method"].startswith("Window" if window else "percentile")
        outs[photometric] = display(job)
        r = regions()
        means = {k: outs[photometric][s].mean() for k, s in r.items()}
        assert means["bone"] > means["soft"] + 40 > means["background"] + 80, means  # bone bright
    assert np.abs(outs["MONOCHROME1"] - outs["MONOCHROME2"]).mean() < 2.0
    assert np.abs(outs["MONOCHROME1"] - outs["MONOCHROME2"]).max() <= 6


def test_monochrome1_with_inverse_lut_shape_is_inverted_once(tmp_path):
    a, _ = run_intake(tmp_path, write_xray_dicom(tmp_path / "a" / "upload.dcm", "DX", "MONOCHROME1"))
    b, _ = run_intake(tmp_path, write_xray_dicom(tmp_path / "b" / "upload.dcm", "DX", "MONOCHROME1",
                                                 extra={"PresentationLUTShape": "INVERSE"}))
    assert a["display"]["inverted"] and b["display"]["inverted"]
    assert np.array_equal(display(tmp_path / "a"), display(tmp_path / "b"))
    assert display(tmp_path / "b")[regions()["bone"]].mean() > 200


def test_window_center_width_is_applied(tmp_path):
    # a narrow window on soft tissue saturates bone to white and background to black
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "CR", window=(1500.0, 200.0))
    info, job = run_intake(tmp_path, up)
    assert info["display"]["window"] == {"method": "Window Center/Width (first pair)", "centre": 1500.0,
                                         "width": 200.0, "function": "LINEAR"}
    img, r = display(job), regions()
    assert img[r["bone"]].min() == 255 and img[r["background"]].max() == 0
    assert 100 < img[r["soft"]].mean() < 160


def test_voi_lut_sequence_preferred_over_window(tmp_path):
    lut = Dataset()
    lut.add_new(0x00283002, "US", [4096, 0, 16])  # LUTDescriptor
    lut.add_new(0x00283006, "US", [min(65535, v * 32) for v in range(4096)])  # LUTData: saturates at 2048
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", window=(100.0, 10.0),
                          extra={"VOILUTSequence": [lut]})
    info, job = run_intake(tmp_path, up)
    assert info["display"]["window"]["method"] == "VOI LUT Sequence (first LUT)"
    img, r = display(job), regions()
    assert img[r["bone"]].mean() == 255 and 170 < img[r["soft"]].mean() < 200 and img[r["background"]].mean() < 50


def test_metadata_allowlist_extracted(tmp_path):
    info, job = run_intake(tmp_path, write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX"))
    assert info["xray"] == {
        "modality": "DX", "BodyPartExamined": "KNEE", "ViewPosition": "AP", "ImageLaterality": "L",
        "Laterality": "L", "unrecognised": {},
        # from SeriesDescription "PHISERIESDESC LEFT": ids only, never the text
        "description_hint": {"suggested_region": None, "suggested_view": None, "suggested_side": "L",
                             "source": "description_hint"},
        "PixelSpacing": [0.15, 0.2], "ImagerPixelSpacing": [0.143, 0.19],
        "rows": ROWS, "columns": COLS,
    }
    on_disk = json.loads((job / "intake.json").read_text())
    assert on_disk["xray"] == info["xray"] and on_disk["kind"] == "xray_2d"
    assert not (job / "ct.nii.gz").exists()  # no volume for an X-ray
    assert info["warnings"] == [intake.XRAY_BURNED_IN_WARNING]  # BurnedInAnnotation absent: unknown


def test_free_text_in_code_string_fields_is_dropped(tmp_path):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "CR", extra={
        "BodyPartExamined": "ZZPHINAME^QQGIVEN", "ViewPosition": "PHISTREET LANE NUMBER 42",
        "ImageLaterality": "X", "BurnedInAnnotation": "NO", "PresentationIntentType": "FOR PROCESSING"})
    info, job = run_intake(tmp_path, up)
    assert info["xray"]["BodyPartExamined"] is None and info["xray"]["ViewPosition"] is None
    assert info["xray"]["ImageLaterality"] is None and info["xray"]["Laterality"] == "L"
    assert info["xray"]["unrecognised"] == {"BodyPartExamined": True, "ViewPosition": True, "ImageLaterality": True}
    assert info["warnings"] == [intake.XRAY_FOR_PROCESSING_WARNING]
    assert_no_phi(job)


# Names that pass a plain code-string check (upper case, letters and spaces, at most 16 characters).
PLAIN_NAMES = ["JOHN DOE", "RAVI KUMAR"]
VOCAB_TAGS = ["BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality", "PresentationLUTShape",
              "PresentationIntentType"]


@pytest.mark.parametrize("name", PLAIN_NAMES)
@pytest.mark.parametrize("tag", VOCAB_TAGS)
def test_plain_names_in_vocabulary_tags_never_reach_any_output(jobs, monkeypatch, tag, name):
    """Review finding R2: values are checked against the vocabulary / enumerated terms, not a regex."""
    monkeypatch.setattr(server, "_run", _MustNotRun())
    job, d = _xray_job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", "DX", extra={tag: name}))
    server._process(job)
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    for f in ("intake.json", "result/manifest.json"):
        text = (d / f).read_text()
        for part in name.split():
            assert part not in text.upper(), f"{part} in {f}"
    info = json.loads((d / "intake.json").read_text())
    if tag in ("BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality"):
        assert info["xray"][tag] is None and info["xray"]["unrecognised"] == {tag: True}
    assert_no_phi(d, skip_upload=False, extra=PLAIN_NAMES)


@pytest.mark.parametrize("tag", ["SeriesDescription", "ProtocolName"])
def test_description_with_a_name_stores_only_the_suggestion_ids(jobs, monkeypatch, tag):
    """ANN-67 A3: "KNEE LAT RT" in a description still gives a suggestion; the text (and the name) is never kept."""
    monkeypatch.setattr(server, "_run", _MustNotRun())
    extra = {"SeriesDescription": "", tag: "RAVI KUMAR KNEE LAT RT", "BodyPartExamined": "", "ViewPosition": "",
             "ImageLaterality": "", "Laterality": ""}
    job, d = _xray_job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", "DX", extra=extra))
    server._process(job)
    want = {"suggested_region": "knee", "suggested_view": "LAT", "suggested_side": "R", "source": "description_hint"}
    info = json.loads((d / "intake.json").read_text())
    manifest = json.loads((d / "result" / "manifest.json").read_text())
    assert info["xray"]["description_hint"] == want
    # v2 manifest (ANN-67): the hint surfaces as the resolver's `suggested`, ids only
    assert manifest["images"][0]["prefill"]["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}
    # a suggestion never fills the tag fields
    assert info["xray"]["BodyPartExamined"] is None and info["xray"]["ImageLaterality"] is None
    assert_no_phi(d, skip_upload=False, extra=["RAVI", "KUMAR", "KNEE LAT RT"])


@pytest.mark.parametrize("raw,stored", [(" knee joint ", "KNEE JOINT"), ("l-spine", "LSPINE"), ("Skull", "SKULL"),
                                        ("hand", "HAND")])
def test_body_part_is_stored_as_the_vocabulary_term(tmp_path, raw, stored):
    info, _ = run_intake(tmp_path, write_xray_dicom(tmp_path / "j" / "upload.dcm", "CR",
                                                    extra={"BodyPartExamined": raw}))
    assert info["xray"]["BodyPartExamined"] == stored and info["xray"]["unrecognised"] == {}


def test_laterality_words_are_stored_as_codes(tmp_path):
    info, _ = run_intake(tmp_path, write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra={
        "ImageLaterality": "B", "Laterality": "U", "ViewPosition": "LL"}))
    # Laterality (0020,0060) allows R / L only; U is unrecognised there. ImageLaterality allows B.
    assert info["xray"]["ImageLaterality"] == "B" and info["xray"]["ViewPosition"] == "LL"
    assert info["xray"]["Laterality"] is None and info["xray"]["unrecognised"] == {"Laterality": True}


def test_invalid_values_are_not_echoed_to_warnings_or_logs(tmp_path, caplog):
    import logging
    import warnings

    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "CR", extra={
        "BodyPartExamined": "ZZPHINAME^QQGIVEN", "ViewPosition": "PHISTREET LANE NUMBER 42"})
    caplog.set_level(logging.DEBUG)
    caplog.clear()  # writing the fixture above logs pydicom's own validation of the fake values
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        run_intake(tmp_path, up)
    text = " ".join(str(w.message) for w in caught) + caplog.text
    assert "ZZPHINAME" not in text and "PHISTREET" not in text
    import pydicom
    assert pydicom.config.settings.reading_validation_mode != pydicom.config.IGNORE  # restored


@pytest.mark.parametrize("mod,photometric", [("CR", "MONOCHROME1"), ("CR", "MONOCHROME2"),
                                             ("DX", "MONOCHROME1"), ("DX", "MONOCHROME2")])
def test_no_phi_in_any_output(tmp_path, mod, photometric):
    info, job = run_intake(tmp_path, write_xray_dicom(tmp_path / "j" / "upload.dcm", mod, photometric))
    # the upload itself carries the fake values (the check is meaningful) ...
    assert PHI["PatientName"].encode() in (job / "upload.dcm").read_bytes()
    # ... and nothing the adapter wrote does
    written = assert_no_phi(job)
    assert {p.name for p in written} == {"intake.json", "xray.png"}
    assert png_chunks(job / "result" / "xray.png") == ["IHDR", "IDAT", "IEND"]
    # SeriesDescription / ProtocolName are read in memory for the description hint, so the privacy block
    # lists them as read; no field of the record holds them or any other identifying attribute
    assert {"SeriesDescription", "ProtocolName"} <= set(info["privacy"]["attributes_read"])
    record = {k: v for k, v in info.items() if k != "privacy"}
    text = json.dumps(record)
    for keyword in ("PatientName", "PatientID", "BirthDate", "Institution", "Accession", "Referring",
                    "StudyDescription", "SeriesDescription", "ProtocolName", "SOPInstanceUID", "StudyInstanceUID"):
        assert keyword not in text


def test_size_cap_keeps_aspect_and_scales_spacing(tmp_path, monkeypatch):
    monkeypatch.setattr(intake, "XRAY_MAX_LONG_SIDE", 32)
    info, job = run_intake(tmp_path, write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX"))
    x = info["xray"]
    assert (x["rows"], x["columns"]) == (32, 24)
    assert display(job).shape == (32, 24)
    assert x["PixelSpacing"] == pytest.approx([0.3, 0.4]) and x["ImagerPixelSpacing"] == pytest.approx([0.286, 0.38])
    assert info["display"]["resized"] and (info["display"]["source_rows"], info["display"]["source_columns"]) == (64, 48)


def test_default_size_cap_is_4096_on_the_long_side(tmp_path):
    job = tmp_path / "j"
    job.mkdir()
    Image.fromarray(np.tile(np.arange(5000, dtype=np.uint16) % 256, (10, 1)).astype(np.uint8)).save(job / "upload.png")
    info, _ = run_intake(tmp_path, job / "upload.png")
    assert intake.XRAY_MAX_LONG_SIDE == 4096
    assert (info["xray"]["rows"], info["xray"]["columns"]) == (8, 4096)
    with Image.open(job / "result" / "xray.png") as im:
        assert im.size == (4096, 8)


def test_pixel_limit_refuses_before_decoding(tmp_path, monkeypatch):
    monkeypatch.setattr(intake, "XRAY_MAX_PIXELS", 1000)
    with pytest.raises(ValueError, match="too large"):
        run_intake(tmp_path, write_xray_dicom(tmp_path / "a" / "upload.dcm", "CR"))
    (tmp_path / "b").mkdir()
    Image.new("L", (100, 100)).save(tmp_path / "b" / "upload.png")
    with pytest.raises(ValueError, match="too large"):
        run_intake(tmp_path, tmp_path / "b" / "upload.png")
    assert not (tmp_path / "b" / "result" / "xray.png").exists()


# ------------------------------------------------------------------ PNG / JPEG
def test_png_text_chunks_are_stripped(tmp_path):
    job = tmp_path / "j"
    job.mkdir()
    meta = PngInfo()
    meta.add_text("Author", "PHIPNGTEXTAUTHOR")
    meta.add_itxt("Comment", "PHIPNGCOMMENT " + PHI["PatientName"])
    Image.fromarray(np.clip(phantom() / 16, 0, 255).astype(np.uint8)).save(job / "upload.png", pnginfo=meta)
    assert b"PHIPNGTEXTAUTHOR" in (job / "upload.png").read_bytes()
    info, _ = run_intake(tmp_path, job / "upload.png")
    assert info["modality"] == "XR" and info["source_format"] == "PNG"
    assert info["xray"] == {"modality": "XR", "BodyPartExamined": None, "ViewPosition": None,
                            "ImageLaterality": None, "Laterality": None, "unrecognised": {},
                            "description_hint": None, "PixelSpacing": None,
                            "ImagerPixelSpacing": None, "rows": ROWS, "columns": COLS}
    assert png_chunks(job / "result" / "xray.png") == ["IHDR", "IDAT", "IEND"]
    assert np.array_equal(display(job), np.clip(phantom() / 16, 0, 255).astype(np.uint8))  # 8-bit: shown as is
    assert_no_phi(job, extra=EXIF_PHI)


def test_16bit_png_is_windowed(tmp_path):
    job = tmp_path / "j"
    job.mkdir()
    Image.fromarray(np.rint(phantom() * 10).astype(np.uint16)).save(job / "upload.png")
    info, _ = run_intake(tmp_path, job / "upload.png")
    assert info["display"]["window"]["method"] == "percentile p0.5-p99.5"
    img, r = display(job), regions()
    assert img[r["bone"]].mean() > 240 and img[r["background"]].mean() < 15


def test_jpeg_exif_and_gps_are_stripped_and_orientation_applied(tmp_path):
    job = tmp_path / "j"
    job.mkdir()
    exif = Image.Exif()
    exif[0x013B] = "PHIEXIFARTIST"  # Artist
    exif[0x010E] = "PHIEXIFDESCRIPTION"  # ImageDescription
    exif[0x0112] = 6  # Orientation: rotate 90 degrees clockwise to display
    gps = exif.get_ifd(0x8825)
    gps[1], gps[2] = "N", (12.0, 34.0, 56.0)
    gps[3], gps[4] = "E", (77.0, 35.0, 1.0)
    Image.fromarray(np.clip(phantom() / 16, 0, 255).astype(np.uint8)).convert("RGB").save(
        job / "upload.jpg", exif=exif.tobytes(), quality=95)
    raw = (job / "upload.jpg").read_bytes()
    assert b"PHIEXIFARTIST" in raw
    with Image.open(job / "upload.jpg") as im:
        assert im.getexif().get_ifd(0x8825)  # the fixture really carries GPS
    info, _ = run_intake(tmp_path, job / "upload.jpg")
    assert info["source_format"] == "JPEG"
    assert (info["xray"]["rows"], info["xray"]["columns"]) == (COLS, ROWS)  # rotated by the EXIF orientation
    out = (job / "result" / "xray.png").read_bytes()
    assert b"Exif" not in out and b"GPS" not in out
    assert png_chunks(job / "result" / "xray.png") == ["IHDR", "IDAT", "IEND"]
    with Image.open(job / "result" / "xray.png") as im:
        assert not im.getexif() and not {k for k in im.info if k not in ("dpi",)}
    assert_no_phi(job, extra=EXIF_PHI)


def test_type_is_detected_from_content_not_the_name(tmp_path):
    job = tmp_path / "j"
    job.mkdir()
    Image.new("L", (20, 10), 128).save(job / "upload.jpg", format="PNG")  # a PNG named .jpg
    info, _ = run_intake(tmp_path, job / "upload.jpg")
    assert info["source_format"] == "PNG"


# ------------------------------------------------------------------ ZIP packages and refusals
def test_zip_with_one_dicom_xray(tmp_path):
    src = write_xray_dicom(tmp_path / "src" / "IMG0001", "CR", "MONOCHROME1")
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        zf.write(src, "ZZPHINAME_QQGIVEN/IMG0001")  # a member name carrying the fake name
        # an index and operating-system metadata are ignored; any other file is not (see the R1 tests below)
        zf.writestr("DICOMDIR", b"\0" * 128 + b"DICM" + b"\0" * 16)
        zf.writestr("__MACOSX/ZZPHINAME_QQGIVEN/._IMG0001", b"\0" * 32)
        zf.writestr(".DS_Store", b"\0" * 32)
    listing = intake.list_candidates(job / "upload.zip", job, 10**9)
    assert listing["kind"] == "xray" and not listing["selectable"] and listing["error"] is None
    assert "ZZPHINAME" not in json.dumps(listing)
    info = intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)
    assert info["kind"] == "xray_2d" and info["modality"] == "CR" and info["package_format"] == "ZIP"
    assert display(job)[regions()["bone"]].mean() > 200
    assert "ZZPHINAME" not in (job / "intake.json").read_text()


def test_zip_with_several_xrays_is_refused(tmp_path):
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        for k in range(2):
            zf.write(write_xray_dicom(tmp_path / "src" / f"x{k}.dcm", "DX"), f"x{k}.dcm")
    assert intake.list_candidates(job / "upload.zip", job, 10**9)["error"].startswith("This ZIP holds 2 X-ray images")
    with pytest.raises(ValueError, match="Upload one X-ray at a time"):
        intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)


@pytest.mark.parametrize("case,message", [
    ("ct_slice", "single CT or MRI slice"),
    ("mammo", "Mammograms are not supported"),
    ("garbage", "couldn't read the image"),
    ("truncated_png", "couldn't read the image"),
])
def test_unsupported_inputs_are_refused_plainly(tmp_path, case, message):
    job = tmp_path / "job"
    job.mkdir()
    if case == "ct_slice":
        up = write_xray_dicom(job / "upload.dcm", "CT")
    elif case == "mammo":
        up = write_xray_dicom(job / "upload.dcm", "MG")
    elif case == "garbage":
        up = job / "upload.dcm"
        up.write_bytes(b"\0" * 128 + b"DICM" + PHI["PatientName"].encode() + os.urandom(64))
    else:
        buf = io.BytesIO()
        Image.new("L", (64, 64), 7).save(buf, format="PNG")
        up = job / "upload.png"
        up.write_bytes(buf.getvalue()[:60])
    with pytest.raises(ValueError, match=message) as err:
        intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
    msg = str(err.value)
    assert "PHI" not in msg and "upload.dcm" not in msg and "upload.png" not in msg
    failure = failures.classify_exception(err.value, "ab" * 12)
    assert failure.error_class == failures.INPUT_REFUSED and failure.retryable is False


def _without_preamble(path: Path) -> Path:
    """Re-save a DICOM file without the 128-byte preamble and ``DICM`` marker (as some old exporters write it)."""
    ds = pydicom.dcmread(path)
    ds.preamble = None
    ds.save_as(path, enforce_file_format=False)
    assert path.read_bytes()[128:132] != b"DICM"
    return path


def _thumbnail_jpeg() -> bytes:
    buf = io.BytesIO()
    Image.new("L", (32, 32), 128).save(buf, format="JPEG")
    return buf.getvalue()


def test_ct_zip_without_preambles_and_a_thumbnail_is_not_an_xray(tmp_path):
    """Review finding R1 (reproduction): CT slices without a DICOM preamble plus a thumbnail JPEG used to be
    routed as an X-ray and show the thumbnail. Now the package goes to the CT / MR adapters, as on main."""
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        for k in range(3):
            src = write_xray_dicom(tmp_path / "src" / f"IM{k:04d}", "CT",
                                   extra={"ImagePositionPatient": [0, 0, float(k)],
                                          "ImageOrientationPatient": [1, 0, 0, 0, 1, 0]})
            zf.write(_without_preamble(src), f"series/IM{k:04d}")
        zf.writestr("series/thumbnail.jpg", _thumbnail_jpeg())
    listing = intake.list_candidates(job / "upload.zip", job, 10**9)
    assert listing["kind"] != "xray"
    with pytest.raises(ValueError) as err:
        intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)
    assert "X-ray" not in str(err.value)
    assert not (job / "result" / "xray.png").exists() and not (job / "intake.json").exists()


@pytest.mark.parametrize("junk", [
    "__MACOSX/._x.dcm",  # macOS Archive Utility
    "__MACOSX/folder/notes",  # anything under __MACOSX
    "._x.dcm",  # AppleDouble file outside __MACOSX
    ".DS_Store",
    "folder/.DS_Store",
    "Thumbs.db",
    "desktop.ini",
])
def test_single_xray_zip_with_os_junk_is_still_an_xray(tmp_path, junk):
    """R1 must not break ZIPs made on macOS / Windows: their metadata files are ignored, one per case."""
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        zf.write(write_xray_dicom(tmp_path / "src" / "x.dcm", "DX"), "x.dcm")
        zf.writestr(junk, b"\0\x05\x16\x07" + b"\0" * 60)
    listing = intake.list_candidates(job / "upload.zip", job, 10**9)
    assert listing["kind"] == "xray" and listing["error"] is None
    info = intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)
    assert info["kind"] == "xray_2d" and (job / "result" / "xray.png").is_file()


def _png_bytes(value: int) -> bytes:
    buf = io.BytesIO()
    Image.new("L", (16, 12), value).save(buf, format="PNG")
    return buf.getvalue()


@pytest.mark.parametrize("members", ["two_png", "dicom_and_jpeg"])
def test_zip_with_several_images_is_refused_not_rerouted(tmp_path, members):
    """The multi-image refusal works independently of R1; these keep R1 from regressing it."""
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        if members == "two_png":
            zf.writestr("a.png", _png_bytes(10))
            zf.writestr("b.png", _png_bytes(200))
        else:
            zf.write(write_xray_dicom(tmp_path / "src" / "x.dcm", "CR"), "x.dcm")
            zf.writestr("x.jpg", _thumbnail_jpeg())
    listing = intake.list_candidates(job / "upload.zip", job, 10**9)
    assert listing["kind"] == "xray" and listing["error"].startswith("This ZIP holds 2 X-ray images")
    with pytest.raises(ValueError, match="Upload one X-ray at a time"):
        intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)
    assert not (job / "result" / "xray.png").exists()


@pytest.mark.parametrize("extra_member", [
    ("README.txt", b"export notes"),
    ("viewer/setup.exe", b"MZ" + b"\0" * 64),
    ("IM_NO_PREAMBLE", None),  # an X-ray DICOM without a preamble is not recognised either
])
def test_zip_with_any_unrecognised_file_is_not_an_xray(tmp_path, extra_member):
    name, data = extra_member
    job = tmp_path / "job"
    job.mkdir()
    with zipfile.ZipFile(job / "upload.zip", "w") as zf:
        zf.write(write_xray_dicom(tmp_path / "src" / "x.dcm", "DX"), "x.dcm")
        if data is None:
            data = _without_preamble(write_xray_dicom(tmp_path / "src" / name, "DX")).read_bytes()
        zf.writestr(name, data)
    assert intake.list_candidates(job / "upload.zip", job, 10**9)["kind"] != "xray"
    with pytest.raises(ValueError):
        intake.normalize_upload(job / "upload.zip", job, job / "ct.nii.gz", 10**9)
    assert not (job / "result" / "xray.png").exists()


def test_ct_zip_still_goes_to_the_series_adapter(tmp_path):
    from test_ctapp_modality import _write_series, _zip_dir

    vol = (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16)
    _write_series(tmp_path / "src", vol, mod="CT")
    write_xray_dicom(tmp_path / "src" / "scout.dcm", "CR")  # a CT study with a CR scout image
    job = tmp_path / "job"
    job.mkdir()
    up = _zip_dir(tmp_path / "src", job / "upload.zip")
    info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
    assert info["adapter"] == "dicom-series" and info["modality"] == "CT"
    assert modality.route_for(job) == "CT"


# ------------------------------------------------------------------ server job type
@pytest.fixture
def jobs(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path)
    return tmp_path


class _MustNotRun:
    calls = 0

    def __call__(self, *a, **k):
        type(self).calls += 1
        raise AssertionError("segmentation / meshing must not run for an X-ray")


def _xray_job(jobs: Path, writer) -> tuple[str, Path]:
    job = "cd" * 12
    d = jobs / job
    d.mkdir()
    writer(d)
    server._status(d, state="queued", step="received", modality_hint=None, created=0)
    return job, d


@pytest.mark.parametrize("mod", ["CR", "DX"])
def test_server_xray_job_finishes_without_segmentation(jobs, monkeypatch, mod):
    run, sub = _MustNotRun(), _MustNotRun()
    monkeypatch.setattr(server, "_run", run)
    monkeypatch.setattr(subprocess, "run", sub)
    preview = []
    monkeypatch.setattr(server, "_write_preview", lambda *a, **k: preview.append(a))
    job, d = _xray_job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", mod, "MONOCHROME1"))
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done" and st["step"] == "done", st
    assert st["step"] == server.STEPS[-1]
    assert _MustNotRun.calls == 0 and preview == []
    m = json.loads((d / "result" / "manifest.json").read_text())
    # ANN-67: the result is the v2 `xray_reference` manifest (tests/test_ctapp_xray_confirm.py covers it in full)
    assert m["version"] == 2 and m["kind"] == "xray_reference" and m["modality"] == mod
    img = m["images"][0]
    assert img["file"] == "xray.png" and (d / "result" / "xray.png").is_file()
    assert img["dimensions"] == {"rows": ROWS, "columns": COLS}
    assert img["aspect"] == {"pixel_spacing_mm": [0.15, 0.2], "source": "PixelSpacing"}
    assert m["reference_anatomy"]["patient_specific_3d"] is False
    assert "not the patient's own anatomy" in m["reference_anatomy"]["note"]
    assert m["processing"]["segmentation"] == "skipped" and m["structures"] == []
    assert img["prefill"]["region"] == "knee" and img["prefill"]["side"] == "L"
    # the original upload (with its identifying tags) is gone; nothing left in the job folder names the patient
    assert not list(d.glob("upload.*"))
    files = assert_no_phi(d, skip_upload=False)
    assert {p.relative_to(d).as_posix() for p in files} == {"status.json", "intake.json", "result/xray.png",
                                                             "result/manifest.json"}


def test_server_png_job(jobs, monkeypatch):
    monkeypatch.setattr(server, "_run", _MustNotRun())
    job, d = _xray_job(jobs, lambda d: Image.new("L", (30, 20), 90).save(d / "upload.png"))
    server._process(job)
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    m = json.loads((d / "result" / "manifest.json").read_text())
    img = m["images"][0]
    assert m["modality"] == "XR" and img["aspect"]["pixel_spacing_mm"] is None
    assert img["dimensions"] == {"rows": 20, "columns": 30}


def test_server_unreadable_xray_is_input_refused(jobs, monkeypatch, capsys):
    monkeypatch.setattr(server, "_run", _MustNotRun())
    job, d = _xray_job(jobs, lambda d: (d / "upload.dcm").write_bytes(b"\0" * 128 + b"DICM" + b"\x01" * 40))
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused" and st["retryable"] is False
    assert st["error"] == intake.XRAY_UNREADABLE
    # review finding R5: a failed X-ray job deletes its raw upload at once, not at the lazy retention cleanup
    assert not list(d.glob("upload.*")) and st["upload_deleted"] is True
    out = capsys.readouterr().out
    assert job in out and "upload.dcm" not in out


def _several_xrays_zip(d: Path) -> None:
    with zipfile.ZipFile(d / "upload.zip", "w") as zf:
        for k in range(2):
            zf.write(write_xray_dicom(d.parent / f"src-{k}.dcm", "DX"), f"ZZPHINAME_QQGIVEN/x{k}.dcm")


@pytest.mark.parametrize("writer", [
    _several_xrays_zip,  # refused by the X-ray adapter (input_refused)
    lambda d: write_xray_dicom(d / "upload.dcm", "DX"),  # fails later, on the server side (internal)
])
def test_failed_xray_job_deletes_the_raw_upload_now(jobs, monkeypatch, writer):
    from fastapi.testclient import TestClient

    monkeypatch.setattr(server, "_run", _MustNotRun())

    def boom(*a, **k):
        raise RuntimeError("disk full")

    monkeypatch.setattr(modality, "write_xray_result", boom)  # only used by the single-file case
    job, d = _xray_job(jobs, writer)
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["retryable"] is False and st["upload_deleted"] is True
    assert st["action"] == "Upload the X-ray again."
    assert not list(d.glob("upload.*")) and not (d / "input_package").exists()
    assert not (d / "input_package.json").exists() and not (d / "result").exists()
    assert_no_phi(d, skip_upload=False)
    # a retry cannot bring it back: the upload is gone
    assert TestClient(server.app).post(f"/api/jobs/{job}/retry").status_code == 409


def test_failed_ct_job_keeps_its_upload_for_retry(jobs, monkeypatch):
    job = "ef" * 12
    d = jobs / job
    d.mkdir()
    (d / "upload.nii.gz").write_bytes(b"not a volume")
    server._status(d, state="queued", step="received", modality_hint=None, created=0)
    server._process(job)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and "upload_deleted" not in st
    assert (d / "upload.nii.gz").exists()


def test_server_logs_carry_no_phi(jobs, monkeypatch, capsys):
    monkeypatch.setattr(server, "_run", _MustNotRun())
    job, d = _xray_job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", "DX"))
    server._process(job)
    out = capsys.readouterr().out
    assert "done (x-ray image)" in out
    for needle in PHI_STRINGS:
        assert needle.lower() not in out.lower()


def test_api_accepts_xray_files(jobs):
    from fastapi.testclient import TestClient

    client = TestClient(server.app)
    for name in ("knee.dcm", "knee.png", "knee.JPG", "knee.jpeg"):
        assert client.post("/api/jobs", params={"name": name}).status_code == 200, name
    assert client.post("/api/jobs", params={"name": "knee.gif"}).status_code == 400
    job = client.post("/api/jobs", params={"name": "knee.png"}).json()["job"]
    buf = io.BytesIO()
    Image.new("L", (8, 8)).save(buf, format="PNG")
    assert client.put(f"/api/jobs/{job}/part", params={"n": 0}, content=buf.getvalue()).status_code == 200
    assert (jobs / job / "upload.png").is_file()
    listing = client.get(f"/api/jobs/{job}/series").json()
    assert listing["kind"] == "xray" and listing["selectable"] is False and listing["error"] is None
