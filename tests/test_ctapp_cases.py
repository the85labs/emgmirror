"""Case library (ANN-82, DW-1): ``GET /api/cases``, ``PATCH /api/cases/{job}``, ``summary.json`` and thumbnails.

Synthetic data only. Jobs go through the real upload routes and worker (segmentation and meshing mocked, as in
``test_ctapp_delete``) in production (proxy header) mode, so owner isolation is exercised as deployed.
"""
from __future__ import annotations

import io
import json
import statistics
import time
from pathlib import Path

import numpy as np
import pytest

sitk = pytest.importorskip("SimpleITK")
pytest.importorskip("fastapi")
from PIL import Image  # noqa: E402

from emgmirror.ctapp import audit, auth, cases, server  # noqa: E402
from ctapp_helpers import ALICE, BOB  # noqa: E402
from test_ctapp_delete import (  # noqa: E402,F401  (fixtures: a fresh data root in proxy mode, the client)
    _assert_gone, _ct_dicom_zip, _delete, _fake_pipeline, _result_urls, _start, _upload, _xray_dicom_bytes, client,
    data,
)


def _cases(client, headers=ALICE) -> list[dict]:
    r = client.get("/api/cases", headers=headers)
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    return r.json()["cases"]


def _one(client, job, headers=ALICE) -> dict:
    found = [c for c in _cases(client, headers) if c["job"] == job]
    assert len(found) == 1
    return found[0]


def _assert_thumbnail(client, case: dict, d: Path) -> Image.Image:
    assert case["thumbnail"] == f"/results/{case['job']}/thumb.png"
    f = d / "result" / "thumb.png"
    raw = f.read_bytes()
    assert len(raw) <= cases.THUMB_MAX_BYTES, len(raw)
    im = Image.open(io.BytesIO(raw))
    assert im.format == "PNG" and im.mode == "L" and max(im.size) <= cases.THUMB_MAX_PX
    assert not im.info.get("text") and not any(k in im.info for k in ("Comment", "Description", "Title")), im.info
    r = client.get(case["thumbnail"], headers=ALICE)
    assert r.status_code == 200 and r.content == raw and r.headers["cache-control"] == "private, no-cache"
    assert np.asarray(im).std() > 5, "the thumbnail shows something, not a blank square"
    return im


def _ct_pipeline_with_regions(cmd, job, d, ok_if=None, env=None):
    _fake_pipeline(cmd, job, d, ok_if, env)
    if "emgmirror.ctseg" in cmd:  # the segmentation's region QC: what the library shows as the CT's regions
        seg = Path(cmd[cmd.index("--out") + 1])
        doc = json.loads((seg / "labels.json").read_text())
        doc["qc"] = {"regions": {"lower_limb": 812.4, "pelvis": 95.0}}
        (seg / "labels.json").write_text(json.dumps(doc))


def _mr_nifti(tmp_path: Path) -> bytes:
    z, y, x = np.mgrid[0:40, 0:32, 0:32]
    vol = (400 + 300 * np.exp(-((x - 16) ** 2 + (y - 16) ** 2 + (z - 20) ** 2) / 120.0)).astype(np.int16)
    img = sitk.GetImageFromArray(vol)
    img.SetSpacing((1.2, 1.2, 1.5))
    f = tmp_path / "mr.nii.gz"
    sitk.WriteImage(img, str(f), True)
    return f.read_bytes()


# ------------------------------------------------------------------ summaries: CT, MR, X-ray (+ thumbnail and delete)
def test_ct_case_summary_thumbnail_and_delete(data, client, tmp_path, monkeypatch):
    monkeypatch.setattr(server, "_run", _ct_pipeline_with_regions)
    job = _upload(client, _ct_dicom_zip(tmp_path), "scan.zip")
    c = _one(client, job)
    assert c["state"] == "uploading" and c["thumbnail"] is None and c["progress"] < 0.1
    _start(client, job)
    assert _one(client, job)["state"] == "queued"
    server._process(job)
    d = data / "jobs" / job
    c = _one(client, job)
    assert c["modality"] == "CT" and c["kind"] == "mesh" and c["state"] == "done" and c["step"] == "done"
    assert c["progress"] == 1.0 and c["shared"] is False and c["label"] is None and c["last_view"] is None
    assert c["regions"] == ["Lower limb", "Pelvis"] and c["region"] == "Lower limb, Pelvis"
    assert c["region_source"] == "detected"
    assert "owner_id" not in c and "created_ts" not in c
    assert c["created"].endswith("+00:00")
    _assert_thumbnail(client, c, d)
    # a label and the last view survive in the job folder ...
    r = client.patch(f"/api/cases/{job}", json={"label": "  knee   follow-up ", "last_view": "slices"}, headers=ALICE)
    assert r.status_code == 200, r.text
    assert r.json()["label"] == "knee follow-up" and r.json()["last_view"] == "slices"
    assert _one(client, job)["label"] == "knee follow-up"
    # ... and go with it: nothing under the data root names the job afterwards (ANN-30 AC 8)
    urls = _result_urls(job, d)
    assert f"/results/{job}/thumb.png" in urls
    assert (d / "summary.json").is_file() and (d / "case.json").is_file()
    _delete(client, job)
    _assert_gone(client, data, job, urls)
    assert _cases(client) == []
    assert client.patch(f"/api/cases/{job}", json={"label": "x"}, headers=ALICE).status_code == 404


