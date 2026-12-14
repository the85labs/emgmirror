"""Input adapters for CT app uploads.

Each adapter resolves an upload package to one scalar 3D volume, then writes a
canonical NIfTI volume while preserving the physical geometry reported by the
reader. The original upload remains alongside the derived volume.

The X-ray adapter (``xray-2d``, ANN-65) is the exception: a single 2D radiograph becomes a display PNG
(``result/xray.png``) and an allowlisted ``intake.json`` with ``kind: "xray_2d"``; no volume is written.
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import shutil
import stat
import threading
import zipfile
from pathlib import Path, PurePosixPath
from typing import Callable, Dict, List, Tuple

import numpy as np
import SimpleITK as sitk

VOLUME_SUFFIXES = (".nii.gz", ".nii", ".nrrd", ".nhdr", ".mha", ".mhd", ".hdr")
DIRECT_SUFFIXES = (".nii.gz", ".nii", ".nrrd", ".mha")
# Single 2D X-ray uploads (ANN-65): one DICOM file, PNG or JPEG. A ZIP holding one 2D image is also accepted.
XRAY_SUFFIXES = (".dcm", ".png", ".jpg", ".jpeg")
# iPhone photos (ANN-67 P4): accepted by name so the job can refuse them with a plain message (no HEIC decoder).
HEIC_SUFFIXES = (".heic", ".heif")
UPLOAD_SUFFIXES = (*DIRECT_SUFFIXES, ".nhdr", ".mhd", ".hdr", ".zip", *XRAY_SUFFIXES, *HEIC_SUFFIXES)
# Intake memory, measured (ANN-25): peak resident growth of normalize_upload on synthetic int16 studies of
# 512x512x120 and 512x512x400 voxels, linear in the voxel count:
#   DICOM ZIP          ~2.2-2.4 bytes/voxel: slices are decoded one at a time straight into the int16
#                       SimpleITK image (one full copy); the NIfTI writer streams from it; the canonical file
#                       is checked from its header only.
#   NIfTI/NRRD/MHA     ~4.0-4.1 bytes/voxel: the ITK reader holds its file buffer and the image (two copies).
# The estimate is ``copies x pixel bytes + 1`` per voxel (1 byte/voxel covers codec and per-slice buffers):
# 3 bytes/voxel for int16 DICOM, 5 for an int16 volume file, more for float volume files.
DICOM_INTAKE_COPIES = 1
VOLUME_INTAKE_COPIES = 2
INTAKE_FIXED_BYTES_PER_VOXEL = 1
# The default budget is 4 GiB on the 32 GiB Cloud Run worker (deploy/ctapp/README.md). A 512x512x1500 int16
# study needs ~1.1 GiB (DICOM) to ~1.8 GiB (NIfTI) at intake. The budget stays at an eighth of the worker
# because later full-resolution steps run in other processes with several copies (the preview reads one
# copy; ctseg's QC takes a float64 copy, 8 bytes/voxel; TotalSegmentator resamples a float copy). It admits
# ~1.43 billion voxels from DICOM and ~859 million from an int16 volume file (512x512x3276).
# Raise CTAPP_MAX_WORKING_BYTES only together with the worker's memory.
MAX_WORKING_BYTES = int(os.environ.get("CTAPP_MAX_WORKING_BYTES", str(4 * 1024**3)))
# Worst case for an int16 volume (a volume file); DICOM series are estimated at 3 bytes/voxel.
ESTIMATED_WORKING_BYTES_PER_VOXEL = VOLUME_INTAKE_COPIES * 2 + INTAKE_FIXED_BYTES_PER_VOXEL
# Optional additional voxel cap for deployments that already configure one (unset: no voxel cap).
MAX_INPUT_VOXELS: int | None = (
    int(os.environ["CTAPP_MAX_INPUT_VOXELS"]) if os.environ.get("CTAPP_MAX_INPUT_VOXELS") else None
)


def bytes_per_voxel(pixel_bytes: int = 2, copies: int = VOLUME_INTAKE_COPIES) -> int:
    """Estimated intake bytes per voxel for ``copies`` full copies of a ``pixel_bytes`` scalar (measured above)."""
    return copies * pixel_bytes + INTAKE_FIXED_BYTES_PER_VOXEL


def _check_volume_size(
    size: tuple[int, ...], source: str, pixel_bytes: int = 2, copies: int = VOLUME_INTAKE_COPIES
) -> dict:
    voxels = math.prod(size)
    per_voxel = bytes_per_voxel(pixel_bytes, copies)
    estimated = voxels * per_voxel
    if (MAX_INPUT_VOXELS is not None and voxels > MAX_INPUT_VOXELS) or estimated > MAX_WORKING_BYTES:
        cap = f" and the voxel cap is {MAX_INPUT_VOXELS:,}" if MAX_INPUT_VOXELS is not None else ""
        raise ValueError(
            f"{source} has {voxels:,} voxels ({' x '.join(str(int(v)) for v in size)}); estimated working memory "
            f"is {estimated / 1024**3:.2f} GiB but the configured budget is "
            f"{MAX_WORKING_BYTES / 1024**3:.2f} GiB{cap}. The original upload is retained. "
            "Upload a smaller series (for example a thicker-slice reconstruction or a cropped region), or run on "
            "a worker with more memory and raise CTAPP_MAX_WORKING_BYTES."
        )
    return {
        "voxel_count": voxels,
        "estimated_working_bytes": estimated,
        "working_memory_budget_bytes": MAX_WORKING_BYTES,
        "estimate_bytes_per_voxel": per_voxel,
        "pixel_bytes": pixel_bytes,
        "estimate_scope": (
            "intake-side buffers (one decoded copy plus codec buffers, measured); excludes the preview, "
            "segmentation and meshing, which run later with their own memory"
        ),
    }


def _pixel_bytes(pixel_id: int) -> int:
    """Bytes per scalar pixel of a SimpleITK pixel ID."""
    probe = sitk.Image([1, 1], pixel_id)
    return int(sitk.GetArrayViewFromImage(probe).itemsize)


def upload_suffix(name: str) -> str | None:
    low = name.lower()
    return next((suffix for suffix in UPLOAD_SUFFIXES if low.endswith(suffix)), None)


def _safe_extract(archive: Path, destination: Path, max_bytes: int, max_files: int = 100_000) -> list[Path]:
    """Extract a ZIP without path traversal, symlinks, duplicate paths, or unbounded expansion."""
    destination.mkdir(parents=True, exist_ok=True)
    extracted: list[Path] = []
    seen: set[Path] = set()
    with zipfile.ZipFile(archive) as zf:
        members = [info for info in zf.infolist() if not info.is_dir()]
        if len(members) > max_files or sum(info.file_size for info in members) > max_bytes:
            raise ValueError("The archive expands beyond the supported size or file-count limit.")
        total = 0
        for info in members:
            raw = info.filename.replace("\\", "/")
            rel = PurePosixPath(raw)
            mode = (info.external_attr >> 16) & 0o170000
            if rel.is_absolute() or any(part in ("", ".", "..") for part in rel.parts) or ":" in raw:
                raise ValueError("The ZIP contains an unsafe file path; the upload was rejected.")
            if mode == stat.S_IFLNK:
                raise ValueError("The ZIP contains a symbolic link; the upload was rejected.")
            target = destination.joinpath(*rel.parts)
            resolved = target.resolve()
            if destination.resolve() not in resolved.parents or resolved == destination.resolve():
                raise ValueError("The archive contains a path that escapes the extraction directory; upload rejected.")
            if resolved in seen:
                raise ValueError("The archive contains duplicate file paths; rename the duplicates and try again.")
            seen.add(resolved)
            target.parent.mkdir(parents=True, exist_ok=True)
            written = 0
            with zf.open(info) as src, target.open("wb") as out:
                while chunk := src.read(1 << 20):
                    written += len(chunk)
                    total += len(chunk)
                    if total > max_bytes:
                        raise ValueError("The archive expands beyond the supported size limit.")
                    out.write(chunk)
            if written != info.file_size:
                raise ValueError("The archive contains an incomplete file.")
            extracted.append(target)
    return extracted


def _volume_candidates(paths: list[Path]) -> list[Path]:
    found = []
    for path in paths:
        low = path.name.lower()
        if any(low.endswith(suffix) for suffix in VOLUME_SUFFIXES):
            found.append(path)
    return found


class _RepairedHeader:
    """A NIfTI header ITK refused for slightly non-orthonormal direction cosines, repaired with the helper
    ctseg uses (:func:`emgmirror.ctseg.inputs.open_nifti_repaired`). Mirrors the ``ImageFileReader`` calls
    intake makes, so the size checks and the candidate listing treat both alike."""

    def __init__(self, repaired):
        self.repaired = repaired
        self._pixel_id = sitk.GetImageFromArray(np.zeros((1, 1, 1), repaired.dtype)).GetPixelID()

    def GetDimension(self) -> int:  # noqa: N802 - mirrors sitk.ImageFileReader
        return len(self.repaired.shape)

    def GetNumberOfComponents(self) -> int:  # noqa: N802
        return 1

    def GetSize(self) -> tuple:  # noqa: N802
        return self.repaired.shape

    def GetSpacing(self) -> tuple:  # noqa: N802
        return self.repaired.spacing

    def GetPixelID(self) -> int:  # noqa: N802
        return self._pixel_id

    def GetImageIO(self) -> str:  # noqa: N802
        return "NiftiImageIO (direction repaired with nibabel)"

    def Execute(self) -> sitk.Image:  # noqa: N802
        return self.repaired.read()

    def warning(self) -> str:
        return (
            f"The volume header's axes were slightly non-perpendicular (direction deviation "
            f"{self.repaired.deviation:.1e}, typically rounding in the exporting software); they were replaced by "
            "the nearest exactly perpendicular axes before processing. Voxel values and spacing are unchanged."
        )


def _repaired_header(path: Path, exc: RuntimeError) -> _RepairedHeader | None:
    """The repaired header when ITK refused a NIfTI only for non-orthonormal direction cosines, else ``None``.

    Deviations above the shared limit raise a plain ``ValueError`` (the axes are genuinely sheared)."""
    if "orthonormal" not in str(exc) or not path.name.lower().endswith((".nii", ".nii.gz")):
        return None
    from emgmirror.ctseg.inputs import InputRefused, open_nifti_repaired

    try:
        return _RepairedHeader(open_nifti_repaired(path))
    except InputRefused as refused:
        raise ValueError(
            f"Could not read the uploaded volume ({path.name}): {refused}. Re-export the volume without "
            "gantry tilt or shear (resampled onto perpendicular axes)."
        ) from None


def _volume_header(path: Path) -> sitk.ImageFileReader | _RepairedHeader:
    """Read and validate a volume header (no pixels). Raises a plain ``ValueError`` for unusable volumes.

    A NIfTI whose direction cosines are slightly non-orthonormal (ITK refuses those) gets a repaired header
    instead of a reader (see :class:`_RepairedHeader`)."""
    reader = sitk.ImageFileReader()
    reader.SetFileName(str(path))
    try:
        reader.ReadImageInformation()
    except RuntimeError as exc:
        reader = _repaired_header(path, exc)
        if reader is None:
            raise ValueError(
                f"Could not read the uploaded volume ({path.name}): {str(exc).splitlines()[0][:180]}. "
                "Check that the file is complete and is a NIfTI, NRRD or MetaImage volume."
            ) from None
    dim, comps = reader.GetDimension(), reader.GetNumberOfComponents()
    if dim != 3 or comps != 1:
        if dim == 4 or (dim > 3 and comps == 1):
            hint = ("it looks like a time series or multi-volume file; export a single 3D volume "
                    "(one time point / one phase)")
        elif comps != 1:
            hint = "it has colour or vector pixels; export the CT as one grey-value (scalar) channel"
        else:
            hint = "a single 2D image cannot be built into 3D; upload the whole series or a 3D volume"
        raise ValueError(
            f"Expected one scalar 3D CT volume; found {dim}D with {comps} component(s): {hint}."
        )
    size = tuple(int(v) for v in reader.GetSize())
    spacing = tuple(float(v) for v in reader.GetSpacing())
    if any(v <= 0 for v in size) or any(not (v > 0 and v < 1e5) for v in spacing):
        raise ValueError(
            "The volume has invalid dimensions or voxel spacing in its header; re-export it with the scanner's "
            "spacing (a converter that drops the spacing produces this)."
        )
    return reader


def _read_volume(path: Path) -> tuple[sitk.Image, dict]:
    reader = _volume_header(path)
    size = tuple(int(v) for v in reader.GetSize())
    spacing = tuple(float(v) for v in reader.GetSpacing())
    resource_estimate = _check_volume_size(size, "The volume", _pixel_bytes(reader.GetPixelID()))
    try:
        image = reader.Execute()
    except RuntimeError as exc:
        raise ValueError(
            f"Could not load the volume pixels: {str(exc).splitlines()[0][:180]}. The file may be truncated; "
            "upload it again."
        ) from None
    low_name = path.name.lower()
    source_format = ".nii.gz" if low_name.endswith('.nii.gz') else path.suffix.lower()
    info = {
        "adapter": "simpleitk-volume",
        "source_format": source_format,
        "reader": reader.GetImageIO(),
        "dimensions_xyz": size,
        "spacing_mm_xyz": spacing,
        "origin_mm": tuple(float(v) for v in image.GetOrigin()),
        "direction": tuple(float(v) for v in image.GetDirection()),
        "coordinate_frame": "reader-defined physical coordinates",
        "intensity_units": "unknown; retained from source volume",
        "resource_estimate": resource_estimate,
    }
    if isinstance(reader, _RepairedHeader):
        info["direction_repaired"] = {
            "deviation": reader.repaired.deviation,
            "method": "nearest orthonormal matrix (polar decomposition)",
        }
        info["warnings"] = [reader.warning()]
    return image, info


def _validate_sidecars(path: Path, package_root: Path) -> None:
    """Ensure detached pixel data referenced by a header stays inside the extracted package."""
    low = path.name.lower()
    if low.endswith(".hdr"):
        expected = path.with_suffix(".img")
        if not expected.is_file():
            expected = next(
                (p for p in path.parent.iterdir()
                 if p.is_file() and p.suffix.lower() == ".img" and p.stem.lower() == path.stem.lower()),
                expected,
            )
        if not expected.is_file() or package_root.resolve() not in expected.resolve().parents:
            raise ValueError("The NIfTI/Analyze header needs its paired .img file in the same upload package.")
        return
    if not (low.endswith((".mhd", ".nhdr", ".nrrd"))):
        return
    try:
        with path.open("rb") as stream:
            header = stream.read(65536).decode("latin-1")
    except OSError as exc:
        raise ValueError(f"Could not read the image header: {exc}") from None
    for line in header.splitlines():
        stripped = line.strip()
        low_line = stripped.lower()
        if low_line.startswith("elementdatafile"):
            value = stripped.split("=", 1)[-1].strip()
        elif low_line.startswith("data file:"):
            value = stripped.split(":", 1)[-1].strip()
        else:
            continue
        if value.upper() == "LOCAL":
            if low.endswith(".mhd"):
                raise ValueError("MetaImage LOCAL payloads must be uploaded as a single .mha file.")
            continue
        if value.upper().startswith(("LIST", "%")):
            raise ValueError("This multi-file image layout is not supported yet; upload a single paired data file.")
        rel = PurePosixPath(value.replace("\\", "/"))
        if rel.is_absolute() or ":" in value or any(part in ("", ".", "..") for part in rel.parts):
            raise ValueError("The image header references data outside its package; the upload was rejected.")
        data = path.parent.joinpath(*rel.parts).resolve()
        if package_root.resolve() not in data.parents or not data.is_file():
            raise ValueError("The image header's paired data file is missing from the upload package.")

# ---------------------------------------------------------------------------
# Upload package preparation and the candidate listing (series picker)
# ---------------------------------------------------------------------------

PACKAGE_DIR = "input_package"
PACKAGE_INDEX = "input_package.json"
_PREPARE_LOCK = threading.Lock()
_SCAN_CACHE: Dict[str, list] = {}
_MASK_NAME = re.compile(r"(mask|seg|label|roi|annot)", re.I)
_LOADABLE_MODALITIES = ("CT", "MR")


def prepare_package(upload: Path, job_dir: Path, max_expanded_bytes: int) -> Tuple[List[Path], Path]:
    """Extract a ZIP upload once into ``job_dir/input_package`` and return ``(extracted paths, package root)``.

    The series listing (before processing starts) and intake share the extraction: a later call reuses it.
    Non-ZIP uploads have no package: ``([], job_dir)``.
    """
    if upload_suffix(upload.name) != ".zip":
        return [], job_dir
    root = job_dir / PACKAGE_DIR
    index = job_dir / PACKAGE_INDEX
    with _PREPARE_LOCK:
        if index.is_file():
            rels = json.loads(index.read_text(encoding="utf-8"))
            paths = [root.joinpath(*PurePosixPath(r).parts) for r in rels]
            if all(p.is_file() for p in paths):
                return paths, root
        if root.exists():
            shutil.rmtree(root)
        try:
            extracted = _safe_extract(upload, root, max_expanded_bytes)
        except (zipfile.BadZipFile, EOFError):
            raise ValueError("The ZIP file is damaged or incomplete; create it again and upload it again.") from None
        index.write_text(json.dumps([p.relative_to(root).as_posix() for p in extracted]), encoding="utf-8")
    return extracted, root


def _scan(package_root: Path) -> list:
    """DICOM series under the package, read once per intake or listing call (headers only)."""
    from emgmirror.ct import dicom

    key = str(package_root.resolve())
    if key not in _SCAN_CACHE:
        _SCAN_CACHE[key] = dicom.scan_series(package_root)
    return _SCAN_CACHE[key]


def _series_ids(series: list) -> List[str]:
    """Stable ids for the series picker: the series number, with ``-2``, ``-3`` ... when numbers repeat."""
    seen: Dict[int, int] = {}
    ids = []
    for s in series:
        seen[s.number] = seen.get(s.number, 0) + 1
        ids.append(str(s.number) if seen[s.number] == 1 else f"{s.number}-{seen[s.number]}")
    return ids


def _loaded_slices(s) -> int:
    return max((len(k) for k in s.stacks), default=0)


def _dicom_candidate(s, sid: str, default) -> dict:
    modality = (s.modality or "").strip().upper()
    problems = list(s.problems)
    usable = bool(s.volumetric and s.slice_spacing and modality in _LOADABLE_MODALITIES)
    if modality not in _LOADABLE_MODALITIES:
        problems.append(f"modality {modality or 'unknown'} is not processed (CT or MR only)")
    if usable:
        try:
            _check_volume_size((int(s.cols), int(s.rows), _loaded_slices(s)), f"Series {s.number}",
                               copies=DICOM_INTAKE_COPIES)
        except ValueError as exc:
            usable = False
            problems.append(str(exc))
    return {
        "id": sid,
        "series_number": int(s.number),
        "description": s.description or None,
        "kernel": s.kernel or None,
        "modality": modality or None,
        "rows": int(s.rows),
        "cols": int(s.cols),
        "slices": int(s.n_slices),
        "loaded_slices": _loaded_slices(s),
        "slice_thickness_mm": s.slice_thickness_tag,
        "slice_spacing_mm": round(abs(float(s.slice_spacing)), 4) if s.slice_spacing else None,
        "pixel_spacing_mm": [float(s.pixel_spacing[1]), float(s.pixel_spacing[0])],
        "orientation": s.orientation,
        "usable": usable,
        "default": s is default,
        "problems": problems,
    }


def _explain_no_series(message: str, series: list) -> str:
    """Add what was found to a 'no loadable series' error so the user knows what to re-export."""
    from emgmirror.ctapp.modality import XRAY_MESSAGE

    if message == XRAY_MESSAGE or not series:
        return message
    # ANN-67 E5: a single CT / MR slice (one frame of a volume) looks like an X-ray upload but is not one
    if sum(int(s.n_slices) for s in series) == 1 and (series[0].modality or "").strip().upper() in ("CT", "MR"):
        return XRAY_VOLUME_SLICE
    found = []
    for s in series[:8]:
        what = f"series {s.number} ({s.modality or 'unknown modality'}, {s.n_slices} slices"
        what += f", '{s.description}')" if s.description else ")"
        found.append(f"{what}: {'; '.join(s.problems) or 'not a volume'}")
    more = f" and {len(series) - 8} more" if len(series) > 8 else ""
    return (f"{message.rstrip('.')}. Found {'; '.join(found)}{more}. Export the complete thin-slice series "
            "(every slice of one reconstruction) and upload it again.")


def _resolve_dicom(series: list, selection: str | None):
    """``(series, modality, reason, how)`` for the auto policy or a user's choice by series id."""
    from emgmirror.ctapp.modality import select_dicom_series

    if selection is None:
        try:
            selected, modality, reason = select_dicom_series(series)
        except ValueError as exc:
            raise ValueError(_explain_no_series(str(exc), series)) from None
        return selected, modality, reason, "auto"
    ids = _series_ids(series)
    if str(selection) not in ids:
        raise ValueError(f"Series {selection} is not in this upload; available series: {', '.join(ids)}.")
    chosen = series[ids.index(str(selection))]
    entry = _dicom_candidate(chosen, str(selection), None)
    if not entry["usable"]:
        raise ValueError(
            f"Series {selection} cannot be processed: {'; '.join(entry['problems']) or 'not a volume'}. "
            "Choose another series."
        )
    return chosen, entry["modality"], f"series {chosen.number} chosen by the user on the upload page.", "user"


