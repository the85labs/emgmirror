"""The doctor's case library (ANN-82, DW-1): "My cases", one-tap open and last-view restore.

``GET /api/cases`` lists every job the signed-in user owns (CT, MR, X-ray), newest first. To stay fast with many
jobs it never opens a scan, manifest or log per request: each job folder keeps a small ``summary.json`` written by
:func:`refresh` whenever the job's status changes (``server._status``), when it finishes, when an X-ray region is
confirmed and when the user edits the case (``PATCH /api/cases/{job}``). Listing reads only those summaries.

There is deliberately **no owner index outside the job folders**: such a file would name job ids and survive a
delete, which ANN-30 forbids (a deleted job leaves no file naming it). ``summary.json`` carries the job's
``owner_id`` so listing can filter without reading ``status.json``; everything lives in the job folder and is
removed with it.

Files in the job folder:

* ``case.json``   - what the user sets: ``label`` (free text, at most ``MAX_LABEL`` characters) and ``last_view``
                    (one of ``LAST_VIEWS``: which viewer mode to reopen the case in).
* ``summary.json`` - derived; rebuilt by :func:`refresh`, never edited by hand.
* ``result/thumb.png`` - :func:`make_thumbnail`: a small grey-scale picture (at most ``THUMB_MAX_PX`` per side,
                    at most ``THUMB_MAX_BYTES``) with no text, made once from the volume (CT: coronal maximum
                    intensity projection in a bone window; MR: a middle slice) or from the X-ray display image.

``shared`` is always ``False`` for now; second-opinion sharing (another story) will set it.
"""
from __future__ import annotations

import io
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

SUMMARY_FILE = "summary.json"
CASE_FILE = "case.json"
THUMB_FILE = "thumb.png"
THUMB_MAX_PX = 160
THUMB_MAX_BYTES = 30 * 1024
MAX_LABEL = 80
SUMMARY_VERSION = 1
# viewer modes a case can reopen in: the 3D viewer's tabs and the X-ray viewer's modes
LAST_VIEWS = ("model", "volume", "slices", "xray:body", "xray:side", "xray:xray")
# job step -> rough progress for the library's progress bar (the steps of ``server.STEPS``)
STEP_PROGRESS = {"received": 0.05, "reading": 0.15, "preview_ready": 0.3, "segmenting": 0.5, "building 3D": 0.8,
                 "done": 1.0}
PUBLIC_FIELDS = ("job", "created", "updated", "modality", "kind", "region", "region_source", "regions", "state",
                 "step", "progress", "error_class", "label", "last_view", "thumbnail", "shared")
_LOCK = threading.Lock()


# ------------------------------------------------------------------ small file helpers
def _read_json(f: Path) -> dict:
    try:
        doc = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return doc if isinstance(doc, dict) else {}


def _write_json(f: Path, doc: dict) -> None:
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    tmp.replace(f)


def _iso(ts) -> str | None:
    if not isinstance(ts, (int, float)):
        return None
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


# ------------------------------------------------------------------ what a job is
def _modality(d: Path, st: dict) -> str | None:
    """``"CT"``, ``"MR"`` or ``"XR"``: the routed kind once intake ran, else the user's hint or the upload type."""
    kind = st.get("kind")
    if kind == "xray":
        return "XR"
    if kind in ("CT", "MR"):
        return kind
    hint = st.get("modality_hint")
    if hint in ("CT", "MR"):
        return hint
    if next(iter(d.glob("upload.png")), None) or next(iter(d.glob("upload.jp*g")), None):
        return "XR"
    return None


def _xray_region(d: Path) -> tuple[str | None, str | None]:
    """The X-ray's body area: the user's confirmed choice (``xray_confirmed``) or, until then, what the file's
    own tags suggest (``resolved``). Returns ``(display name, "confirmed" | "file")``."""
    from emgmirror.ctapp import xray_regions

    info = _read_json(d / "intake.json")
    chosen = info.get("xray_confirmed")
    source = "confirmed"
    if not chosen or not chosen.get("region"):
        chosen, source = info.get("resolved") or {}, "file"
    region = chosen.get("region")
    if not region:
        return None, None
    entry = xray_regions.regions().get(region) or {}
    name = entry.get("display") or str(region).replace("_", " ").capitalize()
    side = {"L": "left", "R": "right", "B": "both sides"}.get(chosen.get("side"))
    return (f"{name}, {side}" if side else name), source


def _ct_regions(manifest: dict) -> list[str]:
    """Body regions the segmentation found (``processing.detected_regions``), as display names."""
    detected = (manifest.get("processing") or {}).get("detected_regions") or {}
    return [str(k).replace("_", " ").capitalize() for k in detected]


