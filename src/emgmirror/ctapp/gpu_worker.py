"""The GPU step of a CT job, run as one Cloud Run Job execution per scan (ANN-51).

    CTAPP_ROLE=worker CTAPP_WORKER_JOB=<job id> CTAPP_STORAGE=gcs CTAPP_GCS_BUCKET=... \\
        python -m emgmirror.ctapp.gpu_worker

The web service has already converted the upload to ``ct.nii.gz``, written the preview and set the job to
``worker: gpu`` (``server._dispatch_gpu``). This restores the job folder from the bucket, segments and meshes on
the GPU (``server._segment_and_mesh``, the same code the web service runs without a GPU job), and mirrors every
stage back, so the viewer's status polls see progress and then the result. Exit code 0 also for a classified
failure (the user sees it in the job status); non-zero only when the job could not be run at all.
"""
from __future__ import annotations

import os
import sys
import time


def main(env: dict | None = None) -> int:
    env = os.environ if env is None else env
    job = env.get("CTAPP_WORKER_JOB", "")
    if env.get("CTAPP_ROLE") != "worker":
        print("[ctapp-gpu] CTAPP_ROLE=worker is required", flush=True)
        return 2
    if len(job) != 24 or not set(job) <= set("0123456789abcdef"):
        print("[ctapp-gpu] CTAPP_WORKER_JOB is missing or not a job id", flush=True)
        return 2

    from emgmirror.ctapp import auth, server, storage

    store = server._storage()
    server._check_gpu_config(store)
    assert isinstance(store, storage.MirroredStorage)
    if store.gone(job, auth.job_ref(job)) or not store.restore(job):
        print(f"[ctapp-gpu] job={job} not found (deleted before the GPU step started)", flush=True)
        return 0
    d = store.path(job)
    st = store.read_status(job)
    if st.get("worker") != "gpu" or st.get("state") != "running":
        print(f"[ctapp-gpu] job={job} is not waiting for the GPU (state {st.get('state')})", flush=True)
        return 0
    ct = d / "ct.nii.gz"
    t0 = float(st.get("dispatched_at") or time.time())
    server._log(job, f"GPU step started on device {server.DEVICE}")
    try:
        if not ct.is_file():
            raise FileNotFoundError("ct.nii.gz")
        server._status(d, gpu_started_at=time.time())
        server._segment_and_mesh(job, d, ct, t0)
    except Exception as e:  # noqa: BLE001 - classified for the user, exactly as on the web service
        server._fail(job, d, e)
    finally:
        if server._cancelled(job):  # deleted meanwhile: remove whatever reached the bucket after the delete
            store.delete(job)
    return 0


if __name__ == "__main__":
    sys.exit(main())
