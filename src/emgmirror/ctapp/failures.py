"""Failure classes for upload jobs (ANN-29).

Every failed job reports a plain message, a stable ``error_class`` and, where useful, a suggested
``action``. Only ``input_refused`` says something about the uploaded scan; every other class is about
the server, so the message never blames the scan.

``error_class`` contract (stored in ``status.json`` with ``error``, ``action`` and ``retryable``):

* ``input_refused``     - the engine or intake refused this input (its own text is kept).
* ``out_of_memory``     - the worker ran out of memory (MemoryError, killed by a signal, CUDA/host OOM).
* ``timeout``           - a processing step ran past its time limit.
* ``model_unavailable`` - a model, its weights or a runtime package is missing on this server.
* ``internal``          - anything else.

The classifiers read only the engine's log tail and the exception type. The engine input is a
de-identified NIfTI, so the log carries no DICOM metadata; messages shown to users carry the job id only.
"""
from __future__ import annotations

import re
import subprocess
import zipfile

INPUT_REFUSED = "input_refused"
OUT_OF_MEMORY = "out_of_memory"
TIMEOUT = "timeout"
MODEL_UNAVAILABLE = "model_unavailable"
INTERNAL = "internal"
CLASSES = (INPUT_REFUSED, OUT_OF_MEMORY, TIMEOUT, MODEL_UNAVAILABLE, INTERNAL)

# Additive ``error_code`` (ANN-67): a stable reason inside ``input_refused`` for X-ray uploads.
XRAY_ONE_AT_A_TIME = "xray_one_at_a_time"  # E11: more than one image
XRAY_UNREADABLE_CODE = "xray_unreadable"  # E8: the image cannot be decoded
XRAY_VOLUME = "xray_volume"  # E5: a CT / MR volume or slice where an X-ray was expected
XRAY_ZIP_OTHER_FILES = "xray_zip_other_files"  # product rule 3 Dec: an X-ray ZIP with other files in it
ERROR_CODES = (XRAY_ONE_AT_A_TIME, XRAY_UNREADABLE_CODE, XRAY_VOLUME, XRAY_ZIP_OTHER_FILES)

ACTION_DIFFERENT_SERIES = "Upload a different series."
ACTION_RETRY_OR_SMALLER = "Retry later, or upload a smaller series."
ACTION_RETRY_LATER = "Retry later."

# A process killed by SIGKILL: -9 from subprocess, 137 (128 + 9) when a shell or container reports it.
KILLED_RETURNCODES = frozenset({-9, 137})
_OOM = re.compile(r"MemoryError|CUDA out of memory|Cannot allocate memory|OutOfMemoryError|std::bad_alloc", re.I)
_MODEL = re.compile(
    r"ModuleNotFoundError|No module named|ImportError|"
    r"operator \S+ does not exist|"  # torch / torchvision version mismatch at import time
    r"(weights?|checkpoint|model files?|\.pth|\.pt\b|nnU-?Net).*(not found|missing|No such file)|"
    r"(not found|missing|No such file).*(weights?|checkpoint|model files?|\.pth|\.pt\b|nnU-?Net)",
    re.I,
)


class JobFailure(Exception):
    """A classified job failure; ``str()`` is the user-facing message."""

    def __init__(self, error_class: str, message: str, action: str | None = None, error_code: str | None = None):
        assert error_class in CLASSES, error_class
        assert error_code is None or error_code in ERROR_CODES, error_code
        super().__init__(message)
        self.error_class = error_class
        self.message = message
        self.action = action
        self.error_code = error_code

    @property
    def retryable(self) -> bool:
        # the same input would be refused again; every other class is about the server
        return self.error_class != INPUT_REFUSED

    def status(self) -> dict:
        out = {"error": self.message[:400], "error_class": self.error_class, "action": self.action,
               "retryable": self.retryable}
        if self.error_code:  # additive (ANN-67): a stable reason the viewer keys its copy on
            out["error_code"] = self.error_code
        return out


