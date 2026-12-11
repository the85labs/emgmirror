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
