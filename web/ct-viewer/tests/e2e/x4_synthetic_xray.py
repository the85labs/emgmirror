#!/usr/bin/env python3
"""Minimal synthetic X-ray inputs for the ANN-67 X4 end-to-end tests (tests/xray_e2e.spec.ts).

    python web/ct-viewer/tests/e2e/x4_synthetic_xray.py OUT_DIR

Prints one JSON object (file paths) on stdout. TEMPORARY: X3b's ``scripts/make_synthetic_xray.py`` replaces this
when it lands (design §5e). Synthetic only: fixed dummy names ("TEST^SYNTHETIC"), no dates, deterministic UIDs.

Writes:
- ``knee_dx.dcm``: one DX frame, BodyPartExamined KNEE, ViewPosition AP, no laterality
- ``three_dx.zip``: three single-frame DX files (E11)
- ``photo_gps.jpg``: a JPEG with EXIF carrying GPS (E9)
- ``corrupt.png``: a PNG signature followed by garbage (E8)
- ``ct_slice.dcm``: one CT slice of a volume, uploaded as if it were an X-ray (E5)
"""
from __future__ import annotations

import io
import json
import sys
import zipfile
from pathlib import Path

import numpy as np
import pydicom
from PIL import Image
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

ROWS, COLS = 512, 416


def uid(name: str) -> str:
    return generate_uid(entropy_srcs=["ann-67-x4-synthetic", name])


def phantom() -> np.ndarray:
    v = np.full((ROWS, COLS), 300.0)
    v[ROWS // 8: -ROWS // 8, COLS // 6: -COLS // 6] = 1500.0  # soft tissue
    v[ROWS // 4: -ROWS // 4, COLS // 2 - COLS // 10: COLS // 2 + COLS // 10] = 3500.0  # bone
    v[20:60, 20:28] = 4000.0  # a bright marker on image-left
    return np.clip(np.rint(v), 0, 4095).astype(np.uint16)


def dicom(path: Path, name: str, *, modality: str = "DX", extra: dict | None = None,
          pixels: np.ndarray | None = None) -> Path:
    sop = {"DX": pydicom.uid.DigitalXRayImageStorageForPresentation, "CT": pydicom.uid.CTImageStorage}[modality]
    px = phantom() if pixels is None else pixels
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = sop
    meta.MediaStorageSOPInstanceUID = uid(name + "-sop")
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = meta
    ds.SOPClassUID, ds.SOPInstanceUID = sop, meta.MediaStorageSOPInstanceUID
    ds.Modality = modality
    ds.StudyInstanceUID = uid("study")
    ds.SeriesInstanceUID = uid(name + "-series")
    ds.SeriesNumber, ds.InstanceNumber = 1, 1
    ds.PatientName, ds.PatientID = "TEST^SYNTHETIC", "SYNTHETIC-0001"
    ds.Rows, ds.Columns = px.shape
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
    ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 12, 11, 0
    ds.RescaleSlope, ds.RescaleIntercept = 1.0, 0.0
    if modality == "DX":
        ds.BodyPartExamined, ds.ViewPosition = "KNEE", "AP"
        ds.ImagerPixelSpacing = [0.15, 0.15]
        ds.PresentationIntentType = "FOR PRESENTATION"
    for key, value in (extra or {}).items():
        setattr(ds, key, value)
    ds.PixelData = px.tobytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    ds.save_as(path, enforce_file_format=True)
    return path


def ct_slice(path: Path) -> Path:
    """One axial slice of a CT volume (ImagePositionPatient / SliceThickness set), saved as a lone .dcm."""
    px = np.full((128, 128), 24, dtype=np.uint16)  # stored = HU + 1024
    px[32:96, 32:96] = 1024 + 40
    return dicom(path, "ct-slice", modality="CT", pixels=px, extra={
        "BodyPartExamined": "CHEST", "ImagePositionPatient": [0.0, 0.0, -100.0],
        "ImageOrientationPatient": [1.0, 0.0, 0.0, 0.0, 1.0, 0.0], "PixelSpacing": [0.8, 0.8],
        "SliceThickness": 1.0, "RescaleIntercept": -1024.0, "BitsStored": 16, "HighBit": 15})


def photo_with_gps(path: Path) -> Path:
    img = Image.fromarray((phantom() / 16).astype(np.uint8)).convert("RGB")
    exif = Image.Exif()
    exif[0x010F] = "SYNTHETIC CAMERA"  # Make
    gps = exif.get_ifd(0x8825)
    gps[1], gps[2] = "N", (12.0, 34.0, 56.0)  # GPSLatitudeRef, GPSLatitude
    gps[3], gps[4] = "E", (65.0, 43.0, 21.0)  # GPSLongitudeRef, GPSLongitude
    img.save(path, "JPEG", quality=90, exif=exif)
    check = Image.open(path).getexif().get_ifd(0x8825)
    assert check.get(1) == "N", "GPS EXIF was not written"
    return path


def main() -> int:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    knee = dicom(out / "knee_dx.dcm", "knee")
    zip_path = out / "three_dx.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for n, side in enumerate(["L", "R", "L"], start=1):
            buf = io.BytesIO()
            p = dicom(out / f"_dx_{n}.dcm", f"dx-{n}", extra={"ImageLaterality": side})
            buf.write(p.read_bytes())
            p.unlink()
            z.writestr(f"xray_{n}.dcm", buf.getvalue())
    corrupt = out / "corrupt.png"
    corrupt.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 8)
    files = {
        "knee_dx": str(knee),
        "three_dx_zip": str(zip_path),
        "photo_gps": str(photo_with_gps(out / "photo_gps.jpg")),
        "corrupt_png": str(corrupt),
        "ct_slice": str(ct_slice(out / "ct_slice.dcm")),
    }
    print(json.dumps(files))
    return 0


if __name__ == "__main__":
    sys.exit(main())
