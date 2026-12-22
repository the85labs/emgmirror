"""Start and cancel the GPU step of a CT job on a Cloud Run Job (ANN-51).

The web service stays small and sleeps when idle. When ``CTAPP_GPU_JOB`` names a Cloud Run Job
(``projects/{project}/locations/{region}/jobs/{name}``), the web service converts the upload and writes the
preview as before, then starts one execution of that job for the scan. The execution runs
``python -m emgmirror.ctapp.gpu_worker`` with ``CTAPP_WORKER_JOB`` set to the job id; it restores the job folder
from the bucket, segments and meshes on the GPU, and mirrors the result back (``storage.MirroredStorage``).

Only the job id leaves the web service. The scan itself goes through the private bucket, never the API call.
Credentials are the service's own (Application Default Credentials); no key file is used.
"""
from __future__ import annotations

import os
import re

API = "https://run.googleapis.com/v2"
_NAME = re.compile(r"^projects/[a-z0-9-]+/locations/[a-z0-9-]+/jobs/[a-z0-9-]+$")
_EXECUTION = re.compile(r"^projects/[a-z0-9-]+/locations/[a-z0-9-]+/jobs/[a-z0-9-]+/executions/[a-z0-9-]+$")
WORKER_ENV = "CTAPP_WORKER_JOB"


class DispatchError(RuntimeError):
    """The GPU step could not be started."""


def job_name(env: dict | None = None) -> str:
    """The configured Cloud Run Job, or "" when scans run on the web service itself."""
    name = (os.environ if env is None else env).get("CTAPP_GPU_JOB", "").strip()
    if name and not _NAME.match(name):
        raise ValueError("CTAPP_GPU_JOB must look like projects/<project>/locations/<region>/jobs/<name>")
    return name


def _session():
    import google.auth
    from google.auth.transport.requests import AuthorizedSession

    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    return AuthorizedSession(creds)


def start(name: str, job: str, session=None, timeout: float = 30) -> str | None:
    """Start one execution of the Cloud Run Job ``name`` for ``job``; returns the execution name if the API
    reported one. Raises ``DispatchError`` when the API refuses."""
    s = session or _session()
    body = {"overrides": {"taskCount": 1, "containerOverrides": [{"env": [{"name": WORKER_ENV, "value": job}]}]}}
    r = s.post(f"{API}/{name}:run", json=body, timeout=timeout)
    if r.status_code >= 300:
        raise DispatchError(f"Cloud Run Jobs refused the run ({r.status_code})")
    execution = ((r.json() or {}).get("metadata") or {}).get("name")
    return execution if isinstance(execution, str) and _EXECUTION.match(execution) else None


def cancel(execution: str, session=None, timeout: float = 30) -> bool:
    """Best-effort cancel of a running execution (the job was deleted). True if the API accepted it."""
    if not execution or not _EXECUTION.match(execution):
        return False
    try:
        r = (session or _session()).post(f"{API}/{execution}:cancel", json={}, timeout=timeout)
    except Exception:  # noqa: BLE001 - the worker also stops by itself once the job is gone from the bucket
        return False
    return r.status_code < 300
