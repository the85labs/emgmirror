#!/usr/bin/env python3
"""Minimal synthetic X-ray inputs for the ANN-67 X4 end-to-end tests (tests/xray_e2e.spec.ts).

    python web/ct-viewer/tests/e2e/x4_synthetic_xray.py OUT_DIR            # the E2E inputs
    python web/ct-viewer/tests/e2e/x4_synthetic_xray.py OUT_DIR --samples  # the demo sample photos (runbook)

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


def film(kind: str) -> Image.Image:
    """A schematic, clearly synthetic radiograph (dark film, bright bones) of a knee, hand or chest, 800 x 1000."""
    from PIL import ImageDraw, ImageFilter

    im = Image.new("L", (800, 1000), 18)
    d = ImageDraw.Draw(im)
    if kind == "knee":  # femur above, tibia and fibula below, patella in front
        d.rounded_rectangle((330, 40, 470, 480), 50, fill=205)
        d.rounded_rectangle((300, 520, 500, 960), 45, fill=205)
        d.rounded_rectangle((520, 540, 570, 960), 20, fill=190)
        d.ellipse((345, 430, 455, 540), fill=150)
    elif kind == "hand":  # palm and five fingers
        d.rounded_rectangle((250, 560, 550, 900), 60, fill=150)
        for i, x in enumerate((265, 345, 415, 485, 545)):
            top = 120 + abs(i - 2) * 90 + (60 if i in (0, 4) else 0)
            d.rounded_rectangle((x - 22, top, x + 22, 580), 20, fill=205)
    else:  # chest: spine, ribs and two darker lung fields
        d.ellipse((120, 140, 380, 800), fill=60)
        d.ellipse((420, 140, 680, 800), fill=60)
        d.rounded_rectangle((380, 80, 420, 960), 15, fill=210)
        for k in range(9):
            y = 200 + k * 70
            d.arc((90, y - 60, 400, y + 90), 200, 340, fill=200, width=10)
            d.arc((400, y - 60, 710, y + 90), 200, 340, fill=200, width=10)
    d.rectangle((24, 24, 74, 124), fill=240)  # a bright side marker block on image-left
    d.text((90, 40), "SYNTHETIC", fill=240)
    return im.filter(ImageFilter.GaussianBlur(1.6))


def photo_scene(kind: str, scene: str) -> Image.Image:
    """A phone photo of a film. scene: table | lightbox | screen | glare | tilt | cropped."""
    from PIL import ImageFilter

    w, h = 1600, 1200
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:h, 0:w]
    if scene in ("lightbox", "tilt"):
        base = 215 + 25 * np.exp(-(((xx - w / 2) / 900) ** 2 + ((yy - h / 2) / 700) ** 2))  # a bright backlit sheet
        rgb = np.stack([base, base, base * 1.04], axis=-1)
    elif scene == "screen":
        base = 40 + 60 * np.exp(-(((xx - w / 2) / 700) ** 2 + ((yy - h / 2) / 500) ** 2))
        rgb = np.stack([base * 0.8, base * 0.9, base * 1.2], axis=-1)
    else:  # a wooden table
        base = 105 + 25 * np.sin(yy / 23.0) + rng.normal(0, 4, (h, w))
        rgb = np.stack([base * 1.1, base * 0.8, base * 0.55], axis=-1)
    canvas = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8))
    f = film(kind).convert("RGB").resize((560, 700))
    angle = {"tilt": 12, "table": -4, "glare": 3, "cropped": -2}.get(scene, 0)
    f = f.rotate(angle, expand=True, resample=Image.BICUBIC, fillcolor=(0, 0, 0))
    x = w // 2 - f.width // 2 + (330 if scene == "cropped" else 0)  # cropped: the right edge leaves the frame
    y = h // 2 - f.height // 2
    shadow = Image.new("RGB", f.size, (0, 0, 0)).filter(ImageFilter.GaussianBlur(20))
    canvas.paste(shadow, (x + 14, y + 18), Image.new("L", f.size, 110))
    canvas.paste(f, (x, y))
    if scene == "glare":  # a bright reflection across the film
        g = np.exp(-(((xx - (w / 2 + 60)) / 140.0) ** 2 + ((yy - (h / 2 - 120)) / 90.0) ** 2))
        arr = np.asarray(canvas).astype(float) + 235 * g[..., None]
        canvas = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    return canvas


def save_photo(img: Image.Image, path: Path, *, orientation: int | None = None) -> Path:
    """A JPEG as a phone writes it: EXIF with a camera name, GPS and (optionally) an Orientation tag."""
    exif = Image.Exif()
    exif[0x010F] = "SYNTHETIC CAMERA"
    if orientation:
        exif[0x0112] = orientation
    gps = exif.get_ifd(0x8825)
    gps[1], gps[2], gps[3], gps[4] = "N", (12.0, 34.0, 56.0), "E", (65.0, 43.0, 21.0)
    img.save(path, "JPEG", quality=88, exif=exif)
    return path


PHOTO_SCENES = ("table", "lightbox", "screen", "glare", "tilt", "cropped")


def photo_scenarios(out: Path) -> dict[str, str]:
    """E9 variants of one knee film, plus a portrait photo stored sideways with EXIF Orientation 6."""
    made = {s: str(save_photo(photo_scene("knee", s), out / f"photo_knee_{s}.jpg")) for s in PHOTO_SCENES}
    sideways = photo_scene("knee", "table").transpose(Image.ROTATE_90)  # pixels stored rotated, tag says "turn it back"
    made["exif_rotated"] = str(save_photo(sideways, out / "photo_knee_exif_rotated.jpg", orientation=6))
    # a 12-megapixel phone photo (4032 x 3024) with sensor-like noise, so the file size is realistic (a few MB)
    big = photo_scene("knee", "lightbox").resize((4032, 3024), Image.BICUBIC)
    noise = np.random.default_rng(11).normal(0, 7, (3024, 4032, 1))
    big = Image.fromarray(np.clip(np.asarray(big).astype(float) + noise, 0, 255).astype(np.uint8))
    made["large"] = str(save_photo(big, out / "photo_knee_large.jpg"))
    return made


def samples(out: Path) -> dict[str, str]:
    """The three demo sample photos (knee, hand, chest) and the knee scenarios, for the demo runbook."""
    made = {
        "sample_knee_table": photo_scene("knee", "table"),
        "sample_hand_lightbox": photo_scene("hand", "lightbox"),
        "sample_chest_screen": photo_scene("chest", "screen"),
    }
    files = {k: str(save_photo(v, out / f"{k}.jpg")) for k, v in made.items()}
    files.update({f"scenario_{k}": v for k, v in photo_scenarios(out).items()})
    return files


def main() -> int:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    if "--samples" in sys.argv[2:]:
        print(json.dumps(samples(out)))
        return 0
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
        **{f"photo_{k}": v for k, v in photo_scenarios(out).items()},
    }
    print(json.dumps(files))
    return 0


if __name__ == "__main__":
    sys.exit(main())