def _details(d: Path, st: dict, modality: str | None) -> dict:
    """The parts of a summary that need the job's result files (read only on a deep refresh)."""
    out: dict = {"kind": None, "region": None, "region_source": None, "regions": []}
    if modality == "XR":
        out["kind"] = "xray_2d"
        out["region"], out["region_source"] = _xray_region(d)
        return out
    manifest = _read_json(d / "result" / "manifest.json") if st.get("state") == "done" else {}
    if modality == "MR":
        out["kind"] = manifest.get("kind") or "volume_only"
    elif modality == "CT":
        out["kind"] = manifest.get("kind") or "mesh"
        out["regions"] = _ct_regions(manifest)
        if out["regions"]:
            out["region"], out["region_source"] = ", ".join(out["regions"]), "detected"
    return out


def build(d: Path, st: dict | None = None, previous: dict | None = None, deep: bool = True) -> dict:
    """The summary of the job in folder ``d``. ``deep=False`` reuses ``previous``'s result-derived fields (kind,
    region) so a status change costs two small reads; a deep build reads ``intake.json`` and the manifest once."""
    st = _read_json(d / "status.json") if st is None else st
    case = _read_json(d / CASE_FILE)
    modality = _modality(d, st)
    prev = previous or {}
    if deep or prev.get("modality") != modality or "kind" not in prev:
        details = _details(d, st, modality)
    else:
        details = {k: prev.get(k) for k in ("kind", "region", "region_source", "regions")}
    state, step = st.get("state"), st.get("step")
    progress = 1.0 if state == "done" else STEP_PROGRESS.get(step, 0.0)
    created = st.get("created")
    return {
        "version": SUMMARY_VERSION,
        "job": d.name,
        "owner_id": st.get("owner_id"),
        "created_ts": created if isinstance(created, (int, float)) else None,
        "created": _iso(created),
        "updated": _iso(st.get("updated")),
        "modality": modality,
        **details,
        "state": state,
        "step": step,
        "progress": progress,
        "preview_ready": bool((st.get("preview") or {}).get("ready")),
        "error_class": st.get("error_class") if state == "failed" else None,
        "label": case.get("label"),
        "last_view": case.get("last_view"),
        "thumb": (d / "result" / THUMB_FILE).is_file(),
        "shared": False,
    }


def refresh(d: Path, st: dict | None = None, deep: bool = False) -> dict | None:
    """Rewrite ``summary.json`` of job folder ``d``. Never raises: the library is a convenience, never a reason
    for a job step to fail (a missing or stale summary is rebuilt on the next listing)."""
    try:
        if not d.is_dir():
            return None
        with _LOCK:
            prev = _read_json(d / SUMMARY_FILE)
            doc = build(d, st, prev, deep=deep or not prev)
            _write_json(d / SUMMARY_FILE, doc)
        return doc
    except Exception as e:  # noqa: BLE001
        print(f"[ctapp] case summary failed: {type(e).__name__}", flush=True)
        return None


def public(summary: dict) -> dict:
    """The client view of a summary: no ``owner_id``; the thumbnail as a URL."""
    out = {k: summary.get(k) for k in PUBLIC_FIELDS if k != "thumbnail"}
    out["thumbnail"] = f"/results/{summary['job']}/{THUMB_FILE}" if summary.get("thumb") else None
    out["shared"] = bool(summary.get("shared", False))
    out["preview_ready"] = bool(summary.get("preview_ready"))
    return out


def list_cases(root: Path, owner: str) -> list[dict]:
    """Every job under ``root`` owned by ``owner``, newest first (public view). Reads one small summary per job;
    a job without one (made before ANN-82) gets it built once here."""
    found = []
    try:
        entries = list(os.scandir(root))
    except FileNotFoundError:
        return []
    for e in entries:
        if not e.is_dir():
            continue
        d = Path(e.path)
        s = _read_json(d / SUMMARY_FILE)
        if not s or s.get("version") != SUMMARY_VERSION:
            s = refresh(d, deep=True) or {}
        if s and s.get("owner_id") == owner:
            found.append(s)
    found.sort(key=lambda s: (s.get("created_ts") or 0, s.get("job", "")), reverse=True)
    return [public(s) for s in found]


# ------------------------------------------------------------------ user edits
class CaseError(ValueError):
    pass


