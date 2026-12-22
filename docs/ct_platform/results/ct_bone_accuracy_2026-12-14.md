# CT bone-segmentation accuracy on public TotalSegmentator cases (ANN-89, 2026-12-14)

Research use, not for diagnosis or surgical planning. Measured, not claimed: every number below comes from
`scripts/eval_bone_accuracy.py` (raw per-bone values in `ct_bone_accuracy_2026-12-14.json`).

## What was measured

* **Cases.** The four TotalSegmentator CT cases of the ANN-17 registry (s1369 whole body, s1489 both hands/wrists,
  s1438 knee, s1359 hip) plus two cases from the dataset's official **test** split, added because all four registry
  cases are in the training split: s1357 (`ct hip`, trauma) and s1053 (`ct upper leg`, tumour). Dataset:
  TotalSegmentator v3.0.0, Wasserthal et al., Zenodo DOI 10.5281/zenodo.22688904, **CC BY 4.0** (attribution:
  Radiology: Artificial Intelligence 2023, doi:10.1148/ryai.230024). CT and ground-truth bone masks
  (`segmentations/<bone>.nii.gz`, 62 bone classes) fetched by HTTP range reads; no data committed.
* **Variants.** *Draft* = the upload app's CPU draft (`ctseg run --profile standard --fast --tasks '' --no-moose`,
  TotalSegmentator 3 mm base + body). *Full* = `ctseg run --profile skeletal` (full-resolution base, region
  subtasks, MOOSE peripheral bones and body composition). Both meshed with `python -m emgmirror.ctmesh`, bone labels only.
* **Metrics** per bone present in GT and prediction, on the CT voxel grid: Dice, HD95 (max of the two directed 95th
  percentiles of surface-voxel distances), mean symmetric surface distance (ASSD), volume difference %, left/right
  swap (our left label overlaps GT right more than GT left), label confusion (our label's best GT match is another
  bone and covers at least 10 % of it: `lr_swap` or `level_shift`), and mesh-to-GT HD95 of the final print mesh
  (`ctmesh.qc.surface_distance` against the GT voxel boundary).
* **Harmonisation.** The dataset has no `vertebrae_S1` mask (S1 is inside `sacrum`), the model outputs S1
  separately: our S1 is merged into our sacrum before scoring. GT masks under 100 voxels (s1359: rib_left_8 1 voxel,
  rib_right_11 21 voxels) are edge-of-scan slivers and are ignored.
* Machine: 4 CPUs, no GPU, 15 GB RAM; TotalSegmentator 2.18.0, moosez 3.2.2, torch 2.14.1+cpu. One run each.

## Leakage caveat (read before quoting any number)

`meta.csv` has a `split` column (1830 train / 109 test). **All four registry subjects (s1369, s1489, s1438,
s1359) are `train`**: TotalSegmentator's released weights were trained on them, so their scores are optimistic
(train/test leakage) and say little about unseen patients. Only s1357 and s1053 (`test`) are held out. The
held-out sample is two pelvis/hip/femur scans (12-13 bones), far too small for a confidence statement; treat it as
a smoke test of generalisation, not a validation. MOOSE `clin_ct_peripheral_bones` was trained on other data,
but the dataset has no GT for the bones it adds, so it is not scored at all here.

## Headline

| | draft (3 mm) | full (skeletal) |
|---|---|---|
| all scored bones, Dice median [IQR] | 0.849 [0.788, 0.889], n=78 | 0.940 [0.817, 0.952], n=18 |
| all scored bones, HD95 mm | 2.12 [1.50, 2.60] | 2.36 [2.12, 8.65] |
| paired (same 17 bones, 4 subjects), Dice | 0.91 [0.87, 0.92] | 0.94 [0.92, 0.95] (higher on 13/17) |
| paired, HD95 mm | 3.00 [2.60, 3.35] | 2.12 [2.12, 6.18] |
| held-out test split only (s1053, s1357), Dice | 0.893 [0.858, 0.913], n=12 | 0.927 [0.782, 0.954], n=13 |
| held-out, HD95 mm | 3.18 [2.48, 3.64] | 3.00 [2.12, 9.47] |

