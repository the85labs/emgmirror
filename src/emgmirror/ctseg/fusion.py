"""Fuse several models' label maps into one canonical uint16 label map.

Rule (also in docs/ct_platform/S1_segmentation.md):

1. Every model label is mapped by *name* to the canonical table (:mod:`emgmirror.ctseg.ontology`). The same
   structure from two models (``skull`` from ``total`` and from ``craniofacial_structures``) is one id.
2. Every label gets a **rank** from its source (``LAYERS``), optionally overridden per label (``LABEL_RANK``):

   ====  ===========================================================  ================================
   rank  source                                                       role
   ====  ===========================================================  ================================
   10    ``body`` / ``body_mr`` (trunk, extremities)                  container, fills gaps only
   11    ``head`` from ``craniofacial_structures``                    container
   12    ``trunk_cavities`` (abdominal/thoracic cavity, ...)          container
   20    MOOSE ``clin_ct_body_composition`` (muscle, fat)             tissue
   35    ``headneck_muscles``                                         extra structures
   40    MOOSE ``clin_ct_peripheral_bones``                           limb bones not in ``total``
   45    ``head_glands_cavities``, ``headneck_bones_vessels``,         extra structures
         ``craniofacial_structures``
   50    ``total`` / ``total_mr``                                     primary model
   60    ``liver_segments`` (inside ``liver``), ``lung_vessels``       refinement of a parent
         (inside the lungs), ``vertebrae_pp_refined`` (inside
         vertebrae or background)
   ====  ===========================================================  ================================

3. A voxel takes a model's label when the model's rank is **strictly higher** than the rank already
   painted there (background has rank 0), and, for refinement layers, when the voxel currently holds one of
   the allowed parent labels. Sources are painted in ascending rank (plan order breaks ties), so equal ranks
   never overwrite each other: the first one wins.
4. **Identity check (ANN-90).** A structure that the base model (``total``/``total_mr``) already labels with an
   identity -- a vertebra level (``vertebrae_L3``), a rib number or a side (``femur_left``) -- keeps the base
   model's identity. Before painting another model, each of its labels is compared with the base model's labels
   of the same family (vertebrae, ribs of one side, ``femur_*``) on the same voxels. When a different base label
   holds the majority of that overlap, the other model's label is renamed to the base label (its voxels and
   rank are kept, so a refined shape still refines) and the disagreement is recorded in
   ``Fused.identity_conflicts`` (labels.json ``qc.warnings`` and ``qc.fusion.identity_conflicts``). On TotalSegmentator
   test case s1357 the ``vertebrae_pp_refined`` subtask numbered L2-L4 one level low; the base model was right.
5. Refinement labels carry a ``part_of:<parent>`` flag (``liver_segment_4`` is ``part_of:liver``) so a
   consumer can union them back into the parent.

Probabilities are not fused in S1 (no model writes them by default); ranks are a deterministic, documented
stand-in until per-structure validation Dice is available to rank sources per structure.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

import numpy as np
import SimpleITK as sitk

from . import ontology
from .runners import ModelResult


@dataclass(frozen=True)
class Layer:
    rank: int
    inside: re.Pattern | None = None  # parent label names a refinement may overwrite
    inside_background: bool = False  # refinement may also grow into background
    part_of: str | None = None
    base: bool = False  # the primary model whose structure identities (level, side) other models must agree with


_LUNG = re.compile(r"^(lung_(upper|middle|lower)_lobe_(left|right)|lung_(left|right))$")
LAYERS: dict[str, Layer] = {
    "totalsegmentator:body": Layer(10),
    "totalsegmentator:body_mr": Layer(10),
    "totalsegmentator:trunk_cavities": Layer(12),
    "moose:clin_ct_body_composition": Layer(20),
    "totalsegmentator:headneck_muscles": Layer(35),
    "moose:clin_ct_peripheral_bones": Layer(40),
    "totalsegmentator:head_glands_cavities": Layer(45),
    "totalsegmentator:headneck_bones_vessels": Layer(45),
    "totalsegmentator:craniofacial_structures": Layer(45),
    "totalsegmentator:total": Layer(50, base=True),
    "totalsegmentator:total_mr": Layer(50, base=True),
    "totalsegmentator:liver_segments": Layer(60, re.compile(r"^liver$"), part_of="liver"),
    "totalsegmentator:lung_vessels": Layer(60, _LUNG, part_of="lung"),
    "totalsegmentator:vertebrae_pp_refined": Layer(60, re.compile(r"^vertebrae_[CTL]\d+$"), inside_background=True),
}
LABEL_RANK: dict[tuple[str, str], int] = {("totalsegmentator:craniofacial_structures", "head"): 11}

# Identity families: structures that differ only by an identity (level, rib number, side). Two labels are
# compared by the identity check only when they are in the same family; first match wins.
_FAMILIES = (
    (re.compile(r"^vertebrae_[CTLS]\d+$"), lambda m: "vertebrae", "level"),
    (re.compile(r"^rib_(left|right)_\d+$"), lambda m: "rib", "level"),
    (re.compile(r"^(.+)_(left|right)$"), lambda m: m.group(1), "side"),
)
IDENTITY_MIN_VOXELS = 20  # less overlap with the base model's family than this is not evidence of disagreement


def identity_family(name: str) -> tuple[str, str] | None:
    """``(family, kind)`` of a structure name, e.g. ``("vertebrae", "level")``, ``("femur", "side")``; None if none."""
    for pat, fam, kind in _FAMILIES:
        m = pat.match(name)
        if m:
            return fam(m), kind
    return None


@dataclass
class Fused:
    labels: sitk.Image  # uint16 canonical ids, same grid as the inputs
    sources: list[str]
    label_sources: dict[int, dict[str, int]]  # canonical id -> {source: voxels kept}
    part_of: dict[int, str]
    discarded: dict[str, int] = field(default_factory=dict)  # source -> predicted voxels not kept
    identity_conflicts: list[dict] = field(default_factory=list)  # other model vs base level/side (kept base)


def layer(source: str) -> Layer:
    if source not in LAYERS:
        raise KeyError(f"no fusion layer defined for '{source}'")
    return LAYERS[source]


def _base_canonical(results: list[ModelResult]) -> np.ndarray | None:
    base = next((r for r in results if layer(r.source).base), None)
    if base is None:
        return None
    arr = sitk.GetArrayViewFromImage(base.labels)
    n = max(int(arr.max()), max(base.classes) if base.classes else 0) + 1
    lut = np.zeros(n, np.uint16)
    for lid, name in base.classes.items():
        if lid < n:
            lut[lid] = ontology.label(name).id
    return lut[arr]


def identity_overrides(r: ModelResult, base_canon: np.ndarray) -> tuple[dict[int, str], list[dict]]:
    """Local ids of ``r`` whose identity disagrees with the base model: ``({local id: base name}, conflicts)``.

    For each label of ``r`` in an identity family, count the base model's labels of the same family on its
    voxels. If the most frequent one is a different label and outnumbers the base voxels of the same label, the
    base model's identity wins."""
    arr = sitk.GetArrayViewFromImage(r.labels)
    if arr.shape != base_canon.shape:
        return {}, []
    by_id = ontology.by_id()
    fam_of_canon = {}
    for lab in ontology.table().values():
        f = identity_family(lab.name)
        if f:
            fam_of_canon[lab.id] = f[0]
    sel = arr > 0
    if not sel.any():
        return {}, []
    local = arr[sel].astype(np.int64)
    base = base_canon[sel].astype(np.int64)
    sizes = np.bincount(local)
    keys, counts = np.unique(local * 65536 + base, return_counts=True)
    overlap: dict[int, dict[int, int]] = {}
    for key, c in zip(keys.tolist(), counts.tolist()):
        lid, bid = divmod(key, 65536)
        if bid:
            overlap.setdefault(lid, {})[bid] = c
    remap: dict[int, str] = {}
    conflicts: list[dict] = []
    for lid, name in sorted(r.classes.items()):
        fk = identity_family(name)
        if fk is None or lid >= len(sizes) or not sizes[lid]:
            continue
        fam, kind = fk
        own_id = ontology.label(name).id
        same_fam = {bid: c for bid, c in overlap.get(lid, {}).items() if fam_of_canon.get(bid) == fam}
        if not same_fam:
            continue
        top, top_n = max(same_fam.items(), key=lambda kv: (kv[1], kv[0] == own_id))
        if top == own_id or top_n < IDENTITY_MIN_VOXELS or top_n <= same_fam.get(own_id, 0):
            continue
        remap[lid] = by_id[top].name
        conflicts.append({"source": r.source, "kind": kind, "subtask_label": name, "base_label": by_id[top].name,
                          "subtask_voxels": int(sizes[lid]), "base_overlap_voxels": int(top_n),
                          "same_label_overlap_voxels": int(same_fam.get(own_id, 0)),
                          "family_overlap": {by_id[b].name: int(c) for b, c in sorted(same_fam.items())},
                          "resolution": "kept base label"})
    return remap, conflicts


