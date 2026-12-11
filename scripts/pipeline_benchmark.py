"""Measure the real CT app pipeline on public TotalSegmentator CTs.

Fetch inputs (CC BY 4.0) with ``scripts/ctmesh_fetch_totalseg.py --with-ct``. This
benchmark runs ``server._process`` in an isolated temporary data directory and
writes metrics only; input scans and model weights are never copied into Git.

    python scripts/pipeline_benchmark.py DATA_DIR --subjects s1152 s0035 \
        --report docs/ct_platform/results/pipeline_benchmark.json

Research use, not for diagnosis or surgical planning.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DEFAULT_SUBJECTS = ("s0024", "s1152", "s0035")
WORKER = r'''import json, os, sys, time
from pathlib import Path
import emgmirror.ctapp.server as server

job = sys.argv[1]
events = Path(os.environ["CTAPP_BENCHMARK_EVENTS"])

def event(action, stage):
    with events.open("a", encoding="utf-8") as f:
        f.write(json.dumps({"action": action, "stage": stage, "time": time.perf_counter()}) + "\n")

def timed(stage, fn):
    def wrapped(*args, **kwargs):
        event("start", stage)
        try:
            return fn(*args, **kwargs)
        finally:
            event("end", stage)
    return wrapped

server._to_nifti = timed("intake", server._to_nifti)
server._write_preview = timed("preview", server._write_preview)
run = server._run
def timed_run(command, job, directory, **kwargs):
    stage = "segmentation" if "emgmirror.ctseg" in command else "meshing"
    return timed(stage, run)(command, job, directory, **kwargs)
server._run = timed_run
event("start", "total")
try:
    server._process(job)
finally:
    event("end", "total")
'''


class StageTracker:
    """Accumulate measured stage durations from the worker's event stream."""

    def __init__(self) -> None:
        self.active: str | None = None
        self.started: dict[str, float] = {}
        self.metrics: dict[str, dict[str, float | int]] = {}

    def apply(self, event: dict) -> None:
        stage = str(event["stage"])
        stamp = float(event["time"])
        row = self.metrics.setdefault(stage, {"wall_time_s": 0.0, "peak_rss_bytes": 0})
        if event["action"] == "start":
            self.active = stage
            self.started[stage] = stamp
        elif event["action"] == "end":
            start = self.started.pop(stage, None)
            if start is not None:
                row["wall_time_s"] = float(row["wall_time_s"]) + max(0.0, stamp - start)
            if self.active == stage:
                self.active = None

    def sample_rss(self, rss_bytes: int) -> None:
        if self.active is not None:
            row = self.metrics.setdefault(self.active, {"wall_time_s": 0.0, "peak_rss_bytes": 0})
            row["peak_rss_bytes"] = max(int(row["peak_rss_bytes"]), rss_bytes)


def _drain_events(path: Path, offset: int, tracker: StageTracker) -> int:
    if not path.exists():
        return offset
    with path.open("r", encoding="utf-8") as f:
        f.seek(offset)
        for line in f:
            try:
                tracker.apply(json.loads(line))
            except (ValueError, KeyError, TypeError):
                continue
        return f.tell()


def _tree_rss(process) -> int:
    import psutil

    try:
        parent = psutil.Process(process.pid)
        procs = [parent, *parent.children(recursive=True)]
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        return 0
    total = 0
    for proc in procs:
        try:
            total += proc.memory_info().rss
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    return total


def monitor(command: list[str], env: dict[str, str], events: Path, timeout_s: float,
            sample_interval_s: float = 0.2) -> tuple[int, float, int, StageTracker]:
    try:
        import psutil  # noqa: F401
    except ImportError as exc:
        raise RuntimeError("psutil is required; install the project dev dependencies") from exc

    tracker = StageTracker()
    offset = 0
    start = time.perf_counter()
    peak_rss = 0
    proc = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        while proc.poll() is None:
            offset = _drain_events(events, offset, tracker)
            rss = _tree_rss(proc)
            peak_rss = max(peak_rss, rss)
            tracker.sample_rss(rss)
            if time.perf_counter() - start > timeout_s:
                raise TimeoutError(f"pipeline exceeded timeout of {timeout_s:g} seconds")
            time.sleep(sample_interval_s)
        offset = _drain_events(events, offset, tracker)
    except Exception:
        _kill_tree(proc)
        raise
    return proc.returncode, time.perf_counter() - start, peak_rss, tracker


