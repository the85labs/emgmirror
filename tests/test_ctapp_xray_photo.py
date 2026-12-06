"""ANN-67 P2: phone photos of an X-ray film (the MAIN path for the 10 Dec demo). Synthetic scenes only.

Every photo comes from ``scripts/make_synthetic_xray.py photo`` (deterministic; EXIF Make / Model / Artist and a GPS block
are always written, so these tests prove none of it reaches the display image or the manifest).
"""
from __future__ import annotations

import json
import os
import struct
import tempfile
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageOps

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from emgmirror.ctapp import intake, server  # noqa: E402
from scripts import make_synthetic_xray as synth  # noqa: E402

PHOTO_FAKES = [b"SYNTHETIC ARTIST", b"SyntheticPhone", b"Model X"]


@pytest.fixture
def jobs(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "JOBS", tmp_path)
    monkeypatch.setattr(server, "_run", lambda *a, **k: (_ for _ in ()).throw(AssertionError("no segmentation")))
    return tmp_path


def run_photo(jobs: Path, path_writer, job: str = "ab" * 12) -> tuple[Path, dict]:
    d = jobs / job
    d.mkdir()
    path_writer(d / "upload.jpg")
    server._status(d, state="queued", step="received", modality_hint=None, created=0, size=1)
    server._process(job)
    return d, json.loads((d / "status.json").read_text())


def done(jobs: Path, **kw) -> tuple[Path, dict, dict]:
    d, st = run_photo(jobs, lambda p: synth.write_photo(p, **kw))
    assert st["state"] == "done", st
    return d, json.loads((d / "result" / "manifest.json").read_text()), json.loads((d / "intake.json").read_text())


def png_chunk_types(path: Path) -> list[str]:
    data, pos, kinds = path.read_bytes(), 8, []
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        kinds.append(data[pos + 4:pos + 8].decode("latin-1"))
        pos += 12 + length
    return kinds


def assert_clean_display(d: Path) -> None:
    out = d / "result" / "xray.png"
    kinds = png_chunk_types(out)  # no text / EXIF / ICC chunks (a large image has several IDAT chunks)
    assert kinds[0] == "IHDR" and kinds[-1] == "IEND" and set(kinds) == {"IHDR", "IDAT", "IEND"}
    for f in d.rglob("*"):
        if f.is_file():
            blob = f.read_bytes()
            for needle in PHOTO_FAKES + [b"GPS", b"Exif"]:
                assert needle not in blob, (needle, f.name)
    with Image.open(out) as im:
        assert im.mode == "L" and not im.getexif()


# ------------------------------------------------------------------ scenes
@pytest.mark.parametrize("scene", synth.PHOTO_SCENES)
@pytest.mark.parametrize("tilt", [0.0, 8.0])
def test_photo_scene_decodes_and_is_shown_as_taken(jobs, scene, tilt):
    d, m, info = done(jobs, scene=scene, tilt=tilt, size=(1200, 1600))
    img = m["images"][0]
    assert img["source_format"] == "JPEG" and m["modality"] == "XR"
    assert img["dimensions"] == {"rows": 1600, "columns": 1200}  # aspect kept, nothing cropped or rotated
    assert max(img["dimensions"].values()) <= 4096
    codes = [w["code"] for w in img["warnings"]]
    assert {"photo_distortion", "burned_in", "orientation_not_verified"} <= set(codes)
    p = img["prefill"]
    assert p["region"] is None and p["side"] is None and p["needs_confirmation"]  # a photo has no tags
    assert "8-bit image used as is" in info["display"]["window"]["method"]  # the window method is recorded
    assert not list(d.glob("upload.*"))
    assert_clean_display(d)
    with Image.open(d / "result" / "xray.png") as im:  # the scene is really in the pixels, not a flat image
        arr = np.asarray(im)
    assert arr.std() > 20 and arr.max() > 200


def test_scenes_differ_and_glare_saturates(tmp_path):
    arrays = {}
    for scene in synth.PHOTO_SCENES:
        p = synth.write_photo(tmp_path / f"{scene}.jpg", scene=scene, size=(600, 800))
        arrays[scene] = np.asarray(Image.open(p).convert("L"), dtype=float)
    assert arrays["lightbox"].mean() > arrays["table"].mean() + 80  # a bright backing vs a dark table
    glare, table = arrays["glare"], arrays["table"]
    # a bright, near-saturated blob (warm cast: ~244) of at least 8000 extra pixels (the table scene has ~1500: the film)
    assert (glare >= 235).sum() - (table >= 235).sum() > 8000
    assert abs(glare - table).max() > 100


# ------------------------------------------------------------------ EXIF orientation, tilt, crop
@pytest.mark.parametrize("orientation", synth.EXIF_ORIENTATIONS)
def test_exif_orientation_is_applied_and_removed(jobs, tmp_path, orientation):
    size = (600, 800)
    stored = synth.write_photo(tmp_path / "stored.jpg", exif_orientation=orientation, size=size)
    with Image.open(stored) as im:
        assert im.getexif()[0x0112] == orientation
        assert im.size == (size if orientation in (1, 3) else size[::-1])  # 6 / 8 are stored rotated
    d, m, _ = done(jobs, exif_orientation=orientation, size=size)
    assert m["images"][0]["dimensions"] == {"rows": 800, "columns": 600}  # always upright after intake
    reference = synth.write_photo(tmp_path / "upright.jpg", exif_orientation=1, size=size)
    expected = np.asarray(Image.open(reference).convert("L"), dtype=float)
    shown = np.asarray(Image.open(d / "result" / "xray.png"), dtype=float)
    assert abs(shown - expected).mean() < 6  # the same picture (JPEG noise only): the "R" is on the film's left
    flipped = np.asarray(ImageOps.mirror(Image.open(reference).convert("L")), dtype=float)
    assert abs(shown - expected).mean() < abs(shown - flipped).mean()
    assert_clean_display(d)