By bone group (draft, mostly the leaked whole-body s1369): spine Dice 0.87 / HD95 1.5 mm, ribs+sternum 0.78 / 2.1,
pelvis 0.90 / 2.6, femur 0.93 / 3.0, shoulder girdle 0.85 / 2.4, humerus 0.83 / 21.6 (s1369 arms raised, humeri
cut by the field of view), skull 0.78 / 7.8. Full: femur 0.95 / 2.1, pelvis 0.95 / 2.1, spine 0.47 / 24.6 (the s1357
lumbar error below). Ribs, skull and shoulder were not scored on the full path (s1369 full did not finish).

Mesh fidelity: final print meshes are 1.8 mm (draft) / 2.3 mm (full) HD95 from the GT boundary, about the same as
the label itself, so meshing adds little error on top of segmentation (ctmesh's own mesh-vs-our-label HD95 is
under 1 mm on these cases).

## Errors found

* **Lumbar level shift on the full path (held-out s1357).** Our `vertebrae_L2` and `vertebrae_L3` come from the
  `vertebrae_pp_refined` subtask and sit one level low: our L3 overlaps GT L4 11 530 voxels vs GT L3 5 631; our L2
  overlaps GT L3 4 832 vs GT L2 723. Dice L2 0.23, L3 0.40, L4 0.53 (HD95 50 / 35 / 14 mm). The draft (base model
  only) labels the same vertebrae correctly (L3 0.84, L4 0.84, L5 0.79). Fusion lets the refined subtask override
  the base model on these levels; this is a real numbering error that would mislabel a 3D vertebra model and
  needs a fix (check subtask/base level agreement in fusion before accepting the subtask label).
* **Left/right: one swap-type fragment, no whole-bone swap.** Full s1053: a 61-voxel `femur_right` fragment lies
  inside the GT left femur (the right femur is not in this scan). No other lateral bone in any case or variant
  overlaps its contralateral GT more than its own.
* **Anatomically implausible labels on the full path (s1489, hands/wrists).** MOOSE outputs
  `phalanges_feet_left/right` on a hand CT, and the base model outputs `scapula_left` and `skull` where GT has
  neither (false positives against empty GT masks). Hand/forearm bones themselves cannot be scored: the dataset
  has no GT for them.
* **Sacrum** is the weakest pelvic bone where the scan cuts through it (s1359: 0.71 draft / 0.68 full, HD95 8 / 14 mm).
* **Draft misses small edge structures** (s1357: L2 with only 742 GT voxels at the field-of-view edge).

## Limitations

* s1369 (whole body) full run did **not** complete: after more than 2.5 h on CPU (base model about 25 min, then
  ten region subtasks; during the second half it shared the 4 CPUs with the held-out runs) it was killed in the MOOSE
  peripheral-bone step by a container restart. Ribs, skull, shoulder girdle and humerus therefore have draft
  numbers only. The draft vs full comparison rests on 17 paired pelvis/hip/femur/spine bones.
* s1489 (hands) and most of s1438 (knee: tibia, fibula, patella) contribute nothing scoreable: the dataset GT
  covers the TotalSegmentator v2 bones (62 classes: vertebrae, ribs, sternum, skull, clavicle, scapula, humerus,
  hip, sacrum, femur) only. Peripheral-bone accuracy needs another GT source.
* Six subjects, one run each, one scanner vendor (Siemens, institute J). No inter-rater reference, so a Dice
  near 0.95 is close to the label noise floor and not evidence of surgical-grade accuracy.
* Timings: s1357 and s1053 (draft and full) ran concurrently with s1369 full, so their wall times are inflated
  (s1357 full 4174 s) and not comparable. The four registry drafts and the s1438/s1359/s1489 full runs ran alone.

## Where the time goes (for the meshing-port decision)

Uncontended runs. Segmentation dominates by one to two orders of magnitude; ctmesh is 1-55 s.

| case | segmentation | ctmesh total | of which SurfaceNets | decimate/repair/QC (4-process pool) | STL/3MF/GLB export | load + process start |
|---|---|---|---|---|---|---|
| s1438 knee, full | 201 s (total 129, body 26, MOOSE 41) | 8.2 s | 0.2 | 5.8 | 0.7 | 1.5 |
| s1359 hip, full | 357 s (total 257, body 67, MOOSE 27) | 11.1 s | 0.4 | 7.1 | 1.6 | 2.0 |
| s1489 hands, full | 475 s (total 269, body 107, MOOSE 94) | 9.7 s | 0.3 | 6.5 | 1.3 | 1.6 |
| s1369 whole body, draft (62 bones) | 96 s (total 3 mm 73, body 15) | 55.4 s | 4.8 | 32.1 | 15.5 | 3.0 |
| s1369 whole body, full | more than 2.5 h, not finished | - | - | - | - | - |

