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

Access (ANN-30, ``auth``): every job route (``/api/jobs...``) and every result file (``/results/{job}/...``)
needs a signed-in user, asserted by the authenticating reverse proxy the server must sit behind; without one the
answer is 401. Each job stores ``owner_id`` (a hash of the identity) and any other user gets 404. ``CTAPP_DEV=1``
runs without the proxy as a fixed local user and only on localhost (the socket address, not the ``Host`` header);
requests a local tunnel relays (forwarding headers) need ``CTAPP_DEV_TUNNEL=1`` as well (Demo 003, ``auth``).
Job API responses are ``Cache-Control: no-store``; result files are cached privately by content hash (DW-2,
``http_cache``).

Deletion and retention (ANN-30): ``DELETE /api/jobs/{job}`` removes the whole job folder of any kind (stopping
its worker first) and returns the deletion time. A background sweeper (every ``CTAPP_SWEEP_INTERVAL_S``, default
3600 s) deletes jobs older than ``CTAPP_RETENTION_DAYS`` through the same path; unset (the default, pending the
ANN-79 owner) means no automatic deletion. ``GET /api/config`` exposes both values so UI copy comes from config.
``audit.log`` (``audit``) records access and deletion without image-derived data. Storage goes through
``storage.JobStorage`` (local disk today; persistent object storage awaits founder + Senior PM approval).

Privacy: the derived NIfTI contains image pixels and physical geometry, not the DICOM headers.
The original upload package is retained and may still contain identifying DICOM tags. Logs carry job ids only,
never file names, user identities or DICOM metadata.

Consent (ANN-77): ``POST /api/jobs`` requires ``consent_at`` (ISO 8601) and ``notice_version`` from the notice
the user agreed to, and stores both in the job's ``status.json``; without them it refuses with 400, unless
``CTAPP_DEV=1``.

Second-opinion access (ANN-86, ``sharing``; off unless ``CTAPP_SHARING=1``): the owner can give one named
signed-in user read-only access to one finished case (``POST/DELETE /api/jobs/{job}/shares``); ``GET /api/shared``
lists the cases shared with the caller. A grantee may only read the job status and result files; any write is 403.
Flag off: the share endpoints answer 404 and stored grants are ignored.

Research use, not for diagnosis or surgical planning.
"""
from __future__ import annotations

import contextlib
import gzip
import hashlib
import json
import math
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from emgmirror.ctapp import audit, auth, cases, http_cache, sharing
from emgmirror.ctapp.storage import LocalDiskStorage
from emgmirror.ctseg.config import SegConfig
from emgmirror.ctapp.version import router as version_router

DATA = Path(os.environ.get("CTAPP_DATA", "/tmp/ctapp"))
WEB = Path(os.environ.get("CTAPP_WEB", Path(__file__).resolve().parents[3] / "web" / "ct-viewer" / "dist"))
MAX_UPLOAD = int(os.environ.get("CTAPP_MAX_UPLOAD_MB", "1500")) * 1024 * 1024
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
AUDIT_LOG = DATA / "audit.log"
work: "queue.Queue[str]" = queue.Queue()


@contextlib.asynccontextmanager
async def _lifespan(_app):
    _refuse_dev_on_public_host()
    _warn_dev_tunnel()
    yield


app = FastAPI(title="CT to 3D", docs_url=None, redoc_url=None, lifespan=_lifespan)
app.include_router(version_router)  # GET /api/version (ANN-68)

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
# DW-2 (ANN-83) progressive 3D volume: a small display copy (at most SMALL_MAX_DIM voxels per axis and
# SMALL_MAX_VOXELS in total, near-isotropic block means, int16 HU kept) published with the preview. The viewer
# renders it first (a few hundred kB, so a first 3D frame within the latency budget on a 4G link) and swaps in
# ``ct_render`` once that has arrived. Display only, like ``ct_render``.
SMALL_FILE = "ct_small.nii.gz"
SMALL_MAX_DIM = 128
SMALL_MAX_VOXELS = 1_000_000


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
    cases.refresh(d, st)  # ANN-82: keep the case library's summary in step with the job
    return st


def _log(job: str, msg: str) -> None:
    print(f"[ctapp] job={job} {msg}", flush=True)


def _storage() -> LocalDiskStorage:
    """The job store (``storage.JobStorage``); built per call so ``JOBS`` can be redirected (tests)."""
    return LocalDiskStorage(JOBS)


def _audit(who: str, job: str, action: str, **extra) -> None:
    try:
        audit.write(AUDIT_LOG, who, auth.job_ref(job), action, **extra)
    except OSError as e:  # an unwritable audit log is reported, never silently ignored
        print(f"[ctapp] audit log write failed: {type(e).__name__}", flush=True)


# ------------------------------------------------------------------ retention and deletion (ANN-30)
def retention_days() -> float | None:
    """``CTAPP_RETENTION_DAYS``: jobs older than this are deleted by the sweeper. Unset, empty or not a positive
    number: no automatic deletion. The value is set by the ANN-79 owner (pending regulatory)."""
    raw = os.environ.get("CTAPP_RETENTION_DAYS", "").strip()
    try:
        days = float(raw) if raw else None
    except ValueError:
        days = None
    return days if days is not None and days > 0 and math.isfinite(days) else None


def sweep_interval_s() -> float:
    try:
        return max(1.0, float(os.environ.get("CTAPP_SWEEP_INTERVAL_S", "3600")))
    except ValueError:
        return 3600.0


def keep_consent_after_delete() -> bool:
    """``CTAPP_KEEP_CONSENT_AFTER_DELETE=1`` keeps a minimal consent line in the audit log after a delete (AC 14;
    pending regulatory, ANN-79). Default: the consent record is deleted with the job."""
    return os.environ.get("CTAPP_KEEP_CONSENT_AFTER_DELETE", "").lower() in {"1", "true", "yes"}


_CANCEL_LOCK = threading.Lock()
_CANCELLED: set[str] = set()  # deleted jobs a worker must not (continue to) process; job ids in memory only
_CURRENT: dict[str, str | None] = {"job": None}  # the job the worker is processing


class JobCancelled(Exception):
    """The job was deleted while the worker had it."""


def _cancelled(job: str) -> bool:
    with _CANCEL_LOCK:
        return job in _CANCELLED


def _check_cancel(job: str) -> None:
    if _cancelled(job):
        raise JobCancelled(job)


def _proc_table() -> tuple[dict[int, int], dict[int, str]]:
    parent: dict[int, int] = {}
    cmd: dict[int, str] = {}
    for p in Path("/proc").iterdir():
        if not p.name.isdigit():
            continue
        try:
            stat = (p / "stat").read_text()
            parent[int(p.name)] = int(stat[stat.rindex(")") + 2:].split()[1])
            cmd[int(p.name)] = (p / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
        except (OSError, ValueError, IndexError):
            continue
    return parent, cmd


def _job_processes(job: str) -> list[int]:
    """Pids of this server's pipeline subprocesses for ``job`` and all their descendants (Linux ``/proc``).

    A pipeline command line always names a path inside the job folder (``JOBS/{job}/...``); engine helpers
    (multiprocessing workers) are found as descendants. Only processes descended from this server match."""
    if not Path("/proc").is_dir():
        return []  # elsewhere the worker stops at its next step (``_check_cancel``)
    marker = str(JOBS / job) + os.sep
    parent, cmd = _proc_table()
    me = os.getpid()

    def descends_from(pid: int, root: int) -> bool:
        seen = set()
        while pid in parent and pid not in seen:
            seen.add(pid)
            pid = parent[pid]
            if pid == root:
                return True
        return False

    roots = [pid for pid, c in cmd.items() if marker in c and pid != me and descends_from(pid, me)]
    return sorted({pid for pid in parent if pid in roots or any(descends_from(pid, r) for r in roots)})


def _gone(pid: int) -> bool:
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
        return stat[stat.rindex(")") + 2] == "Z"
    except (OSError, ValueError, IndexError):
        return True


def _kill_job_processes(job: str, grace_s: float = 5.0) -> int:
    """Stop the job's running pipeline subprocesses (SIGTERM, then SIGKILL after ``grace_s``)."""
    import signal

    pids = _job_processes(job)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + grace_s
    alive = list(pids)
    while alive and time.time() < deadline:
        alive = [pid for pid in alive if not _gone(pid)]
        if alive:
            time.sleep(0.05)
    for pid in alive:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return len(pids)


