"""ANN-90: label consistency across models (network-free, synthetic label volumes).

1. Identity check in fusion: a subtask (or MOOSE) label that disagrees with the base model's vertebra level, rib
   number or side on the same voxels keeps the base identity, and the disagreement is recorded.
2. Scan-coverage rule: structures whose body region has no evidence in the fused output (foot phalanges on a
   hand CT) are removed and recorded; structures genuinely in the field of view are kept (whole-body inventory).
"""

import json

import numpy as np
import SimpleITK as sitk
from ctseg_helpers import FakeRunner, local_id

from emgmirror.ctseg import ontology
from emgmirror.ctseg.config import SegConfig
from emgmirror.ctseg.coverage import coverage_regions, scan_coverage_filter
from emgmirror.ctseg.engine import segment
from emgmirror.ctseg.fusion import fuse, identity_family
from emgmirror.ctseg.runners import ModelResult

SHAPE = (12, 8, 8)
BASE, VPP = "totalsegmentator:total", "totalsegmentator:vertebrae_pp_refined"
MOOSE = "moose:clin_ct_peripheral_bones"


def res(source, masks):
    arr = np.zeros(SHAPE, np.uint16)
    for name, m in masks.items():
        arr[m] = local_id(source, name)
    return ModelResult(source, sitk.GetImageFromArray(arr), ontology.classes(source))


def box(z0, z1, y0=2, y1=6, x0=2, x1=6):
    m = np.zeros(SHAPE, bool)
    m[z0:z1, y0:y1, x0:x1] = True
    return m


def cid(name):
    return ontology.label(name).id


def counts(f):
    a = sitk.GetArrayFromImage(f.labels)
    return {ontology.by_id()[i].name: int(n) for i, n in zip(*np.unique(a, return_counts=True)) if i}


# ------------------------------------------------------------------ identity check (fusion)

def test_identity_family():
    assert identity_family("vertebrae_L3") == ("vertebrae", "level")
    assert identity_family("vertebrae_S1") == ("vertebrae", "level")
    assert identity_family("rib_left_7") == ("rib", "level")
    assert identity_family("femur_left") == ("femur", "side")
    assert identity_family("liver") is None and identity_family("sacrum") is None


def test_subtask_level_one_low_keeps_base_level_and_is_recorded():
    # base: L3 over z 0-4, L4 over z 4-8, L5 over z 8-12; subtask numbers each one level low (the s1357 error)
    base = res(BASE, {"vertebrae_L3": box(0, 4), "vertebrae_L4": box(4, 8), "vertebrae_L5": box(8, 12)})
    sub = res(VPP, {"vertebrae_L2": box(0, 4, 1, 7, 1, 7), "vertebrae_L3": box(4, 8, 1, 7, 1, 7), "vertebrae_L4": box(8, 12, 1, 7, 1, 7)})
    for results in ([base, sub], [sub, base]):
        f = fuse(results)
        a = sitk.GetArrayFromImage(f.labels)
        assert (a[box(0, 4)] == cid("vertebrae_L3")).all()
        assert (a[box(4, 8)] == cid("vertebrae_L4")).all()
        assert (a[box(8, 12)] == cid("vertebrae_L5")).all()
        assert "vertebrae_L2" not in counts(f)
        # the subtask's extra (refined) voxels are kept, under the base level
        assert a[0, 1, 1] == cid("vertebrae_L3") and a[9, 6, 6] == cid("vertebrae_L5")
        got = {(c["subtask_label"], c["base_label"]) for c in f.identity_conflicts}
        assert got == {("vertebrae_L2", "vertebrae_L3"), ("vertebrae_L3", "vertebrae_L4"), ("vertebrae_L4", "vertebrae_L5")}
        assert all(c["kind"] == "level" and c["source"] == VPP for c in f.identity_conflicts)
        assert f.label_sources[cid("vertebrae_L3")][VPP] > 0  # refined shape still from the subtask


def test_subtask_agreeing_with_base_is_accepted_without_conflict():
    base = res(BASE, {"vertebrae_L3": box(0, 6), "vertebrae_L4": box(6, 12)})
    sub = res(VPP, {"vertebrae_L3": box(0, 6, 1, 7, 1, 7), "vertebrae_L4": box(6, 12, 1, 7, 1, 7)})
    f = fuse([base, sub])
    assert f.identity_conflicts == []
    assert counts(f) == {"vertebrae_L3": 6 * 36, "vertebrae_L4": 6 * 36}
    assert set(f.label_sources[cid("vertebrae_L3")]) == {VPP}