Per structure, decimate/repair/QC splits roughly evenly between the native mesh (SurfaceNets cleanup, repair,
QC against the voxel boundary) and the LOD decimation + QC (s1369 draft, mean per bone: 0.47 s native, 0.34 s LODs).
Even a 10x faster mesher would save under 1 minute on the largest case, against minutes (draft) to hours
(full) of CPU segmentation; segmentation (and the subtask schedule of the skeletal profile) is where time goes.

<!-- generated by scripts/eval_bone_accuracy.py report -->

### Summary: draft (cases s1053, s1357, s1359, s1369, s1438, s1489)

| metric | median [IQR] |
|---|---|
| dice | 0.849 [0.788, 0.889] (n=78) |
| hd95_mm | 2.12 [1.50, 2.60] (n=78) |
| assd_mm | 0.82 [0.72, 0.91] (n=78) |
| volume_diff_pct | 2.62 [-0.85, 6.36] (n=78) |
| mesh_to_gt_hd95_mm | 1.77 [1.66, 2.14] (n=78) |

| group (draft) | Dice median [IQR] | HD95 mm | ASSD mm | volume diff % |
|---|---|---|---|---|
| arm | 0.829 [0.823, 0.835] (n=2) | 21.6 [18.3, 24.9] (n=2) | 2.54 [2.27, 2.82] (n=2) | 13.3 [9.7, 16.8] (n=2) |
| femur | 0.932 [0.917, 0.941] (n=7) | 3.0 [2.1, 3.2] (n=7) | 1.06 [0.79, 1.19] (n=7) | 2.0 [1.2, 4.0] (n=7) |
| pelvis | 0.900 [0.875, 0.913] (n=12) | 2.6 [2.1, 3.1] (n=12) | 0.98 [0.91, 1.07] (n=12) | 5.7 [1.8, 9.2] (n=12) |
| ribs_sternum | 0.776 [0.757, 0.788] (n=25) | 2.1 [2.1, 2.1] (n=25) | 0.76 [0.69, 0.84] (n=25) | 3.7 [0.0, 8.4] (n=25) |
| shoulder_girdle | 0.848 [0.829, 0.859] (n=4) | 2.4 [2.1, 2.7] (n=4) | 0.82 [0.81, 0.84] (n=4) | 7.0 [2.0, 9.8] (n=4) |
| skull | 0.775 [0.775, 0.775] (n=1) | 7.8 [7.8, 7.8] (n=1) | 1.68 [1.68, 1.68] (n=1) | 11.2 [11.2, 11.2] (n=1) |
| spine | 0.866 [0.834, 0.885] (n=27) | 1.5 [1.5, 2.1] (n=27) | 0.75 [0.71, 0.82] (n=27) | -0.1 [-2.1, 3.0] (n=27) |

Worst 10 bones by Dice (draft):

| subject | bone | Dice | HD95 mm |
|---|---|---|---|
| s1369 | rib_left_12 | 0.690 | 2.1 |
| s1359 | sacrum | 0.708 | 8.2 |
| s1369 | rib_left_11 | 0.710 | 2.1 |
| s1369 | rib_right_12 | 0.712 | 1.5 |
| s1369 | rib_right_11 | 0.723 | 1.5 |
| s1369 | rib_left_10 | 0.748 | 2.1 |
| s1369 | rib_left_3 | 0.752 | 3.2 |
| s1369 | rib_left_9 | 0.757 | 2.1 |
| s1369 | rib_left_6 | 0.767 | 2.1 |
| s1369 | rib_right_2 | 0.773 | 2.1 |

Left/right swaps (draft): none

Label confusions (draft): none

GT bones missed (draft): s1357: vertebrae_L2

False-positive bones, GT class exists but empty (draft): none

Predicted bones with no GT class in the dataset, unscored (draft): none

### Summary: full (cases s1053, s1357, s1359, s1438, s1489)

| metric | median [IQR] |
|---|---|
| dice | 0.940 [0.817, 0.952] (n=18) |
| hd95_mm | 2.36 [2.12, 8.65] (n=18) |
| assd_mm | 0.91 [0.70, 1.77] (n=18) |
| volume_diff_pct | 6.92 [2.90, 10.63] (n=18) |
| mesh_to_gt_hd95_mm | 2.32 [1.66, 6.38] (n=18) |

