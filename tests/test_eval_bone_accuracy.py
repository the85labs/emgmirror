"""Network-free checks of the ANN-89 bone-accuracy metrics (scripts/eval_bone_accuracy.py) on synthetic masks."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np
import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
spec = importlib.util.spec_from_file_location("eval_bone_accuracy", SCRIPTS / "eval_bone_accuracy.py")
ev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ev)


def box(shape, lo, hi):
    m = np.zeros(shape, bool)
    m[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]] = True
    return m


def ball(shape, c, r, spacing=(1.0, 1.0, 1.0)):
    z, y, x = np.indices(shape).astype(float)
    return ((z - c[0]) * spacing[0]) ** 2 + ((y - c[1]) * spacing[1]) ** 2 + ((x - c[2]) * spacing[2]) ** 2 <= r * r


def test_dice_identical_disjoint_and_half():
    a = box((10, 10, 10), (2, 2, 2), (6, 6, 6))
    assert ev.dice(a, a) == 1.0
    assert ev.dice(a, box((10, 10, 10), (7, 7, 7), (9, 9, 9))) == 0.0
    b = box((10, 10, 10), (2, 2, 4), (6, 6, 8))  # shifted by half its width along x: overlap 4*4*2 = 32 of 64
    assert ev.dice(a, b) == pytest.approx(2 * 32 / 128)
    assert ev.dice(np.zeros((3, 3, 3)), np.zeros((3, 3, 3))) == 1.0


def test_surface_distance_identical_is_zero():
    a = ball((30, 30, 30), (15, 15, 15), 8)
    d = ev.surface_distances(a, a, (1.0, 1.0, 1.0))
    assert d["hd95_mm"] == 0.0 and d["assd_mm"] == 0.0 and d["hausdorff_mm"] == 0.0


def test_surface_distance_shift_respects_anisotropic_spacing():
    # a box shifted by 3 voxels along z with 2 mm z spacing: the top/bottom faces are 6 mm apart.
    a = box((40, 20, 20), (10, 5, 5), (20, 15, 15))
    b = box((40, 20, 20), (13, 5, 5), (23, 15, 15))
    d = ev.surface_distances(a, b, (2.0, 0.5, 0.5))
    assert d["hausdorff_mm"] == pytest.approx(6.0)
    assert d["hd95_mm"] <= 6.0 + 1e-9
    assert 0 < d["assd_mm"] < 6.0


def test_hd95_concentric_balls():
    # radius 10 vs 12 voxels: every surface point is about 2 mm from the other surface.
    a = ball((40, 40, 40), (20, 20, 20), 10)
    b = ball((40, 40, 40), (20, 20, 20), 12)
    d = ev.surface_distances(a, b, (1.0, 1.0, 1.0))
    assert 1.5 <= d["hd95_mm"] <= 2.6
    assert 1.5 <= d["assd_mm"] <= 2.5


def test_hd95_ignores_small_outlier_but_hausdorff_does_not():
    a = ball((60, 60, 60), (30, 30, 30), 15)
    b = a.copy()
    b[2, 2, 2] = True  # one stray voxel far away
    d = ev.surface_distances(a, b, (1.0, 1.0, 1.0))
    assert d["hausdorff_mm"] > 30
    assert d["hd95_mm"] < 1.0


def test_empty_masks_give_none_distances():
    a = box((5, 5, 5), (1, 1, 1), (3, 3, 3))
    assert ev.surface_distances(a, np.zeros_like(a), (1, 1, 1))["hd95_mm"] is None


def test_volume_diff_pct():
    gt = box((10, 10, 10), (0, 0, 0), (4, 5, 5))  # 100
    pred = box((10, 10, 10), (0, 0, 0), (5, 5, 5))  # 125
    assert ev.volume_diff_pct(pred, gt) == pytest.approx(25.0)


def test_names_bones_groups_and_contralateral():
    assert ev.is_bone("femur_left") and ev.is_bone("vertebrae_L3") and ev.is_bone("rib_right_7")
    assert not ev.is_bone("liver") and not ev.is_bone("costal_cartilages") and not ev.is_bone("iliac_artery_left")
    assert ev.contralateral("femur_left") == "femur_right"
    assert ev.contralateral("rib_right_7") == "rib_left_7"
    assert ev.contralateral("phalanges_hand_left") == "phalanges_hand_right"
    assert ev.contralateral("sacrum") is None
    assert ev.bone_group("hip_left") == "pelvis" and ev.bone_group("sacrum") == "pelvis"
    assert ev.bone_group("carpal_right") == "hand_wrist" and ev.bone_group("patella_left") == "knee_leg"


def _two_femurs(shape=(20, 20, 40)):
    left = box(shape, (2, 2, 25), (18, 18, 35))   # patient left is +x in LPS (image right side of the array)
    right = box(shape, (2, 2, 5), (18, 18, 15))
    return {"femur_left": left, "femur_right": right}


def test_lr_swap_detected():
    gt = _two_femurs()
    pred = {"femur_left": gt["femur_right"].copy(), "femur_right": gt["femur_left"].copy()}
    sw = ev.lr_swaps(pred, gt)
    assert {s["pred"] for s in sw} == {"femur_left", "femur_right"}
    conf = ev.confusions(pred, gt)
    assert {c["kind"] for c in conf} == {"lr_swap"}
    res = ev.score_masks(pred, gt, (1, 1, 1))
    assert len(res["lr_swaps"]) == 2
    assert res["bones"]["femur_left"]["dice"] == 0.0


def test_no_swap_when_correct_or_partially_leaking():
    gt = _two_femurs()
    pred = {k: v.copy() for k, v in gt.items()}
    pred["femur_left"][:, :, 14] = True  # a thin leak into the right femur stays smaller than the own overlap
    assert ev.lr_swaps(pred, gt) == []
    assert ev.confusions(pred, gt) == []


def test_level_shift_detected():
    shape = (40, 10, 10)
    gt = {"vertebrae_L1": box(shape, (0, 2, 2), (10, 8, 8)), "vertebrae_L2": box(shape, (10, 2, 2), (20, 8, 8)),
          "vertebrae_L3": box(shape, (20, 2, 2), (30, 8, 8))}
    pred = {"vertebrae_L1": gt["vertebrae_L2"].copy(), "vertebrae_L2": gt["vertebrae_L3"].copy()}
    conf = ev.confusions(pred, gt)
    assert {(c["pred"], c["gt_best"], c["kind"]) for c in conf} == {
        ("vertebrae_L1", "vertebrae_L2", "level_shift"), ("vertebrae_L2", "vertebrae_L3", "level_shift")}
    assert ev.lr_swaps(pred, gt) == []
    res = ev.score_masks(pred, gt, (1, 1, 1))
    assert res["missed_gt_bones"] == ["vertebrae_L3"]


def test_summary_and_markdown(tmp_path):
    gt = _two_femurs()
    s = ev.score_masks(gt, gt, (1, 1, 1))
    cases = []
    for v in ("draft", "full"):
        c = dict(s, subject="s0001", case_id="s0001", variant=v, timing={"segment_s": 10.0, "mesh_s": 2.0})
        cases.append(c)
    summ = ev.summarise(json.loads(json.dumps(cases, default=float)))
    assert summ["draft"]["overall"]["dice"]["median"] == 1.0
    assert summ["paired_draft_vs_full"]["n_bones"] == 2
    md = ev.render_md({"summary": summ, "cases": cases})
    assert "femur_left" in md and "Draft vs full" in md


def test_harmonise_merges_s1_and_drops_gt_slivers():
    shape = (20, 10, 10)
    gt = {"sacrum": box(shape, (0, 0, 0), (10, 10, 10)), "rib_left_8": box(shape, (15, 0, 0), (16, 1, 1))}
    pred = {"sacrum": box(shape, (0, 0, 0), (6, 10, 10)), "vertebrae_S1": box(shape, (6, 0, 0), (10, 10, 10))}
    p, g, notes = ev.harmonise(pred, gt, min_gt_vox=5)
    assert "vertebrae_S1" not in p and ev.dice(p["sacrum"], g["sacrum"]) == 1.0
    assert "rib_left_8" not in g and notes["gt_fragments_ignored_vox"] == {"rib_left_8": 1}
    # no merge when the GT has its own S1
    gt["vertebrae_S1"] = pred["vertebrae_S1"]
    p, _, notes = ev.harmonise(pred, gt, min_gt_vox=5)
    assert "vertebrae_S1" in p and "merged_pred_S1_into_sacrum_vox" not in notes


def test_false_positive_vs_unscoreable_class():
    shape = (10, 10, 10)
    gt = {"skull": np.zeros(shape, bool), "femur_left": box(shape, (0, 0, 0), (5, 5, 5))}
    pred = {"skull": box(shape, (6, 6, 6), (8, 8, 8)), "femur_left": gt["femur_left"].copy(),
            "carpal_left": box(shape, (6, 0, 0), (8, 2, 2))}
    r = ev.score_masks(pred, gt, (1, 1, 1))
    assert r["extra_pred_bones"] == ["skull"]
    assert r["pred_bones_without_gt_class"] == ["carpal_left"]
    assert list(r["bones"]) == ["femur_left"]


def test_incidental_contact_is_not_a_confusion():
    shape = (20, 10, 10)
    gt = {"femur_left": box(shape, (0, 0, 0), (10, 10, 10))}
    pred = {"patella_left": box(shape, (9, 0, 0), (19, 10, 10))}  # 10 % of the patella touches the femur GT
    pred["patella_left"][9] = False
    pred["patella_left"][9, 0, 0] = True
    assert ev.confusions(pred, gt) == []
