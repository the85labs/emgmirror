"""Demo 003 (ANN-33): "phone photo of a printed X-ray film" variants, made at test time only.

Usage: ``python demo003_photos.py OUT_DIR [SOURCE_DIR]``

Sources are the registry's public X-ray cases (``scripts/fetch_test_data.py``): FracAtlas knee and hand (CC BY 4.0)
and the Wikimedia Commons chest (CC0). ``SOURCE_DIR`` holds them as fetched (``<case>/<case>/*.jpg``); when it is
missing or a case could not be fetched, a synthetic radiograph-like picture stands in, so the flow is still
exercised offline. Nothing this script writes may be committed: the output lives in a temporary folder.

Every variant is a JPEG as a phone writes it: EXIF Make / Model / DateTime / GPS and an Orientation tag. Effects:
a white paper-like border, a perspective tilt onto a desk, a glare blob, slight blur and sensor noise, 4000 x 3000
pixels, a cropped edge, and pixel data stored rotated with EXIF Orientation 6 or 8 (as many phones save it).
For each variant ``<name>.upright.png`` (small, greyscale) is the picture as it must appear, the right way up; the
test compares the server's display image with it.

Prints a JSON list: ``[{case, variant, file, upright, width, height, source}]`` where width / height are the
displayed (EXIF-applied) size.
"""
from __future__ import annotations

import glob
import json
import random
import sys
import zlib
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageOps

CASES = {
    "knee": "xr-knee-fracatlas-img0000068",
    "hand": "xr-hand-fracatlas-img0000035",
    "chest": "xr-chest-commons-normal-pa",
}

# which effects each run gets (see the spec for the expected side / region of each case)
VARIANTS = {
    "knee": ["phone", "exif_rot6", "cropped"],
    "hand": ["phone", "huge_4000x3000", "glare_blur"],
    "chest": ["phone", "exif_rot8", "border_tilt"],
}


def synthetic(case: str) -> Image.Image:
    """A grey radiograph-like stand-in (dark background, bright bone-like bars), only when the download failed."""
    w, h = (1800, 2200) if case != "hand" else (1600, 2000)
    im = Image.new("L", (w, h), 18)
    d = ImageDraw.Draw(im)
    if case == "chest":
        d.ellipse((w * 0.12, h * 0.12, w * 0.46, h * 0.8), fill=60)
        d.ellipse((w * 0.54, h * 0.12, w * 0.88, h * 0.8), fill=60)
        d.rectangle((w * 0.47, h * 0.05, w * 0.53, h * 0.95), fill=200)
    else:
        d.rounded_rectangle((w * 0.38, 0, w * 0.62, h * 0.47), 60, fill=210)
        d.rounded_rectangle((w * 0.36, h * 0.53, w * 0.64, h), 60, fill=210)
    d.rectangle((w * 0.05, h * 0.05, w * 0.15, h * 0.12), fill=255)  # an orientation marker block, top left
    return im.filter(ImageFilter.GaussianBlur(6))


def source_image(case: str, src_dir: Path | None) -> tuple[Image.Image, str]:
    if src_dir is not None:
        hits = sorted(glob.glob(str(src_dir / CASES[case] / "**" / "*.jpg"), recursive=True))
        if hits:
            with Image.open(hits[0]) as im:
                return ImageOps.exif_transpose(im).convert("L"), CASES[case]
    return synthetic(case), "synthetic"


def with_paper_border(film: Image.Image, frac: float = 0.07) -> Image.Image:
    """The film on white paper / a light box edge: a near-white margin around it."""
    w, h = film.size
    m = int(min(w, h) * frac)
    out = Image.new("L", (w + 2 * m, h + 2 * m), 236)
    out.paste(film, (m, m))
    return out


def _coeffs(dst, src):
    """PERSPECTIVE coefficients mapping output pixels (dst quad) back to input pixels (src quad)."""
    import numpy as np

    a = []
    b = []
    for (x, y), (u, v) in zip(dst, src):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y])
        b += [u, v]
    return np.linalg.solve(np.array(a, float), np.array(b, float)).tolist()


