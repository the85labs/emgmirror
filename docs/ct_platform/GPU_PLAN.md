# GPU plan for the CT/MR-to-3D pipeline (ANN-91, 2026-12-14)

Research use, not for diagnosis or surgical planning. **No GPU was available for this work**: every GPU number
below is either **[P] published** (with its URL), **[M] our CPU measurement** (with its file), or **[E] an
estimate** (with its arithmetic). Nothing here was measured on a GPU by us. The benchmark harness
`scripts/bench_pipeline.py` exists so that the first GPU run replaces the [E] rows with measurements.

> **Approval needed.** Renting a cloud GPU needs founder + Senior PM approval. No cloud resource was created for
> this plan. A local NVIDIA machine needs no approval.

## 1. What our pipeline runs (the thing being timed)

| path | ctseg command (all research build) | models, in order |
|---|---|---|
| draft (CPU app only) | `--profile standard --fast --tasks '' --no-moose` | TotalSegmentator `total` 3 mm, `body` 3 mm |
| full | `--profile skeletal` | `total` 1.5 mm, `body`, region subtasks (e.g. `vertebrae_pp_refined`, `appendicular_bones`), MOOSE `clin_ct_peripheral_bones` (+ `clin_ct_body_composition` on trunk scans) |
| MR | `--profile minimal --modality mr --no-moose` (draft adds `--fast`) | `total_mr`, `body_mr` |
| X-ray | no segmentation (2D display only) | none |

Models run one after another, so peak VRAM is the largest single model, not the sum. Meshing (`ctmesh`) is CPU
only and does not change on a GPU machine. Note: the app runs the draft only on CPU (`server._draft_enabled`);
on a GPU machine the full model is the first model.

## 2. Device selection finding (fixed in this change)

* `ctseg` passes its device to TotalSegmentator (`device="gpu"` = CUDA via nnU-Net) and to MOOSE (`gpu` -> `cuda`),
  so the GPU code path existed, but **nothing ever selected it**: `SegConfig.device` defaulted to `"cpu"`, the
  app's `CTAPP_DEVICE` defaulted to `"cpu"`, and `scripts/eval_bone_accuracy.py` hard-coded `--device cpu`.
  On an NVIDIA machine the pipeline would have run on CPU unless someone set the flag by hand.
* Now: new `emgmirror.ctseg.hw.resolve_device("auto")` returns `gpu` when `torch.cuda.is_available()`, else `cpu`
  (no torch, CPU-only torch, no driver or `CUDA_VISIBLE_DEVICES=""` all fall back to CPU). `SegConfig.device`
  defaults to `auto` for the research build (the regulatory *device* build stays on `cpu` unless set),
  `ctseg run --device auto|cpu|gpu|mps`, `CTAPP_DEVICE` defaults to `auto` (resolved once at start-up, so the
  CPU-only draft decision and the ctseg command agree), and the eval script takes `--device` (default `auto`).
  The resolved device is written to `provenance.json` (`device_resolved`), and on CUDA each model's
  `torch.cuda.max_memory_allocated` is recorded in its provenance entry (`meta.cuda_max_mem_mib`).

## 3. Published reference numbers [P]

