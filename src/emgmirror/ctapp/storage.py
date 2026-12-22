"""Where jobs live (ANN-30, AC 11).

A small storage interface keyed by job id, with the local-disk implementation used today. Every job is one
folder: the upload, ``status.json`` (incl. ``owner_id``, ``consent_at``, ``notice_version``), ``intake.json``,
logs and the ``result/`` folder the viewer reads. The server goes through ``JobStorage`` for anything that spans
jobs (listing, age, deletion), so an object-storage implementation (GCS / S3: one prefix per job,
``jobs/{job}/...``) can replace ``LocalDiskStorage`` without touching the routes. The pipeline itself keeps working
on a local scratch folder (``path``); such an implementation would sync that folder to the bucket.

Persistent storage is chosen with ``CTAPP_STORAGE`` (see ``from_env``). The default, ``local``, keeps jobs on the
instance's disk under ``CTAPP_DATA``; they do not survive a redeploy of the hosted container. ``gcs`` mirrors every
job to an existing Google Cloud Storage bucket (``MirroredStorage``). Creating that bucket (and any KMS key or
service account) awaits founder + Senior PM approval; this module creates no cloud resource, and the cloud SDK is
imported only when ``gcs`` is selected.
"""
from __future__ import annotations

import json
import shutil
import tempfile
import threading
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

    def read_file(self, job: str, rel: str) -> bytes | None:
        """A small file of the job (e.g. ``summary.json``), or None. Does not restore the whole job."""
        f = (self.path(job) / rel).resolve()
        if self.path(job).resolve() not in f.parents or not f.is_file():
            return None
        return f.read_bytes()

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


# ---------------------------------------------------------------- persistent storage (ANN-30, AC 11)
class ObjectStore(Protocol):
    """The few bucket operations ``MirroredStorage`` needs. ``GcsObjectStore`` talks to Google Cloud Storage;
    tests use an in-memory fake. Keys are ``/``-separated, without a leading slash."""

    def list(self, prefix: str) -> Iterator[tuple[str, int]]:
        """(key, size) of every object whose key starts with ``prefix``."""

    def list_prefixes(self, prefix: str) -> Iterator[str]:
        """The next path segment of every key under ``prefix`` (``jobs/`` -> job ids)."""

    def upload(self, key: str, src: Path) -> None: ...

    def download(self, key: str, dst: Path) -> None: ...

    def read_bytes(self, key: str) -> bytes | None: ...

    def updated(self, key: str) -> float | None:
        """Upload time of the object (epoch seconds), or None if it does not exist."""

    def delete(self, key: str) -> None:
        """Remove one object; a missing object is not an error."""

    def delete_prefix(self, prefix: str) -> None: ...


