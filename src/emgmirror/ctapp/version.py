"""``GET /api/version``: which build is running (ANN-68).

The release pipeline bakes the commit SHA and build time into the image as ``APP_SHA`` and ``APP_BUILD_TIME``
(``deploy/ctapp/Dockerfile`` build args); the staging smoke check compares ``sha`` with the merged commit.
Model and runtime versions are best effort, read from installed package metadata: a package that is not
installed reports ``null``, never an error. Nothing here touches jobs, uploads or patient data.
"""
from __future__ import annotations

import os
from functools import lru_cache
from importlib import metadata

from fastapi import APIRouter

router = APIRouter()

# key in the response -> installed distribution name
MODEL_PACKAGES = {
    "totalsegmentator": "TotalSegmentator",
    "nnunetv2": "nnunetv2",
    "moosez": "moosez",
    "torch": "torch",
}
UNKNOWN = "unknown"


def _dist_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None
    except Exception:  # broken metadata must never break the endpoint
        return None


@lru_cache(maxsize=1)
def _packages() -> tuple[str | None, dict[str, str | None]]:
    return _dist_version("emgmirror-ct"), {k: _dist_version(v) for k, v in MODEL_PACKAGES.items()}


def version_info() -> dict:
    app_version, models = _packages()
    return {
        "sha": os.environ.get("APP_SHA") or UNKNOWN,
        "build_time": os.environ.get("APP_BUILD_TIME") or UNKNOWN,
        "app_version": app_version,
        "models": dict(models),
    }


@router.get("/api/version")
def api_version() -> dict:
    return version_info()
