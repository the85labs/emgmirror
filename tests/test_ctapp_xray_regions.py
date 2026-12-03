"""X-ray region / view / side resolver and vocabulary (ANN-66, story X2). Pure tests, no I/O fixtures."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from emgmirror.ctapp import xray_regions as xr
from emgmirror.ctapp.xray_regions import resolve
from emgmirror.ctseg import ontology

REPO = Path(__file__).resolve().parents[1]
MANIFEST = REPO / "web/ct-viewer/public/demo/whole-skeleton/manifest.json"

MVP_REGIONS = {
    "knee": "required", "hip": "required", "pelvis": "none", "shoulder": "required",
    "elbow": "required", "wrist": "required", "hand": "required", "ankle": "required",
    "foot": "required", "spine_cervical": "none", "spine_thoracic": "none",
    "spine_lumbar": "none", "chest": "none",
}
PAIRED = sorted(r for r, p in MVP_REGIONS.items() if p == "required")
MIDLINE = sorted(r for r, p in MVP_REGIONS.items() if p == "none")


def _md(body=None, view="AP", image_lat=None, lat=None, **extra):
    md = {"BodyPartExamined": body, "ViewPosition": view, "ImageLaterality": image_lat, "Laterality": lat}
    md.update(extra)
    return md


def _manifest_ids() -> set[str]:
    return {s["id"] for s in json.loads(MANIFEST.read_text())["structures"]}


# ---------------------------------------------------------------- vocabulary file (CI drift checks)

def test_vocabulary_has_exactly_the_13_mvp_regions():
    assert {r: e["laterality"] for r, e in xr.regions().items()} == MVP_REGIONS
    for e in xr.regions().values():
        for key in ("id", "display", "laterality", "reference_bones", "label_names", "dicom_body_part", "synonyms"):
            assert e[key], (e["id"], key)


def test_manifest_path_in_vocabulary_matches():
    assert (REPO / xr.vocabulary()["reference_model"]["manifest"]) == MANIFEST


@pytest.mark.parametrize("region", sorted(MVP_REGIONS))
def test_every_reference_bone_exists_in_reference_manifest(region):
    ids = _manifest_ids()
    sides = ["L", "R"] if MVP_REGIONS[region] == "required" else [None]
    for side in sides:
        expanded = xr.bones(region, side)
        assert expanded, region
        missing = sorted(set(expanded) - ids)
        assert not missing, f"{region}/{side}: not in reference manifest: {missing}"
        assert not any("{s}" in b for b in expanded)


@pytest.mark.parametrize("region", sorted(MVP_REGIONS))
def test_every_label_name_exists_in_ctseg_label_table(region):
    table = ontology.table()
    sides = ["L", "R"] if MVP_REGIONS[region] == "required" else [None]
    for side in sides:
        missing = sorted(set(xr.label_names(region, side)) - set(table))
        assert not missing, f"{region}/{side}: not in ctseg label table: {missing}"
        assert all(table[n].kind == "bone" for n in xr.label_names(region, side))


def test_paired_regions_template_both_vocabularies_and_midline_do_not():
    for rid, e in xr.regions().items():
        bones = [b["id"] for b in e["reference_bones"]]
        templated = any("{s}" in b for b in bones) and any("{s}" in n for n in e["label_names"])
        assert templated == (e["laterality"] == "required"), rid


def test_terms_are_unambiguous_across_regions_and_lists():
    owner: dict[str, str] = {}
    for rid, e in xr.regions().items():
        for t in e["dicom_body_part"] + e["synonyms"]:
            k = xr.normalise(t)
            assert owner.setdefault(k, rid) == rid, f"{t!r} maps to {owner[k]} and {rid}"
        for t in e["dicom_body_part"]:
            assert t == t.upper() and t.replace(" ", "") == t, f"Defined Term not upper-case: {t!r}"
    voc = xr.vocabulary()
    for t, cands in voc["ambiguous_terms"].items():
        assert xr.normalise(t) not in owner, t
        assert set(cands) <= set(MVP_REGIONS), t
    for t in voc["out_of_mvp_terms"]:
        assert xr.normalise(t) not in owner, t
        assert xr.normalise(t) not in {xr.normalise(a) for a in voc["ambiguous_terms"]}, t


def test_lumbar_includes_l6_and_elbow_uses_partial_bones():
    assert "vertebra_l6" in xr.bones("spine_lumbar", None)
    assert "vertebrae_L6" not in xr.label_names("spine_lumbar", None)  # label table has no L6
    assert xr.bones("elbow", "L") == ["humerus_left", "radius_left", "ulna_left"]


def test_bones_side_rules():
    assert xr.bones("knee", "R") == ["femur_right", "patella_right", "tibia_right", "fibula_right"]
    both = xr.bones("knee", "B")
    assert set(both) == {f"{b}_{s}" for b in ("femur", "patella", "tibia", "fibula") for s in ("left", "right")}
    with pytest.raises(ValueError):
        xr.bones("knee", None)  # never a default side
    assert "vertebra_t1" in xr.bones("chest", None)
    assert "vertebra_t1" not in xr.bones("chest", None, include_dimmed=False)


# ---------------------------------------------------------------- every region resolves

# (BodyPartExamined Defined Term, expected region)
DEFINED_TERMS = [
    ("KNEE", "knee"), ("PATELLA", "knee"),
    ("HIP", "hip"),
    ("PELVIS", "pelvis"), ("SSPINE", "pelvis"), ("SACRUM", "pelvis"), ("COCCYX", "pelvis"),
    ("SHOULDER", "shoulder"), ("CLAVICLE", "shoulder"), ("SCAPULA", "shoulder"),
    ("ELBOW", "elbow"),
    ("WRIST", "wrist"),
    ("HAND", "hand"), ("FINGER", "hand"), ("THUMB", "hand"),
    ("ANKLE", "ankle"), ("CALCANEUS", "ankle"),
    ("FOOT", "foot"), ("TOE", "foot"),
    ("CSPINE", "spine_cervical"),
    ("TSPINE", "spine_thoracic"),
    ("LSPINE", "spine_lumbar"), ("LSSPINE", "spine_lumbar"),
    ("CHEST", "chest"), ("THORAX", "chest"),
]


def test_defined_term_table_covers_every_region():
    assert {r for _, r in DEFINED_TERMS} == set(MVP_REGIONS)


@pytest.mark.parametrize("term,region", DEFINED_TERMS)
def test_defined_terms_resolve(term, region):
    side = "L" if MVP_REGIONS[region] == "required" else None
    r = resolve(_md(term, "AP", image_lat=side))
    assert r["region"] == region
    assert r["laterality"] == MVP_REGIONS[region]
    assert r["source"]["region"] == "BodyPartExamined"
    assert r["side"] == side
    assert r["needs_confirmation"] is False
    assert r["confidence"] == "high"
    assert r["out_of_mvp"] is False


@pytest.mark.parametrize("region", PAIRED)
@pytest.mark.parametrize("tag", ["ImageLaterality", "Laterality"])
@pytest.mark.parametrize("value,side", [("L", "L"), ("R", "R"), ("B", "B")])
def test_paired_region_reads_side_from_either_tag(region, tag, value, side):
    term = xr.regions()[region]["dicom_body_part"][0]
    # Laterality (0020,0060) has no "B" Defined Term, but it is accepted rather than dropped.
    r = resolve({"BodyPartExamined": term, "ViewPosition": "AP", tag: value})
    assert r["side"] == side
    assert r["source"]["side"] == tag
    assert r["needs_confirmation"] is False


@pytest.mark.parametrize("region", PAIRED)
@pytest.mark.parametrize("image_lat,lat", [(None, None), ("", ""), ("U", None), ("  ", None), ("X", None)])
def test_paired_region_missing_laterality_never_defaults(region, image_lat, lat):
    term = xr.regions()[region]["dicom_body_part"][0]
    r = resolve(_md(term, "AP", image_lat, lat))
    assert r["region"] == region
    assert r["side"] is None
    assert r["needs_confirmation"] is True
    assert r["confidence"] == "low"
    assert any("side must be chosen" in s for s in r["reasons"]), r["reasons"]


@pytest.mark.parametrize("region", MIDLINE)
@pytest.mark.parametrize("image_lat,lat", [(None, None), ("L", None), ("R", "L"), ("U", None), ("B", "B")])
def test_midline_regions_ignore_laterality(region, image_lat, lat):
    term = xr.regions()[region]["dicom_body_part"][0]
    r = resolve(_md(term, "PA", image_lat, lat))
    assert r["region"] == region
    assert r["side"] is None
    assert r["source"]["side"] is None
    assert r["needs_confirmation"] is False
    assert r["confidence"] == "high"
    assert not any("disagree" in s for s in r["reasons"])


# ---------------------------------------------------------------- conflicts

@pytest.mark.parametrize("image_lat,lat", [("L", "R"), ("R", "L"), ("B", "L"), ("U", "R"), ("left", "R")])
def test_conflicting_laterality_asks_and_never_picks(image_lat, lat):
    r = resolve(_md("KNEE", "LAT", image_lat, lat))
    assert r["region"] == "knee"
    assert r["side"] is None
    assert r["needs_confirmation"] is True
    assert r["confidence"] == "low"
    assert any("disagree" in s for s in r["reasons"]), r["reasons"]


def test_agreeing_tags_are_not_a_conflict():
    r = resolve(_md("wrist", "PA", "R", "r"))
    assert (r["side"], r["needs_confirmation"], r["source"]["side"]) == ("R", False, "ImageLaterality")


# ---------------------------------------------------------------- unknown / ambiguous / out of MVP

@pytest.mark.parametrize("body", [None, "", "   ", "GIBBERISH", "KNIE", "Röntgen Knie", 42, ["", "x"]])
def test_unknown_body_part(body):
    r = resolve(_md(body, "AP", "L"))
    assert r["region"] is None
    assert r["needs_confirmation"] is True
    assert r["confidence"] == "none"
    assert r["candidates"] == []
    assert r["out_of_mvp"] is False
    assert r["reasons"]
    assert r["side"] == "L"  # read from the file for pre-fill, not defaulted


@pytest.mark.parametrize("body,candidates", [
    ("FOREARM", ["elbow", "wrist"]), ("HUMERUS", ["shoulder", "elbow"]), ("FEMUR", ["hip", "knee"]),
    ("TIBIA", ["knee", "ankle"]), ("SPINE", ["spine_cervical", "spine_thoracic", "spine_lumbar"]),
    ("WHOLESPINE", ["spine_cervical", "spine_thoracic", "spine_lumbar"]), ("NECK", ["spine_cervical"]),
    ("EXTREMITY", []), ("ARM", ["shoulder", "elbow", "wrist", "hand"]), ("LEG", ["hip", "knee", "ankle", "foot"]),
    ("UPRLIMB", ["shoulder", "elbow", "wrist", "hand"]), ("lower limb", ["hip", "knee", "ankle", "foot"]),
])
def test_ambiguous_terms_ask_with_candidates(body, candidates):
    r = resolve(_md(body, "AP", "R"))
    assert r["region"] is None
    assert r["candidates"] == candidates
    assert r["needs_confirmation"] is True
    assert r["confidence"] == "none"
    assert any("ambiguous" in s for s in r["reasons"])


@pytest.mark.parametrize("body", ["SKULL", "Head", "ABDOMEN", "KUB", "BREAST", "JAW", "TMJ", "dental"])
def test_out_of_mvp(body):
    r = resolve(_md(body, "AP"))
    assert r["region"] is None
    assert r["out_of_mvp"] is True
    assert r["needs_confirmation"] is True
    assert r["confidence"] == "none"
    assert r["side"] is None


@pytest.mark.parametrize("metadata", [None, {}, "KNEE", [], {"Unrelated": 1}])
def test_empty_or_bad_input(metadata):
    r = resolve(metadata)
    assert r["region"] is None and r["view"] == "unknown" and r["side"] is None
    assert r["needs_confirmation"] is True and r["confidence"] == "none"


# ---------------------------------------------------------------- views

@pytest.mark.parametrize("raw,view", [
    ("AP", "AP"), ("PA", "PA"), ("ap", "AP"), (" pa ", "PA"),
    ("LL", "LAT"), ("RL", "LAT"), ("LAT", "LAT"), ("Lateral", "LAT"),
    ("LAO", "OBL"), ("RAO", "OBL"), ("LPO", "OBL"), ("RPO", "OBL"), ("LLO", "OBL"), ("RLO", "OBL"),
    ("OBL", "OBL"), ("oblique", "OBL"),
    (None, "unknown"), ("", "unknown"), ("AXIAL", "unknown"), ("XYZ", "unknown"),
])
def test_views(raw, view):
    r = resolve(_md("CHEST", raw))
    assert r["view"] == view
    assert r["view"] in xr.VIEWS
    if view == "unknown":
        assert r["confidence"] == "medium"
        assert r["source"]["view"] is None
        assert r["needs_confirmation"] is False  # a view is not needed to place a region
    else:
        assert r["confidence"] == "high"
        assert r["source"]["view"] == "ViewPosition"


# ---------------------------------------------------------------- casing / whitespace / variants

@pytest.mark.parametrize("raw,region,confidence", [
    ("knee", "knee", "high"), ("  Knee  ", "knee", "high"), ("KNEE\n", "knee", "high"),
    ("l-spine", "spine_lumbar", "high"), ("L SPINE", "spine_lumbar", "high"), ("L_SPINE", "spine_lumbar", "high"),
    ("c spine", "spine_cervical", "high"), ("T-Spine", "spine_thoracic", "high"),
    ("Lumbar", "spine_lumbar", "medium"), ("Lumbar Spine", "spine_lumbar", "medium"),
    ("Cervical spine", "spine_cervical", "medium"), ("thoracic", "spine_thoracic", "medium"),
    ("HANDS", "hand", "medium"), ("Fingers", "hand", "medium"), ("feet", "foot", "medium"),
    ("Toes", "foot", "medium"), ("ankles", "ankle", "medium"), ("Knees", "knee", "medium"),
    ("Hip joint", "hip", "medium"), ("shoulders", "shoulder", "medium"), ("Elbows", "elbow", "medium"),
    ("wrists", "wrist", "medium"), ("Pelvic", "pelvis", "medium"), ("CXR", "chest", "medium"),
    ("Chest X-Ray", "chest", "medium"), ("scaphoid", "wrist", "medium"), ("heel", "ankle", "medium"),
    (["KNEE"], "knee", "high"),
])
def test_casing_whitespace_and_free_text_variants(raw, region, confidence):
    side = "R" if MVP_REGIONS[region] == "required" else None
    r = resolve(_md(raw, "AP", side))
    assert (r["region"], r["confidence"], r["needs_confirmation"]) == (region, confidence, False)


@pytest.mark.parametrize("raw,side", [("l", "L"), (" R ", "R"), ("Left", "L"), ("right", "R"), ("both", "B"),
                                      ("BILATERAL", "B")])
def test_laterality_value_variants(raw, side):
    r = resolve(_md("FOOT", "AP", raw))
    assert r["side"] == side


def test_bilateral_paired_region_highlights_both():
    r = resolve(_md("KNEE", "AP", "B"))
    assert r["side"] == "B" and not r["needs_confirmation"]
    assert {"femur_left", "femur_right"} <= set(xr.bones(r["region"], r["side"]))


# ---------------------------------------------------------------- chest rib series

@pytest.mark.parametrize("image_lat,side,needs", [(None, None, True), ("L", "L", False), ("B", "B", False),
                                                  ("L", None, True)])
def test_rib_series_asks_for_side(image_lat, side, needs):
    lat = "R" if (image_lat, side) == ("L", None) else None
    r = resolve(_md("RIB", "AP", image_lat, lat))
    assert r["region"] == "chest"
    assert (r["side"], r["needs_confirmation"]) == (side, needs)
    if needs:
        assert r["confidence"] == "low"


# ---------------------------------------------------------------- free text: suggestion only

def test_series_description_only_suggests():
    r = resolve({"BodyPartExamined": None, "ViewPosition": None,
                 "SeriesDescription": "KNEE LAT RT", "StudyDescription": "XR knee"})
    assert r["region"] is None and r["side"] is None and r["view"] == "unknown"
    assert r["needs_confirmation"] is True
    assert r["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}


def test_free_text_suggestion_spine_and_ambiguity():
    assert resolve({"SeriesDescription": "L-Spine AP"})["suggested"]["region"] == "spine_lumbar"
    assert resolve({"SeriesDescription": "Lumbar spine lateral"})["suggested"] == {
        "region": "spine_lumbar", "view": "LAT", "side": None}
    assert resolve({"SeriesDescription": "Knee and ankle left"})["suggested"]["region"] is None
    assert resolve({"SeriesDescription": None})["suggested"] == {"region": None, "view": None, "side": None}


def test_free_text_never_overrides_tags():
    r = resolve(_md("WRIST", "PA", "L", SeriesDescription="RIGHT KNEE LAT"))
    assert (r["region"], r["view"], r["side"]) == ("wrist", "PA", "L")
    assert r["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}


# ---------------------------------------------------------------- AnatomicRegionSequence

def test_anatomic_region_sequence_takes_priority():
    r = resolve(_md("CHEST", "LAT", "L", AnatomicRegionSequence=[{"CodeValue": "T-D9200",
                                                                     "CodingSchemeDesignator": "SRT"}]))
    assert r["region"] == "knee" and r["source"]["region"] == "AnatomicRegionSequence"
    assert r["confidence"] == "high"


def test_unknown_anatomic_region_code_falls_back_to_body_part():
    r = resolve(_md("ELBOW", "AP", "R", AnatomicRegionSequence=[{"CodeValue": "999"}]))
    assert r["region"] == "elbow" and r["source"]["region"] == "BodyPartExamined"
    assert any("not in the vocabulary" in s for s in r["reasons"])
    assert any("partial" in s for s in r["reasons"])


# ---------------------------------------------------------------- contract

def test_result_contract_and_purity():
    md = _md(" knee ", "ll", "L", "L", SeriesDescription="knee")
    before = copy.deepcopy(md)
    r = resolve(md)
    assert md == before
    assert set(r) >= {"region", "view", "side", "confidence", "needs_confirmation", "reasons"}
    assert r["confidence"] in xr.CONFIDENCE_LEVELS
    assert r["side"] in (*xr.SIDES, None)
    json.dumps(r)
    assert resolve(md) == r


# ---------------------------------------------------------------- privacy (R4): reasons never echo file values

NAMES = ("JOHN DOE", "RAVI KUMAR", "Doe^John", "ZZPHINAME")


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("tag", ["BodyPartExamined", "ViewPosition", "ImageLaterality", "Laterality"])
def test_reasons_never_echo_raw_tag_values(tag, name):
    md = {"BodyPartExamined": "KNEE", "ViewPosition": "AP", "ImageLaterality": "L", tag: name}
    r = resolve(md)
    text = json.dumps(r)
    assert name.upper() not in text.upper()
    for part in name.replace("^", " ").split():
        assert part.upper() not in text.upper()


def test_reasons_never_echo_unknown_anatomic_region_codes():
    r = resolve({"AnatomicRegionSequence": [{"CodeValue": "JOHNDOE42"}], "BodyPartExamined": "KNEE"})
    assert "JOHNDOE42" not in json.dumps(r)
    assert any("not in the vocabulary" in s for s in r["reasons"])


def test_variant_reasons_quote_the_vocabulary_spelling():
    r = resolve({"BodyPartExamined": " knee joint "})
    assert r["region"] == "knee"
    assert any("'KNEE JOINT'" in s for s in r["reasons"]), r["reasons"]
    assert not any("knee joint" in s for s in r["reasons"])


@pytest.mark.parametrize("raw, term", [
    ("knee", "KNEE"), (" l-spine", "LSPINE"), ("Knee Joint", "KNEE JOINT"), ("upper limb", "UPPER LIMB"),
    ("skull", "SKULL"), ("JOHN DOE", None), ("RAVI KUMAR", None), ("", None), (None, None), (["HIP", "X"], "HIP"),
])
def test_known_body_part_returns_only_vocabulary_spellings(raw, term):
    assert xr.known_body_part(raw) == term


@pytest.mark.parametrize("raw, term", [("AP", "AP"), ("ll", "LL"), ("R-A-O", "RAO"), ("JOHN DOE", None), (None, None)])
def test_known_view_position(raw, term):
    assert xr.known_view_position(raw) == term


@pytest.mark.parametrize("raw, side", [("L", "L"), ("right", "R"), ("U", "U"), ("B", "B"), ("JOHN", None), (None, None)])
def test_known_laterality(raw, side):
    assert xr.known_laterality(raw) == side


# ---------------------------------------------------------------- description hint (ANN-67 A3)

def test_suggest_from_text_returns_vocabulary_ids_only():
    hint = xr.suggest_from_text({"SeriesDescription": "RAVI KUMAR KNEE LAT RT", "PatientName": "KNEE"})
    assert hint == {"suggested_region": "knee", "suggested_view": "LAT", "suggested_side": "R",
                    "source": "description_hint"}
    assert "RAVI" not in json.dumps(hint) and "KUMAR" not in json.dumps(hint)


@pytest.mark.parametrize("texts", [{}, None, {"SeriesDescription": "JOHN DOE"}, {"PatientName": "KNEE LAT RT"}])
def test_suggest_from_text_nothing_matched(texts):
    assert xr.suggest_from_text(texts) is None


def test_stored_hint_feeds_suggested_but_never_resolves():
    md = {"BodyPartExamined": None, "description_hint": xr.suggest_from_text({"ProtocolName": "KNEE LAT RT"})}
    r = resolve(md)
    assert r["suggested"] == {"region": "knee", "view": "LAT", "side": "R"}
    assert r["region"] is None and r["side"] is None and r["view"] == "unknown" and r["needs_confirmation"]


def test_stored_hint_with_foreign_values_is_dropped():
    r = resolve({"description_hint": {"suggested_region": "JOHN DOE", "suggested_view": "X", "suggested_side": "Q"}})
    assert r["suggested"] == {"region": None, "view": None, "side": None}
    assert "JOHN" not in json.dumps(r)