def update(d: Path, body) -> dict:
    """Apply ``{"label": str | null, "last_view": str}`` (either or both) to ``case.json``; return the public case."""
    if not isinstance(body, dict) or not body or set(body) - {"label", "last_view"}:
        raise CaseError("Send label and/or last_view.")
    with _LOCK:
        case = _read_json(d / CASE_FILE)
        if "label" in body:
            label = body["label"]
            if label is not None and not isinstance(label, str):
                raise CaseError("The label must be text.")
            label = " ".join((label or "").split())  # one line, no control characters
            if len(label) > MAX_LABEL:
                raise CaseError(f"The label can be at most {MAX_LABEL} characters.")
            if label:
                case["label"] = label
            else:
                case.pop("label", None)
        if "last_view" in body:
            if body["last_view"] not in LAST_VIEWS:
                raise CaseError(f"last_view must be one of: {', '.join(LAST_VIEWS)}.")
            case["last_view"] = body["last_view"]
        case["updated"] = time.time()
        _write_json(d / CASE_FILE, case)
    doc = refresh(d)
    if doc is None:
        raise CaseError("The case could not be updated.")
    return public(doc)


# ------------------------------------------------------------------ thumbnails
def _fit(width_mm: float, height_mm: float) -> tuple[int, int]:
    scale = THUMB_MAX_PX / max(width_mm, height_mm, 1e-6)
    return max(8, round(width_mm * scale)), max(8, round(height_mm * scale))


def _volume_picture(src: Path, modality: str):
    """A 2D grey-scale picture of the volume (PIL image), oriented as radiology shows it: superior up, the
    patient's right on the left. CT: coronal maximum intensity projection, bone window. MR: the middle coronal
    slice with a 1-99 percentile window. A thin stack (few slices) is shown as its middle axial slice."""
    import numpy as np
    import SimpleITK as sitk
    from PIL import Image

    img = sitk.DICOMOrient(sitk.ReadImage(str(src)), "LPS")
    arr = sitk.GetArrayViewFromImage(img)  # z (inferior->superior), y (anterior->posterior), x (right->left)
    sx, sy, sz = img.GetSpacing()
    nz, ny, nx = arr.shape
    thin = nz * sz < 0.35 * max(nx * sx, ny * sy) or nz < 8
    if thin:  # axial: anterior up, patient right on the left
        plane = np.asarray(arr[nz // 2], dtype=np.float32)
        w_mm, h_mm = nx * sx, ny * sy
    else:
        if modality == "CT":
            plane = np.asarray(arr.max(axis=1), dtype=np.float32)
        else:
            plane = np.asarray(arr[:, ny // 2, :], dtype=np.float32)
        plane = plane[::-1]  # superior at the top
        w_mm, h_mm = nx * sx, nz * sz
    if modality == "CT":
        lo, hi = -100.0, 1400.0
    else:
        finite = plane[np.isfinite(plane)]
        lo, hi = (np.percentile(finite, [1, 99]) if finite.size else (0.0, 1.0))
        hi = hi if hi > lo else lo + 1.0
    pix = np.clip((np.nan_to_num(plane) - lo) / (hi - lo) * 255.0, 0, 255).astype(np.uint8)
    return Image.fromarray(pix).resize(_fit(w_mm, h_mm), Image.LANCZOS)


def _png(picture) -> bytes:
    for px in (THUMB_MAX_PX, 128, 96, 64):
        pic = picture.copy()
        pic.thumbnail((px, px))
        buf = io.BytesIO()
        pic.save(buf, "PNG", optimize=True)  # PIL writes no text chunks: no metadata in the file
        if buf.tell() <= THUMB_MAX_BYTES:
            return buf.getvalue()
    return buf.getvalue()


def make_thumbnail(d: Path, force: bool = False) -> bool:
    """Write ``result/thumb.png`` once (unless ``force``). True when a thumbnail exists afterwards. Never raises."""
    res = d / "result"
    out = res / THUMB_FILE
    if out.is_file() and not force:
        return True
    try:
        st = _read_json(d / "status.json")
        modality = _modality(d, st)
        if modality == "XR":
            from PIL import Image

            src = res / "xray.png"
            if not src.is_file():
                return False
            with Image.open(src) as im:
                im.draft("L", (THUMB_MAX_PX * 2, THUMB_MAX_PX * 2))
                picture = im.convert("L")
                picture.thumbnail((THUMB_MAX_PX, THUMB_MAX_PX), Image.LANCZOS)
        else:
            src = next((res / n for n in ("ct_render.nii.gz", "ct_preview.nii.gz", "ct.nii.gz") if (res / n).is_file()),
                       None)
            if src is None:
                return False
            picture = _volume_picture(src, modality or "CT")
        data = _png(picture)
        tmp = out.with_name(out.name + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(out)
        return True
    except Exception as e:  # noqa: BLE001 - a thumbnail is a convenience, never a job failure
        print(f"[ctapp] thumbnail failed: {type(e).__name__}", flush=True)
        return False
