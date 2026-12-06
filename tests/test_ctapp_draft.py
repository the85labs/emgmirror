"""CPU draft bones contract of the upload app (ANN-73).

The segmentation and mesh subprocesses are mocked (``server._run``): these tests cover what the server
publishes, in which order, and that a draft never changes the outcome of the full pass. Synthetic volume,
no patient data.
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

sitk = pytest.importorskip("SimpleITK")
pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import auth, failures, server  # noqa: E402

JOB = "0123456789abcdef01234567"


def _volume() -> "sitk.Image":
    arr = np.full((20, 30, 40), -1000, dtype=np.int16)
    arr[8:-8, 12:-12, 15:-15] = 900  # bone block
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing((0.8, 0.8, 2.0))
    img.SetOrigin((-10.0, 20.0, -30.0))
    return img


@pytest.fixture
def job_dir(tmp_path, monkeypatch):
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    monkeypatch.setattr(server, "JOBS", jobs)
    monkeypatch.setattr(server, "DEVICE", "cpu")
    monkeypatch.setattr(server, "DRAFT", True)
    monkeypatch.setattr(server, "FAST", False)
    d = jobs / JOB
    d.mkdir()
    (d / "upload.nii.gz").write_bytes(b"x")
    (d / "intake.json").write_text(json.dumps({"adapter": "synthetic"}), encoding="utf-8")
    server._status(d, state="queued", step="received", owner_id=auth.owner_id(auth.DEV_USER))

    def fake_to_nifti(job, d):
        out = d / "ct.nii.gz"
        sitk.WriteImage(_volume(), str(out), True)
        return out

    monkeypatch.setattr(server, "_to_nifti", fake_to_nifti)
    return d


def _status(d: Path) -> dict:
    return json.loads((d / "status.json").read_text())


def _arg(cmd: list[str], flag: str) -> Path:
    return Path(cmd[cmd.index(flag) + 1])


def _fake_segmentation(cmd: list[str]) -> None:
    seg = _arg(cmd, "--out")
    seg.mkdir(parents=True, exist_ok=True)
    ct = sitk.ReadImage(str(_arg(cmd, "--input")))
    labels = sitk.Cast(ct > 500, sitk.sitkUInt8)
    labels.CopyInformation(ct)
    sitk.WriteImage(labels, str(seg / "labels.nii.gz"), True)
    (seg / "labels.json").write_text(json.dumps({"labels": [{"id": 1, "name": "femur_left"}], "qc": {}}))
    (seg / "provenance.json").write_text(json.dumps({"plan": {"base": "total"}, "models": []}))


def _fake_mesh(cmd: list[str], glb: str) -> None:
    res = Path(cmd[-2])  # [python, -c, code, labels_mesh, out_dir, labels.json]
    res.mkdir(parents=True, exist_ok=True)
    (res / "manifest.json").write_text(json.dumps({
        "version": 1, "units": "m", "axes": "glTF", "lps_to_gltf": np.eye(4).tolist(),
        "structures": [{"id": 1, "name": "femur_left", "rgb": [240, 230, 210], "files": {}}],
        "combined": {"web": glb},
    }))


class Pipeline:
    """A fake ``server._run`` recording every call and the state a polling viewer would see at each one."""

    def __init__(self, fail: dict | None = None):
        self.calls: list[dict] = []
        self.fail = fail or {}  # call kind -> exception to raise

    def __call__(self, cmd, job, d, ok_if=None, env=None):
        draft = str(d / "seg_draft") in cmd or str(d / "result" / server.DRAFT_DIR) in cmd
        kind = ("draft_" if draft else "") + ("seg" if "emgmirror.ctseg" in cmd else "mesh")
        self.calls.append({"kind": kind, "cmd": cmd, "ok_if": ok_if, "env": env, "status": _status(d),
                           "result": sorted(str(p.relative_to(d / "result")) for p in (d / "result").rglob("*"))})
        if kind in self.fail:
            raise self.fail[kind]
        if kind.endswith("seg"):
            _fake_segmentation(cmd)
        else:
            _fake_mesh(cmd, "draft_web.glb" if draft else "combined_web.glb")

    @property
    def kinds(self) -> list[str]:
        return [c["kind"] for c in self.calls]

    def call(self, kind: str) -> dict:
        return next(c for c in self.calls if c["kind"] == kind)


def test_draft_is_published_before_the_full_pass(job_dir, monkeypatch):
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)

    assert p.kinds == ["draft_seg", "draft_mesh", "seg", "mesh"]
    seg_cmd = p.call("draft_seg")["cmd"]
    assert seg_cmd[seg_cmd.index("--profile") + 1] == "standard" and "--fast" in seg_cmd
    assert seg_cmd[seg_cmd.index("--device") + 1] == "cpu"
    assert _arg(seg_cmd, "--out") == job_dir / "seg_draft"
    # draft: only the 3 mm base model, no full-resolution region subtasks or MOOSE
    assert seg_cmd[seg_cmd.index("--tasks") + 1] == "" and "--no-moose" in seg_cmd
    # the draft mesher has its own ok_if, which can never satisfy the final mesher's
    draft_ok = p.call("draft_mesh")["ok_if"]
    assert draft_ok == job_dir / "result" / "draft" / "manifest.json"
    assert p.call("mesh")["ok_if"] == job_dir / "result" / "manifest.json" != draft_ok

    # what a polling viewer sees while the full pass runs: the draft, and no final manifest
    full = p.call("seg")
    assert full["status"]["draft"]["ready"] is True
    assert full["status"]["draft"]["file"] == "draft/manifest.json"
    assert full["status"]["draft"]["url"] == f"/results/{JOB}/draft/"
    assert full["status"]["draft"]["seconds"] >= 0
    assert full["status"]["state"] == "running"
    assert "draft/manifest.json" in full["result"] and "manifest.json" not in full["result"]
    final_cmd = full["cmd"]
    assert "--fast" not in final_cmd and final_cmd[final_cmd.index("--profile") + 1] == server.SEGMENTATION_PROFILE

    draft = json.loads((job_dir / "result" / "draft" / "manifest.json").read_text())
    assert draft["stage"] == "draft"
    assert draft["draft"] == {"resolution_mm": 3, "source": "totalsegmentator:total-fast"}
    assert draft["combined"] == {"web": "draft_web.glb"} and draft["version"] == 1

    st = _status(job_dir)
    assert st["state"] == "done" and st["draft"]["ready"] is True
    assert not (job_dir / "seg_draft").exists()
    client = TestClient(server.app)
    assert client.get(f"/results/{JOB}/draft/manifest.json").json()["stage"] == "draft"
    assert client.get(f"/api/jobs/{JOB}").json()["draft"]["ready"] is True


def test_draft_meshes_bones_only(job_dir, monkeypatch):
    """The draft is a bone model: organ labels are removed before draft meshing, never from the full pass."""
    from emgmirror.ctseg import ontology

    femur, spleen = ontology.label("femur_left").id, ontology.label("spleen").id
    seen = {}

    def fake_run(cmd, job, d, ok_if=None, env=None):
        if "emgmirror.ctseg" in cmd:
            seg = _arg(cmd, "--out")
            seg.mkdir(parents=True, exist_ok=True)
            ct = sitk.ReadImage(str(_arg(cmd, "--input")))
            arr = np.zeros(sitk.GetArrayViewFromImage(ct).shape, np.uint8)
            arr[8:12], arr[12:14] = femur, spleen
            lab = sitk.GetImageFromArray(arr)
            lab.CopyInformation(ct)
            sitk.WriteImage(lab, str(seg / "labels.nii.gz"), True)
            (seg / "labels.json").write_text(json.dumps({"labels": [{"id": femur, "name": "femur_left"},
                                                                    {"id": spleen, "name": "spleen"}], "qc": {}}))
            (seg / "provenance.json").write_text(json.dumps({"plan": {}, "models": []}))
            return
        key = "draft" if str(d / "result" / "draft") in cmd else "final"
        seen[key] = (set(np.unique(sitk.GetArrayFromImage(sitk.ReadImage(cmd[3]))).tolist()) - {0},
                     [lab["name"] for lab in json.loads(Path(cmd[5]).read_text())["labels"]])
        _fake_mesh(cmd, "x.glb")

    monkeypatch.setattr(server, "_run", fake_run)
    server._process(JOB)
    assert _status(job_dir)["draft"]["ready"] is True
    assert seen["draft"] == ({femur}, ["femur_left"])
    assert seen["final"] == ({femur, spleen}, ["femur_left", "spleen"])


def test_final_manifest_is_unchanged_by_the_draft(job_dir, monkeypatch):
    def final_manifest(draft: bool) -> dict:
        monkeypatch.setattr(server, "DRAFT", draft)
        monkeypatch.setattr(server, "_run", Pipeline())
        for sub in ("result", "seg"):
            shutil.rmtree(job_dir / sub, ignore_errors=True)
        server._process(JOB)
        assert _status(job_dir)["state"] == "done"
        return json.loads((job_dir / "result" / "manifest.json").read_text())

    without, with_draft = final_manifest(False), final_manifest(True)
    assert with_draft == without
    assert with_draft["stage"] == "complete" and "draft" not in with_draft
    assert with_draft["combined"] == {"web": "combined_web.glb"}


@pytest.mark.parametrize("kind,exc", [
    ("draft_seg", RuntimeError("segmentation crashed")),
    ("draft_seg", failures.out_of_memory()),
    ("draft_mesh", failures.model_unavailable(JOB)),
])
def test_draft_failure_never_fails_the_job(job_dir, monkeypatch, kind, exc):
    p = Pipeline(fail={kind: exc})
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)

    assert p.kinds[-2:] == ["seg", "mesh"]  # the full pass ran
    st = _status(job_dir)
    assert st["state"] == "done" and "error" not in st and "error_class" not in st
    assert st["draft"] == {"ready": False, "error_class": failures.classify_exception(exc, JOB).error_class}
    assert p.call("seg")["status"]["draft"]["ready"] is False
    assert not (job_dir / "result" / "draft").exists()  # no half-written draft is served
    assert (job_dir / "result" / "manifest.json").exists()


def test_final_failure_is_classified_as_before(job_dir, monkeypatch):
    """A failed full pass reports its own class, after a successful draft."""
    p = Pipeline(fail={"seg": failures.out_of_memory()})
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    st = _status(job_dir)
    assert st["state"] == "failed" and st["error_class"] == "out_of_memory" and st["retryable"] is True
    assert st["draft"]["ready"] is True


def test_final_mesh_failure_is_not_masked_by_the_draft(job_dir, monkeypatch):
    p = Pipeline(fail={"mesh": RuntimeError("mesh failed")})
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert not p.call("mesh")["ok_if"].exists()
    st = _status(job_dir)
    assert st["state"] == "failed" and st["error_class"] == "internal"
    assert not (job_dir / "result" / "manifest.json").exists()


def test_draft_log_never_decides_the_final_class(job_dir, monkeypatch):
    """The draft's engine output is moved to log_draft.txt, so the final pass is classified from its own log."""
    def run(cmd, stdout, stderr, timeout, env):
        if "--fast" in cmd:  # the draft dies with a model error ...
            stdout.write("ModuleNotFoundError: No module named 'totalsegmentator'\n")
            return SimpleNamespace(returncode=1)
        if "emgmirror.ctseg" in cmd:  # ... the full pass with a short, unrecognised error
            stdout.write("KeyError: 'spacing'\n")
            return SimpleNamespace(returncode=1)
        raise AssertionError("no mesher runs here")

    monkeypatch.setattr(server.subprocess, "run", run)
    server._process(JOB)
    st = _status(job_dir)
    assert st["draft"] == {"ready": False, "error_class": "model_unavailable"}
    assert st["state"] == "failed" and st["error_class"] == "internal"
    assert "No module named" in (job_dir / "log_draft.txt").read_text()
    assert "No module named" not in (job_dir / "log.txt").read_text()


