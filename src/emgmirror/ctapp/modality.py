"""Modality routing for CT app uploads.

Decides how an upload is handled once intake has produced the canonical volume:

* CT: the existing segmentation + meshing pipeline (unchanged).
* MR (ANN-84): a volumetric series (see :func:`classify_mr`) is segmented with TotalSegmentator ``total_mr``
  (+ ``body_mr``; Apache-2.0, see ``ctseg.allowlist``) and meshed like CT (:func:`mr_model_plan`). A 2D
  multi-slice ("thick-slice") series, or a volumetric one whose segmentation is unavailable or fails, gets a
  volume-only result (:func:`write_volume_only_result`) with data-driven display windows; a failed or unavailable
  segmentation adds a plain notice and never fails the job. MR results carry no HU wording: MR intensities are
  arbitrary scanner units and their display windows come from the data.
* X-ray (CR / DX DICOM, PNG, JPEG; ANN-65): no segmentation or meshing; a 2D display image with a
  ``kind: "xray_2d"`` manifest (:func:`write_xray_result`).

DICOM uploads report their modality from the Modality tag. NIfTI / NRRD / MHA uploads carry
no modality, so the client may pass a hint (``modality=MR``); without one they are treated as CT.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import re
import shutil
from pathlib import Path

DEFAULT_MODALITY = "CT"
XRAY_MODALITIES = frozenset({"CR", "DX", "XR"})
# Hints accepted on job creation / start. "MRI" is accepted as a spelling of MR.
MODALITY_ALIASES = {"CT": "CT", "MR": "MR", "MRI": "MR", "CR": "CR", "DX": "DX", "XR": "XR"}
# X-ray images that did not reach the X-ray adapter (several images, or X-ray mixed into a series ZIP).
XRAY_MESSAGE = "Upload one X-ray at a time, as a single DICOM file, PNG or JPEG."
# A 3D volume file uploaded with an X-ray hint.
XRAY_VOLUME_MESSAGE = "This file is a 3D volume, not an X-ray. Upload the X-ray as a single DICOM file, PNG or JPEG."
XRAY_ROUTE = "xray"
XRAY_KIND = "xray_2d"
XRAY_REFERENCE_NOTE = (
    "A single X-ray is a 2D image. Any 3D body shown with it is reference anatomy from a public dataset, "
    "not the patient's own anatomy."
)
LIMITED_3D_WARNING = "Limited 3D: this series is not volumetric"
# Units of MR intensities in the intake record and manifests. No "HU" wording on MR results (ANN-84).
MR_INTENSITY_UNITS = "MR signal intensity (arbitrary scanner units)"

# ANN-84: MR 3D reconstruction. ``CTAPP_MR_SEGMENTATION=0`` keeps every MR upload volume-only.
MR_SEGMENTATION_ENV = "CTAPP_MR_SEGMENTATION"
# ``minimal``: the base model (total_mr) plus body_mr only. The ``skeletal`` profile and MOOSE are CT-only, and
# the planner schedules no region subtasks for MR (only total_mr and body_mr have open MR weights).
MR_SEGMENTATION_PROFILE = "minimal"
MR_MODELS = ("totalsegmentator:total_mr", "totalsegmentator:body_mr")
MR_MODEL_LICENCE = "Apache-2.0"
MR_MODEL_NOTE = (
    "3D model built automatically from an MRI scan (TotalSegmentator total_mr). MRI models cover fewer "
    "structures than CT models and can contain errors."
)
# Plain notices for a volumetric MR series that ends volume-only (shown next to the images).
MR_NOTICE_UNAVAILABLE = (
    "No 3D model: the MRI segmentation model is not available on this server. "
    "The scan is shown as a 3D volume and as slices."
)
MR_NOTICE_FAILED = (
    "No 3D model: automatic MRI segmentation did not finish for this scan. "
    "The scan is shown as a 3D volume and as slices."
)
# Engine / QC text that mentions HU (CT units) is not carried into MR manifests.
HU_WORDING = re.compile(r"\bHU\b|Hounsfield")

# MR volumetric classifier: a series is "volumetric" when its slices are close to the in-plane
# resolution and there are enough of them to form a 3D view. Otherwise it is "2d_multislice".
MR_MAX_SLICE_TO_INPLANE_RATIO = 2.0
MR_MIN_VOLUMETRIC_SLICES = 40
MR_CLASSIFIER_RULE = (
    f"volumetric when slice_spacing_mm <= {MR_MAX_SLICE_TO_INPLANE_RATIO:g} x in-plane spacing "
    f"and slice_count >= {MR_MIN_VOLUMETRIC_SLICES}; otherwise 2d_multislice. The slice axis is the "
    "axis with the largest spacing (ties: the last axis); in-plane spacing is the mean of the other two."
)

# Display window hints for MR: intensity percentiles over foreground voxels.
MR_WINDOW_LOW_PERCENTILE = 1.0
MR_WINDOW_HIGH_PERCENTILE = 99.0
MR_WINDOW_MAX_SAMPLES = 2_000_000
MR_WINDOW_MIN_FOREGROUND_FRACTION = 0.05


def normalize_modality(value: str | None, *, default: str | None = DEFAULT_MODALITY) -> str | None:
    """Canonical modality code for a hint or DICOM tag value; ``default`` when empty.

    Raises ``ValueError`` for an unrecognized hint.
    """
    if value is None or not str(value).strip():
        return default
    key = str(value).strip().upper()
    if key not in MODALITY_ALIASES:
        raise ValueError(
            f"Unknown modality '{value}'. Use one of: {', '.join(sorted(set(MODALITY_ALIASES.values())))}."
        )
    return MODALITY_ALIASES[key]


def classify_mr(spacing_xyz, size_xyz) -> dict:
    """Classify an MR grid as ``volumetric`` or ``2d_multislice`` from spacing and slice count."""
    spacing = [float(v) for v in spacing_xyz]
    size = [int(v) for v in size_xyz]
    slice_axis = max(range(3), key=lambda i: (spacing[i], i))
    inplane_axes = [i for i in range(3) if i != slice_axis]
    inplane = sum(spacing[i] for i in inplane_axes) / 2.0
    slice_spacing = spacing[slice_axis]
    slices = size[slice_axis]
    ratio = slice_spacing / inplane if inplane > 0 else math.inf
    volumetric = ratio <= MR_MAX_SLICE_TO_INPLANE_RATIO and slices >= MR_MIN_VOLUMETRIC_SLICES
    return {
        "classification": "volumetric" if volumetric else "2d_multislice",
        "rule": MR_CLASSIFIER_RULE,
        "thresholds": {
            "max_slice_to_inplane_ratio": MR_MAX_SLICE_TO_INPLANE_RATIO,
            "min_slices": MR_MIN_VOLUMETRIC_SLICES,
        },
        "measured": {
            "slice_axis": "xyz"[slice_axis],
            "slice_spacing_mm": slice_spacing,
            "inplane_spacing_mm": inplane,
            "slice_to_inplane_ratio": round(ratio, 4) if math.isfinite(ratio) else None,
            "slice_count": slices,
        },
    }


def window_hints(image) -> dict:
    """Data-driven display window (percentiles) for a non-HU image."""
    import numpy as np
    import SimpleITK as sitk

    arr = sitk.GetArrayViewFromImage(image).ravel()
    step = max(1, arr.size // MR_WINDOW_MAX_SAMPLES)
    sample = np.asarray(arr[::step], dtype=np.float64)
    sample = sample[np.isfinite(sample)]
    population = "all voxels"
    if sample.size:
        foreground = sample[sample > sample.min()]
        if foreground.size >= MR_WINDOW_MIN_FOREGROUND_FRACTION * sample.size:
            sample, population = foreground, "voxels above the image minimum (background excluded)"
    if not sample.size:
        lo = hi = 0.0
    else:
        lo, hi = (float(v) for v in np.percentile(sample, [MR_WINDOW_LOW_PERCENTILE, MR_WINDOW_HIGH_PERCENTILE]))
    if hi <= lo:
        hi = lo + 1.0
    return {
        "method": f"percentile p{MR_WINDOW_LOW_PERCENTILE:g}-p{MR_WINDOW_HIGH_PERCENTILE:g}",
        "population": population,
        "sample_stride": step,
        "low": lo,
        "high": hi,
        "centre": (lo + hi) / 2.0,
        "width": hi - lo,
    }


def annotate_intake(info: dict, modality: str, canonical: Path) -> dict:
    """Add modality-specific fields to the intake record (in place)."""
    info["modality"] = modality
    if modality != "MR":
        return info
    import SimpleITK as sitk

    image = sitk.ReadImage(str(canonical))
    info["intensity_units"] = MR_INTENSITY_UNITS
    info["mr_classification"] = classify_mr(image.GetSpacing(), image.GetSize())
    info["display_window_hints"] = window_hints(image)
    return info


def select_dicom_series(series: list) -> tuple[object, str, str]:
    """Pick the series to load from a DICOM upload: ``(series, modality, reason)``.

    A volumetric CT series wins and uses the existing CT policy. Otherwise a loadable MR series is
    chosen (classifier-volumetric first, then finest voxel volume, then most slices). X-ray-only uploads
    raise :data:`XRAY_MESSAGE` before any pixels are read.
    """
    from emgmirror.ct import dicom

    def mod(s) -> str:
        return (s.modality or "").strip().upper()

    if any(s.volumetric and mod(s) == "CT" and s.slice_spacing for s in series):
        selected, reason = dicom.choose_primary(series)
        return selected, "CT", reason
    mr = [s for s in series if mod(s) == "MR" and s.volumetric and s.slice_spacing]
    if mr:
        def key(s):
            longest = max(len(k) for k in s.stacks)
            ps_row, ps_col = s.pixel_spacing
            cls = classify_mr((ps_col, ps_row, abs(s.slice_spacing)), (s.cols, s.rows, longest))
            voxel = ps_row * ps_col * abs(s.slice_spacing)
            return (cls["classification"] == "volumetric", -voxel, longest)

        best = max(mr, key=key)
        reason = (
            f"series {best.number} ('{best.description}') chosen among {len(mr)} loadable MR series: "
            "classifier-volumetric first, then finest voxel volume, then most slices."
        )
        return best, "MR", reason
    modalities = {mod(s) for s in series}
    if modalities & XRAY_MODALITIES and not modalities & {"CT", "MR"}:
        raise ValueError(XRAY_MESSAGE)
    if "MR" in modalities:
        raise ValueError(
            "No loadable MR series found (need a stack of at least 8 slices with consistent geometry)."
        )
    selected, reason = dicom.choose_primary(series)  # raises the existing plain CT error
    return selected, "CT", reason


# ---------------------------------------------------------------------------
# Server-side routing helpers (kept here so ``server._process`` only gains a short branch)
# ---------------------------------------------------------------------------

def route_for(job_dir: Path) -> str:
    """``"CT"``, ``"MR"`` or :data:`XRAY_ROUTE` from the job's intake record.

    An X-ray route needs the X-ray adapter's record (``kind: "xray_2d"``); a CR/DX modality without it
    raises the plain X-ray message.
    """
    intake_file = job_dir / "intake.json"
    info = json.loads(intake_file.read_text(encoding="utf-8")) if intake_file.exists() else {}
    if info.get("kind") == XRAY_KIND:
        return XRAY_ROUTE
    modality = normalize_modality(info.get("modality"), default=DEFAULT_MODALITY)
    if modality in XRAY_MODALITIES:
        raise ValueError(XRAY_MESSAGE)
    return modality


def _intake(job_dir: Path) -> dict:
    f = job_dir / "intake.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}


def mr_segmentation_enabled() -> bool:
    """``CTAPP_MR_SEGMENTATION`` (read per job): anything but 0 / false / no enables MR 3D reconstruction."""
    return os.environ.get(MR_SEGMENTATION_ENV, "1").strip().lower() not in {"0", "false", "no"}


def segmentation_engine_available() -> bool:
    """True when the TotalSegmentator package can be imported by the segmentation subprocess."""
    try:
        return importlib.util.find_spec("totalsegmentator") is not None
    except (ImportError, ValueError):
        return False


def mr_model_plan(job_dir: Path) -> dict:
    """Whether an MR job gets a 3D model (ANN-84), from its intake record.

    ``{"planned": bool, "status": ..., "reason": ..., "notice": str | None, "error_class": str | None}``:

    * ``planned``     - volumetric series, enabled, engine importable: segment with total_mr and mesh.
    * ``not_volumetric`` - a 2D multi-slice series: volume-only, with the "Limited 3D" notice.
    * ``disabled``    - ``CTAPP_MR_SEGMENTATION=0``: volume-only, as before ANN-84.
    * ``unavailable`` - the engine is not installed: volume-only with :data:`MR_NOTICE_UNAVAILABLE`.
    """
    classification = (_intake(job_dir).get("mr_classification") or {}).get("classification")
    if classification != "volumetric":
        return {"planned": False, "status": "not_volumetric", "notice": None, "error_class": None,
                "reason": "This MR series is not volumetric (thick slices or too few slices), so no 3D model is "
                          "built; it is shown as a volume and as slices."}
    if not mr_segmentation_enabled():
        return {"planned": False, "status": "disabled", "notice": None, "error_class": None,
                "reason": "MR segmentation is switched off on this server; the scan is shown as a volume only."}
    if not segmentation_engine_available():
        return {"planned": False, "status": "unavailable", "notice": MR_NOTICE_UNAVAILABLE,
                "error_class": "model_unavailable",
                "reason": "The MR segmentation engine (TotalSegmentator) is not installed on this server."}
    return {"planned": True, "status": "planned", "notice": None, "error_class": None,
            "reason": "Volumetric MR series: segmented with TotalSegmentator total_mr and body_mr, then meshed."}


def mr_failure_notice(error_class: str) -> str:
    """The plain notice for a volumetric MR series whose segmentation or meshing did not finish."""
    return MR_NOTICE_UNAVAILABLE if error_class == "model_unavailable" else MR_NOTICE_FAILED


def without_hu_wording(items) -> list[str]:
    """Drop strings that mention HU / Hounsfield (CT-only engine checks) from an MR warning list."""
    return [w for w in (items or []) if isinstance(w, str) and not HU_WORDING.search(w)]


def write_volume_only_result(job: str, job_dir: Path, volume: Path, *, segmentation: dict | None = None) -> dict:
    """Write ``result/`` with the canonical volume and a volume-only manifest (no segmentation, no meshes).

    The image is published under ``volumes.ct`` (the key the viewer loads) and ``volumes.image`` (a
    modality-neutral alias pointing to the same file). ``segmentation`` (ANN-84) records why an MR series has no
    3D model: ``{"status", "reason", "notice"?, "error_class"?}``, e.g. from :func:`mr_model_plan` or a failed
    total_mr run; its ``notice`` is shown with the images.
    """
    from emgmirror.ctmesh.geometry import AXES_NOTE, LPS_TO_GLTF

    res = job_dir / "result"
    res.mkdir(parents=True, exist_ok=True)
    shutil.copy2(volume, res / "ct.nii.gz")
    info = _intake(job_dir)
    modality = info.get("modality", "MR")
    classification = info.get("mr_classification")
    warnings = []
    if classification and classification.get("classification") != "volumetric":
        warnings.append(LIMITED_3D_WARNING)
    seg = dict(segmentation or {})
    if seg.get("notice"):
        warnings.append(seg["notice"])
    processing = {
        "segmentation": "skipped",
        "meshing": "skipped",
        "reason": seg.get("reason") or f"{modality} uploads are shown as a volume only.",
        "warnings": warnings,
    }
    if seg.get("status"):
        processing["mr_model"] = {"status": seg["status"], "error_class": seg.get("error_class")}
        if seg["status"] in ("failed", "unavailable"):
            processing["segmentation"] = seg["status"]
    manifest = {
        "version": 1,
        "units": "m",
        "axes": AXES_NOTE,
        "lps_to_gltf": LPS_TO_GLTF.tolist(),
        "kind": "volume_only",
        "modality": modality,
        "classification": classification,
        "display_window_hints": info.get("display_window_hints"),
        "intensity_units": info.get("intensity_units"),
        "structures": [],
        "volumes": {"ct": "ct.nii.gz", "image": "ct.nii.gz"},
        "warnings": warnings,
        "intake": info,
        "processing": processing,
        "study": {"study_date": None, "series_description": f"Uploaded {modality}", "study_hash": job[:12]},
    }
    tmp = res / "manifest.json.tmp"
    tmp.write_text(json.dumps(manifest), encoding="utf-8")
    tmp.replace(res / "manifest.json")
    return manifest


def mr_model_fields(job_dir: Path, manifest: dict, *, draft: bool = False) -> dict:
    """Make a meshed MR manifest (final or draft) honest about its modality (ANN-84), in place.

    Sets ``modality: "MR"``, the classification, data-driven display windows and MR intensity units, records the
    models and their licence, and removes HU wording that the CT-oriented engine checks put into warnings.
    """
    info = _intake(job_dir)
    manifest["modality"] = "MR"
    manifest["kind"] = "model"
    manifest["classification"] = info.get("mr_classification")
    manifest["display_window_hints"] = info.get("display_window_hints")
    manifest["intensity_units"] = MR_INTENSITY_UNITS
    manifest["model_note"] = MR_MODEL_NOTE
    manifest["warnings"] = without_hu_wording(manifest.get("warnings"))
    manifest.setdefault("volumes", {})["image"] = manifest.get("volumes", {}).get("ct", "ct.nii.gz")
    if not draft:
        proc = manifest.setdefault("processing", {})
        proc["warnings"] = without_hu_wording(proc.get("warnings"))
        proc["segmentation_models"] = [{"source": s, "licence": MR_MODEL_LICENCE} for s in MR_MODELS]
        proc["mr_model"] = {"status": "built", "error_class": None}
    manifest["study"] = {"study_date": None, "series_description": "Uploaded MR",
                         "study_hash": (manifest.get("study") or {}).get("study_hash")}
    return manifest


def write_xray_result(job: str, job_dir: Path) -> dict:
    """Write ``result/manifest.json`` for an X-ray job (``kind: "xray_2d"``). ``result/xray.png`` is already
    written by the intake adapter. Everything here comes from the allowlisted intake record."""
    info = json.loads((job_dir / "intake.json").read_text(encoding="utf-8"))
    res = job_dir / "result"
    image = info["display"]["file"]
    if not (res / image).is_file():
        raise ValueError("The X-ray display image is missing.")
    from emgmirror.ctapp import xray_regions

    # ANN-67 contract for the viewer: the resolver's pre-fill, notice codes, the display image and whether the
    # input was a photo (PNG / JPEG). Records written before ANN-67 are resolved from their allowlisted tags.
    xray = {
        **info["xray"],
        "resolved": info.get("resolved") or xray_regions.resolve(info["xray"]),
        "notices": list(info.get("notices", [])),
        "image": {"file": image, "width": info["xray"]["columns"], "height": info["xray"]["rows"]},
        "is_photo": bool(info.get("is_photo", info.get("source_format") in ("PNG", "JPEG"))),
    }
    if info.get("xray_confirmed"):
        xray["confirmed"] = info["xray_confirmed"]
    spacing_source = next((k for k in ("PixelSpacing", "ImagerPixelSpacing") if xray.get(k)), None)
    manifest = {
        "version": 1,
        "kind": XRAY_KIND,
        "modality": info["modality"],
        "image": image,
        "dimensions": {"rows": xray["rows"], "columns": xray["columns"]},
        "pixel_spacing_mm": xray[spacing_source] if spacing_source else None,
        "pixel_spacing_source": spacing_source,
        "pixel_spacing_note": "Row and column spacing of xray.png, for aspect ratio only; not a calibrated size.",
        "xray": xray,
        "reference_anatomy": {"patient_specific_3d": False, "note": XRAY_REFERENCE_NOTE},
        "structures": [],
        "volumes": {},
        "warnings": list(info.get("warnings", [])),
        "intake": info,
        "processing": {
            "segmentation": "skipped",
            "meshing": "skipped",
            "reason": "An X-ray is a single 2D image: it is shown as an image; no 3D model is built from it.",
        },
        "study": {"study_date": None, "series_description": "Uploaded X-ray", "study_hash": job[:12]},
    }
    tmp = res / "manifest.json.tmp"
    tmp.write_text(json.dumps(manifest), encoding="utf-8")
    tmp.replace(res / "manifest.json")
    return manifest