class MirroredStorage(LocalDiskStorage):
    """Local working folder per job, mirrored to a bucket so jobs survive a restart or redeploy.

    The pipeline keeps reading and writing ``path(job)`` on local disk (fast scratch). ``sync(job)`` uploads every
    file that is new or changed since the last sync (by size and mtime); the server calls it after each status
    update, so a job is in the bucket stage by stage and complete once it is done. After a restart the local disk
    is empty: ``restore(job)`` downloads the job folder the first time it is asked for. Listing, age and
    deletion cover the bucket too, so the retention sweep and ``DELETE`` remove the bucket copy as well.

    Objects live at ``{prefix}jobs/{job}/{relative path}``. A job still running when the instance stops is
    restored in whatever stage it last synced; the in-memory queue does not survive, so it is not resumed.
    """

    def __init__(self, root: Path, bucket: ObjectStore, prefix: str = ""):
        super().__init__(root)
        self.bucket = bucket
        self.prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""
        self._synced: dict[str, dict[str, tuple[int, int]]] = {}
        self._lock = threading.Lock()

    def _key(self, job: str, rel: str = "") -> str:
        return f"{self.prefix}jobs/{job}/{rel}"

    def exists(self, job: str) -> bool:
        return super().exists(job) or self.restore(job)

    def list_jobs(self) -> Iterator[str]:
        local = set(super().list_jobs())
        remote = set(self.bucket.list_prefixes(f"{self.prefix}jobs/"))
        return iter(sorted(local | remote))

    def read_status(self, job: str) -> dict:
        if super().exists(job):
            return super().read_status(job)
        raw = self.bucket.read_bytes(self._key(job, "status.json"))
        try:
            return json.loads(raw) if raw else {}
        except ValueError:
            return {}

    def read_file(self, job: str, rel: str) -> bytes | None:
        if super().exists(job):
            return super().read_file(job, rel)
        if rel.startswith("/") or ".." in rel.split("/"):
            return None
        return self.bucket.read_bytes(self._key(job, rel))

    def modified(self, job: str) -> float | None:
        return super().modified(job) if super().exists(job) else self.bucket.updated(self._key(job, "status.json"))

    def sync(self, job: str) -> int:
        """Upload new or changed files of the job and remove mirrored files deleted locally since; returns how many
        objects changed. Missing folder: nothing."""
        d = self.path(job)
        with self._lock:
            seen = self._synced.setdefault(job, {})
            n = 0
            for f in sorted(p for p in d.rglob("*") if p.is_file()) if d.is_dir() else []:
                rel = f.relative_to(d).as_posix()
                if rel.endswith(".tmp"):
                    continue
                try:
                    stt = f.stat()
                except OSError:  # removed meanwhile
                    continue
                sig = (stt.st_size, stt.st_mtime_ns)
                if seen.get(rel) == sig:
                    continue
                self.bucket.upload(self._key(job, rel), f)
                seen[rel] = sig
                n += 1
            # a file removed locally since it was mirrored (e.g. the last share revoked, a draft discarded) must
            # not come back from the bucket after a restart
            for rel in [r for r in seen if not (d / r).is_file()]:
                self.bucket.delete(self._key(job, rel))
                del seen[rel]
                n += 1
            return n

    def restore(self, job: str) -> bool:
        """Download the job folder from the bucket if it is not on local disk; True if the job now exists."""
        d = self.path(job)
        if d.is_dir():
            return True
        with self._lock:
            if d.is_dir():
                return True
            objects = list(self.bucket.list(self._key(job)))
            if not objects:
                return False
            tmp = self.root / f".restore-{job}"
            shutil.rmtree(tmp, ignore_errors=True)
            seen = {}
            for key, _size in objects:
                rel = key[len(self._key(job)):]
                if not rel or rel.endswith("/"):
                    continue
                dst = (tmp / rel).resolve()
                if tmp.resolve() not in dst.parents:  # never write outside the job folder
                    continue
                dst.parent.mkdir(parents=True, exist_ok=True)
                self.bucket.download(key, dst)
                stt = dst.stat()
                seen[rel] = (stt.st_size, stt.st_mtime_ns)
            self.root.mkdir(parents=True, exist_ok=True)
            tmp.rename(d)
            self._synced[job] = seen
            return True

    def refresh(self, job: str) -> int:
        """Download the objects of a job that another machine (the GPU worker) added or changed since this
        copy was made: new keys, a different size, and always ``status.json``. Returns how many were
        downloaded. Files are replaced atomically, so a reader never sees half a file."""
        d = self.path(job)
        if not d.is_dir():
            return 1 if self.restore(job) else 0
        n = 0
        with self._lock:
            seen = self._synced.setdefault(job, {})
            for key, size in self.bucket.list(self._key(job)):
                rel = key[len(self._key(job)):]
                if not rel or rel.endswith("/"):
                    continue
                dst = (d / rel).resolve()
                if d.resolve() not in dst.parents:
                    continue
                if rel != "status.json" and dst.is_file() and dst.stat().st_size == size:
                    continue
                dst.parent.mkdir(parents=True, exist_ok=True)
                part = dst.with_name(dst.name + ".part.tmp")
                self.bucket.download(key, part)
                part.replace(dst)
                stt = dst.stat()
                seen[rel] = (stt.st_size, stt.st_mtime_ns)  # not uploaded back by the next sync
                n += 1
        return n

    def mark_deleted(self, ref: str) -> None:
        """Leave an empty marker ``{prefix}deleted/{ref}`` (``ref`` is the one-way ``auth.job_ref``, so it does
        not name the job) telling a GPU worker still running the job to stop and remove anything it uploads
        after the delete. The bucket's lifecycle rule removes markers after a day or two."""
        with tempfile.TemporaryDirectory() as tmp:
            empty = Path(tmp) / "marker"
            empty.write_bytes(b"")
            self.bucket.upload(f"{self.prefix}deleted/{ref}", empty)

    def gone(self, job: str, ref: str) -> bool:
        """True when the job was deleted: its marker exists, or its status is no longer in the bucket."""
        return (self.bucket.read_bytes(f"{self.prefix}deleted/{ref}") is not None
                or self.bucket.read_bytes(self._key(job, "status.json")) is None)

    def delete(self, job: str) -> None:
        super().delete(job)
        self.bucket.delete_prefix(self._key(job))
        with self._lock:
            self._synced.pop(job, None)

    def sync_file(self, path: Path, key: str) -> None:
        """Upload one file outside the job folders (the audit log) under ``{prefix}{key}``."""
        if Path(path).is_file():
            self.bucket.upload(f"{self.prefix}{key}", Path(path))

    def restore_file(self, path: Path, key: str) -> None:
        """Download ``{prefix}{key}`` to ``path`` if the local file is missing (startup after a redeploy)."""
        path = Path(path)
        if not path.exists() and self.bucket.read_bytes(f"{self.prefix}{key}") is not None:
            path.parent.mkdir(parents=True, exist_ok=True)
            self.bucket.download(f"{self.prefix}{key}", path)