def delete_job_data(job: str, who: str, action: str = "delete") -> str:
    """Delete everything of ``job`` (any kind: X-ray, CT, MR) and record it; returns the deletion time (ISO).

    Order: mark the job cancelled (the worker skips it if still queued, or aborts and cleans up after its current
    step), stop its pipeline subprocesses, then remove the whole job folder: the upload, ``xray.png``,
    ``intake.json``, manifests, the confirmed region and its history, every log (``log.txt``, ``log_draft.txt``),
    ``status.json`` (with ``owner_id``, ``consent_at``, ``notice_version``), volumes, previews, labels, meshes, the
    draft, analysis and exports. Nothing outside the job folder names the job: the queue holds ids in memory only
    and the audit log stores a one-way ``job_ref``."""
    store = _storage()
    st = store.read_status(job)
    grants = sharing.read(store.path(job))  # ANN-86: grants live in the job folder and go with it
    with _CANCEL_LOCK:
        _CANCELLED.add(job)
    if _CURRENT["job"] == job:
        _kill_job_processes(job)
    store.delete(job)
    with _CANCEL_LOCK:
        # a queued or running job is dropped by the worker, which also clears the mark
        if st.get("state") not in ("queued", "running") and _CURRENT["job"] != job:
            _CANCELLED.discard(job)
    deleted_at = audit.now_iso()
    if keep_consent_after_delete() and st.get("consent_at"):
        _audit(who, job, "consent-kept", job_id_hash=auth.job_ref(job), consent_at=st.get("consent_at"),
               notice_version=st.get("notice_version"), deleted_at=deleted_at)
    _audit(who, job, action)
    for g in grants:
        _audit(who, job, "unshare", grantee=g["grantee"])
    _log(job, "deleted" if action == "delete" else "deleted by the retention schedule")
    return deleted_at


def sweep(now: float | None = None) -> list[str]:
    """Delete every job older than ``retention_days()`` (none when unset). Age counts from job creation."""
    days = retention_days()
    if days is None:
        return []
    cutoff = (time.time() if now is None else now) - days * 86400
    store = _storage()
    removed = []
    for job in store.list_jobs():
        created = store.read_status(job).get("created")
        if not isinstance(created, (int, float)):
            created = store.modified(job)
        if created is not None and created < cutoff:
            delete_job_data(job, "system", "sweep-delete")
            removed.append(job)
    return removed


_cleanup = sweep  # the old upload-triggered name; uploads no longer trigger clean-up


