"""X-ray result manifest v2 (``kind: "xray_reference"``) and the confirm step (ANN-67 X3b).

Design: ANN-67_design.md section 1 (contract) and section 2 (confirm API). Types for the viewer:
``web/ct-viewer/src/xray/contract.ts``.

* :func:`write_manifest` turns the allowlisted intake record (ANN-65) into ``result/manifest.json``: the region
  catalogue (:mod:`xray_catalogue`), ``images[0]`` with ``prefill`` = the ANN-66 resolver output, ``confirmed`` and
  ``highlight`` still null, and coded warnings.
* :func:`confirm` validates a user's region / view / side for one image, fills ``confirmed`` and ``highlight``,
  rewrites the manifest atomically and appends the choice to ``intake.json`` ``confirmations[]`` (the audit trail).
* :func:`zip_other_files` tells the server when a ZIP holds an X-ray image plus other files (product rule, 3 Dec).

Privacy: everything written here comes from the intake record (vocabulary terms and codes only, ANN-65 R2), the
resolver (ids and fixed sentences, ANN-66 R4) and the user's choice (validated ids). No names, IDs, dates,
institutions or free text. Research use, not for diagnosis.
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from emgmirror.ctapp import xray_catalogue, xray_regions

KIND = "xray_reference"
VERSION = 2
VIEWS = xray_catalogue.VIEWS  # AP, PA, LAT, OBL, OTHER
SIDES = ("L", "R", "B")
REFERENCE = {
    "id": "bonehub-visible-human-v1",
    "label": "Reference skeleton",
    "glb": "/demo/whole-skeleton/combined_web.glb",
    "manifest": "/demo/whole-skeleton/manifest.json",
    "attribution": "/demo/whole-skeleton/SOURCE.txt",
    "adult": True,
}
REFERENCE_NOTE = ("A single X-ray is a 2D image. Any 3D body shown with it is reference anatomy from a public dataset, "
                  "not the patient's own anatomy.")
PROCESSING = {"segmentation": "skipped", "meshing": "skipped",
              "reason": "An X-ray is a 2D image; no 3D model is built from it."}

# Warning codes (contract.ts WarningCode). The text is a fallback; the viewer shows its own copy (src/xray/copy.ts).
WARNING_TEXT = {
    "burned_in": "This image may have names or details printed on it.",
    "for_processing": "This is a raw detector image and may look washed out.",
    "multiframe_first_only": "This file has several frames; showing the first.",
    "photo_distortion": "Photos of X-ray films can be distorted.",
    "elbow_partial": "The reference model's elbow joint is incomplete. The highlighted area is approximate.",
    "adult_reference": "The reference skeleton is an adult. Children's bones look different on X-rays.",
    "orientation_not_verified": "Orientation not verified.",
}

# Confirm API messages (design section 2, exact).
MSG_REGION = "Choose a body area from the list."
MSG_SIDE_MISSING = "Which side is this X-ray of?"
MSG_NO_SIDE = "This body area has no side."
MSG_VIEW = "Choose a view: AP, PA, Lateral, Oblique or Other."
MSG_NOT_XRAY = "This job has no X-ray to confirm."

# Product rule (harshit-pm, 3 Dec): a ZIP with an X-ray image plus any other file is refused with this exact copy.
ZIP_OTHER_FILES_MESSAGE = "This ZIP contains other files. Please upload just the X-ray image file (.dcm, .png or .jpg)."
ONE_AT_A_TIME_MESSAGE = "One X-ray at a time for now. Upload the next one after this."

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


class ConfirmError(Exception):
    """A confirm request that cannot be applied; ``status`` is the HTTP status, ``str()`` the plain message."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _lock(job_dir: Path) -> threading.Lock:
    key = str(Path(job_dir).resolve())
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(key, threading.Lock())


