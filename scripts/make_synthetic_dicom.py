#!/usr/bin/env python3
"""Write a small synthetic CT DICOM series (a ZIP) for end-to-end upload tests (ANN-74).

    python scripts/make_synthetic_dicom.py OUT.zip [--slices 48] [--rows 128] [--cols 160]
                                                    [--spacing 1.5 1.5 2.5] [--json]

The phantom is an axial, head-first-supine series in patient LPS mm:

* air (-1000 HU) around an elliptical body;
* a fat layer (-100 HU) around a muscle core (50 HU);
* two cortical-bone rods (1000 HU) running through every slice: a "spine" posterior of the body centre and a
  rod on the patient's LEFT only (LPS +x), so a left/right or anterior/posterior flip in any viewer shows up.

Geometry is exact and written the DICOM way: ImageOrientationPatient (identity rows/columns), ImagePositionPatient
per slice, PixelSpacing (row, column), SliceThickness equal to the slice spacing, and stored values as uint16 with
RescaleSlope 1 / RescaleIntercept -1024 (HU = stored - 1024). One SeriesInstanceUID for the whole series.

No patient data: names and IDs are fixed dummy values, no dates or times are written. The output is
deterministic: UIDs are derived from the parameters, ZIP entries carry a fixed timestamp, so the same arguments
give a byte-identical ZIP (for a given pydicom version). With ``--json`` the geometry and landmark points
(LPS mm, voxel indices, expected HU) are printed for tests to compute expected positions from.
"""
from __future__ import annotations

import argparse
import io
import json
import sys
import zipfile
from pathlib import Path

import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid

HU = {"air": -1000, "fat": -100, "muscle": 50, "bone": 1000}
INTERCEPT = -1024
MAX_ZIP_BYTES = 2 * 1024 * 1024

# Phantom shapes in LPS mm (x: patient left, y: posterior); independent of the voxel grid.
BODY_CENTRE = (0.0, -5.0)
BODY_AXES = (105.0, 80.0)  # outer (fat) ellipse semi-axes x, y
MUSCLE_AXES = (90.0, 66.0)  # inner (muscle) ellipse
SPINE = {"centre": (0.0, 40.0), "radius": 14.0}
LEFT_ROD = {"centre": (55.0, 0.0), "radius": 11.0}


def grid(rows: int, cols: int, slices: int, spacing: tuple[float, float, float]) -> dict:
    """The series grid in SimpleITK terms (LPS mm): size x, y, z, spacing, origin of voxel (0, 0, 0), direction."""
    sx, sy, sz = spacing
    # origin chosen so that the field of view is not centred on 0 (an offset error cannot cancel out)
    origin = (-120.0, -100.0, -60.0)
    return {"dimensions_xyz": [cols, rows, slices], "spacing_mm_xyz": [sx, sy, sz], "origin_mm": list(origin),
            "direction": [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]}


def phantom_slice(g: dict) -> np.ndarray:
    """HU of one axial slice (rows, cols); the phantom is the same on every slice."""
    cols, rows, _ = g["dimensions_xyz"]
    sx, sy, _ = g["spacing_mm_xyz"]
    ox, oy, _ = g["origin_mm"]
    y, x = np.mgrid[0:rows, 0:cols]
    x = ox + x * sx
    y = oy + y * sy

    def ellipse(axes):
        return ((x - BODY_CENTRE[0]) / axes[0]) ** 2 + ((y - BODY_CENTRE[1]) / axes[1]) ** 2 < 1.0

    def disk(d):
        return (x - d["centre"][0]) ** 2 + (y - d["centre"][1]) ** 2 < d["radius"] ** 2

    hu = np.full((rows, cols), HU["air"], np.int32)
    hu[ellipse(BODY_AXES)] = HU["fat"]
    hu[ellipse(MUSCLE_AXES)] = HU["muscle"]
    hu[disk(SPINE) | disk(LEFT_ROD)] = HU["bone"]
    return hu


def describe(g: dict) -> dict:
    """Geometry and landmark points (LPS mm on the middle slice, nearest voxel index, expected HU)."""
    nz = g["dimensions_xyz"][2]
    k_mid = (nz - 1) // 2
    z_mid = g["origin_mm"][2] + k_mid * g["spacing_mm_xyz"][2]
    points = {
        "bone_left_rod": (*LEFT_ROD["centre"], "bone"),
        "bone_spine": (*SPINE["centre"], "bone"),
        "muscle": (-40.0, -5.0, "muscle"),
        "fat": (0.0, -5.0 - (BODY_AXES[1] + MUSCLE_AXES[1]) / 2, "fat"),
        "air": (-110.0, -90.0, "air"),
    }
    out = {}
    for name, (x, y, tissue) in points.items():
        lps = [x, y, z_mid]
        ijk = [int(round((lps[a] - g["origin_mm"][a]) / g["spacing_mm_xyz"][a])) for a in range(3)]
        out[name] = {"lps_mm": lps, "ijk": ijk, "tissue": tissue, "hu": HU[tissue]}
    return {**g, "coordinate_frame": "LPS mm (DICOM patient / SimpleITK)", "middle_slice": k_mid,
            "hu": HU, "landmarks": out}