def xray_error_code(message: str) -> str | None:
    """The stable X-ray reason code for an intake refusal message (ANN-67 E5 / E8 / E11, ZIP with other files).

    The intake messages are fixed sentences (``emgmirror.ctapp.intake`` / ``modality``), so they map one to one."""
    from emgmirror.ctapp import intake, modality, xray_result

    if message.startswith(intake.XRAY_UNREADABLE.rstrip(".")) or message.startswith("We couldn't read the image"):
        return XRAY_UNREADABLE_CODE
    if (message.startswith("This ZIP holds") or message == modality.XRAY_MESSAGE
            or message == xray_result.ONE_AT_A_TIME_MESSAGE):
        return XRAY_ONE_AT_A_TIME
    if message == modality.XRAY_VOLUME_MESSAGE or message.startswith("This DICOM file is a single CT or MRI slice"):
        return XRAY_VOLUME
    if message == xray_result.ZIP_OTHER_FILES_MESSAGE:
        return XRAY_ZIP_OTHER_FILES
    return None


def refused(message: str) -> JobFailure:
    return JobFailure(INPUT_REFUSED, message, ACTION_DIFFERENT_SERIES)


def out_of_memory() -> JobFailure:
    return JobFailure(OUT_OF_MEMORY, "The scan is too large for the current processing worker.", ACTION_RETRY_OR_SMALLER)


def timeout() -> JobFailure:
    return JobFailure(TIMEOUT, "Processing took longer than the time limit on this server.", ACTION_RETRY_OR_SMALLER)


def model_unavailable(job: str) -> JobFailure:
    return JobFailure(
        MODEL_UNAVAILABLE,
        f"A processing component is unavailable on this server (reference {job}). This is not a problem with your scan.",
        ACTION_RETRY_LATER,
    )


def internal(job: str) -> JobFailure:
    return JobFailure(INTERNAL, f"Something went wrong on our side (reference {job}).", ACTION_RETRY_LATER)


def classify_process(returncode: int, log_tail: list[str], job: str) -> JobFailure:
    """Classify a failed subprocess from its return code and the last lines of its log."""
    # the engine's own refusal is the most specific answer (it prints "refused: <reason>" last)
    for line in reversed(log_tail[-3:]):
        if line.startswith("refused:"):
            return refused(line[len("refused:"):].strip() or "The scan was refused.")
    # "[ctseg] ..." progress lines report optional models that were skipped earlier in a run that then went
    # on; only the error output itself (traceback, last exception line) decides the class
    text = "\n".join(ln for ln in log_tail if not ln.startswith("[ctseg]"))
    if returncode in KILLED_RETURNCODES or _OOM.search(text):
        return out_of_memory()
    if _MODEL.search(text):
        return model_unavailable(job)
    return internal(job)


def classify_exception(exc: BaseException, job: str) -> JobFailure:
    """Classify an exception raised in the worker process itself."""
    if isinstance(exc, JobFailure):
        return exc
    if isinstance(exc, ValueError):  # intake: X-ray coming soon, unsupported file, unreadable volume, ...
        failure = refused(str(exc) or "The upload could not be read.")
        failure.error_code = xray_error_code(failure.message)
        return failure
    if isinstance(exc, zipfile.BadZipFile):
        return refused("The ZIP archive could not be read.")
    if isinstance(exc, MemoryError):
        return out_of_memory()
    if isinstance(exc, subprocess.TimeoutExpired):
        return timeout()
    if isinstance(exc, ImportError):  # includes ModuleNotFoundError
        return model_unavailable(job)
    return internal(job)


# ------------------------------------------------------------------ partial results
def partial_reasons(provenance: dict, labels: dict) -> list[dict]:
    """Why a successful run is incomplete, from what ctseg already reports.

    Each anatomy model run with status ``unavailable`` or ``failed`` (e.g. MOOSE peripheral bones) adds one
    reason. Structures are the catalog anatomy whose scheduled model did not complete, as listed in
    ``labels.json`` ``qc.anatomy_coverage``. Finding analysis is out of MVP scope: its status stays in the
    manifest's ``analysis`` entry and never makes a run partial.
    """
    coverage = labels.get("qc", {}).get("anatomy_coverage", []) or []
    reasons: list[dict] = []
    for run in provenance.get("models", []) or []:
        status = run.get("status")
        if status not in ("unavailable", "failed"):
            continue
        source = run.get("source", "")
        names = [item.get("name") or item.get("anatomy_id") for item in coverage
                 if item.get("status") in ("unavailable", "failed") and source in (item.get("scheduled_models") or [])]
        verb = "was unavailable" if status == "unavailable" else "failed"
        reasons.append({
            "code": f"model_{status}",
            "source": source,
            "structures": names,
            "message": f"Model {source} {verb}; its structures were not modelled.",
        })
    return reasons