| group (full) | Dice median [IQR] | HD95 mm | ASSD mm | volume diff % |
|---|---|---|---|---|
| femur | 0.948 [0.939, 0.954] (n=5) | 2.1 [2.1, 2.6] (n=5) | 0.93 [0.82, 0.98] (n=5) | 8.0 [7.4, 8.4] (n=5) |
| pelvis | 0.948 [0.927, 0.954] (n=9) | 2.1 [1.5, 3.0] (n=9) | 0.66 [0.58, 0.89] (n=9) | 5.7 [3.6, 11.0] (n=9) |
| spine | 0.467 [0.359, 0.594] (n=4) | 24.6 [12.7, 39.1] (n=4) | 4.15 [1.77, 10.31] (n=4) | 21.1 [-28.4, 212.0] (n=4) |

Worst 10 bones by Dice (full):

| subject | bone | Dice | HD95 mm |
|---|---|---|---|
| s1357 | vertebrae_L2 | 0.228 | 50.2 |
| s1357 | vertebrae_L3 | 0.403 | 35.4 |
| s1357 | vertebrae_L4 | 0.532 | 13.7 |
| s1359 | sacrum | 0.684 | 13.6 |
| s1357 | vertebrae_L5 | 0.782 | 9.5 |
| s1053 | hip_left | 0.922 | 3.0 |
| s1357 | femur_right | 0.927 | 3.4 |
| s1053 | hip_right | 0.927 | 2.1 |
| s1053 | femur_left | 0.939 | 2.6 |
| s1357 | sacrum | 0.940 | 6.2 |

Left/right swaps (full): s1053:femur_right

Label confusions (full): s1053:femur_right->femur_left (lr_swap), s1357:vertebrae_L3->vertebrae_L4 (level_shift), s1357:vertebrae_L2->vertebrae_L3 (level_shift)

GT bones missed (full): none

False-positive bones, GT class exists but empty (full): s1053: femur_right; s1489: scapula_left, skull

Predicted bones with no GT class in the dataset, unscored (full): s1053: patella_left; s1438: fibula_right, patella_right, tibia_right; s1489: carpal_left, carpal_right, metacarpal_left, metacarpal_right, phalanges_feet_left, phalanges_feet_right, phalanges_hand_left, phalanges_hand_right, radius_left, radius_right, ulna_left, ulna_right

### Draft vs full (same subject and bone)

17 paired bones on s1053, s1357, s1359, s1438; full has the higher Dice on 13.

| metric | draft | full |
|---|---|---|
| dice | 0.91 [0.87, 0.92] (n=17) | 0.94 [0.92, 0.95] (n=17) |
| hd95_mm | 3.00 [2.60, 3.35] (n=17) | 2.12 [2.12, 6.18] (n=17) |
| assd_mm | 1.06 [0.91, 1.21] (n=17) | 0.89 [0.66, 1.41] (n=17) |

Bones scored only in the full run: s1357:vertebrae_L2

### By dataset split: test

| variant | cases | Dice | HD95 mm | ASSD mm |
|---|---|---|---|---|
| draft | s1053, s1357 | 0.893 [0.858, 0.913] (n=12) | 3.18 [2.48, 3.64] (n=12) | 0.97 [0.90, 1.21] (n=12) |
| full | s1053, s1357 | 0.927 [0.782, 0.954] (n=13) | 3.00 [2.12, 9.47] (n=13) | 0.98 [0.80, 1.89] (n=13) |
| paired draft / full (n=12) | s1053, s1357 | 0.893 [0.858, 0.913] (n=12) / 0.933 [0.887, 0.955] (n=12) | 3.18 [2.48, 3.64] (n=12) / 2.80 [1.97, 7.01] (n=12) | - |

### By dataset split: train

| variant | cases | Dice | HD95 mm | ASSD mm |
|---|---|---|---|---|
| draft | s1359, s1369, s1438, s1489 | 0.832 [0.778, 0.882] (n=66) | 2.12 [1.50, 2.12] (n=66) | 0.78 [0.71, 0.86] (n=66) |
| full | s1359, s1438, s1489 | 0.948 [0.948, 0.949] (n=5) | 2.12 [2.12, 2.12] (n=5) | 0.82 [0.66, 0.93] (n=5) |
| paired draft / full (n=5) | s1359, s1438 | 0.908 [0.896, 0.921] (n=5) / 0.948 [0.948, 0.949] (n=5) | 3.00 [3.00, 3.35] (n=5) / 2.12 [2.12, 2.12] (n=5) | - |