def _volume_candidate(path: Path, root: Path) -> dict:
    rel = path.relative_to(root).as_posix() if root in path.parents else path.name
    entry: dict = {"id": rel, "name": rel, "usable": False, "problems": []}
    pixel_bytes = 0
    try:
        _validate_sidecars(path, root)
        reader = _volume_header(path)
        size = tuple(int(v) for v in reader.GetSize())
        pixel_bytes = _pixel_bytes(reader.GetPixelID())
        entry.update({
            "dimensions_xyz": list(size),
            "spacing_mm_xyz": [float(v) for v in reader.GetSpacing()],
            "pixel_type": sitk.GetPixelIDValueAsString(reader.GetPixelID()),
            "voxel_count": math.prod(size),
        })
        _check_volume_size(size, rel, pixel_bytes)
        entry["usable"] = True
    except ValueError as exc:
        entry["problems"].append(str(exc))
    entry["looks_like_mask"] = bool(_MASK_NAME.search(path.name)) or pixel_bytes == 1
    return entry


def _default_volume(entries: List[dict]) -> Tuple[dict | None, str | None]:
    usable = [e for e in entries if e["usable"]]
    if not usable:
        return None, None
    best = max(usable, key=lambda e: (not e["looks_like_mask"], e.get("voxel_count", 0)))
    reason = (f"'{best['name']}' chosen among {len(usable)} volumes: names or pixel types that look like masks or "
              "labels (mask, seg, label, 8-bit) are skipped first, then the volume with the most voxels.")
    return best, reason


