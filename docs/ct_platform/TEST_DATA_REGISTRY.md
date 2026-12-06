# Public test-data registry (ANN-17)

A short list of **public, licence-checked** CT, MR and X-ray cases for developing and demonstrating the CT
platform, plus the synthetic generators CI uses instead. The machine-readable source of truth is
[`test_data_registry.json`](test_data_registry.json); this page is the human-readable view and must list every
case in it (a test enforces that).

This is an engineering record, not legal advice. "Demo OK" means the licence, as stated by the primary source on
the date given, permits showing the case in a commercial product demo with attribution; it is not a clinical or
regulatory claim. Research and test use only, not for diagnosis or surgical planning.

## Rules

* **Verified from the primary source.** Each licence was read on the dataset's own record (Zenodo, figshare,
  TCIA, OpenNeuro, Wikimedia Commons) on the date shown, and the evidence is quoted in the JSON
  (`licence.evidence`). A licence stated only in a paper, a README of a mirror or a third-party catalogue does not
  count. A source whose licence cannot be verified is **not listed as usable** (it may appear under `pending`
  with the reason).
* **Non-commercial data is never demo OK.** Anything under a `-NC` licence, a research-only agreement, or with
  conflicting licence statements has `allowed_use.commercial_demo = false` and is excluded from the product
  demo. Use it, if at all, for internal research.
* **One case at a time, checksummed, never in git.** Data goes to a directory outside the repository (or an
  ignored scratch dir); delete it when done. `scripts/fetch_test_data.py` refuses to keep a file whose SHA-256
  does not match the registry.
* **Attribution travels with the data.** The fetch script writes `SOURCE.txt` (dataset, licence, attribution)
  next to every case; keep it with any derived artefact (screenshots, meshes, slides).

## Fetching

```bash
python scripts/fetch_test_data.py --list                         # cases, licence, demo flag, size
python scripts/fetch_test_data.py CASE_ID OUT_DIR                # download one case + verify SHA-256
python scripts/fetch_test_data.py CASE_ID OUT_DIR --check        # ... and scan DICOM headers for PHI
python scripts/fetch_test_data.py --check PATH                   # PHI scan only (file, folder or .zip)
```

Exit status: 0 ok, 1 usage / lookup / network error, 2 checksum mismatch (the download is deleted), 3 PHI
findings.

* **Large Zenodo / figshare archives are never downloaded whole.** For `zip_member` and `zip_members` sources the
  script reads the archive's central directory with HTTP range requests (`HttpRangeFile`, shared with
  `scripts/ctmesh_fetch_totalseg.py`) and transfers only the wanted member's bytes: one TotalSegmentator CT is
  ~1-60 MB out of the 37.4 GB archive; one FracAtlas radiograph is a few hundred KB of a 338 MB archive. The
  member's CRC-32 and size are checked during transfer, then the SHA-256 against the registry.
* **Single files** (`http`, `zip_member`) are verified by SHA-256 + size. **Multi-file cases** (`zip_members`,
  `zip_series`) are verified by `content_sha256` - the SHA-256 of the sorted per-file SHA-256s, one per line -
  plus `file_count`, so a server that re-packs the ZIP on every request (TCIA NBIA) still verifies.
* TotalSegmentator **labels** (`segmentations/*.nii.gz`) are not part of these cases; fetch and convert them to
  the S1 contract with `python scripts/ctmesh_fetch_totalseg.py OUT_DIR s1369 ...` (same archive, same licence).

## PHI check (`--check`)

Reads every DICOM header (pixels are not loaded) and reports a finding for each non-empty, non-anonymised value
of PatientName, PatientID, PatientBirthDate/Time, PatientAddress, PatientTelephoneNumbers, OtherPatientIDs/Names,
PatientMotherBirthName, MilitaryRank, MedicalRecordLocator, InstitutionName/Address/DepartmentName,
ReferringPhysicianName/Address/Telephone, PerformingPhysicianName, NameOfPhysiciansReadingStudy,
PhysiciansOfRecord, OperatorsName, RequestingPhysician and AccessionNumber, plus `BurnedInAnnotation = YES` and
`PatientIdentityRemoved` other than `YES`. Empty values and obvious placeholders (`ANONYMOUS`, `REMOVED`,
`SYNTHETIC`, `19000101`, ...) pass. A case may declare `phi_pseudonym_regex` for the dataset's own subject codes
(`STS_\d{3}` for TCIA, numeric `NNNNN.NNNN` for KneeBones3Dify); it applies to PatientName / PatientID /
OtherPatientIDs only. Study dates are deliberately not flagged: de-identified public collections keep (shifted)
dates. JPEG/PNG radiographs have no header to scan; their burned-in text is listed under each case's notes.

