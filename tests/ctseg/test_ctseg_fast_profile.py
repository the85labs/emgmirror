"""``--fast`` (TotalSegmentator 3 mm) is allowed for the CPU draft (profile ``standard``, ANN-73) and still
refused for the full-resolution ``skeletal`` profile."""
from __future__ import annotations

import pytest

from emgmirror.ctseg import cli
from emgmirror.ctseg.config import SegConfig
from emgmirror.ctseg.regions import make_plan

BASE = "totalsegmentator:total"
# the upload app's draft command line (ctapp.server._run_draft), without input/output
DRAFT_ARGS = ["--build", "research", "--profile", "standard", "--fast", "--tasks", "", "--no-moose", "--device", "cpu"]


def _cfg(argv: list[str]) -> SegConfig:
    return cli._config(cli._parser().parse_args(["run", "--input", "ct.nii.gz", "--out", "out", *argv]))


def test_standard_profile_allows_fast():
    cfg = SegConfig(build="research", profile="standard", fast=True)
    assert cfg.fast is True and cfg.profile == "standard"


def test_skeletal_profile_still_refuses_fast():
    with pytest.raises(ValueError, match="skeletal.*remove --fast.*profile 'standard'"):
        SegConfig(build="research", profile="skeletal", fast=True)
    with pytest.raises(ValueError, match="skeletal"):
        _cfg(["--profile", "skeletal", "--fast"])
    assert SegConfig(build="research", profile="skeletal").fast is False  # the server's full pass


def test_draft_command_line_runs_only_the_fast_base_model():
    cfg = _cfg(DRAFT_ARGS)
    assert (cfg.profile, cfg.fast, cfg.device, cfg.tasks, cfg.moose) == ("standard", True, "cpu", [], False)
    # limbs, spine and chest in view: still no full-resolution subtasks or MOOSE in the draft
    plan = make_plan(BASE, {"femur_left": 400, "vertebrae_L3": 40, "lung_upper_lobe_left": 900}, cfg, "CT")
    assert plan.subtasks == [] and plan.moose == []