def _volume_entries(extracted: List[Path], root: Path) -> List[dict]:
    return [_volume_candidate(p, root) for p in sorted(_volume_candidates(extracted))]


def list_candidates(upload: Path, job_dir: Path, max_expanded_bytes: int) -> dict:
    """What intake could load from an upload, and what it would pick (headers only; no pixels are decoded).

    ``kind`` is ``dicom`` (series in a ZIP), ``volumes`` (volume files in a ZIP) or ``volume`` (a single
    volume file). ``selectable`` is true when more than one candidate is usable, i.e. the user has a choice.
    ``error`` explains why nothing can be loaded automatically, when that is the case.
    """
    suffix = upload_suffix(upload.name)
    if suffix is None:
        raise ValueError("Unsupported upload format. Provide a CT series ZIP or a supported 3D medical image volume.")
    if suffix in HEIC_SUFFIXES:
        raise ValueError(XRAY_HEIC)
    if suffix in XRAY_SUFFIXES:
        return _xray_listing(1)
    if suffix != ".zip":
        entry = _volume_candidate(upload, job_dir)
        entry.update(id=None, name=f"uploaded {suffix} volume", default=entry["usable"])
        return {"version": 1, "kind": "volume", "selectable": False, "default": None,
                "default_reason": None, "error": None if entry["usable"] else "; ".join(entry["problems"]),
                "candidates": [entry]}
    extracted, root = prepare_package(upload, job_dir, max_expanded_bytes)
    xray_images = _xray_images(extracted)
    if xray_images is not None:
        _prune_xray_package(job_dir, root, extracted, xray_images)
        if any(kind == "heic" for _, kind in xray_images) and len(xray_images) == 1:
            return _xray_listing(1, error=XRAY_HEIC)
        return _xray_listing(len(xray_images))
    key = str(root.resolve())
    try:
        series = _scan(root)
        if series:
            ids = _series_ids(series)
            default = error = reason = None
            try:
                default, _, reason, _ = _resolve_dicom(series, None)
            except ValueError as exc:
                error = str(exc)
            candidates = [_dicom_candidate(s, i, default) for s, i in zip(series, ids)]
            default_id = next((c["id"] for c in candidates if c["default"]), None)
            return {"version": 1, "kind": "dicom", "selectable": sum(c["usable"] for c in candidates) > 1,
                    "default": default_id, "default_reason": reason, "error": error, "candidates": candidates}
        entries = _volume_entries(extracted, root)
        if not entries:
            return {"version": 1, "kind": "volumes", "selectable": False, "default": None, "default_reason": None,
                    "error": _NOTHING_FOUND, "candidates": []}
        best, reason = _default_volume(entries)
        for e in entries:
            e["default"] = e is best
        return {"version": 1, "kind": "volumes", "selectable": sum(e["usable"] for e in entries) > 1,
                "default": best["id"] if best else None, "default_reason": reason,
                "error": None if best else "No usable volume: " + " | ".join(
                    f"{e['name']}: {'; '.join(e['problems'])}" for e in entries),
                "candidates": entries}
    finally:
        _SCAN_CACHE.pop(key, None)


_NOTHING_FOUND = (
    "The ZIP contains no DICOM images and no 3D volume file (.nii, .nii.gz, .nrrd, .nhdr, .mha, .mhd, .hdr). "
    "Upload a ZIP of the CT series folder, or the volume file itself."
)

# ---------------------------------------------------------------------------
# Adapter registry – extensible matcher/handler pairs
# ---------------------------------------------------------------------------

_ADAPTER_REGISTRY: Dict[str, Dict[str, Callable]] = {}


def register_adapter(
    name: str,
    matcher: Callable[[Path, List[Path], Path], bool],
    handler: Callable[..., dict],
) -> None:
    """Register a new intake adapter.

    ``matcher`` receives the original upload path, the list of extracted paths (empty for non‑ZIP),
    and the package root directory. It returns ``True`` when the adapter can handle the upload.
    ``handler`` receives the same arguments plus ``job_dir``, ``output`` and ``max_expanded_bytes``,
    and the keyword ``selection`` (the user's candidate id from :func:`list_candidates`, or ``None`` for
    the automatic choice). It must return the metadata dict.
    """
    _ADAPTER_REGISTRY[name] = {"matcher": matcher, "handler": handler}