@pytest.mark.parametrize("setting", [{"DEVICE": "gpu"}, {"DRAFT": False}, {"FAST": True}])
def test_draft_is_skipped(job_dir, monkeypatch, setting):
    for k, v in setting.items():
        monkeypatch.setattr(server, k, v)
    p = Pipeline()
    monkeypatch.setattr(server, "_run", p)
    server._process(JOB)
    assert p.kinds == ["seg", "mesh"]
    st = _status(job_dir)
    assert st["state"] == "done" and "draft" not in st
    assert not (job_dir / "result" / "draft").exists()


@pytest.mark.parametrize("env,expected", [({}, "True cpu"), ({"CTAPP_DRAFT": "0"}, "False cpu"),
                                          ({"CTAPP_DEVICE": "gpu"}, "False gpu")])
def test_draft_env_switch(tmp_path, env, expected):
    """CTAPP_DRAFT defaults to on for CPU; "0" disables it; a GPU install never drafts."""
    import subprocess
    import sys

    base = {k: v for k, v in os.environ.items() if k not in ("CTAPP_DRAFT", "CTAPP_DEVICE", "CTAPP_FAST")}
    out = subprocess.run(
        [sys.executable, "-c", "from emgmirror.ctapp import server as s; print(s._draft_enabled(), s.DEVICE)"],
        env={**base, "CTAPP_DATA": str(tmp_path), **env}, capture_output=True, text=True, check=True)
    assert out.stdout.strip() == expected


def test_retry_clears_the_draft(job_dir, monkeypatch):
    monkeypatch.setattr(server, "work", SimpleNamespace(put=lambda j: None, qsize=lambda: 0))
    (job_dir / "seg_draft").mkdir()
    (job_dir / "result" / "draft").mkdir(parents=True)
    server._status(job_dir, state="failed", error="x", error_class="internal", retryable=True,
                   draft={"ready": True, "file": "draft/manifest.json"})
    assert TestClient(server.app).post(f"/api/jobs/{JOB}/retry").status_code == 200
    st = _status(job_dir)
    assert "draft" not in st and not (job_dir / "seg_draft").exists() and not (job_dir / "result").exists()
