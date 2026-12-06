"""Upload a CT, get a 3D model.

One process: serves the built viewer, accepts one CT upload per job (NIfTI or a zip of DICOM files),
runs the segmentation engine (``emgmirror.ctseg``) and the mesh pipeline (``emgmirror.ctmesh``) in a
single background worker, and serves the result folder the viewer opens. A single X-ray (DICOM CR/DX,
PNG or JPEG) skips segmentation and meshing: it becomes ``result/xray.png`` with a ``kind: "xray_2d"``
manifest, and its original upload is removed once that succeeds (ANN-65). Right after intake the
canonical volume is published with ``result/preview.json`` (job step ``preview_ready``) so the viewer can
show a 3D volume render while segmentation and meshing continue. On CPU (``CTAPP_DEVICE=cpu``, ``CTAPP_DRAFT``
not "0") a coarse 3 mm draft bone model is then published in ``result/draft/`` (status ``draft.ready``) before
the full-quality pass, whose ``result/manifest.json`` supersedes it (ANN-73).

Privacy: the derived NIfTI contains image pixels and physical geometry, not the DICOM headers.
The original upload package is retained and may still contain identifying DICOM tags. Jobs older
than ``CTAPP_RETENTION_HOURS`` (default 24 hours; "off" or 0 disables cleanup) are removed when a later
upload creates a job; there is no periodic cleanup timer. Logs carry job ids only, never file names.
``GET /api/config`` reports that same value to the upload notice, which never hard-codes a period.

Consent (ANN-77): ``POST /api/jobs`` requires ``consent_at`` (ISO 8601) and ``notice_version`` from the notice
the user agreed to, and stores both in the job's ``status.json``; without them it refuses with 400, unless
``CTAPP_DEV=1``.

Research use, not for diagnosis or surgical planning.
"""
from __future__ import annotations

import json
import math
import os
import queue
import secrets
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from emgmirror.ctseg.config import SegConfig

DATA = Path(os.environ.get("CTAPP_DATA", "/tmp/ctapp"))
WEB = Path(os.environ.get("CTAPP_WEB", Path(__file__).resolve().parents[3] / "web" / "ct-viewer" / "dist"))
MAX_UPLOAD = int(os.environ.get("CTAPP_MAX_UPLOAD_MB", "1500")) * 1024 * 1024


def _retention_hours(raw: str | None) -> float | None:
    """``CTAPP_RETENTION_HOURS``: hours after which ``_cleanup`` removes a job; None (cleanup off) for "off" / 0."""
    raw = (raw if raw is not None else "24").strip().lower()
    if raw in {"", "off", "none", "0"}:
        return None
    hours = float(raw)
    return hours if hours > 0 else None


# One value for the cleanup job and the upload notice (``GET /api/config``), so the notice cannot drift from it.
RETENTION_H = _retention_hours(os.environ.get("CTAPP_RETENTION_HOURS"))
FAST = os.environ.get("CTAPP_FAST", "0") == "1"
DEVICE = os.environ.get("CTAPP_DEVICE", "cpu")
SEGMENTATION_PROFILE = os.environ.get("CTAPP_SEGMENTATION_PROFILE", "skeletal")
ENABLE_MOOSE = os.environ.get("CTAPP_ENABLE_MOOSE", "1").lower() not in {"0", "false", "no"}
# ANN-73: on CPU, a coarse bone model (TotalSegmentator ``total`` 3 mm) is published first so the user is not
# left waiting the 30+ minutes a full-resolution CPU run takes. "0" disables it; it never runs on GPU.
DRAFT = os.environ.get("CTAPP_DRAFT", "1").lower() not in {"0", "false", "no"}
DRAFT_DIR = "draft"
DRAFT_MESH_MM = 3.0
DRAFT_INFO = {"resolution_mm": 3, "source": "totalsegmentator:total-fast"}
JOB_ID_CHARS = set("0123456789abcdef")

# Validate the app's fixed pipeline configuration before accepting scans. In skeletal-first mode, a fast
# model or disabled MOOSE would otherwise make the upload appear to succeed while skipping required work.
try:
    SegConfig(build="research", profile=SEGMENTATION_PROFILE, fast=FAST, moose=ENABLE_MOOSE)
except ValueError as exc:
    raise RuntimeError(f"Invalid CTAPP segmentation configuration: {exc}") from exc

JOBS = DATA / "jobs"
JOBS.mkdir(parents=True, exist_ok=True)
work: "queue.Queue[str]" = queue.Queue()
app = FastAPI(title="CT to 3D", docs_url=None, redoc_url=None)

