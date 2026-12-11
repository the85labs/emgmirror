"""Where jobs live (ANN-30, AC 11).

A small storage interface keyed by job id, with the local-disk implementation used today. Every job is one
folder: the upload, ``status.json`` (incl. ``owner_id``, ``consent_at``, ``notice_version``), ``intake.json``,
logs and the ``result/`` folder the viewer reads. The server goes through ``JobStorage`` for anything that spans
jobs (listing, age, deletion), so an object-storage implementation (GCS / S3: one prefix per job,
``jobs/{job}/...``) can replace ``LocalDiskStorage`` without touching the routes. The pipeline itself keeps working
on a local scratch folder (``path``); such an implementation would sync that folder to the bucket.

Persistent object storage is **not** enabled: creating any cloud resource (bucket, KMS key, service account)
awaits founder + Senior PM approval. Until then jobs live on the instance's disk under ``CTAPP_DATA`` and do not
survive a redeploy of the hosted container. No cloud SDK is imported here.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Iterator, Protocol


class JobStorage(Protocol):
    def path(self, job: str) -> Path:
        """Local working folder of the job (scratch copy for an object-store implementation)."""

    def exists(self, job: str) -> bool: ...

    def create(self, job: str) -> Path: ...

    def list_jobs(self) -> Iterator[str]: ...

    def read_status(self, job: str) -> dict: ...

    def delete(self, job: str) -> None:
        """Remove every object of the job. Idempotent."""


class LocalDiskStorage:
    """One folder per job under ``root`` (``CTAPP_DATA/jobs``)."""

    def __init__(self, root: Path):
        self.root = Path(root)

    def path(self, job: str) -> Path:
        return self.root / job

    def exists(self, job: str) -> bool:
        return self.path(job).is_dir()

    def create(self, job: str) -> Path:
        d = self.path(job)
        d.mkdir(parents=False)
        return d

    def list_jobs(self) -> Iterator[str]:
        try:
            entries = list(self.root.iterdir())
        except FileNotFoundError:
            return iter(())
        return iter(sorted(p.name for p in entries if p.is_dir()))

    def read_status(self, job: str) -> dict:
        f = self.path(job) / "status.json"
        try:
            return json.loads(f.read_text())
        except (OSError, ValueError):
            return {}

    def modified(self, job: str) -> float | None:
        try:
            return self.path(job).stat().st_mtime
        except OSError:
            return None

    def delete(self, job: str) -> None:
        d = self.path(job)
        # a worker may still be writing: retry until the folder is gone
        for _ in range(5):
            shutil.rmtree(d, ignore_errors=True)
            if not d.exists():
                return
