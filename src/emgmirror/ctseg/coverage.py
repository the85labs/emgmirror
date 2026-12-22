"""Per-anatomy model coverage derived from the canonical catalog and task classes."""

from __future__ import annotations

import re
from functools import lru_cache

from . import allowlist, ontology, regions


@lru_cache(maxsize=1)
def _coverage_rules() -> tuple[dict[str, tuple[re.Pattern, ...]], tuple[tuple[re.Pattern, tuple[str, ...]], ...]]:
    """(region -> marker patterns, ((label pattern, allowed regions), ...)) from planning_catalog.json."""
    catalog = regions._planning_catalog()
    cov = catalog.get("coverage", {})
    markers: dict[str, list[re.Pattern]] = {r: list(p) for r, p in regions._markers().items()}
    for region, patterns in cov.get("anchors", {}).items():
        markers.setdefault(region, []).extend(re.compile(p) for p in patterns)
    rules = tuple((re.compile(e["pattern"]), tuple(e["regions"])) for e in cov.get("labels", []))
    return {r: tuple(p) for r, p in markers.items()}, rules


def coverage_regions(name: str) -> tuple[str, ...] | None:
    """Body regions a structure may lie in, or None when the coverage rule does not apply to it."""
    for pat, allowed in _coverage_rules()[1]:
        if pat.match(name):
            return allowed
    return None


def scan_coverage_filter(vols: dict[str, float], min_ml: float) -> dict[str, dict]:
    """Structures whose body region is outside the scan coverage (ANN-90): ``{name: evidence}``.

    ``vols`` are the fused output's volumes in mL. A structure covered by the catalog rule is kept when one of
    its allowed regions has evidence: catalog markers of that region on *other* structures totalling at least
    ``min_ml`` (``SegConfig.region_min_ml``, the threshold of the detected regions), or the structure itself at
    least ``min_ml``, so a real structure is never removed only for lacking neighbours. Everything else is
    returned for removal. Unlisted structures (organs, muscles, containers) are never returned."""
    markers, _ = _coverage_rules()
    out: dict[str, dict] = {}
    for name, own in vols.items():
        allowed = coverage_regions(name)
        if not allowed or own >= min_ml:
            continue
        evidence = {}
        for region in allowed:
            v = sum(ml for other, ml in vols.items()
                    if other != name and any(p.match(other) for p in markers.get(region, ())))
            if v > 0:
                evidence[region] = round(v, 3)
        if any(v >= min_ml for v in evidence.values()):
            continue
        out[name] = {"volume_ml": round(own, 3), "allowed_regions": list(allowed),
                     "region_evidence_ml": evidence, "min_ml": min_ml}
    return out


def anatomy_coverage(plan_sources: list[str], runs: list[dict], present_ids: set[int], partial_ids: set[int], build: str) -> list[dict]:
    """Report what each catalog anatomy did without treating an omitted label as absent."""
    providers: dict[str, list[str]] = {}
    for source, classes in ontology.task_classes().items():
        for name in classes.values():
            providers.setdefault(name, []).append(source)

    run_status = {run["source"]: run["status"] for run in runs if "source" in run and "status" in run}
    out = []
    for anatomy_id, label in sorted(ontology.table().items(), key=lambda item: item[1].id):
        all_models = providers.get(anatomy_id, [])
        models = []
        for model in all_models:
            try:
                allowlist.allowed(model, build)
                models.append(model)
            except allowlist.LicenceError:
                pass
        scheduled = [model for model in models if model in plan_sources]
        completed = [model for model in scheduled if run_status.get(model) == "ok"]
        failed = [model for model in scheduled if run_status.get(model) == "failed"]
        unavailable = [model for model in scheduled if run_status.get(model) == "unavailable"]
        if label.id in present_ids:
            status = "partial" if label.id in partial_ids else "segmented"
        elif not models:
            status = "unavailable"
        elif failed:
            status = "failed"
        elif unavailable:
            status = "unavailable"
        elif completed:
            status = "not_detected"
        else:
            status = "not_scheduled"
        laterality = "left" if anatomy_id.endswith("_left") else "right" if anatomy_id.endswith("_right") else "not_applicable"
        out.append({
            "anatomy_id": anatomy_id,
            "label_id": label.id,
            "name": label.display,
            "laterality": laterality,
            "status": status,
            "capable_models": models,
            "unavailable_models": sorted(
                {model for model in all_models if model not in models} | set(unavailable)
            ),
            "scheduled_models": scheduled,
            "completed_models": completed,
            "failed_models": failed,
            # A missing segmentation does not prove the structure is outside the scan.
            # FOV assessment needs an explicit, validated anatomical locator.
            "field_of_view_status": "not_assessed",
        })
    return out