def _write_canonical(image: sitk.Image, output: Path, info: dict) -> dict:
    """Write the canonical NIfTI from the decoded image and record its geometry from the written header.

    The header is read back without pixels, so intake never holds a second full-volume copy.
    The HU check (ANN-61) measures the in-memory image here (zero-copy view, strided subsample) so it never has
    to read the volume back; ``hu_check.apply`` uses this result and rewrites the file only to correct an offset.
    """
    from emgmirror.ctapp import hu_check

    info["_hu_precheck"] = hu_check.check(image, dicom=info.get("adapter") == "dicom-series")
    sitk.WriteImage(image, str(output), True)
    reader = sitk.ImageFileReader()
    reader.SetFileName(str(output))
    reader.ReadImageInformation()
    info.update({
        "canonical_format": "NIfTI-1 single-file gzip",
        "canonical_volume": output.name,
        "canonical_pixel_type": sitk.GetPixelIDValueAsString(reader.GetPixelID()),
        "canonical_dimensions_xyz": tuple(int(v) for v in reader.GetSize()),
        "canonical_spacing_mm_xyz": tuple(float(v) for v in reader.GetSpacing()),
        "canonical_origin_mm": tuple(float(v) for v in reader.GetOrigin()),
        "canonical_direction": tuple(float(v) for v in reader.GetDirection()),
        "conversion_history": [{"operation": "container decode and NIfTI serialization", "resampled": False}],
        "source_package_retained": True,
    })
    if info.get("direction_repaired"):
        info["conversion_history"].append({
            "operation": "direction cosines replaced by the nearest orthonormal matrix",
            "deviation": info["direction_repaired"]["deviation"],
            "resampled": False,
        })
    return info

# ---------------------------------------------------------------------------
# Concrete adapters used in Phase 1
# ---------------------------------------------------------------------------

def _matcher_simpleitk_volume(upload: Path, extracted: List[Path], package_root: Path) -> bool:
    # Direct volume files, or volume files inside a ZIP (no DICOM series); several are chosen between.
    suffix = upload_suffix(upload.name)
    if suffix is None:
        return False
    if suffix == ".zip":
        if _scan(package_root):
            return False
        return len(_volume_candidates(extracted)) >= 1
    return suffix in DIRECT_SUFFIXES or suffix in (".nhdr", ".mhd", ".hdr")


def _handler_simpleitk_volume(
    upload: Path,
    extracted: List[Path],
    package_root: Path,
    job_dir: Path,
    output: Path,
    max_expanded_bytes: int,
    *,
    selection: str | None = None,
) -> dict:
    """Process a single volume (direct file, or the chosen one of the volumes extracted from a ZIP)."""
    choice: dict = {}
    if upload.suffix.lower() == ".zip":
        pkg_root = package_root
        entries = _volume_entries(extracted, package_root)
        if selection is not None:
            entry = next((e for e in entries if e["id"] == str(selection)), None)
            if entry is None:
                raise ValueError(f"'{selection}' is not a volume in this upload; available: "
                                 f"{', '.join(e['id'] for e in entries)}.")
            if not entry["usable"]:
                raise ValueError(f"'{selection}' cannot be processed: {'; '.join(entry['problems'])}. "
                                 "Choose another volume.")
            reason = f"'{entry['name']}' chosen by the user on the upload page."
        elif len(entries) == 1:
            entry, reason = entries[0], None
        else:
            entry, reason = _default_volume(entries)
            if entry is None:
                raise ValueError("None of the volumes in the ZIP can be processed: " + " | ".join(
                    f"{e['name']}: {'; '.join(e['problems'])}" for e in entries))
        source = package_root.joinpath(*PurePosixPath(entry["id"]).parts)
        if len(entries) > 1:
            choice = {
                "selected_candidate": entry["id"],
                "selection_reason": reason,
                "available_volumes": [
                    {"id": e["id"], "usable": e["usable"], "selected": e is entry} for e in entries
                ],
            }
    else:
        if selection is not None:
            raise ValueError("A series or volume choice applies only to ZIP uploads with several candidates.")
        source = upload
        pkg_root = job_dir
    _validate_sidecars(source, pkg_root)
    image, info = _read_volume(source)
    if upload.suffix.lower() == ".zip":
        info["package_format"] = "ZIP"
    info.update(choice)
    return _write_canonical(image, output, info)


def _matcher_dicom_series(upload: Path, extracted: List[Path], package_root: Path) -> bool:
    if upload.suffix.lower() != ".zip":
        return False
    return bool(_scan(package_root))


def _handler_dicom_series(
    upload: Path,
    extracted: List[Path],
    package_root: Path,
    job_dir: Path,
    output: Path,
    max_expanded_bytes: int,
    *,
    selection: str | None = None,
) -> dict:
    """Process a ZIP containing a DICOM series (the auto-selected one, or the user's choice)."""
    from emgmirror.ct import dicom

    dicom_series = _scan(package_root)
    selected, modality, reason, how = _resolve_dicom(dicom_series, selection)
    loaded = _loaded_slices(selected)
    resource_estimate = _check_volume_size(
        (int(selected.cols), int(selected.rows), loaded), "The selected DICOM series", copies=DICOM_INTAKE_COPIES
    )
    image = dicom.load_series(selected)
    ids = _series_ids(dicom_series)
    alternatives = [
        {"id": i, "series_number": int(s.number), "modality": s.modality, "slices": int(s.n_slices),
         "selected": s is selected}
        for s, i in zip(dicom_series, ids)
    ]
    warnings = []
    if len(selected.stacks) > 1:
        warnings.append(
            f"Series {selected.number} has gaps in its slice positions (missing slices): only the longest "
            f"contiguous part ({loaded} of {selected.n_slices} slices) was loaded. Export the complete series "
            "to process the whole scan."
        )
    info = {
        "adapter": "dicom-series",
        "source_format": "DICOM in ZIP",
        "selected_series_number": int(selected.number),
        "selected_candidate": ids[dicom_series.index(selected)],
        "modality": modality,
        "modality_source": "DICOM Modality tag of the selected series",
        "selection_reason": (
            "Selected by the existing primary‑series policy: finest volumetric CT voxel volume; "
            "ties prefer a sharp/bone kernel, then the series with the most slices."
        ) if how == "auto" and modality == "CT" else reason,
        "available_series": alternatives,
        "intensity_units": (
            "HU from DICOM rescale slope/intercept" if modality == "CT"
            else "MR signal intensity (arbitrary scanner units; not HU)"
        ),
        "dimensions_xyz": tuple(int(v) for v in image.GetSize()),
        "spacing_mm_xyz": tuple(float(v) for v in image.GetSpacing()),
        "origin_mm": tuple(float(v) for v in image.GetOrigin()),
        "direction": tuple(float(v) for v in image.GetDirection()),
        "coordinate_frame": "DICOM patient coordinates as read by SimpleITK",
        "resource_estimate": resource_estimate,
    }
    if warnings:
        info["warnings"] = warnings
    return _write_canonical(image, output, info)

# ---------------------------------------------------------------------------
# X-ray adapter (ANN-65): one 2D radiograph -> result/xray.png + an allowlisted intake record
# ---------------------------------------------------------------------------
#
# Privacy contract: nothing is copied out of the file except the values built in ``_xray_from_dicom`` from the
# allowlist below (code strings, numbers, standard UIDs). The display PNG is written from a bare pixel array, so it
# carries no text chunks, EXIF, XMP or ICC data. Error messages never include tag values or file names.

XRAY_KIND = "xray_2d"
XRAY_DISPLAY_FILE = "xray.png"
XRAY_MAX_LONG_SIDE = int(os.environ.get("CTAPP_XRAY_MAX_LONG_SIDE", "4096"))
XRAY_MAX_PIXELS = int(os.environ.get("CTAPP_XRAY_MAX_PIXELS", str(50_000_000)))
XRAY_PERCENTILES = (0.5, 99.5)
XRAY_PERCENTILE_SAMPLES = 4_000_000
# The only DICOM attributes the adapter reads values from (besides the pixel data).
XRAY_TAG_ALLOWLIST = (
    "SOPClassUID", "Modality", "PresentationIntentType", "BodyPartExamined", "ViewPosition", "ImageLaterality",
    "Laterality", "PixelSpacing", "ImagerPixelSpacing", "PhotometricInterpretation", "PresentationLUTShape",
    "RescaleSlope", "RescaleIntercept", "ModalityLUTSequence", "VOILUTSequence", "VOILUTFunction", "WindowCenter",
    "WindowWidth", "Rows", "Columns", "BitsAllocated", "BitsStored", "HighBit", "PixelRepresentation",
    "SamplesPerPixel", "NumberOfFrames", "BurnedInAnnotation", "PatientOrientation", "AnatomicRegionSequence",
    "PlanarConfiguration",
)
# Free text read in memory only to *suggest* a region / view / side (xray_regions.resolve ``suggested``); the text
# itself is never stored. Kept apart from the allowlist above, which lists what may reach intake.json.
XRAY_SUGGESTION_TAGS = ("SeriesDescription", "ProtocolName")
# Everything pydicom parses from an X-ray file: the allowlist, the suggestion text and the pixel data. Other
# attributes (PatientName, PatientSex, PatientAge, PatientBirthDate, ...) are never parsed (ANN-67 F2/F3).
_XRAY_PARSED_TAGS = (*XRAY_TAG_ALLOWLIST, *XRAY_SUGGESTION_TAGS, "PixelData", "ExtendedOffsetTable",
                     "ExtendedOffsetTableLengths")
XRAY_UNREADABLE = "We couldn't read the image in this file."
# ANN-67 edge-state copy (refusals). The viewer shows these as the job's error text.
XRAY_VOLUME_SLICE = "This looks like a CT or MRI scan, not an X-ray."
XRAY_MULTIPLE = "One X-ray at a time for now. Upload the next one after this."
XRAY_NO_IMAGE = "We couldn't find an X-ray image in this file."
XRAY_HEIC = ("iPhone photos (HEIC) aren't supported yet. Please share the photo as JPEG or PNG and upload it "
             "again.")