def _kill_tree(proc) -> None:
    try:
        import psutil
        parent = psutil.Process(proc.pid)
        for child in parent.children(recursive=True):
            try:
                child.kill()
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        parent.kill()
    except (ImportError, ProcessLookupError, OSError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _software() -> dict:
    import torch

    return {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "processor": platform.processor() or platform.machine(),
        "cpu_count": os.cpu_count(),
        "torch": torch.__version__,
        "cuda_available": torch.cuda.is_available(),
    }


def run_subject(data_dir: Path, subject: str, device: str, profile: str,
                timeout_s: float) -> dict:
    source = data_dir / subject / "ct.nii.gz"
    if not source.is_file():
        raise FileNotFoundError(f"missing public CT input for {subject}: expected <DATA_DIR>/{subject}/ct.nii.gz")
    meta = data_dir / "meta.csv"
    if not meta.is_file():
        raise FileNotFoundError("missing TotalSegmentator public dataset metadata: expected <DATA_DIR>/meta.csv")
    with meta.open("r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f, delimiter=";"))
    if not rows or "image_id" not in rows[0]:
        raise ValueError("invalid TotalSegmentator metadata: expected an image_id column")
    if subject not in {row.get("image_id") for row in rows}:
        raise ValueError(f"subject {subject} is not listed in TotalSegmentator metadata")
    job = "a" * 24
    with tempfile.TemporaryDirectory(prefix="ct3d-pipeline-bench-") as temp:
        root = Path(temp)
        job_dir = root / "jobs" / job
        job_dir.mkdir(parents=True)
        shutil.copyfile(source, job_dir / "upload.nii.gz")
        (job_dir / "status.json").write_text(json.dumps({
            "state": "queued", "step": "received", "parts": 1,
            "size": source.stat().st_size, "modality_hint": "CT",
        }), encoding="utf-8")
        events = root / "stage-events.jsonl"
        env = os.environ.copy()
        env.update({
            "CTAPP_DATA": str(root),
            "CTAPP_DEVICE": device,
            "CTAPP_SEGMENTATION_PROFILE": profile,
            "CTAPP_ENABLE_MOOSE": "1",
            # measure the full-quality pass only; the ANN-73 CPU draft would add to the segmentation/meshing stages
            "CTAPP_DRAFT": "0",
            "CTAPP_BENCHMARK_EVENTS": str(events),
        })
        for key in tuple(env):
            upper = key.upper()
            if any(marker in upper for marker in ("TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "API_KEY")):
                env.pop(key, None)
        code, elapsed, peak_rss, tracker = monitor(
            [sys.executable, "-c", WORKER, job], env, events, timeout_s)
        status_path = job_dir / "status.json"
        status = json.loads(status_path.read_text(encoding="utf-8")) if status_path.exists() else {}
        if code != 0 or status.get("state") != "done":
            # Keep error reporting to the app's classified error and never dump subprocess logs.
            error_class = status.get("error_class", "unknown")
            raise RuntimeError(f"pipeline failed for {subject}: exit={code}, error_class={error_class}")
        manifest_path = job_dir / "result" / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        model_runs = manifest.get("processing", {}).get("model_runs", [])
        unavailable = [run.get("source", "unknown") for run in model_runs if run.get("status") == "unavailable"]
        peripheral = next((run.get("status") for run in model_runs
                           if run.get("source") == "moose:clin_ct_peripheral_bones"), None)
        stages = {k: v for k, v in tracker.metrics.items() if k != "total"}
        return {
            "subject": subject,
            "dataset": "TotalSegmentator dataset v3.0.0 (Zenodo 6802613)",
            "license": "CC BY 4.0",
            "input_file": "ct.nii.gz",
            "device": device,
            "profile": profile,
            "state": status.get("state"),
            "moose_peripheral_bones_status": peripheral or "not_reported",
            "unavailable_skeletal_tasks": unavailable,
            "total_wall_time_s": elapsed,
            "process_tree_peak_rss_bytes": peak_rss,
            "rss_sampling_interval_s": 0.2,
            "rss_scope": "worker process and descendants, sampled with psutil",
            "stages": stages,
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("data_dir", type=Path, help="subjects directory created by ctmesh_fetch_totalseg.py")
    parser.add_argument("--subjects", nargs="+", default=list(DEFAULT_SUBJECTS))
    parser.add_argument("--device", choices=("cpu", "gpu"), default="cpu")
    parser.add_argument("--profile", choices=("skeletal", "standard"), default="skeletal")
    parser.add_argument("--timeout", type=float, default=7200)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args(argv)
    report = {
        "schema_version": 1,
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "disclaimer": "Research use; not for diagnosis or surgical planning.",
        "software": _software(),
        "subjects": [],
    }
    for subject in args.subjects:
        report["subjects"].append(run_subject(args.data_dir, subject, args.device,
                                              args.profile, args.timeout))
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"wrote benchmark metrics for {len(report['subjects'])} subject(s) to {args.report}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