STEPS = ["received", "reading", "preview_ready", "segmenting", "building 3D", "done"]
PREVIEW_FILE = "preview.json"
# Display copy for the 3D volume tab: a total voxel budget (16M int16 voxels ~ 32 MB) with near-isotropic voxels.
# A per-axis cap alone over-shrinks the long axis of whole-body scans (e.g. 512x512x800 at 1 mm became 4 mm slices),
# which shows as banding in the render. RENDER_MAX_DIM stays as a hard per-axis ceiling for WebGL 3D textures.
RENDER_MAX_VOXELS = 16_000_000
RENDER_MAX_DIM = 512
# Display copy for the slice views of large scans (ANN-25): a thin-slice 512x512x1500 int16 CT is ~790 MB
# uncompressed, which the browser would have to download, gunzip and hold as a GPU texture. Scans with an axis
# above this size also get ``ct_preview.nii.gz`` (block-averaged to at most this many voxels per axis) and,
# once segmented, ``labels_preview.nii.gz`` on the same grid. Segmentation and meshing use the full volume.
DISPLAY_MAX_DIM = 512
SERIES_FILE = "series.json"


def _job_dir(job: str) -> Path:
    if len(job) != 24 or not set(job) <= JOB_ID_CHARS:
        raise HTTPException(404, "not found")
    d = JOBS / job
    if not d.is_dir():
        raise HTTPException(404, "not found")
    return d


def _status(d: Path, **kw) -> dict:
    f = d / "status.json"
    st = json.loads(f.read_text()) if f.exists() else {}
    st.update(kw, updated=time.time())
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(st))
    tmp.replace(f)
    return st


def _log(job: str, msg: str) -> None:
    print(f"[ctapp] job={job} {msg}", flush=True)


def _cleanup() -> None:
    if RETENTION_H is None:
        return
    cutoff = time.time() - RETENTION_H * 3600
    for d in JOBS.iterdir():
        try:
            if d.is_dir() and d.stat().st_mtime < cutoff:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


# ------------------------------------------------------------------ conversion
def _to_nifti(job: str, d: Path) -> Path:
    """Resolve the retained upload package to a canonical NIfTI volume."""
    from emgmirror.ctapp.intake import normalize_upload

    up = next(d.glob("upload.*"))
    out = d / "ct.nii.gz"
    st = json.loads((d / "status.json").read_text()) if (d / "status.json").exists() else {}
    normalize_upload(up, d, out, max_expanded_bytes=6 * MAX_UPLOAD, modality_hint=st.get("modality_hint"),
                     selection=st.get("series_selection"))
    return out


def _series_listing(d: Path) -> dict:
    """The upload's loadable series / volumes and the automatic choice (``intake.list_candidates``), cached."""
    from emgmirror.ctapp.intake import list_candidates

    f = d / SERIES_FILE
    if f.exists():
        return json.loads(f.read_text(encoding="utf-8"))
    listing = list_candidates(next(d.glob("upload.*")), d, max_expanded_bytes=6 * MAX_UPLOAD)
    _write_json(f, listing)
    return listing


def _finish_non_ct(job: str, d: Path, volume: Path, t0: float) -> bool:
    """Route by intake modality. Returns True when the job was finished here (MR volume-only);
    False for CT, which continues through segmentation and meshing. X-ray jobs never get here
    (``_finish_xray``)."""
    from emgmirror.ctapp.modality import route_for, write_volume_only_result

    if route_for(d) == "CT":
        return False
    m = write_volume_only_result(job, d, volume)
    if (d / "result" / "ct_preview.nii.gz").exists():  # a large scan: slice views read the display copy
        m["volumes"]["ct_preview"] = "ct_preview.nii.gz"
        _write_json(d / "result" / "manifest.json", m)
    _status(d, state="done", step="done", seconds=round(time.time() - t0))
    _log(job, f"done (volume only) in {time.time() - t0:.0f}s")
    return True


def _finish_xray(job: str, d: Path, t0: float) -> None:
    """Finish an X-ray job (ANN-65): write the ``xray_2d`` manifest next to ``result/xray.png``, then remove the
    original upload and its extracted copy, which may hold identifying DICOM tags or image metadata. Only the
    display PNG and the allowlisted ``intake.json`` stay. A failed X-ray job keeps its upload for retry, under
    the usual retention policy."""
    from emgmirror.ctapp.modality import write_xray_result

    write_xray_result(job, d)
    for up in d.glob("upload.*"):
        up.unlink(missing_ok=True)
    shutil.rmtree(d / "input_package", ignore_errors=True)
    for stale in ("input_package.json", SERIES_FILE):
        (d / stale).unlink(missing_ok=True)
    _status(d, state="done", step="done", seconds=round(time.time() - t0))
    _log(job, f"done (x-ray image) in {time.time() - t0:.1f}s")


def _write_json(f: Path, doc: dict) -> None:
    """Write JSON atomically so a viewer polling the result folder never reads half a file."""
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps(doc), encoding="utf-8")
    tmp.replace(f)