# ANN-67 notice codes (manifest ``xray.notices``), in display order. The viewer owns the copy for each code.
XRAY_NOTICES = ("multiframe", "for_processing", "burned_in", "phone_photo", "orientation_missing", "side_conflict")
XRAY_BURNED_IN_WARNING = "This image may have names or details printed on it."
XRAY_FOR_PROCESSING_WARNING = "This is a raw detector image and may look washed out."
XRAY_MULTIFRAME_WARNING = "This file has several frames; showing the first."

_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_JPEG_MAGIC = b"\xff\xd8\xff"
_SOP_CR = "1.2.840.10008.5.1.4.1.1.1"
_SOP_DX = {"1.2.840.10008.5.1.4.1.1.1.1", "1.2.840.10008.5.1.4.1.1.1.1.1"}
_SOP_MAMMO = {"1.2.840.10008.5.1.4.1.1.1.2", "1.2.840.10008.5.1.4.1.1.1.2.1"}
_SOP_INTRAORAL = {"1.2.840.10008.5.1.4.1.1.1.3", "1.2.840.10008.5.1.4.1.1.1.3.1"}
# Non-image DICOM objects on hospital CDs (ANN-80): presentation states (...11.*), structured reports (...88.*),
# encapsulated documents (...104.*), raw data (...66), and the media storage directory (DICOMDIR).
_NON_IMAGE_SOP_PREFIXES = ("1.2.840.10008.5.1.4.1.1.11.", "1.2.840.10008.5.1.4.1.1.88.",
                           "1.2.840.10008.5.1.4.1.1.104.", "1.2.840.10008.5.1.4.1.1.66", "1.2.840.10008.1.3.10")
_NON_IMAGE_MODALITIES = {"PR", "SR", "KO", "DOC", "REG", "RAW", "PLAN", "AU", "ECG"}
_HEIF_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1"}
_ORIENTATION = re.compile(r"[LRAPHF]{1,3}")
_CODE_VALUE = re.compile(r"[A-Za-z0-9.\-]{1,16}")
_XRAY_FAMILY_MODALITIES = {"CR", "DX", "MG", "IO"}
_CS = re.compile(r"[A-Z0-9_ ]{1,16}")


def _file_kind(path: Path) -> str | None:
    """``dicom``, ``png`` or ``jpeg`` from the file's magic bytes (never from its name); ``None`` otherwise."""
    try:
        with path.open("rb") as fh:
            head = fh.read(132)
    except OSError:
        return None
    if head.startswith(_PNG_MAGIC):
        return "png"
    if head.startswith(_JPEG_MAGIC):
        return "jpeg"
    if head[128:132] == b"DICM":
        return "dicom"
    if head[4:8] == b"ftyp" and head[8:12] in _HEIF_BRANDS:
        return "heic"
    if _raw_dicom(head):
        return "dicom_raw"
    return None


# Value representations (PS3.5 6.2), to recognise an explicit-VR data element at the start of a file.
_VRS = frozenset(b"AE AS AT CS DA DS DT FL FD IS LO LT OB OD OF OL OV OW PN SH SL SQ SS ST SV TM UC UI UL UN UR US "
                 b"UT UV".split())


def _raw_dicom(head: bytes) -> bool:
    """DICOM written without the 128-byte preamble and ``DICM`` marker (some old exporters and CD writers): the
    file starts with a File Meta (0002,xxxx) or Identifying (0008,xxxx) element, little endian, explicit VR or
    implicit VR with a short length. Such files are never decoded as X-rays (review finding R1)."""
    if len(head) < 8 or head[0:2] not in (b"\x02\x00", b"\x08\x00"):
        return False
    if head[4:6] in _VRS:
        return True
    return int.from_bytes(head[4:8], "little") < 4096


@contextlib.contextmanager
def _quiet_pydicom():
    """Read DICOM without pydicom's value-validation warnings and log lines: they quote the offending value,
    which in a misused field can be a name or other identifying text. Restores the previous settings."""
    import logging
    import warnings as _warnings

    import pydicom

    settings = pydicom.config.settings
    logger = logging.getLogger("pydicom")
    with _QUIET_LOCK, _warnings.catch_warnings():
        _warnings.simplefilter("ignore")
        mode, disabled = settings.reading_validation_mode, logger.disabled
        settings.reading_validation_mode, logger.disabled = pydicom.config.IGNORE, True
        try:
            yield
        finally:
            settings.reading_validation_mode, logger.disabled = mode, disabled


_QUIET_LOCK = threading.RLock()


def _dicom_header(path: Path):
    import pydicom

    try:
        with _quiet_pydicom():
            ds = pydicom.dcmread(path, stop_before_pixels=True, force=False,
                                 specific_tags=["SOPClassUID", "Modality", "Rows", "Columns"])
            ok = "Rows" in ds and "Columns" in ds and ds.get("Rows") is not None
    except Exception:  # noqa: BLE001 - an unreadable header is simply not an image
        return None
    if not ok:
        return None  # skips DICOMDIR and objects without pixels
    sop = str(ds.get("SOPClassUID", "") or "")
    modality = str(ds.get("Modality", "") or "").strip().upper()
    if sop.startswith(_NON_IMAGE_SOP_PREFIXES) or modality in _NON_IMAGE_MODALITIES:
        return None  # presentation state, report or other non-image object (ANN-80)
    return ds


def _xray_family(ds) -> bool:
    modality = str(ds.get("Modality", "") or "").strip().upper()
    sop = str(ds.get("SOPClassUID", "") or "")
    return modality in _XRAY_FAMILY_MODALITIES or sop == _SOP_CR or sop in _SOP_DX | _SOP_MAMMO | _SOP_INTRAORAL


def _xray_images(paths: List[Path]) -> List[Tuple[Path, str]] | None:
    """The 2D images of an X-ray-only package, or ``None`` when the package is not X-ray-only.

    A package is X-ray-only when it holds no 3D volume file and every DICOM image in it is a radiograph
    (CR / DX, or mammography / intra-oral, which the handler then refuses with a plain message). PNG and
    JPEG files count as images. A CT or MR file anywhere makes it a CT/MR package (the existing adapters).

    Hospital CD exports (ANN-80): everything else is ignored and never opened beyond its first bytes: text,
    HTML, executables, nested archives, DICOMDIR, presentation states and reports. When the package holds a
    DICOM radiograph, PNG / JPEG files are ignored too: on a CD they are viewer icons and thumbnails, not the
    X-ray. HEIC photos count as images (kind ``"heic"``) so the handler can refuse them plainly.

    Review finding R1: DICOM written without the preamble (``"dicom_raw"``) is never ignored as junk. It makes
    the package not X-ray-only, so it goes to the existing CT / MR adapters, which load or refuse it as before;
    otherwise CT slices without a preamble plus a thumbnail PNG / JPEG were shown as an "X-ray" (the thumbnail).
    Operating-system metadata (``__MACOSX``, ``._*``, ``.DS_Store``, ``Thumbs.db``, ``desktop.ini``) is skipped
    unread, since an AppleDouble ``._`` file can start with a copy of a DICOM header.
    """
    if not paths or _volume_candidates(paths):
        return None
    dicoms: List[Tuple[Path, str]] = []
    bitmaps: List[Tuple[Path, str]] = []
    for path in sorted(paths):
        if _is_os_metadata(path):
            continue
        kind = _file_kind(path)
        if kind == "dicom_raw":
            return None
        if kind is None:
            continue
        if kind == "dicom":
            ds = _dicom_header(path)
            if ds is None:
                continue
            if not _xray_family(ds):
                return None
            dicoms.append((path, kind))
        else:
            bitmaps.append((path, kind))
    return (dicoms or bitmaps) or None


_OS_METADATA_NAMES = frozenset({".ds_store", "thumbs.db", "desktop.ini"})


def _is_os_metadata(path: Path) -> bool:
    """Files that archivers and file browsers add on their own (never an image a user meant to upload)."""
    return ("__MACOSX" in path.parts or path.name.startswith("._")
            or path.name.lower() in _OS_METADATA_NAMES)


