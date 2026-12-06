# X-ray on a reference 3D body: spike (ANN-57)

Research use only. Not for diagnosis, treatment or surgical planning. This spike covers docs only: no
product code, and no model files were downloaded or committed.

Status: spike written 2026-11-29. The recommendation needs product sign-off on the open questions in §8.
A legal reviewer should confirm the licence verdicts in §1 before a paid launch.

## 0. The question and the honest answer

A single radiograph is a 2D projection. It cannot give the patient's own 3D anatomy, and this feature will
not try to. The fastest honest product is:

1. Show a **standard reference skeleton**, always labelled *"Reference anatomy, not your bones"*.
2. Highlight the **region** the X-ray was taken of (knee, wrist, lumbar spine, and so on) and the side.
3. Show the **original X-ray pixels**, unaltered apart from display windowing, as a flat textured plane
   next to that region, or side by side with the model.

There is no registration, no 2D-to-3D reconstruction, no measurement and no finding. The plane's position
and size give context only. They are not a fit to the patient.

The fastest path reuses an asset that is already in this repository: the BoneHub Visible Human
whole-skeleton demo in `web/ct-viewer/public/demo/whole-skeleton/` (CC BY 4.0, 143 per-bone meshes with
left and right separate, a 5.2 MB meshopt `combined_web.glb`, and an S2 v1 manifest the viewer already reads).
See §2.

## 1. Reference model shortlist

### How the licences were checked

Outbound access from this session was limited. These pages were **fetched directly**: GitHub pages
(Z-Anatomy `License.txt`, BoneHub `Public-Datasets` issue #7, BoneHub `Educational-Atlas`, TotalSegmentator
README, the Moerman BodyParts3D mirror) and the `ashemag/human-atlas` attribution file. Direct fetches of
`huggingface.co`, `dbarchive.biosciencedbc.jp`, `lifesciencedb.jp`, `3d.nih.gov`, `hubmapconsortium.github.io`
and `dicom.nema.org` were blocked by the session's network policy. For those primary pages this document
relies on **search-engine extracts of the primary page**, and says so. Anything supported only by secondary
sources, or not at all, is marked **UNVERIFIED**. Before launch, someone should re-open each primary licence
page in a browser and save a dated PDF copy in the acquisition record (DATASET_CATALOG.md §"Terms/access").

### Summary table

