"""Review fixes R1, R2, R4, R5 and the multi-image refusals for the X-ray intake (ANN-65 / ANN-66), ported onto the
merged ANN-67 / ANN-80 / ANN-30 code (``docs/pr/ann-65-review-fixes-port.md``).

Synthetic data only, generated in the tests. Shared fixtures come from test_ctapp_xray.
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

import pydicom
import pytest

from test_ctapp_xray import (  # noqa: F401 - jobs is a fixture
    PHI_STRINGS, _MustNotRun, assert_no_phi, jobs, write_xray_dicom,
)

from emgmirror.ctapp import intake, server, xray_regions as xr
from emgmirror.ctapp.xray_regions import resolve

from ctapp_helpers import dev_owner

JOB = "ae" * 12

# Distinctive values seeded into every text tag the X-ray adapter could read. None may reach a reason, a refusal
# message, an API response, status.json, a log line or the audit log.
SEEDS = {
    "BodyPartExamined": "QXSEEDBODY",
    "ViewPosition": "QXSEEDVIEW",
    "ImageLaterality": "QXSEEDLATI",
    "Laterality": "QXSEEDLATS",
    "SeriesDescription": "QXSEEDSERIES",
    "ProtocolName": "QXSEEDPROTOCOL",
    "PresentationIntentType": "QXSEEDINTENT",
    "PresentationLUTShape": "QXSEEDLUT",
}
SEED_STRINGS = [*SEEDS.values(), "QXSEED"]


def _client():
    from fastapi.testclient import TestClient

    return TestClient(server.app)


def _job(jobs: Path, writer, job: str = JOB, hint: str | None = None) -> Path:
    d = jobs / job
    d.mkdir()
    writer(d)
    up = next(d.glob("upload.*"))
    server._status(d, state="queued", step="received", modality_hint=hint, created=0, owner_id=dev_owner(),
                   size=up.stat().st_size)
    return d


def _zip(path: Path, members: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as zf:
        for name, data in members.items():
            if isinstance(data, Path):
                zf.write(data, name)
            else:
                zf.writestr(name, data)
    return path


def _seeded(path: Path, mod: str = "DX", **extra) -> Path:
    return write_xray_dicom(path, mod, extra={**SEEDS, **extra})


def _retag(path: Path, **changes) -> Path:
    ds = pydicom.dcmread(path)
    for key, value in changes.items():
        if value is None:
            delattr(ds, key)
        else:
            setattr(ds, key, value)
            if key == "SOPClassUID":
                ds.file_meta.MediaStorageSOPClassUID = value
    ds.save_as(path, enforce_file_format=True)
    return path


def _grep(blobs: dict, needles) -> None:
    for where, blob in blobs.items():
        low = blob.lower() if isinstance(blob, str) else blob.decode("latin-1").lower()
        for needle in needles:
            assert needle.lower() not in low, f"{needle!r} found in {where}"


# ================================================================== R4: reasons and refusals never echo tag values
NAMES = ("JOHN DOE", "RAVI KUMAR", "Doe^John", "ZZPHINAME")


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("tag", ["BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality"])
def test_r4_reasons_never_echo_raw_tag_values(tag, name):
    r = resolve({"BodyPartExamined": "KNEE", "ViewPosition": "AP", "ImageLaterality": "L", tag: name})
    text = json.dumps(r).upper()
    for part in name.replace("^", " ").split():
        assert part.upper() not in text
    assert r["reasons"], "the unknown value is still explained (by tag keyword)"


def test_r4_reasons_never_echo_anatomic_region_codes():
    r = resolve({"AnatomicRegionSequence": [{"CodeValue": "JOHNDOE42"}], "BodyPartExamined": "KNEE"})
    assert "JOHNDOE42" not in json.dumps(r)
    assert any("not in the vocabulary" in s for s in r["reasons"])
    known = resolve({"AnatomicRegionSequence": [{"CodeValue": "T-D9200"}]})  # SNOMED-RT knee
    assert known["region"] == "knee" and "T-D9200" not in json.dumps(known["reasons"])


@pytest.mark.parametrize("raw, spelled", [(" knee joint ", "'KNEE JOINT'"), ("forearm", "'FOREARM'"),
                                          ("skull", "'SKULL'")])
def test_r4_reasons_quote_the_vocabulary_spelling_only(raw, spelled):
    r = resolve({"BodyPartExamined": raw})
    assert any(spelled in s for s in r["reasons"]), r["reasons"]
    assert not any(raw in s for s in r["reasons"])


def _refusal_writer(case: str):
    def writer(d: Path) -> None:
        if case == "ct_slice":
            _seeded(d / "upload.dcm", "CT")
        elif case == "mammogram":
            _seeded(d / "upload.dcm", "MG")
        elif case == "intra_oral":
            _seeded(d / "upload.dcm", "DX", Modality="IO")
        elif case == "not_cr_dx":
            _retag(_seeded(d / "upload.dcm", "DX"), SOPClassUID=pydicom.uid.SecondaryCaptureImageStorage,
                   Modality="OT")
        elif case == "no_pixels":
            _retag(_seeded(d / "upload.dcm", "DX"), PixelData=None)
        elif case == "too_large":
            _seeded(d / "upload.dcm", "DX")
        elif case == "several_in_zip":
            _zip(d / "upload.zip", {f"QXSEEDMEMBER{k}/x.dcm": _seeded(d.parent / "src" / f"x{k}.dcm") for k in (0, 1)})
        elif case == "ct_slice_in_zip":
            _zip(d / "upload.zip", {"QXSEEDMEMBER/IM1": _seeded(d.parent / "src" / "ct", "CT")})
        else:
            raise AssertionError(case)
    return writer


REFUSALS = {
    "ct_slice": intake.XRAY_VOLUME_SLICE,
    "mammogram": "Mammograms are not supported. Upload an X-ray of a bone or joint.",
    "intra_oral": "Dental (intra-oral) X-rays are not supported. Upload an X-ray of a bone or joint.",
    "not_cr_dx": "This DICOM file is not an X-ray (CR or DX) image. Upload a single X-ray as a DICOM file, PNG or JPEG.",
    "no_pixels": intake.XRAY_UNREADABLE,
    "too_large": "The X-ray is too large (48 x 64 pixels; the limit is 0.0001 million pixels).",
    "several_in_zip": intake.XRAY_MULTIPLE,
    "ct_slice_in_zip": intake.XRAY_VOLUME_SLICE,
}


@pytest.mark.parametrize("case", sorted(REFUSALS))
def test_r4_refusals_never_echo_tag_values(jobs, monkeypatch, capsys, tmp_path, case):
    """Each X-ray refusal path, with every readable text tag seeded: the seeds reach no response, status or log."""
    monkeypatch.setattr(server, "_run", _MustNotRun())
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    if case == "too_large":
        monkeypatch.setattr(intake, "XRAY_MAX_PIXELS", 100)
    d = _job(jobs, _refusal_writer(case))
    client = _client()
    series = client.get(f"/api/jobs/{JOB}/series")  # the listing refuses some cases before processing
    server._process(JOB)
    status = client.get(f"/api/jobs/{JOB}")
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused", st
    assert st["error"] == REFUSALS[case]
    listing = series.json()
    if listing.get("kind") == "dicom":
        # a CT slice goes to the CT / MR series picker, which lists the user's own series (with its description)
        # by design, unchanged; its refusal text (error, problems) is what must not echo tag values
        series_text = json.dumps([listing["error"], [c["problems"] for c in listing["candidates"]]])
        assert listing["error"] == REFUSALS[case]
    else:
        series_text = series.text
    blobs = {"series response": series_text, "status response": status.text, "status.json": json.dumps(st),
             "stdout": capsys.readouterr().out}
    if (tmp_path / "audit.log").exists():
        blobs["audit.log"] = (tmp_path / "audit.log").read_text()
    # the upload and its extraction (member names) are the user's own files; R5 deletes them after a failure
    blobs.update({f.relative_to(d).as_posix(): f.read_bytes() for f in d.rglob("*") if f.is_file()
                  and not f.name.startswith(("upload.", "input_package"))
                  and not (listing.get("kind") == "dicom" and f.name == "series.json")  # the CT picker's cache
                  and "input_package" not in f.relative_to(d).parts})
    _grep(blobs, [*SEED_STRINGS, *PHI_STRINGS])


# ================================================================== R2: vocabulary-checked tags; no free text stored
# Names that pass a plain code-string check (upper case, letters and spaces, at most 16 characters).
PLAIN_NAMES = ["JOHN DOE", "RAVI KUMAR"]
VOCAB_TAGS = ["BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality"]
ENUM_TAGS = ["PresentationLUTShape", "PresentationIntentType", "PhotometricInterpretation"]


def _every_job_text(d: Path, capsys, audit: Path) -> dict:
    """Every file of the job folder (status, intake, manifest, PNG, logs ...) plus stdout logs and the audit log."""
    blobs = {f.relative_to(d).as_posix(): f.read_bytes() for f in d.rglob("*") if f.is_file()}
    blobs["stdout"] = capsys.readouterr().out
    if audit.exists():
        blobs["audit.log"] = audit.read_text()
    return blobs


@pytest.mark.parametrize("name", PLAIN_NAMES)
@pytest.mark.parametrize("tag", VOCAB_TAGS + ENUM_TAGS)
def test_r2_plain_names_in_vocabulary_tags_reach_no_job_file(jobs, monkeypatch, capsys, tmp_path, tag, name):
    monkeypatch.setattr(server, "_run", _MustNotRun())
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    d = _job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", "DX", extra={tag: name}))
    server._process(JOB)
    client = _client()
    responses = {"status": client.get(f"/api/jobs/{JOB}").text,
                 "manifest": client.get(f"/api/jobs/{JOB}/result/manifest.json").text}
    st = json.loads((d / "status.json").read_text())
    if tag == "PhotometricInterpretation":  # the pixels cannot be interpreted: a plain refusal, no echo
        assert st["state"] == "failed" and st["error"] == intake.XRAY_UNREADABLE, st
    else:
        assert st["state"] == "done", st
        info = json.loads((d / "intake.json").read_text())
        if tag in VOCAB_TAGS:
            assert info["xray"][tag] is None and info["xray"]["unrecognised"] == {tag: True}
    blobs = {**_every_job_text(d, capsys, tmp_path / "audit.log"), **responses}
    for f in list(blobs):
        if f.startswith(("upload.", "input_package")):
            del blobs[f]
    _grep(blobs, [*name.split(), name, *PHI_STRINGS])


@pytest.mark.parametrize("tag", ["BodyPartExamined", "SeriesDescription", "ProtocolName"])
def test_r2_name_plus_knee_lat_rt_only_suggests_and_the_name_is_nowhere(jobs, monkeypatch, capsys, tmp_path, tag):
    """"RAVI KUMAR KNEE LAT RT": knee / LAT / R as a *suggestion* (free text never resolves); the name is in no
    file of the job folder (status, intake, manifest, display PNG, logs) nor in the audit log."""
    monkeypatch.setattr(server, "_run", _MustNotRun())
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    extra = {"SeriesDescription": "", "ProtocolName": "", "BodyPartExamined": "", "ViewPosition": "",
             "ImageLaterality": "", "Laterality": "", tag: "RAVI KUMAR KNEE LAT RT"}
    d = _job(jobs, lambda d: write_xray_dicom(d / "upload.dcm", "DX", extra=extra))
    server._process(JOB)
    client = _client()
    responses = {"status": client.get(f"/api/jobs/{JOB}").text,
                 "manifest": client.get(f"/api/jobs/{JOB}/result/manifest.json").text}
    assert json.loads((d / "status.json").read_text())["state"] == "done"
    info = json.loads((d / "intake.json").read_text())
    manifest = json.loads((d / "result" / "manifest.json").read_text())
    for resolved in (info["resolved"], manifest["xray"]["resolved"]):
        assert resolved["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}
        assert (resolved["region"], resolved["view"], resolved["side"]) == (None, "unknown", None)
        assert resolved["needs_confirmation"] is True
    assert info["xray"]["BodyPartExamined"] is None and info["xray"]["ImageLaterality"] is None
    assert info["xray"]["unrecognised"] == ({"BodyPartExamined": True} if tag == "BodyPartExamined" else {})
    assert {f.relative_to(d).as_posix() for f in d.rglob("*") if f.is_file()} == {
        "status.json", "intake.json", "result/xray.png", "result/manifest.json"}
    _grep({**_every_job_text(d, capsys, tmp_path / "audit.log"), **responses},
          ["RAVI", "KUMAR", "KNEE LAT RT", *PHI_STRINGS])


@pytest.mark.parametrize("raw,stored", [(" knee joint ", "KNEE JOINT"), ("l-spine", "LSPINE"), ("Skull", "SKULL"),
                                        ("hand", "HAND")])
def test_r2_body_part_is_stored_as_the_vocabulary_term(tmp_path, raw, stored):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "CR", extra={"BodyPartExamined": raw})
    info = intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    assert info["xray"]["BodyPartExamined"] == stored and info["xray"]["unrecognised"] == {}


def test_r2_laterality_words_are_stored_as_codes(tmp_path):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra={
        "ImageLaterality": "B", "Laterality": "U", "ViewPosition": "LL"})
    info = intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    # Laterality (0020,0060) allows R / L only; U is unrecognised there. ImageLaterality allows B.
    assert info["xray"]["ImageLaterality"] == "B" and info["xray"]["ViewPosition"] == "LL"
    assert info["xray"]["Laterality"] is None and info["xray"]["unrecognised"] == {"Laterality": True}


def test_r2_unknown_values_are_explained_without_echo(tmp_path):
    up = write_xray_dicom(tmp_path / "j" / "upload.dcm", "DX", extra={
        "BodyPartExamined": "JOHN DOE", "ViewPosition": "JOHN", "ImageLaterality": "DOE", "Laterality": ""})
    info = intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    reasons = " ".join(info["resolved"]["reasons"])
    assert "BodyPartExamined is not recognised" in reasons and "ViewPosition is not AP" in reasons
    assert "ImageLaterality is not a laterality value" in reasons
    assert "JOHN" not in (up.parent / "intake.json").read_text() and "UNRECOGNISED" not in json.dumps(info)


@pytest.mark.parametrize("raw, term", [
    ("knee", "KNEE"), (" l-spine", "LSPINE"), ("Knee Joint", "KNEE JOINT"), ("skull", "SKULL"),
    ("JOHN DOE", None), ("RAVI KUMAR", None), ("", None), (None, None), (["HIP", "X"], "HIP"),
])
def test_r2_known_body_part_returns_only_vocabulary_spellings(raw, term):
    assert xr.known_body_part(raw) == term


@pytest.mark.parametrize("raw, term", [("AP", "AP"), ("ll", "LL"), ("R-A-O", "RAO"), ("JOHN DOE", None), (None, None)])
def test_r2_known_view_position(raw, term):
    assert xr.known_view_position(raw) == term


@pytest.mark.parametrize("raw, side", [("L", "L"), ("right", "R"), ("U", "U"), ("B", "B"), ("JOHN", None),
                                       (None, None)])
def test_r2_known_laterality(raw, side):
    assert xr.known_laterality(raw) == side


# ================================================================== R1: a CT ZIP with a thumbnail is not an X-ray
def _thumbnail(fmt: str) -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("L", (32, 32), 128).save(buf, format=fmt)
    return buf.getvalue()


def _without_preamble(path: Path) -> Path:
    """Re-save a DICOM file without the 128-byte preamble and ``DICM`` marker (as some old exporters write it)."""
    ds = pydicom.dcmread(path)
    ds.preamble = None
    ds.save_as(path, enforce_file_format=False)
    assert path.read_bytes()[128:132] != b"DICM"
    return path


def _ct_series_zip(tmp_path: Path, thumb: str, *, preamble: bool) -> Path:
    import numpy as np
    from test_ctapp_modality import _write_series, _zip_dir

    src = tmp_path / "src"
    _write_series(src, (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16), mod="CT")
    if not preamble:
        for f in src.iterdir():
            _without_preamble(f)
    (src / f"thumbnail.{thumb.lower()}").write_bytes(_thumbnail(thumb))
    job = tmp_path / "job"
    job.mkdir()
    return _zip_dir(src, job / "upload.zip")


@pytest.mark.parametrize("preamble", [True, False], ids=["preamble", "no_preamble"])
@pytest.mark.parametrize("thumb", ["PNG", "JPEG"])
def test_r1_ct_zip_with_a_thumbnail_goes_to_the_ct_path(tmp_path, thumb, preamble):
    """Review finding R1: CT slices plus a thumbnail PNG / JPEG must never be routed as an X-ray (showing the
    thumbnail). With the standard preamble main already sent it to CT; slices without a preamble were not seen
    as DICOM, so only the thumbnail was left and the ZIP became an "X-ray"."""
    up = _ct_series_zip(tmp_path, thumb, preamble=preamble)
    job = up.parent
    assert intake.list_candidates(up, job, 10**9)["kind"] != "xray"
    if preamble:
        info = intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
        assert info["adapter"] == "dicom-series" and info["modality"] == "CT" and info.get("kind") != "xray_2d"
    else:
        with pytest.raises(ValueError) as err:  # the CT / MR adapters load or refuse it exactly as before
            intake.normalize_upload(up, job, job / "ct.nii.gz", 10**9)
        assert "X-ray" not in str(err.value)
    assert not (job / "result" / "xray.png").exists()
    assert not (job / "intake.json").exists() or json.loads((job / "intake.json").read_text()).get("kind") != "xray_2d"
    assert (job / "input_package" / f"thumbnail.{thumb.lower()}").exists()  # CT packages are not pruned


def test_r1_xray_dicom_without_preamble_is_not_taken_as_the_thumbnail(tmp_path):
    """The same blind spot with an X-ray: a preamble-less DX next to a JPEG must not show the JPEG."""
    src = _without_preamble(write_xray_dicom(tmp_path / "src" / "IM1", "DX"))
    up = _zip(tmp_path / "job" / "upload.zip", {"IM1": src, "thumb.jpg": _thumbnail("JPEG")})
    assert intake.list_candidates(up, up.parent, 10**9)["kind"] != "xray"
    with pytest.raises(ValueError):
        intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    assert not (up.parent / "result" / "xray.png").exists()


@pytest.mark.parametrize("junk", ["__MACOSX/._x.dcm", "__MACOSX/folder/notes", "._x.dcm", ".DS_Store",
                                  "folder/.DS_Store", "Thumbs.db", "desktop.ini"])
def test_r1_single_xray_zip_with_os_junk_is_still_an_xray(tmp_path, junk):
    """R1 must not break ZIPs made on macOS / Windows: their metadata files are ignored, one per case."""
    up = _zip(tmp_path / "job" / "upload.zip", {"x.dcm": write_xray_dicom(tmp_path / "src" / "x.dcm", "DX"),
                                                junk: b"\0\x05\x16\x07" + b"\0" * 60})
    listing = intake.list_candidates(up, up.parent, 10**9)
    assert listing["kind"] == "xray" and listing["error"] is None
    info = intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    assert info["kind"] == "xray_2d" and (up.parent / "result" / "xray.png").is_file()


@pytest.mark.parametrize("junk", ["__MACOSX/._IM1", "._IM1"])
def test_r1_appledouble_copy_of_a_dicom_header_is_ignored(tmp_path, junk):
    """An AppleDouble file can hold bytes that look like a DICOM header; it is still operating-system metadata."""
    header = b"\x08\x00\x05\x00CS\x0a\x00ISO_IR 100" + b"\0" * 40
    up = _zip(tmp_path / "job" / "upload.zip", {"IM1": write_xray_dicom(tmp_path / "src" / "IM1", "DX"), junk: header})
    assert intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)["kind"] == "xray_2d"


# ================================================================== several images in one ZIP (ANN-67 E11 / ANN-80)
def _png(value: int) -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("L", (16, 12), value).save(buf, format="PNG")
    return buf.getvalue()


def test_multi_two_pngs_in_a_zip_are_refused_with_the_e11_copy(jobs, monkeypatch):
    """CTO intent: the multi-image refusal works independently of R1 (two images are not re-routed to CT)."""
    up = _zip(jobs / "t" / "upload.zip", {"a.png": _png(10), "b.png": _png(200)})
    listing = intake.list_candidates(up, up.parent, 10**9)
    assert listing["kind"] == "xray" and listing["error"] == intake.XRAY_MULTIPLE
    with pytest.raises(ValueError, match="^One X-ray at a time for now. Upload the next one after this.$"):
        intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    assert not (up.parent / "result").exists()
    monkeypatch.setattr(server, "_run", _MustNotRun())
    d = _job(jobs, lambda d: _zip(d / "upload.zip", {"a.png": _png(10), "b.png": _png(200)}))
    server._process(JOB)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused" and st["error"] == intake.XRAY_MULTIPLE


def test_multi_dicom_radiograph_and_a_jpeg_follow_ann80(tmp_path):
    """Reconciled with ANN-80 (decision documented in docs/pr/ann-65-review-fixes-port.md): a PNG / JPEG next to a
    DICOM radiograph is a CD viewer asset (thumbnail, icon), not a second X-ray. The DICOM is shown, the JPEG is
    pruned, nothing is refused. The CTO line refused this ZIP as two images; that predates ANN-80 and would
    refuse every hospital CD that ships thumbnails."""
    import numpy as np
    from test_ctapp_xray import display, regions

    up = _zip(tmp_path / "j" / "upload.zip", {"x.dcm": write_xray_dicom(tmp_path / "src" / "x.dcm", "CR"),
                                             "x.jpg": _thumbnail("JPEG")})
    listing = intake.list_candidates(up, up.parent, 10**9)
    assert listing["kind"] == "xray" and listing["error"] is None
    info = intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)
    assert info["kind"] == "xray_2d" and info["source_format"] == "DICOM" and info["modality"] == "CR"
    img = display(up.parent)
    assert img.shape != (32, 32) and np.mean(img[regions()["bone"]]) > 200  # the radiograph, not the thumbnail
    assert not list(up.parent.rglob("x.jpg"))  # ANN-80 Z4: the ignored JPEG is not kept


def test_multi_two_dicom_radiographs_and_a_jpeg_are_refused(tmp_path):
    """The ANN-80 thumbnail rule never hides a second radiograph: two DICOM X-rays are two images."""
    members = {f"x{k}.dcm": write_xray_dicom(tmp_path / "src" / f"x{k}.dcm", "DX") for k in (0, 1)}
    up = _zip(tmp_path / "j" / "upload.zip", {**members, "x.jpg": _thumbnail("JPEG")})
    assert intake.list_candidates(up, up.parent, 10**9)["error"] == intake.XRAY_MULTIPLE
    with pytest.raises(ValueError, match="^One X-ray at a time for now"):
        intake.normalize_upload(up, up.parent, up.parent / "ct.nii.gz", 10**9)


# ================================================================== R5: a failed X-ray job loses its upload at once
def _boom(*a, **k):
    raise RuntimeError("disk full")


R5_CASES = {
    "refused_single": lambda d: (d / "upload.dcm").write_bytes(b"\0" * 128 + b"DICM" + b"\x01" * 40),
    "refused_several_in_zip": lambda d: _zip(d / "upload.zip", {
        f"ZZPHINAME_QQGIVEN/x{k}.dcm": write_xray_dicom(d.parent / "src" / f"x{k}.dcm", "DX") for k in (0, 1)}),
    "refused_heic": lambda d: (d / "upload.heic").write_bytes(b"\x00\x00\x00\x18ftypheic" + b"\0" * 64),
    "refused_no_image_zip": lambda d: _zip(d / "upload.zip", {"README.TXT": b"x"}),  # with an X-ray hint (Z3)
    "internal_after_intake": lambda d: write_xray_dicom(d / "upload.dcm", "DX"),  # result writer fails
    "internal_after_intake_zip": lambda d: _zip(d / "upload.zip", {
        "x.dcm": write_xray_dicom(d.parent / "src" / "x.dcm", "DX"), "viewer/logo.png": _png(5)}),
}


@pytest.mark.parametrize("case", sorted(R5_CASES))
def test_r5_failed_xray_job_deletes_upload_package_and_partial_result(jobs, monkeypatch, tmp_path, case):
    from emgmirror.ctapp import audit, modality

    monkeypatch.setattr(server, "_run", _MustNotRun())
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")
    if case.startswith("internal"):
        monkeypatch.setattr(modality, "write_xray_result", _boom)
    d = _job(jobs, R5_CASES[case], hint="XR" if case == "refused_no_image_zip" else None)
    client = _client()
    client.get(f"/api/jobs/{JOB}/series")  # the listing extracts (and prunes) the package first, as in the UI
    server._process(JOB)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["retryable"] is False and st["upload_deleted"] is True, st
    assert st["action"] == server.XRAY_FAILED_ACTION
    assert st["error_class"] == ("internal" if case.startswith("internal") else "input_refused")
    assert {f.relative_to(d).as_posix() for f in d.rglob("*") if f.is_file()} <= {"status.json", "intake.json"}
    assert not (d / "result").exists() and not (d / "input_package").exists()
    assert_no_phi(d, skip_upload=False)
    assert [e["action"] for e in audit.read(tmp_path / "audit.log")].count("failed-xray-delete") == 1
    # retry cannot bring it back (ANN-30 retry endpoint); delete still removes the rest of the job
    r = client.post(f"/api/jobs/{JOB}/retry")
    assert r.status_code == 409 and "Upload the X-ray again" in r.json()["detail"]
    assert client.delete(f"/api/jobs/{JOB}").status_code == 200 and not d.exists()


@pytest.mark.parametrize("name", ["upload.nii.gz", "upload.zip"])
def test_r5_failed_ct_job_keeps_its_upload_and_can_retry(jobs, monkeypatch, tmp_path, name):
    monkeypatch.setattr(server, "AUDIT_LOG", tmp_path / "audit.log")

    def writer(d):
        if name == "upload.zip":  # a CT series that fails later (internal), unchanged retry behaviour
            import numpy as np
            from test_ctapp_modality import _write_series, _zip_dir

            _write_series(tmp_path / "ct", (np.full((10, 16, 16), 1024) + np.arange(16)).astype(np.uint16), mod="CT")
            _zip_dir(tmp_path / "ct", d / name)
        else:
            (d / name).write_bytes(b"not a volume")

    if name == "upload.zip":
        monkeypatch.setattr(server, "_write_preview", _boom)
    d = _job(jobs, writer)
    server._process(JOB)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and "upload_deleted" not in st
    assert (d / name).exists()
    if name == "upload.zip":
        assert st["retryable"] is True
        monkeypatch.setattr(server.work, "put", lambda job: None)
        assert _client().post(f"/api/jobs/{JOB}/retry").status_code == 200