def _sweeper(stop: threading.Event, interval: float | None) -> None:
    while True:
        try:
            sweep()
        except Exception as e:  # noqa: BLE001 - the schedule must keep running
            print(f"[ctapp] retention sweep failed: {type(e).__name__}", flush=True)
        if stop.wait(interval if interval is not None else sweep_interval_s()):
            return


def start_sweeper(interval: float | None = None) -> tuple[threading.Thread, threading.Event]:
    """Start the retention schedule: a sweep now, then every ``interval`` s (default ``CTAPP_SWEEP_INTERVAL_S``,
    re-read each round). Independent of uploads. Returns the thread and the event that stops it."""
    stop = threading.Event()
    t = threading.Thread(target=_sweeper, args=(stop, interval), name="ctapp-retention", daemon=True)
    t.start()
    return t, stop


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
    changed = False
    if (d / "result" / "ct_preview.nii.gz").exists():  # a large scan: slice views read the display copy
        m["volumes"]["ct_preview"] = "ct_preview.nii.gz"
        changed = True
    if (d / "result" / SMALL_FILE).exists():  # DW-2: the progressive 3D volume's first, small step
        m["volumes"]["ct_small"] = SMALL_FILE
        changed = True
    if changed:
        _write_json(d / "result" / "manifest.json", m)
    _status(d, state="done", step="done", seconds=round(time.time() - t0))
    _log(job, f"done (volume only) in {time.time() - t0:.0f}s")
    _warm_file_versions(d / "result")
    return True


def _finish_xray(job: str, d: Path, t0: float) -> None:
    """Finish an X-ray job (ANN-65): write the ``xray_2d`` manifest next to ``result/xray.png``, then remove the
    original upload and its extracted copy, which may hold identifying DICOM tags or image metadata. Only the
    display PNG and the allowlisted ``intake.json`` stay. A failed X-ray job loses its upload at once too
    (:func:`_discard_failed_xray`)."""
    from emgmirror.ctapp.modality import write_xray_result

    write_xray_result(job, d)
    _discard_xray_upload(d)
    _status(d, state="done", step="done", seconds=round(time.time() - t0))
    _log(job, f"done (x-ray image) in {time.time() - t0:.1f}s")


def _discard_xray_upload(d: Path) -> None:
    """Remove an X-ray job's original upload and its extracted copy (they may hold identifying tags or metadata)."""
    for up in d.glob("upload.*"):
        up.unlink(missing_ok=True)
    shutil.rmtree(d / "input_package", ignore_errors=True)
    for stale in ("input_package.json", SERIES_FILE):
        (d / stale).unlink(missing_ok=True)


XRAY_FAILED_ACTION = "Upload the X-ray again."


def _discard_failed_xray(job: str, d: Path) -> bool:
    """After any failure of an X-ray job, delete the raw upload, its extracted package and any partial result now,
    instead of at the retention sweep (review finding R5). The job is marked ``retryable: false`` (the retry
    endpoint refuses it); ``status.json``, the job log line and the audit entry stay, and the job can still be
    deleted (ANN-30). CT / MR jobs keep their upload for retry, as before. Returns True for an X-ray job."""
    from emgmirror.ctapp.intake import is_xray_upload

    up = next(d.glob("upload.*"), None)
    try:
        hint = json.loads((d / "status.json").read_text()).get("modality_hint")
        xray = up is not None and is_xray_upload(up, d, hint)
    except Exception:  # noqa: BLE001 - the clean-up never hides the original failure
        xray = False
    if not xray:
        return False
    _discard_xray_upload(d)
    shutil.rmtree(d / "result", ignore_errors=True)
    _status(d, retryable=False, action=XRAY_FAILED_ACTION, upload_deleted=True)
    _audit("system", job, "failed-xray-delete")
    _log(job, "x-ray upload deleted after failure")
    return True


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


def _small_volume(img, dst: Path, max_voxels: int = SMALL_MAX_VOXELS, max_dim: int = SMALL_MAX_DIM) -> dict | None:
    """Write the small first step of the progressive 3D volume (DW-2), or ``None`` when ``img`` is already that
    small (the viewer then has nothing to gain from a second, smaller download). Block means, as ``_render_volume``,
    in the source pixel type so the HU presets apply unchanged. A failure is logged and never blocks the preview."""
    import SimpleITK as sitk

    try:
        factors = _render_factors(img.GetSize(), img.GetSpacing(), max_voxels, max_dim)
        if all(f == 1 for f in factors):
            return None
        out = sitk.BinShrink(img, factors)  # keeps the pixel type (int16 HU for CT; MR float stays float)
        sitk.WriteImage(out, str(dst), True)
        return {"operation": "block-average downsample: first step of the progressive 3D volume",
                "resampled": True, "shrink_factors_xyz": factors, "output_grid": _grid(out),
                "bytes": dst.stat().st_size}
    except Exception as e:  # noqa: BLE001
        dst.unlink(missing_ok=True)
        print(f"[ctapp] small preview volume failed: {type(e).__name__}", flush=True)
        return None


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
        small = _small_volume(img, res / SMALL_FILE)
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
        if small:
            volumes["ct_small"] = SMALL_FILE
        if display:
            volumes["ct_preview"] = "ct_preview.nii.gz"
        doc = {
            "version": 1,
            "stage": "preview",
            "modality": modality,
            "volumes": volumes,
            "grid": _grid(reader),
            "render_volume": render,
            **({"small_volume": small} if small else {}),
            **({"display_volume": display} if display else {}),
            "intake": intake,
            "warnings": notices(intake),
            "study": {"study_date": None, "series_description": f"Uploaded {modality}", "study_hash": job[:12]},
        }
        _write_json(res / PREVIEW_FILE, doc)
        cases.make_thumbnail(d)  # ANN-82: the case library shows the scan while it is still being processed
        seconds = round(time.time() - t0, 1)
        _status(d, step="preview_ready", preview={"ready": True, "file": PREVIEW_FILE,
                                                  "url": f"/results/{job}/", "seconds": seconds})
        _log(job, f"preview ready in {seconds:.1f}s")
        _warm_file_versions(res)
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

    _check_cancel(job)
    log = d / "log.txt"
    try:
        with log.open("a") as fh:
            p = subprocess.run(cmd, stdout=fh, stderr=subprocess.STDOUT, timeout=3 * 3600,
                               env={**os.environ, **(env or {})})
    except subprocess.TimeoutExpired:
        _log(job, "step timed out")
        raise failures.timeout() from None
    _check_cancel(job)  # deleted while the step ran (its process was stopped): no failure to classify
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
    """Process one job; a job deleted before or during processing is dropped and its folder removed."""
    if _cancelled(job):
        with _CANCEL_LOCK:
            _CANCELLED.discard(job)
        _storage().delete(job)
        return
    _CURRENT["job"] = job
    try:
        _process_job(job)
        if not _cancelled(job):
            _finished(job)
    finally:
        _CURRENT["job"] = None
        if _cancelled(job):  # deleted meanwhile: a step may have recreated files after the delete
            _storage().delete(job)
            with _CANCEL_LOCK:
                _CANCELLED.discard(job)