def test_mr_case_summary_is_volume_only_with_a_thumbnail(data, client, tmp_path):
    job = _upload(client, _mr_nifti(tmp_path), "mr.nii.gz", modality="MR")
    assert _one(client, job)["modality"] == "MR"  # the user's choice, before intake
    _start(client, job)
    server._process(job)
    c = _one(client, job)
    assert c["modality"] == "MR" and c["kind"] == "volume_only" and c["state"] == "done"
    assert c["region"] is None and c["regions"] == []
    _assert_thumbnail(client, c, data / "jobs" / job)
    urls = _result_urls(job, data / "jobs" / job)
    _delete(client, job)
    _assert_gone(client, data, job, urls)


def test_xray_case_summary_region_follows_the_confirm(data, client, tmp_path):
    job = _upload(client, _xray_dicom_bytes(tmp_path), "image.dcm")
    _start(client, job)
    server._process(job)
    d = data / "jobs" / job
    c = _one(client, job)
    assert c["modality"] == "XR" and c["kind"] == "xray_2d" and c["state"] == "done"
    assert c["region_source"] in (None, "file")  # before the confirm: at most what the file's tags suggest
    im = _assert_thumbnail(client, c, d)
    src = Image.open(d / "result" / "xray.png")
    assert abs(im.size[0] / im.size[1] - src.size[0] / src.size[1]) < 0.05  # aspect kept
    r = client.post(f"/api/jobs/{job}/xray/confirm", json={"region": "knee", "view": "AP", "side": "L"}, headers=ALICE)
    assert r.status_code == 200, r.text
    c = _one(client, job)
    assert c["region"] == "Knee, left" and c["region_source"] == "confirmed"
    urls = _result_urls(job, d)
    _delete(client, job)
    _assert_gone(client, data, job, urls)


def test_png_xray_is_xr_before_processing(data, client):
    job = _upload(client, b"\x89PNG\r\n\x1a\n" + b"\0" * 32, "image.png")
    assert _one(client, job)["modality"] == "XR"


def test_failed_job_reports_failure_and_a_retry_clears_the_thumbnail(data, client, tmp_path, monkeypatch):
    def broken(cmd, job, d, ok_if=None, env=None):
        raise RuntimeError("synthetic engine failure")

    monkeypatch.setattr(server, "_run", broken)
    vol = np.full((24, 24, 24), -1000, np.int16)
    vol[6:18, 6:18, 6:18] = 900
    img = sitk.GetImageFromArray(vol)
    sitk.WriteImage(img, str(tmp_path / "v.nii.gz"), True)
    job = _upload(client, (tmp_path / "v.nii.gz").read_bytes(), "v.nii.gz", modality="CT")
    _start(client, job)
    server._process(job)
    c = _one(client, job)
    assert c["state"] == "failed" and c["error_class"] and c["modality"] == "CT"
    assert c["thumbnail"] == f"/results/{job}/thumb.png"  # made with the preview, before the failure
    assert client.post(f"/api/jobs/{job}/retry", headers=ALICE).status_code == 200
    c = _one(client, job)
    assert c["state"] == "queued" and c["thumbnail"] is None and c["error_class"] is None


