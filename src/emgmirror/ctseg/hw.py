"""Compute-device selection and hardware description for ctseg (ANN-91).

``resolve_device("auto")`` picks ``"gpu"`` (CUDA, TotalSegmentator's / nnU-Net's name for it) when PyTorch can
see an NVIDIA GPU and falls back to ``"cpu"`` otherwise: no torch, a CPU-only torch build, no driver, or
``CUDA_VISIBLE_DEVICES=""``. Apple ``mps`` is never chosen automatically (TotalSegmentator support for it is
partial); request it explicitly. An explicit ``"cpu"`` / ``"gpu"`` / ``"mps"`` is returned unchanged.

``describe()`` records the hardware a benchmark ran on (GPU model, driver, CUDA and torch versions, CPU count,
RAM). Everything is optional: a missing ``nvidia-smi`` or torch yields ``None`` fields, never an exception.
"""

from __future__ import annotations

import os
import platform
import shutil
import subprocess

DEVICES = ("auto", "cpu", "gpu", "mps")


def _torch():
    try:
        import torch  # optional dependency (installed with TotalSegmentator)
        return torch
    except Exception:  # ImportError, or a broken CUDA install raising at import
        return None


def cuda_available() -> bool:
    if os.environ.get("CUDA_VISIBLE_DEVICES", None) == "":
        return False
    t = _torch()
    try:
        return bool(t is not None and t.cuda.is_available())
    except Exception:
        return False


def resolve_device(requested: str | None = "auto") -> str:
    """Map ``auto`` (or ``None``) to ``gpu`` when CUDA is usable, else ``cpu``; pass explicit choices through."""
    req = (requested or "auto").lower()
    if req == "cuda":
        req = "gpu"
    if req not in DEVICES:
        raise ValueError(f"device must be one of {DEVICES}, not '{requested}'")
    if req != "auto":
        return req
    return "gpu" if cuda_available() else "cpu"


def _nvidia_smi() -> list[dict]:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    try:
        out = subprocess.run([exe, "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=20, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    gpus = []
    for line in out.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 3:
            try:
                mem = int(float(parts[2]))
            except ValueError:
                mem = None
            gpus.append({"name": parts[0], "driver": parts[1], "memory_total_mib": mem})
    return gpus


def _ram_gb() -> float | None:
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    return round(int(line.split()[1]) / 1024 ** 2, 1)
    except OSError:
        pass
    try:
        return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1024 ** 3, 1)
    except (ValueError, OSError, AttributeError):
        return None


def describe() -> dict:
    """Hardware and software of this machine, for benchmark reports."""
    t = _torch()
    info = {
        "host": platform.node() or "unknown",
        "platform": platform.platform(),
        "python": platform.python_version(),
        "cpu_model": platform.processor() or None,
        "cpu_count": os.cpu_count(),
        "ram_gb": _ram_gb(),
        "torch": getattr(t, "__version__", None) if t else None,
        "torch_cuda": getattr(getattr(t, "version", None), "cuda", None) if t else None,
        "cudnn": None,
        "cuda_available": cuda_available(),
        "gpus": _nvidia_smi(),
        "resolved_device": resolve_device("auto"),
    }
    try:
        with open("/proc/cpuinfo") as f:
            for line in f:
                if line.startswith("model name"):
                    info["cpu_model"] = line.split(":", 1)[1].strip()
                    break
    except OSError:
        pass
    if t is not None and info["cuda_available"]:
        try:
            info["cudnn"] = t.backends.cudnn.version()
            if not info["gpus"]:
                info["gpus"] = [{"name": t.cuda.get_device_name(0), "driver": None,
                                 "memory_total_mib": int(t.cuda.get_device_properties(0).total_memory / 2 ** 20)}]
        except Exception:
            pass
    return info


def cuda_peak_reset() -> None:
    """Reset torch's CUDA peak-memory counter (no-op without CUDA)."""
    t = _torch()
    try:
        if t is not None and t.cuda.is_available():
            t.cuda.reset_peak_memory_stats()
    except Exception:
        pass


def cuda_peak_mib() -> float | None:
    """``torch.cuda.max_memory_allocated`` since the last reset, in MiB; ``None`` without CUDA. Covers tensors
    allocated in this process only (not the CUDA context, cuDNN workspace or other processes: see nvidia-smi)."""
    t = _torch()
    try:
        if t is not None and t.cuda.is_available():
            return round(t.cuda.max_memory_allocated() / 2 ** 20, 1)
    except Exception:
        pass
    return None