def _render_factors(size, spacing, max_voxels: int = RENDER_MAX_VOXELS, max_dim: int = RENDER_MAX_DIM) -> list[int]:
    """Integer block-shrink factors that fit ``max_voxels`` in total and ``max_dim`` per axis while keeping the
    output voxels as close to cubic as integer factors allow (fine axes are shrunk more than coarse ones)."""
    size = [int(n) for n in size]
    spacing = [float(s) for s in spacing]
    extent = math.prod(n * s for n, s in zip(size, spacing))
    target = max(min(spacing), (extent / max_voxels) ** (1 / 3))
    for _ in range(200):
        natural = [max(1, round(target / s)) for s in spacing]
        factors = [max(f, -(-n // max_dim)) for f, n in zip(natural, size)]
        # an axis forced coarser by the per-axis ceiling raises the target for the others, to stay near-isotropic
        # (axes that are natively coarse, e.g. thick slices of a small scan, never trigger this)
        forced = [f * s for f, g, s in zip(factors, natural, spacing) if f > g]
        if forced and max(forced) > target * 1.5:
            factors = [max(f, round(max(forced) / s)) for f, s in zip(factors, spacing)]
        if math.prod(n // f for n, f in zip(size, factors)) <= max_voxels:
            return factors
        target *= 1.05
    return factors


def _render_volume(src: Path, dst: Path, max_voxels: int = RENDER_MAX_VOXELS, max_dim: int = RENDER_MAX_DIM,
                   img=None) -> dict:
    """Block-average the canonical CT into a display copy for the 3D volume render (see ``_render_factors``).

    Display only: segmentation and meshing read the full-resolution volume (the slice views too, unless the
    scan is large enough to get ``ct_preview``, see ``_display_volume``).
    ``BinShrink`` averages whole voxel blocks and keeps the physical extent and orientation.
    ``img`` is the already-loaded ``src`` (saves reading the full volume twice).
    """
    import SimpleITK as sitk

    img = sitk.ReadImage(str(src)) if img is None else img
    factors = _render_factors(img.GetSize(), img.GetSpacing(), max_voxels, max_dim)
    if all(f == 1 for f in factors):
        shutil.copy2(src, dst)
        return {"operation": "none", "resampled": False, "source_grid": _grid(img), "output_grid": _grid(img)}
    out = sitk.BinShrink(img, factors)
    sitk.WriteImage(out, str(dst), True)
    return {"operation": "block-average downsample for 3D volume rendering only", "resampled": True,
            "shrink_factors_xyz": factors, "source_grid": _grid(img), "output_grid": _grid(out)}


def _display_volume(img, dst: Path, max_dim: int | None = None) -> dict | None:
    """Write a slice-view display copy when an axis exceeds ``max_dim`` (default ``DISPLAY_MAX_DIM``) voxels;
    ``None`` when not needed.

    Each such axis is block-averaged by the smallest integer factor that brings it to ``max_dim`` or less
    (``BinShrink``: physical extent and orientation kept; HU are block means). Display only.
    """
    import SimpleITK as sitk

    max_dim = max_dim or DISPLAY_MAX_DIM
    factors = [max(1, -(-int(n) // max_dim)) for n in img.GetSize()]
    if all(f == 1 for f in factors):
        return None
    out = sitk.BinShrink(img, factors)
    sitk.WriteImage(out, str(dst), True)
    return {"operation": "block-average downsample for the slice views only", "resampled": True,
            "max_voxels_per_axis": max_dim, "shrink_factors_xyz": factors,
            "source_grid": _grid(img), "output_grid": _grid(out)}


def _write_preview(job: str, d: Path, ct: Path, t0: float, modality: str = "CT") -> None:
    """Publish the canonical volume as a viewable preview before segmentation starts.

    Writes ``result/ct.nii.gz``, a display-only ``result/ct_render.nii.gz`` and ``result/preview.json``,
    then marks the job ``preview_ready``. The full ``manifest.json`` is only written when meshing succeeds,
    so the mesher's ``ok_if`` check and older viewers are unaffected. A failure here never blocks
    segmentation.
    """
    try:
        import SimpleITK as sitk

        res = d / "result"
        res.mkdir(exist_ok=True)
        shutil.copy2(ct, res / "ct.nii.gz")
        img = sitk.ReadImage(str(ct))  # read once for both display copies
        render = _render_volume(ct, res / "ct_render.nii.gz", img=img)
        display = _display_volume(img, res / "ct_preview.nii.gz")
        del img
        reader = sitk.ImageFileReader()
        reader.SetFileName(str(ct))
        reader.ReadImageInformation()
        from emgmirror.ctapp.hu_check import notices
        intake_file = d / "intake.json"
        intake = json.loads(intake_file.read_text(encoding="utf-8")) if intake_file.exists() else None
        volumes = {"ct": "ct.nii.gz", "ct_render": "ct_render.nii.gz"}
        if display:
            volumes["ct_preview"] = "ct_preview.nii.gz"
        doc = {
            "version": 1,
            "stage": "preview",
            "modality": modality,
            "volumes": volumes,
            "grid": _grid(reader),
            "render_volume": render,
            **({"display_volume": display} if display else {}),
            "intake": intake,
            "warnings": notices(intake),
            "study": {"study_date": None, "series_description": f"Uploaded {modality}", "study_hash": job[:12]},
        }
        _write_json(res / PREVIEW_FILE, doc)
        seconds = round(time.time() - t0, 1)
        _status(d, step="preview_ready", preview={"ready": True, "file": PREVIEW_FILE,
                                                  "url": f"/results/{job}/", "seconds": seconds})
        _log(job, f"preview ready in {seconds:.1f}s")
    except Exception as e:  # noqa: BLE001 - the preview is an enhancement; segmentation still runs
        _log(job, f"preview failed: {type(e).__name__}")


def _grid(img) -> dict:
    return {
        "dimensions_xyz": [int(v) for v in img.GetSize()],
        "spacing_mm_xyz": [float(v) for v in img.GetSpacing()],
        "origin_mm": [float(v) for v in img.GetOrigin()],
        "direction": [float(v) for v in img.GetDirection()],
        "coordinate_frame": "LPS mm (SimpleITK)",
    }


def _same_grid(a, b) -> bool:
    import numpy as np

    return (a.GetSize() == b.GetSize()
            and np.allclose(a.GetSpacing(), b.GetSpacing(), atol=1e-4)
            and np.allclose(a.GetOrigin(), b.GetOrigin(), atol=1e-3)
            and np.allclose(a.GetDirection(), b.GetDirection(), atol=1e-5))


def _labels_to_reference(src: Path, reference: Path, dst: Path) -> dict:
    """Put labels back on the canonical CT grid for a faithful CT/overlay pair."""
    import SimpleITK as sitk

    labels = sitk.ReadImage(str(src))
    ref = sitk.ReadImage(str(reference))
    source_grid = _grid(labels)
    target_grid = _grid(ref)
    if _same_grid(labels, ref):
        shutil.copy2(src, dst)
        return {"operation": "none", "resampled": False, "source_grid": source_grid, "output_grid": target_grid}
    mapped = sitk.Resample(labels, ref, sitk.Transform(), sitk.sitkNearestNeighbor, 0, labels.GetPixelID())
    sitk.WriteImage(mapped, str(dst), True)
    return {
        "operation": "nearest-neighbour labels mapped to canonical CT grid",
        "resampled": True,
        "source_grid": source_grid,
        "output_grid": _grid(mapped),
    }


def _resample_labels(src: Path, dst: Path, mm: float = 1.5) -> dict:
    """Nearest-neighbour resample of the label map to ``mm`` isotropic.

    Fine axes are reduced to at most 1.5 mm while coarser native axes stay coarse. This avoids inventing
    through-plane detail in thick-slice scans. Geometry is recorded by the caller.
    """
    import SimpleITK as sitk

    img = sitk.ReadImage(str(src))
    source_grid = _grid(img)
    sp = img.GetSpacing()
    if min(sp) >= mm * 0.95:
        shutil.copy2(src, dst)
        return {"operation": "none", "resampled": False, "target_spacing_mm_xyz": list(sp),
                "interpolator": "nearest-neighbour labels", "source_grid": source_grid,
                "output_grid": source_grid}
    target_spacing = tuple(max(float(s), mm) for s in sp)
    size = [max(1, int(round(n * s / target))) for n, s, target in zip(img.GetSize(), sp, target_spacing)]
    out = sitk.Resample(img, size, sitk.Transform(), sitk.sitkNearestNeighbor, img.GetOrigin(), target_spacing,
                        img.GetDirection(), 0, img.GetPixelID())
    sitk.WriteImage(out, str(dst), True)
    return {"operation": "nearest-neighbour mesh-grid preparation", "resampled": True,
            "target_spacing_mm_xyz": list(target_spacing), "interpolator": "nearest-neighbour labels",
            "source_grid": source_grid, "output_grid": _grid(out)}


def _run(cmd: list[str], job: str, d: Path, ok_if: Path | None = None, env: dict | None = None) -> None:
    """Run one pipeline step; a failure raises a classified ``failures.JobFailure`` (see that module)."""
    from emgmirror.ctapp import failures

    log = d / "log.txt"
    try:
        with log.open("a") as fh:
            p = subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT, timeout=3 * 3600,
                               env={**os.environ, **(env or {})})
    except subprocess.TimeoutExpired:
        _log(job, "step timed out")
        raise failures.timeout() from None
    if p.returncode != 0 and ok_if is not None and ok_if.exists():
        return  # finished with QC warnings on some structures: the result is still usable
    if p.returncode != 0:
        lines = log.read_text(errors="replace").strip().splitlines()
        # engine output names no patient data (the input is a de-identified NIfTI); keep it for operators
        for ln in lines[-40:]:
            print(f"[ctapp] job={job} | {ln[:300]}", flush=True)
        failure = failures.classify_process(p.returncode, lines[-40:], job)
        _log(job, f"step exited {p.returncode}: {failure.error_class}")
        raise failure


MESH_PY = ("import sys; from emgmirror.ctmesh.pipeline import run, PipelineParams; "
           "run(sys.argv[1], sys.argv[2], sys.argv[3], "
           "params=PipelineParams(dicom_seg=False, per_structure_files=False))")
# one thread per mesh worker: the pool already uses the CPUs
MESH_ENV = {"OMP_NUM_THREADS": "1", "VTK_SMP_MAX_THREADS": "1"}


def _draft_enabled() -> bool:
    """A draft pass only helps where the full pass is slow (CPU) and is not already the fast model."""
    return DRAFT and DEVICE == "cpu" and not FAST


def _move_log_tail(log: Path, mark: int, dst: Path) -> None:
    """Move what was appended to ``log`` after byte ``mark`` into ``dst``.

    The draft pass writes to the same ``log.txt`` as the final pass (``_run``). Its output is moved aside so
    a later failure of the final pass is classified (ANN-29) from the final pass's own log tail only.
    """
    try:
        if not log.exists() or log.stat().st_size <= mark:
            return
        with log.open("r+b") as fh:
            fh.seek(mark)
            tail = fh.read()
            fh.truncate(mark)
        with dst.open("ab") as out:
            out.write(tail)
    except OSError:
        pass


def _bones_only(seg: Path) -> None:
    """Keep only bone labels (ontology ``kind == "bone"``) in ``seg/labels.nii.gz`` and ``seg/labels.json``.

    The draft is a bone model: organs, vessels and muscles are left to the full pass, which keeps the draft's
    meshing time down.
    """
    import numpy as np
    import SimpleITK as sitk
    from emgmirror.ctseg import ontology

    bone_ids = [lab.id for lab in ontology.by_id().values() if lab.kind == "bone"]
    img = sitk.ReadImage(str(seg / "labels.nii.gz"))
    arr = sitk.GetArrayFromImage(img)
    arr[~np.isin(arr, bone_ids)] = 0
    out = sitk.GetImageFromArray(arr)
    out.CopyInformation(img)
    sitk.WriteImage(out, str(seg / "labels.nii.gz"), True)
    doc = json.loads((seg / "labels.json").read_text(encoding="utf-8"))
    keep = set(bone_ids)
    doc["labels"] = [lab for lab in doc.get("labels", []) if lab.get("id") in keep]
    (seg / "labels.json").write_text(json.dumps(doc), encoding="utf-8")


def _run_draft(job: str, d: Path, ct: Path, t0: float) -> None:
    """Publish a coarse bone model (``result/draft/``) before the full pass (ANN-73).

    TotalSegmentator ``total`` at 3 mm (profile ``standard`` with ``--fast``, no region subtasks, no MOOSE);
    its bone labels only are meshed on a 3 mm grid. Writes ``result/draft/manifest.json`` (``stage: "draft"``) and records
    ``draft: {ready, file, url, seconds}`` in status.json. Any failure is logged and recorded as
    ``draft: {ready: false, error_class}`` and never fails the job; the final pass runs regardless.
    """
    from emgmirror.ctapp.failures import classify_exception

    seg = d / "seg_draft"
    out = d / "result" / DRAFT_DIR
    log = d / "log.txt"
    mark = log.stat().st_size if log.exists() else 0
    t = time.time()
    try:
        _status(d, step="segmenting")
        cmd = [sys.executable, "-m", "emgmirror.ctseg", "run", "--input", str(ct), "--out", str(seg),
               "--build", "research", "--profile", "standard", "--fast", "--tasks", "", "--no-moose",
               "--device", "cpu"]
        _run(cmd, job, d)
        seg_s = time.time() - t
        _bones_only(seg)
        _resample_labels(seg / "labels.nii.gz", seg / "labels_mesh.nii.gz", mm=DRAFT_MESH_MM)
        out.mkdir(parents=True, exist_ok=True)
        # its own ok_if: a draft manifest can never stand in for the final mesher's result/manifest.json
        _run([sys.executable, "-c", MESH_PY, str(seg / "labels_mesh.nii.gz"), str(out), str(seg / "labels.json")],
             job, d, ok_if=out / "manifest.json", env=MESH_ENV)
        m = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        m.update(stage="draft", draft=dict(DRAFT_INFO), modality="CT")
        m.setdefault("study", {"study_date": None, "series_description": "Uploaded CT", "study_hash": job[:12]})
        _write_json(out / "manifest.json", m)
        seconds = round(time.time() - t0, 1)
        _status(d, draft={"ready": True, "file": f"{DRAFT_DIR}/manifest.json", "url": f"/results/{job}/{DRAFT_DIR}/",
                          "seconds": seconds, "segment_seconds": round(seg_s, 1),
                          "mesh_seconds": round(time.time() - t - seg_s, 1)})
        _log(job, f"draft ready in {seconds:.1f}s")
    except Exception as e:  # noqa: BLE001 - the draft is an enhancement; the full pass still runs
        failure = classify_exception(e, job)
        shutil.rmtree(out, ignore_errors=True)  # never leave a half-written draft for the viewer
        _status(d, draft={"ready": False, "error_class": failure.error_class})
        _log(job, f"draft failed: {type(e).__name__} ({failure.error_class})")
    finally:
        shutil.rmtree(seg, ignore_errors=True)
        _move_log_tail(log, mark, d / "log_draft.txt")


def _process(job: str) -> None:
    d = JOBS / job
    t0 = time.time()
    try:
        _status(d, state="running", step="reading")
        ct = _to_nifti(job, d)
        from emgmirror.ctapp.modality import route_for

        modality = route_for(d)  # "CT", "MR" or "xray"
        if modality == "xray":  # ANN-65: a 2D image only; no preview volume, segmentation or meshing
            _finish_xray(job, d, t0)
            return
        _write_preview(job, d, ct, t0, modality=modality)
        if _finish_non_ct(job, d, ct, t0):
            return
        if _draft_enabled():
            _run_draft(job, d, ct, t0)
        _status(d, step="segmenting")
        seg = d / "seg"
        cmd = [sys.executable, "-m", "emgmirror.ctseg", "run", "--input", str(ct), "--out", str(seg),
               "--build", "research", "--profile", SEGMENTATION_PROFILE, "--device", DEVICE]
        if not ENABLE_MOOSE:
            cmd.append("--no-moose")
        if FAST:
            cmd.append("--fast")
        _run(cmd, job, d)
        _status(d, step="building 3D")
        res = d / "result"
        labels_native = seg / "labels_native.nii.gz"
        labels_to_ct = _labels_to_reference(seg / "labels.nii.gz", ct, labels_native)
        mesh_grid = _resample_labels(labels_native, seg / "labels_mesh.nii.gz")
        _run([sys.executable, "-c", MESH_PY, str(seg / "labels_mesh.nii.gz"), str(res), str(seg / "labels.json")],
             job, d, ok_if=res / "manifest.json", env=MESH_ENV)
        if not (res / "ct.nii.gz").exists():  # normally already published with the preview
            shutil.copy2(ct, res / "ct.nii.gz")
        if labels_to_ct["resampled"]:
            shutil.copy2(seg / "labels.nii.gz", res / "labels_model_grid.nii.gz")
        shutil.copy2(labels_native, res / "labels.nii.gz")
        display_labels = None
        if (res / "ct_preview.nii.gz").exists():  # large scan: labels for the slice views on the display grid
            display_labels = _labels_to_reference(labels_native, res / "ct_preview.nii.gz",
                                                  res / "labels_preview.nii.gz")
        model_input = seg / "image.nii.gz"
        if model_input.exists():
            shutil.copy2(model_input, res / "model_input.nii.gz")
        m = json.loads((res / "manifest.json").read_text())
        m.setdefault("volumes", {})
        m["volumes"].update({"ct": "ct.nii.gz", "labels": "labels.nii.gz"})
        if (res / "ct_render.nii.gz").exists():
            m["volumes"]["ct_render"] = "ct_render.nii.gz"
        if display_labels is not None:
            m["volumes"].update({"ct_preview": "ct_preview.nii.gz", "labels_preview": "labels_preview.nii.gz"})
        m["stage"] = "complete"
        m.setdefault("modality", "CT")
        if labels_to_ct["resampled"]:
            m["volumes"]["labels_model_grid"] = "labels_model_grid.nii.gz"
        if model_input.exists():
            m["volumes"]["model_input"] = "model_input.nii.gz"
        intake_file = d / "intake.json"
        if intake_file.exists():
            m["intake"] = json.loads(intake_file.read_text(encoding="utf-8"))
            from emgmirror.ctapp.hu_check import notices
            extra = [n for n in notices(m["intake"]) if n not in m.get("warnings", [])]
            if extra:  # ANN-61: plain notices the viewer shows next to the images
                m["warnings"] = [*m.get("warnings", []), *extra]
        labels_doc = json.loads((seg / "labels.json").read_text(encoding="utf-8"))
        provenance_doc = json.loads((seg / "provenance.json").read_text(encoding="utf-8"))
        plan = provenance_doc.get("plan", {})
        m["processing"] = {
            "profile": SEGMENTATION_PROFILE,
            "detected_regions": labels_doc.get("qc", {}).get("regions", {}),
            "planned_regions": plan.get("planning_regions", {}),
            "anatomy_coverage": labels_doc.get("qc", {}).get("anatomy_coverage", []),
            "planned_models": [plan.get("base"), *plan.get("subtasks", []), *plan.get("moose", [])],
            "model_runs": [
                {key: run[key] for key in ("source", "status", "seconds") if key in run}
                for run in provenance_doc.get("models", [])
            ],
            "warnings": labels_doc.get("qc", {}).get("warnings", []),
            "geometry": {
                "viewer_volume": "ct.nii.gz",
                "viewer_labels": "labels.nii.gz",
                "viewer_grid": "canonical intake CT grid",
                "labels_to_ct_grid": labels_to_ct,
                "mesh_grid_preparation": mesh_grid,
                "model_input_volume": "model_input.nii.gz" if model_input.exists() else "ct.nii.gz",
                "model_labels": "labels_model_grid.nii.gz" if labels_to_ct["resampled"] else "labels.nii.gz",
                **({"slice_view_volume": "ct_preview.nii.gz", "slice_view_labels": "labels_preview.nii.gz",
                    "labels_to_slice_view_grid": display_labels} if display_labels is not None else {}),
            },
        }
        analysis_file = res / "analysis.json"
        if not analysis_file.exists():
            analysis_file.write_text(json.dumps({
                "version": 1,
                "status": "not_scheduled",
                "runs": [{"task_id": "region_aware_findings", "status": "not_scheduled"}],
                "findings": [],
                "warnings": ["No finding-analysis adapter is configured for this job."],
            }, indent=2), encoding="utf-8")
        m["analysis"] = {"file": "analysis.json"}
        from emgmirror.ctapp.failures import partial_reasons

        reasons = partial_reasons(provenance_doc, labels_doc)
        m["processing"].update(partial=bool(reasons), partial_reasons=reasons)
        m.setdefault("study", {"study_date": None, "series_description": "Uploaded CT", "study_hash": job[:12]})
        _write_json(res / "manifest.json", m)
        shutil.rmtree(seg, ignore_errors=True)
        _status(d, state="done", step="done", seconds=round(time.time() - t0))
        _log(job, f"done in {time.time() - t0:.0f}s")
    except Exception as e:  # noqa: BLE001 - report every failure to the user plainly
        from emgmirror.ctapp.failures import classify_exception

        failure = classify_exception(e, job)
        _status(d, state="failed", **failure.status())
        _log(job, f"failed: {type(e).__name__} ({failure.error_class})")


def _worker() -> None:
    while True:
        job = work.get()
        try:
            _process(job)
        finally:
            work.task_done()


threading.Thread(target=_worker, daemon=True).start()


# ------------------------------------------------------------------ API
# Cloud Run limits one HTTP/1 request to 32 MB, so the browser sends the scan in parts:
# create -> part 0..n (in order) -> start.
def _modality_hint(modality: str | None) -> str | None:
    from emgmirror.ctapp.modality import normalize_modality

    try:
        return normalize_modality(modality, default=None)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None


NOTICE_VERSION_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
CONSENT_REQUIRED = "Please read the notice and agree to it before uploading."


def _consent(consent_at: str | None, notice_version: str | None) -> dict:
    """The consent record stored with every job (ANN-77; ANN-30 reuses it): when the user agreed, and to which
    notice version. Both are required; ``CTAPP_DEV=1`` (read per request) lets a developer create a job without
    them. A value that is present is always checked, in dev too."""
    consent_at = (consent_at or "").strip()
    notice_version = (notice_version or "").strip()
    if not consent_at and not notice_version and os.environ.get("CTAPP_DEV") == "1":
        return {"consent_at": None, "notice_version": None}
    if not consent_at or not notice_version:
        raise HTTPException(400, CONSENT_REQUIRED)
    from datetime import datetime

    try:
        when = datetime.fromisoformat(consent_at.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "The consent time is not a valid date. Reload the page and agree to the notice again.") from None
    if when.tzinfo is None:
        raise HTTPException(400, "The consent time has no time zone. Reload the page and agree to the notice again.")
    if len(notice_version) > 64 or not set(notice_version) <= NOTICE_VERSION_CHARS:
        raise HTTPException(400, "The notice version is not valid. Reload the page and agree to the notice again.")
    return {"consent_at": when.isoformat(), "notice_version": notice_version}


@app.get("/api/config")
def public_config():
    """Settings the upload notice renders: the cleanup job's retention (hours, or null when cleanup is off) and
    the grievance contact (``CTAPP_GRIEVANCE_CONTACT``, or null)."""
    contact = os.environ.get("CTAPP_GRIEVANCE_CONTACT", "").strip() or None
    return {"retention_hours": RETENTION_H, "grievance_contact": contact}


@app.post("/api/jobs")
def create_job(name: str = "scan.zip", modality: str | None = None, consent_at: str | None = None,
               notice_version: str | None = None):
    from emgmirror.ctapp.intake import upload_suffix

    consent = _consent(consent_at, notice_version)
    hint = _modality_hint(modality)
    suffix = upload_suffix(name)
    if suffix is None:
        raise HTTPException(400, "Upload a CT series ZIP, a supported 3D volume (.nii, .nii.gz, .nrrd, .mha, .nhdr, "
                                 ".mhd, .hdr), or a single X-ray (.dcm, .png, .jpg).")
    _cleanup()
    job = secrets.token_hex(12)
    d = JOBS / job
    d.mkdir()
    ext = suffix
    (d / f"upload{ext}").touch()
    _status(d, state="uploading", step="received", created=time.time(), parts=0, size=0, modality_hint=hint, **consent)
    return {"job": job}


@app.put("/api/jobs/{job}/part")
async def upload_part(job: str, n: int, request: Request):
    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text())
    if st.get("state") != "uploading":
        raise HTTPException(409, "This upload is already complete.")
    if n != st["parts"]:
        raise HTTPException(409, f"Expected part {st['parts']}.")
    up = next(d.glob("upload.*"))
    size = st["size"]
    with up.open("ab") as fh:
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_UPLOAD:
                fh.close()
                shutil.rmtree(d, ignore_errors=True)
                raise HTTPException(413, f"The scan is larger than {MAX_UPLOAD // 1024 // 1024} MB.")
            fh.write(chunk)
    for stale in (SERIES_FILE, "input_package.json"):  # a listing made before this part is out of date
        (d / stale).unlink(missing_ok=True)
    _status(d, parts=n + 1, size=size)
    return {"received": n + 1, "size": size}


@app.get("/api/jobs/{job}/series")
def job_series(job: str):
    """Series (DICOM ZIP) or volumes (multi-volume ZIP) intake can load, and which one it would pick.

    Call after the last part, before ``start``. ``selectable`` is true when the user has a choice (more than
    one usable candidate); pass a candidate ``id`` as ``start?series=<id>`` to override ``default``.
    """
    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text())
    if not st.get("size"):
        raise HTTPException(409, "The upload has not finished yet.")
    try:
        listing = _series_listing(d)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    return {"job": job, **listing, "selected": st.get("series_selection")}


@app.post("/api/jobs/{job}/start")
def start_job(job: str, modality: str | None = None, series: str | None = None):
    d = _job_dir(job)
    hint = _modality_hint(modality)
    st = json.loads((d / "status.json").read_text())
    if st.get("state") != "uploading":
        return {"job": job, "state": st.get("state")}
    if not st.get("size"):
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, "The upload was empty.")
    series = series.strip() if series and series.strip() else None
    if series is not None:
        try:
            listing = _series_listing(d)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        usable = [c["id"] for c in listing.get("candidates", []) if c.get("usable") and c.get("id") is not None]
        if series not in usable:
            raise HTTPException(400, f"'{series}' is not a series or volume that can be processed from this upload. "
                                     f"Choose one of: {', '.join(usable) or 'none'}.")
    _status(d, state="queued", step="received", series_selection=series,
            **({"modality_hint": hint} if hint else {}))
    work.put(job)
    _log(job, f"queued ({st['size'] // 1024 // 1024} MB{', series chosen by the user' if series else ''})")
    return {"job": job, "position": work.qsize(), "series": series}


MAX_RETRIES = 3


@app.post("/api/jobs/{job}/retry")
def retry_job(job: str):
    """Re-queue a failed job from its stored upload. Outputs of the failed attempt are removed first,
    so the viewer can never show them as this attempt's result."""
    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text())
    if st.get("state") != "failed":
        raise HTTPException(409, "Only a failed job can be retried.")
    if st.get("retryable") is False:
        raise HTTPException(409, "This scan was refused; retrying gives the same answer. Upload a different series.")
    retries = int(st.get("retries", 0))
    if retries >= MAX_RETRIES:
        raise HTTPException(409, "This job has been retried too often. Upload the scan again.")
    up = next(d.glob("upload.*"), None)
    if up is None or not up.stat().st_size:
        raise HTTPException(410, "The upload is no longer stored. Upload the scan again.")
    for sub in ("result", "seg", "seg_draft", "input_package"):
        shutil.rmtree(d / sub, ignore_errors=True)
    for key in ("error", "error_class", "action", "retryable", "preview", "draft", "seconds"):
        st.pop(key, None)
    st.update(state="queued", step="received", retries=retries + 1, updated=time.time())
    tmp = (d / "status.json").with_suffix(".tmp")
    tmp.write_text(json.dumps(st))
    tmp.replace(d / "status.json")
    work.put(job)
    _log(job, f"re-queued (retry {retries + 1})")
    return {"job": job, "state": "queued", "position": work.qsize()}


@app.get("/api/jobs/{job}")
def job_status(job: str):
    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text())
    st["steps"] = STEPS
    return st


@app.delete("/api/jobs/{job}")
def delete_job(job: str):
    d = _job_dir(job)
    shutil.rmtree(d, ignore_errors=True)
    return {"deleted": job}


@app.get("/results/{job}/{path:path}")
def result_file(job: str, path: str):
    root = (_job_dir(job) / "result").resolve()
    f = (root / path).resolve()
    if root not in f.parents or not f.is_file():
        raise HTTPException(404, "not found")
    return FileResponse(f)


@app.get("/api/health")
def health():
    return JSONResponse({"ok": True, "queue": work.qsize()})


if WEB.is_dir():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")


def main() -> None:
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))


if __name__ == "__main__":
    main()