def _write_json(path: Path, doc: dict) -> None:
    """Atomic write: a viewer polling the result folder never reads half a file."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(doc, indent=1), encoding="utf-8")
    tmp.replace(path)


def _warning(code: str) -> dict:
    return {"code": code, "text": WARNING_TEXT[code]}


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---------------------------------------------------------------------------------------------------- manifest
def image_warnings(info: dict, region: str | None) -> list[dict]:
    """Per-image warning codes from the intake record (fixed intake sentences -> codes) and the region."""
    from emgmirror.ctapp import intake

    texts = set(info.get("warnings") or [])
    codes = []
    if intake.XRAY_BURNED_IN_WARNING in texts:
        codes.append("burned_in")
    if intake.XRAY_FOR_PROCESSING_WARNING in texts:
        codes.append("for_processing")
    if intake.XRAY_MULTIFRAME_WARNING in texts:
        codes.append("multiframe_first_only")
    if info.get("source_format") in ("PNG", "JPEG"):  # a photo of a film cannot be told apart from a scan
        codes.append("photo_distortion")
    if not _orientation(info):
        codes.append("orientation_not_verified")
    if region == "elbow":
        codes.append("elbow_partial")
    return [_warning(c) for c in codes]


def _orientation(info: dict) -> list[str] | None:
    value = (info.get("xray") or {}).get("PatientOrientation")
    return list(value) if isinstance(value, (list, tuple)) and len(value) == 2 else None


def prefill(xray: dict) -> dict:
    """The ANN-66 resolver output for the intake's vocabulary fields (keys unchanged), plus ``conflict``."""
    md = {k: xray.get(k) for k in ("BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality")}
    if xray.get("description_hint"):
        md["description_hint"] = xray["description_hint"]
    out = xray_regions.resolve(md)
    image_lat, series_lat = xray.get("ImageLaterality"), xray.get("Laterality")
    if image_lat and series_lat and image_lat != series_lat and out["side"] is None and out["laterality"] != "none":
        out["conflict"] = {"side": {"ImageLaterality": image_lat, "Laterality": series_lat}}
    return out


def build_image(info: dict, index: int = 0) -> dict:
    """``images[index]`` for an intake record: display file, size, aspect, prefill; not confirmed yet."""
    xray = info["xray"]
    spacing_source = next((k for k in ("PixelSpacing", "ImagerPixelSpacing") if xray.get(k)), None)
    pre = prefill(xray)
    return {
        "index": index,
        "file": info["display"]["file"],
        "dimensions": {"rows": xray["rows"], "columns": xray["columns"]},
        "aspect": {"pixel_spacing_mm": xray[spacing_source] if spacing_source else None, "source": spacing_source},
        "source_format": info["source_format"],
        "patient_orientation": _orientation(info),
        "warnings": image_warnings(info, pre["region"]),
        "prefill": pre,
        "confirmed": None,
        "highlight": None,
    }


def build_manifest(job: str, info: dict) -> dict:
    return {
        "version": VERSION,
        "kind": KIND,
        "modality": info["modality"],
        "study": {"study_date": None, "series_description": "Uploaded X-ray", "study_hash": job[:12]},
        "reference": dict(REFERENCE),
        "regions": xray_catalogue.catalogue(),
        "images": [build_image(info, 0)],
        "warnings": [_warning("adult_reference")],
        "reference_anatomy": {"patient_specific_3d": False, "note": REFERENCE_NOTE},
        "processing": dict(PROCESSING),
        "structures": [],
        "volumes": {},
    }


def write_manifest(job: str, job_dir: Path) -> dict:
    """Write ``result/manifest.json`` (v2) for a finished X-ray job. ``result/xray.png`` is written by intake."""
    job_dir = Path(job_dir)
    info = json.loads((job_dir / "intake.json").read_text(encoding="utf-8"))
    res = job_dir / "result"
    if not (res / info["display"]["file"]).is_file():
        raise ValueError("The X-ray display image is missing.")
    manifest = build_manifest(job, info)
    with _lock(job_dir):
        _write_json(res / "manifest.json", manifest)
    return manifest