### Timing (wall seconds)

Segmentation = `ctseg run` subprocess (models + fusion + QC + I/O); per-model seconds from ctseg provenance. Mesh = `ctmesh` subprocess, bone labels only: surface = SurfaceNets on all labels, decimate/repair/QC = per-structure native mesh + LODs + QC (process pool), export = STL/3MF/GLB writing.

| subject | variant | segment | of which models | mesh total | load | surface | decimate/repair/QC | export | other mesh (process start, imports) |
|---|---|---|---|---|---|---|---|---|---|
| s1053 | draft | 46 | total 30; body 12 | 15.0 | 0.1 | 0.7 | 9.6 | 2.4 | 2.2 |
| s1053 | full | 1173 | total 576; body 140; vertebrae_pp_refined 292; clin_ct_peripheral_bones 158 | 14.4 | 0.1 | 0.6 | 9.6 | 2.5 | 1.6 |
| s1357 | draft | 103 | total 82; body 14 | 23.5 | 0.4 | 1.9 | 13.7 | 5.3 | 2.2 |
| s1357 | full | 4174 | total 1215; body 372; trunk_cavities 402; liver_segments 43; vertebrae_pp_refined 814; clin_ct_peripheral_bones 436; clin_ct_body_composition 883 | 26.2 | 0.3 | 1.7 | 14.7 | 7.2 | 2.4 |
| s1359 | draft | 22 | total 13; body 6 | 10.3 | 0.1 | 0.4 | 6.8 | 1.7 | 1.3 |
| s1359 | full | 357 | total 257; body 67; clin_ct_peripheral_bones 27 | 11.1 | 0.1 | 0.4 | 7.1 | 1.6 | 1.9 |
| s1369 | draft | 96 | total 73; body 15 | 55.4 | 0.6 | 4.8 | 32.1 | 15.5 | 2.4 |
| s1438 | draft | 42 | total 27; body 12 | 2.3 | 0.0 | 0.1 | 0.4 | 0.4 | 1.5 |
| s1438 | full | 201 | total 129; body 26; clin_ct_peripheral_bones 41 | 8.2 | 0.0 | 0.2 | 5.8 | 0.7 | 1.4 |
| s1489 | draft | 23 | total 14; body 5 | 1.3 | - | - | - | - | - |
| s1489 | full | 475 | total 269; body 107; clin_ct_peripheral_bones 94 | 9.7 | 0.1 | 0.3 | 6.5 | 1.3 | 1.5 |

### Per-case per-bone

#### s1053 (s1053) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_left | 0.912 | 3.4 | 1.21 | 1.1 | 3.2 |
| hip_left | 0.877 | 3.4 | 1.20 | 7.6 | 2.9 |
| hip_right | 0.866 | 2.6 | 1.01 | 12.9 | 2.4 |
| sacrum | 0.869 | 3.0 | 0.89 | -0.9 | 2.6 |

#### s1053 (s1053) - full

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_left | 0.939 | 2.6 | 0.98 | 8.4 | 2.5 |
| hip_left | 0.922 | 3.0 | 0.89 | 12.5 | 2.5 |
| hip_right | 0.927 | 2.1 | 2.86 | 11.0 | 1.8 |
| sacrum | 0.964 | 1.5 | 0.28 | -3.2 | 1.2 |

#### s1357 (s1357) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_left | 0.942 | 2.1 | 0.87 | 7.3 | 1.8 |
| femur_right | 0.908 | 5.0 | 1.22 | 2.0 | 3.7 |
| hip_left | 0.916 | 2.1 | 0.91 | 6.4 | 2.1 |
| hip_right | 0.920 | 2.1 | 0.86 | 5.0 | 1.9 |
| sacrum | 0.912 | 3.0 | 0.94 | -4.9 | 6.8 |
| vertebrae_L3 | 0.835 | 3.4 | 0.91 | 8.0 | 3.0 |
| vertebrae_L4 | 0.836 | 4.5 | 1.30 | -4.3 | 4.2 |
| vertebrae_L5 | 0.793 | 13.2 | 2.28 | 5.8 | 9.8 |

