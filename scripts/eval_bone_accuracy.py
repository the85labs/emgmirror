#!/usr/bin/env python3
"""CT bone-segmentation accuracy on public TotalSegmentator cases (ANN-89).

Compares our segmentation (``emgmirror.ctseg``) and meshes (``emgmirror.ctmesh``) against the per-structure
ground-truth masks that ship with the TotalSegmentator dataset (Zenodo 22688904, CC BY 4.0).

    python scripts/eval_bone_accuracy.py fetch   SCRATCH CASE...            # CT + GT bone masks (range reads)
    python scripts/eval_bone_accuracy.py run     SCRATCH CASE... --variant draft|full   # segment + mesh, timed
    python scripts/eval_bone_accuracy.py score   SCRATCH CASE... --variant draft|full   # metrics -> score json
    python scripts/eval_bone_accuracy.py report  SCRATCH --json OUT.json --md OUT.md     # aggregate

CASE is a registry id (``docs/ct_platform/test_data_registry.json``, e.g. ``ct-totalseg-s1438-lowerlimb``) or a
bare subject id (``s1438``). Data stays in SCRATCH (never commit it).

Variants: ``draft`` = ``ctseg run --profile standard --fast --tasks '' --no-moose`` (the upload app's CPU draft,
3 mm base model); ``full`` = ``ctseg run --profile skeletal`` (full resolution base model + region subtasks +
MOOSE peripheral bones). Both mesh bone labels only with ``python -m emgmirror.ctmesh``.

Metrics per bone present in both GT and prediction: Dice, HD95 (mm; max of the two directed 95th percentiles,
the MONAI/medpy convention), mean symmetric surface distance (mm), volume difference %, and label confusion
(our label overlapping a different GT label more than its own: ``lr_swap`` for a left/right pair, ``level_shift``
otherwise, e.g. vertebra or rib off by one). Mesh-to-GT surface distance uses ``ctmesh.qc.surface_distance``.

Research use, not for diagnosis or surgical planning.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import date
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
REGISTRY = ROOT / "docs" / "ct_platform" / "test_data_registry.json"
ZIP_URL = "https://zenodo.org/api/records/22688904/files/Totalsegmentator_dataset_v300.zip/content"

# --------------------------------------------------------------------------------------------- bones

BONE_RE = re.compile(
    r"^(vertebrae_\w+|rib_(left|right)_\d+|sternum|skull|sacrum|clavicula_\w+|scapula_\w+|humerus_\w+|"
    r"radius_\w+|ulna_\w+|carpal_\w+|metacarpal_\w+|phalanges_(hand|feet)_\w+|hip_\w+|femur_\w+|patella_\w+|"
    r"tibia_\w+|fibula_\w+|tarsal_\w+|metatarsal_\w+)$")

GROUPS = [  # (group, regex); first match wins
    ("spine", r"^vertebrae_"), ("ribs_sternum", r"^(rib_|sternum)"), ("skull", r"^skull$"),
    ("shoulder_girdle", r"^(clavicula|scapula)_"), ("arm", r"^(humerus|radius|ulna)_"),
    ("hand_wrist", r"^(carpal|metacarpal|phalanges_hand)_"), ("pelvis", r"^(hip_|sacrum$)"),
    ("femur", r"^femur_"), ("knee_leg", r"^(patella|tibia|fibula)_"),
    ("foot", r"^(tarsal|metatarsal|phalanges_feet)_"),
]


def is_bone(name: str) -> bool:
    return bool(BONE_RE.match(name))


def bone_group(name: str) -> str:
    for g, rx in GROUPS:
        if re.match(rx, name):
            return g
    return "other"


def side_of(name: str) -> str | None:
    m = re.search(r"(?:^|_)(left|right)(?:_|$)", name)
    return m.group(1) if m else None


def contralateral(name: str) -> str | None:
    s = side_of(name)
    if not s:
        return None
    o = "right" if s == "left" else "left"
    return re.sub(rf"(^|_){s}(_|$)", rf"\g<1>{o}\g<2>", name, count=1)


# --------------------------------------------------------------------------------------------- metrics


def dice(a: np.ndarray, b: np.ndarray) -> float:
    a, b = a.astype(bool), b.astype(bool)
    s = int(a.sum()) + int(b.sum())
    return 1.0 if s == 0 else 2.0 * int(np.logical_and(a, b).sum()) / s


def _crop_union(a: np.ndarray, b: np.ndarray, pad: int = 2):
    u = a | b
    sl = []
    for ax in range(3):
        idx = np.flatnonzero(u.any(axis=tuple(x for x in range(3) if x != ax)))
        lo, hi = max(int(idx[0]) - pad, 0), min(int(idx[-1]) + pad + 1, u.shape[ax])
        sl.append(slice(lo, hi))
    sl = tuple(sl)
    return a[sl], b[sl]


def _surface(m: np.ndarray) -> np.ndarray:
    from scipy import ndimage
    return m & ~ndimage.binary_erosion(m, structure=ndimage.generate_binary_structure(3, 1), border_value=0)


def surface_distances(a: np.ndarray, b: np.ndarray, spacing_zyx) -> dict:
    """Surface-voxel distances (mm) between boolean [z, y, x] masks a and b on the same grid.
    Returns hd95 (max of directed 95th percentiles), assd (mean of pooled distances), hausdorff (max).
    None values when either mask is empty."""
    from scipy import ndimage
    a, b = a.astype(bool), b.astype(bool)
    if not a.any() or not b.any():
        return {"hd95_mm": None, "assd_mm": None, "hausdorff_mm": None}
    a, b = _crop_union(a, b)
    sa, sb = _surface(a), _surface(b)
    dta = ndimage.distance_transform_edt(~sa, sampling=spacing_zyx)
    dtb = ndimage.distance_transform_edt(~sb, sampling=spacing_zyx)
    d_ab, d_ba = dtb[sa], dta[sb]
    pooled = np.concatenate([d_ab, d_ba])
    return {"hd95_mm": float(max(np.percentile(d_ab, 95), np.percentile(d_ba, 95))),
            "assd_mm": float(pooled.mean()), "hausdorff_mm": float(pooled.max())}


def volume_diff_pct(pred: np.ndarray, gt: np.ndarray) -> float | None:
    g = int(gt.sum())
    return None if g == 0 else (int(pred.sum()) - g) / g * 100.0


def confusions(pred: dict[str, np.ndarray], gt: dict[str, np.ndarray], min_vox: int = 1,
               min_frac: float = 0.1) -> list[dict]:
    """For every predicted bone, the GT bone it overlaps most. Reports any predicted label whose best GT match is
    a different structure (and overlaps it more than its own GT label): ``lr_swap`` when the match is the
    contralateral twin, ``level_shift`` otherwise; the overlap must be at least ``min_frac`` of our label, so incidental
    contact of e.g. a patella with the femur GT is not reported. ``pred``/``gt``: name -> boolean mask on one grid."""
    out = []
    gt_names = list(gt)
    for name, p in pred.items():
        if int(p.sum()) < min_vox:
            continue
        ov = {g: int(np.logical_and(p, gt[g]).sum()) for g in gt_names}
        best = max(ov, key=ov.get) if ov else None
        if best is None or ov[best] == 0 or best == name:
            continue
        own = ov.get(name, 0)
        if ov[best] <= own or ov[best] < min_frac * int(p.sum()):  # ignore incidental contact (< 10 % of our label)
            continue
        kind = "lr_swap" if best == contralateral(name) else "level_shift"
        out.append({"pred": name, "gt_best": best, "kind": kind, "overlap_best_vox": ov[best],
                    "overlap_own_vox": own, "pred_vox": int(p.sum())})
    return out


def lr_swaps(pred: dict[str, np.ndarray], gt: dict[str, np.ndarray]) -> list[dict]:
    """Left/right swap check for every lateral predicted bone with both GT twins available: swap when our label
    overlaps the GT contralateral twin more than the GT ipsilateral one."""
    out = []
    for name, p in pred.items():
        c = contralateral(name)
        if c is None or c not in gt:
            continue
        own = int(np.logical_and(p, gt[name]).sum()) if name in gt else 0
        other = int(np.logical_and(p, gt[c]).sum())
        if other > own:
            out.append({"pred": name, "gt_overlap_same_side_vox": own, "gt_overlap_contralateral_vox": other})
    return out


def harmonise(pred: dict[str, np.ndarray], gt: dict[str, np.ndarray], min_gt_vox: int = 100):
    """Align label conventions before scoring. Returns (pred, gt, notes).

    * The dataset has no ``vertebrae_S1`` mask (S1 is part of ``sacrum``), while the TotalSegmentator v2 model
      outputs ``vertebrae_S1`` separately: when GT lacks it, our S1 is merged into our sacrum.
    * GT masks smaller than ``min_gt_vox`` voxels (edge-of-scan slivers) are dropped and listed."""
    pred, gt, notes = dict(pred), dict(gt), {}
    if "vertebrae_S1" in pred and pred["vertebrae_S1"].any() and not ("vertebrae_S1" in gt and gt["vertebrae_S1"].any()):
        s1 = pred.pop("vertebrae_S1")
        pred["sacrum"] = (pred["sacrum"] | s1) if "sacrum" in pred else s1
        notes["merged_pred_S1_into_sacrum_vox"] = int(s1.sum())
    small = {n: int(m.sum()) for n, m in gt.items() if 0 < int(m.sum()) < min_gt_vox}
    for n in small:
        gt.pop(n)
    if small:
        notes["gt_fragments_ignored_vox"] = small
    return pred, gt, notes


def score_masks(pred: dict[str, np.ndarray], gt: dict[str, np.ndarray], spacing_zyx) -> dict:
    """Per-bone metrics for bones present (non-empty) in both, plus lists of bones missed / extra."""
    per = {}
    both = sorted(n for n in set(pred) & set(gt) if pred[n].any() and gt[n].any())
    for n in both:
        sd = surface_distances(pred[n], gt[n], spacing_zyx)
        per[n] = {"group": bone_group(n), "dice": dice(pred[n], gt[n]), **sd,
                  "volume_diff_pct": volume_diff_pct(pred[n], gt[n]),
                  "gt_vox": int(gt[n].sum()), "pred_vox": int(pred[n].sum())}
    return {"bones": per,
            "missed_gt_bones": sorted(n for n in gt if gt[n].any() and (n not in pred or not pred[n].any())),
            # false positives: the dataset has this class but it is empty in this subject
            "extra_pred_bones": sorted(n for n in pred if pred[n].any() and n in gt and not gt[n].any()),
            # not scoreable: the dataset has no mask for this class (e.g. hand, forearm, lower-leg, foot bones)
            "pred_bones_without_gt_class": sorted(n for n in pred if pred[n].any() and n not in gt),
            "lr_swaps": lr_swaps(pred, gt), "confusions": confusions(pred, gt)}


# --------------------------------------------------------------------------------------------- cases


def resolve_case(case: str) -> dict:
    """Registry id or bare subject id -> {"case_id", "subject", "registry"}."""
    reg = json.loads(REGISTRY.read_text(encoding="utf-8"))
    for c in reg.get("cases", []):
        m = re.search(r"Totalsegmentator_dataset_v300/(s\d+)/", c.get("source", {}).get("member", ""))
        if m and (c["id"] == case or m.group(1) == case):
            return {"case_id": c["id"], "subject": m.group(1), "registry": c}
    if re.fullmatch(r"s\d{4}", case):
        return {"case_id": case, "subject": case, "registry": None}
    raise SystemExit(f"unknown case {case!r}")


def case_dir(scratch: Path, subject: str) -> Path:
    return scratch / subject


def fetch(scratch: Path, cases: list[str], url: str = ZIP_URL) -> None:
    sys.path.insert(0, str(HERE))
    import zipfile
    from ctmesh_fetch_totalseg import HttpRangeFile
    z = zipfile.ZipFile(HttpRangeFile(url))
    names = z.namelist()
    scratch.mkdir(parents=True, exist_ok=True)
    meta = [n for n in names if n.endswith("meta.csv")]
    if meta and not (scratch / "meta.csv").exists():
        (scratch / "meta.csv").write_bytes(z.read(meta[0]))
    for c in cases:
        s = resolve_case(c)["subject"]
        d = case_dir(scratch, s)
        pre = f"/{s}/"
        want = [n for n in names if pre in f"/{n}" and (n.endswith(f"{s}/ct.nii.gz") or (
            "/segmentations/" in n and n.endswith(".nii.gz") and is_bone(Path(n).name[:-7])))]
        t = time.perf_counter()
        for n in want:
            dst = d / ("ct.nii.gz" if n.endswith("ct.nii.gz") and "/segmentations/" not in n
                       else Path("gt") / Path(n).name)
            if not dst.exists():
                dst.parent.mkdir(parents=True, exist_ok=True)
                tmp = dst.with_suffix(".part")
                tmp.write_bytes(z.read(n))
                tmp.rename(dst)
        print(f"fetched {s}: {len(want)} files in {time.perf_counter() - t:.0f} s -> {d}", flush=True)


# --------------------------------------------------------------------------------------------- run


def _env() -> dict:
    e = dict(os.environ)
    e["PYTHONPATH"] = str(ROOT / "src") + (os.pathsep + e["PYTHONPATH"] if e.get("PYTHONPATH") else "")
    return e


VARIANT_ARGS = {
    "draft": ["--profile", "standard", "--fast", "--tasks", "", "--no-moose"],
    "full": ["--profile", "skeletal"],
}


def run_case(scratch: Path, case: str, variant: str, device: str = "auto") -> dict:
    """``device``: ``auto`` (CUDA when available, else CPU), ``cpu`` or ``gpu``; passed to ``ctseg run --device``."""
    s = resolve_case(case)["subject"]
    d = case_dir(scratch, s)
    out = d / variant
    seg, mesh = out / "seg", out / "mesh"
    seg.mkdir(parents=True, exist_ok=True)
    timing = {}
    t = time.perf_counter()
    with open(out / "seg.log", "w") as log:
        r = subprocess.run([sys.executable, "-m", "emgmirror.ctseg", "run", "--input", str(d / "ct.nii.gz"),
                            "--out", str(seg), *VARIANT_ARGS[variant], "--device", device], env=_env(), stdout=log,
                           stderr=subprocess.STDOUT, check=False)
    timing["segment_s"] = time.perf_counter() - t
    if r.returncode != 0:
        raise SystemExit(f"ctseg failed ({r.returncode}); see {out / 'seg.log'}")
    lj = json.loads((seg / "labels.json").read_text())
    ids = [lab["id"] for lab in lj["labels"] if is_bone(lab["name"])]
    t = time.perf_counter()
    with open(out / "mesh.log", "w") as mlog:
        r = subprocess.run([sys.executable, "-m", "emgmirror.ctmesh", str(seg / "labels.nii.gz"), str(mesh),
                            "--no-dicom-seg", "--ids", *map(str, ids)], env=_env(), stdout=mlog, stderr=subprocess.STDOUT,
                           check=False)
    timing["mesh_s"] = time.perf_counter() - t
    timing["mesh_exit"] = r.returncode  # 1 = some structure failed the QC gate (still scored)
    try:
        timing["mesh_stages_s"] = json.loads((mesh / "run_log.json").read_text())["timings_s"]
    except (OSError, ValueError, KeyError):
        pass
    timing["seg_model_runs"] = _model_runs(seg)
    timing["device"] = device
    (out / "timing.json").write_text(json.dumps(timing, indent=1, default=float))
    print(f"{s} {variant}: segment {timing['segment_s']:.0f} s, mesh {timing['mesh_s']:.0f} s", flush=True)
    return timing


def _model_runs(seg: Path) -> dict:
    """Per-model wall seconds and engine stage timings recorded by ctseg in provenance.json."""
    try:
        prov = json.loads((seg / "provenance.json").read_text())
    except (OSError, ValueError):
        return {}
    return {"models": [{"source": m.get("source"), "status": m.get("status"), "seconds": m.get("seconds")}
                       for m in prov.get("models", [])], "stages": prov.get("timings")}


# --------------------------------------------------------------------------------------------- score


def _nii(path: Path):
    """(array [x, y, z], affine RAS). nibabel, not SimpleITK: some dataset headers have slightly non-orthonormal
    direction cosines that ITK refuses to read."""
    import nibabel as nib
    im = nib.load(str(path))
    return np.asanyarray(im.dataobj), im.affine


def _on_grid(arr: np.ndarray, aff: np.ndarray, shape, ref_aff: np.ndarray) -> np.ndarray:
    """Label array resampled (nearest) onto the reference voxel grid; a no-op when the grids agree to 0.1 voxel."""
    if arr.shape == tuple(shape):
        corners = np.array([[i, j, k, 1] for i in (0, shape[0] - 1) for j in (0, shape[1] - 1) for k in (0, shape[2] - 1)], float)
        dev = np.abs(corners @ aff.T - corners @ ref_aff.T)[:, :3].max()
        if dev < 0.1 * float(np.min(np.linalg.norm(ref_aff[:3, :3], axis=0))):
            return arr
    from scipy import ndimage
    T = np.linalg.inv(aff) @ ref_aff  # reference index -> source index
    return ndimage.affine_transform(arr, T[:3, :3], T[:3, 3], output_shape=tuple(shape), order=0, mode="constant", cval=0)


class Grid:
    def __init__(self, shape, affine):
        self.shape, self.affine = tuple(shape), affine
        self.spacing_xyz = tuple(float(v) for v in np.linalg.norm(affine[:3, :3], axis=0))

    @property
    def index_to_lps(self) -> np.ndarray:
        """xyz voxel index -> LPS mm (NIfTI affines are RAS)."""
        return np.diag([-1.0, -1.0, 1.0, 1.0]) @ self.affine


def load_gt(d: Path):
    """GT masks as boolean [z, y, x] arrays on the CT grid."""
    import nibabel as nib
    ct = nib.load(str(d / "ct.nii.gz"))
    ref = Grid(ct.shape[:3], ct.affine)
    gt = {}
    for f in sorted((d / "gt").glob("*.nii.gz")):
        arr, aff = _nii(f)
        gt[f.name[:-7]] = np.ascontiguousarray(_on_grid(arr, aff, ref.shape, ref.affine).transpose(2, 1, 0) > 0)
    return ref, gt


def load_pred(seg: Path, ref: Grid):
    lj = json.loads((seg / "labels.json").read_text())
    arr, aff = _nii(seg / "labels.nii.gz")
    arr = np.ascontiguousarray(_on_grid(arr, aff, ref.shape, ref.affine).transpose(2, 1, 0))
    return {lab["name"]: arr == lab["id"] for lab in lj["labels"] if is_bone(lab["name"])}


def mesh_to_gt(mesh_dir: Path, gt: dict, ref) -> dict:
    """Surface distance from each final print mesh (structures/*.stl, LPS mm) to its GT label's voxel boundary,
    and the ctmesh QC numbers vs our own label (mesh fidelity)."""
    import trimesh
    sys.path.insert(0, str(ROOT / "src"))
    from emgmirror.ctmesh import qc
    M = ref.index_to_lps
    vmm = qc.voxel_mm(ref.spacing_xyz)
    own = {}
    try:
        for r in json.loads((mesh_dir / "qc.json").read_text())["structures"]:
            pr = r.get("print") or r.get("lods", {}).get("print") or {}
            own[r["name"]] = {k: pr.get(k) for k in ("hd95_mm", "mean_dist_mm", "volume_change_pct", "passed")}
    except (OSError, ValueError, KeyError):
        pass
    out = {}
    for stl in sorted((mesh_dir / "structures").glob("*.stl")):
        name = stl.stem.split("_", 1)[1]
        if name not in gt or not gt[name].any():
            continue
        m = trimesh.load(stl, force="mesh")
        V, F = qc.label_boundary(gt[name].astype(np.uint8), 1, M)
        d = qc.surface_distance(m.vertices, m.faces, V, F, vmm)
        out[name] = {"mesh_to_gt_hd95_mm": d["hd95_mm"], "mesh_to_gt_mean_mm": d["mean_dist_mm"],
                     "mesh_vs_own_label": own.get(name)}
    return out


def score_case(scratch: Path, case: str, variant: str, with_mesh: bool = True) -> dict:
    info = resolve_case(case)
    d = case_dir(scratch, info["subject"])
    out = d / variant
    ref, gt = load_gt(d)
    pred = load_pred(out / "seg", ref)
    pred, gt, notes = harmonise(pred, gt)
    sp = ref.spacing_xyz
    res = score_masks(pred, gt, (sp[2], sp[1], sp[0]))
    res["harmonisation"] = notes
    if with_mesh and (out / "mesh" / "structures").exists():
        for n, v in mesh_to_gt(out / "mesh", gt, ref).items():
            if n in res["bones"]:
                res["bones"][n].update(v)
    try:
        res["timing"] = json.loads((out / "timing.json").read_text())
        res["timing"]["seg_model_runs"] = _model_runs(out / "seg")
    except OSError:
        res["timing"] = None
    res.update({"case_id": info["case_id"], "subject": info["subject"], "variant": variant,
                "gt_bones": sorted(n for n in gt if gt[n].any()), "spacing_mm_xyz": list(sp),
                "size_xyz": list(ref.shape)})
    (out / "score.json").write_text(json.dumps(res, indent=1, default=float))
    b = res["bones"]
    md = np.median([v["dice"] for v in b.values()]) if b else float("nan")
    print(f"{info['subject']} {variant}: {len(b)} bones, median Dice {md:.3f}, swaps {len(res['lr_swaps'])}, "
          f"confusions {len(res['confusions'])}, missed {len(res['missed_gt_bones'])}", flush=True)
    return res


# --------------------------------------------------------------------------------------------- report


def _q(xs):
    xs = [x for x in xs if x is not None and np.isfinite(x)]
    if not xs:
        return None
    q1, med, q3 = np.percentile(xs, [25, 50, 75])
    return {"n": len(xs), "median": float(med), "q1": float(q1), "q3": float(q3)}


def meta_rows(scratch: Path, subjects: list[str]) -> dict:
    import csv
    p = scratch / "meta.csv"
    if not p.exists():
        return {}
    with open(p, newline="", encoding="utf-8") as f:
        sample = f.read(4096)
        f.seek(0)
        rows = list(csv.DictReader(f, dialect=csv.Sniffer().sniff(sample, delimiters=",;")))
    key = next((k for k in rows[0] if "image_id" in k or k.strip().lower() in ("id", "subject")), list(rows[0])[0])
    return {r[key]: r for r in rows if r[key] in subjects}


def summarise(scores: list[dict]) -> dict:
    by_var: dict[str, list] = {}
    for s in scores:
        by_var.setdefault(s["variant"], []).append(s)
    summ = {}
    for v, ss in by_var.items():
        bones = [(s["subject"], n, b) for s in ss for n, b in s["bones"].items()]
        groups = sorted({b["group"] for _, _, b in bones})
        summ[v] = {
            "overall": {k: _q([b.get(k) for _, _, b in bones]) for k in
                        ("dice", "hd95_mm", "assd_mm", "volume_diff_pct", "mesh_to_gt_hd95_mm")},
            "by_group": {g: {k: _q([b.get(k) for _, _, b in bones if b["group"] == g])
                             for k in ("dice", "hd95_mm", "assd_mm", "volume_diff_pct")} for g in groups},
            "worst10_by_dice": [{"subject": s_, "bone": n, "dice": b["dice"], "hd95_mm": b["hd95_mm"]}
                                for s_, n, b in sorted(bones, key=lambda x: x[2]["dice"])[:10]],
            "lr_swaps": [{"subject": s["subject"], **w} for s in ss for w in s["lr_swaps"]],
            "confusions": [{"subject": s["subject"], **w} for s in ss for w in s["confusions"]],
            "missed": {s["subject"]: s["missed_gt_bones"] for s in ss},
            "false_positive_bones": {s["subject"]: s["extra_pred_bones"] for s in ss},
            "unscored_no_gt_class": {s["subject"]: s.get("pred_bones_without_gt_class", []) for s in ss},
            "cases": [s["subject"] for s in ss],
        }
    # paired draft vs full on (subject, bone) present in both
    if "draft" in by_var and "full" in by_var:
        dm = {(s["subject"], n): b for s in by_var["draft"] for n, b in s["bones"].items()}
        fm = {(s["subject"], n): b for s in by_var["full"] for n, b in s["bones"].items()}
        keys = sorted(set(dm) & set(fm))
        summ["paired_draft_vs_full"] = {
            "n_bones": len(keys), "subjects": sorted({k[0] for k in keys}),
            "draft": {k: _q([dm[x].get(k) for x in keys]) for k in ("dice", "hd95_mm", "assd_mm")},
            "full": {k: _q([fm[x].get(k) for x in keys]) for k in ("dice", "hd95_mm", "assd_mm")},
            "full_better_dice": sum(fm[x]["dice"] > dm[x]["dice"] for x in keys),
            "full_only_bones": sorted(f"{a}:{b}" for a, b in set(fm) - set(dm)),
        }
    return summ


def report(scratch: Path, out_json: Path, out_md: Path) -> None:
    scores = [json.loads(p.read_text()) for p in sorted(scratch.glob("s*/*/score.json"))]
    subjects = sorted({s["subject"] for s in scores})
    meta = meta_rows(scratch, subjects)
    split_col = next((k for r in meta.values() for k in r if k.strip().lower() == "split"), None)
    leakage = {s: (meta.get(s, {}).get(split_col) if split_col else None) for s in subjects}
    doc = {
        "story": "ANN-89 CT bone accuracy", "date": date.today().isoformat(),
        "dataset": "TotalSegmentator dataset v3.0.0 (Wasserthal et al.), Zenodo DOI 10.5281/zenodo.22688904",
        "licence": "CC BY 4.0", "attribution": "Wasserthal J. et al., Radiology: Artificial Intelligence 2023, "
        "doi:10.1148/ryai.230024",
        "meta": {s: meta.get(s) for s in subjects}, "split_column": split_col, "split_by_subject": leakage,
        "summary": summarise(scores),
        "summary_by_split": {sp: summarise([c for c in scores if leakage.get(c["subject"]) == sp])
                             for sp in sorted({v for v in leakage.values() if v})},
        "cases": scores,
    }
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(doc, indent=1, default=float) + "\n")
    marker = "<!-- generated by scripts/eval_bone_accuracy.py report -->"
    head = ""
    if out_md.exists() and marker in out_md.read_text(encoding="utf-8"):  # keep the hand-written narrative
        head = out_md.read_text(encoding="utf-8").split(marker)[0]
    out_md.write_text(head + render_md(doc), encoding="utf-8")
    print("wrote", out_json, out_md)