# ----------------------------------------------------------------------------------------------------- confirm
def _validate(body: dict) -> tuple[str | None, str, str | None]:
    if not isinstance(body, dict):
        raise ConfirmError(400, MSG_REGION)
    region, view, side = body.get("region"), body.get("view"), body.get("side")
    if region is not None and region not in xray_regions.regions():
        raise ConfirmError(400, MSG_REGION)
    if view not in VIEWS:
        raise ConfirmError(400, MSG_VIEW)
    if side is not None and side not in SIDES:
        raise ConfirmError(400, MSG_SIDE_MISSING)
    if region is not None:
        sided = xray_regions.regions()[region]["laterality"] == "required"
        if sided and side is None:
            raise ConfirmError(400, MSG_SIDE_MISSING)
        if not sided and side is not None:
            raise ConfirmError(400, MSG_NO_SIDE)
    return region, view, side


def _overrides(pre: dict, choice: dict) -> list[dict]:
    """Fields where the file had a value (``prefill.source[field]`` set) and the user chose another one."""
    out = []
    for field in ("region", "view", "side"):
        if pre["source"].get(field) is None:
            continue
        file_value = pre.get(field)
        if file_value is not None and file_value != choice[field]:
            out.append({"field": field, "file_value": file_value, "user_value": choice[field]})
    return out


def _source(pre: dict, field: str, value) -> str:
    return "file_confirmed" if pre["source"].get(field) is not None and pre.get(field) == value else "user"