def _finished(job: str) -> None:
    """ANN-82: once a job ends (done or failed), make its library thumbnail and refresh its summary (kind, region
    from the result). Both are conveniences: a failure here never changes the job's outcome."""
    d = JOBS / job
    if not d.is_dir():
        return
    if _storage().read_status(job).get("state") == "done":
        cases.make_thumbnail(d)
    cases.refresh(d, deep=True)


def _process_job(job: str) -> None:
    d = JOBS / job
    t0 = time.time()
    try:
        _status(d, state="running", step="reading")
        ct = _to_nifti(job, d)
        _check_cancel(job)
        from emgmirror.ctapp.modality import route_for

        modality = route_for(d)  # "CT", "MR" or "xray"
        _status(d, kind=modality)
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
        _finish_ct(job, d, ct, seg, t0)
    except Exception as e:  # noqa: BLE001 - report every failure to the user plainly
        if isinstance(e, JobCancelled) or _cancelled(job):
            _log(job, "stopped: the job was deleted")
            return
        from emgmirror.ctapp.failures import classify_exception

        failure = classify_exception(e, job)
        # an X-ray refused before routing still opens on the X-ray failure page, not in the CT viewer frame
        kind = {"kind": "xray"} if _xray_failure(d, failure.message) else {}
        _status(d, state="failed", **failure.status(), **kind)
        _log(job, f"failed: {type(e).__name__} ({failure.error_class})")
        _discard_failed_xray(job, d)


IMAGE_UPLOAD_SUFFIXES = (".png", ".jpg", ".jpeg", ".heic", ".heif")


def _xray_failure(d: Path, message: str) -> bool:
    """A failed job is an X-ray when the upload was a PNG / JPEG / HEIC photo, or intake refused it with one of
    its X-ray messages (a CT slice or a ZIP of several photos sent as an X-ray, an unreadable X-ray DICOM)."""
    from emgmirror.ctapp import intake, modality

    if any(up.name.lower().endswith(IMAGE_UPLOAD_SUFFIXES) for up in d.glob("upload.*")):
        return True
    known = {intake.XRAY_UNREADABLE, intake.XRAY_VOLUME_SLICE, intake.XRAY_MULTIPLE, intake.XRAY_NO_IMAGE,
             intake.XRAY_HEIC, modality.XRAY_MESSAGE, modality.XRAY_VOLUME_MESSAGE}
    return message in known or message.startswith("The image is too large")


def _finish_ct(job: str, d: Path, ct: Path, seg: Path, t0: float) -> None:
    """Mesh a segmented CT and write the final ``result/manifest.json`` (the job is then ``done``).

    ``seg`` holds the segmentation engine's output (``labels.nii.gz``, ``labels.json``, ``provenance.json`` and,
    optionally, ``image.nii.gz``). Split out of ``_process_job`` so the latency fixture
    (``scripts/make_latency_fixture.py``) runs exactly this path on reference labels."""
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
    if (res / SMALL_FILE).exists():
        m["volumes"]["ct_small"] = SMALL_FILE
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
    _warm_file_versions(res)


def _worker() -> None:
    while True:
        job = work.get()
        try:
            _process(job)
        except Exception as e:  # noqa: BLE001 - one job never stops the worker
            print(f"[ctapp] job={job} worker error: {type(e).__name__}", flush=True)
        finally:
            work.task_done()


threading.Thread(target=_worker, daemon=True).start()
_SWEEPER = start_sweeper()


# ------------------------------------------------------------------ access control (ANN-30)
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
_SHARE_PATH = re.compile(r"^/api/(?:shared(?:/.*)?|jobs/[^/]+/shares(?:/.*)?)$")


def _audit_action(method: str, path: str) -> str | None:
    """Audit action for an access to an existing job (create and delete are recorded by their routes)."""
    if method == "DELETE":
        return None
    if method in ("GET", "HEAD"):
        return "download" if path.startswith("/results/") else "view"
    if method == "PATCH" and path.startswith("/api/cases/"):
        return "case-update"
    for suffix, action in (("/workspace", "workspace"), ("/confirm", "confirm"), ("/part", "upload"),
                           ("/start", "start"), ("/retry", "retry")):
        if path.endswith(suffix):
            return action
    return "view"