def test_minor_overlap_with_a_neighbour_level_is_not_a_disagreement():
    # subtask L3 sits mostly on base L3 and spills one slice into base L4: majority agrees, keep L3
    base = res(BASE, {"vertebrae_L3": box(0, 6), "vertebrae_L4": box(6, 12)})
    sub = res(VPP, {"vertebrae_L3": box(0, 7)})
    f = fuse([base, sub])
    assert f.identity_conflicts == []
    assert counts(f)["vertebrae_L3"] == 7 * 16


def test_subtask_level_without_base_overlap_is_accepted():
    # the base model labelled nothing there: no evidence against the subtask's level
    base = res(BASE, {"vertebrae_L4": box(6, 12)})
    sub = res(VPP, {"vertebrae_L3": box(0, 6), "vertebrae_L4": box(6, 12)})
    f = fuse([base, sub])
    assert f.identity_conflicts == []
    assert counts(f) == {"vertebrae_L3": 96, "vertebrae_L4": 96}


def test_side_disagreement_keeps_base_side():
    # MOOSE calls the bone femur_left where the base model says femur_right; MOOSE only fills background
    # (rank 40 < 50) but its extra voxels must not create a contralateral femur
    base = res(BASE, {"femur_right": box(0, 12)})
    moose = res(MOOSE, {"femur_left": box(0, 12, 1, 7, 1, 7)})
    f = fuse([base, moose])
    assert set(counts(f)) == {"femur_right"}
    (c,) = f.identity_conflicts
    assert c["kind"] == "side" and c["subtask_label"] == "femur_left" and c["base_label"] == "femur_right"


def test_without_base_model_nothing_is_checked():
    f = fuse([res(VPP, {"vertebrae_L2": box(0, 12)})])
    assert f.identity_conflicts == [] and set(counts(f)) == {"vertebrae_L2"}


# ------------------------------------------------------------------ scan coverage

HANDS = {  # s1489 (both hands/wrists), full path volumes in mL
    "scapula_left": 0.017, "skull": 0.051, "body_trunc": 22.0, "body_extremities": 662.3, "carpal_left": 21.5,
    "carpal_right": 17.9, "phalanges_hand_left": 12.1, "phalanges_hand_right": 23.6, "metacarpal_left": 50.2,
    "metacarpal_right": 33.2, "radius_left": 12.6, "radius_right": 15.9, "phalanges_feet_left": 0.02,
    "phalanges_feet_right": 0.017, "ulna_left": 2.7, "ulna_right": 1.1,
}

WHOLE_BODY = {  # s1369 (whole body, arms raised, field of view ends at the proximal femur), draft volumes in mL
    "spleen": 153.6, "kidney_right": 169.6, "kidney_left": 160.5, "liver": 1705.8, "stomach": 154.3,
    "lung_upper_lobe_left": 950.5, "lung_lower_lobe_left": 1143.4, "heart": 665.8, "thyroid_gland": 12.0,
    "urinary_bladder": 52.3, "sacrum": 160.1, "vertebrae_S1": 48.8, "vertebrae_L5": 61.7, "vertebrae_L4": 59.6,
    "vertebrae_L3": 56.1, "vertebrae_L2": 52.6, "vertebrae_L1": 46.8, "vertebrae_T12": 41.6, "vertebrae_T1": 17.3,
    "vertebrae_C7": 14.6, "vertebrae_C4": 9.4, "vertebrae_C1": 12.1, "humerus_left": 156.6, "humerus_right": 173.1,
    "scapula_left": 104.3, "scapula_right": 100.4, "clavicula_left": 23.6, "clavicula_right": 24.1,
    "femur_left": 84.6, "femur_right": 72.7, "hip_left": 280.6, "hip_right": 275.2, "brain": 1270.0,
    "skull": 713.3, "rib_left_1": 8.6, "rib_left_12": 3.5, "rib_right_1": 10.8, "rib_right_12": 3.9,
    "sternum": 58.5, "costal_cartilages": 127.3, "gluteus_maximus_left": 377.2, "body_trunc": 35745.2,
    "body_extremities": 6808.1,
}


def test_hand_ct_drops_foot_scapula_and_skull_and_keeps_hand_bones():
    out = scan_coverage_filter(HANDS, 5.0)
    assert set(out) == {"phalanges_feet_left", "phalanges_feet_right", "scapula_left", "skull"}
    assert out["phalanges_feet_left"]["allowed_regions"] == ["leg_foot"]
    assert out["skull"]["region_evidence_ml"] == {}