def confirm(job_dir: Path, n: int, body: dict, *, status: dict | None = None) -> dict:
    """Apply a user's confirmed region / view / side to image ``n``; returns the updated image.

    Raises :class:`ConfirmError` (400 / 404 / 409) with the design section 2 messages."""
    job_dir = Path(job_dir)
    res = job_dir / "result" / "manifest.json"
    if status is not None and status.get("state") != "done":
        raise ConfirmError(409, MSG_NOT_XRAY)
    with _lock(job_dir):
        try:
            manifest = json.loads(res.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ConfirmError(409, MSG_NOT_XRAY) from None
        if manifest.get("kind") != KIND:
            raise ConfirmError(409, MSG_NOT_XRAY)
        images = manifest.get("images") or []
        if not isinstance(n, int) or n < 0 or n >= len(images):
            raise ConfirmError(404, "not found")
        region, view, side = _validate(body)
        image = images[n]
        pre = image["prefill"]
        choice = {"region": region, "view": view, "side": side}
        previous = image.get("confirmed") or {}
        placement = "on_body" if region is not None and view in xray_catalogue.ON_BODY_VIEWS else "side_by_side"
        overrides = _overrides(pre, choice)
        at = _now()
        confirmed = {
            "region": region, "view": view, "side": side, "placement": placement,
            "region_source": _source(pre, "region", region) if region is not None else "user",
            "overrides": overrides, "at": at, "revision": int(previous.get("revision", 0)) + 1,
        }
        source = {"region": _source(pre, "region", region), "view": _source(pre, "view", view),
                  "side": _source(pre, "side", side) if side is not None else None}
        image["confirmed"] = confirmed
        image["highlight"] = xray_catalogue.highlight(region, side, view, source)
        info_path = job_dir / "intake.json"
        info = json.loads(info_path.read_text(encoding="utf-8"))
        image["warnings"] = image_warnings(info, region)
        _write_json(res, manifest)
        entry = {"n": n, "revision": confirmed["revision"], "region": region, "view": view, "side": side,
                 "overrides": overrides, "at": at}
        if pre.get("conflict"):
            entry["conflict"] = pre["conflict"]
        info.setdefault("confirmations", []).append(entry)
        _write_json(info_path, info)
    return image


# ------------------------------------------------------------------------------------------- PatientOrientation
_ORIENTATION_LETTERS = frozenset("APLRHF")


def _orientation_value(value) -> list[str] | None:
    """(0020,0020) as two direction codes (each 1-3 of A P L R H F), or None. Anything else is not kept."""
    if isinstance(value, (str, bytes)):
        value = (value.decode("ascii", "replace") if isinstance(value, bytes) else value).split("\\")
    try:
        parts = [str(v).strip().upper() for v in value]
    except TypeError:
        return None
    if len(parts) != 2 or not all(1 <= len(p) <= 3 and set(p) <= _ORIENTATION_LETTERS for p in parts):
        return None
    return parts


def _source_dicom(job_dir: Path) -> Path | None:
    from emgmirror.ctapp import intake

    up = next(job_dir.glob("upload.*"), None)
    if up is None:
        return None
    suffix = intake.upload_suffix(up.name)
    if suffix == ".dcm":
        return up
    if suffix != ".zip" or not (job_dir / intake.PACKAGE_INDEX).is_file():
        return None
    root = job_dir / intake.PACKAGE_DIR
    paths = [root.joinpath(*PurePosixPath(r).parts)
             for r in json.loads((job_dir / intake.PACKAGE_INDEX).read_text(encoding="utf-8"))]
    images = intake._xray_images(paths) or []
    return images[0][0] if len(images) == 1 and images[0][1] == "dicom" else None


def record_orientation(job_dir: Path) -> list[str] | None:
    """Read PatientOrientation from the uploaded DICOM (before the upload is deleted) into ``intake.json``
    ``xray.PatientOrientation``. Only the validated direction codes are stored; an invalid value is flagged under
    ``xray.unrecognised``. PNG / JPEG have no orientation (``None`` -> "Orientation not verified")."""
    import pydicom

    from emgmirror.ctapp import intake

    job_dir = Path(job_dir)
    info_path = job_dir / "intake.json"
    info = json.loads(info_path.read_text(encoding="utf-8"))
    value = raw = None
    source = _source_dicom(job_dir) if info.get("source_format") == "DICOM" else None
    if source is not None:
        try:
            with intake._quiet_pydicom():
                ds = pydicom.dcmread(source, stop_before_pixels=True, specific_tags=["PatientOrientation"])
            raw = ds.get("PatientOrientation")
            value = _orientation_value(raw) if raw else None
        except Exception:  # noqa: BLE001 - optional; never echo parser text
            value = None
    xray = info["xray"]
    xray["PatientOrientation"] = value
    if raw and value is None:
        xray.setdefault("unrecognised", {})["PatientOrientation"] = True
    privacy = info.setdefault("privacy", {})
    if source is not None and "PatientOrientation" not in privacy.get("attributes_read", []):
        privacy.setdefault("attributes_read", []).append("PatientOrientation")
    _write_json(info_path, info)
    return value


# --------------------------------------------------------------------------------------------- ZIP with other files
def zip_other_files(job_dir: Path) -> bool:
    """True when an uploaded ZIP holds at least one X-ray image (PNG, JPEG or a radiograph DICOM) **and** at least
    one other file (OS metadata and DICOMDIR ignored), and no CT / MR DICOM or 3D volume. Reads the existing
    extraction index only; never extracts."""
    from emgmirror.ctapp import intake

    job_dir = Path(job_dir)
    index = job_dir / intake.PACKAGE_INDEX
    if not index.is_file():
        return False
    try:
        root = job_dir / intake.PACKAGE_DIR
        paths = [root.joinpath(*PurePosixPath(r).parts) for r in json.loads(index.read_text(encoding="utf-8"))]
    except (OSError, ValueError):
        return False
    if not paths or intake._volume_candidates(paths):
        return False
    images = others = 0
    for path in paths:
        if not path.is_file() or intake._is_os_metadata(path) or path.name.upper() == "DICOMDIR":
            continue
        kind = intake._file_kind(path)
        if kind in ("png", "jpeg"):
            images += 1
        elif kind == "dicom":
            ds = intake._dicom_header(path)
            if ds is not None and intake._xray_family(ds):
                images += 1
            elif ds is not None and str(ds.get("Modality", "") or "").strip().upper() in ("CT", "MR"):
                return False  # a CT / MR study: the CT adapters' own answer stands
            else:
                others += 1
        else:
            others += 1
    return images > 0 and others > 0