def on_desk(film: Image.Image, canvas: tuple[int, int], tilt: float, rng: random.Random) -> Image.Image:
    """Place the film on a desk-coloured canvas (RGB) with a perspective tilt (0 = flat, 0.08 = clearly tilted)."""
    W, H = canvas
    fw, fh = film.size
    scale = min(W * 0.86 / fw, H * 0.9 / fh)
    tw, th = fw * scale, fh * scale
    x0, y0 = (W - tw) / 2, (H - th) / 2
    k = tilt * tw
    quad = [(x0 + k, y0), (x0 + tw - k * 0.4, y0 + k * 0.5), (x0 + tw, y0 + th), (x0, y0 + th - k * 0.3)]
    rgb = film.convert("RGB")
    warped = rgb.transform((W, H), Image.Transform.PERSPECTIVE, _coeffs(quad, [(0, 0), (fw, 0), (fw, fh), (0, fh)]),
                           Image.Resampling.BICUBIC, fillcolor=(0, 0, 0))
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).polygon(quad, fill=255)
    desk = Image.new("RGB", (W, H), (128, 104, 82))
    # a little uneven light on the desk
    shade = Image.radial_gradient("L").resize((W, H)).point(lambda v: 255 - v // 3)
    desk = Image.composite(desk, Image.new("RGB", (W, H), (70, 56, 44)), shade)
    return Image.composite(warped, desk, mask)


def glare(im: Image.Image, rng: random.Random, strength: float = 0.55) -> Image.Image:
    W, H = im.size
    blob = Image.new("L", (W, H), 0)
    cx, cy = W * rng.uniform(0.55, 0.7), H * rng.uniform(0.25, 0.4)
    r = min(W, H) * 0.16
    ImageDraw.Draw(blob).ellipse((cx - r * 1.4, cy - r, cx + r * 1.4, cy + r), fill=int(255 * strength))
    blob = blob.filter(ImageFilter.GaussianBlur(r * 0.45))
    return Image.composite(Image.new("RGB", (W, H), (255, 255, 250)), im, blob)


def noise_blur(im: Image.Image, rng: random.Random, blur: float = 1.6, sigma: float = 4.0) -> Image.Image:
    import numpy as np

    a = np.asarray(im.filter(ImageFilter.GaussianBlur(blur)), dtype=np.float32)
    a = a + np.random.default_rng(rng.randrange(1 << 30)).normal(0, sigma, a.shape).astype(np.float32)
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def exif_for(orientation: int) -> bytes:
    ex = Image.Exif()
    ex[0x010F] = "DemoPhone"  # Make
    ex[0x0110] = "Mid-range 7"  # Model
    ex[0x0132] = "2026:12:10 10:11:12"  # DateTime
    ex[0x0112] = orientation
    gps = ex.get_ifd(0x8825)
    gps.update({1: "N", 2: (28.0, 36.0, 50.0), 3: "E", 4: (77.0, 12.0, 30.0)})  # made-up position (GPS IFD)
    return ex.tobytes()


def store(im: Image.Image, path: Path, orientation: int = 1) -> None:
    """Save as a phone would: JPEG with EXIF. Orientation 6 / 8: the pixels are stored rotated (exif_transpose
    gives back ``im``)."""
    stored = im
    if orientation == 6:  # displayed = stored rotated 90 degrees clockwise
        stored = im.transpose(Image.Transpose.ROTATE_90)
    elif orientation == 8:  # displayed = stored rotated 90 degrees counter-clockwise
        stored = im.transpose(Image.Transpose.ROTATE_270)
    stored.save(path, format="JPEG", quality=90, exif=exif_for(orientation))
    with Image.open(path) as check:  # the round trip must give the upright picture back
        assert ImageOps.exif_transpose(check).size == im.size, (path, orientation)


def make(case: str, variant: str, film: Image.Image, out: Path, rng: random.Random) -> dict:
    portrait = (3000, 4000)
    orientation = 1
    if variant == "phone":  # everything at once: paper border, tilt, glare, blur, noise; 12 MP portrait
        im = noise_blur(glare(on_desk(with_paper_border(film), portrait, 0.06, rng), rng), rng)
    elif variant in ("exif_rot6", "exif_rot8"):
        im = noise_blur(on_desk(with_paper_border(film), portrait, 0.04, rng), rng, blur=1.0)
        orientation = 6 if variant == "exif_rot6" else 8
    elif variant == "cropped":  # the film runs off the right and bottom edges of the photo
        w, h = film.size
        im = noise_blur(on_desk(film.crop((0, 0, int(w * 0.86), int(h * 0.92))), portrait, 0.0, rng), rng, blur=1.0)
        im = im.crop((0, 0, int(im.width * 0.93), im.height))  # and the photo itself cuts the film's edge
        W, H = im.size
        full = Image.new("RGB", (W, H))
        full.paste(im)
        im = full
    elif variant == "huge_4000x3000":  # landscape 12 MP, film flat in the middle
        im = noise_blur(on_desk(with_paper_border(film), (4000, 3000), 0.0, rng), rng, blur=0.8)
    elif variant == "glare_blur":
        im = noise_blur(glare(on_desk(film, portrait, 0.02, rng), rng, 0.7), rng, blur=2.4, sigma=6)
    elif variant == "border_tilt":
        im = noise_blur(on_desk(with_paper_border(film, 0.1), portrait, 0.09, rng), rng, blur=1.0)
    else:
        raise SystemExit(f"unknown variant {variant}")
    name = f"{case}_{variant}"
    path = out / f"PXL_20261210_{zlib.crc32(name.encode()) % 10**6:06d}.jpg"  # a phone-style file name, no patient data
    store(im, path, orientation)
    upright = out / f"{name}.upright.png"
    ImageOps.grayscale(im).resize((im.width // 10, im.height // 10)).save(upright)
    return {"case": case, "variant": variant, "file": str(path), "upright": str(upright), "width": im.width,
            "height": im.height, "orientation": orientation, "bytes": path.stat().st_size}


def main() -> None:
    out = Path(sys.argv[1])
    src_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    for case, variants in VARIANTS.items():
        film, source = source_image(case, src_dir)
        for v in variants:
            row = make(case, v, film, out, random.Random(f"{case}-{v}"))
            row["source"] = source
            rows.append(row)
    print(json.dumps(rows))


if __name__ == "__main__":
    main()