#### s1357 (s1357) - full

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_left | 0.959 | 1.5 | 0.80 | 7.4 | 1.6 |
| femur_right | 0.927 | 3.4 | 1.18 | 9.6 | 3.2 |
| hip_left | 0.954 | 2.1 | 0.63 | 4.5 | 1.6 |
| hip_right | 0.957 | 1.5 | 0.58 | 5.7 | 1.5 |
| sacrum | 0.940 | 6.2 | 0.81 | 1.8 | 5.5 |
| vertebrae_L2 | 0.228 | 50.2 | 22.02 | 654.4 | 49.4 |
| vertebrae_L3 | 0.403 | 35.4 | 6.40 | 64.5 | 30.3 |
| vertebrae_L4 | 0.532 | 13.7 | 1.89 | -47.1 | 8.4 |
| vertebrae_L5 | 0.782 | 9.5 | 1.41 | -22.2 | 6.7 |

#### s1359 (ct-totalseg-s1359-hip) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_right | 0.921 | 3.0 | 1.18 | 5.8 | 2.6 |
| hip_left | 0.896 | 2.1 | 0.55 | 9.3 | 1.8 |
| hip_right | 0.908 | 3.4 | 1.17 | 9.2 | 3.4 |
| sacrum | 0.708 | 8.2 | 1.85 | 14.2 | 8.3 |

#### s1359 (ct-totalseg-s1359-hip) - full

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_right | 0.948 | 2.1 | 0.93 | 8.0 | 1.9 |
| hip_left | 0.948 | 1.5 | 0.32 | 3.6 | 1.2 |
| hip_right | 0.949 | 2.1 | 0.66 | 6.4 | 1.9 |
| sacrum | 0.684 | 13.6 | 2.28 | 88.2 | 9.5 |