| # | Candidate | Licence (as verified) | Commercial use / modification | Share-alike / attribution | Coverage | Naming / ontology | Format, size | Verdict |
|---|---|---|---|---|---|---|---|---|
| A | **BoneHub Visible Human 3D models** (`02_Female` already in repo; `01_Male` also published) | **CC BY 4.0** (HF dataset card, search extract; BoneHub-owned GitHub issue #7, fetched: "CC BY 4.0", commercial use "allowed"). Upstream: NLM Visible Human (2019 Terms and Conditions, acknowledgement required; current commercial wording **UNVERIFIED**) | Yes / yes | No share-alike. Attribution to BoneHub dataset DOI `10.57967/hf/10464` + source paper DOI `10.1038/s41597-022-01905-2` + NLM acknowledgement; indicate changes (we decimated) | Whole skeleton, 143 structures in `02_Female`: individual carpals, metacarpals 1–5, phalanges per ray, tarsals, metatarsals, ribs, C1–L5 (+L6 in this subject), sacrum, hip bones, skull split cranium/mandible. Left and right separate. **Gaps:** both elbows `partial` (source surfaces truncated at the joint), phalanges grouped per ray, no hyoid, no costal cartilage, no coccyx | Plain English ids (`femur_left`, `vertebra_l3`); no FMA/TA2 ids | STL/IGES/STEP upstream; repo copy is GLB, 26 MB per-bone + 5.2 MB combined meshopt | **Recommended** |
| B | **BodyParts3D** (DBCLS, release 4.0) | **CC BY 4.0** per the current DBCLS licence page, updated 2025-02-27 (search extract of `dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html`; corroborated by the fetched `human-atlas` attribution file). Older releases (≤3.0) and the OBJ file comments say **CC BY-SA 2.1 JP** | Yes / yes (under CC BY 4.0) | Credit line: "BodyParts3D, © The Database Center for Life Science licensed under CC Attribution 4.0 International". If any ≤3.0 file or a third-party mirror (e.g. the Moerman STL mirror, which still states CC BY-SA 2.1 JP) is used, share-alike applies | Whole body, one idealised adult male (from the TARO MRI set), many organs and the skeleton. Per-bone and left/right separate in the FMA tables (e.g. FMA16586 "Right hip bone", FMA24474 "Right femur"). Carpal/phalanx granularity **UNVERIFIED** | **FMA IDs**. Release 4.0 renames files to `FJxxxx` and maps them to FMA concepts in `isa_parts_list_e.txt`; release 3.0 files are named `FMA<id>` | Wavefront OBJ; 99 %-reduced IS-A zip ≈136 MB, 2,234 entries (search extract). Needs conversion + decimation to GLB | **Fallback** |
| C | **Z-Anatomy** | **CC BY-SA 4.0** (fetched `License.txt`). Contains models under **CC BY-NC-SA 4.0 (inner ear)** and **CC BY-NC 4.0 (kidney)** (fetched README) | Mixed. Mostly yes / yes; NC parts **no** | **Share-alike**: derived meshes must be released under CC BY-SA 4.0. Whether that reaches the app around them needs legal review. NC parts must be excluded | Whole body (BodyParts3D-derived, plus extra models). Left/right separation and file split **UNVERIFIED** | **TA2-2019** names (matches the TA2 layer in ANATOMY_LABELING_LAYERS.md) | Blender `.blend` app template; size **UNVERIFIED** | Reject as primary (share-alike, NC parts, Blender-only) |
| D | **Open Anatomy / Anatomography-derived sets**: Open3DModel (anatomytool.org), SPL atlases (openanatomy.org), the Anatomography site | Open3DModel skeleton: **CC BY-SA** (search extract of anatomytool.org; version **UNVERIFIED**). SPL Knee Atlas: "3D Slicer License section B" (search extract); terms **UNVERIFIED**. Anatomography website: "Commercial: No" (Wikipedia; refers to the site, not the BodyParts3D data) | Open3DModel: yes with SA. SPL: **UNVERIFIED** | Open3DModel: share-alike. SPL: check Slicer licence B text | Open3DModel: skeleton plus regional sub-models (upper limb, lower limb, skull). SPL atlases are regional (knee, from MRI), not a whole skeleton | Open3DModel: English labels (TA-based, **UNVERIFIED**). SPL: atlas labels | `.blend`, `.obj`, zipped `.glb` (availability per part **UNVERIFIED**) | Reject (share-alike, or regional only) |
| E | **NIH 3D** (formerly NIH 3D Print Exchange), e.g. `3DPX-016838` "Human Skeleton" by MySegmenter | **Per entry.** `3DPX-016838` lists **CC-BY**, version 2 (search extract). Site terms: licence varies by entry and NIH 3D does not enforce licences (search extract of `3d.nih.gov/terms`) | CC-BY entries: yes / yes | Attribution per entry. Each entry needs its own provenance review | `3DPX-016838`: full skeleton from one full-body CT. The Sketchfab copy says the bones were separated and **laid out for forensic analysis**, not articulated. Per-bone naming and L/R **UNVERIFIED** | None known | STL/OBJ typical; size **UNVERIFIED** | Reject (not an articulated body; provenance per entry) |
| F | **This repo's pipeline on a public TotalSegmentator subject** (e.g. `s0024`, the hosted demo) | Dataset v2.0.1 (Zenodo 10047292) reported as **CC BY 4.0** (deploy/ctapp/README.md; third-party EVA docs; Zenodo licence field **UNVERIFIED** directly). **v3 Zenodo rights field is blank: blocker** (DATASET_CATALOG.md). `total` weights Apache-2.0 (README fetched) | Yes / yes for v2 data and `total` weights | Attribution (cite paper and dataset) | **Insufficient for this feature.** `total` gives humerus, scapula, clavicle, femur, hip, sacrum, vertebrae, ribs, sternum, skull. Radius, ulna, carpals, hand, patella, tibia, fibula, tarsals and foot come only from `appendicular_bones` (**licence required**, non-commercial free; commercial by contact, README fetched) or MOOSE (excluded from the hosted image). Most subjects are trunk scans, not head to toe | App label names (`clavicula_left`, `vertebrae_L1`) | GLB from our mesher, size depends on subject | Reject for MVP. Keep as a future "own pipeline" path once licensed limb models exist |

### Notes per candidate

**A. BoneHub Visible Human.** The repo already holds `02_Female` as the viewer's whole-skeleton demo,
converted to glTF (+Y up from patient LPS, metres) with per-structure QC and `source_status`. The six arm
bones carry `source_status: partial` with the reason that elbow articulation is unverified in the source
mesh (manifest). For an X-ray reference body this matters only for the **elbow** region (see §3 and §8).
The subject has a sixth lumbar vertebra (`vertebra_l6`), a common transitional variant. Copy must never
count vertebrae on the reference body. BoneHub's `Educational-Atlas` site calls the models "intended for
educational purposes only". That is a disclaimer, not a licence term; the dataset licence is CC BY 4.0.
Sources: [HF dataset](https://huggingface.co/datasets/BoneHub/visible-human-3d-models) (DOI
[10.57967/hf/10464](https://doi.org/10.57967/hf/10464)); [BoneHub Public-Datasets issue #7](https://github.com/BoneHub/Public-Datasets/issues/7);
[BoneHub Educational-Atlas](https://github.com/BoneHub/Educational-Atlas); source CT paper
[10.1038/s41597-022-01905-2](https://doi.org/10.1038/s41597-022-01905-2); [NLM Visible Human getting data](https://www.nlm.nih.gov/research/visible/getting_data.html)
(as of July 2019 the NLM Data License was replaced by Terms and Conditions; acknowledgement of NLM is
expected; exact current commercial wording **UNVERIFIED**).

**B. BodyParts3D.** This is the only shortlisted whole-skeleton set with a real ontology (FMA). Its licence
moved from CC BY-SA 2.1 JP to CC BY 4.0. Download only from the official DBCLS archive and record the date,
release and licence page snapshot, because mirrors and the OBJ headers still carry the old share-alike text.
It is one idealised MRI-derived male, so bone shapes are smoother than CT-derived meshes. Sources:
[DBCLS licence page](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html);
[DBCLS download](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/download.html);
[README_e (LATEST)](https://dbarchive.biosciencedbc.jp/data/bodyparts3d/LATEST/README_e.html);
[human-atlas ATTRIBUTION.md](https://github.com/ashemag/human-atlas/blob/main/public/ATTRIBUTION.md);
[Moerman STL mirror (still CC BY-SA 2.1 JP)](https://github.com/Kevin-Mattheus-Moerman/BodyParts3D);
Mitsuhashi et al. 2009, [doi:10.1093/nar/gkn613](https://doi.org/10.1093/nar/gkn613).

**C. Z-Anatomy.** Its TA2 naming is attractive, but share-alike plus embedded NC models make it a poor base
for a paid product. Sources: [Models-of-human-anatomy](https://github.com/Z-Anatomy/Models-of-human-anatomy),
[License.txt](https://github.com/Z-Anatomy/Models-of-human-anatomy/blob/master/License.txt).

**D. Open Anatomy / Anatomography-derived.** Sources: [Open3DModel](https://anatomytool.org/node/63858),
[Open3DModel about](https://anatomytool.org/node/63904), [SPL Knee Atlas](https://openanatomy.org/atlas-pages/atlas-spl-knee.html),
[Anatomography (Wikipedia)](https://en.wikipedia.org/wiki/Anatomography).

**E. NIH 3D.** Sources: [3DPX-016838](https://3d.nih.gov/entries/3DPX-016838), [NIH 3D terms](https://3d.nih.gov/terms),
[Sketchfab copy](https://sketchfab.com/3d-models/human-skeleton-911b9df7e7834175b69b4840ea15e054).

**F. Own pipeline.** Sources: [TotalSegmentator README](https://github.com/wasserth/TotalSegmentator),
[Zenodo 10047292](https://zenodo.org/records/10047292), [deploy/ctapp/README.md](../../deploy/ctapp/README.md),
[DATASET_CATALOG.md](DATASET_CATALOG.md).

## 2. Recommendation

**Primary: BoneHub Visible Human `02_Female`, using the GLB and manifest already in
`web/ct-viewer/public/demo/whole-skeleton/`.**

Reasons:

- **Licence.** CC BY 4.0 allows commercial use and modification with attribution only, with no share-alike.
  This is the cleanest fit for a paid product among the candidates with full per-bone coverage.
- **Coverage.** It is the only candidate that is already per-bone, left/right-separate and complete for every
  MVP region apart from the partial elbows: individual carpals, metacarpals, per-ray phalanges, tarsals and
  per-level vertebrae.
- **Zero new asset work.** The asset is already converted, decimated (≤12k triangles per structure),
  meshopt-compressed (5.2 MB), oriented in the viewer's coordinate contract, and loaded by the existing
  viewer. Story X5 only needs node names, which match manifest `id`s.
- **Honesty.** It is a real CT-derived human skeleton, documented as such, with known limits already
  recorded per structure (`source_status`).

Obligations: show attribution for BoneHub (dataset DOI), the source CT paper, and NLM in an "About this
model" panel and in any download; state that meshes were decimated and converted; keep `SOURCE.txt` next to
the asset. Before paid launch, a legal reviewer should confirm the NLM Visible Human Terms and Conditions
for commercial derivative use (UNVERIFIED here).

**Fallback: BodyParts3D release 4.0 under CC BY 4.0**, downloaded from the official DBCLS archive. Use it if
(a) legal review finds a problem with the Visible Human upstream terms, (b) product decides the partial
elbows are unacceptable, or (c) we want FMA identity on every reference bone. Cost: about 1–2 days to select
the skeletal FMA concepts, convert OBJ to GLB in LPS-equivalent orientation, decimate, and write a manifest.
For (b) alone, a narrower fix is to take only the elbow bones from BodyParts3D. Mixing two bodies in one
scene would look wrong, though, so the better option is to swap the whole body.

**Rejected for MVP:** Z-Anatomy and Open3DModel (share-alike; Z-Anatomy also has NC parts), NIH 3D
`3DPX-016838` (disarticulated layout; provenance per entry), and own-pipeline TotalSegmentator meshes (no
forearm, hand, leg or foot without a licensed task; the v3 data licence is blank).

## 3. MVP X-ray region vocabulary

Naming follows the recommended model's manifest `id`s (BoneHub). The second bone column gives the app's
label-table `local_name` from [`anatomy_mapping_candidates.csv`](anatomy_mapping_candidates.csv), so results
and reference body can share one crosswalk. **The two vocabularies differ** (`clavicle_left` vs
`clavicula_left`, `vertebra_l1` vs `vertebrae_L1`, `rib_1_left` vs `rib_left_1`, individual carpals vs grouped
`carpal_left`, `metacarpal_1_left` vs grouped `metacarpal_left`). The region file should store both and must
not rename either one. Following ANATOMY_LABELING_LAYERS.md, a region id is a **display and lookup key, not an
anatomy identity**; TA2/FMA ids can be attached later.

`{s}` = `left` or `right`, filled from the resolved laterality. "Focus" is the part of a long bone the
camera frames (proximal/distal third). It is computed from the mesh bounding box, not from separate meshes.

| region_id | Display | Laterality | BoneHub ids (recommended model) | App `local_name` (label table) | DICOM BodyPartExamined (0018,0015) that resolve here | Typical views |
|---|---|---|---|---|---|---|
| `knee` | Knee | required | `femur_{s}` (distal focus), `patella_{s}`, `tibia_{s}` (proximal), `fibula_{s}` (proximal) | `femur_{s}`, `patella_{s}`, `tibia_{s}`, `fibula_{s}` | `KNEE`; `PATELLA`† | AP, lateral, skyline |
| `hip` | Hip | required | `hip_{s}` (acetabulum focus), `femur_{s}` (proximal) | `hip_{s}`, `femur_{s}` | `HIP` | AP, frog-leg lateral |
| `pelvis` | Pelvis | none (bilateral) | `hip_left`, `hip_right`, `sacrum`, `femur_left`/`femur_right` (proximal), `vertebra_l5` | `hip_left`, `hip_right`, `sacrum`, `femur_*`, `vertebrae_L5` | `PELVIS`; `SSPINE`, `SACRUM`†, `COCCYX` (no coccyx mesh: show sacrum + copy note) | AP |
| `shoulder` | Shoulder | required | `humerus_{s}` (proximal), `scapula_{s}`, `clavicle_{s}` | `humerus_{s}`, `scapula_{s}`, `clavicula_{s}` | `SHOULDER`; `CLAVICLE`; `SCAPULA`†; `HUMERUS`† (ask: shoulder or elbow focus) | AP, Y-view, axial |
| `elbow` | Elbow | required | `humerus_{s}` (distal), `radius_{s}` (proximal), `ulna_{s}` (proximal) **all `partial`** | `humerus_{s}`, `radius_{s}`, `ulna_{s}` | `ELBOW`; `FOREARM`† (ask: elbow or wrist) | AP, lateral |
| `wrist` | Wrist | required | `radius_{s}`, `ulna_{s}` (distal), `scaphoid_{s}`, `lunate_{s}`, `triquetrum_{s}`, `pisiform_{s}`, `trapezium_{s}`, `trapezoid_{s}`, `capitate_{s}`, `hamate_{s}` | `radius_{s}`, `ulna_{s}`, `carpal_{s}` | `WRIST` | PA, lateral, scaphoid |
| `hand` | Hand | required | carpals as above, `metacarpal_1..5_{s}`, `phalange_hand_1..5_{s}` | `carpal_{s}`, `metacarpal_{s}`, `phalanges_hand_{s}` | `HAND`; `FINGER`†, `THUMB`† (highlight whole hand; ray selection out of MVP) | PA, oblique, lateral |
| `ankle` | Ankle | required | `tibia_{s}`, `fibula_{s}` (distal), `talus_{s}`, `calcaneus_{s}` | `tibia_{s}`, `fibula_{s}`, `tarsal_{s}` | `ANKLE`; `CALCANEUS`† | AP, mortise, lateral |
| `foot` | Foot | required | `talus_{s}`, `calcaneus_{s}`, `navicular_{s}`, `cuboid_{s}`, `medial_/intermediate_/lateral_cuneiform_{s}`, `metatarsal_1..5_{s}`, `phalange_foot_1..5_{s}` | `tarsal_{s}`, `metatarsal_{s}`, `phalanges_feet_{s}` | `FOOT`; `TOE`† | AP (DP), oblique, lateral |
| `spine_cervical` | Cervical spine | none | `vertebra_c1`…`vertebra_c7` (+ `skull_cranial_maxilla` dimmed for context) | `vertebrae_C1`…`vertebrae_C7` | `CSPINE`; `NECK` (ask: soft-tissue neck vs C-spine) | AP, lateral, odontoid |
| `spine_thoracic` | Thoracic spine | none | `vertebra_t1`…`vertebra_t12` | `vertebrae_T1`…`vertebrae_T12` | `TSPINE` | AP, lateral |
| `spine_lumbar` | Lumbar spine | none | `vertebra_l1`…`vertebra_l5`, **`vertebra_l6`** (this subject), `sacrum` | `vertebrae_L1`…`vertebrae_L5`, `sacrum` | `LSPINE`; `LSSPINE`† | AP, lateral |
| `chest` | Chest | none (bilateral) | `rib_1..12_left`, `rib_1..12_right`, `sternum`, `clavicle_left/right`, `vertebra_t1..t12` (dimmed), `scapula_left/right` (dimmed) | `rib_left_1..12`, `rib_right_1..12`, `sternum`, `clavicula_*`, `vertebrae_T*` | `CHEST`; `THORAX`†, `RIB`† (ask side for a rib series) | PA, AP, lateral |

† Present in the DICOM Annex L Defined Terms as extended by CP-1691 (2017) to the best of our knowledge, but
**UNVERIFIED** in this spike: `dicom.nema.org` could not be fetched. `CSPINE`, `TSPINE`, `LSPINE`, `KNEE`,
`ELBOW` and `WRIST` were confirmed from search extracts of the Annex L table and CP-1691; `CHEST` appears in
the CP-1691 extract. The rest without † (`HIP`, `PELVIS`, `SHOULDER`, `HAND`, `ANKLE`, `FOOT`, `CLAVICLE`,
`SSPINE`, `COCCYX`, `NECK`) are long-standing Annex L terms; check them against the current PS3.16 Table L-1
before coding.

**Resolution rules** (pure function, Story X2):

- Normalise the value: uppercase, strip spaces, `-` and `_`. Map common vendor variants to the Defined Term:
  `L SPINE`, `L-SPINE`, `LUMBAR` → `LSPINE`; `C SPINE` → `CSPINE`; `HANDS` → `HAND`; local-language strings
  → unknown. Keep the raw value in `intake.json` for audit.
- `AnatomicRegionSequence` (0008,2218), when present, takes priority over BodyPartExamined (PS3.3 §10.5
  says it is the more structured form). Map by SNOMED code, e.g. `T-D9200` knee, `T-11501/2/3` C/T/L spine,
  `T-15430` elbow joint, `T-15460` wrist joint (older SNOMED-RT codes from Annex L; SNOMED CT ids in newer
  editions, **UNVERIFIED** here).
- Treat broad terms as **ambiguous, so ask**: `EXTREMITY`, `ARM`, `LEG`, `UPRLIMB`/`LOWLIMB`†, `SPINE`,
  `WHOLESPINE`†, `HUMERUS`, `FEMUR`†, `TIBIA`†, `FOREARM`, `NECK`, empty, or anything unknown.
- `SeriesDescription`, `ProtocolName` and `StudyDescription` (for example "KNEE LAT RT") may **pre-fill a
  suggestion only**. They are free text and never auto-confirm.
- Out of MVP (show "not supported yet", offer side-by-side only): `SKULL`, `HEAD`, `ABDOMEN` (KUB),
  `BREAST`, `JAW`/`TMJ`, dental, and whole long-bone shaft series.

**Laterality** (Story X2):

1. `ImageLaterality` (0020,0062): `R`, `L`, `U` (unpaired), `B` (both). This is an image-level DX attribute.
2. `Laterality` (0020,0060): `R`, `L`. Series level; often missing.
3. If both are present and disagree, mark it a **conflict, so ask**. Never pick one.
4. For a region that needs laterality: `B` highlights both sides (e.g. bilateral standing knees); `U` or
   missing means **ask**. There is **no default side**. Burned-in "L"/"R" lead markers in the pixels are
   not read in the MVP.
5. For `none` regions, ignore laterality tags. `chest` with a rib series is a special case: ask which side
   to emphasise, or allow "both".

## 4. UX flow

### Happy path

1. **Upload.** The user picks one or more files: `.dcm`, a `.zip` of DICOM files, `.png` or `.jpg`. The
   consent text is the same as the CT upload, plus: *"X-ray images often have names or hospital details
   printed on the image itself. Crop them out first if you can."*
2. **Read.** The server reads the whitelisted tags (§5) and makes a display PNG per image. The client shows a
   thumbnail for each image.
3. **Confirm, per image.** A short form, pre-filled where metadata allowed:
   - *Body area*: dropdown of §3 regions. Pre-filled values carry a "from the file" tag.
   - *View*: AP / PA / Lateral / Oblique / Other. Pre-filled from `ViewPosition`.
   - *Side*: Left / Right / Both. Shown only for regions that need it; pre-filled from laterality tags.
   - The user must press **Confirm** even when everything is pre-filled. Metadata is often wrong, and the
     user owns the choice.
4. **Show.** The viewer loads the reference skeleton (already cached as the demo asset):
   - The camera flies to the region bounding box. Region bones are shown in an accent colour; the rest of
     the body is dimmed to about 25 % opacity using the existing translucency pass.
   - The X-ray is a textured plane next to the region:
     - **AP/PA**: a coronal plane placed just anterior to the region, displayed in standard radiographic
       orientation (patient's right on the viewer's left). That matches the default anterior camera, so the
       image and skeleton read the same way. Back face: show a "view from front to see the X-ray" hint
       instead of a mirrored image.
     - **Lateral**: a sagittal plane on the lateral side of the region (the same side as the laterality).
       If `PatientOrientation` (0020,0020) gives the row direction (for example `A\F` or `P\F`), use it to
       decide flipping. Otherwise do not flip, and show "orientation not verified" with a manual **Flip**
       button.
     - **Oblique / other**: no plane on the body; side by side only.
     - Plane height = region bounding-box height × 1.2, and width follows the image aspect ratio (using
       pixel spacing or aspect ratio only to correct non-square pixels). **No true-size claim and no
       ruler.**
5. **Toggles** (segmented control): *On body* · *Side by side* · *X-ray only*. Plus: show/hide skeleton,
   X-ray opacity slider, image brightness/contrast (display window only; the original is unchanged),
   and image picker when there are several images.
6. **Labelling**, always visible in every mode, not dismissible:
   - Badge on the 3D canvas: **"Reference anatomy, not your bones."**
   - Sub-line: *"This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It
     does not show your bones, their shape, size or any injury."*
   - Near the plane: *"Your X-ray (original image)."*
   - The existing research-use banner from `copy.ts` stays.
   - About panel: model attribution (§2) and *"Region chosen by: you"* or *"from the file, confirmed by you"*.
   - Elbow only: *"The reference model's elbow joint is incomplete. The highlighted area is approximate."*
   - Paediatric caveat if the age is known (see §8): *"The reference skeleton is an adult. Children's bones
     look different on X-rays."*

### Failure and edge states

| State | Behaviour | Copy (draft) |
|---|---|---|
| Unknown or ambiguous region (no tag, `EXTREMITY`, PNG/JPEG) | Form opens with *Body area* empty and required; nothing is highlighted until it is chosen | "We couldn't tell which part of the body this X-ray shows. Please choose it." |
| Region not in MVP (skull, abdomen, dental) | Side by side with the whole skeleton, no highlight | "We can't place this type of X-ray on the 3D body yet. You can still view the image." |
| Side missing or `U` for a sided region | *Side* required; no default | "Which side is this X-ray of?" |
| Side conflict (tags disagree, or user choice ≠ tag) | Show both values; user picks; log the override in `intake.json` | "The file says *Left*, but you chose *Right*. Which is correct?" |
| User changes side after viewing | Re-highlight instantly; keep the override note in About | — |
| Multiple images, same region (AP + lateral) | AP on the coronal plane and lateral on the sagittal plane, both visible; picker to focus one | "2 images of the left knee." |
| Multiple images, different regions | Each image confirmed separately; viewer steps between regions; one active highlight at a time | "Image 2 of 3: right wrist." |
| Multi-frame DICOM, or a stitched long-leg/whole-spine image | MVP: frame 1 only, with a note; stitched images go side by side | "This file has several frames; showing the first." |
| CT/MR uploaded to the X-ray flow (3D series) | Offer the CT flow | "This looks like a CT or MRI scan, not an X-ray." |
| `PresentationIntentType` = FOR PROCESSING | Accept, with a warning that the image may look flat; apply a default window | "This is a raw detector image and may look washed out." |
| Undecodable pixels (unsupported transfer syntax) | Reject; original retained per retention policy | "We couldn't read the image in this file." |
| Phone photo of a film or screen | Accept as PNG/JPEG; always ask region/side | Plus the general note that photos may be distorted |
| `BurnedInAnnotation` = YES, or unknown | Accept; show a warning before display | "This image may have names or details printed on it." |

**Demo limits (ANN-67, product decisions 6 Dec):** one image per upload (E11; the multi-image rows above are
post-demo). No crop, rotate or deskew tool (P6): a tilted or cropped photo is shown as it is. Photos (PNG/JPEG)
are never orientation-checked: every plane view says "Orientation not checked. If left and right look swapped,
tap Flip." and offers **Flip image**, which mirrors the image only; the highlighted side always follows the side
the user confirmed (P1). iPhone HEIC photos are refused with a request to share them as JPEG or PNG (P4).

**Implementation (ANN-67):** the confirm form reads the body areas from `GET /api/xray/regions`, built from
`src/emgmirror/ctapp/xray_regions.json`; the viewer keeps no copy of the vocabulary. `POST
/api/jobs/{job}/xray/confirm` stores each confirm in `intake.json` (`xray_confirmed`, `xray_confirm_history`).

## 5. Input contract

### Accepted inputs

| Input | Detection | Notes |
|---|---|---|
| DICOM CR (`1.2.840.10008.5.1.4.1.1.1`) | SOP Class UID | Computed radiography |
| DICOM DX for presentation (`…1.1.1.1`) / for processing (`…1.1.1.1.1`) | SOP Class UID, `PresentationIntentType` (0008,0068) | Prefer for-presentation; for-processing gets the warning in §4 |
| DICOM DX mammography / intra-oral (`…1.1.1.2*`, `…1.1.1.3*`) | SOP Class UID | **Reject in MVP** (no region) |
| DICOM Secondary Capture with Modality CR/DX | SOP Class + `Modality` | Accept; usually RGB or MONOCHROME2 |
| Single `.dcm`, or `.zip` holding up to 8 single-frame 2D images | Reuse `_safe_extract` from intake.py | A ZIP that `dicom.scan_series` sees as a volumetric CT goes to the CT flow |
| `.png`, `.jpg`/`.jpeg` | Magic bytes, not extension | 8-bit grey or RGB; 16-bit PNG accepted and windowed |

### Tags read (whitelist; nothing else is copied out of the file)

| Tag | Keyword | Use |
|---|---|---|
| (0008,0016) | SOPClassUID | Accept/reject (above) |
| (0008,0060) | Modality | CR / DX / (SC) |
| (0008,0068) | PresentationIntentType | For-processing warning |
| (0018,0015) | BodyPartExamined | Region (§3) |
| (0008,2218) | AnatomicRegionSequence | Region, takes priority (§3) |
| (0018,5101) | ViewPosition | View: `AP`, `PA`, `LL`/`RL` (lateral), `LLO`/`RLO`/`RAO`/`LAO` (oblique), others as "other" |
| (0020,0062) | ImageLaterality | Side (priority 1) |
| (0020,0060) | Laterality | Side (priority 2) |
| (0020,0020) | PatientOrientation | Lateral plane flip; otherwise "not verified" |
| (0028,0030) / (0018,1164) | PixelSpacing / ImagerPixelSpacing | Aspect ratio only; record which one was present. No measurements, because neither gives true anatomical size without the magnification factor (0018,1114) and calibration (0028,0A02) |
| (0028,0034) | PixelAspectRatio | Non-square pixels when spacing is absent |
| (0028,0004) | PhotometricInterpretation | **MONOCHROME1: invert** after VOI so bone shows white; MONOCHROME2 as is; RGB/YBR convert to RGB |
| (2050,0020) | PresentationLUTShape | `INVERSE` also inverts (do not invert twice) |
| (0028,1052/1053), (0028,3000), (0028,1050/1051) | Rescale slope/intercept, VOI LUT Sequence, WindowCenter/Width | Display mapping to 8-bit; fall back to a percentile window (0.5–99.5 %) |
| (0028,0010/0011/0100/0101/0002), (0028,0008) | Rows, Columns, BitsAllocated/Stored, SamplesPerPixel, NumberOfFrames | Limits, decoding, frame 1 rule |
| (0028,0301) | BurnedInAnnotation | PHI warning |
| (0008,103E), (0018,1030) | SeriesDescription, ProtocolName | **Suggestion only** for region/view/side; not copied into the result manifest |

Decoding: SimpleITK (GDCM ImageIO) and pydicom 3.0.2, both already in the SOUP registers, as are Pillow
and python-gdcm (`SOUP_register_ctseg.md`). JPEG Lossless and JPEG 2000 transfer syntaxes need a decoder
plugin. Confirm GDCM covers them in the hosted image, or add one to the SOUP register (e.g. pylibjpeg). Do
not silently drop compressed files.

### De-identification

- CR/DX headers routinely hold PatientName, PatientID, BirthDate, AccessionNumber, InstitutionName and
  ReferringPhysicianName. CR/DX **pixels** often hold burned-in name, date and hospital labels.
- `intake.json` and the result manifest keep **only** the whitelist above, minus free text. Derived values
  (region, view, side, source of each) go in; raw PatientName/ID/dates never do.
- The viewer receives the **derived display PNG**, not the DICOM. The original is retained only under the
  existing server retention policy (`CTAPP_RETENTION_HOURS`, default 24 h), as the CT flow already discloses.
- Strip all EXIF/XMP/ICC from PNG/JPEG uploads when writing the display PNG (phone photos carry GPS).
- Burned-in text is **not** removed in the MVP (no OCR). The user is warned before upload and before
  display. Product decision: is a client-side crop tool needed before launch? (§8)
- India: health data is personal data under the DPDP Act 2023. Consent wording, retention and the
  processing location (Cloud Run `asia-south1`) need legal review before a paid launch. This is a note, not
  legal advice.

### Size limits (proposed defaults, environment-configurable like the CT limits)

| Limit | Default | Why |
|---|---|---|
| Per DICOM file | 100 MB | Large DX detectors give about 3k×3.5k at 16 bits (≈25 MB uncompressed); headroom for multi-frame |
| Per PNG/JPEG | 30 MB | Phone and scanner images |
| Images per job | 8 | AP + lateral + obliques for at most a couple of regions |
| Decoded pixels per image | 50 MP; reject above | Decompression-bomb guard (set the Pillow `MAX_IMAGE_PIXELS` equivalent explicitly) |
| ZIP expansion | Reuse `_safe_extract` with `max_bytes` = 8 × per-file limit | Existing safety |
| Display texture | Long edge ≤ 2048 px, 8-bit PNG | Fits the WebGL texture limit on phones; original kept for "View original" |

## 6. Engineering breakdown

Stories are ordered by dependency. X1–X2 are backend (`src/emgmirror/ctapp/`); X4–X6 are
`web/ct-viewer/`. Test data must be **synthetic** (pydicom-generated DICOM with fake headers, generated
PNGs), never real patient X-rays.

**X1. Intake adapter for 2D radiographs (M)**
Add an `xray-2d` adapter to `src/emgmirror/ctapp/intake.py` using the existing `register_adapter`
registry. It accepts single `.dcm`, a ZIP of single-frame CR/DX/SC images, `.png` and `.jpg`, and writes
`xray_<n>.png` display images plus an `intake.json` with `kind: "xray-2d"`.
- [ ] CR, DX-for-presentation, DX-for-processing and SC(CR/DX) are accepted; mammography, intra-oral and
      volumetric series are rejected, each with the §4 message.
- [ ] MONOCHROME1 is inverted exactly once (with `PresentationLUTShape` respected); a synthetic MONOCHROME1
      fixture renders bone-bright, matching its MONOCHROME2 twin within a tolerance.
- [ ] VOI LUT, then WindowCenter/Width, then percentile fallback, in that order; the method used is recorded.
- [ ] `intake.json` holds only whitelisted tags, and a test asserts PatientName/ID/BirthDate/Accession and
      free-text descriptions never appear in it or in the PNG metadata.
- [ ] EXIF/GPS is stripped from JPEG input (test with a fixture that carries GPS).
- [ ] The §5 limits are enforced with clear errors; a decompression-bomb PNG is rejected before decoding.
- [ ] The existing CT adapters and their tests are unchanged. Adapter order guarantees a CT DICOM ZIP still
      goes to `dicom-series`.

**X2. Region / view / side resolver and vocabulary (S)**
Add `ctapp/resources/xray_regions.json` (the §3 table: region_id, display, laterality policy, BoneHub ids,
label-table `local_name`s, DICOM terms, SNOMED codes, ambiguous terms) and a pure function
`resolve_xray_context(tags) -> {region, view, side, source: {region, view, side}, conflicts[], needs_user[]}`.
- [ ] Table-driven tests cover every §3 row, vendor variants (`L-SPINE`), ambiguous terms (always
      `needs_user`), and a laterality conflict.
- [ ] Missing or `U` laterality on a sided region gives `needs_user: ["side"]`, never a default.
- [ ] Every BoneHub id in the file exists in the demo `manifest.json`, and every `local_name` exists in the
      label table (CI check), so the vocabularies cannot drift.
- [ ] SeriesDescription hints appear only as `suggested`, never as resolved values.

**X3. X-ray job type in the server (S)**
Extend `server.py` so an X-ray job skips segmentation and meshing. It runs intake (X1) and the resolver (X2),
then writes a small result folder: `manifest.json` with `kind: "xray-reference"`, a pointer to the reference
model, the per-image resolved context, and the display PNGs.
- [ ] An X-ray job finishes in under 10 s for a 3k×3.5k DICOM on the current instance.
- [ ] `PATCH /api/jobs/{job}/xray/{n}` (or equivalent) stores the user's confirmed region/view/side and
      overrides with timestamps.
- [ ] The same retention and delete endpoint as CT jobs; the delete test covers X-ray jobs.
- [ ] The result manifest has no PHI (reuses the X1 assertion).

**X4. Upload and confirm form (M)**
In `web/ct-viewer/src/upload/` (or a new `src/xray/`): accept `.dcm,.png,.jpg,.jpeg` alongside the CT types;
route to the X-ray job; show thumbnails and the per-image Body area / View / Side form pre-filled from X3.
- [ ] Viewing stays locked until each image is confirmed; pre-filled fields show "from the file".
- [ ] All §4 failure states have copy in `src/ui/copy.ts` and a Playwright test (unknown region, side
      conflict, out-of-MVP region, multiple images).
- [ ] The burned-in text warning shows when the tag is YES or unknown.
- [ ] Keyboard- and screen-reader-accessible (the existing axe checks pass).

**X5. Reference skeleton with region highlight and X-ray plane (L)**
In `web/ct-viewer/src/model/`: load the demo `combined_web.glb` as the reference body, resolve region
nodes by name, compute a focus bounding box (long-bone proximal/distal thirds), fly the camera there, use an
accent material for region bones and dim the rest, and place the textured plane per §4 (AP/PA coronal,
lateral sagittal, oblique side by side only). Toggles: On body / Side by side / X-ray only, skeleton
show/hide, opacity, display window.
- [ ] For each §3 region × side, a screenshot test shows the right bones highlighted (pixel-colour probe at
      the expected node), including `B` (both sides) and `vertebra_l6` included for lumbar.
- [ ] The plane never claims scale: no ruler, no measurement tool in X-ray mode.
- [ ] AP plane orientation: a synthetic image with an "R" marker on image-left appears on the patient's
      right side of the skeleton from the anterior camera.
- [ ] Lateral without `PatientOrientation` shows "orientation not verified" and a Flip button.
- [ ] Phone-width layout: side-by-side stacks vertically; first render under 3 s on a mid-range phone with
      the asset cached.

**X6. Labelling, attribution and guardrails (S)**
Add the badge and copy from §4 in `copy.ts`, the About panel with BoneHub, source paper and NLM
attribution plus a "converted and decimated" note, the elbow-partial and adult-skeleton notes, and the
use-specification update.
- [ ] The "Reference anatomy, not your bones" badge is visible in every X-ray mode and every screenshot
      test, and cannot be closed.
- [ ] Attribution text matches §2 and links the DOIs; a test fails if `SOURCE.txt` and the About text
      diverge.
- [ ] `docs/ct_platform/device/S3_use_specification.md` gains an X-ray reference-body use scenario and
      hazards: user believes the model is their anatomy; wrong side shown; X-ray misoriented.
- [ ] No string in X-ray mode uses diagnostic words (copy lint list: "fracture", "normal", "abnormal",
      "injury detected").

Rough total: about 2–3 engineer-weeks for X1–X6. The fastest demo slice is X2 + X5 (PNG input,
user-chosen region) in about a week. It needs no backend DICOM work.

## 7. What this feature must not claim

- That the skeleton is the patient's anatomy, or is scaled or posed to the patient.
- Any measurement from the X-ray in this mode.
- Any finding (fracture, alignment, normality). As ANATOMY_LABELING_LAYERS.md says, findings need their own
  task, evidence and validation.
- That the region was "detected". It was read from metadata and confirmed by the user, or chosen by the user.

CI enforces the wording (ANN-67 D5): `scripts/lint_xray_copy.py` fails on banned words in X-ray-mode copy.
X-ray-mode copy means the `XRAY_COPY` object in `web/ct-viewer/src/ui/copy.ts`, the JSX text and visible
attributes (alt, title, aria-label, placeholder, label) of files under `web/ct-viewer/src/xray/`, and
marketing files whose path names the X-ray. The only allow-listed strings are the D1 badge and the D2
sub-line; the script's docstring has the full rules.

## 8. Open questions for product (APM / Senior PM)

1. **Elbow:** ship with the partial-elbow note (recommended for speed), drop elbow from the MVP, or switch
   to the BodyParts3D fallback (≈1–2 days)?
2. **One body or two:** the recommended asset is the female subject. Add BoneHub `01_Male` and pick by
   `PatientSex` (an extra PHI-adjacent field read), let the user choose, or keep one neutral body?
3. **Children:** the reference is adult. Block paediatric X-rays, warn (needs `PatientAge`/`BirthDate`,
   which we otherwise avoid), or warn always?
4. **Burned-in PHI:** is the upload warning enough for the MVP, or is a client-side crop/redact step required
   before launch?
5. **Processing location:** do X-rays need the server at all? A browser-only MVP (PNG/JPEG + uncompressed
   DICOM parsed client-side) would keep images off the server, but cannot decode JPEG 2000 DICOM easily.
6. **Legal sign-off** before a paid launch: NLM Visible Human current terms for commercial derivatives;
   CC BY attribution placement; DPDP consent and retention text.
7. **Region list:** is the §3 list right for the target users (e.g. add skull/sinus, or long-bone shafts
   such as femur/tibia/humerus series)?
8. **Positioning:** is "where was this X-ray taken" valuable on its own to patients, or must it ship with
   the CT product's 3D features to justify the paid tier?
