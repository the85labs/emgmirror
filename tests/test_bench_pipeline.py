"""Network-free tests for the ANN-91 benchmark harness and ctseg device selection."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
_spec = importlib.util.spec_from_file_location("bench_pipeline", ROOT / "scripts" / "bench_pipeline.py")
bench = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bench)

from emgmirror.ctseg import hw  # noqa: E402
from emgmirror.ctseg.config import SegConfig  # noqa: E402


def _fake_torch(cuda: bool):
    return SimpleNamespace(__version__="9.9", version=SimpleNamespace(cuda="12.8" if cuda else None),
                           cuda=SimpleNamespace(is_available=lambda: cuda))


# ------------------------------------------------------------------ device detection


@pytest.mark.parametrize("cuda,expected", [(True, "gpu"), (False, "cpu")])
def test_auto_picks_cuda_when_available(monkeypatch, cuda, expected):
    monkeypatch.delenv("CUDA_VISIBLE_DEVICES", raising=False)
    monkeypatch.setattr(hw, "_torch", lambda: _fake_torch(cuda))
    assert hw.resolve_device("auto") == expected
    assert hw.resolve_device(None) == expected


def test_auto_falls_back_to_cpu_without_torch(monkeypatch):
    monkeypatch.setattr(hw, "_torch", lambda: None)
    assert hw.resolve_device("auto") == "cpu"


def test_cuda_hidden_means_cpu(monkeypatch):
    monkeypatch.setattr(hw, "_torch", lambda: _fake_torch(True))
    monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "")
    assert hw.resolve_device("auto") == "cpu"


def test_explicit_device_passes_through(monkeypatch):
    monkeypatch.setattr(hw, "_torch", lambda: _fake_torch(False))
    assert hw.resolve_device("gpu") == "gpu" and hw.resolve_device("cuda") == "gpu"
    assert hw.resolve_device("cpu") == "cpu" and hw.resolve_device("mps") == "mps"
    with pytest.raises(ValueError):
        hw.resolve_device("tpu")


def test_segconfig_default_device():
    assert SegConfig().device == "auto"  # research: CUDA when available
    assert SegConfig(build="device").device == "cpu"  # device build stays on CPU unless asked
    assert SegConfig(device="gpu").device == "gpu"
    with pytest.raises(ValueError):
        SegConfig(device="cuda0")


def test_describe_has_report_fields(monkeypatch):
    monkeypatch.setattr(hw, "_torch", lambda: None)
    monkeypatch.setattr(hw, "_nvidia_smi", lambda: [{"name": "NVIDIA T4", "driver": "580", "memory_total_mib": 15360}])
    d = hw.describe()
    for k in ("gpus", "cpu_count", "ram_gb", "torch", "torch_cuda", "resolved_device", "host"):
        assert k in d
    assert d["gpus"][0]["name"] == "NVIDIA T4" and d["resolved_device"] == "cpu"


def test_eval_script_device_not_hard_coded():
    import eval_bone_accuracy as ev
    for args in ev.VARIANT_ARGS.values():
        assert "--device" not in args


# ------------------------------------------------------------------ timing records


def test_timer_and_derived_latencies():
    r = bench.new_run("s1438", "draft", "draft")
    with bench.Timer(r, "intake"):
        pass
    r["stages_s"].update({"intake": 1.0, "preview": 0.5, "segment": 40.0, "mesh": 3.0})
    r["seg_models"] = [{"source": "totalsegmentator:total", "seconds": 30, "cuda_max_mem_mib": 4000.0},
                       {"source": "totalsegmentator:body", "seconds": 10, "cuda_max_mem_mib": None}]
    bench.finish_run(r, "draft")
    assert r["time_to_preview_s"] == 1.5 and r["time_to_draft_s"] == 44.5 and r["time_to_model_s"] is None
    assert r["cuda_max_mem_mib"] == 4000.0
    f = bench.finish_run({**bench.new_run("s1", "full", "full"), "stages_s": {"intake": 1, "segment": 9, "mesh": 2}},
                         "full")
    assert f["time_to_model_s"] == 12 and f["time_to_draft_s"] is None


def test_seg_provenance_reads_models_and_device(tmp_path):
    (tmp_path / "provenance.json").write_text(json.dumps({
        "device_resolved": "gpu", "timings": {"models_s": 5.0},
        "models": [{"source": "moose:clin_ct_peripheral_bones", "status": "ok", "seconds": 3.2,
                    "meta": {"device": "cuda", "cuda_max_mem_mib": 2100.5}}]}))
    models, eng, dev = bench.seg_provenance(tmp_path)
    assert dev == "gpu" and eng == {"models_s": 5.0}
    assert models[0]["cuda_max_mem_mib"] == 2100.5 and models[0]["device"] == "cuda"
    assert bench.seg_provenance(tmp_path / "missing") == ([], {}, None)


def test_peak_sampler_runs_without_gpu(monkeypatch):
    monkeypatch.setattr(bench, "_gpu_used_mib", lambda: None)
    with bench.PeakSampler(0.01) as ps:
        pass
    res = ps.result()
    assert res["peak_gpu_mem_mib"] is None and res["peak_ram_mib"] >= 0


# ------------------------------------------------------------------ accuracy comparison


def test_compare_dice_flags_over_tolerance():
    ours = {"femur_right": 0.950, "hip_left": 0.930, "sacrum": 0.80}
    ref = {"femur_right": 0.948, "hip_left": 0.910, "patella_right": 0.7}
    c = bench.compare_dice(ours, ref, 0.01)
    flagged = {f["bone"] for f in c["flagged"]}
    assert flagged == {"hip_left", "sacrum", "patella_right"}  # 0.02 diff, and bones on one side only
    assert c["max_abs_diff"] == pytest.approx(0.02) and not c["within_tolerance"]
    assert bench.compare_dice({"a": 0.9}, {"a": 0.905})["within_tolerance"]


def test_reference_loads_committed_cpu_results():
    ref = bench.load_reference(bench.CPU_REFERENCE)
    assert ref[("s1438", "draft")]["femur_right"] == pytest.approx(0.932, abs=1e-3)
    assert ("s1357", "full") in ref


# ------------------------------------------------------------------ plan and report schema


def test_plan_covers_all_paths_and_smoke():
    a = bench.parse_args([])
    steps = bench.plan(a)
    cases = {c for c, p, _ in steps if p in ("draft", "full")}
    assert {"s1357", "s1053", "ct-totalseg-s1438-lowerlimb", "ct-totalseg-s1369-wholebody"} <= cases
    assert {p for _, p, _ in steps} == set(bench.PATHS)
    assert (bench.MR_CASE, "mr", "full") in steps
    smoke = bench.plan(bench.parse_args(["--cpu-smoke"]))
    assert smoke[0] == ("ct-totalseg-s1438-lowerlimb", "draft", "draft") and smoke[-1][1] == "xray"


def _doc():
    a = bench.parse_args(["--device", "auto"])
    hw_info = {"host": "box", "gpus": [], "cpu_count": 4, "torch": None, "torch_cuda": None, "cudnn": None,
               "resolved_device": "cpu", "cpu_model": "x", "ram_gb": 8}
    r = bench.new_run("s1438", "draft", "draft")
    r.update(status="ok", stages_s={"intake": 1.0, "segment": 30.0, "mesh": 2.0, "seg_models_s": 25.0},
             seg_models=[{"source": "totalsegmentator:total", "seconds": 25.0, "cuda_max_mem_mib": None}])
    bench.finish_run(r, "draft")
    acc = {"reference": "x.json", "tolerance_dice": 0.01, "flagged_total": 0,
           "cases": [{"case_id": "s1438", "variant": "draft", "n_bones": 1, "median_dice": 0.93,
                      "comparison": {"n": 1, "max_abs_diff": 0.001, "flagged": [], "within_tolerance": True}}]}
    return bench.build_report(a, hw_info, "cpu", [r], acc, "cpu-smoke")


def test_report_schema_valid_and_detects_problems():
    doc = _doc()
    assert bench.validate_report(doc) == []
    bad = json.loads(json.dumps(doc))
    del bad["hardware"]["gpus"]
    bad["runs"][0]["stages_s"]["segment"] = "slow"
    bad["runs"][0]["path"] = "pet"
    errs = bench.validate_report(bad)
    assert any("gpus" in e for e in errs) and any("not a number" in e for e in errs) and any("bad path" in e for e in errs)


def test_write_outputs_names_and_markdown(tmp_path):
    doc = _doc()
    j, m = bench.write_outputs(doc, tmp_path, bench.host_label({"host": "my host!"}))
    assert j.name == f"bench_my-host_{doc['date']}.json" and m.suffix == ".md"
    assert json.loads(j.read_text())["schema_version"] == bench.SCHEMA_VERSION
    md = m.read_text()
    assert "| s1438 | draft | draft | ok |" in md and "Accuracy vs CPU reference" in md


def test_dry_run_is_network_free(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(bench, "hardware", lambda: {"host": "h", "gpus": [], "cpu_count": 2, "torch": None,
                                                    "torch_cuda": None, "cudnn": None, "resolved_device": "cpu"})
    monkeypatch.setattr(bench, "resolve", lambda d: "cpu")
    monkeypatch.setattr(bench.subprocess, "run", lambda *a, **k: pytest.fail("dry run must not start processes"))
    assert bench.main(["--dry-run", "--out-dir", str(tmp_path)]) == 0
    assert "plan:" in capsys.readouterr().out and not list(tmp_path.iterdir())