def _prune_xray_package(job_dir: Path, root: Path, extracted: List[Path], images: List[Tuple[Path, str]]) -> None:
    """Delete every extracted file of an X-ray package that is not one of its images (ANN-80 Z4).

    Ignored files are never executed or unpacked further; this also keeps them out of the job folder. The
    package index is rewritten so a later call reuses the pruned extraction instead of extracting them again.
    """
    keep = {p.resolve() for p, _ in images}
    for path in extracted:
        if path.resolve() not in keep:
            path.unlink(missing_ok=True)
    for folder in sorted((p for p in root.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        with contextlib.suppress(OSError):
            folder.rmdir()  # removes empty folders only
    (job_dir / PACKAGE_INDEX).write_text(
        json.dumps([p.relative_to(root).as_posix() for p, _ in images]), encoding="utf-8")


def _xray_listing(count: int, error: str | None = None) -> dict:
    """Series-picker listing for an X-ray upload: nothing to choose (one image), no file names."""
    error = error or (None if count == 1 else _xray_count_message(count))
    count = count if error is None else 0
    return {"version": 1, "kind": "xray", "selectable": False, "default": None, "default_reason": None,
            "error": error, "candidates": [{"id": None, "name": "X-ray image", "usable": count == 1,
                                            "default": count == 1, "problems": [error] if error else []}]}


def _xray_count_message(count: int) -> str:
    """ANN-67 E11 / ANN-80 Z2-Z3: a package must hold exactly one image once non-image files are ignored."""
    return XRAY_NO_IMAGE if count == 0 else XRAY_MULTIPLE


def _code_string(value) -> str | None:
    """A DICOM code string (CS) value: upper-case letters, digits, space and underscore, at most 16 characters.

    Anything else (free text, person-name punctuation, longer strings) is dropped, so a misused field cannot
    carry a name or other free text into the record.
    """
    if value is None:
        return None
    if not isinstance(value, str) and hasattr(value, "__len__"):  # multi-valued: the first value
        value = value[0] if len(value) else None
        if value is None:
            return None
    text = str(value).strip().upper()
    return text if _CS.fullmatch(text) else None


_PHOTOMETRIC_TERMS = frozenset({"MONOCHROME1", "MONOCHROME2", "RGB", "PALETTE COLOR", "YBR_FULL", "YBR_FULL_422",
                                "YBR_PARTIAL_420", "YBR_ICT", "YBR_RCT"})
_LUT_SHAPE_TERMS = frozenset({"IDENTITY", "INVERSE"})
_INTENT_TERMS = frozenset({"FOR PRESENTATION", "FOR PROCESSING"})
# Enumerated values per tag (PS3.3 C.7.6.2 ImageLaterality, C.7.3.1 Laterality).
_LATERALITY_VALUES = {"ImageLaterality": ("R", "L", "U", "B"), "Laterality": ("R", "L")}
_VOCABULARY_TAGS = ("BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality")
# In-memory stand-in passed to the resolver for a value that is present but not a vocabulary term, so its
# reasons say "not recognised" instead of "missing". Never stored: intake.json keeps ``None`` (review finding R2).
_UNRECOGNISED = "UNRECOGNISED"


def _enumerated(value, allowed: frozenset) -> str | None:
    """A code string only when it is one of the tag's enumerated / defined terms; ``None`` otherwise."""
    text = _code_string(value)
    return text if text in allowed else None


def _first_value(value):
    if value is not None and not isinstance(value, (str, bytes)) and hasattr(value, "__len__"):
        return value[0] if len(value) else None
    return value


def _vocabulary_fields(ds) -> Tuple[dict, dict]:
    """BodyPartExamined, ViewPosition and the two laterality tags, checked against the ANN-66 vocabulary.

    Privacy (review finding R2): a value is stored only as its vocabulary term (``xray_regions.known_*``); a value
    that is present but not a known term is stored as ``None`` and flagged under ``unrecognised``. The raw tag
    value never reaches ``intake.json`` or the manifest, so a name typed into one of these tags ("RAVI KUMAR")
    is dropped, even when it would pass a code-string check. Returns ``(stored fields, raw values in memory)``.
    """
    from emgmirror.ctapp import xray_regions

    raw = {k: _first_value(ds.get(k)) for k in _VOCABULARY_TAGS}
    out: dict = {"BodyPartExamined": xray_regions.known_body_part(raw["BodyPartExamined"]),
                 "ViewPosition": xray_regions.known_view_position(raw["ViewPosition"])}
    for key, allowed in _LATERALITY_VALUES.items():
        side = xray_regions.known_laterality(raw[key])
        out[key] = side if side in allowed else None
    out["unrecognised"] = {k: True for k in _VOCABULARY_TAGS
                           if out[k] is None and str(raw[k] if raw[k] is not None else "").strip()}
    return out, raw


def _spacing(ds, keyword: str) -> List[float] | None:
    """(row, column) spacing in mm from a two-valued DS attribute; ``None`` when absent or implausible."""
    value = ds.get(keyword)
    try:
        pair = [float(v) for v in value]
    except (TypeError, ValueError):
        return None
    if len(pair) != 2 or not all(math.isfinite(v) and 0 < v < 100 for v in pair):
        return None
    return pair


def _first_number(value) -> float | None:
    if value is None:
        return None
    if not isinstance(value, (str, bytes)) and hasattr(value, "__len__"):
        value = value[0] if len(value) else None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _percentile_window(values) -> Tuple[object, dict]:
    import numpy as np

    flat = values.ravel()
    step = max(1, flat.size // XRAY_PERCENTILE_SAMPLES)
    sample = flat[::step]
    sample = sample[np.isfinite(sample)]
    lo, hi = (float(v) for v in np.percentile(sample, XRAY_PERCENTILES)) if sample.size else (0.0, 1.0)
    if hi <= lo:
        hi = lo + 1.0
    unit = np.clip((values - lo) / (hi - lo), 0.0, 1.0)
    return unit, {"method": f"percentile p{XRAY_PERCENTILES[0]:g}-p{XRAY_PERCENTILES[1]:g}",
                  "low": lo, "high": hi, "sample_stride": step}


def _voi_to_unit(values, ds) -> Tuple[object, dict]:
    """Map modality-LUT output to [0, 1]: VOI LUT Sequence, else Window Center/Width, else percentiles."""
    import numpy as np

    if "VOILUTSequence" in ds and len(ds.VOILUTSequence):
        try:
            from pydicom.pixels import apply_voi_lut

            item = ds.VOILUTSequence[0]
            n_entries, first, _bits = (int(v) for v in item.LUTDescriptor)
            n_entries = n_entries or 65536
            domain = np.arange(first, first + n_entries)
            span = np.asarray(apply_voi_lut(domain, ds, index=0, prefer_lut=True), dtype=np.float64)
            lo, hi = float(span.min()), float(span.max())
            if hi > lo:
                mapped = apply_voi_lut(np.rint(values).astype(np.int64), ds, index=0, prefer_lut=True)
                unit = np.clip((np.asarray(mapped, dtype=np.float64) - lo) / (hi - lo), 0.0, 1.0)
                return unit, {"method": "VOI LUT Sequence (first LUT)", "lut_entries": n_entries}
        except Exception:  # noqa: BLE001 - a malformed LUT falls back to the window / percentiles
            pass
    centre, width = _first_number(ds.get("WindowCenter")), _first_number(ds.get("WindowWidth"))
    function = _code_string(ds.get("VOILUTFunction")) or "LINEAR"
    if centre is not None and width is not None and width > 0 and not (function == "LINEAR" and width < 1):
        if function == "SIGMOID":
            unit = 1.0 / (1.0 + np.exp(-4.0 * (values - centre) / width))
        elif function == "LINEAR_EXACT":
            unit = np.clip((values - (centre - width / 2.0)) / width, 0.0, 1.0)
        else:  # LINEAR, PS3.3 C.11.2.1.2.1
            function = "LINEAR"
            unit = np.clip((values - (centre - 0.5)) / max(width - 1.0, 1e-9) + 0.5, 0.0, 1.0)
        return unit, {"method": "Window Center/Width (first pair)", "centre": centre, "width": width,
                      "function": function}
    return _percentile_window(values)


def _xray_from_dicom(path: Path) -> dict:
    """Decode one radiograph to display values in [0, 1] (bone bright) and the allowlisted metadata."""
    with _quiet_pydicom():
        return _decode_dicom(path)


def _decode_dicom(path: Path) -> dict:
    import numpy as np
    import pydicom
    from pydicom.pixels import apply_modality_lut

    try:  # only the allowlist, the suggestion text and the pixels are parsed (ANN-67 F2/F3)
        ds = pydicom.dcmread(path, force=False, specific_tags=list(_XRAY_PARSED_TAGS))
    except Exception:  # noqa: BLE001 - never echo parser text (it can quote header values)
        raise ValueError(XRAY_UNREADABLE) from None
    sop = str(ds.get("SOPClassUID", "") or "")
    modality = _code_string(ds.get("Modality"))
    if not sop and not modality:
        raise ValueError(XRAY_UNREADABLE)
    if sop in _SOP_MAMMO or modality == "MG":
        raise ValueError("Mammograms are not supported. Upload an X-ray of a bone or joint.")
    if sop in _SOP_INTRAORAL or modality == "IO":
        raise ValueError("Dental (intra-oral) X-rays are not supported. Upload an X-ray of a bone or joint.")
    if modality in ("CT", "MR"):  # ANN-67 E5: one slice of a volume
        raise ValueError(XRAY_VOLUME_SLICE)
    modality_source = "DICOM Modality tag"
    if modality not in ("CR", "DX"):
        if sop == _SOP_CR:
            modality, modality_source = "CR", "DICOM SOP class (computed radiography)"
        elif sop in _SOP_DX:
            modality, modality_source = "DX", "DICOM SOP class (digital X-ray)"
        else:
            raise ValueError("This DICOM file is not an X-ray (CR or DX) image. Upload a single X-ray as a DICOM "
                             "file, PNG or JPEG.")
    rows, cols = int(ds.get("Rows", 0) or 0), int(ds.get("Columns", 0) or 0)
    if rows <= 0 or cols <= 0 or "PixelData" not in ds:
        raise ValueError(XRAY_UNREADABLE)
    if rows * cols > XRAY_MAX_PIXELS:
        raise ValueError(f"The X-ray is too large ({cols} x {rows} pixels; the limit is "
                         f"{XRAY_MAX_PIXELS / 1e6:g} million pixels).")
    warnings: List[str] = []
    frames = int(_first_number(ds.get("NumberOfFrames")) or 1)
    try:
        arr = ds.pixel_array  # pydicom 3 returns RGB for YBR colour data
    except Exception:  # noqa: BLE001 - unsupported transfer syntax or damaged pixel data (ANN-67 E8)
        raise ValueError(XRAY_UNREADABLE) from None
    if frames > 1:
        arr = arr[0]
        warnings.append(XRAY_MULTIFRAME_WARNING)
    photometric = _enumerated(ds.get("PhotometricInterpretation"), _PHOTOMETRIC_TERMS)
    shape = _enumerated(ds.get("PresentationLUTShape"), _LUT_SHAPE_TERMS)
    samples = int(ds.get("SamplesPerPixel", 1) or 1)
    inverted = False
    if samples > 1 or arr.ndim == 3:
        rgb = np.asarray(arr[..., :3], dtype=np.float64)
        unit = np.clip((rgb @ np.array([0.299, 0.587, 0.114])) / 255.0, 0.0, 1.0)
        window = {"method": "colour image converted to greyscale (no windowing)"}
        inversion = "not applicable (colour image)"
    else:
        values = np.asarray(apply_modality_lut(arr, ds), dtype=np.float64)
        unit, window = _voi_to_unit(values, ds)
        # MONOCHROME1 (minimum = white) and Presentation LUT Shape INVERSE describe the same single inversion:
        # DX requires INVERSE with MONOCHROME1, so the two are combined with "or", never applied twice.
        inverted = photometric == "MONOCHROME1" or shape == "INVERSE"
        if inverted:
            unit = 1.0 - unit
        inversion = ("inverted once after windowing (MONOCHROME1 / Presentation LUT Shape INVERSE)" if inverted
                     else "not inverted (MONOCHROME2)")
    intent = _enumerated(ds.get("PresentationIntentType"), _INTENT_TERMS)
    if intent == "FOR PROCESSING" or sop == "1.2.840.10008.5.1.4.1.1.1.1.1":
        warnings.append(XRAY_FOR_PROCESSING_WARNING)
    if _code_string(ds.get("BurnedInAnnotation")) != "NO":
        warnings.append(XRAY_BURNED_IN_WARNING)
    vocab, raw = _vocabulary_fields(ds)
    xray = {
        "modality": modality,
        **vocab,
        "PixelSpacing": _spacing(ds, "PixelSpacing"),
        "ImagerPixelSpacing": _spacing(ds, "ImagerPixelSpacing"),
        "PatientOrientation": _patient_orientation(ds.get("PatientOrientation")),
    }
    # Input of xray_regions.resolve: the vocabulary terms above (or a stand-in for an unrecognised value), region
    # codes, and free text that only feeds the resolver's ``suggested`` ids: the descriptions and an unrecognised
    # BodyPartExamined. Held in memory; never written (see _handler_xray). Reasons never quote it (R4).
    from emgmirror.ctapp import xray_regions

    resolve_input = {
        **{k: _UNRECOGNISED if k in vocab["unrecognised"] else vocab[k] for k in _VOCABULARY_TAGS},
        "AnatomicRegionSequence": _region_codes(ds.get("AnatomicRegionSequence")),
        **{k: str(ds.get(k)) for k in XRAY_SUGGESTION_TAGS if isinstance(ds.get(k), str)},
    }
    if "BodyPartExamined" in vocab["unrecognised"] and isinstance(raw["BodyPartExamined"], str):
        resolve_input[xray_regions.UNRECOGNISED_BODY_PART_TEXT] = raw["BodyPartExamined"]
    display = {
        "photometric_interpretation": photometric,
        "presentation_lut_shape": shape,
        "presentation_intent": intent,
        "window": window,
        "inverted": inverted,
        "inversion": inversion,
    }
    sop_name = {_SOP_CR: "CR", "1.2.840.10008.5.1.4.1.1.1.1": "DX for presentation",
                "1.2.840.10008.5.1.4.1.1.1.1.1": "DX for processing", "1.2.840.10008.5.1.4.1.1.7": "Secondary Capture"}
    return {"unit": unit, "xray": xray, "display": display, "warnings": warnings, "source_format": "DICOM",
            "modality_source": modality_source, "sop_class": sop_name.get(sop, "other"), "frames": frames,
            "resolve_input": resolve_input, "is_photo": False}


def _patient_orientation(value) -> List[str] | None:
    """PatientOrientation (0020,0020) as two direction codes (e.g. ``["A", "F"]``); ``None`` when absent/invalid."""
    if value is None or isinstance(value, (bytes, bytearray)):
        return None
    parts = [str(v).strip().upper() for v in ([value] if isinstance(value, str) else value)]
    if len(parts) == 1 and "\\" in parts[0]:
        parts = parts[0].split("\\")
    return parts if len(parts) == 2 and all(_ORIENTATION.fullmatch(p) for p in parts) else None


def _region_codes(sequence) -> List[dict]:
    """AnatomicRegionSequence code values (code-like strings only; meanings and free text are dropped)."""
    out = []
    for item in sequence or []:
        code = str(getattr(item, "CodeValue", "") or "").strip()
        if _CODE_VALUE.fullmatch(code):
            out.append({"CodeValue": code})
    return out


def _xray_from_bitmap(path: Path, kind: str) -> dict:
    """Decode a PNG or JPEG to display values in [0, 1]. EXIF orientation is applied; all metadata is dropped."""
    import warnings as _warnings

    import numpy as np
    from PIL import Image, ImageOps

    try:
        with _warnings.catch_warnings():
            _warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as im:
                if im.format not in ("PNG", "JPEG"):
                    raise ValueError(XRAY_UNREADABLE)
                width, height = im.size
                if width * height > XRAY_MAX_PIXELS:  # checked from the header, before any pixels are decoded
                    raise ValueError(f"The image is too large ({width} x {height} pixels; the limit is "
                                     f"{XRAY_MAX_PIXELS / 1e6:g} million pixels).")
                im.load()
                im = ImageOps.exif_transpose(im)
                mode = im.mode
                if mode in ("I;16", "I;16B", "I;16L", "I", "F"):
                    values = np.asarray(im, dtype=np.float64)
                    unit, window = _percentile_window(values)
                    window["source_bits"] = 16 if mode.startswith("I;16") else 32
                else:
                    grey = np.asarray(im.convert("L"), dtype=np.float64)
                    unit = grey / 255.0
                    window = {"method": "8-bit image used as is" + ("" if mode == "L" else
                                                                     " (converted to greyscale)")}
    except ValueError:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise ValueError(f"The image is too large (the limit is {XRAY_MAX_PIXELS / 1e6:g} million pixels).") from None
    except Exception:  # noqa: BLE001 - Pillow errors may quote file content; never echo them
        raise ValueError(XRAY_UNREADABLE) from None
    display = {"photometric_interpretation": None, "presentation_lut_shape": None, "presentation_intent": None,
               "window": window, "inverted": False, "inversion": "not inverted (PNG/JPEG are shown as stored)"}
    xray = {"modality": "XR", "BodyPartExamined": None, "ViewPosition": None, "ImageLaterality": None,
            "Laterality": None, "unrecognised": {}, "PixelSpacing": None, "ImagerPixelSpacing": None, "PatientOrientation": None}
    return {"unit": unit, "xray": xray, "display": display, "warnings": [XRAY_BURNED_IN_WARNING],
            "source_format": kind.upper(), "modality_source": "PNG/JPEG image (no modality recorded; shown as XR)",
            "sop_class": None, "frames": 1, "resolve_input": {}, "is_photo": True}


def _write_display_png(unit, destination: Path) -> dict:
    """8-bit greyscale PNG, long side capped at ``XRAY_MAX_LONG_SIDE`` (aspect kept). No metadata chunks."""
    import numpy as np
    from PIL import Image

    pixels = np.rint(np.clip(unit, 0.0, 1.0) * 255.0).astype(np.uint8)
    rows, cols = pixels.shape
    image = Image.fromarray(pixels)
    scale = min(1.0, XRAY_MAX_LONG_SIDE / max(rows, cols))
    if scale < 1.0:
        size = (max(1, round(cols * scale)), max(1, round(rows * scale)))
        image = image.resize(size, Image.Resampling.LANCZOS)
    image.info.clear()
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp = destination.with_name(destination.name + ".tmp")
    image.save(tmp, format="PNG")  # no pnginfo / exif / icc_profile arguments: no text or metadata chunks
    tmp.replace(destination)
    return {"source_rows": rows, "source_columns": cols, "rows": image.height, "columns": image.width,
            "resized": scale < 1.0, "row_scale": rows / image.height, "column_scale": cols / image.width}


def _matcher_xray(upload: Path, extracted: List[Path], package_root: Path) -> bool:
    suffix = upload_suffix(upload.name)
    if suffix in XRAY_SUFFIXES or suffix in HEIC_SUFFIXES:
        return True
    return suffix == ".zip" and _xray_images(extracted) is not None


def is_xray_upload(upload: Path, job_dir: Path, modality_hint: str | None = None) -> bool:
    """Whether a failed job's upload is (or was being handled as) an X-ray (review finding R5).

    Used after a failure, so it never extracts or decodes anything: a single ``.dcm`` / PNG / JPEG / HEIC file
    counts by its type (the X-ray adapter takes every such upload); a job whose intake record says ``xray_2d``
    counts; a ZIP counts when its extraction index lists an X-ray-only package, or lists nothing at all after
    the X-ray adapter pruned it (ANN-80 Z3, an X-ray modality hint). CT / MR jobs never count."""
    from emgmirror.ctapp import modality as modality_mod

    suffix = upload_suffix(upload.name)
    if suffix in XRAY_SUFFIXES or suffix in HEIC_SUFFIXES:
        return True
    record = job_dir / "intake.json"
    try:
        if record.is_file() and json.loads(record.read_text(encoding="utf-8")).get("kind") == XRAY_KIND:
            return True
    except (OSError, ValueError):
        pass
    index = job_dir / PACKAGE_INDEX
    if suffix != ".zip" or not index.is_file():
        return False
    try:
        rel = json.loads(index.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not rel:
        return modality_mod.normalize_modality(modality_hint, default=None) in modality_mod.XRAY_MODALITIES
    root = job_dir / PACKAGE_DIR
    paths = [root.joinpath(*PurePosixPath(r).parts) for r in rel]
    return all(p.is_file() for p in paths) and _xray_images(paths) is not None


def _handler_xray(
    upload: Path,
    extracted: List[Path],
    package_root: Path,
    job_dir: Path,
    output: Path,
    max_expanded_bytes: int,
    *,
    selection: str | None = None,
) -> dict:
    """Prepare one radiograph for display: ``result/xray.png`` and an allowlisted record (no NIfTI is written)."""
    if selection is not None:
        raise ValueError("A series choice does not apply to an X-ray upload.")
    from emgmirror.ctapp import xray_regions

    package = None
    if upload_suffix(upload.name) == ".zip":
        images = _xray_images(extracted) or []
        _prune_xray_package(job_dir, package_root, extracted, images)  # ANN-80 Z4: ignored files are not kept
        if len(images) != 1:  # ANN-67 E11 / ANN-80 Z2: refused before any image is decoded
            raise ValueError(_xray_count_message(len(images)))
        source, kind = images[0]
        package = "ZIP"
    else:
        source, kind = upload, _file_kind(upload)
        if kind in (None, "dicom_raw"):  # a single DICOM file without a preamble stays unreadable, as before
            raise ValueError(XRAY_HEIC if upload_suffix(upload.name) in HEIC_SUFFIXES else XRAY_UNREADABLE)
    if kind == "heic":
        raise ValueError(XRAY_HEIC)
    try:
        decoded = _xray_from_dicom(source) if kind == "dicom" else _xray_from_bitmap(source, kind)
    except (ValueError, MemoryError):
        raise
    except Exception:  # noqa: BLE001 - ANN-67 E8: any decoder failure is a plain refusal, never a server error
        raise ValueError(XRAY_UNREADABLE) from None
    resolved = xray_regions.resolve(decoded.pop("resolve_input"))
    size = _write_display_png(decoded["unit"], job_dir / "result" / XRAY_DISPLAY_FILE)
    xray = decoded["xray"]
    for key in ("PixelSpacing", "ImagerPixelSpacing"):
        if xray[key] is not None and size["resized"]:  # spacing of the display image
            xray[key] = [xray[key][0] * size["row_scale"], xray[key][1] * size["column_scale"]]
    xray["rows"], xray["columns"] = size["rows"], size["columns"]
    display = {
        "file": XRAY_DISPLAY_FILE,
        "format": "PNG, 8-bit greyscale, no metadata chunks",
        "rows": size["rows"],
        "columns": size["columns"],
        "source_rows": size["source_rows"],
        "source_columns": size["source_columns"],
        "resized": size["resized"],
        "max_long_side": XRAY_MAX_LONG_SIDE,
        **decoded["display"],
    }
    info = {
        "adapter": "xray-2d",
        "kind": XRAY_KIND,
        "source_format": decoded["source_format"],
        **({"package_format": package} if package else {}),
        "modality": xray["modality"],
        "modality_source": decoded["modality_source"],
        "sop_class": decoded["sop_class"],
        "frames": decoded["frames"],
        "intensity_units": "display grey values (8-bit), not calibrated",
        "xray": xray,
        "display": display,
        "warnings": decoded["warnings"],
        "is_photo": decoded["is_photo"],
        "resolved": resolved,
        "notices": _xray_notices(decoded, xray, resolved),
        "privacy": {
            "allowlist": "only the listed display and acquisition attributes are read from the file",
            "attributes_read": list(XRAY_TAG_ALLOWLIST) if kind == "dicom" else [],
            "free_text": ("series description, protocol name and a body part value that is not a known term are "
                          "read in memory only to suggest a body area; the text is not stored") if kind == "dicom"
                         else None,
            "vocabulary_checked": ("body part, view and laterality are stored only as known terms; an unknown "
                                   "value is stored as null and listed under xray.unrecognised")
                                  if kind == "dicom" else None,
            "image_metadata_stripped": True,
            "burned_in_text_removed": False,
        },
    }
    return info


def _xray_notices(decoded: dict, xray: dict, resolved: dict) -> List[str]:
    """ANN-67 notice codes (:data:`XRAY_NOTICES`) for the viewer; copy for each code lives in the viewer."""
    warnings = decoded["warnings"]
    found = {
        "multiframe": XRAY_MULTIFRAME_WARNING in warnings,  # E6: frame 1 only
        "for_processing": XRAY_FOR_PROCESSING_WARNING in warnings,  # E7: raw detector image, default window
        "burned_in": XRAY_BURNED_IN_WARNING in warnings,  # E10: BurnedInAnnotation YES or missing
        "phone_photo": decoded["is_photo"],  # E9: any PNG / JPEG may be a photo of a film or screen
        "orientation_missing": xray.get("PatientOrientation") is None,  # C2 / P1: flip not verified
        # E4: both laterality tags present and different (the resolver then leaves the side empty)
        "side_conflict": bool(xray.get("ImageLaterality") and xray.get("Laterality")
                              and xray["ImageLaterality"] != xray["Laterality"]
                              and resolved["laterality"] != "none"),
    }
    return [code for code in XRAY_NOTICES if found[code]]


# Register built‑in adapters. The X-ray adapter goes first: it matches only single X-ray files and ZIPs whose
# images are all radiographs, so CT / MR packages still reach ``dicom-series`` and ``simpleitk-volume``.
register_adapter("xray-2d", _matcher_xray, _handler_xray)
register_adapter("simpleitk-volume", _matcher_simpleitk_volume, _handler_simpleitk_volume)
register_adapter("dicom-series", _matcher_dicom_series, _handler_dicom_series)

# ---------------------------------------------------------------------------
# normalize_upload – core entry point
# ---------------------------------------------------------------------------

def normalize_upload(
    upload: Path,
    job_dir: Path,
    output: Path,
    max_expanded_bytes: int,
    modality_hint: str | None = None,
    selection: str | None = None,
) -> dict:
    """Resolve an upload and write a canonical NIfTI volume.

    The function extracts ZIP archives when needed (reusing an extraction made for the series listing),
    then iterates the registered adapters to find one whose ``matcher`` returns ``True``. The selected
    adapter's ``handler`` performs the conversion and returns the metadata dictionary.

    ``modality_hint`` applies to volume files (NIfTI/NRRD/MHA), which carry no modality; it
    defaults to CT. DICOM uploads use the Modality tag of the selected series instead.
    ``selection`` is a candidate id from :func:`list_candidates` (a DICOM series id or a volume path in
    the ZIP) chosen by the user; ``None`` uses the automatic choice. ``intake.json`` records which.
    """
    from emgmirror.ctapp import modality as modality_mod

    hint = modality_mod.normalize_modality(modality_hint, default=None)
    suffix = upload_suffix(upload.name)
    if suffix is None:
        raise ValueError(
            "Unsupported upload format. Provide a CT series ZIP or a supported 3D medical image volume."
        )
    selection = None if selection is None or str(selection).strip() == "" else str(selection).strip()

    extracted, package_root = prepare_package(upload, job_dir, max_expanded_bytes)
    key = str(package_root.resolve())
    try:
        for name, entry in _ADAPTER_REGISTRY.items():
            if entry["matcher"](upload, extracted, package_root):
                if name == "simpleitk-volume" and hint in modality_mod.XRAY_MODALITIES:
                    raise ValueError(modality_mod.XRAY_VOLUME_MESSAGE)
                info = entry["handler"](upload, extracted, package_root, job_dir, output, max_expanded_bytes,
                                        selection=selection)
                break
        else:
            if suffix == ".zip" and hint in modality_mod.XRAY_MODALITIES:  # ANN-80 Z3/Z4: nothing kept
                _prune_xray_package(job_dir, package_root, extracted, [])
                raise ValueError(XRAY_NO_IMAGE)
            raise ValueError(_NOTHING_FOUND if suffix == ".zip" else
                             "No suitable intake adapter found for the uploaded data.")
    finally:
        _SCAN_CACHE.pop(key, None)
    info["selection"] = "user" if selection is not None else "auto"

    if info.get("kind") == XRAY_KIND:  # 2D display image only: no canonical volume, no HU check
        if hint and hint != info["modality"]:
            info["modality_hint_ignored"] = hint
        (job_dir / "intake.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
        return info

    if "modality" in info:  # read from the data (DICOM); a hint does not override it
        if hint and hint != info["modality"]:
            info["modality_hint_ignored"] = hint
        modality = info["modality"]
    else:
        modality = hint or modality_mod.DEFAULT_MODALITY
        info["modality_source"] = "client hint" if hint else "default (no modality in volume files)"
    modality_mod.annotate_intake(info, modality, output)
    from emgmirror.ctapp import hu_check  # ANN-61: HU offset check (CT); refusal raises after recording
    hu_check.apply(info, output, job_dir)

    (job_dir / "intake.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    return info