#### s1369 (ct-totalseg-s1369-wholebody) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| clavicula_left | 0.858 | 3.0 | 0.82 | -6.2 | 1.9 |
| clavicula_right | 0.863 | 2.1 | 0.79 | 4.8 | 1.7 |
| femur_left | 0.944 | 2.1 | 0.71 | 2.3 | 1.8 |
| femur_right | 0.940 | 2.1 | 0.71 | 1.3 | 1.8 |
| hip_left | 0.920 | 2.1 | 0.98 | 2.0 | 1.8 |
| hip_right | 0.905 | 2.1 | 1.03 | 4.7 | 2.2 |
| humerus_left | 0.841 | 15.0 | 2.00 | 6.2 | 9.4 |
| humerus_right | 0.817 | 28.2 | 3.09 | 20.3 | 14.4 |
| rib_left_1 | 0.776 | 2.1 | 0.69 | -5.8 | 1.8 |
| rib_left_10 | 0.748 | 2.1 | 0.83 | 0.0 | 1.7 |
| rib_left_11 | 0.710 | 2.1 | 0.88 | -7.3 | 1.8 |
| rib_left_12 | 0.690 | 2.1 | 0.64 | -3.0 | 1.8 |
| rib_left_2 | 0.778 | 1.5 | 0.64 | 3.3 | 1.6 |
| rib_left_3 | 0.752 | 3.2 | 0.84 | 21.1 | 1.9 |
| rib_left_4 | 0.791 | 1.5 | 0.65 | 9.6 | 1.5 |
| rib_left_5 | 0.774 | 2.1 | 0.76 | 6.2 | 1.7 |
| rib_left_6 | 0.767 | 2.1 | 0.87 | 11.7 | 1.8 |
| rib_left_7 | 0.788 | 2.1 | 0.87 | 5.2 | 1.8 |
| rib_left_8 | 0.779 | 2.1 | 0.85 | 1.9 | 1.7 |
| rib_left_9 | 0.757 | 2.1 | 0.87 | 2.6 | 1.9 |
| rib_right_1 | 0.810 | 1.5 | 0.66 | -0.3 | 1.5 |
| rib_right_10 | 0.774 | 2.1 | 0.80 | 1.9 | 1.7 |
| rib_right_11 | 0.723 | 1.5 | 0.76 | -6.4 | 1.7 |
| rib_right_12 | 0.712 | 1.5 | 0.63 | 5.0 | 1.6 |
| rib_right_2 | 0.773 | 2.1 | 0.71 | 18.2 | 1.7 |
| rib_right_3 | 0.776 | 2.1 | 0.69 | 16.4 | 1.6 |
| rib_right_4 | 0.791 | 2.1 | 0.68 | 8.4 | 1.5 |
| rib_right_5 | 0.784 | 2.1 | 0.73 | 5.8 | 1.6 |
| rib_right_6 | 0.788 | 2.1 | 0.80 | 9.2 | 1.7 |
| rib_right_7 | 0.791 | 2.1 | 0.83 | 3.7 | 1.7 |
| rib_right_8 | 0.778 | 2.1 | 0.84 | 3.8 | 1.8 |
| rib_right_9 | 0.798 | 2.1 | 0.75 | 0.3 | 1.7 |
| sacrum | 0.886 | 2.6 | 0.99 | 0.9 | 11.7 |
| scapula_left | 0.837 | 2.1 | 0.81 | 12.0 | 1.8 |
| scapula_right | 0.803 | 2.6 | 0.91 | 9.1 | 2.1 |
| skull | 0.775 | 7.8 | 1.68 | 11.2 | 6.1 |
| sternum | 0.865 | 3.4 | 1.07 | -3.0 | 2.6 |
| vertebrae_C1 | 0.796 | 3.0 | 0.92 | -3.7 | 3.0 |
| vertebrae_C2 | 0.857 | 1.5 | 0.72 | -2.2 | 1.6 |
| vertebrae_C3 | 0.830 | 1.5 | 0.74 | 0.2 | 1.7 |
| vertebrae_C4 | 0.831 | 1.5 | 0.71 | 1.4 | 1.6 |
| vertebrae_C5 | 0.810 | 2.1 | 0.79 | 18.5 | 1.9 |
| vertebrae_C6 | 0.800 | 2.1 | 0.85 | -0.1 | 2.0 |
| vertebrae_C7 | 0.832 | 2.1 | 0.78 | -4.6 | 1.8 |
| vertebrae_L1 | 0.892 | 1.5 | 0.72 | 4.0 | 1.6 |
| vertebrae_L2 | 0.901 | 1.5 | 0.65 | 2.6 | 1.5 |
| vertebrae_L3 | 0.912 | 1.5 | 0.62 | 3.4 | 1.5 |
| vertebrae_L4 | 0.904 | 1.5 | 0.71 | 1.2 | 1.7 |
| vertebrae_L5 | 0.888 | 2.1 | 0.83 | 4.2 | 1.9 |
| vertebrae_T1 | 0.859 | 1.5 | 0.75 | -8.2 | 1.6 |
| vertebrae_T10 | 0.873 | 1.5 | 0.82 | -1.9 | 1.7 |
| vertebrae_T11 | 0.889 | 1.5 | 0.72 | 0.3 | 1.6 |
| vertebrae_T12 | 0.892 | 1.5 | 0.74 | -3.6 | 1.7 |
| vertebrae_T2 | 0.866 | 1.5 | 0.68 | -1.1 | 1.6 |
| vertebrae_T3 | 0.860 | 1.5 | 0.69 | -1.1 | 1.6 |
| vertebrae_T4 | 0.865 | 1.5 | 0.70 | -0.6 | 1.6 |
| vertebrae_T5 | 0.870 | 1.5 | 0.78 | -1.9 | 1.6 |
| vertebrae_T6 | 0.871 | 1.5 | 0.84 | -2.3 | 1.7 |
| vertebrae_T7 | 0.866 | 2.1 | 0.82 | 6.3 | 1.8 |
| vertebrae_T8 | 0.879 | 1.5 | 0.76 | -0.4 | 1.6 |
| vertebrae_T9 | 0.882 | 2.1 | 0.75 | 2.7 | 1.7 |

#### s1438 (ct-totalseg-s1438-lowerlimb) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_right | 0.932 | 3.0 | 1.06 | -1.3 | 2.5 |

#### s1438 (ct-totalseg-s1438-lowerlimb) - full

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|
| femur_right | 0.954 | 2.1 | 0.82 | 2.7 | 2.2 |

#### s1489 (ct-totalseg-s1489-upperlimb) - draft

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|

#### s1489 (ct-totalseg-s1489-upperlimb) - full

| bone | Dice | HD95 mm | ASSD mm | vol diff % | mesh-to-GT HD95 mm |
|---|---|---|---|---|---|