The check is a guard against obvious leaks in headers, not a de-identification tool, and it does not look at
pixels (burned-in names, faces).

## Cases

Licences verified and every case downloaded once on 2026-12-06; checksums in the JSON were computed from those downloads (none is copied from a third party).

| Case | Mod. | Body region | Size | Dimensions | Spacing | Licence | Verified from (date) | Demo OK |
|---|---|---|---|---|---|---|---|---|
| `ct-totalseg-s1369-wholebody` | CT | whole body (head to proximal femora, arms raised) | 54.2 MB | 290 x 290 x 549 | 1.5 x 1.5 x 1.5 mm | CC-BY-4.0 | https://zenodo.org/api/records/22688904 (2026-12-06) | yes |
| `ct-totalseg-s1489-upperlimb` | CT | upper limb: both hands and wrists | 6.2 MB | 204 x 204 x 166 | 1.5 x 1.5 x 1.5 mm | CC-BY-4.0 | https://zenodo.org/api/records/22688904 (2026-12-06) | yes |
| `ct-totalseg-s1438-lowerlimb` | CT | lower limb: knee (one side) | 1.3 MB | 104 x 93 x 104 | 1.5 x 1.5 x 1.5 mm | CC-BY-4.0 | https://zenodo.org/api/records/22688904 (2026-12-06) | yes |
| `ct-totalseg-s1359-hip` | CT | hip joint and proximal femur (one side) | 5.1 MB | 140 x 140 x 196 | 1.5 x 1.5 x 1.5 mm | CC-BY-4.0 | https://zenodo.org/api/records/22688904 (2026-12-06) | yes |
| `mr-knee-kneebones3dify-3d` | MR | knee | 303.7 MB | 512 x 512 x 286 | 0.3516 x 0.3516 x 0.352 mm | CC-BY-4.0 vs GPL-3.0 (conflict) | https://zenodo.org/api/records/10534328 (2026-12-06) | NO |
| `mr-head-openneuro-ds000001-sub01-t1w` | MR | head (brain) | 5.7 MB | 160 x 192 x 192 | 1 x 1.3333 x 1.3333 mm | CC0-1.0 | https://s3.amazonaws.com/openneuro.org/ds000001/dataset_description.json (2026-12-06) | yes |
| `mr-leg-tcia-sts010-axial-t1` | MR | lower legs (both) | 25.3 MB | 512 x 512 x 48 | 0.5859 x 0.5859 x 8 mm | CC-BY-3.0 | https://www.cancerimagingarchive.net/collection/soft-tissue-sarcoma/ (2026-12-06) | yes |
| `xr-knee-fracatlas-img0000068` | XR | knee | 0.6 MB | 2304 x 2880 | unknown (no header) | CC-BY-4.0 | https://api.figshare.com/v2/articles/22363012/versions/7 (2026-12-06) | yes |
| `xr-hand-fracatlas-img0000035` | XR | hand / wrist | 0.4 MB | 2304 x 2880 | unknown (no header) | CC-BY-4.0 | https://api.figshare.com/v2/articles/22363012/versions/7 (2026-12-06) | yes |
| `xr-chest-commons-normal-pa` | XR | chest | 0.9 MB | 1929 x 2207 | unknown (no header) | CC0-1.0 | https://commons.wikimedia.org/wiki/File:Normal_posteroanterior_(PA)_chest_radiograph_(X-ray).jpg (2026-12-06) | yes |

Fetch any case with `python scripts/fetch_test_data.py <case> OUT_DIR`.

### Notes per case

