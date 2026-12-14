#!/usr/bin/env python3
"""One-command pipeline benchmark for CT / MR / X-ray to 3D, on any machine (CPU or NVIDIA GPU) (ANN-91).

    PYTHONPATH=$PWD/src python scripts/bench_pipeline.py                     # everything, device auto
    PYTHONPATH=$PWD/src python scripts/bench_pipeline.py --cpu-smoke         # knee draft + X-ray, CPU, minutes
    PYTHONPATH=$PWD/src python scripts/bench_pipeline.py --dry-run           # plan + hardware only, no network

What it runs (each case fetched from its public source into ``--scratch``, never committed):

* CT: the four ANN-17 registry TotalSegmentator cases (s1369 whole body, s1489 hands, s1438 knee, s1359 hip) plus
  the two test-split cases s1357 and s1053 (``scripts/eval_bone_accuracy.py fetch``: CT + ground-truth bone masks).
  Paths: ``draft`` (``ctseg run --profile standard --fast --tasks '' --no-moose``) and ``full``
  (``ctseg run --profile skeletal``), both meshed with ``python -m emgmirror.ctmesh`` (bone labels).
* MR: ``mr-head-openneuro-ds000001-sub01-t1w`` (CC0, the input of ``results/mr_3d_2026-12-11``): draft
  (``--profile minimal --modality mr --fast --no-moose``) and full (same without ``--fast``), all labels meshed.
* X-ray: the registry X-ray cases through the app's intake adapter and ``write_xray_result`` (2D, no model).

Recorded per case and path: fetch time (not part of the pipeline), intake/convert (``ctapp.intake.normalize_upload``),
preview (the app's block-averaged volume render copy), segmentation total and per model / subtask / MOOSE model
(``ctseg`` provenance), engine stages (input, models, fusion, QC), meshing stages (load, SurfaceNets, decimate +
repair + QC, export), time to first viewable preview and to the draft (or final model), peak RAM of the process
tree, peak GPU memory (nvidia-smi sampled every 0.5 s, plus ``torch.cuda.max_memory_allocated`` per model from
ctseg), and the machine (GPU model, driver, CUDA, torch, CPU count, RAM).

Then each CT output is scored with ``scripts/eval_bone_accuracy.py`` against the dataset ground truth and compared
bone by bone with the CPU reference (``results/ct_bone_accuracy_2026-12-14.json``): any Dice difference above
``--dice-tol`` (default 0.01) is flagged and the run exits 3.

Writes ``docs/ct_platform/results/bench_<host>_<date>.json`` and ``.md``. Research use, not for diagnosis.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

SCHEMA_VERSION = 1
RESULTS = ROOT / "docs" / "ct_platform" / "results"
CPU_REFERENCE = RESULTS / "ct_bone_accuracy_2026-12-14.json"
CT_CASES = ("ct-totalseg-s1369-wholebody", "ct-totalseg-s1489-upperlimb", "ct-totalseg-s1438-lowerlimb",
            "ct-totalseg-s1359-hip", "s1357", "s1053")
MR_CASE = "mr-head-openneuro-ds000001-sub01-t1w"
XRAY_CASES = ("xr-knee-fracatlas-img0000068", "xr-hand-fracatlas-img0000035", "xr-chest-commons-normal-pa")
SMOKE_CT = ("ct-totalseg-s1438-lowerlimb",)
PATHS = ("draft", "full", "mr", "xray")
BUDGET_S = {"draft": 60.0, "full": 300.0}  # latency targets: first draft under 1 min, full model under 5 min

CT_ARGS = {
    "draft": ["--profile", "standard", "--fast", "--tasks", "", "--no-moose"],
    "full": ["--profile", "skeletal"],
}
MR_ARGS = {
    "draft": ["--profile", "minimal", "--modality", "mr", "--fast", "--no-moose"],
    "full": ["--profile", "minimal", "--modality", "mr", "--no-moose"],
}
REPORT_KEYS = ("schema_version", "tool", "date", "mode", "device_requested", "device_resolved", "hardware",
               "budgets_s", "runs", "accuracy", "notes")
RUN_KEYS = ("case_id", "path", "variant", "status", "stages_s", "seg_models", "time_to_preview_s",
            "time_to_draft_s", "time_to_model_s", "peak_ram_mib", "peak_gpu_mem_mib", "cuda_max_mem_mib", "error")


# --------------------------------------------------------------------------------------------- hardware / device


def hardware() -> dict:
    from emgmirror.ctseg import hw
    return hw.describe()


def resolve(device: str) -> str:
    from emgmirror.ctseg.hw import resolve_device
    return resolve_device(device)


def host_label(info: dict, override: str | None = None) -> str:
    raw = override or info.get("host") or "unknown"
    return re.sub(r"[^A-Za-z0-9_.-]+", "-", raw).strip("-")[:40] or "unknown"


# --------------------------------------------------------------------------------------------- peak memory


def _children_rss_mib(root_pid: int) -> float:
    """RSS sum (MiB) of every descendant of ``root_pid`` (Linux /proc; psutil when available)."""
    try:
        import psutil
        p = psutil.Process(root_pid)
        return sum(c.memory_info().rss for c in p.children(recursive=True)) / 2 ** 20
    except ImportError:
        pass
    except Exception:
        return 0.0
    parent, rss = {}, {}
    for d in Path("/proc").glob("[0-9]*"):
        try:
            st = (d / "stat").read_text().rsplit(")", 1)[1].split()
            parent[int(d.name)] = int(st[1])
            rss[int(d.name)] = int(st[21]) * os.sysconf("SC_PAGE_SIZE")
        except (OSError, ValueError, IndexError):
            continue
    total, frontier = 0, {root_pid}
    while frontier:
        nxt = {p for p, pp in parent.items() if pp in frontier}
        total += sum(rss.get(p, 0) for p in nxt)
        frontier = nxt
    return total / 2 ** 20


def _gpu_used_mib() -> float | None:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "--query-gpu=memory.used", "--format=csv,noheader,nounits"], capture_output=True,
                             text=True, timeout=10, check=True).stdout
        return sum(float(x) for x in out.split())
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


class PeakSampler:
    """Context manager: samples child-process RSS and nvidia-smi GPU memory every ``interval`` seconds."""

    def __init__(self, interval: float = 0.5):
        self.interval, self.peak_ram, self.peak_gpu, self.gpu_base = interval, 0.0, None, None
        self._stop = threading.Event()

    def _loop(self):
        while not self._stop.is_set():
            self.sample()
            self._stop.wait(self.interval)

    def sample(self):
        self.peak_ram = max(self.peak_ram, _children_rss_mib(os.getpid()))
        g = _gpu_used_mib()
        if g is not None:
            self.peak_gpu = g if self.peak_gpu is None else max(self.peak_gpu, g)

    def __enter__(self):
        self.gpu_base = _gpu_used_mib()
        self._t = threading.Thread(target=self._loop, daemon=True)
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join(timeout=5)
        return False

    def result(self) -> dict:
        out = {"peak_ram_mib": round(self.peak_ram, 1), "peak_gpu_mem_mib": None}
        if self.peak_gpu is not None:
            out["peak_gpu_mem_mib"] = round(self.peak_gpu, 1)
            out["gpu_mem_before_mib"] = self.gpu_base
        return out


# --------------------------------------------------------------------------------------------- timing records


def new_run(case_id: str, path: str, variant: str) -> dict:
    return {"case_id": case_id, "path": path, "variant": variant, "status": "pending", "stages_s": {},
            "seg_models": [], "time_to_preview_s": None, "time_to_draft_s": None, "time_to_model_s": None,
            "peak_ram_mib": None, "peak_gpu_mem_mib": None, "cuda_max_mem_mib": None, "error": None}


class Timer:
    """``with Timer(rec, "segment"):`` stores wall seconds in ``rec["stages_s"]["segment"]``."""

    def __init__(self, rec: dict, stage: str):
        self.rec, self.stage = rec, stage

    def __enter__(self):
        self.t = time.perf_counter()
        return self

    def __exit__(self, *exc):
        self.rec["stages_s"][self.stage] = round(time.perf_counter() - self.t, 2)
        return False


MESH_STAGE_NAMES = {"load": "mesh_load", "surfacenets_all": "mesh_surface", "meshes_lods_qc": "mesh_decimate_repair_qc",
                    "export_meshes": "mesh_export"}


def seg_provenance(seg: Path) -> tuple[list[dict], dict, str | None]:
    """(per-model runs, engine stage seconds, resolved device) from ctseg's provenance.json."""
    try:
        prov = json.loads((seg / "provenance.json").read_text())
    except (OSError, ValueError):
        return [], {}, None
    models = []
    for m in prov.get("models", []):
        meta = m.get("meta") or {}
        models.append({"source": m.get("source"), "status": m.get("status"), "seconds": m.get("seconds"),
                       "device": meta.get("device"), "cuda_max_mem_mib": meta.get("cuda_max_mem_mib")})
    return models, prov.get("timings") or {}, prov.get("device_resolved")


