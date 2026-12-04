"""ANN-67 X3b: v2 X-ray result manifest, confirm API, coded refusals, bind host. Synthetic data only.

Test names carry the ANN-67 AC ids where a test is the evidence for one (design section 8).
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import failures, server, xray_regions, xray_result  # noqa: E402
from scripts import make_synthetic_xray as synth  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
FAKE_VALUES = ["TEST^SYNTHETIC", "SYNTHETIC-0001", "SYNTHETIC TEST SITE", "SYNTHETIC ARTIST", "SyntheticPhone"]
INTAKE_KEYS = {"adapter", "kind", "source_format", "package_format", "modality", "modality_source", "sop_class",
               "frames", "intensity_units", "xray", "display", "warnings", "privacy", "selection",
               "modality_hint_ignored", "confirmations"}
XRAY_KEYS = {"modality", "BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality", "unrecognised",
             "description_hint", "PixelSpacing", "ImagerPixelSpacing", "rows", "columns", "PatientOrientation"}


# ------------------------------------------------------------------ helpers
@pytest.fixture
def jobs(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path)
    monkeypatch.setattr(server, "_run", _no_pipeline)
    return tmp_path


def _no_pipeline(*a, **k):
    raise AssertionError("segmentation / meshing must not run for an X-ray")


def run_job(jobs: Path, writer, name: str = "upload.dcm", job: str = "ab" * 12) -> tuple[str, Path]:
    d = jobs / job
    d.mkdir()
    writer(d / name)
    server._status(d, state="queued", step="received", modality_hint=None, created=0, size=1)
    server._process(job)
    return job, d


def done_job(jobs: Path, **dx) -> tuple[str, Path, dict]:
    job, d = run_job(jobs, lambda p: synth.write_dx(p, rows=128, columns=104, **dx))
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "done", st
    return job, d, json.loads((d / "result" / "manifest.json").read_text())


def client():
    from fastapi.testclient import TestClient

    return TestClient(server.app)


def put(job: str, n: int, **body):
    return client().put(f"/api/jobs/{job}/xray/{n}", json=body)


def codes(warnings: list[dict]) -> list[str]:
    return [w["code"] for w in warnings]


def assert_no_fakes(d: Path, extra: list[str] = ()) -> None:
    needles = [s.lower().encode() for s in [*FAKE_VALUES, *extra]]
    for f in d.rglob("*"):
        if f.is_file():
            blob = f.read_bytes().lower()
            for n in needles:
                assert n not in blob, f"{n!r} in {f.relative_to(d)}"


def upload(name: str, data: bytes) -> tuple[str, object]:
    c = client()
    job = c.post("/api/jobs", params={"name": name}).json()["job"]
    assert c.put(f"/api/jobs/{job}/part", params={"n": 0}, content=data).status_code == 200
    return job, c.get(f"/api/jobs/{job}/series")


# ------------------------------------------------------------------ v2 manifest
def test_v2_manifest_contract(jobs):
    job, d, m = done_job(jobs, orientation=["L", "F"], burned_in="YES")
    assert (m["version"], m["kind"], m["modality"]) == (2, "xray_reference", "DX")
    assert m["reference"]["label"] == "Reference skeleton" and m["reference"]["adult"] is True
    assert m["reference"]["glb"] == "/demo/whole-skeleton/combined_web.glb"
    assert [r["id"] for r in m["regions"]] == list(xray_regions.regions())  # all 13, vocabulary order
    assert len(m["regions"]) == 13
    assert codes(m["warnings"]) == ["adult_reference"]
    assert m["structures"] == [] and m["volumes"] == {} and m["processing"]["segmentation"] == "skipped"
    (img,) = m["images"]
    assert img["index"] == 0 and img["file"] == "xray.png" and (d / "result" / img["file"]).is_file()
    assert img["dimensions"] == {"rows": 128, "columns": 104}
    assert img["aspect"] == {"pixel_spacing_mm": [0.15, 0.15], "source": "ImagerPixelSpacing"}
    assert img["source_format"] == "DICOM" and img["patient_orientation"] == ["L", "F"]
    assert codes(img["warnings"]) == ["burned_in"]
    p = img["prefill"]
    assert (p["region"], p["view"], p["side"], p["confidence"]) == ("knee", "AP", "L", "high")
    assert p["source"] == {"region": "BodyPartExamined", "view": "ViewPosition", "side": "ImageLaterality"}
    assert img["confirmed"] is None and img["highlight"] is None
    assert_no_fakes(d)


def test_a3_suggestion_ids_only_and_no_name_leak(jobs):
    """A3: a description with a name plus "KNEE LAT RT" gives a suggestion of ids; nothing is pre-filled."""
    job, d, m = done_job(jobs, body_part=None, view=None, image_laterality=None,
                         series_description="RAVI KUMAR KNEE LAT RT")
    p = m["images"][0]["prefill"]
    assert p["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}
    assert p["region"] is None and p["side"] is None and p["view"] == "unknown" and p["needs_confirmation"]
    assert_no_fakes(d, extra=["RAVI", "KUMAR", "KNEE LAT RT"])


def test_orientation_codes_only(jobs):
    _, _, m = done_job(jobs, view="LAT", orientation=["A", "F"])
    assert m["images"][0]["patient_orientation"] == ["A", "F"]
    assert "orientation_not_verified" not in codes(m["images"][0]["warnings"])


def test_c2_orientation_missing_is_flagged(jobs):
    _, _, m = done_job(jobs, view="LAT")
    assert m["images"][0]["patient_orientation"] is None
    assert "orientation_not_verified" in codes(m["images"][0]["warnings"])


def test_orientation_with_other_text_is_not_kept(jobs):
    job, d, m = done_job(jobs, orientation=["JOHN", "DOE"])
    assert m["images"][0]["patient_orientation"] is None
    info = json.loads((d / "intake.json").read_text())
    assert info["xray"]["unrecognised"].get("PatientOrientation") is True
    assert_no_fakes(d, extra=["JOHN", "DOE"])


# ------------------------------------------------------------------ warning codes (E6, E7, E9, E10)
def test_e6_multiframe_shows_frame_1_only(jobs):
    _, d1, m1 = done_job(jobs, frames=3)
    assert "multiframe_first_only" in codes(m1["images"][0]["warnings"])
    single = jobs / "single"
    synth.write_dx(single / "one.dcm", rows=128, columns=104, frames=1)
    from emgmirror.ctapp import intake

    intake.normalize_upload(single / "one.dcm", single, single / "ct.nii.gz", 10**9)
    a = np.asarray(Image.open(d1 / "result" / "xray.png"))
    b = np.asarray(Image.open(single / "result" / "xray.png"))
    assert np.array_equal(a, b)  # frames 2 and 3 are dimmer copies; the display is frame 1


def test_e7_for_processing_code(jobs):
    _, _, m = done_job(jobs, for_processing=True)
    assert "for_processing" in codes(m["images"][0]["warnings"])


@pytest.mark.parametrize("burned_in, expected", [("YES", True), ("missing", True), ("NO", False)])
def test_e10_burned_in_code(jobs, burned_in, expected):
    _, _, m = done_job(jobs, burned_in=burned_in)
    assert ("burned_in" in codes(m["images"][0]["warnings"])) is expected


def test_e9_phone_photo_exif_stripped_and_always_asked(jobs):
    job, d = run_job(jobs, synth.write_jpeg_with_gps, name="upload.jpg")
    m = json.loads((d / "result" / "manifest.json").read_text())
    img = m["images"][0]
    assert img["source_format"] == "JPEG" and m["modality"] == "XR"
    assert {"photo_distortion", "burned_in", "orientation_not_verified"} <= set(codes(img["warnings"]))
    assert img["prefill"]["region"] is None and img["prefill"]["side"] is None and img["prefill"]["needs_confirmation"]
    raw = (d / "result" / "xray.png").read_bytes()
    assert b"Exif" not in raw and b"GPS" not in raw
    with Image.open(d / "result" / "xray.png") as im:
        assert not im.getexif()
    assert not list(d.glob("upload.*"))
    assert_no_fakes(d)


@pytest.mark.parametrize("columns, expected", [(5000, 4096), (1500, 1500)])
def test_c6_display_long_edge(jobs, columns, expected):
    """C6: long edge = min(native, 4096); 2 x a 1920 px viewport = 3840 <= 4096."""
    job, d = run_job(jobs, lambda p: synth.write_png(p, rows=600, columns=columns), name="upload.png")
    with Image.open(d / "result" / "xray.png") as im:
        assert max(im.size) == expected
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert max(m["images"][0]["dimensions"].values()) == expected


# ------------------------------------------------------------------ privacy (F2, F3, F5)
def test_f2_f3_sex_age_birthdate_not_read(jobs):
    job, d, m = done_job(jobs, demographics=True)
    for f in (d / "intake.json", d / "result" / "manifest.json"):
        text = f.read_text()
        for needle in ("PatientSex", "PatientAge", "PatientBirthDate", "BirthDate", "034Y", "19920101"):
            assert needle not in text, (needle, f.name)
    info = json.loads((d / "intake.json").read_text())
    assert not {"PatientSex", "PatientAge", "PatientBirthDate"} & set(info["privacy"]["attributes_read"])


def test_f5_no_original_after_success_and_whitelisted_intake(jobs):
    job, d, m = done_job(jobs)
    assert not list(d.glob("upload.*")) and not (d / "input_package").exists()
    assert {p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_file()} == {
        "status.json", "intake.json", "result/xray.png", "result/manifest.json"}
    info = json.loads((d / "intake.json").read_text())
    assert set(info) <= INTAKE_KEYS
    assert set(info["xray"]) <= XRAY_KEYS
    assert_no_fakes(d)


def test_delete_removes_an_xray_job(jobs):
    job, d, _ = done_job(jobs)
    assert put(job, 0, region="knee", view="AP", side="L").status_code == 200
    r = client().delete(f"/api/jobs/{job}")
    assert r.status_code == 200 and not d.exists()
    assert client().get(f"/api/jobs/{job}").status_code == 404
    assert client().get(f"/results/{job}/manifest.json").status_code == 404


# ------------------------------------------------------------------ confirm API (design section 2)
def test_confirm_valid_fills_confirmed_and_highlight(jobs):
    job, d, _ = done_job(jobs)
    r = put(job, 0, region="knee", view="AP", side="L")
    assert r.status_code == 200, r.text
    img = r.json()["image"]
    c = img["confirmed"]
    assert (c["region"], c["view"], c["side"], c["placement"]) == ("knee", "AP", "L", "on_body")
    assert c["region_source"] == "file_confirmed" and c["overrides"] == [] and c["revision"] == 1
    assert c["at"].endswith("Z")
    h = img["highlight"]
    assert h["region_id"] == "knee" and h["side"] == "L" and h["placement"] == "on_body"
    assert [b["id"] for b in h["bones"]] == ["femur_left", "patella_left", "tibia_left", "fibula_left"]
    assert h["source"] == {"region": "file_confirmed", "view": "file_confirmed", "side": "file_confirmed"}
    on_disk = json.loads((d / "result" / "manifest.json").read_text())
    assert on_disk["images"][0] == img


@pytest.mark.parametrize("body, status, message", [
    ({"region": "spleen", "view": "AP", "side": "L"}, 400, xray_result.MSG_REGION),
    ({"region": "knee", "view": "AP", "side": None}, 400, xray_result.MSG_SIDE_MISSING),
    ({"region": "knee", "view": "AP", "side": "X"}, 400, xray_result.MSG_SIDE_MISSING),
    ({"region": "pelvis", "view": "AP", "side": "L"}, 400, xray_result.MSG_NO_SIDE),
    ({"region": "knee", "view": "SKYLINE", "side": "L"}, 400, xray_result.MSG_VIEW),
    ({"region": "knee", "side": "L"}, 400, xray_result.MSG_VIEW),
])
def test_confirm_validation(jobs, body, status, message):
    job, d, before = done_job(jobs)
    r = put(job, 0, **body)
    assert r.status_code == status and r.json()["detail"] == message
    assert json.loads((d / "result" / "manifest.json").read_text()) == before  # nothing written
    assert "confirmations" not in json.loads((d / "intake.json").read_text())


def test_confirm_404_and_409(jobs):
    job, d, _ = done_job(jobs)
    assert put(job, 1, region="knee", view="AP", side="L").status_code == 404
    assert put("zz" * 12, 0, region="knee", view="AP", side="L").status_code == 404
    assert put("short", 0, region="knee", view="AP", side="L").status_code == 404
    server._status(d, state="running")
    r = put(job, 0, region="knee", view="AP", side="L")
    assert r.status_code == 409 and r.json()["detail"] == xray_result.MSG_NOT_XRAY
    server._status(d, state="done")
    (d / "result" / "manifest.json").write_text(json.dumps({"version": 1, "kind": "volume_only"}))
    assert put(job, 0, region="knee", view="AP", side="L").status_code == 409


def test_not_on_body_and_oblique_are_side_by_side(jobs):
    job, _, _ = done_job(jobs)
    img = put(job, 0, region=None, view="AP", side=None).json()["image"]
    assert img["confirmed"]["placement"] == "side_by_side" and img["highlight"]["bones"] == []
    img = put(job, 0, region="knee", view="OBL", side="L").json()["image"]
    assert img["confirmed"]["placement"] == "side_by_side" and img["confirmed"]["revision"] == 2


def test_e4_override_and_reconfirm_are_logged(jobs):
    """E4 [UT]: the user overriding a tag, and every re-confirm, go to intake.json confirmations[] with a time."""
    job, d, _ = done_job(jobs)  # file says knee / AP / L
    img = put(job, 0, region="knee", view="AP", side="R").json()["image"]
    assert img["confirmed"]["overrides"] == [{"field": "side", "file_value": "L", "user_value": "R"}]
    assert img["confirmed"]["region_source"] == "file_confirmed" and img["highlight"]["source"]["side"] == "user"
    assert all(b["id"].endswith("_right") for b in img["highlight"]["bones"])
    img = put(job, 0, region="knee", view="AP", side="L").json()["image"]
    assert img["confirmed"]["revision"] == 2 and img["confirmed"]["overrides"] == []
    log = json.loads((d / "intake.json").read_text())["confirmations"]
    assert [(e["n"], e["revision"], e["side"]) for e in log] == [(0, 1, "R"), (0, 2, "L")]
    assert log[0]["overrides"] == [{"field": "side", "file_value": "L", "user_value": "R"}]
    assert all(e["at"].endswith("Z") for e in log)


def test_e4_side_conflict_is_logged_with_both_tags(jobs):
    job, d, m = done_job(jobs, view="LAT", image_laterality="L", laterality="R")
    p = m["images"][0]["prefill"]
    assert p["side"] is None and p["needs_confirmation"] and p["conflict"] == {
        "side": {"ImageLaterality": "L", "Laterality": "R"}}
    img = put(job, 0, region="knee", view="LAT", side="R").json()["image"]
    assert img["confirmed"]["overrides"] == []  # the file gave no single side to override
    entry = json.loads((d / "intake.json").read_text())["confirmations"][0]
    assert entry["conflict"] == {"side": {"ImageLaterality": "L", "Laterality": "R"}} and entry["side"] == "R"


def test_region_chosen_by_user(jobs):
    job, _, _ = done_job(jobs, body_part=None)
    c = put(job, 0, region="ankle", view="AP", side="L").json()["image"]["confirmed"]
    assert c["region_source"] == "user"


def test_f1_elbow_note_key_and_warning(jobs):
    job, _, _ = done_job(jobs, body_part="ELBOW")
    img = put(job, 0, region="elbow", view="AP", side="R").json()["image"]
    assert img["highlight"]["partial"] is True and img["highlight"]["note_keys"] == ["elbow_partial"]
    assert "elbow_partial" in codes(img["warnings"])
    img = put(job, 0, region="knee", view="AP", side="R").json()["image"]
    assert "elbow_partial" not in codes(img["warnings"])


def test_highlight_side_matches_confirmed(jobs):
    """B5 [UT] (merge-blocking): for every region x side, a confirmed side only ever highlights that side."""
    job, d, _ = done_job(jobs)
    revision = 0
    for region_id, region in xray_regions.regions().items():
        sided = region["laterality"] == "required"
        for side in (("L", "R", "B") if sided else (None,)):
            r = put(job, 0, region=region_id, view="AP", side=side)
            assert r.status_code == 200, (region_id, side, r.text)
            revision += 1
            h = r.json()["image"]["highlight"]
            ids = [b["id"] for b in h["bones"]]
            assert ids, (region_id, side)
            assert h["side"] == side and h["region_id"] == region_id
            left = [i for i in ids if i.endswith("_left")]
            right = [i for i in ids if i.endswith("_right")]
            if side == "L":
                assert left and not right, (region_id, ids)
            elif side == "R":
                assert right and not left, (region_id, ids)
            elif side == "B":
                assert left and right, (region_id, ids)
    assert json.loads((d / "result" / "manifest.json").read_text())["images"][0]["confirmed"]["revision"] == revision


# ------------------------------------------------------------------ refusals with codes (E5, E8, E11, other files)
def _zip(members: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    return buf.getvalue()


@pytest.mark.parametrize("kind", ["dx", "png"])
def test_e11_multi_image_zip_is_rejected_before_any_job(jobs, tmp_path, kind):
    data = synth.write_zip(tmp_path / "three.zip", 3, kind).read_bytes()
    job, r = upload("xrays.zip", data)
    assert r.status_code == 422
    assert r.json() == {"detail": xray_result.ONE_AT_A_TIME_MESSAGE, "message": xray_result.ONE_AT_A_TIME_MESSAGE,
                        "error_code": "xray_one_at_a_time"}
    assert not (jobs / job).exists()  # nothing processed, nothing kept
    assert client().post(f"/api/jobs/{job}/start").status_code == 404


@pytest.mark.parametrize("other", ["README.txt", "viewer/setup.exe"])
def test_zip_with_xray_and_other_files_is_rejected_with_the_product_copy(jobs, tmp_path, other):
    dx = synth.write_dx(tmp_path / "x.dcm", rows=64, columns=52).read_bytes()
    job, r = upload("xray.zip", _zip({"x.dcm": dx, other: b"notes"}))
    assert r.status_code == 422
    assert r.json()["error_code"] == "xray_zip_other_files"
    assert r.json()["detail"] == ("This ZIP contains other files. Please upload just the X-ray image file "
                                  "(.dcm, .png or .jpg).")
    assert not (jobs / job).exists()


def test_zip_with_one_xray_and_os_junk_still_works(jobs, tmp_path):
    dx = synth.write_dx(tmp_path / "x.dcm", rows=64, columns=52).read_bytes()
    job, r = upload("xray.zip", _zip({"x.dcm": dx, "__MACOSX/._x.dcm": b"\0" * 8, ".DS_Store": b"\0" * 8}))
    assert r.status_code == 200 and r.json()["kind"] == "xray"


def test_other_files_backstop_in_the_worker(jobs, tmp_path):
    """If start is called without the series check, the worker refuses with the same copy and code."""
    dx = synth.write_dx(tmp_path / "x.dcm", rows=64, columns=52).read_bytes()
    job, d = run_job(jobs, lambda p: p.write_bytes(_zip({"x.dcm": dx, "README.txt": b"n"})), name="upload.zip")
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused"
    assert st["error_code"] == "xray_zip_other_files" and st["error"] == xray_result.ZIP_OTHER_FILES_MESSAGE
    assert not list(d.glob("upload.*")) and st["upload_deleted"] is True


def test_ct_zip_is_not_called_an_xray_zip(jobs, tmp_path):
    from test_ctapp_modality import _write_series, _zip_dir

    vol = (np.full((6, 16, 16), 1024) + np.arange(16)).astype(np.uint16)
    _write_series(tmp_path / "ct", vol, mod="CT")
    (tmp_path / "ct" / "README.txt").write_text("notes")
    job, r = upload("ct.zip", _zip_dir(tmp_path / "ct", tmp_path / "ct.zip").read_bytes())
    assert r.status_code == 200 and r.json()["kind"] != "xray"
    assert (jobs / job).exists()


@pytest.mark.parametrize("writer, name, code", [
    (synth.write_corrupt_png, "upload.png", "xray_unreadable"),  # E8
    (lambda p: p.write_bytes(b"\0" * 128 + b"DICM" + b"\x01" * 40), "upload.dcm", "xray_unreadable"),  # E8
])
def test_e8_undecodable_is_refused_with_a_code(jobs, writer, name, code):
    job, d = run_job(jobs, writer, name=name)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused" and st["error_code"] == code
    assert not (d / "result" / "manifest.json").exists()


def test_e5_ct_slice_in_the_xray_flow_has_a_code(jobs, tmp_path):
    from test_ctapp_xray import write_xray_dicom

    job, d = run_job(jobs, lambda p: write_xray_dicom(p, "CT", phi=False))
    st = json.loads((d / "status.json").read_text())
    assert st["error_class"] == "input_refused" and st["error_code"] == "xray_volume"


def test_error_code_is_additive():
    f = failures.classify_exception(ValueError("Unsupported upload format."), "ab" * 12)
    assert "error_code" not in f.status()  # unchanged for non-X-ray refusals
    f = failures.classify_exception(ValueError(xray_result.ONE_AT_A_TIME_MESSAGE), "ab" * 12)
    assert f.status()["error_code"] == "xray_one_at_a_time" and f.status()["error_class"] == "input_refused"


# ------------------------------------------------------------------ bind host (design section 9.3)
def test_default_bind_is_loopback():
    assert server.bind_host([], env={}) == "127.0.0.1"


def test_bind_host_env_and_flag():
    assert server.bind_host([], env={"CTAPP_HOST": "0.0.0.0"}) == "0.0.0.0"
    assert server.bind_host(["--host", "192.168.1.5"], env={"CTAPP_HOST": "0.0.0.0"}) == "192.168.1.5"


def test_container_binds_all_interfaces_explicitly():
    dockerfile = (ROOT / "deploy" / "ctapp" / "Dockerfile").read_text()
    assert "CTAPP_HOST=0.0.0.0" in dockerfile


def test_main_uses_bind_host(monkeypatch):
    import uvicorn

    seen = {}
    monkeypatch.setattr(uvicorn, "run", lambda app, host, port: seen.update(host=host, port=port))
    monkeypatch.delenv("CTAPP_HOST", raising=False)
    server.main([])
    assert seen["host"] == "127.0.0.1"


# ------------------------------------------------------------------ web fixtures vs the real writer
def test_real_writer_matches_the_scaffold_knee_fixtures():
    """The scaffold's hand-built knee fixtures and the real server writer agree on every field the viewer reads."""
    from scripts.make_xray_web_fixtures import intake_record, real_manifest

    from emgmirror.ctapp import intake

    fixtures = ROOT / "web" / "ct-viewer" / "tests" / "fixtures" / "xray"
    want = json.loads((fixtures / "knee_ap.json").read_text(encoding="utf-8"))
    got = real_manifest(intake_record(warnings=[intake.XRAY_BURNED_IN_WARNING]),
                        {"region": "knee", "view": "AP", "side": "L"})
    got["images"][0]["confirmed"]["at"] = want["images"][0]["confirmed"]["at"]
    assert {k: v for k, v in got.items() if k != "processing"} == {k: v for k, v in want.items() if k != "processing"}
    conflict = json.loads((fixtures / "knee_lat_side_conflict.json").read_text(encoding="utf-8"))["images"][0]
    real = real_manifest(intake_record(view="LAT", lat="R", orientation=None))["images"][0]
    for key in ("region", "view", "side", "confidence", "needs_confirmation", "conflict", "source", "suggested"):
        assert real["prefill"][key] == conflict["prefill"][key], key
    assert [w["code"] for w in real["warnings"]] == [w["code"] for w in conflict["warnings"]]


# ------------------------------------------------------------------ synthetic generator
def test_make_synthetic_xray_cli(tmp_path, capsys):
    assert synth.main([str(tmp_path), "dx", "--frames", "3", "--demographics", "--orientation", "A,F",
                       "--burned-in", "missing", "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    import pydicom

    ds = pydicom.dcmread(out["files"][0])
    assert ds.NumberOfFrames == 3 and ds.PatientName == "TEST^SYNTHETIC" and ds.PatientSex == "F"
    assert list(ds.PatientOrientation) == ["A", "F"] and "BurnedInAnnotation" not in ds
    for kind in ("png", "jpeg", "corrupt-png", "zip"):
        assert synth.main([str(tmp_path), kind]) == 0
    first = (tmp_path / "synthetic_dx.dcm").read_bytes()
    synth.main([str(tmp_path), "dx", "--frames", "3", "--demographics", "--orientation", "A,F", "--burned-in", "missing"])
    assert (tmp_path / "synthetic_dx.dcm").read_bytes() == first  # deterministic