def _f(x, nd=3):
    return "-" if x is None else f"{x:.{nd}f}"


def _qs(q, nd=3):
    return "-" if not q else f"{q['median']:.{nd}f} [{q['q1']:.{nd}f}, {q['q3']:.{nd}f}] (n={q['n']})"


def render_md(doc: dict) -> str:
    """Tables only; the narrative (caveats, limitations) is written by hand above the generated section."""
    L = ["<!-- generated by scripts/eval_bone_accuracy.py report -->", ""]
    S = doc["summary"]
    for v in ("draft", "full"):
        if v not in S:
            continue
        s = S[v]
        L += [f"### Summary: {v} (cases {', '.join(s['cases'])})", "",
              "| metric | median [IQR] |", "|---|---|"]
        L += [f"| {k} | {_qs(q, 2 if k != 'dice' else 3)} |" for k, q in s["overall"].items()]
        L += ["", f"| group ({v}) | Dice median [IQR] | HD95 mm | ASSD mm | volume diff % |", "|---|---|---|---|---|"]
        for g, q in s["by_group"].items():
            L.append(f"| {g} | {_qs(q['dice'])} | {_qs(q['hd95_mm'], 1)} | {_qs(q['assd_mm'], 2)} | "
                     f"{_qs(q['volume_diff_pct'], 1)} |")
        L += ["", f"Worst 10 bones by Dice ({v}):", "", "| subject | bone | Dice | HD95 mm |", "|---|---|---|---|"]
        L += [f"| {w['subject']} | {w['bone']} | {w['dice']:.3f} | {_f(w['hd95_mm'], 1)} |" for w in s["worst10_by_dice"]]
        L += ["", f"Left/right swaps ({v}): " + (", ".join(f"{w['subject']}:{w['pred']}" for w in s["lr_swaps"]) or "none"),
              "", f"Label confusions ({v}): " + (", ".join(f"{w['subject']}:{w['pred']}->{w['gt_best']} ({w['kind']})"
                                                          for w in s["confusions"]) or "none"),
              "", f"GT bones missed ({v}): " + ("; ".join(f"{k}: {', '.join(m)}" for k, m in s["missed"].items() if m)
                                                 or "none"),
              "", f"False-positive bones, GT class exists but empty ({v}): " + ("; ".join(
                  f"{k}: {', '.join(m)}" for k, m in s["false_positive_bones"].items() if m) or "none"),
              "", f"Predicted bones with no GT class in the dataset, unscored ({v}): " + ("; ".join(
                  f"{k}: {', '.join(m)}" for k, m in s["unscored_no_gt_class"].items() if m) or "none"), ""]
    if "paired_draft_vs_full" in S:
        p = S["paired_draft_vs_full"]
        L += ["### Draft vs full (same subject and bone)", "",
              f"{p['n_bones']} paired bones on {', '.join(p['subjects'])}; full has the higher Dice on "
              f"{p['full_better_dice']}.", "", "| metric | draft | full |", "|---|---|---|"]
        L += [f"| {k} | {_qs(p['draft'][k], 2)} | {_qs(p['full'][k], 2)} |" for k in ("dice", "hd95_mm", "assd_mm")]
        if p["full_only_bones"]:
            L += ["", "Bones scored only in the full run: " + ", ".join(p["full_only_bones"])]
        L.append("")
    for sp, ss in (doc.get("summary_by_split") or {}).items():
        L += [f"### By dataset split: {sp}", "", "| variant | cases | Dice | HD95 mm | ASSD mm |", "|---|---|---|---|---|"]
        for v in ("draft", "full"):
            if v in ss:
                o = ss[v]["overall"]
                L.append(f"| {v} | {', '.join(ss[v]['cases'])} | {_qs(o['dice'])} | {_qs(o['hd95_mm'], 2)} | "
                         f"{_qs(o['assd_mm'], 2)} |")
        if "paired_draft_vs_full" in ss:
            p = ss["paired_draft_vs_full"]
            L.append(f"| paired draft / full (n={p['n_bones']}) | {', '.join(p['subjects'])} | "
                     f"{_qs(p['draft']['dice'])} / {_qs(p['full']['dice'])} | "
                     f"{_qs(p['draft']['hd95_mm'], 2)} / {_qs(p['full']['hd95_mm'], 2)} | - |")
        L.append("")
    L += ["### Timing (wall seconds)", "",
          "Segmentation = `ctseg run` subprocess (models + fusion + QC + I/O); per-model seconds from ctseg provenance. "
          "Mesh = `ctmesh` subprocess, bone labels only: surface = SurfaceNets on all labels, decimate/repair/QC = "
          "per-structure native mesh + LODs + QC (process pool), export = STL/3MF/GLB writing.", "",
          "| subject | variant | segment | of which models | mesh total | load | surface | decimate/repair/QC | export | other mesh (process start, imports) |",
          "|---|---|---|---|---|---|---|---|---|---|"]
    for c in doc["cases"]:
        t = c.get("timing") or {}
        st = t.get("mesh_stages_s") or {}
        mr = (t.get("seg_model_runs") or {}).get("models") or []
        models = "; ".join(f"{m['source'].split(':')[1]} {m['seconds']:.0f}" for m in mr if m.get("seconds") is not None)
        known = sum(st.get(k, 0) for k in ("load", "surfacenets_all", "meshes_lods_qc", "export_meshes"))
        other = (t["mesh_s"] - known) if t.get("mesh_s") is not None and st else None
        L.append(f"| {c['subject']} | {c['variant']} | {_f(t.get('segment_s'), 0)} | {models or '-'} | "
                 f"{_f(t.get('mesh_s'), 1)} | {_f(st.get('load'), 1)} | {_f(st.get('surfacenets_all'), 1)} | "
                 f"{_f(st.get('meshes_lods_qc'), 1)} | {_f(st.get('export_meshes'), 1)} | {_f(other, 1)} |")
    L += ["", "### Per-case per-bone", ""]
    for c in doc["cases"]:
        L += [f"#### {c['subject']} ({c['case_id']}) - {c['variant']}", "",
              "| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |", "|---|---|---|---|---|---|"]
        for n, b in c["bones"].items():
            L.append(f"| {n} | {b['dice']:.3f} | {_f(b['hd95_mm'], 1)} | {_f(b['assd_mm'], 2)} | "
                     f"{_f(b['volume_diff_pct'], 1)} | {_f(b.get('mesh_to_gt_hd95_mm'), 1)} |")
        L.append("")
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=("fetch", "run", "score", "report"))
    ap.add_argument("scratch", type=Path)
    ap.add_argument("cases", nargs="*")
    ap.add_argument("--variant", choices=tuple(VARIANT_ARGS), default="draft")
    ap.add_argument("--no-mesh-score", action="store_true")
    ap.add_argument("--device", choices=("auto", "cpu", "gpu"), default="auto",
                    help="segmentation device for `run` (auto: CUDA when available, else CPU)")
    ap.add_argument("--json", type=Path)
    ap.add_argument("--md", type=Path)
    a = ap.parse_args(argv)
    if a.cmd == "fetch":
        fetch(a.scratch, a.cases)
    elif a.cmd == "run":
        for c in a.cases:
            run_case(a.scratch, c, a.variant, a.device)
    elif a.cmd == "score":
        for c in a.cases:
            score_case(a.scratch, c, a.variant, not a.no_mesh_score)
    else:
        today = date.today().isoformat()
        rd = ROOT / "docs" / "ct_platform" / "results"
        report(a.scratch, a.json or rd / f"ct_bone_accuracy_{today}.json", a.md or rd / f"ct_bone_accuracy_{today}.md")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