def test_tilt_and_crop_are_kept_as_taken(jobs):
    d, m, _ = done(jobs, scene="table", tilt=-12.0, crop=30.0, size=(1000, 1400))
    assert m["images"][0]["dimensions"] == {"rows": 1400, "columns": 700}  # 30 % of the width cut off, nothing fixed
    with Image.open(d / "result" / "xray.png") as im:
        arr = np.asarray(im, dtype=float)
    assert arr.std() > 15  # the tilted, cut film is still in the picture


# ------------------------------------------------------------------ sizes and limits
def test_12_megapixel_photo_is_accepted_at_native_size(jobs):
    """12 Mpx (a common phone camera): the long edge 4000 is under the 4096 display cap, so it stays native."""
    d, m, _ = done(jobs, scene="lightbox", tilt=5.0, size=(3000, 4000))
    dims = m["images"][0]["dimensions"]
    assert dims == {"rows": 4000, "columns": 3000}
    assert_clean_display(d)


def test_49_megapixel_photo_just_under_the_cap_is_accepted_and_shrunk_for_display(jobs):
    assert 49_000_000 <= 7000 * 7000 <= intake.XRAY_MAX_PIXELS
    d, m, _ = done(jobs, scene="glare", size=(7000, 7000))
    dims = m["images"][0]["dimensions"]
    assert max(dims.values()) == 4096 and dims["rows"] == dims["columns"]  # aspect kept
    assert_clean_display(d)


def test_over_the_pixel_cap_is_refused_before_decoding(jobs):
    d, st = run_photo(jobs, lambda p: synth.write_photo(p, scene="table", size=(8000, 6400)))  # 51.2 Mpx
    assert st["state"] == "failed" and st["error_class"] == "input_refused"
    assert st["error"] == "The image is too large (8000 x 6400 pixels; the limit is 50 million pixels)."
    assert not (d / "result" / "xray.png").exists() and not list(d.glob("upload.*"))
    assert 8000 * 6400 > intake.XRAY_MAX_PIXELS


# ------------------------------------------------------------------ formats that are not JPEG / PNG / DICOM
def _heic_bytes() -> bytes:
    """The start of a HEIC file: an ISO-BMFF `ftyp` box with the `heic` brand, then filler (no decoder is installed)."""
    return b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + bytes(range(256)) * 8


def _pil_bytes(fmt: str) -> bytes:
    import io

    buf = io.BytesIO()
    synth_img = Image.fromarray((np.arange(64 * 48, dtype=np.uint16) % 251).astype(np.uint8).reshape(64, 48))
    synth_img.save(buf, format=fmt)
    return buf.getvalue()


@pytest.mark.parametrize("fmt, suffix", [
    ("HEIC", ".jpg"), ("HEIC", ".png"),  # an iPhone photo renamed
    ("WEBP", ".jpg"), ("WEBP", ".png"),
    ("GIF", ".jpg"), ("GIF", ".png"),
    ("BMP", ".jpg"), ("BMP", ".png"),
])
def test_other_image_formats_renamed_are_refused_plainly(jobs, fmt, suffix):
    """P4: a file whose name says JPEG / PNG but whose content is HEIC, WebP, GIF or BMP is refused with the plain
    "couldn't read" message and the code `xray_unreadable`: an input refusal, never a server error."""
    data = _heic_bytes() if fmt == "HEIC" else _pil_bytes(fmt)
    d = jobs / ("cd" * 12)
    d.mkdir()
    (d / f"upload{suffix}").write_bytes(data)
    server._status(d, state="queued", step="received", modality_hint=None, created=0, size=len(data))
    server._process("cd" * 12)
    st = json.loads((d / "status.json").read_text())
    assert st["state"] == "failed" and st["error_class"] == "input_refused"
    assert st["error_code"] == "xray_unreadable" and st["retryable"] is False
    assert st["error"].startswith("We couldn't read the image in this file.")
    assert not (d / "result" / "manifest.json").exists() and not list(d.glob("upload.*"))  # nothing kept
    assert fmt.lower() not in st["error"].lower()  # the message does not echo anything from the file


# ------------------------------------------------------------------ generator
def test_photo_generator_is_deterministic_and_validates(tmp_path):
    args = ["photo", "--scene", "glare", "--tilt", "6", "--crop", "10", "--exif-orientation", "6", "--size", "400x500"]
    assert synth.main([str(tmp_path), *args, "--name", "a.jpg"]) == 0
    assert synth.main([str(tmp_path), *args, "--name", "b.jpg"]) == 0
    assert (tmp_path / "a.jpg").read_bytes() == (tmp_path / "b.jpg").read_bytes()
    for bad in (["--scene", "sunset"], ["--exif-orientation", "5"], ["--size", "wide"]):
        with pytest.raises(SystemExit):
            synth.main([str(tmp_path), "photo", *bad])
    with pytest.raises(ValueError):
        synth.write_photo(tmp_path / "x.jpg", crop=70)
    with pytest.raises(ValueError):
        synth.write_photo(tmp_path / "x.jpg", tilt=90)
    assert synth.main([str(tmp_path), "photo", "--json"]) == 0  # default name per scene
    assert (tmp_path / "synthetic_photo_table.jpg").is_file()