## After ANN-90 (2026-12-14): label consistency fixes

Same cases, data and machine as above; every full run and the s1369 draft re-run with the fixed code, scored with
`scripts/eval_bone_accuracy.py` (raw values in the JSON under `after_ann90`). Uncontended runs.

**Root cause of the lumbar shift (s1357).** Run separately on s1357, the base model (`total`) numbers the lumbar
spine correctly (its L3 overlaps GT L3 10 303 of 10 559 voxels, its L4 overlaps GT L4 19 463 of 20 705). The
`vertebrae_pp_refined` subtask numbers it one level low: its L2 lies on GT L3 (4 675 of 4 718 voxels), its L3 on
GT L4 (11 528 of 11 567), its L4 on the top of GT L5. The subtask has no S1/sacrum class and the field of view
starts at L2 with no ribs, so it has no anchor to count from. Fusion gave it rank 60 and let it overwrite any
vertebra label (`inside: vertebrae_[CTL]\d+`), so its wrong levels replaced the base model's right ones.

**Fixes** (`src/emgmirror/ctseg/fusion.py`, `coverage.py`, `engine.py`, `resources/planning_catalog.json`;
rules in `docs/ct_platform/S1_segmentation.md`):

1. *Identity check in fusion.* A label from another model that the base model also labels with an identity
   (vertebra level, rib number, side) keeps the base identity when a different base label of the same family
   holds the majority of the overlap; the voxels and the refined shape are kept. Recorded in
   `qc.fusion.identity_conflicts` and `qc.warnings`. On s1357: L2->L3, L3->L4, L4->L5 (three conflicts).
2. *Scan-coverage rule.* Skeletal structures with no evidence for any of their body regions (catalog markers
   on other structures of at least 5 mL, or the structure itself of at least 5 mL) are removed and listed in
   `qc.scan_coverage.removed`. Correction to the ANN-89 text above: on s1489 `scapula_left` (5 voxels) and
   `skull` (15 voxels) come from MOOSE `clin_ct_peripheral_bones`, not from the base model.

| s1357 full | Dice before | Dice after | HD95 mm before | HD95 mm after |
|---|---|---|---|---|
| vertebrae_L2 | 0.228 | **0.881** | 50.2 | 2.1 |
| vertebrae_L3 | 0.403 | **0.975** | 35.4 | 1.5 |
| vertebrae_L4 | 0.532 | **0.967** | 13.7 | 2.1 |
| vertebrae_L5 | 0.782 | 0.820 | 9.5 | 9.5 |

The `level_shift` confusions are gone. L5 stays at 0.82: the base model itself labels 3 279 voxels of GT L5 as
S1 (a base-model boundary error, not a fusion one); the draft gets 0.79 on the same bone.

| case (variant) | before | after |
|---|---|---|
| s1489 hands (full) | `phalanges_feet_left/right`, `scapula_left`, `skull` in the output (0.02-0.05 mL each, all from MOOSE) | removed and listed in QC; carpal, metacarpal, hand phalanges, radius, ulna (both sides) kept |
| s1369 whole body (draft) | 61 bones, Dice median 0.830 | identical: same 61 bones, every Dice unchanged, nothing removed, no conflicts |
| s1438 knee, s1359 hip, s1053 upper leg (full) | | identical bones and Dice, nothing removed, no conflicts |

Full path after ANN-90 (s1053, s1357, s1359, s1438, s1489): Dice median 0.948 [0.927, 0.957] (n=18, before 0.940
[0.817, 0.952]), HD95 2.12 [1.66, 2.90] mm (before 2.36 [2.12, 8.65]); spine group 0.924 [0.865, 0.969] (before
0.467). Paired draft vs full (17 bones, draft from the ANN-89 runs): full 0.95 [0.93, 0.96], higher on 16 of 17
(before 13). Held-out test split, full: 0.940 [0.927, 0.959] (n=13, before 0.927). s1357 full took 2 553 s
uncontended (4 174 s in ANN-89, contended).

Still open: the 61-voxel `femur_right` fragment inside the left femur on s1053 comes from the base model itself,
so neither rule touches it. The coverage rule keeps any structure of 5 mL or more, so a large mislabel (for
example fingers called toes) would still pass. The identity check only compares against the base model; where
the base model is wrong and the subtask right, the base error now wins.