def finish_run(rec: dict, path: str) -> dict:
    """Derived latencies: preview = intake + preview copy; draft / model = everything up to a viewable mesh."""
    s = rec["stages_s"]
    pre = s.get("intake", 0.0) + s.get("preview", 0.0)
    if "intake" in s:
        rec["time_to_preview_s"] = round(pre, 2)
    if "segment" in s and "mesh" in s:
        total = round(pre + s["segment"] + s["mesh"], 2)
        rec["time_to_draft_s" if rec["variant"] == "draft" else "time_to_model_s"] = total
    if path == "xray" and "intake" in s:
        rec["time_to_model_s"] = round(pre + s.get("result", 0.0), 2)
    mem = [m["cuda_max_mem_mib"] for m in rec["seg_models"] if m.get("cuda_max_mem_mib") is not None]
    rec["cuda_max_mem_mib"] = max(mem) if mem else None
    return rec


# --------------------------------------------------------------------------------------------- pipeline steps


def _env(device: str) -> dict:
    e = dict(os.environ)
    e["PYTHONPATH"] = str(ROOT / "src") + (os.pathsep + e["PYTHONPATH"] if e.get("PYTHONPATH") else "")
    if device == "cpu":
        e["CUDA_VISIBLE_DEVICES"] = ""
    return e


