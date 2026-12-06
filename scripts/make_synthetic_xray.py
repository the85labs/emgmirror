#!/usr/bin/env python3
"""Write synthetic X-ray uploads for tests and demos (ANN-67 X3b). No real patient data, ever.

    python scripts/make_synthetic_xray.py OUT_DIR KIND [options] [--json]

KIND:
  dx           a DX DICOM radiograph (options below)
  png          an 8-bit greyscale PNG
  jpeg         a JPEG carrying EXIF (Artist, Make) and GPS tags, like a phone photo of a film
  photo        a phone-style JPEG of a film (ANN-67 P2): --scene table|lightbox|glare --tilt DEG --crop PCT
               --exif-orientation 1|3|6|8 --size WxH (upright size; default 1200x1600). EXIF Make/Model/Artist
               and a GPS block are always written, so tests can prove the display image has none of them.
  corrupt-png  a truncated PNG (cannot be decoded)
  zip          a ZIP holding --count images of --zip-kind (dx / png / jpeg)

DX options: --body-part KNEE --view AP --image-laterality L --laterality L --orientation A,F
            --frames 3 --for-processing --burned-in {YES,NO,missing} --series-description "KNEE LAT RT"
            --rows 512 --columns 416 --monochrome1 --demographics (fake PatientSex / PatientAge / PatientBirthDate)

Every file is deterministic (fixed pixel pattern, fixed UIDs derived from the options, no dates). The fake
header values are fixed dummies ("TEST^SYNTHETIC"). The image has an "R" marker on the image's left (the
patient's right on an AP view), as in the viewer fixtures. ``--json`` prints ``{"files": [...], "kind": ...}``.
Research use, not for diagnosis.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import zipfile
from pathlib import Path

import numpy as np

FAKE = {"PatientName": "TEST^SYNTHETIC", "PatientID": "SYNTHETIC-0001", "InstitutionName": "SYNTHETIC TEST SITE"}
FAKE_DEMOGRAPHICS = {"PatientSex": "F", "PatientAge": "034Y", "PatientBirthDate": "19920101"}

# 5x7 bitmap of the letter "R" (1 = ink)
_R = ["11110", "10001", "10001", "11110", "10100", "10010", "10001"]


def pattern(rows: int = 512, columns: int = 416, maxv: int = 4095) -> np.ndarray:
    """Bone-bright bars on soft tissue, plus an "R" marker near the image's top-left corner."""
    v = np.full((rows, columns), 0.08 * maxv)
    v[rows // 10: -rows // 10, columns // 6: -columns // 6] = 0.35 * maxv
    v[rows // 8: -rows // 8, columns // 2 - columns // 12: columns // 2 + columns // 12] = 0.9 * maxv
    scale = max(2, min(rows, columns) // 40)
    top, left = rows // 20, columns // 20
    for y, line in enumerate(_R):
        for x, ink in enumerate(line):
            if ink == "1":
                v[top + y * scale: top + (y + 1) * scale, left + x * scale: left + (x + 1) * scale] = maxv
    return v


def _uid(*parts) -> str:
    digest = int(hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:24], 16)
    return f"2.25.{digest}"


def write_dx(path: Path, *, body_part: str | None = "KNEE", view: str | None = "AP",
             image_laterality: str | None = "L", laterality: str | None = None,
             orientation: list[str] | None = None, frames: int = 1, for_processing: bool = False,
             burned_in: str = "NO", series_description: str | None = None, rows: int = 512, columns: int = 416,
             monochrome1: bool = False, demographics: bool = False) -> Path:
    import pydicom
    from pydicom.dataset import Dataset, FileMetaDataset
    from pydicom.uid import ExplicitVRLittleEndian

    sop = (pydicom.uid.DigitalXRayImageStorageForProcessing if for_processing
           else pydicom.uid.DigitalXRayImageStorageForPresentation)
    key = (body_part, view, image_laterality, laterality, orientation, frames, for_processing, burned_in,
           series_description, rows, columns, monochrome1, demographics)
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = sop
    meta.MediaStorageSOPInstanceUID = _uid("sop", *key)
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = meta
    ds.SOPClassUID, ds.SOPInstanceUID = sop, meta.MediaStorageSOPInstanceUID
    ds.StudyInstanceUID, ds.SeriesInstanceUID = _uid("study", *key), _uid("series", *key)
    ds.Modality = "DX"
    ds.SeriesNumber, ds.InstanceNumber = 1, 1
    for k, v in FAKE.items():
        setattr(ds, k, v)
    if demographics:
        for k, v in FAKE_DEMOGRAPHICS.items():
            setattr(ds, k, v)
    for keyword, value in (("BodyPartExamined", body_part), ("ViewPosition", view),
                           ("ImageLaterality", image_laterality), ("Laterality", laterality),
                           ("SeriesDescription", series_description)):
        if value:
            setattr(ds, keyword, value)
    if orientation:
        ds.PatientOrientation = list(orientation)
    if burned_in in ("YES", "NO"):
        ds.BurnedInAnnotation = burned_in
    ds.PresentationIntentType = "FOR PROCESSING" if for_processing else "FOR PRESENTATION"
    ds.ImagerPixelSpacing = [0.15, 0.15]
    maxv = 4095
    base = pattern(rows, columns, maxv)
    stack = [base] + [base * (0.5 + 0.1 * k) for k in range(1, frames)]
    stored = [np.clip(np.rint(maxv - f if monochrome1 else f), 0, maxv).astype(np.uint16) for f in stack]
    ds.Rows, ds.Columns = rows, columns
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME1" if monochrome1 else "MONOCHROME2"
    if monochrome1:
        ds.PresentationLUTShape = "INVERSE"
    ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 16, 12, 11, 0
    ds.RescaleSlope, ds.RescaleIntercept = 1.0, 0.0
    if frames > 1:
        ds.NumberOfFrames = frames
    ds.PixelData = b"".join(f.tobytes() for f in stored)
    path.parent.mkdir(parents=True, exist_ok=True)
    ds.save_as(path, enforce_file_format=True)
    return path


def _grey8(rows: int, columns: int) -> np.ndarray:
    return np.clip(pattern(rows, columns, 255), 0, 255).astype(np.uint8)


def write_png(path: Path, rows: int = 400, columns: int = 320) -> Path:
    from PIL import Image

    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(_grey8(rows, columns)).save(path, format="PNG")
    return path


def write_jpeg_with_gps(path: Path, rows: int = 400, columns: int = 320) -> Path:
    """A JPEG with EXIF Artist / Make / Model and a GPS block, as a phone camera writes it."""
    from PIL import Image

    exif = Image.Exif()
    exif[0x013B] = "SYNTHETIC ARTIST"  # Artist
    exif[0x010F] = "SyntheticPhone"  # Make
    exif[0x0110] = "Model X"  # Model
    gps = exif.get_ifd(0x8825)
    gps[1], gps[2], gps[3], gps[4] = "N", (12.0, 58.0, 0.0), "E", (77.0, 35.0, 0.0)  # a fixed dummy location
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(_grey8(rows, columns)).convert("RGB").save(path, format="JPEG", exif=exif.tobytes(), quality=92)
    return path


PHOTO_SCENES = ("table", "lightbox", "glare")
EXIF_ORIENTATIONS = (1, 3, 6, 8)
_WORK_EDGE = 900  # the scene is built at this long edge, then scaled to the requested size (cheap even for 49 Mpx)


def _scene_upright(scene: str, width: int, height: int, tilt: float, crop: float) -> "Image.Image":
    """The photo as it should look when displayed upright: a film (bone bars + an "R" marker on the film's left) on a
    background, optionally tilted and cropped. Deterministic: no random numbers."""
    from PIL import Image

    scale = _WORK_EDGE / max(width, height)
    w, h = max(64, round(width * scale)), max(64, round(height * scale))
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    # background
    if scene == "lightbox":  # a bright screen behind the film, with a halo that is brightest at the edges
        r = np.hypot((xx - w / 2) / (w / 2), (yy - h / 2) / (h / 2))
        bg = 225 + 30 * np.clip(r, 0, 1) ** 2
    else:  # a table: dark, with a gentle gradient
        bg = 28 + 22 * (yy / h) + 10 * (xx / w)
    canvas = Image.fromarray(np.clip(bg, 0, 255).astype(np.uint8))
    # the film: 8-bit greyscale radiograph, aspect 4:5, about 68 % of the canvas width (or 78 % of its height)
    film_h = int(min(h * 0.78, w * 0.68 * 5 / 4))
    film_w = int(film_h * 4 / 5)
    film = Image.fromarray(_grey8(film_h, film_w))
    border = max(3, film_w // 60)
    framed = Image.new("L", (film_w + 2 * border, film_h + 2 * border), 12 if scene != "lightbox" else 40)
    framed.paste(film, (border, border))
    if tilt:
        mask = Image.new("L", framed.size, 255)
        framed = framed.rotate(tilt, resample=Image.BILINEAR, expand=True, fillcolor=0)
        mask = mask.rotate(tilt, resample=Image.BILINEAR, expand=True, fillcolor=0)
    else:
        mask = None
    canvas.paste(framed, ((w - framed.width) // 2, (h - framed.height) // 2), mask)
    if scene == "glare":  # a saturated, soft-edged blob of reflected light over the upper right of the film
        cx, cy = w * 0.62, h * 0.34
        d = ((xx - cx) / (w * 0.20)) ** 2 + ((yy - cy) / (h * 0.11)) ** 2
        blob = np.clip(1.6 - d, 0, 1)  # 1 inside, a soft ramp outside
        arr = np.asarray(canvas, dtype=np.float32)
        canvas = Image.fromarray(np.clip(arr + (255 - arr) * blob, 0, 255).astype(np.uint8))
    grey = np.asarray(canvas, dtype=np.float32)
    tint = (1.0, 0.95, 0.88) if scene != "lightbox" else (0.93, 0.97, 1.0)  # a warm / cool cast, as a phone adds
    rgb = np.stack([np.clip(grey * t, 0, 255) for t in tint], axis=-1).astype(np.uint8)
    img = Image.fromarray(rgb, "RGB")
    if crop:  # the right edge of the photo is cut off: the film is partly out of frame
        img = img.crop((0, 0, max(8, round(w * (1 - crop / 100))), h))
    final_w = max(8, round(width * (1 - crop / 100)))
    return img.resize((final_w, height), Image.BILINEAR)


def write_photo(path: Path, *, scene: str = "table", tilt: float = 0.0, crop: float = 0.0, exif_orientation: int = 1,
                size: tuple[int, int] = (1200, 1600)) -> Path:
    """A phone-style JPEG of a film. ``size`` is the width x height the photo has when DISPLAYED upright (before the
    EXIF rotation); with ``exif_orientation`` 6 or 8 the stored pixels are rotated 90 degrees and the file carries the
    orientation tag, as a phone writes it. The file also carries EXIF Make / Model / Artist and a GPS block (fixed
    dummies), so tests can prove the display image has none of them. ``crop`` removes that percentage of the width
    from the right edge."""
    from PIL import Image

    if scene not in PHOTO_SCENES:
        raise ValueError(f"scene must be one of {PHOTO_SCENES}")
    if exif_orientation not in EXIF_ORIENTATIONS:
        raise ValueError(f"exif orientation must be one of {EXIF_ORIENTATIONS}")
    if not 0 <= crop < 60 or abs(tilt) > 45:
        raise ValueError("crop must be 0-59 (percent) and tilt within +-45 degrees")
    width, height = size
    upright = _scene_upright(scene, width, height, tilt, crop)
    # Store the inverse of what the EXIF tag will undo (PIL: ImageOps.exif_transpose applies the tag).
    stored = {1: upright, 3: upright.rotate(180), 6: upright.rotate(90, expand=True), 8: upright.rotate(-90, expand=True)}[exif_orientation]
    exif = Image.Exif()
    exif[0x0112] = exif_orientation
    exif[0x013B] = "SYNTHETIC ARTIST"
    exif[0x010F] = "SyntheticPhone"
    exif[0x0110] = "Model X"
    gps = exif.get_ifd(0x8825)
    gps[1], gps[2], gps[3], gps[4] = "N", (12.0, 58.0, 0.0), "E", (77.0, 35.0, 0.0)
    path.parent.mkdir(parents=True, exist_ok=True)
    stored.save(path, format="JPEG", exif=exif.tobytes(), quality=90)
    return path


def write_corrupt_png(path: Path) -> Path:
    buf = io.BytesIO()
    from PIL import Image

    Image.fromarray(_grey8(64, 64)).save(buf, format="PNG")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(buf.getvalue()[:60])
    return path


def write_zip(path: Path, count: int = 3, kind: str = "dx") -> Path:
    """A ZIP of ``count`` single images (``dx`` / ``png`` / ``jpeg``), named image_1 ... image_n."""
    tmp = path.parent / f".{path.stem}_members"
    members = []
    for k in range(count):
        if kind == "dx":
            members.append(write_dx(tmp / f"image_{k + 1}.dcm", image_laterality="LR"[k % 2], rows=128, columns=104))
        elif kind == "png":
            members.append(write_png(tmp / f"image_{k + 1}.png", 120, 96))
        else:
            members.append(write_jpeg_with_gps(tmp / f"image_{k + 1}.jpg", 120, 96))
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as zf:
        for m in members:
            zf.write(m, m.name)
    for m in members:
        m.unlink()
    tmp.rmdir()
    return path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("out", type=Path)
    ap.add_argument("kind", choices=("dx", "png", "jpeg", "photo", "corrupt-png", "zip"))
    ap.add_argument("--scene", choices=PHOTO_SCENES, default="table", help="photo: table | lightbox | glare")
    ap.add_argument("--tilt", type=float, default=0.0, help="photo: degrees the film is rotated on the background")
    ap.add_argument("--crop", type=float, default=0.0, help="photo: percent of the width cut off the right edge")
    ap.add_argument("--exif-orientation", type=int, choices=EXIF_ORIENTATIONS, default=1,
                    help="photo: EXIF Orientation tag (the pixels are stored rotated to match)")
    ap.add_argument("--size", default="1200x1600", help="photo: upright WxH in pixels (default 1200x1600)")
    ap.add_argument("--name", help="output file name (default: synthetic_<kind>.<ext>)")
    ap.add_argument("--body-part", default="KNEE")
    ap.add_argument("--view", default="AP")
    ap.add_argument("--image-laterality", default="L")
    ap.add_argument("--laterality", default=None)
    ap.add_argument("--orientation", default=None, help="PatientOrientation as two codes, e.g. A,F")
    ap.add_argument("--frames", type=int, default=1)
    ap.add_argument("--for-processing", action="store_true")
    ap.add_argument("--burned-in", choices=("YES", "NO", "missing"), default="NO")
    ap.add_argument("--series-description", default=None)
    ap.add_argument("--rows", type=int, default=512)
    ap.add_argument("--columns", type=int, default=416)
    ap.add_argument("--monochrome1", action="store_true")
    ap.add_argument("--demographics", action="store_true", help="add fake PatientSex / PatientAge / PatientBirthDate")
    ap.add_argument("--count", type=int, default=3, help="zip: number of images")
    ap.add_argument("--zip-kind", choices=("dx", "png", "jpeg"), default="dx")
    ap.add_argument("--json", action="store_true", help="print the written files as JSON")
    a = ap.parse_args(argv)
    ext = {"dx": "dcm", "png": "png", "jpeg": "jpg", "photo": "jpg", "corrupt-png": "png", "zip": "zip"}[a.kind]
    stem = f"synthetic_photo_{a.scene}" if a.kind == "photo" else f"synthetic_{a.kind.replace('-', '_')}"
    target = a.out / (a.name or f"{stem}.{ext}")
    blank = lambda v: None if v in (None, "", "none") else v  # noqa: E731
    if a.kind == "dx":
        write_dx(target, body_part=blank(a.body_part), view=blank(a.view),
                 image_laterality=blank(a.image_laterality), laterality=blank(a.laterality),
                 orientation=a.orientation.split(",") if a.orientation else None, frames=a.frames,
                 for_processing=a.for_processing, burned_in=a.burned_in, series_description=a.series_description,
                 rows=a.rows, columns=a.columns, monochrome1=a.monochrome1, demographics=a.demographics)
    elif a.kind == "png":
        write_png(target, a.rows, a.columns)
    elif a.kind == "jpeg":
        write_jpeg_with_gps(target, a.rows, a.columns)
    elif a.kind == "photo":
        try:
            width, height = (int(v) for v in a.size.lower().split("x"))
        except ValueError:
            ap.error("--size must look like 1200x1600")
        write_photo(target, scene=a.scene, tilt=a.tilt, crop=a.crop, exif_orientation=a.exif_orientation,
                    size=(width, height))
    elif a.kind == "corrupt-png":
        write_corrupt_png(target)
    else:
        write_zip(target, a.count, a.zip_kind)
    if a.json:
        print(json.dumps({"kind": a.kind, "files": [str(target)]}))
    else:
        print(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())