* **`ct-totalseg-s1369-wholebody`** - TotalSegmentator subject s1369 ('ct whole body' in meta.csv), CT volume only. Dataset: TotalSegmentator dataset v3.0.0 (Wasserthal et al., University Hospital Basel), DOI 10.5281/zenodo.22688904. CC BY 4.0: commercial use allowed with attribution. Labels (segmentations/) are in the same archive; fetch them with scripts/ctmesh_fetch_totalseg.py. Licence evidence: Zenodo record API metadata.license.id = 'cc-by-4.0', access_right 'open'; record v3.0.0 of concept DOI 10.5281/zenodo.6802613.
* **`ct-totalseg-s1489-upperlimb`** - TotalSegmentator subject s1489 ('ct upper limb both' in meta.csv), CT volume only. Dataset: TotalSegmentator dataset v3.0.0 (Wasserthal et al., University Hospital Basel), DOI 10.5281/zenodo.22688904. CC BY 4.0: commercial use allowed with attribution. Labels (segmentations/) are in the same archive; fetch them with scripts/ctmesh_fetch_totalseg.py. Licence evidence: Zenodo record API metadata.license.id = 'cc-by-4.0', access_right 'open'; record v3.0.0 of concept DOI 10.5281/zenodo.6802613.
* **`ct-totalseg-s1438-lowerlimb`** - TotalSegmentator subject s1438 ('ct lower limb both' in meta.csv), CT volume only. Dataset: TotalSegmentator dataset v3.0.0 (Wasserthal et al., University Hospital Basel), DOI 10.5281/zenodo.22688904. CC BY 4.0: commercial use allowed with attribution. Labels (segmentations/) are in the same archive; fetch them with scripts/ctmesh_fetch_totalseg.py. Licence evidence: Zenodo record API metadata.license.id = 'cc-by-4.0', access_right 'open'; record v3.0.0 of concept DOI 10.5281/zenodo.6802613.
* **`ct-totalseg-s1359-hip`** - TotalSegmentator subject s1359 ('ct hip' in meta.csv), CT volume only. Dataset: TotalSegmentator dataset v3.0.0 (Wasserthal et al., University Hospital Basel), DOI 10.5281/zenodo.22688904. CC BY 4.0: commercial use allowed with attribution. Labels (segmentations/) are in the same archive; fetch them with scripts/ctmesh_fetch_totalseg.py. Licence evidence: Zenodo record API metadata.license.id = 'cc-by-4.0', access_right 'open'; record v3.0.0 of concept DOI 10.5281/zenodo.6802613.
* **`mr-knee-kneebones3dify-3d`** - Knee MRI, 3D steady-state T2-weighted ('3D SST2', 0.3 T Esaote O-scan), 286 slices with manual knee-bone ground-truth masks (PNG, one per slice). Dataset: KneeBones3Dify-Annotated-Dataset v1.0.0 (Romano et al.), Zenodo DOI 10.5281/zenodo.10534328. Excluded from the product demo until the authors confirm which licence applies to the images (record says CC BY 4.0, archive ships GPL-3.0). Licence evidence: Zenodo record API metadata.license.id = 'cc-by-4.0'. The archive itself (a GitHub release snapshot) contains a LICENSE file with the GNU GPL v3 text. The two terms conflict; both allow research use. PHI: PatientName / PatientID are numeric codes ('NNNNN.NNNN'), PatientBirthDate is the placeholder 19000101, institution and physician fields are empty; StudyDate (2022) is kept. --check on the download on 2026-12-06: 286 DICOM files, 0 findings.
* **`mr-head-openneuro-ds000001-sub01-t1w`** - 3D T1-weighted structural MRI (BIDS anat), defaced by OpenNeuro, subject sub-01. Dataset: OpenNeuro ds000001 'Balloon Analog Risk-taking Task', DOI 10.18112/openneuro.ds000001.v1.0.0. CC0: no conditions; attribution given as courtesy. Not orthopaedic anatomy - a generic volumetric MR input test. Licence evidence: The dataset's own dataset_description.json on the OpenNeuro bucket: "License": "CC0" (dataset page https://openneuro.org/datasets/ds000001).
* **`mr-leg-tcia-sts010-axial-t1`** - 2D multi-slice axial T1 MRI of both legs (soft-tissue sarcoma patient STS_010), 48 slices, GE Genesis Signa; 6 mm slices every 8 mm (2 mm gap). Dataset: TCIA Soft-tissue-Sarcoma collection, DOI 10.7937/K9/TCIA.2015.7GO2GSKS. CC BY 3.0 + TCIA data usage policy: cite the collection DOI, never attempt re-identification. Pathology present (sarcoma). Licence evidence: Collection page licence 'CC BY 3.0'; NBIA API getSeries for this series returns LicenseName 'Creative Commons Attribution 3.0 Unported License'. TCIA data usage policy: CC BY collections usable for commercial purposes; no re-identification. PHI: TCIA de-identified per DICOM PS3.15 Basic Application Confidentiality Profile (PatientIdentityRemoved YES; DeidentificationMethodCodeSequence 113100, 113101, 113105, 113107...). PatientName / PatientID are the collection code STS_010; AccessionNumber is a 16-digit replacement value written by TCIA's de-identification (accepted via phi_accept); dates are shifted. --check on the download on 2026-12-06: 48 DICOM files, 0 findings with these exceptions (48 AccessionNumber findings without them).
* **`xr-knee-fracatlas-img0000068`** - Knee AP radiograph, non-fractured, no hardware (FracAtlas 'leg', frontal). Dataset: FracAtlas (Abedeen et al. 2023), figshare DOI 10.6084/m9.figshare.22363012.v7. CC BY 4.0 per the record description. Images carry burned-in side markers (R/L, body part) and a small marker icon; no names seen. Licence evidence: Record description (figshare record API, version 7; the HTML page https://figshare.com/articles/dataset/The_dataset/22363012 refuses automated clients): 'This dataset is made freely available for any purpose ... The dataset is licensed under a CC-BY 4.0 license.' Note: the record's structured licence field is empty; the licence is stated only in the description.
* **`xr-hand-fracatlas-img0000035`** - Hand and wrist PA radiograph, non-fractured, no hardware (FracAtlas 'hand', frontal). Dataset: FracAtlas (Abedeen et al. 2023), figshare DOI 10.6084/m9.figshare.22363012.v7. CC BY 4.0 per the record description. Images carry burned-in side markers (R/L, body part) and a small marker icon; no names seen. Licence evidence: Record description (figshare record API, version 7; the HTML page https://figshare.com/articles/dataset/The_dataset/22363012 refuses automated clients): 'This dataset is made freely available for any purpose ... The dataset is licensed under a CC-BY 4.0 license.' Note: the record's structured licence field is empty; the licence is stated only in the description.
* **`xr-chest-commons-normal-pa`** - Normal posteroanterior chest radiograph of a 21-year-old woman (Dx/Sin side labels). Dataset: Wikimedia Commons, 'Normal posteroanterior (PA) chest radiograph (X-ray).jpg' by Mikael Haggstrom (own work, 2017). CC0. Uploaded by a physician as own work; the page makes no statement about patient consent. Licence evidence: File page: 'This file is made available under the Creative Commons CC0 1.0 Universal Public Domain Dedication.' Commons API extmetadata LicenseShortName 'CC0'; upload SHA-1 3124c4cf4c55eb3d2defa9b909f08f94e941ec43.

## CI subset: synthetic data only

CI never downloads anything. The network-free tests use generated data, listed under `synthetic` in the JSON:

| Generator | What it makes | Used by |
|---|---|---|
| [`scripts/make_synthetic_dicom.py`](../../scripts/make_synthetic_dicom.py) (`write_series`) | Axial CT DICOM series (ZIP, < 2 MB): air / fat / muscle / bone phantom with a left-only rod, exact LPS geometry, dummy non-identifying header values, deterministic bytes | `tests/test_make_synthetic_dicom.py`, the Playwright upload spec, `tests/test_test_data_registry.py` (PHI check) |
| [`tests/test_ctapp_xray.py`](../../tests/test_ctapp_xray.py) (`write_xray_dicom`, `phantom`) | Single-frame DX / CR / MG X-ray DICOM (64 x 48 phantom: background, soft tissue, bone bar), MONOCHROME1/2, optional windowing; with `phi=True` it injects distinctive fake PHI (`PHI` dict) | `tests/test_ctapp_xray.py` (intake, windowing, PHI stripping) |
| [`tests/test_ctapp_xray.py`](../../tests/test_ctapp_xray.py) (PNG / JPEG writers inside the tests) | 8/16-bit PNG with text chunks and JPEG with EXIF/GPS | `tests/test_ctapp_xray.py` (bitmap intake, metadata stripping) |

`tests/test_test_data_registry.py` checks the registry schema, runs the fetch script against a local HTTP server
with range support (checksum mismatch, range-read path, folder-of-ZIP, re-packed series ZIP, mirror fallback,
unsafe member paths) and runs the PHI check on the synthetic CT series with injected fake PHI.

## Considered and not listed as demo-usable

| Source | Why |
|---|---|
| RibFrac (Zenodo 3893508 / 3893496) | CC BY-NC 4.0: non-commercial only (see `DATASET_CATALOG.md`). |
| RSNA 2022 cervical-spine (Kaggle) | Competition rules: non-commercial competition / academic use only (see `DATASET_CATALOG.md`). |
| KneeMRI (Zenodo 14789903) | CC BY-NC-ND 4.0, and volumes are Python pickles. |
| OAIZIB-CM (Zenodo 14934086) | CC BY-NC 4.0. |
| MURA, CheXpert, PadChest, VinDr | Research-only data use agreements / credentialed access (from their published terms; not re-checked for this list). |
| Coronal-PD knee (Zenodo 10673359) | CC BY 4.0, but 20 x 400 MB per-patient archives of k-space-derived slices; not needed for this list. |

## Re-verifying

Licences change (the TotalSegmentator v3 Zenodo record had an empty licence field when `DATASET_CATALOG.md` was
written; on 2026-12-06 it reads `cc-by-4.0`). Before a demo or release, re-open each `verified_from` URL, update
`licence.verified_on` / `evidence`, and re-run `fetch_test_data.py <case> OUT --check` for the cases you ship.
To add a case: put it under `pending`, fetch it with `--allow-unverified` (prints the computed checksums), check
the licence on the primary record, then move it to `cases` with the checksums, `downloaded_on`, dimensions and
spacing.