# ------------------------------------------------------------------ owner isolation and validation
def test_cases_are_per_owner_and_patch_is_owner_only(data, client):
    a = _upload(client, b"x", "image.png")
    b = client.post("/api/jobs", params={"name": "image.png", "consent_at": "2026-12-06T10:00:00Z",
                                         "notice_version": "v1"}, headers=BOB).json()["job"]
    assert [c["job"] for c in _cases(client, ALICE)] == [a]
    assert [c["job"] for c in _cases(client, BOB)] == [b]
    # not signed in
    assert client.get("/api/cases").status_code == 401
    assert client.patch(f"/api/cases/{a}", json={"label": "x"}).status_code == 401
    # someone else's case, and an unknown one: 404, the same answer (ids cannot be probed)
    r = client.patch(f"/api/cases/{a}", json={"label": "taken"}, headers=BOB)
    assert r.status_code == 404
    assert client.patch(f"/api/cases/{'0' * 24}", json={"label": "x"}, headers=BOB).status_code == 404
    assert client.patch("/api/cases/../jobs", json={"label": "x"}, headers=BOB).status_code in (404, 405)
    assert _one(client, a)["label"] is None  # untouched
    assert not (data / "jobs" / a / "case.json").exists()
    denied = [e for e in audit.read(data / "audit.log") if e["action"] == "denied"]
    assert denied and denied[-1]["who"] == auth.owner_id(BOB["X-Auth-Request-Email"])
    # validation
    for body in ({}, {"label": 3}, {"label": "x" * 81}, {"last_view": "3d"}, {"owner_id": "me"}, [1]):
        assert client.patch(f"/api/cases/{a}", json=body, headers=ALICE).status_code == 400, body
    assert client.patch(f"/api/cases/{a}", content=b"{not json", headers=ALICE).status_code == 400
    for view in cases.LAST_VIEWS:
        r = client.patch(f"/api/cases/{a}", json={"last_view": view}, headers=ALICE)
        assert r.status_code == 200 and r.json()["last_view"] == view
    # an empty label clears it
    client.patch(f"/api/cases/{a}", json={"label": "Mrs knee"}, headers=ALICE)
    assert client.patch(f"/api/cases/{a}", json={"label": ""}, headers=ALICE).json()["label"] is None
    updates = [e for e in audit.read(data / "audit.log") if e["action"] == "case-update"]
    assert updates and all(set(e) <= {"time", "who", "job", "action", "status"} for e in updates)
    assert "Mrs knee" not in (data / "audit.log").read_text()


def test_newest_first_and_legacy_jobs_without_a_summary(data, client):
    jobs = [_upload(client, b"x", "image.png") for _ in range(3)]
    for i, job in enumerate(jobs):  # make the creation order explicit
        f = data / "jobs" / job / "status.json"
        st = json.loads(f.read_text())
        st["created"] = 1_700_000_000 + i * 60
        f.write_text(json.dumps(st))
        (data / "jobs" / job / "summary.json").unlink()  # as a job made before ANN-82
    assert [c["job"] for c in _cases(client)] == jobs[::-1]
    assert all((data / "jobs" / j / "summary.json").is_file() for j in jobs)  # built once, on the first listing


# ------------------------------------------------------------------ performance: 200 cases
def _synthetic_job(root: Path, i: int, owner: str) -> None:
    job = f"{i:024x}"
    d = root / job
    (d / "result").mkdir(parents=True)
    kind = ("CT", "MR", "xray")[i % 3]
    st = {"state": "done" if i % 7 else "running", "step": "done" if i % 7 else "segmenting", "kind": kind,
          "created": 1_700_000_000 + i, "updated": 1_700_000_000 + i, "owner_id": owner}
    (d / "status.json").write_text(json.dumps(st))
    # a large manifest the listing must never read
    (d / "result" / "manifest.json").write_text(json.dumps({"kind": "mesh", "pad": "x" * 200_000}))
    cases.refresh(d, deep=True)


def test_listing_200_cases_is_fast(data, client):
    owner = auth.owner_id(ALICE["X-Auth-Request-Email"])
    other = auth.owner_id(BOB["X-Auth-Request-Email"])
    for i in range(200):
        _synthetic_job(data / "jobs", i, owner)
    for i in range(200, 240):
        _synthetic_job(data / "jobs", i, other)
    assert len(_cases(client)) == 200  # warm-up
    times = []
    for _ in range(7):
        t0 = time.perf_counter()
        listed = _cases(client)
        times.append(time.perf_counter() - t0)
    median_ms = statistics.median(times) * 1000
    print(f"GET /api/cases with 200 cases: median {median_ms:.1f} ms")
    assert len(listed) == 200 and listed[0]["job"] == f"{199:024x}"
    assert {c["modality"] for c in listed} == {"CT", "MR", "XR"}
    assert median_ms < 50, f"{median_ms:.1f} ms"
