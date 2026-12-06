"""``GET /api/version`` and the release staging script (ANN-68). No model runs and no patient data is used."""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

os.environ.setdefault("CTAPP_DATA", tempfile.mkdtemp(prefix="ctapp-test-"))

from fastapi.testclient import TestClient  # noqa: E402

from emgmirror.ctapp import server, version  # noqa: E402

REPO = Path(__file__).resolve().parents[1]
STAGE = REPO / "deploy" / "ctapp" / "stage.sh"
SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture
def client():
    return TestClient(server.app)


def test_version_reports_baked_sha_and_build_time(client, monkeypatch):
    monkeypatch.setenv("APP_SHA", SHA)
    monkeypatch.setenv("APP_BUILD_TIME", "2026-12-06T10:00:00Z")
    r = client.get("/api/version")
    assert r.status_code == 200
    body = r.json()
    assert body["sha"] == SHA
    assert body["build_time"] == "2026-12-06T10:00:00Z"
    assert set(version.MODEL_PACKAGES) <= set(body["models"])


def test_version_without_build_env_is_unknown_not_an_error(client, monkeypatch):
    monkeypatch.delenv("APP_SHA", raising=False)
    monkeypatch.delenv("APP_BUILD_TIME", raising=False)
    body = client.get("/api/version").json()
    assert body["sha"] == "unknown"
    assert body["build_time"] == "unknown"


def test_missing_model_package_reports_null(monkeypatch):
    monkeypatch.setattr(version, "MODEL_PACKAGES", {"totalsegmentator": "no-such-distribution-ann68"})
    version._packages.cache_clear()
    try:
        assert version.version_info()["models"] == {"totalsegmentator": None}
    finally:
        version._packages.cache_clear()


def test_version_route_is_not_shadowed_by_the_static_viewer(client):
    # the viewer is mounted at "/" last; /api/version must stay JSON
    r = client.get("/api/version")
    assert r.headers["content-type"].startswith("application/json")


# ---- deploy/ctapp/stage.sh: the image is built only from tracked code, never from scans

needs_git = pytest.mark.skipif(shutil.which("git") is None or not (REPO / ".git").exists(), reason="needs a git checkout")


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd=cwd, check=True,
                   capture_output=True)


def _fake_repo(root: Path) -> Path:
    (root / "deploy" / "ctapp").mkdir(parents=True)
    shutil.copy(STAGE, root / "deploy" / "ctapp" / "stage.sh")
    shutil.copy(REPO / "deploy" / "ctapp" / "Dockerfile", root / "deploy" / "ctapp" / "Dockerfile")
    (root / "deploy" / "ctapp" / "public-data-allowlist.txt").write_text("# none\n")
    (root / "requirements-ctseg.txt").write_text("x\n")
    (root / "requirements-ctmesh.txt").write_text("y\n")
    (root / "src" / "emgmirror").mkdir(parents=True)
    (root / "src" / "emgmirror" / "__init__.py").write_text("")
    (root / "web" / "ct-viewer").mkdir(parents=True)
    (root / "web" / "ct-viewer" / "package.json").write_text("{}")
    (root / "01_clinical_CT").mkdir()
    (root / "01_clinical_CT" / "scan.nii.gz").write_bytes(b"personal scan, untracked")
    _git(root, "init", "-q")
    _git(root, "add", "deploy", "requirements-ctseg.txt", "requirements-ctmesh.txt", "src", "web")
    _git(root, "commit", "-qm", "init")
    return root


@needs_git
def test_stage_copies_only_tracked_code(tmp_path):
    repo = _fake_repo(tmp_path / "repo")
    out = tmp_path / "stage"
    subprocess.run(["bash", str(repo / "deploy" / "ctapp" / "stage.sh"), str(out)], check=True, capture_output=True)
    files = sorted(str(p.relative_to(out)) for p in out.rglob("*") if p.is_file())
    assert "Dockerfile" in files
    assert "src/emgmirror/__init__.py" in files
    assert not any("clinical" in f or f.endswith(".nii.gz") for f in files)


@needs_git
@pytest.mark.parametrize("name", ["leak.nii.gz", "leak.nii", "leak.dcm", "leak.zip", "IM0001"])
def test_stage_refuses_tracked_imaging_data(tmp_path, name):
    repo = _fake_repo(tmp_path / "repo")
    leak = repo / "src" / "emgmirror" / name
    # a DICOM file without an extension is caught by its "DICM" magic
    leak.write_bytes(b"\0" * 128 + b"DICM" + b"\0" * 16)
    _git(repo, "add", str(leak.relative_to(repo)))
    _git(repo, "commit", "-qm", "leak")
    r = subprocess.run(["bash", str(repo / "deploy" / "ctapp" / "stage.sh"), str(tmp_path / "stage")],
                       capture_output=True, text=True)
    assert r.returncode != 0
    assert "refusing" in r.stderr.lower()


@needs_git
def test_stage_of_this_repository_passes(tmp_path):
    out = tmp_path / "stage"
    r = subprocess.run(["bash", str(STAGE), str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert (out / "Dockerfile").is_file()
    assert not (out / "data").exists()