def intake_and_preview(rec: dict, src: Path, job: Path, hint: str | None) -> Path:
    """The app's upload conversion and its first viewable preview copy (volume render)."""
    from emgmirror.ctapp.intake import normalize_upload
    job.mkdir(parents=True, exist_ok=True)
    up = job / ("upload" + "".join(src.suffixes[-2:] if src.name.endswith(".nii.gz") else src.suffixes[-1:]))
    if not up.exists():
        shutil.copy2(src, up)
    out = job / "ct.nii.gz"
    with Timer(rec, "intake"):
        try:
            normalize_upload(up, job, out, max_expanded_bytes=6 * 1500 * 2 ** 20, modality_hint=hint)
        except ValueError as e:
            if hint in ("CR", "DX", "XR") or not up.name.endswith(".nii.gz"):
                raise
            # TotalSegmentator dataset headers have slightly non-orthonormal direction cosines: ITK (and so the
            # app intake) refuses them; ctseg repairs them (polar decomposition). Repair, then run the intake again.
            import SimpleITK as sitk
            from emgmirror.ctseg.inputs import _load_nifti_repaired
            img, _ = _load_nifti_repaired(up, 10 ** 10, 10 ** 10)
            fixed = job / "upload_repaired.nii.gz"
            sitk.WriteImage(img, str(fixed), True)
            normalize_upload(fixed, job, out, max_expanded_bytes=6 * 1500 * 2 ** 20, modality_hint=hint)
            rec["intake_note"] = ("app intake refused the input (" + str(e).split(":")[0][:80] + "); header "
                                  "direction repaired with ctseg.inputs, intake re-run; both counted in intake")
    if hint in ("CR", "DX", "XR"):
        return out
    from emgmirror.ctapp import server
    (job / "result").mkdir(exist_ok=True)
    with Timer(rec, "preview"):
        server._render_volume(out, job / "result" / "ct_render.nii.gz")
    return out