@app.middleware("http")
async def access_control(request: Request, call_next):
    """Sign-in, per-owner access, caching headers and the audit entry for every job route and result file.

    API answers and every refusal are ``no-store``. A result file the owner may read keeps the private caching
    its route set (``http_cache``: immutable for a content-versioned URL, otherwise revalidated each time).

    Matching is by path prefix (``auth.PROTECTED_PREFIXES``), so routes added later under ``/api/jobs/{job}/...``
    (e.g. ``POST /api/jobs/{job}/xray/confirm``) are covered without changes here. Not signed in: 401. Unknown
    job or someone else's job: 404 (job ids cannot be probed)."""
    path = request.url.path
    if _SHARE_PATH.match(path) and not sharing.enabled():
        # ANN-86 flag off: the share endpoints do not exist (same answer signed in or not)
        return JSONResponse({"detail": "Not Found"}, 404, headers=_NO_STORE)
    if not auth.requires_user(path):
        response = await call_next(request)
        if path.startswith("/api/"):
            response.headers.update(_NO_STORE)
        return response
    if auth.dev_mode() and not auth.serving_on_loopback(request.scope):
        return JSONResponse({"detail": "Development mode serves localhost only."}, 403, headers=_NO_STORE)
    if auth.dev_mode() and auth.forwarded(request.headers) and not auth.dev_tunnel():
        # relayed from another machine (e.g. a Cloudflare tunnel): only with the explicit demo opt-in
        return JSONResponse({"detail": DEV_TUNNEL_REFUSED}, 403, headers=_NO_STORE)
    user = auth.identity(request.headers)
    if user is None:
        return JSONResponse({"detail": "Sign in to continue."}, 401, headers=_NO_STORE)
    owner = auth.owner_id(user)
    request.state.owner = owner
    request.state.access = "owner"
    job = auth.job_in_path(path)
    if job is not None:
        store = _storage()
        if len(job) != 24 or not set(job) <= JOB_ID_CHARS or not store.exists(job):
            return JSONResponse({"detail": "not found"}, 404, headers=_NO_STORE)
        if store.read_status(job).get("owner_id") != owner:
            # ANN-86: a grantee of this case (flag on) may read it; everyone else gets the ANN-30 404
            if not (sharing.enabled() and sharing.is_grantee(store.path(job), owner)):
                _audit(owner, job, "denied", status=404)
                return JSONResponse({"detail": "not found"}, 404, headers=_NO_STORE)
            if not sharing.grantee_may(request.method, path):
                status = 404 if request.method in ("GET", "HEAD") else 403
                _audit(owner, job, "shared-denied", status=status)
                detail = "not found" if status == 404 else "This case was shared with you to view only."
                return JSONResponse({"detail": detail}, status, headers=_NO_STORE)
            request.state.access = "shared"
    response = await call_next(request)
    # a shared case is never cached by the browser, so a revoked grant leaves no copy to reopen (ANN-86)
    if request.state.access == "shared" or not _cacheable_result(path, response):
        response.headers.update(_NO_STORE)
    action = _audit_action(request.method, path) if job is not None else None
    if action and request.state.access == "shared":
        action = "shared-download" if action == "download" else "shared-view"
    if action:
        _audit(owner, job, action, status=response.status_code)
    return response


def _cacheable_result(path: str, response) -> bool:
    """A successful result-file answer keeps the private caching its route chose (DW-2, ``http_cache``); every
    API answer, every error and every refusal stays ``no-store``."""
    return (path.startswith("/results/") and response.status_code in (200, 206, 304)
            and response.headers.get("cache-control", "").startswith("private"))


def _warm_file_versions(res: Path) -> None:
    """Hash the result files and make their gzip copies now, in the worker (``http_cache.warm``)."""
    http_cache.warm(res, res.parent / http_cache.CACHE_DIR)


DEV_TUNNEL_REFUSED = ("Development mode serves this computer only. To run a supervised demo through a tunnel, "
                      "restart the server with CTAPP_DEV_TUNNEL=1 as well.")


def _owner(request: Request) -> str:
    owner = getattr(request.state, "owner", None)
    if not owner:  # the middleware sets it on every job route; never act on a job without it
        raise HTTPException(401, "Sign in to continue.")
    return owner


def _access(request: Request) -> str:
    """``"owner"`` or ``"shared"`` (ANN-86 grantee), as set by ``access_control``."""
    return getattr(request.state, "access", "owner")


def _require_owner(request: Request) -> str:
    """The owner of the job in the path. The middleware never lets a grantee reach an owner route; refused here
    again in case a route is reached some other way."""
    owner = _owner(request)
    if _access(request) != "owner":
        raise HTTPException(403, "This case was shared with you to view only.")
    return owner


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


