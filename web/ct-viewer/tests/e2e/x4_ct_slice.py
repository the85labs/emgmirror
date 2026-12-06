#!/usr/bin/env python3
"""One CT slice, saved as a lone .dcm, for the ANN-67 E5 end-to-end test (a CT/MR file uploaded as if it were an X-ray).

    python web/ct-viewer/tests/e2e/x4_ct_slice.py OUT_DIR      # prints {"ct_slice": "<path>"}

Every X-ray input of the end-to-end tests comes from ``scripts/make_synthetic_xray.py`` (X3b); that script writes no
CT, so this is the one extra file. Synthetic only: "TEST^SYNTHETIC", no dates, deterministic UIDs.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid


def uid(name: str) -> str:
    return generate_uid(entropy_srcs=["ann-67-x4-synthetic", name])


def ct_slice(path: Path) -> Path:
    """One axial slice of a CT volume (ImagePositionPatient / SliceThickness set)."""
    px = np.full((128, 128), 24, dtype=np.uint16)  # stored = HU + 1024
    px[32:96, 32:96] = 1024 + 40
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = pydicom.uid.CTImageStorage
    meta.MediaStorageSOPInstanceUID = uid("ct-sop")
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = meta
    ds.SOPClassUID, ds.SOPInstanceUID = meta.MediaStorageSOPClassUID, meta.MediaStorageSOPInstanceUID
    ds.Modality = "CT"
    ds.StudyInstanceUID, ds.SeriesInstanceUID = uid("study"), uid("ct-series")
    ds.SeriesNumber, ds.InstanceNumber = 1, 1
    ds.PatientName, ds.PatientID = "TEST^SYNTHETIC", "SYNTHETIC-0001"
    ds.BodyPartExamined = "CHEST"
    ds.Rows, ds.Columns = px.shape
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
    ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 16, 15, 0
    ds.RescaleSlope, ds.RescaleIntercept = 1.0, -1024.0
    ds.ImagePositionPatient = [0.0, 0.0, -100.0]
    ds.ImageOrientationPatient = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
    ds.PixelSpacing, ds.SliceThickness = [0.8, 0.8], 1.0
    ds.PixelData = px.tobytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    ds.save_as(path, enforce_file_format=True)
    return path


if __name__ == "__main__":
    out = Path(sys.argv[1])
    print(json.dumps({"ct_slice": str(ct_slice(out / "ct_slice.dcm"))}))