def seg_and_mesh(rec: dict, image: Path, out: Path, args: list[str], device: str, bones_only: bool,
                 sampler_interval: float = 0.5) -> dict:
    """``ctseg run`` then ``ctmesh``, timed; writes ``timing.json`` in eval_bone_accuracy's layout."""
    import eval_bone_accuracy as ev
    seg, mesh = out / "seg", out / "mesh"
    seg.mkdir(parents=True, exist_ok=True)
    with PeakSampler(sampler_interval) as ps:
        with Timer(rec, "segment"), open(out / "seg.log", "w") as log:
            r = subprocess.run([sys.executable, "-m", "emgmirror.ctseg", "run", "--input", str(image), "--out",
                                str(seg), *args, "--device", device], env=_env(device), stdout=log,
                               stderr=subprocess.STDOUT, check=False)
        if r.returncode != 0:
            raise RuntimeError(f"ctseg exit {r.returncode}; see {out / 'seg.log'}")
        rec["seg_models"], eng, rec["device_resolved"] = seg_provenance(seg)
        for k, v in eng.items():
            rec["stages_s"][f"seg_{k}"] = v
        lj = json.loads((seg / "labels.json").read_text())
        ids = [lab["id"] for lab in lj["labels"] if not bones_only or ev.is_bone(lab["name"])]
        cmd = [sys.executable, "-m", "emgmirror.ctmesh", str(seg / "labels.nii.gz"), str(mesh), "--no-dicom-seg"]
        if bones_only:
            cmd += ["--ids", *map(str, ids)]
        with Timer(rec, "mesh"), open(out / "mesh.log", "w") as mlog:
            r = subprocess.run(cmd, env=_env(device), stdout=mlog, stderr=subprocess.STDOUT, check=False)
    rec.update(ps.result())
    rec["mesh_exit"] = r.returncode  # 1 = some structure failed the QC gate (still a result)
    try:
        ms = json.loads((mesh / "run_log.json").read_text())["timings_s"]
        for k, name in MESH_STAGE_NAMES.items():
            if k in ms:
                rec["stages_s"][name] = round(ms[k], 2)
    except (OSError, ValueError, KeyError):
        pass
    timing = {"segment_s": rec["stages_s"]["segment"], "mesh_s": rec["stages_s"]["mesh"], "mesh_exit": r.returncode,
              "device": device, "seg_model_runs": ev._model_runs(seg)}
    (out / "timing.json").write_text(json.dumps(timing, indent=1, default=float))
    return rec


def fetch_registry_case(case_id: str, dest: Path) -> Path:
    if not dest.exists() or not any(dest.iterdir()):
        dest.mkdir(parents=True, exist_ok=True)
        subprocess.run([sys.executable, str(HERE / "fetch_test_data.py"), case_id, str(dest)], check=True,
                       env=_env("auto"))
    files = [p for p in dest.rglob("*") if p.is_file() and not p.name.endswith((".json", ".txt", ".md"))]
    if not files:
        raise RuntimeError(f"no image fetched for {case_id} in {dest}")
    return max(files, key=lambda p: p.stat().st_size)


# --------------------------------------------------------------------------------------------- accuracy check


def load_reference(path: Path) -> dict:
    """{(subject, variant): {bone: dice}} from an eval_bone_accuracy report JSON."""
    try:
        doc = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return {(c["subject"], c["variant"]): {b: v["dice"] for b, v in c["bones"].items()} for c in doc.get("cases", [])}


