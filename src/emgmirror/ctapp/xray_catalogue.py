"""Server-side region catalogue and per-image highlight for the X-ray reference view (ANN-67).

Single source of truth: everything the viewer needs to highlight bones comes from here (via the result
manifest). The web app never ships a copy of ``xray_regions.json``.

* :func:`catalogue` -> the manifest's ``regions[]``: every MVP region with its bones pre-expanded per side
  (``L``/``R``/``B`` for paired regions, ``none`` for midline ones), so the viewer can re-highlight a side change
  without a server round trip.
* :func:`highlight` -> one image's ``highlight`` block for a confirmed region / side / view.

Scaffold owner: tech-lead. After the scaffold commit this module belongs to X3b (server).
Contract: ``web/ct-viewer/src/xray/contract.ts`` and ANN-67_design.md section 1.
"""
from __future__ import annotations

from emgmirror.ctapp import xray_regions

SIDES = {"L": ("left",), "R": ("right",), "B": ("left", "right")}
ON_BODY_VIEWS = frozenset({"AP", "PA", "LAT"})
VIEWS = ("AP", "PA", "LAT", "OBL", "OTHER")
PARTIAL_REGIONS = frozenset({"elbow"})


def _expand(region: dict, words: tuple[str, ...] | None) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for word in words or (None,):
        for ref in region["reference_bones"]:
            if "{s}" in ref["id"] and word is None:
                continue
            bone_id = ref["id"].replace("{s}", word) if word else ref["id"]
            if bone_id in seen:
                continue
            seen.add(bone_id)
            bone = {"id": bone_id}
            if ref.get("focus"):
                bone["focus"] = ref["focus"]
            if ref.get("dimmed"):
                bone["dimmed"] = True
            out.append(bone)
    return out


def region_bones(region_id: str, side: str | None) -> list[dict]:
    """Bones ``[{id, focus?, dimmed?}]`` for a region and side (``L``/``R``/``B``; ``None`` for midline)."""
    region = xray_regions.regions()[region_id]
    if region["laterality"] == "required":
        if side not in SIDES:
            raise ValueError(f"region {region_id!r} needs a side (L, R or B)")
        return _expand(region, SIDES[side])
    if side is not None:
        raise ValueError(f"region {region_id!r} has no side")
    return _expand(region, None)


def catalogue() -> list[dict]:
    """The manifest's ``regions[]`` (file order of ``xray_regions.json``)."""
    out = []
    for region_id, region in xray_regions.regions().items():
        sided = region["laterality"] == "required"
        bones = ({s: region_bones(region_id, s) for s in SIDES} if sided
                 else {"none": region_bones(region_id, None)})
        out.append({"id": region_id, "display": region["display"], "laterality": region["laterality"],
                    "partial": region_id in PARTIAL_REGIONS, "bones": bones})
    return out


def highlight(region_id: str | None, side: str | None, view: str, source: dict) -> dict:
    """One image's ``highlight`` block for a confirmed choice. ``region_id=None`` = not on the body."""
    if view not in VIEWS:
        raise ValueError(f"unknown view {view!r}")
    on_body = region_id is not None and view in ON_BODY_VIEWS
    return {
        "region_id": region_id,
        "side": side,
        "view": view,
        "placement": "on_body" if on_body else "side_by_side",
        "bones": region_bones(region_id, side) if region_id is not None else [],
        "partial": region_id in PARTIAL_REGIONS,
        "note_keys": ["elbow_partial"] if region_id in PARTIAL_REGIONS else [],
        "source": source,
    }