def _uid(*parts) -> str:
    return generate_uid(entropy_srcs=["emgmirror-synthetic-ct-v1", *map(str, parts)])


def write_series(out: Path, *, slices: int = 48, rows: int = 128, cols: int = 160,
                 spacing: tuple[float, float, float] = (1.5, 1.5, 2.5)) -> dict:
    """Write the ZIP and return :func:`describe` of its grid."""
    if slices < 8:
        raise ValueError("at least 8 slices are needed for a volume")
    g = grid(rows, cols, slices, spacing)
    sx, sy, sz = spacing
    key = (slices, rows, cols, sx, sy, sz)
    study_uid, series_uid, frame_uid = _uid("study", *key), _uid("series", *key), _uid("frame", *key)
    stored = (phantom_slice(g) - INTERCEPT).astype(np.uint16).tobytes()
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for k in range(slices):
            z = g["origin_mm"][2] + k * sz
            meta = FileMetaDataset()
            meta.MediaStorageSOPClassUID = CTImageStorage
            meta.MediaStorageSOPInstanceUID = _uid("sop", k, *key)
            meta.TransferSyntaxUID = ExplicitVRLittleEndian
            ds = Dataset()
            ds.file_meta = meta
            ds.SOPClassUID, ds.SOPInstanceUID = CTImageStorage, meta.MediaStorageSOPInstanceUID
            # dummy, non-identifying values only; dates and times are left empty (type 2)
            ds.PatientName, ds.PatientID = "ANONYMOUS^SYNTHETIC", "SYNTHETIC-PHANTOM"
            ds.PatientBirthDate, ds.PatientSex = "", "O"
            ds.StudyDate = ds.StudyTime = ds.SeriesDate = ds.SeriesTime = ""
            ds.AccessionNumber, ds.ReferringPhysicianName, ds.StudyID = "", "", "1"
            ds.StudyInstanceUID, ds.SeriesInstanceUID, ds.FrameOfReferenceUID = study_uid, series_uid, frame_uid
            ds.Modality, ds.Manufacturer = "CT", "emgmirror synthetic phantom"
            ds.SeriesNumber, ds.InstanceNumber = 1, k + 1
            ds.SeriesDescription, ds.ConvolutionKernel = "Synthetic phantom (no patient data)", "STANDARD"
            ds.ImageType = ["DERIVED", "SECONDARY", "AXIAL"]
            ds.PatientPosition = "HFS"
            ds.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
            ds.ImagePositionPatient = [float(g["origin_mm"][0]), float(g["origin_mm"][1]), float(z)]
            ds.SliceLocation = float(z)
            ds.PixelSpacing = [float(sy), float(sx)]  # row spacing (y), column spacing (x)
            ds.SliceThickness = float(sz)
            ds.Rows, ds.Columns = rows, cols
            ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
            ds.BitsAllocated = ds.BitsStored = 16
            ds.HighBit, ds.PixelRepresentation = 15, 0
            ds.RescaleSlope, ds.RescaleIntercept, ds.RescaleType = 1, INTERCEPT, "HU"
            ds.WindowCenter, ds.WindowWidth = 40, 400
            ds.PixelData = stored
            buf = io.BytesIO()
            ds.save_as(buf, enforce_file_format=True)
            info = zipfile.ZipInfo(f"synthetic_ct/IM{k + 1:04d}.dcm", date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, buf.getvalue(), compresslevel=9)
    if out.stat().st_size > MAX_ZIP_BYTES:
        raise ValueError(f"{out} is {out.stat().st_size} bytes, above the {MAX_ZIP_BYTES} byte budget")
    return describe(g)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("out", type=Path, help="ZIP file to write")
    ap.add_argument("--slices", type=int, default=48)
    ap.add_argument("--rows", type=int, default=128)
    ap.add_argument("--cols", type=int, default=160)
    ap.add_argument("--spacing", type=float, nargs=3, default=(1.5, 1.5, 2.5), metavar=("X", "Y", "Z"),
                    help="voxel spacing in mm: column (x), row (y), slice (z)")
    ap.add_argument("--json", action="store_true", help="print the geometry and landmarks as JSON")
    a = ap.parse_args(argv)
    info = write_series(a.out, slices=a.slices, rows=a.rows, cols=a.cols, spacing=tuple(a.spacing))
    if a.json:
        print(json.dumps({**info, "zip": str(a.out), "zip_bytes": a.out.stat().st_size}))
    else:
        print(f"wrote {a.out} ({a.out.stat().st_size} bytes, {a.slices} slices, pydicom {pydicom.__version__})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