class GcsObjectStore:
    """``ObjectStore`` on a Google Cloud Storage bucket. Needs ``google-cloud-storage`` (only installed in the
    hosted image) and credentials from the environment (the Cloud Run service account); no keys in the repo."""

    def __init__(self, bucket: str):
        from google.cloud import storage as gcs  # noqa: PLC0415 - optional dependency, hosted image only

        self._bucket = gcs.Client().bucket(bucket)

    def list(self, prefix: str) -> Iterator[tuple[str, int]]:
        return ((b.name, b.size or 0) for b in self._bucket.client.list_blobs(self._bucket, prefix=prefix))

    def list_prefixes(self, prefix: str) -> Iterator[str]:
        it = self._bucket.client.list_blobs(self._bucket, prefix=prefix, delimiter="/")
        for _ in it:  # prefixes are filled in while the pages are read
            pass
        return (p[len(prefix):].rstrip("/") for p in sorted(it.prefixes))

    def upload(self, key: str, src: Path) -> None:
        self._bucket.blob(key).upload_from_filename(str(src))

    def download(self, key: str, dst: Path) -> None:
        self._bucket.blob(key).download_to_filename(str(dst))

    def read_bytes(self, key: str) -> bytes | None:
        from google.api_core.exceptions import NotFound  # noqa: PLC0415

        try:
            return self._bucket.blob(key).download_as_bytes()
        except NotFound:
            return None

    def updated(self, key: str) -> float | None:
        b = self._bucket.get_blob(key)
        return b.updated.timestamp() if b is not None and b.updated else None

    def delete(self, key: str) -> None:
        from google.api_core.exceptions import NotFound

        try:
            self._bucket.blob(key).delete()
        except NotFound:
            pass

    def delete_prefix(self, prefix: str) -> None:
        blobs = list(self._bucket.client.list_blobs(self._bucket, prefix=prefix))
        for i in range(0, len(blobs), 100):  # batch limit
            with self._bucket.client.batch():
                for b in blobs[i:i + 100]:
                    b.delete()


def from_env(root: Path, env: dict | None = None) -> LocalDiskStorage:
    """The job store chosen by ``CTAPP_STORAGE``: ``local`` (default) or ``gcs`` (needs ``CTAPP_GCS_BUCKET``,
    optional ``CTAPP_GCS_PREFIX``). Creates no bucket: the bucket must already exist."""
    import os  # noqa: PLC0415

    env = os.environ if env is None else env
    kind = (env.get("CTAPP_STORAGE") or "local").strip().lower()
    if kind == "local":
        return LocalDiskStorage(root)
    if kind == "gcs":
        bucket = (env.get("CTAPP_GCS_BUCKET") or "").strip()
        if not bucket:
            raise RuntimeError("CTAPP_STORAGE=gcs needs CTAPP_GCS_BUCKET (an existing bucket).")
        return MirroredStorage(root, GcsObjectStore(bucket), env.get("CTAPP_GCS_PREFIX", ""))
    raise RuntimeError(f"CTAPP_STORAGE must be 'local' or 'gcs', not {kind!r}.")