def fuse(results: list[ModelResult]) -> Fused:
    if not results:
        raise ValueError("nothing to fuse")
    ref = results[0].labels
    shape = sitk.GetArrayViewFromImage(ref).shape
    fused = np.zeros(shape, np.uint16)
    rank = np.zeros(shape, np.uint8)
    src = np.zeros(shape, np.uint8)
    table = ontology.table()
    order = sorted(range(len(results)), key=lambda k: (layer(results[k].source).rank, k))
    part_of: dict[int, str] = {}
    discarded: dict[str, int] = {}
    conflicts: list[dict] = []
    base_canon = _base_canonical(results)
    for k in order:
        r = results[k]
        if r.labels.GetSize() != ref.GetSize():
            raise ValueError(f"{r.source}: label map grid {r.labels.GetSize()} differs from {ref.GetSize()}")
        L = layer(r.source)
        arr = sitk.GetArrayViewFromImage(r.labels)
        n = max(int(arr.max()), max(r.classes) if r.classes else 0) + 1
        lut = np.zeros(n, np.uint16)
        rlut = np.zeros(n, np.uint8)
        remap: dict[int, str] = {}
        if base_canon is not None and not L.base:
            remap, found = identity_overrides(r, base_canon)
            conflicts.extend(found)
        for lid, name in r.classes.items():
            if lid >= n:
                continue
            lab = ontology.label(remap.get(lid, name))
            lut[lid] = lab.id
            rlut[lid] = LABEL_RANK.get((r.source, name), L.rank)
            if L.part_of:
                part_of[lab.id] = L.part_of
        canon = lut[arr]
        new_rank = rlut[arr]
        write = (canon > 0) & (new_rank > rank)
        if L.inside is not None:
            ok = np.zeros(65536, bool)
            ok[[lab.id for lab in table.values() if L.inside.match(lab.name)]] = True
            ok[0] = L.inside_background
            write &= ok[fused]
        discarded[r.source] = int(np.count_nonzero(canon > 0) - np.count_nonzero(write))
        fused[write] = canon[write]
        rank[write] = new_rank[write]
        src[write] = k + 1
        del canon, new_rank, write
    nsrc = len(results) + 1
    key = fused.astype(np.int64).ravel() * nsrc + src.ravel()
    counts = np.bincount(key)
    label_sources: dict[int, dict[str, int]] = {}
    for kk in np.flatnonzero(counts):
        cid, s = divmod(int(kk), nsrc)
        if cid == 0 or s == 0:
            continue
        label_sources.setdefault(cid, {})[results[s - 1].source] = int(counts[kk])
    out = sitk.GetImageFromArray(fused)
    out.CopyInformation(ref)
    return Fused(out, [r.source for r in results], label_sources, part_of, discarded, conflicts)
