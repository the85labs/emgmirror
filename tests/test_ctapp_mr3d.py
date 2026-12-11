"""MR 3D reconstruction in the upload app (ANN-84).

Segmentation and meshing subprocesses are mocked (``server._run``, as in test_ctapp_draft.py): these tests cover the
routing (volumetric MR -> total_mr + mesh; thick-slice -> volume only), the volume-only fallback with a classified
notice when MR segmentation is unavailable or fails, and that MR manifests carry no HU wording. Synthetic data only.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path

import numpy as np
import pytest

sitk = pytest.importorskip("SimpleITK")
pytest.importorskip("fastapi")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import auth, failures, modality, server  # noqa: E402

JOB = "fedcba9876543210fedcba98"
HU = re.compile(r"\bHU\b|Hounsfield")
# the engine's MR scan warning: CT-only wording that must not reach an MR manifest
ENGINE_MR_WARNING = "MR scan: routed to total_mr; HU-based checks (mean HU, metal) are not applied"


def _mr(nz: int, spacing) -> "sitk.Image":
    rng = np.random.default_rng(0)
    arr = np.zeros((nz, 24, 24), np.int16)
    arr[:, 4:-4, 4:-4] = rng.integers(200, 1200, size=(nz, 16, 16))
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing(spacing)
    return img


@pytest.fixture
def mr_job(tmp_path, monkeypatch):
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    monkeypatch.setattr(server, "JOBS", jobs)
    monkeypatch.setattr(server, "DEVICE", "cpu")
    monkeypatch.setattr(server, "DRAFT", True)
    monkeypatch.setattr(server, "FAST", False)
    monkeypatch.delenv("CTAPP_MR_SEGMENTATION", raising=False)
    monkeypatch.setattr(modality, "segmentation_engine_available", lambda: True)

    def make(nz=60, spacing=(1.0, 1.0, 1.0)):
        d = jobs / JOB
        d.mkdir()
        img = _mr(nz, spacing)
        sitk.WriteImage(img, str(d / "upload.nii.gz"), True)
        server._status(d, state="queued", step="received", modality_hint="MR",
                       owner_id=auth.owner_id(auth.DEV_USER))
        return d

    return make


def _status(d: Path) -> dict:
    return json.loads((d / "status.json").read_text())


def _arg(cmd, flag):
    return Path(cmd[cmd.index(flag) + 1])


class Pipeline:
    """Fake ``server._run``: records calls and what a polling viewer would see at each one."""

    def __init__(self, fail: dict | None = None):
        self.calls: list[dict] = []
        self.fail = fail or {}

    def __call__(self, cmd, job, d, ok_if=None, env=None):
        draft = str(d / "seg_draft") in cmd or str(d / "result" / server.DRAFT_DIR) in cmd
        kind = ("draft_" if draft else "") + ("seg" if "emgmirror.ctseg" in cmd else "mesh")
        res = d / "result"
        self.calls.append({"kind": kind, "cmd": cmd, "status": _status(d),
                           "result": sorted(str(p.relative_to(res)) for p in res.rglob("*")) if res.exists() else []})
        if kind in self.fail:
            raise self.fail[kind]
        if kind.endswith("seg"):
            seg = _arg(cmd, "--out")
            seg.mkdir(parents=True, exist_ok=True)
            ref = sitk.ReadImage(str(_arg(cmd, "--input")))
            lab = sitk.Cast(ref > 600, sitk.sitkUInt8)
            lab.CopyInformation(ref)
            sitk.WriteImage(lab, str(seg / "labels.nii.gz"), True)
            (seg / "labels.json").write_text(json.dumps({"labels": [{"id": 90, "name": "brain"}],
                                                         "qc": {"warnings": [ENGINE_MR_WARNING]}}))
            (seg / "provenance.json").write_text(json.dumps({
                "plan": {"base": "totalsegmentator:total_mr", "subtasks": [], "moose": []},
                "models": [{"source": "totalsegmentator:total_mr", "status": "ok", "seconds": 1.0},
                           {"source": "totalsegmentator:body_mr", "status": "ok", "seconds": 1.0}]}))
        else:
            out = Path(cmd[-2])
            out.mkdir(parents=True, exist_ok=True)
            (out / "combined_web.glb").write_bytes(b"glb")
            (out / "manifest.json").write_text(json.dumps({
                "version": 1, "units": "m", "axes": "glTF", "lps_to_gltf": np.eye(4).tolist(),
                "structures": [{"id": 90, "name": "brain", "display": "Brain", "rgb": [250, 250, 225], "files": {}}],
                "combined": {"web": "combined_web.glb"}}))

    @property
    def kinds(self):
        return [c["kind"] for c in self.calls]

    def call(self, kind):
        return next(c for c in self.calls if c["kind"] == kind)


def test_volumetric_mr_is_segmented_with_total_mr_and_meshed(mr_job, monkeypatch):
    d = mr_job()
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)

    assert p.kinds == ["draft_seg", "draft_mesh", "seg", "mesh"]
    seg = p.call("seg")["cmd"]
    assert seg[seg.index("--modality") + 1] == "mr"
    assert seg[seg.index("--profile") + 1] == "minimal" and "--no-moose" in seg and "--fast" not in seg
    draft = p.call("draft_seg")["cmd"]
    assert draft[draft.index("--modality") + 1] == "mr" and "--fast" in draft
    assert draft[draft.index("--profile") + 1] == "minimal" and draft[draft.index("--tasks") + 1] == ""
    # the preview volume was published first, and it announces a 3D model
    first = p.calls[0]
    assert first["status"]["preview"]["ready"] is True and "preview.json" in first["result"]
    assert "manifest.json" not in first["result"]
    preview = json.loads((d / "result" / "preview.json").read_text())
    assert preview["modality"] == "MR" and preview["model_planned"] is True

    st = _status(d)
    assert st["state"] == "done" and st["mr_model"] == {"built": True, "structures": 1}
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["modality"] == "MR" and m["kind"] == "model" and m["stage"] == "complete"
    assert m["combined"] == {"web": "combined_web.glb"} and m["structures"][0]["name"] == "brain"
    assert m["volumes"]["ct"] == "ct.nii.gz" and m["volumes"]["labels"] == "labels.nii.gz"
    assert m["classification"]["classification"] == "volumetric"
    assert m["display_window_hints"]["width"] > 0
    assert m["processing"]["profile"] == "minimal"
    assert {s["source"] for s in m["processing"]["segmentation_models"]} == {
        "totalsegmentator:total_mr", "totalsegmentator:body_mr"}
    assert all(s["licence"] == "Apache-2.0" for s in m["processing"]["segmentation_models"])
    assert m["study"]["series_description"] == "Uploaded MR"
    draft_m = json.loads((d / "result" / "draft" / "manifest.json").read_text())
    assert draft_m["modality"] == "MR" and draft_m["draft"]["source"] == "totalsegmentator:total_mr-fast"


def test_mr_manifests_carry_no_hu_wording(mr_job, monkeypatch):
    d = mr_job()
    monkeypatch.setattr(server, "_run", Pipeline())
    server._process(JOB)
    for f in ("manifest.json", "preview.json", "draft/manifest.json"):
        text = (d / "result" / f).read_text()
        assert not HU.search(text), (f, HU.findall(text))
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["intensity_units"] == modality.MR_INTENSITY_UNITS
    assert ENGINE_MR_WARNING not in m["processing"]["warnings"]


def test_thick_slice_mr_stays_volume_only_without_segmentation(mr_job, monkeypatch):
    d = mr_job(nz=20, spacing=(0.5, 0.5, 5.0))
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert p.calls == []
    st = _status(d)
    assert st["state"] == "done" and "mr_model" not in st
    assert json.loads((d / "result" / "preview.json").read_text())["model_planned"] is False
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["kind"] == "volume_only" and m["modality"] == "MR" and m["structures"] == []
    assert m["warnings"] == [modality.LIMITED_3D_WARNING]
    assert not HU.search(json.dumps(m))


@pytest.mark.parametrize("kind,exc,error_class,notice", [
    ("seg", RuntimeError("segmentation crashed"), "internal", modality.MR_NOTICE_FAILED),
    ("seg", failures.model_unavailable(JOB), "model_unavailable", modality.MR_NOTICE_UNAVAILABLE),
    ("seg", failures.out_of_memory(), "out_of_memory", modality.MR_NOTICE_FAILED),
    ("mesh", failures.internal(JOB), "internal", modality.MR_NOTICE_FAILED),
])
def test_mr_segmentation_failure_finishes_volume_only_with_notice(mr_job, monkeypatch, kind, exc, error_class, notice):
    d = mr_job()
    p = Pipeline(fail={kind: exc})
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)

    st = _status(d)
    assert st["state"] == "done" and "error" not in st and "error_class" not in st
    assert st["mr_model"]["built"] is False and st["mr_model"]["error_class"] == error_class
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["kind"] == "volume_only" and m["modality"] == "MR" and m["structures"] == []
    assert m["warnings"] == [notice]
    assert m["processing"]["mr_model"]["error_class"] == error_class
    assert m["processing"]["segmentation"] == ("unavailable" if error_class == "model_unavailable" else "failed")
    assert (d / "result" / "ct.nii.gz").is_file() and (d / "result" / "ct_render.nii.gz").is_file()
    # nothing of the unfinished model pass is served
    assert not (d / "result" / "draft").exists() and not (d / "result" / "combined_web.glb").exists()
    assert not (d / "seg").exists()
    assert not HU.search(json.dumps(m))


def test_mr_engine_not_installed_is_volume_only_with_notice_and_no_subprocess(mr_job, monkeypatch):
    monkeypatch.setattr(modality, "segmentation_engine_available", lambda: False)
    d = mr_job()
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert p.calls == []
    assert json.loads((d / "result" / "preview.json").read_text())["model_planned"] is False
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["kind"] == "volume_only" and m["warnings"] == [modality.MR_NOTICE_UNAVAILABLE]
    assert _status(d)["mr_model"] == {"built": False, "status": "unavailable", "error_class": "model_unavailable"}


def test_mr_segmentation_switch_off(mr_job, monkeypatch):
    monkeypatch.setenv("CTAPP_MR_SEGMENTATION", "0")
    d = mr_job()
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert p.calls == []
    m = json.loads((d / "result" / "manifest.json").read_text())
    assert m["kind"] == "volume_only" and m["warnings"] == []
    assert m["processing"]["mr_model"]["status"] == "disabled"


def test_mr_draft_failure_never_stops_the_mr_model(mr_job, monkeypatch):
    d = mr_job()
    p = Pipeline(fail={"draft_seg": RuntimeError("draft crashed")})
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert p.kinds == ["draft_seg", "seg", "mesh"]
    st = _status(d)
    assert st["state"] == "done" and st["mr_model"]["built"] is True and st["draft"]["ready"] is False


def test_ct_command_line_is_unchanged():
    cmd = server._segmentation_cmd(Path("/x/ct.nii.gz"), Path("/x/seg"), "CT")
    assert "--modality" not in cmd and cmd[cmd.index("--profile") + 1] == server.SEGMENTATION_PROFILE