def test_whole_body_keeps_everything():
    assert scan_coverage_filter(WHOLE_BODY, 5.0) == {}
    # small structures cut by the scan edge are kept through neighbouring regions
    edge = dict(WHOLE_BODY, rib_left_12=0.4, vertebrae_C1=0.3, skull=0.2, femur_left=0.5)
    assert scan_coverage_filter(edge, 5.0) == {}


def test_structure_large_enough_is_its_own_evidence():
    # a thigh-only CT: the femur shaft has no neighbours but is clearly in the field of view
    assert scan_coverage_filter({"femur_right": 120.0, "body_extremities": 900.0}, 5.0) == {}
    # a foot CT: tarsals and metatarsals anchor the toes
    assert scan_coverage_filter({"tarsal_left": 90.0, "metatarsal_left": 30.0, "phalanges_feet_left": 4.0}, 5.0) == {}


def test_spurious_structures_do_not_vouch_for_each_other():
    out = scan_coverage_filter({"radius_left": 20.0, "tibia_left": 0.5, "fibula_left": 0.4}, 5.0)
    assert set(out) == {"tibia_left", "fibula_left"}


def test_unlisted_structures_are_never_removed():
    assert coverage_regions("liver") is None and coverage_regions("body_trunc") is None
    assert scan_coverage_filter({"radius_left": 20.0, "liver": 0.01, "kidney_cyst_left": 0.01}, 5.0) == {}


def test_engine_removes_out_of_coverage_labels_and_records_them(tmp_path, phantom_file, phantom, ts_home):
    _, truth = phantom
    toe = np.zeros_like(truth["liver"])
    toe[30, 5, 5] = True  # one spurious voxel far from any lower-leg bone
    runner = FakeRunner(truth, extra={MOOSE: {"phalanges_feet_left": toe}})
    res_ = segment(phantom_file, tmp_path / "out", SegConfig(profile="skeletal", totalseg_home=str(ts_home)), runner=runner)
    lj = res_.labels_json
    names = {e["name"] for e in lj["labels"]}
    assert "phalanges_feet_left" not in names and "femur_left" in names and "liver" in names
    (d,) = lj["qc"]["scan_coverage"]["removed"]
    assert d["name"] == "phalanges_feet_left" and d["voxels"] == 1 and d["sources"] == {MOOSE: 1}
    assert any("removed phalanges_feet_left" in w for w in lj["qc"]["warnings"])
    cov = {row["anatomy_id"]: row for row in lj["qc"]["anatomy_coverage"]}
    assert cov["phalanges_feet_left"]["removed"] == "outside_scan_coverage"
    a = sitk.GetArrayFromImage(sitk.ReadImage(str(tmp_path / "out" / "labels.nii.gz")))
    assert not (a == cid("phalanges_feet_left")).any()
    assert json.loads((tmp_path / "out" / "labels.json").read_text())["qc"]["scan_coverage"]["removed"][0]["name"] \
        == "phalanges_feet_left"


def test_engine_keeps_base_level_and_warns(tmp_path, phantom_file, phantom, ts_home):
    _, truth = phantom
    shape = truth["liver"].shape
    z = np.indices(shape)[0]
    spine = np.zeros(shape, bool)
    spine[:, 50:56, 37:43] = True
    l3, l4 = spine & (z >= 20) & (z < 30), spine & (z >= 10) & (z < 20)
    base = {n: truth[n] for n in ("liver", "lung_upper_lobe_left", "lung_upper_lobe_right", "femur_left")}
    base.update(vertebrae_L3=l3, vertebrae_L4=l4)
    runner = FakeRunner(truth, extra={BASE: base, VPP: {"vertebrae_L2": l3, "vertebrae_L3": l4}})
    c = SegConfig(tasks=["vertebrae_pp_refined"], moose=False, totalseg_home=str(ts_home))
    lj = segment(phantom_file, tmp_path / "out", c, runner=runner).labels_json
    names = {e["name"] for e in lj["labels"]}
    assert {"vertebrae_L3", "vertebrae_L4"} <= names and "vertebrae_L2" not in names
    assert len(lj["qc"]["fusion"]["identity_conflicts"]) == 2
    assert any("labelled vertebrae_L2 where the base model has vertebrae_L3" in w for w in lj["qc"]["warnings"])