| # | source | software | GPU (host) | workload | time | GPU memory | RAM |
|---|---|---|---|---|---|---|---|
| P1 | TotalSegmentator README, "Resource Requirements" table ([README](https://github.com/wasserth/TotalSegmentator#resource-requirements), [table image](https://raw.githubusercontent.com/wasserth/TotalSegmentator/master/resources/imgs/runtime_table.png)) | TotalSegmentator v2 (minor version not stated) | RTX 3090 | `total` 1.5 mm, CT 512x512x280 / x458 / x824 | 77 s / 169 s / 212 s | 6.1 / 8.5 / 11.4 GB | 7.6 / 10.6 / 11.8 GB |
| P1 | same | same | RTX 3090 | `total --fast` (3 mm), same three sizes | 34 s / 53 s / 83 s | 5.2 / 7.4 / 7.5 GB | 7.4 / 8.4 / 10.6 GB |
| P2 | TotalSegmentator README, fastest-settings note ([README](https://github.com/wasserth/TotalSegmentator#advanced-settings)) | v2 | "GPU" (unnamed) | `-ml -f -sl -ro 1` on "a large CT image" | ~30 s GPU, ~70 s CPU | - | - |
| P3 | Yamagishi et al., FlashSegmentator, arXiv:2611.32208, Table 1 and Table 3 ([arXiv](https://arxiv.org/abs/2611.32208)) | **TotalSegmentator 2.18.0** (our version), CLI, one call per exam incl. start-up, model loading and I/O; TotalSegmentator test set n=73 | **T4** 16 GB (Azure NC4as_T4_v3, 4 vCPU EPYC 7V12, 28 GiB) | `total` standard (1.5 mm) | **84.8 s / exam** (42.5 exams/h) | not reported for reference | - |
| P3 | same | same | **A100** PCIe 80 GB (Azure NC24ads_A100_v4, 24 vCPU) | `total` standard | **67.4 s / exam** (53.4/h) | - | - |
| P3 | same | same | GH200 (H100-class) | `total` standard | 55.0 s / exam (65.5/h) | - | - |
| P3 | same, Table 3 | same | A100 | `total --fast` (3 mm) / `--fastest` (6 mm) | 181 / 213 exams/h = **19.9 s / 16.9 s per exam** (3600/181, 3600/213) | - | - |
| P3 | same, MRI section | same | A100 | `total_mr`-type MRI reference, TS MRI test set n=55 | **25.8 s / exam** | - | - |
| P4 | Isensee, Wasserthal, Shiyam Sundar et al., arXiv:2611.27630, Table 3 / Suppl. ([arXiv](https://arxiv.org/abs/2611.27630)) | TotalSegmentator 2.18 (5 networks), launch to label map on disk | **RTX 4090** 24 GB (Ryzen 9 7950X, 64 GB) | `total` on 4 whole-body PET/CT CTs (44x44x98 cm to 50x50x194 cm) | **69-162 s** | **9.6-21 GB** | 13-32 GB |
| P4 | same | **MOOSE 3.2.2** (6 networks, 125 classes) | RTX 4090 | same scans | **67-115 s** | **4.5-8.5 GB** | 12-25 GB |
| P4 | same | TS 2.18 / MOOSE 3.2.2 | CPU (16-core Ryzen 9 7950X) | same scans | TS 510-1630 s; MOOSE 1773-3546 s | - | - |
| P5 | MOOSE README ([GitHub](https://github.com/ENHANCE-PET/MOOSE)) | moosez 3.x | - | all tasks | no absolute times; "3x faster than MOOSE 2.0" | not stated | "at least 16GB of RAM" |

Not found (searched 2026-12-14): published per-task GPU times or VRAM for the subtasks `vertebrae*`,
`appendicular_bones` or `hip_implant`; any TotalSegmentator, MOOSE or nnU-Net inference number on **L4** or
**A10G**; MOOSE `clin_ct_peripheral_bones` alone; a named-GPU inference table in the nnU-Net documentation (P3 and
P4 are nnU-Net v2 pipelines and stand in for it). P3/P4 are 2026 arXiv preprints, not peer reviewed.

Reading P3: the T4 is only 1.26x slower than the A100 (84.8/67.4) on the stock TotalSegmentator pipeline,
because start-up, resampling and I/O on the CPU dominate; a bigger GPU buys little for our one-scan-at-a-time
workload.

## 4. Our CPU measurements [M]

4 vCPU Xeon 2.1 GHz, 15 GB RAM, no GPU, TotalSegmentator 2.18.0, moosez 3.2.2, torch 2.14.1+cpu.
Sources: `results/ct_bone_accuracy_2026-12-14.md` (timing table, uncontended runs) and
`results/bench_cpu4-container_2026-12-14.md` (this harness, smoke run).

| case | path | segmentation (models) | mesh | share of model time in `total` |
|---|---|---|---|---|
| s1438 knee | draft (harness smoke) | 38.6 s (total-3mm 22.3, body 12.9) | 2.6 s | 63 % |
| s1438 knee | draft | 42 s (total 27, body 12) | 2.3 s | 69 % |
| s1369 whole body | draft | 96 s (total 73, body 15) | 55.4 s | 83 % |
| s1438 knee | full | 201 s (total 129, body 26, MOOSE 41) | 8.2 s | 66 % |
| s1359 hip | full | 357 s (total 257, body 67, MOOSE 27) | 11.1 s | 73 % |
| s1489 hands | full | 475 s (total 269, body 107, MOOSE 94) | 9.7 s | 57 % |
| s1357 hip/trunk | full (contended, inflated) | 4174 s (total 1215 + body, trunk_cavities, liver_segments, vertebrae_pp_refined, 2 MOOSE) | 26.2 s | 29 % |
| s1369 whole body | full | not finished after 2.5 h | - | - |
| MR head (CC0) | MR full (from `mr_3d_2026-12-11`, ANN-84 branch) | 241 s (total_mr 145, body_mr 92) | 31.8 s | 60 % |

## 5. Estimated per-case times on GPU [E]

Method: take the published per-exam time of TotalSegmentator `total` on that GPU (P3) and divide by the share
of `total` in our CPU model time (section 4) to get all models of the path, assuming every nnU-Net model in the
path speeds up by the same factor as `total`. Add our CPU meshing time (unchanged) and ~1 s intake/preview.
P3 times include a fresh process, model loading and I/O per model call, as ours do. P3's test set mixes scan
sizes; our limb scans are smaller than average, so these are likely upper bounds for limbs and lower bounds for
whole-body scans. L4 and A10G have no published numbers: they are bracketed by T4 (lower bound on speed) and A100
(upper bound), which only differ by 1.26x on this pipeline.

| path / case type | A100 | L4 / A10G (bracket) | T4 | arithmetic |
|---|---|---|---|---|
| draft, limb/hip (mesh 2-15 s) | 27-48 s | 27-56 s | 33-56 s | A100: `total --fast` 19.9 s (P3), body adds 0.2-0.6x of it (M: body/total 3 mm = 12.9/22.3 ... 15/73) = 4-12 s, + mesh 2-15 + 1. T4: 19.9 x 1.26 = 25 s, body 5-15 s, + mesh + 1 |
| draft, whole body (mesh 55 s) | 80-88 s | 80-96 s | 86-96 s | same, mesh 55.4 s (M, s1369) dominates; the app meshes the draft on a 3 mm grid, so less in the app |
| full, knee/hip/limb (`total` share 57-73 %) | 101-145 s | 101-176 s | 125-176 s | A100: 67.4/0.73 = 92 s to 67.4/0.57 = 118 s, + mesh 8-26 + 1. T4: 84.8/0.73 = 116 s to 84.8/0.57 = 149 s, + mesh 8-26 + 1 |
| full, trunk with subtasks (share ~29 %) | ~260 s | 260-320 s | ~320 s | A100: 67.4/0.29 = 232 s + 26 + 1; T4: 84.8/0.29 = 292 s + 26 + 1. Share from the contended s1357 run, so rough |
| full, whole body (s1369) | over 136-277 s for `total` + MOOSE alone | - | - | P4 on RTX 4090: TS 69-162 s + MOOSE 67-115 s on whole-body scans, before `body` and subtasks; no CPU baseline (did not finish) |
| MR full (head, all labels meshed) | ~76 s | 76-87 s | ~87 s | A100: 25.8 s (P3) / 0.60 (M: total_mr share) = 43 s, + mesh 31.8 s (M) + 1 = 76 s. T4: 43 x 1.26 = 54 s + 31.8 + 1 = 87 s |

### Latency budget (draft < 60 s, full < 5 min)

* **Draft < 60 s**: met on T4 and up for limb/hip/knee scans (33-56 s), but close to the line on T4; missed on
  whole-body scans on every GPU because CPU meshing (55 s) dominates there, not the GPU. On a GPU machine the app
  skips the draft anyway, so the real target there is *first model < 60 s*: not met by any GPU on the stock
  pipeline for the full skeletal profile (best case ~100 s on A100).
* **Full < 5 min**: met on T4 and up for limb/hip/knee scans (125-176 s); borderline on T4 for trunk scans with
  subtasks (~320 s) and met on A100 (~260 s); whole-body full is unknown and probably above 5 min on any single
  GPU with the stock pipeline (P4 alone gives 136-277 s for two of the models).

## 6. VRAM and RAM needed

* `total` 1.5 mm: 6.1-11.4 GB VRAM for 512x512x280-824 CTs (P1, RTX 3090), up to **21 GB** on a 50x50x194 cm
  whole-body CT (P4). `total --fast`: 5.2-7.5 GB (P1). MOOSE: 4.5-8.5 GB (P4).
* Host RAM: 7.6-11.8 GB (P1), 13-32 GB on whole-body (P4); MOOSE asks for at least 16 GB (P5). Our CPU knee draft
  peaked at 4.2 GB RSS (M, harness).
* So: a **16 GB T4** holds the draft and the full path on limb/hip/knee scans; long whole-body scans at 1.5 mm can
  exceed 16 GB and need a **24 GB** card (L4, A10G, RTX 4090) or TotalSegmentator's memory options
  (`--body_seg`, `--force_split`, README "reduce memory consumption"), which ctseg does not expose yet. Give the
  host 32 GB RAM for whole-body cases.

## 7. Cloud prices (on-demand, Linux, checked 2026-12-14)

| GPU | instance | price / h | source |
|---|---|---|---|
| T4 16 GB | AWS g4dn.xlarge (us-east-1) | $0.526 | [Holori](https://calculator.holori.com/aws/ec2/g4dn.xlarge/us-east-1), [DoIT](https://www.doit.com/compute/spot/us-east-1/g4dn.xlarge) |
| L4 24 GB | AWS g6.xlarge (us-east-1) | $0.8048 | [DoIT](https://www.doit.com/compute/spot/us-east-1/g6.xlarge) |
| A10G 24 GB | AWS g5.xlarge (us-east-1) | $1.006 | [DoIT](https://www.doit.com/compute/spot/us-east-1/g5.xlarge) |
| T4 16 GB | Azure NC4as_T4_v3 (Japan East) | $0.71 | P3 (price list of 2026-11-18) |
| A100 80 GB | Azure NC24ads_A100_v4 (Japan East) | $5.326 | P3 (price list of 2026-11-18) |

AWS figures are from third-party aggregators (the AWS price page was not read); confirm on the AWS console before
any approval request. Instance RAM must be checked against section 6 (whole-body cases want 32 GB).

Cost per case [E]: full knee/hip on L4 ~150 s x $0.8048/3600 s = **$0.034**; on T4 (AWS) ~176 s x $0.526/3600 =
**$0.026**; on A100 (Azure) ~145 s x $5.326/3600 = **$0.21**.

## 8. Recommendation

**L4 24 GB (AWS g6.xlarge class, ~$0.80/h) is the cheapest GPU expected to be enough**: by the bracket in
section 5 it meets full < 5 min on limb/hip/knee and roughly on trunk scans, and its 24 GB covers the 21 GB
whole-body peak that a 16 GB T4 may not. A **T4** (~$0.53/h) is enough for the latency budget on the cases we
test most (knee, hip, limbs) and is the cheapest first benchmark target. An **A100** is not worth it: P3 shows
only 1.26x over T4 on the stock pipeline at 7.5x the hourly price (5.326/0.71). Getting the full path under
60 s would need pipeline work (models kept loaded, fewer subtasks, batched/compiled inference as in P3/P4),
not a bigger GPU. These are estimates: decide only after the harness has run on a real T4 or L4.

## 9. How to run the benchmark on a GPU

Local NVIDIA machine (Linux, driver for CUDA 12.x) or an approved rented instance:

```bash
git clone <this repository> emgmirror && cd emgmirror && git checkout ann-91-gpu-bench
python3.12 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]" -r requirements-ctseg.txt -r requirements-ctmesh.txt   # PyPI torch 2.14.1 = CUDA build on Linux
export PYTHONPATH=$PWD/src
nvidia-smi && python -c "import torch; print(torch.cuda.is_available(), torch.version.cuda)"   # must print True
python scripts/bench_pipeline.py --dry-run                     # must report: device auto -> gpu, GPU model listed
# warm-up: downloads model weights once (download time is not a pipeline stage), results discarded
python scripts/bench_pipeline.py --paths draft full --cases s1438 --no-accuracy --out-dir /tmp/bench_warmup
# the benchmark: 6 CT cases x draft+full, MR head, 3 X-rays, then the accuracy check against the CPU results
python scripts/bench_pipeline.py --scratch /data/emgmirror_bench --host-label <gpu-name>
```

Output: `docs/ct_platform/results/bench_<host-label>_<date>.json` and `.md`. Exit code 0 = all ran and every
bone's Dice is within 0.01 of the CPU reference; 2 = a case failed; 3 = accuracy flagged (GPU result differs from
the CPU result by more than 0.01 Dice on some bone, or a bone appears on one side only). For a CPU comparison on
the same machine add `--device cpu`. The scratch folder holds public data (CC BY 4.0 / CC0) and outputs; never
commit it.
