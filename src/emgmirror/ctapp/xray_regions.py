"""X-ray region / view / side resolver (ANN-66, story X2 of docs/ct_platform/XRAY_REFERENCE_BODY.md).

``resolve(metadata)`` turns the whitelisted DICOM tags read by the X-ray intake (ANN-65) into a
*pre-fill* for the per-image confirm form: which MVP region of the reference skeleton to highlight,
which view, and which side. It is a pure function: no I/O apart from reading the vocabulary file
``xray_regions.json`` once, no logging, no mutation of its input.

It never invents information:

* **Side is never defaulted.** A paired region (``laterality: "required"``) with no usable laterality
  tag gets ``side=None`` and ``needs_confirmation=True``. If ``ImageLaterality`` (0020,0062) and
  ``Laterality`` (0020,0060) disagree, neither wins: ``side=None``, ``needs_confirmation=True``.
* **Unknown, ambiguous or out-of-MVP body parts give ``region=None``** and ``needs_confirmation=True``.
  Ambiguous terms (``FOREARM``, ``SPINE``, ...) list their ``candidates``.
* **Free text never resolves.** ``SeriesDescription`` / ``ProtocolName`` / ``StudyDescription`` only
  feed ``suggested``; they never set ``region``, ``view`` or ``side``.

``needs_confirmation`` means "a field the viewer needs could not be filled safely; the form must ask".
The UI still asks the user to press Confirm on every image (spike section 4), whatever this says.

Result keys:

``region``  region id from the vocabulary, or None.
``view``    one of ``VIEWS``: "AP", "PA", "LAT", "OBL" or "unknown".
``side``    "L", "R", "B" (both) or None. Always None for midline regions (chest, pelvis, spine).
``confidence``  one of ``CONFIDENCE_LEVELS`` (see below).
``needs_confirmation``  bool, see above.
``reasons``  list of short plain-English strings explaining every non-trivial decision.
``candidates``  region ids an ambiguous body part could mean (empty otherwise).
``out_of_mvp``  True when the body part is recognised but not supported yet (e.g. SKULL).
``laterality``  the region's laterality policy ("required" / "none") or None.
``suggested``  {"region", "view", "side"} read from free-text descriptions; suggestion only.
``source``  {"region", "view", "side"}: the tag each resolved value came from, or None.

Confidence (``CONFIDENCE_LEVELS``, highest first):

``"high"``    region from a DICOM Defined Term after case / whitespace / punctuation normalisation
              (``" knee"``, ``"L-SPINE"`` count) or an AnatomicRegionSequence code, view known, side
              resolved or not needed, no conflicts.
``"medium"``  as high, but the region came from a vendor / free-text variant of BodyPartExamined
              listed under ``synonyms`` (e.g. ``Lumbar``, ``Hands``), or the view is unknown.
``"low"``     a region was resolved but something must be asked (side missing, side conflict, rib side).
``"none"``    no region (unknown, ambiguous, empty or out of MVP).
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from importlib import resources
from itertools import pairwise
from typing import Any

VOCABULARY_FILE = "xray_regions.json"

VIEWS = ("AP", "PA", "LAT", "OBL", "unknown")
SIDES = ("L", "R", "B")
CONFIDENCE_LEVELS = ("high", "medium", "low", "none")

# ViewPosition (0018,5101) values, normalised (upper-case, non-alphanumerics removed).
_VIEW_MAP = {
    "AP": "AP", "PA": "PA",
    "LL": "LAT", "RL": "LAT", "LAT": "LAT", "LATERAL": "LAT", "LLAT": "LAT", "RLAT": "LAT",
    "LAO": "OBL", "RAO": "OBL", "LPO": "OBL", "RPO": "OBL", "LLO": "OBL", "RLO": "OBL",
    "OBL": "OBL", "OBLIQUE": "OBL",
}

# ImageLaterality / Laterality values (normalised). "U" (unpaired) is kept so it can be reported.
_SIDE_MAP = {
    "L": "L", "LEFT": "L", "LT": "L",
    "R": "R", "RIGHT": "R", "RT": "R",
    "B": "B", "BOTH": "B", "BILATERAL": "B", "BILAT": "B",
    "U": "U", "UNPAIRED": "U",
}

# Free-text tokens (SeriesDescription etc.). Bare "L"/"R" are left out on purpose: "L SPINE".
_TEXT_SIDE = {"LEFT": "L", "LT": "L", "RIGHT": "R", "RT": "R", "BILATERAL": "B", "BILAT": "B", "BOTH": "B"}
_TEXT_VIEW = {"AP": "AP", "PA": "PA", "LAT": "LAT", "LATERAL": "LAT", "OBL": "OBL", "OBLIQUE": "OBL"}

_FREE_TEXT_KEYS = ("SeriesDescription", "ProtocolName", "StudyDescription")


def normalise(value: Any) -> str:
    """Upper-case and drop every non-alphanumeric character ("l-spine " -> "LSPINE")."""
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):  # multi-valued DICOM element: use the first value
        value = value[0] if value else ""
    return re.sub(r"[^A-Z0-9]", "", str(value).upper())


@lru_cache(maxsize=1)
def vocabulary() -> dict:
    """The parsed ``xray_regions.json``."""
    return json.loads(resources.files("emgmirror.ctapp").joinpath(VOCABULARY_FILE).read_text())


@lru_cache(maxsize=1)
def regions() -> dict[str, dict]:
    """Region id -> region entry, in file order."""
    return {r["id"]: r for r in vocabulary()["regions"]}


@lru_cache(maxsize=1)
def _term_index() -> tuple[dict[str, str], dict[str, str], dict[str, list[str]], frozenset[str], dict[str, str]]:
    defined: dict[str, str] = {}
    variants: dict[str, str] = {}
    snomed: dict[str, str] = {}
    for r in vocabulary()["regions"]:
        for t in r["dicom_body_part"]:
            defined[normalise(t)] = r["id"]
        for t in r["synonyms"]:
            variants[normalise(t)] = r["id"]
        for c in r.get("snomed", []):
            snomed[normalise(c)] = r["id"]
    ambiguous = {normalise(k): v for k, v in vocabulary()["ambiguous_terms"].items()}
    out_of_mvp = frozenset(normalise(t) for t in vocabulary()["out_of_mvp_terms"])
    return defined, variants, ambiguous, out_of_mvp, snomed


@lru_cache(maxsize=1)
def _canonical_terms() -> dict[str, str]:
    """Normalised key -> the term as spelled in the vocabulary file, for every BodyPartExamined term it lists
    (Defined Terms, synonyms, ambiguous and out-of-MVP terms). Used so that nothing read from a file is ever
    echoed: only vocabulary spellings leave this module."""
    v = vocabulary()
    out: dict[str, str] = {}
    for r in v["regions"]:
        for t in (*r["dicom_body_part"], *r["synonyms"]):
            out.setdefault(normalise(t), t)
    for t in (*v["ambiguous_terms"], *v["out_of_mvp_terms"]):
        out.setdefault(normalise(t), t)
    return out


def known_body_part(value: Any) -> str | None:
    """The vocabulary spelling of a BodyPartExamined value, or None when the value is not a vocabulary term.

    The X-ray intake (ANN-65) stores only this, never the raw tag value, so a name or other free text typed
    into the tag cannot reach ``intake.json`` or the manifest."""
    key = normalise(value)
    return _canonical_terms().get(key) if key else None


def known_view_position(value: Any) -> str | None:
    """The normalised ViewPosition term (a key of the view table, e.g. "AP", "LL", "RAO"), or None."""
    key = normalise(value)
    return key if key in _VIEW_MAP else None


def known_laterality(value: Any) -> str | None:
    """"L", "R", "B" or "U" for a recognised laterality value, or None."""
    return _SIDE_MAP.get(normalise(value))


def bones(region_id: str, side: str | None, *, include_dimmed: bool = True) -> list[str]:
    """Reference-model structure ids to highlight for a region and resolved side.

    ``side`` "L"/"R" fills ``{s}``; "B" returns both sides. A paired region with no side raises
    ``ValueError``: the caller must ask the user first (no default side).
    """
    return _expand(regions()[region_id], "reference_bones", side, include_dimmed)


def label_names(region_id: str, side: str | None) -> list[str]:
    """ctseg label-table names for a region and resolved side (same side rules as ``bones``)."""
    return _expand(regions()[region_id], "label_names", side, True)


def _expand(region: dict, key: str, side: str | None, include_dimmed: bool) -> list[str]:
    items = [b["id"] if isinstance(b, dict) else b for b in region[key]
             if include_dimmed or not (isinstance(b, dict) and b.get("dimmed"))]
    if not any("{s}" in i for i in items):
        return items
    if side == "B":
        fills = ["left", "right"]
    elif side in ("L", "R"):
        fills = ["left" if side == "L" else "right"]
    else:
        raise ValueError(f"region {region['id']!r} needs a side (L, R or B); got {side!r}")
    out: list[str] = []
    for fill in fills:
        out.extend(i.replace("{s}", fill) for i in items)
    return out


def _resolve_region(metadata: dict, reasons: list[str]) -> tuple[str | None, str | None, list[str], bool, bool]:
    """-> (region, source, candidates, out_of_mvp, exact_defined_term).

    ``reasons`` never quote a value read from the file: only vocabulary spellings (``_canonical_terms``) and
    tag keywords. A misused tag can hold a name, and reasons are shown to users."""
    defined, variants, ambiguous, out_of_mvp, snomed = _term_index()
    term = _canonical_terms()

    # AnatomicRegionSequence (0008,2218) takes priority when present (spike section 3).
    # NOT USED IN PRODUCTION: the ANN-65 intake does not keep this sequence (privacy allowlist), so this path
    # only fires for callers that pass it explicitly (tests). Keep it that way unless the codes are filtered.
    seq = metadata.get("AnatomicRegionSequence") or []
    if isinstance(seq, dict):
        seq = [seq]
    for item in seq if isinstance(seq, (list, tuple)) else []:
        code = normalise(item.get("CodeValue") if isinstance(item, dict) else None)
        if code and code in snomed:
            reasons.append("Region from an AnatomicRegionSequence code in the vocabulary.")
            return snomed[code], "AnatomicRegionSequence", [], False, True
        if code:
            reasons.append("An AnatomicRegionSequence code is not in the vocabulary; it was ignored.")

    key = normalise(metadata.get("BodyPartExamined"))
    if not key:
        reasons.append("BodyPartExamined is missing; the body area must be chosen.")
        return None, None, [], False, False
    if key in defined:
        return defined[key], "BodyPartExamined", [], False, True
    if key in variants:
        reasons.append(f"BodyPartExamined matched {term[key]!r}, a variant of a DICOM term.")
        return variants[key], "BodyPartExamined", [], False, False
    if key in ambiguous:
        cands = list(ambiguous[key])
        reasons.append(f"BodyPartExamined {term[key]!r} is ambiguous; the body area must be chosen.")
        return None, None, cands, False, False
    if key in out_of_mvp:
        reasons.append(f"BodyPartExamined {term[key]!r} is not supported on the reference body yet.")
        return None, None, [], True, False
    reasons.append("BodyPartExamined is not recognised; the body area must be chosen.")
    return None, None, [], False, False


def _resolve_view(metadata: dict, reasons: list[str]) -> tuple[str, str | None]:
    raw = metadata.get("ViewPosition")
    key = normalise(raw)
    if not key:
        reasons.append("ViewPosition is missing; view unknown.")
        return "unknown", None
    if key in _VIEW_MAP:
        return _VIEW_MAP[key], "ViewPosition"
    reasons.append("ViewPosition is not AP, PA, lateral or oblique; view unknown.")
    return "unknown", None


def _read_side(metadata: dict, tag: str, reasons: list[str]) -> str | None:
    raw = metadata.get(tag)
    key = normalise(raw)
    if not key:
        return None
    if key in _SIDE_MAP:
        return _SIDE_MAP[key]
    reasons.append(f"{tag} is not a laterality value; ignored.")
    return None


def _resolve_side(metadata: dict, policy: str | None, reasons: list[str]) -> tuple[str | None, str | None, bool]:
    """-> (side, source, explained). Applies the laterality rules of spike section 3.

    Midline regions (policy "none") ignore laterality tags. ``explained`` is True when a reason
    for a missing side has already been recorded (conflict, or "U").
    """
    if policy == "none":
        return None, None, False
    image = _read_side(metadata, "ImageLaterality", reasons)
    series = _read_side(metadata, "Laterality", reasons)
    if image and series and image != series:
        reasons.append(f"ImageLaterality ({image}) and Laterality ({series}) disagree; the side must be chosen.")
        return None, None, True
    value, source = (image, "ImageLaterality") if image else (series, "Laterality")
    if value == "U":
        reasons.append(f"{source} is U (unpaired); the side must be chosen.")
        return None, None, True
    if value is None:
        return None, None, False
    return value, source, False


def _suggest(metadata: dict) -> dict:
    """Region / view / side hints from free-text descriptions. Never used as resolved values.

    The output holds only vocabulary ids (region id, a ``VIEWS`` code, a ``SIDES`` code), never text from the
    input. The ANN-65 intake runs this on SeriesDescription / ProtocolName in memory (``suggest_from_text``)
    and stores only that output; the raw descriptions are never stored (they can hold names)."""
    defined, variants, *_ = _term_index()
    terms = {**variants, **defined}
    region_hits: list[str] = []
    view = side = None
    for k in _FREE_TEXT_KEYS:
        text = metadata.get(k)
        if not isinstance(text, str) or not text.strip():
            continue
        tokens = [t for t in re.split(r"[^A-Z0-9]+", text.upper()) if t]
        grams = tokens + [a + b for a, b in pairwise(tokens)]
        grams += [a + b + c for a, b, c in zip(tokens, tokens[1:], tokens[2:])]
        for g in grams:
            if g in terms and terms[g] not in region_hits:
                region_hits.append(terms[g])
        for t in tokens:
            view = view or _TEXT_VIEW.get(t)
            side = side or _TEXT_SIDE.get(t)
    return {"region": region_hits[0] if len(region_hits) == 1 else None, "view": view, "side": side}


HINT_SOURCE = "description_hint"


def suggest_from_text(texts: dict) -> dict | None:
    """A storable description hint: ``{suggested_region, suggested_view, suggested_side, source}`` with
    vocabulary ids only (``None`` per field when nothing matched), or ``None`` when nothing matched at all.

    ``texts`` maps free-text tag keywords (SeriesDescription, ProtocolName, StudyDescription) to their values.
    It is read in memory only; nothing from it is returned except vocabulary ids."""
    hint = _suggest({k: v for k, v in (texts or {}).items() if k in _FREE_TEXT_KEYS})
    if not any(hint.values()):
        return None
    return {"suggested_region": hint["region"], "suggested_view": hint["view"], "suggested_side": hint["side"],
            "source": HINT_SOURCE}


def _stored_hint(metadata: dict) -> dict | None:
    """``suggested`` from a stored ``description_hint`` (intake record), keeping only valid vocabulary ids."""
    hint = metadata.get(HINT_SOURCE)
    if not isinstance(hint, dict):
        return None
    region = hint.get("suggested_region")
    view = hint.get("suggested_view")
    side = hint.get("suggested_side")
    return {"region": region if region in regions() else None,
            "view": view if view in VIEWS[:-1] else None,
            "side": side if side in SIDES else None}


def resolve(metadata: dict | None) -> dict:
    """Resolve region, view and side from X-ray metadata. See the module docstring for the contract."""
    md = metadata if isinstance(metadata, dict) else {}
    reasons: list[str] = []

    region, region_src, candidates, out_of_mvp, exact = _resolve_region(md, reasons)
    view, view_src = _resolve_view(md, reasons)

    entry = regions().get(region) if region else None
    policy = entry["laterality"] if entry else None
    # A chest rib series is the one midline case that asks for a side (to emphasise, or both).
    rib_series = bool(entry) and normalise(md.get("BodyPartExamined")) in {
        normalise(t) for t in entry.get("side_prompt_terms", [])}
    side_policy = "required" if rib_series else policy
    side, side_src, explained = _resolve_side(md, side_policy, reasons)

    needs = region is None
    if side_policy == "required" and side is None:
        needs = True
        if not explained:
            what = "which side to emphasise for this rib series" if rib_series else "the side"
            reasons.append(f"No laterality in the file for {entry['display'].lower()}; {what} must be chosen.")
    if region == "elbow":
        reasons.append("Reference elbow bones are partial; the highlighted area is approximate.")

    if region is None:
        confidence = "none"
    elif needs:
        confidence = "low"
    elif not exact or view == "unknown":
        confidence = "medium"
    else:
        confidence = "high"

    return {
        "region": region,
        "view": view,
        "side": side,
        "confidence": confidence,
        "needs_confirmation": needs,
        "reasons": reasons,
        "candidates": candidates,
        "out_of_mvp": out_of_mvp,
        "laterality": policy,
        "suggested": _stored_hint(md) or _suggest(md),
        "source": {"region": region_src, "view": view_src, "side": side_src},
    }