@app.post("/api/jobs")
def create_job(request: Request, name: str = "scan.zip", modality: str | None = None,
               consent_at: str | None = None, notice_version: str | None = None):
    """Create a job owned by the signed-in user (``owner_id``). ``consent_at`` and ``notice_version`` (the ANN-77
    consent record, refused without it outside ``CTAPP_DEV=1``) are stored on the job and deleted with it (AC 14)."""
    from emgmirror.ctapp.intake import upload_suffix

    owner = _owner(request)
    consent = _consent(consent_at, notice_version)
    hint = _modality_hint(modality)
    suffix = upload_suffix(name)
    if suffix is None:
        raise HTTPException(400, "Upload a CT series ZIP, a supported 3D volume (.nii, .nii.gz, .nrrd, .mha, .nhdr, "
                                 ".mhd, .hdr), or a single X-ray (.dcm, .png, .jpg).")
    job = secrets.token_hex(12)
    d = _storage().create(job)
    ext = suffix
    (d / f"upload{ext}").touch()
    _status(d, state="uploading", step="received", created=time.time(), parts=0, size=0, modality_hint=hint,
            owner_id=owner, **consent)
    _audit(owner, job, "create", status=200)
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
    try:
        _status(d, parts=n + 1, size=size)
    except FileNotFoundError:  # deleted while this part was arriving
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(404, "not found") from None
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
    if st.get("upload_deleted"):  # R5: a failed X-ray job's upload is deleted at once
        raise HTTPException(409, "The upload was deleted after the failure. Upload the X-ray again.")
    if st.get("retryable") is False:
        raise HTTPException(409, "This scan was refused; retrying gives the same answer. Upload a different series.")
    retries = int(st.get("retries", 0))
    if retries >= MAX_RETRIES:
        raise HTTPException(409, "This job has been retried too often. Upload the scan again.")
    up = next(d.glob("upload.*"), None)
    if up is None or not up.stat().st_size:
        raise HTTPException(410, "The upload is no longer stored. Upload the scan again.")
    for sub in ("result", "seg", "seg_draft", "input_package", http_cache.CACHE_DIR):
        shutil.rmtree(d / sub, ignore_errors=True)
    for key in ("error", "error_class", "action", "retryable", "preview", "draft", "seconds"):
        st.pop(key, None)
    st.update(state="queued", step="received", retries=retries + 1, updated=time.time())
    tmp = (d / "status.json").with_suffix(".tmp")
    tmp.write_text(json.dumps(st))
    tmp.replace(d / "status.json")
    cases.refresh(d, st, deep=True)  # the failed attempt's result (and thumbnail) are gone
    work.put(job)
    _log(job, f"re-queued (retry {retries + 1})")
    return {"job": job, "state": "queued", "position": work.qsize()}


@app.get("/api/jobs/{job}")
def job_status(job: str, request: Request):
    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text())
    st["steps"] = STEPS
    if _access(request) == "shared":  # ANN-86: a grantee sees the case, not who owns it or the consent record
        return {**sharing.public_status(st), "access": "shared"}
    st["access"] = "owner"
    return st


@app.delete("/api/jobs/{job}")
def delete_job(job: str, request: Request, response: Response):
    """Delete a job of any kind (X-ray, CT, MR) and everything it produced, also while it is queued or running.
    Returns the deletion time; afterwards every route and result URL of the job answers 404 (for grantees too).

    ``Clear-Site-Data: "cache"`` makes the browser drop its HTTP cache for this site, so result files it cached
    (DW-2 immutable caching) are not kept after the delete (ANN-30 AC 9). The viewer also clears Cache Storage
    and any offline pin of the job (``web/ct-viewer/src/lib/pin.ts``)."""
    owner = _require_owner(request)
    _job_dir(job)
    deleted_at = delete_job_data(job, owner, "delete")
    response.headers["Clear-Site-Data"] = '"cache"'
    return {"deleted": job, "deleted_at": deleted_at}


# ------------------------------------------------------------------ case library (ANN-82)
@app.get("/api/cases")
def list_cases(request: Request):
    """Every CT, MR and X-ray job of the signed-in user, newest first (``cases.list_cases``). Reads only each
    job's small ``summary.json``, never a scan or manifest."""
    owner = _owner(request)
    return {"cases": cases.list_cases(JOBS, owner)}


@app.patch("/api/cases/{job}")
async def update_case(job: str, request: Request):
    """Set the case's ``label`` and/or ``last_view`` (owner only: anyone else gets 404 from ``access_control``)."""
    _owner(request)
    d = _job_dir(job)
    try:
        body = json.loads(await request.body() or b"null")
    except (ValueError, UnicodeDecodeError):
        body = None
    try:
        return cases.update(d, body)
    except cases.CaseError as exc:
        raise HTTPException(400, str(exc)) from None


@app.get("/results/{job}/{path:path}")
def result_file(job: str, path: str, request: Request):
    """One file of the job's result folder (owner only, see ``access_control``), with DW-2 caching
    (``http_cache``): a strong content-hash ETag; ``immutable`` for ``?v=<that etag>``, otherwise revalidated;
    JSON documents carry ``file_versions`` and are always revalidated; gzip when accepted."""
    d = _job_dir(job)
    root = (d / "result").resolve()
    f = (root / path).resolve()
    if root not in f.parents or not f.is_file():
        raise HTTPException(404, "not found")
    gz_ok = http_cache.accepts_gzip(request.headers.get("accept-encoding"))
    inm = request.headers.get("if-none-match")
    vary = {"Vary": "Accept-Encoding"}
    if f.suffix == ".json":
        body = http_cache.with_file_versions(f.read_bytes(), root, f.parent)
        tag = hashlib.sha256(body).hexdigest()[:32]
        encode = gz_ok and len(body) >= http_cache.GZIP_MIN_BYTES
        etag = f'"{tag}.gz"' if encode else f'"{tag}"'
        headers = {"ETag": etag, "Cache-Control": http_cache.REVALIDATE, **vary}
        if http_cache.if_none_match(inm, etag):
            return Response(status_code=304, headers=headers)
        if encode:
            body = gzip.compress(body, compresslevel=6, mtime=0)
            headers["Content-Encoding"] = "gzip"
        return Response(body, media_type="application/json", headers=headers)
    tag = http_cache.etag_for(f)
    cc = http_cache.IMMUTABLE if request.query_params.get("v") == tag else http_cache.REVALIDATE
    packed = http_cache.gzip_copy(f, tag, d / http_cache.CACHE_DIR) if gz_ok and http_cache.compressible(f) else None
    etag = f'"{tag}.gz"' if packed else f'"{tag}"'
    headers = {"ETag": etag, "Cache-Control": cc, **(vary if http_cache.compressible(f) else {})}
    if http_cache.if_none_match(inm, etag):
        return Response(status_code=304, headers=headers)
    if packed:
        import mimetypes

        media = "model/gltf-binary" if f.suffix == ".glb" else (mimetypes.guess_type(f.name)[0] or "application/octet-stream")
        return FileResponse(packed, media_type=media, headers={**headers, "Content-Encoding": "gzip"})
    return FileResponse(f, headers=headers)


