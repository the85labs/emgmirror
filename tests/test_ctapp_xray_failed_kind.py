"""Demo 003: a refused or failed X-ray job is marked ``kind: "xray"`` in status.json, so the viewer shows the X-ray
failure page instead of the CT viewer frame. CT / MR failures are not marked. Synthetic data only."""
from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest
from PIL import Image

from test_ctapp_xray import _MustNotRun, jobs, write_xray_dicom  # noqa: F401 - jobs is a fixture

from emgmirror.ctapp import intake, server

from ctapp_helpers import dev_owner

JOB = "ef" * 12


def _png(value: int = 90) -> bytes:
    buf = io.BytesIO()
    Image.new("L", (30, 20), value).save(buf, format="PNG")
    return buf.getvalue()


def _three_pngs(d: Path) -> None:
    with zipfile.ZipFile(d / "upload.zip", "w") as z:
        for k in range(3):
            z.writestr(f"x{k}.png", _png(40 * k + 10))


def _run(jobs: Path, monkeypatch, writer) -> dict:
    monkeypatch.setattr(server, "_run", _MustNotRun())
    d = jobs / JOB
    d.mkdir()
    writer(d)
    server._status(d, state="queued", step="received", modality_hint=None, created=0, owner_id=dev_owner())
    server._process(JOB)
    return json.loads((d / "status.json").read_text())


@pytest.mark.parametrize("writer, message", [
    (lambda d: (d / "upload.png").write_bytes(_png()[:-30] + b"\x00" * 30), intake.XRAY_UNREADABLE),  # E8
    (lambda d: write_xray_dicom(d / "upload.dcm", "CT"), intake.XRAY_VOLUME_SLICE),  # E5: a CT slice as an X-ray
    (_three_pngs, intake.XRAY_MULTIPLE),  # E11
    (lambda d: (d / "upload.heic").write_bytes(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + b"\x00" * 64),
     intake.XRAY_HEIC),  # P4
    (lambda d: (d / "upload.jpg").write_bytes(b"not a jpeg at all"), intake.XRAY_UNREADABLE),  # a broken phone photo
])
def test_refused_xray_jobs_are_marked_xray(jobs, monkeypatch, writer, message):
    st = _run(jobs, monkeypatch, writer)
    assert st["state"] == "failed", st
    assert st["error"] == message
    assert st["error_class"] == "input_refused"
    assert st["kind"] == "xray"


def test_a_failed_ct_upload_is_not_marked_xray(jobs, monkeypatch):
    st = _run(jobs, monkeypatch, lambda d: (d / "upload.nii.gz").write_bytes(b"not a volume"))
    assert st["state"] == "failed", st
    assert st.get("kind") != "xray"


def test_a_finished_xray_keeps_its_kind(jobs, monkeypatch):
    st = _run(jobs, monkeypatch, lambda d: (d / "upload.png").write_bytes(_png()))
    assert st["state"] == "done" and st["kind"] == "xray"
