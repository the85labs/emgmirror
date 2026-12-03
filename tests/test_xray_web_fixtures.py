"""ANN-67 scaffold: the viewer's X-ray fixtures are generated from the server code and cannot drift.

Also pins the catalogue rules the viewer relies on (contract: web/ct-viewer/src/xray/contract.ts).
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from emgmirror.ctapp import xray_regions
from emgmirror.ctapp.xray_catalogue import catalogue, highlight, region_bones

ROOT = Path(__file__).resolve().parents[1]
REFERENCE = ROOT / "web" / "ct-viewer" / "public" / "demo" / "whole-skeleton" / "manifest.json"


def test_committed_fixtures_match_the_generator():
    r = subprocess.run([sys.executable, str(ROOT / "scripts" / "make_xray_web_fixtures.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_catalogue_has_the_13_regions_with_sides_per_policy():
    cat = catalogue()
    assert [r["id"] for r in cat] == list(xray_regions.regions())
    assert len(cat) == 13
    for r in cat:
        expected = {"L", "R", "B"} if r["laterality"] == "required" else {"none"}
        assert set(r["bones"]) == expected, r["id"]
        assert r["partial"] == (r["id"] == "elbow")


def test_every_catalogue_bone_exists_in_the_reference_model():
    ids = {s["id"] for s in json.loads(REFERENCE.read_text(encoding="utf-8"))["structures"]}
    for r in catalogue():
        for bones in r["bones"].values():
            missing = {b["id"] for b in bones} - ids
            assert not missing, (r["id"], missing)


@pytest.mark.parametrize("region_id", [r for r, e in xray_regions.regions().items() if e["laterality"] == "required"])
@pytest.mark.parametrize("side,word,other", [("L", "_left", "_right"), ("R", "_right", "_left")])
def test_single_side_never_includes_the_other_side(region_id, side, word, other):
    # B5 groundwork: a one-sided highlight must not contain any bone of the opposite side.
    ids = [b["id"] for b in region_bones(region_id, side)]
    assert ids
    assert not [i for i in ids if i.endswith(other)], ids
    assert any(i.endswith(word) for i in ids), ids


def test_lumbar_includes_l6():
    assert "vertebra_l6" in [b["id"] for b in region_bones("spine_lumbar", None)]


def test_highlight_placement_and_elbow_note():
    src = {"region": "user", "view": "user", "side": "user"}
    assert highlight("knee", "L", "AP", src)["placement"] == "on_body"
    assert highlight("knee", "L", "OBL", src)["placement"] == "side_by_side"
    off = highlight(None, None, "AP", src)
    assert off["placement"] == "side_by_side" and off["bones"] == []
    assert highlight("elbow", "R", "LAT", src)["note_keys"] == ["elbow_partial"]
    with pytest.raises(ValueError):
        region_bones("knee", None)
    with pytest.raises(ValueError):
        region_bones("chest", "L")