@app.get("/api/health")
def health():
    return JSONResponse({"ok": True, "queue": work.qsize()})


# ------------------------------------------------------------------ second-opinion access (ANN-86, flagged)
def _share_target(body) -> str:
    """The grantee hash from a request body ``{"email": ...}`` (hashed with ``auth.owner_id``, never stored) or
    ``{"grantee": <hash>}`` (revoke from the grant list)."""
    if isinstance(body, dict):
        email = body.get("email")
        if isinstance(email, str) and email.strip():
            if not sharing.valid_email(email):
                raise HTTPException(400, "Enter the e-mail address the person signs in with.")
            return auth.owner_id(email)
        grantee = body.get("grantee")
        if isinstance(grantee, str) and len(grantee) == 32 and set(grantee) <= JOB_ID_CHARS:
            return grantee
    raise HTTPException(400, "Enter the e-mail address the person signs in with.")


async def _json_body(request: Request):
    try:
        return json.loads(await request.body() or b"null")
    except (ValueError, UnicodeDecodeError):
        return None


def _grant_view(g: dict) -> dict:
    return {"grantee": g["grantee"], "granted_at": g.get("granted_at")}


@app.get("/api/jobs/{job}/shares")
def list_shares(job: str, request: Request):
    """The owner's grants for this case (grantee hashes only; the e-mail address is never stored)."""
    _require_owner(request)
    return {"job": job, "shares": [_grant_view(g) for g in sharing.read(_job_dir(job))]}


@app.post("/api/jobs/{job}/shares")
async def add_share(job: str, request: Request):
    """Give one named signed-in user read-only access to this finished case: body ``{"email": "..."}``."""
    owner = _require_owner(request)
    d = _job_dir(job)
    grantee = _share_target(await _json_body(request))
    if grantee == owner:
        raise HTTPException(400, "This is your own case. Enter the other person's e-mail address.")
    if json.loads((d / "status.json").read_text()).get("state") != "done":
        raise HTTPException(409, "A case can be shared once it has finished processing.")
    try:
        g, created = sharing.grant(d, grantee)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    if created:
        _audit(owner, job, "share", grantee=grantee, status=200)
    return {"job": job, "share": _grant_view(g), "created": created}


@app.delete("/api/jobs/{job}/shares")
async def remove_share(job: str, request: Request, grantee: str | None = None):
    """Revoke a grant (body ``{"email": ...}`` or ``{"grantee": <hash>}``, or ``?grantee=<hash>``). Grants are
    re-read on every request, so access ends with the grantee's next request."""
    owner = _require_owner(request)
    d = _job_dir(job)
    target = _share_target({"grantee": grantee} if grantee else await _json_body(request))
    if not sharing.revoke(d, target):
        raise HTTPException(404, "This case is not shared with that person.")
    _audit(owner, job, "unshare", grantee=target, status=200)
    return {"job": job, "revoked": target}


@app.get(auth.SHARED_PATH)
def shared_with_me(request: Request):
    """Cases other users shared with the signed-in user (job id, kind, state, created, shared). Never who owns
    them. The case library (DW-1) lists these; the upload page shows a simple list until then."""
    me = _owner(request)
    store = _storage()
    out = []
    for job in store.list_jobs():
        g = next((g for g in sharing.read(store.path(job)) if g["grantee"] == me), None)
        if g is None:
            continue
        st = store.read_status(job)
        if st.get("owner_id") == me:
            continue
        out.append({"job": job, "kind": st.get("kind"), "state": st.get("state"), "created": st.get("created"),
                    "granted_at": g.get("granted_at"), "access": "shared"})
    out.sort(key=lambda c: c.get("granted_at") or 0, reverse=True)
    return {"cases": out}


# ------------------------------------------------------------------ X-ray confirm (ANN-67)
@app.get("/api/xray/regions")
def xray_regions_vocabulary():
    """The body areas, views and sides of the X-ray confirm form (``xray_confirm.vocabulary_payload``)."""
    from emgmirror.ctapp.xray_confirm import vocabulary_payload

    return vocabulary_payload()


