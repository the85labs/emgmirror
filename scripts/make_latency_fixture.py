#!/usr/bin/env python3
"""Build a processed CT job for latency measurement (DW-2, ANN-83).

Writes one finished job into a ``CTAPP_DATA`` folder, made by the upload server's own code: the preview
(``server._write_preview``: ``ct.nii.gz``, ``ct_render``, ``ct_small``, ``preview.json``) and the meshing and final
manifest (``server._finish_ct``: ``combined_web.glb``, ``labels.nii.gz``, ``manifest.json``). Only the segmentation
model is replaced, by one of:

* ``--segs DIR``: a TotalSegmentator dataset subject folder holding ``segmentations/*.nii.gz`` (reference masks,
  merged by ``ctmesh.fixtures.totalseg_to_contract``) - a realistic whole-body result, e.g. registry case
  ``ct-totalseg-s1369-wholebody`` with that subject's masks;
* nothing: bone labels from a HU threshold of the CT, split into its largest connected parts (CI and quick runs).

``--synthetic`` makes the CT too (an analytic phantom, no patient data), so CI needs no download.

    python scripts/make_latency_fixture.py --data /tmp/lat --ct s1369_ct.nii.gz --segs s1369/segmentations
    python scripts/make_latency_fixture.py --data /tmp/lat --synthetic

Prints a JSON line ``{"job", "data", "seconds", "files": {name: bytes}}``. The job belongs to the
``CTAPP_DEV=1`` user. Never commit the output: it is derived from image data.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_JOB = "0da7e0c0de0da7e0c0de0001"


def synthetic_ct(out: Path, shape=(220, 192, 256), spacing=(1.5, 1.5, 1.5)) -> Path:
    """An analytic torso-and-legs phantom in HU (z, y, x): soft-tissue body, a spine column, two femur-like rods,
    a pelvis-like ring. No patient data."""
    import numpy as np
    import SimpleITK as sitk

    nz, ny, nx = shape
    z, y, x = np.mgrid[0:nz, 0:ny, 0:nx].astype(np.float32)
    cy, cx = ny / 2, nx / 2
    vol = np.full(shape, -1000, np.int16)
    body = ((y - cy) / (ny * 0.38)) ** 2 + ((x - cx) / (nx * 0.42)) ** 2 <= 1
    vol[body] = 40
    rng = np.random.default_rng(7)
    vol = (vol + rng.normal(0, 12, shape) * body).astype(np.int16)
    spine = ((y - cy - ny * 0.18) ** 2 + (x - cx) ** 2 <= (nx * 0.05) ** 2) & (z > nz * 0.45)
    spine &= (z.astype(int) % 14) < 11  # vertebra-like segments
    vol[spine] = 700
    for side in (-1, 1):
        femur = ((y - cy) ** 2 + (x - cx - side * nx * 0.2) ** 2 <= (nx * 0.04) ** 2) & (z < nz * 0.4)
        vol[femur] = 900
    ring = (np.abs(np.hypot(y - cy, x - cx) - nx * 0.25) < nx * 0.03) & (np.abs(z - nz * 0.43) < nz * 0.04)
    vol[ring] = 650
    img = sitk.GetImageFromArray(vol)
    img.SetSpacing(spacing)
    img.SetOrigin((-nx * spacing[0] / 2, -ny * spacing[1] / 2, -nz * spacing[2]))
    sitk.WriteImage(img, str(out), True)
    return out


def threshold_labels(ct: Path, seg: Path, hu: float = 250, parts: int = 12) -> None:
    """Bone labels from a HU threshold: the ``parts`` largest connected components, each its own label."""
    import numpy as np
    import SimpleITK as sitk
    from emgmirror.ctmesh.contract import Label, LabelMap, save_labelmap

    img = sitk.ReadImage(str(ct))
    cc = sitk.RelabelComponent(sitk.ConnectedComponent(img > hu), minimumObjectSize=200)
    arr = sitk.GetArrayFromImage(cc).astype(np.uint16)
    arr[arr > parts] = 0
    out = sitk.GetImageFromArray(arr)
    out.CopyInformation(img)
    labels = [Label(i, f"bone_part_{i}", display=f"Bone part {i}", rgb=(233, 218, 190),
                    source_model="HU threshold (latency fixture, not a segmentation)")
              for i in range(1, int(arr.max()) + 1)]
    lm = LabelMap.from_sitk(out, labels, {"source": "latency fixture threshold"})
    lm.nifti_path = None
    save_labelmap(lm, seg)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--data", required=True, help="CTAPP_DATA folder to write the job into")
    ap.add_argument("--ct", help="CT NIfTI in HU")
    ap.add_argument("--segs", help="TotalSegmentator subject folder with segmentations/*.nii.gz")
    ap.add_argument("--synthetic", action="store_true", help="make an analytic phantom CT (no download)")
    ap.add_argument("--job", default=DEFAULT_JOB, help="job id (24 hex characters)")
    a = ap.parse_args(argv)
    if not a.ct and not a.synthetic:
        ap.error("give --ct or --synthetic")

    data = Path(a.data).resolve()
    os.environ["CTAPP_DATA"] = str(data)
    os.environ.setdefault("CTAPP_SWEEP_INTERVAL_S", "86400")
    # the mesher runs as a subprocess: make it use this checkout's code, not another installed copy
    os.environ["PYTHONPATH"] = os.pathsep.join([str(ROOT / "src"), *filter(None, [os.environ.get("PYTHONPATH")])])
    sys.path.insert(0, str(ROOT / "src"))
    from emgmirror.ctapp import auth, server
    from emgmirror.ctmesh.fixtures import totalseg_to_contract

    job = a.job
    d = server.JOBS / job
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True)
    t0 = time.time()
    ct = d / "ct.nii.gz"
    if a.synthetic:
        synthetic_ct(ct)
    else:
        shutil.copy2(a.ct, ct)
    server._status(d, state="running", step="reading", created=time.time(), parts=1, size=ct.stat().st_size,
                   owner_id=auth.owner_id(auth.DEV_USER), consent_at=None, notice_version=None, kind="CT")
    server._write_preview(job, d, ct, t0, modality="CT")
    if not (d / "result" / server.PREVIEW_FILE).exists():
        raise SystemExit("preview failed: see the log above")
    seg = d / "seg"
    seg.mkdir()
    if a.segs:
        totalseg_to_contract(a.segs, seg)
    else:
        threshold_labels(ct, seg)
    (seg / "provenance.json").write_text(json.dumps({"plan": {}, "models": []}), encoding="utf-8")
    server._finish_ct(job, d, ct, seg, t0)
    st = json.loads((d / "status.json").read_text())
    if st.get("state") != "done":
        raise SystemExit(f"job did not finish: {st}")
    res = d / "result"
    files = {p.relative_to(res).as_posix(): p.stat().st_size for p in sorted(res.rglob("*")) if p.is_file()}
    print(json.dumps({"job": job, "data": str(data), "seconds": round(time.time() - t0, 1), "files": files}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