def compare_dice(ours: dict, ref: dict, tol: float = 0.01) -> dict:
    """Per-bone Dice difference of this run against the CPU reference. ``flagged``: |diff| > tol, or a bone present
    on one side only."""
    rows, flagged = [], []
    for bone in sorted(set(ours) | set(ref)):
        a, b = ours.get(bone), ref.get(bone)
        diff = None if a is None or b is None else round(a - b, 4)
        row = {"bone": bone, "dice": a, "dice_cpu_ref": b, "diff": diff}
        rows.append(row)
        if diff is None or abs(diff) > tol:
            flagged.append(row)
    diffs = [abs(r["diff"]) for r in rows if r["diff"] is not None]
    return {"n": len(rows), "max_abs_diff": max(diffs) if diffs else None, "flagged": flagged, "rows": rows,
            "within_tolerance": not flagged}


def accuracy_check(scratch: Path, done: list[tuple[str, str]], ref_path: Path, tol: float) -> dict:
    import eval_bone_accuracy as ev
    ref = load_reference(ref_path)
    out = {"reference": str(ref_path.relative_to(ROOT)) if ref_path.is_relative_to(ROOT) else str(ref_path),
           "tolerance_dice": tol, "cases": [], "flagged_total": 0}
    for case, variant in done:
        subj = ev.resolve_case(case)["subject"]
        try:
            res = ev.score_case(scratch, case, variant, with_mesh=False)
        except Exception as e:  # noqa: BLE001 - recorded, never fatal for the timing report
            out["cases"].append({"case_id": case, "variant": variant, "error": f"{type(e).__name__}: {e}"})
            continue
        ours = {b: v["dice"] for b, v in res["bones"].items()}
        r = ref.get((subj, variant))
        entry = {"case_id": case, "subject": subj, "variant": variant, "n_bones": len(ours),
                 "median_dice": round(sorted(ours.values())[len(ours) // 2], 4) if ours else None}
        if r is None:
            entry["comparison"] = None
            entry["note"] = "no CPU reference for this case/variant"
        else:
            cmp = compare_dice(ours, r, tol)
            entry["comparison"] = {k: v for k, v in cmp.items() if k != "rows"}
            entry["rows"] = cmp["rows"]
            out["flagged_total"] += len(cmp["flagged"])
        out["cases"].append(entry)
    return out


# --------------------------------------------------------------------------------------------- plan / run


def plan(a) -> list[tuple[str, str, str]]:
    """[(case_id, path, variant)] in run order."""
    if a.cpu_smoke:
        return [(c, "draft", "draft") for c in SMOKE_CT] + [(XRAY_CASES[0], "xray", "xray")]
    ct = a.cases or list(CT_CASES)
    steps = []
    for p in a.paths:
        if p in ("draft", "full"):
            steps += [(c, p, p) for c in ct]
        elif p == "mr":
            steps += [(MR_CASE, "mr", "draft"), (MR_CASE, "mr", "full")]
        elif p == "xray":
            steps += [(c, "xray", "xray") for c in XRAY_CASES]
    return steps


def run_step(a, scratch: Path, case: str, path: str, variant: str, device: str) -> dict:
    import eval_bone_accuracy as ev
    rec = new_run(case, path, variant)
    try:
        if path in ("draft", "full"):
            subj = ev.resolve_case(case)["subject"]
            d = ev.case_dir(scratch, subj)
            t = time.perf_counter()
            if not (d / "ct.nii.gz").exists():
                ev.fetch(scratch, [case])
            rec["fetch_s"] = round(time.perf_counter() - t, 1)
            out = d / variant
            ct = intake_and_preview(rec, d / "ct.nii.gz", out / "job", "CT")
            seg_and_mesh(rec, ct, out, CT_ARGS[variant], device, bones_only=True)
        elif path == "mr":
            t = time.perf_counter()
            src = fetch_registry_case(case, scratch / "inputs" / case)
            rec["fetch_s"] = round(time.perf_counter() - t, 1)
            out = scratch / "mr" / variant
            img = intake_and_preview(rec, src, out / "job", "MR")
            seg_and_mesh(rec, img, out, MR_ARGS[variant], device, bones_only=False)
        else:
            t = time.perf_counter()
            src = fetch_registry_case(case, scratch / "inputs" / case)
            rec["fetch_s"] = round(time.perf_counter() - t, 1)
            job = scratch / "xray" / case
            if job.exists():
                shutil.rmtree(job)
            intake_and_preview(rec, src, job, "XR")
            from emgmirror.ctapp.modality import write_xray_result
            with Timer(rec, "result"):
                write_xray_result(case, job)
        rec["status"] = "ok"
    except Exception as e:  # noqa: BLE001 - one failing case must not lose the others' numbers
        rec["status"], rec["error"] = "failed", f"{type(e).__name__}: {e}"
    finish_run(rec, path)
    print(f"[bench] {case} {path}/{variant}: {rec['status']} {json.dumps(rec['stages_s'])}", flush=True)
    return rec


def build_report(a, hw_info: dict, device: str, runs: list[dict], accuracy: dict | None, mode: str) -> dict:
    notes = [
        "Research use, not for diagnosis or surgical planning.",
        "time_to_preview = intake/convert + preview copy; time_to_draft / time_to_model = preview + segmentation + "
        "meshing, run back to back as in the app (the app's draft meshes a 3 mm grid; this harness meshes the "
        "native grid, so its draft meshing is an upper bound).",
        "peak_gpu_mem_mib = nvidia-smi memory.used (all processes, includes the CUDA context) sampled every 0.5 s; "
        "cuda_max_mem_mib = torch.cuda.max_memory_allocated inside ctseg, max over models (tensors only).",
        "peak_ram_mib = RSS sum of the benchmark's child processes, sampled every 0.5 s.",
        "Model weights must be downloaded before timing (first use downloads them; that time is not a pipeline stage).",
    ]
    return {"schema_version": SCHEMA_VERSION, "tool": "scripts/bench_pipeline.py", "date": date.today().isoformat(),
            "mode": mode, "device_requested": a.device, "device_resolved": device, "hardware": hw_info,
            "budgets_s": BUDGET_S, "runs": runs, "accuracy": accuracy, "notes": notes}


def validate_report(doc: dict) -> list[str]:
    """Schema problems (empty list = valid)."""
    errs = [f"missing key {k}" for k in REPORT_KEYS if k not in doc]
    if doc.get("schema_version") != SCHEMA_VERSION:
        errs.append("schema_version mismatch")
    for i, r in enumerate(doc.get("runs") or []):
        errs += [f"runs[{i}] missing {k}" for k in RUN_KEYS if k not in r]
        if r.get("path") not in PATHS:
            errs.append(f"runs[{i}] bad path {r.get('path')}")
        if r.get("status") not in ("ok", "failed", "planned", "pending"):
            errs.append(f"runs[{i}] bad status {r.get('status')}")
        for k, v in (r.get("stages_s") or {}).items():
            if not isinstance(v, (int, float)):
                errs.append(f"runs[{i}].stages_s.{k} not a number")
    for k in ("gpus", "cpu_count", "torch", "resolved_device"):
        if k not in (doc.get("hardware") or {}):
            errs.append(f"hardware missing {k}")
    return errs


def _n(x, nd=1):
    return "-" if x is None else f"{x:.{nd}f}"


def render_md(doc: dict) -> str:
    h = doc["hardware"]
    gpu = "; ".join(f"{g['name']} ({g.get('memory_total_mib')} MiB, driver {g.get('driver')})" for g in h["gpus"]) or "none"
    L = [f"# Pipeline benchmark: {h.get('host_label') or h.get('host')} ({doc['date']}, mode {doc['mode']})", "",
         "Generated by `scripts/bench_pipeline.py` (ANN-91). Research use, not for diagnosis or surgical planning.", "",
         f"* Device requested `{doc['device_requested']}`, resolved `{doc['device_resolved']}`",
         f"* GPU: {gpu}; CUDA (torch build) {h.get('torch_cuda')}; torch {h.get('torch')}; cuDNN {h.get('cudnn')}",
         f"* CPU: {h.get('cpu_model')}, {h.get('cpu_count')} logical CPUs, {h.get('ram_gb')} GB RAM",
         f"* Budgets: draft < {doc['budgets_s']['draft']:.0f} s, full < {doc['budgets_s']['full']:.0f} s", "",
         "## Latency (wall seconds)", "",
         "| case | path | variant | status | intake | preview | segment | mesh | to preview | to draft | to model | "
         "within budget | peak RAM MiB | peak GPU MiB (smi) | CUDA alloc MiB |",
         "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in doc["runs"]:
        s = r["stages_s"]
        end = r["time_to_draft_s"] if r["variant"] == "draft" else r["time_to_model_s"]
        bud = doc["budgets_s"].get(r["variant"])
        ok = "-" if bud is None or end is None else ("yes" if end <= bud else "no")
        L.append(f"| {r['case_id']} | {r['path']} | {r['variant']} | {r['status']} | {_n(s.get('intake'))} | "
                 f"{_n(s.get('preview'))} | {_n(s.get('segment'))} | {_n(s.get('mesh'))} | {_n(r['time_to_preview_s'])} | "
                 f"{_n(r['time_to_draft_s'])} | {_n(r['time_to_model_s'])} | {ok} | {_n(r['peak_ram_mib'], 0)} | "
                 f"{_n(r['peak_gpu_mem_mib'], 0)} | {_n(r['cuda_max_mem_mib'], 0)} |")
    L += ["", "## Segmentation per model and meshing stages", "",
          "| case | variant | models (s) | engine: input / models / fusion / QC | mesh: load / surface / decimate+repair+QC / export |",
          "|---|---|---|---|---|"]
    for r in doc["runs"]:
        if not r["seg_models"] and "segment" not in r["stages_s"]:
            continue
        s = r["stages_s"]
        models = "; ".join(f"{m['source']} {_n(m['seconds'])}" + (f" ({_n(m['cuda_max_mem_mib'], 0)} MiB)"
                           if m.get("cuda_max_mem_mib") else "") for m in r["seg_models"])
        eng = " / ".join(_n(s.get(f"seg_{k}"), 2) for k in ("input_s", "models_s", "fusion_s", "qc_s"))
        msh = " / ".join(_n(s.get(k), 2) for k in ("mesh_load", "mesh_surface", "mesh_decimate_repair_qc", "mesh_export"))
        L.append(f"| {r['case_id']} | {r['variant']} | {models} | {eng} | {msh} |")
    notes = [r for r in doc["runs"] if r.get("intake_note")]
    if notes:
        L += ["", "Intake notes:", ""] + [f"* {r['case_id']} {r['variant']}: {r['intake_note']}" for r in notes]
    failed = [r for r in doc["runs"] if r["status"] == "failed"]
    if failed:
        L += ["", "## Failures", ""] + [f"* {r['case_id']} {r['variant']}: {r['error']}" for r in failed]
    acc = doc.get("accuracy")
    if acc:
        L += ["", f"## Accuracy vs CPU reference (`{acc['reference']}`, Dice tolerance {acc['tolerance_dice']})", "",
              "| case | variant | bones | median Dice | max abs Dice diff vs CPU | flagged (> tol or missing) |",
              "|---|---|---|---|---|---|"]
        for c in acc["cases"]:
            if "error" in c:
                L.append(f"| {c['case_id']} | {c['variant']} | - | - | - | error: {c['error']} |")
                continue
            cmp = c.get("comparison")
            fl = "-" if not cmp else (", ".join(f"{f['bone']} ({f['diff']})" for f in cmp["flagged"]) or "none")
            L.append(f"| {c['case_id']} | {c['variant']} | {c['n_bones']} | {_n(c['median_dice'], 3)} | "
                     f"{_n(cmp['max_abs_diff'], 4) if cmp else 'no reference'} | {fl} |")
        L += ["", f"Flagged bones in total: **{acc['flagged_total']}**."]
    L += ["", "## Notes", ""] + [f"* {n}" for n in doc["notes"]]
    return "\n".join(L) + "\n"


def write_outputs(doc: dict, out_dir: Path, host: str) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = f"bench_{host}_{doc['date']}"
    j, m = out_dir / f"{stem}.json", out_dir / f"{stem}.md"
    j.write_text(json.dumps(doc, indent=1, default=float) + "\n")
    m.write_text(render_md(doc))
    return j, m


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scratch", type=Path, default=Path(os.environ.get("BENCH_SCRATCH", "/tmp/emgmirror_bench")),
                    help="data + outputs (never commit); reused between runs")
    ap.add_argument("--device", choices=("auto", "cpu", "gpu"), default="auto")
    ap.add_argument("--paths", nargs="+", choices=PATHS, default=list(PATHS))
    ap.add_argument("--cases", nargs="+", help=f"CT cases (default: {' '.join(CT_CASES)})")
    ap.add_argument("--cpu-smoke", action="store_true", help="knee draft + one X-ray on CPU (end-to-end check)")
    ap.add_argument("--dry-run", action="store_true", help="print the plan and hardware; no network, no models")
    ap.add_argument("--no-accuracy", action="store_true", help="skip the eval_bone_accuracy scoring step")
    ap.add_argument("--reference", type=Path, default=CPU_REFERENCE, help="CPU accuracy JSON to compare against")
    ap.add_argument("--dice-tol", type=float, default=0.01)
    ap.add_argument("--out-dir", type=Path, default=RESULTS)
    ap.add_argument("--host-label", help="name used in the output file (default: hostname)")
    return ap.parse_args(argv)


def main(argv=None) -> int:
    a = parse_args(argv)
    if a.cpu_smoke:
        a.device = "cpu"
    hw_info = hardware()
    device = resolve(a.device)
    steps = plan(a)
    host = host_label(hw_info, a.host_label)
    hw_info["host_label"] = host
    mode = "dry-run" if a.dry_run else ("cpu-smoke" if a.cpu_smoke else "full")
    print(f"[bench] host {host}, device {a.device} -> {device}, gpus {hw_info['gpus'] or 'none'}, "
          f"{len(steps)} steps", flush=True)
    if a.dry_run:
        runs = []
        for c, p, v in steps:
            r = new_run(c, p, v)
            r["status"] = "planned"
            runs.append(r)
            print(f"[bench] plan: {c} {p}/{v}", flush=True)
        doc = build_report(a, hw_info, device, runs, None, mode)
        assert not validate_report(doc), validate_report(doc)
        print(json.dumps({"hardware": hw_info, "device": device}, indent=1))
        return 0
    a.scratch.mkdir(parents=True, exist_ok=True)
    runs = [run_step(a, a.scratch, c, p, v, device) for c, p, v in steps]
    done = [(r["case_id"], r["variant"]) for r in runs if r["status"] == "ok" and r["path"] in ("draft", "full")]
    acc = None if a.no_accuracy else accuracy_check(a.scratch, done, a.reference, a.dice_tol)
    doc = build_report(a, hw_info, device, runs, acc, mode)
    errs = validate_report(doc)
    if errs:
        print("[bench] report schema problems: " + "; ".join(errs), file=sys.stderr)
    j, m = write_outputs(doc, a.out_dir, host)
    print(f"[bench] wrote {j} and {m}", flush=True)
    if any(r["status"] == "failed" for r in runs):
        return 2
    return 3 if acc and acc["flagged_total"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