@app.post("/api/jobs/{job}/xray/confirm")
async def xray_confirm(job: str, request: Request):
    """Store the user's confirmed body area, view and side for a finished X-ray job (``xray_confirm.confirm``)."""
    from emgmirror.ctapp.xray_confirm import ConfirmError, confirm

    d = _job_dir(job)
    try:
        body = json.loads(await request.body() or b"null")
    except (ValueError, UnicodeDecodeError):
        body = None
    try:
        entry = confirm(d, body)
    except ConfirmError as exc:
        raise HTTPException(exc.status, exc.message) from None
    cases.refresh(d, deep=True)  # ANN-82: the library shows the confirmed body area
    _log(job, f"x-ray confirmed ({entry['by']})")
    return {"job": job, "xray_confirmed": entry}


@app.post("/api/session/clear-cache")
def clear_browser_cache():
    """Ask the browser to drop its HTTP cache for this site (``Clear-Site-Data: "cache"``). The viewer calls it
    when the signed-in user changes (``cache_key`` in ``/api/config`` differs from the last one it saw), so result
    files cached for one user are never served from the cache to another on a shared browser (DW-2)."""
    return Response(status_code=204, headers={"Clear-Site-Data": '"cache"'})


def _cache_key(request: Request) -> str | None:
    """A per-user key for the viewer's on-device caches (DW-2 prefetch and "Pin for OR"): a one-way hash of the
    owner id, so caches of different users never mix. ``None`` when nobody is signed in."""
    user = auth.identity(request.headers)
    if user is None:
        return None
    return hashlib.sha256(f"ctv-cache:{auth.owner_id(user)}".encode()).hexdigest()[:16]


# ------------------------------------------------------------------ doctor workspace (ANN-85)
def _workspace_job(job: str) -> Path:
    from emgmirror.ctapp.workspace import WorkspaceError

    d = _job_dir(job)
    st = json.loads((d / "status.json").read_text()) if (d / "status.json").exists() else {}
    if st.get("kind") == "xray":  # ANN-67 C4: no measurement tools on an X-ray
        e = WorkspaceError("Not available for X-ray images.", 409)
        raise HTTPException(e.status, e.message)
    return d


@app.get("/api/jobs/{job}/workspace")
def get_workspace(job: str):
    """Measurements, notes and bookmarked views of this upload (owner only, via ``access_control``)."""
    from emgmirror.ctapp import workspace

    return workspace.read(_workspace_job(job))


@app.put("/api/jobs/{job}/workspace")
async def put_workspace(job: str, request: Request):
    """Replace the workspace. The note text is the doctor's own: it is not logged and not audited."""
    from emgmirror.ctapp import workspace

    d = _workspace_job(job)
    try:
        doc = workspace.parse(await request.body())
    except workspace.WorkspaceError as exc:
        raise HTTPException(exc.status, exc.message) from None
    return {"ok": True, "saved_at": workspace.write(d, doc)}


@app.get("/api/config")
def public_config(request: Request):
    """Public settings the UI words its copy from: retention statements come only from here (AC 12).

    ``retention_days`` is ``null`` until the ANN-79 owner sets ``CTAPP_RETENTION_DAYS``; the UI then makes no
    timing promise. It is the only retention value: the sweeper uses it and the ANN-77 notice words it.
    Additive: other stories (e.g. ANN-77 consent) may add keys."""
    return {
        "retention_days": retention_days(),
        "sweep_interval_s": sweep_interval_s(),
        "auth": "dev" if auth.dev_mode() else "proxy",
        "keep_consent_after_delete": keep_consent_after_delete(),
        # ANN-77 notice: words ``retention_days`` above (the one retention value) and shows this contact
        "grievance_contact": os.environ.get("CTAPP_GRIEVANCE_CONTACT", "").strip() or None,
        # DW-2: the key the viewer's offline pins and prefetch cache are stored under (per signed-in user)
        "cache_key": _cache_key(request),
        # ANN-82: this server has ``GET /api/cases``; the viewer prefetches the newest cases from it (DW-2)
        "case_library": True,
        # ANN-86: second-opinion access is on (``CTAPP_SHARING=1``); the UI shows its controls only then
        "sharing": sharing.enabled(),
    }


if WEB.is_dir():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")


def _cli_host(argv: list[str] | None = None) -> str | None:
    """The ``--host`` given on a uvicorn command line, if any (uvicorn's own default is 127.0.0.1)."""
    argv = sys.argv if argv is None else argv
    for i, a in enumerate(argv):
        if a == "--host" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--host="):
            return a.split("=", 1)[1]
    return None


def _refuse_dev_on_public_host() -> None:
    """``CTAPP_DEV=1 uvicorn emgmirror.ctapp.server:app --host 0.0.0.0`` does not start (AC 4). Other launchers
    are covered per request by ``access_control`` (dev mode answers only on a loopback address)."""
    host = _cli_host() if "uvicorn" in " ".join(sys.argv[:3]) else None
    if host:
        auth.check_bind_host(host)


_TUNNEL_WARNED = {"done": False}


def _warn_dev_tunnel() -> None:
    """Print the ``CTAPP_DEV_TUNNEL=1`` banner (once per process) to stderr and stdout."""
    banner = auth.startup_warning()
    if banner and not _TUNNEL_WARNED["done"]:
        _TUNNEL_WARNED["done"] = True
        print(banner, file=sys.stderr, flush=True)
        print(f"[ctapp] {auth.TUNNEL_WARNING}", flush=True)


def main() -> None:
    import uvicorn

    host = os.environ.get("HOST", "127.0.0.1" if auth.dev_mode() else "0.0.0.0")
    auth.check_bind_host(host)
    _warn_dev_tunnel()
    uvicorn.run(app, host=host, port=int(os.environ.get("PORT", "8080")))


if __name__ == "__main__":
    main()
