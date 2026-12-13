# ANN-65 review fixes, ported onto main

Branch `ann-65-review-fixes-port`, based on `origin/main` @ `518e5eb` (merged `integ-mvp-3`: ANN-65 X-ray intake,
ANN-66 resolver, ANN-67 edge states and ANN-80 CD-export pruning, ANN-30 auth).

The CTO line has review fixes on the original commits: `origin/ann-65-xray-intake` @ `1a9a873` and
`origin/ann-66-xray-regions` @ `5e02955`. A merge conflicts with later work on main (`_XRAY_PARSED_TAGS`,
suggestion tags, ANN-80 pruning). So this branch **ports** the behaviour and tests instead of merging, with one
commit per finding. New tests are in `tests/test_ctapp_xray_review.py`.

| Finding | Already satisfied on main? | Change | Test names | Result |
|---|---|---|---|---|
| **R4**: reasons and refusals never echo raw tag values | **Partly.** Refusal messages were already clean. Resolver reasons quoted BodyPartExamined, ViewPosition, laterality values and AnatomicRegionSequence codes, and those reasons are written to intake.json and the manifest. | `xray_regions`: reasons quote only vocabulary spellings (`_canonical_terms`) and tag keywords. | `test_r4_reasons_never_echo_raw_tag_values` (16), `test_r4_reasons_never_echo_anatomic_region_codes`, `test_r4_reasons_quote_the_vocabulary_spelling_only` (3), `test_r4_refusals_never_echo_tag_values` (8 refusal paths: CT slice, mammogram, intra-oral, not CR/DX, no pixels, too large, several in ZIP, CT slice in ZIP; every text tag seeded; checks the series and status responses, status.json, job files, stdout and audit.log) | PASS |
| **R2**: BodyPartExamined, ViewPosition and laterality are checked against the vocabulary; an unknown value becomes null plus an `unrecognised` marker; no free text in any job file | **No.** A code-string regex let plain names like "RAVI KUMAR" through into intake.json, the manifest and the reasons. The "KNEE LAT RT" description suggestion was already ids-only (`resolved.suggested`). | intake stores `known_body_part`, `known_view_position` and `known_laterality` terms, or null plus `xray.unrecognised[tag]`. PhotometricInterpretation, PresentationLUTShape and PresentationIntentType are limited to their enumerated values. An unrecognised BodyPartExamined goes to the suggester in memory, as free text, so it can only suggest. The privacy block documents this. | `test_r2_plain_names_in_vocabulary_tags_reach_no_job_file` (14), `test_r2_name_plus_knee_lat_rt_only_suggests_and_the_name_is_nowhere` (BodyPartExamined / SeriesDescription / ProtocolName: suggested knee / LAT / R, nothing resolved, "RAVI" and "KUMAR" in no job file, API response, log or audit entry), `test_r2_body_part_is_stored_as_the_vocabulary_term` (4), `test_r2_laterality_words_are_stored_as_codes`, `test_r2_unknown_values_are_explained_without_echo`, `test_r2_known_*` (20); existing `test_free_text_in_code_string_fields_is_dropped` extended | PASS |
| **R1**: a CT ZIP with a thumbnail PNG or JPEG is not routed as an X-ray | **Partly.** CT slices with the DICOM preamble already went to CT. Slices without a preamble were ignored as unknown files, so only the thumbnail was left and the ZIP was shown as an "X-ray". | `_file_kind` recognises preamble-less DICOM (`dicom_raw`). Such a file makes the package not X-ray-only, so the CT/MR adapters handle it as before. OS metadata is skipped unread. ANN-80 junk (text, exe, html, DICOMDIR and so on) is still ignored. | `test_r1_ct_zip_with_a_thumbnail_goes_to_the_ct_path` (PNG/JPEG × with/without preamble), `test_r1_xray_dicom_without_preamble_is_not_taken_as_the_thumbnail`, `test_r1_single_xray_zip_with_os_junk_is_still_an_xray` (7), `test_r1_appledouble_copy_of_a_dicom_header_is_ignored` (2) | PASS |
| **Multi-image refusals** (2×PNG; DICOM + JPEG) | **Yes**, given the ANN-80 decision below. | Tests only. | `test_multi_two_pngs_in_a_zip_are_refused_with_the_e11_copy`, `test_multi_dicom_radiograph_and_a_jpeg_follow_ann80`, `test_multi_two_dicom_radiographs_and_a_jpeg_are_refused` | PASS |
| **R5**: a failed X-ray job deletes its upload, extracted package and partial result at once, and is marked `retryable:false` | **No.** The upload was kept until the retention sweep, which is off by default. | `server._discard_failed_xray` and `intake.is_xray_upload`. Status gets `retryable:false`, `action` "Upload the X-ray again." and `upload_deleted:true`. The audit log gets a `failed-xray-delete` entry (who `system`, job_ref only). The retry endpoint answers 409. DELETE still works (ANN-30). CT and MR keep their upload and retry as before. | `test_r5_failed_xray_job_deletes_upload_package_and_partial_result` (6: refused single, several in ZIP, HEIC, no-image ZIP with an X-ray hint, internal failure after intake for a single file and a ZIP), `test_r5_failed_ct_job_keeps_its_upload_and_can_retry` (2); `test_server_unreadable_xray_is_input_refused` and `test_delete_failed_xray_job_with_original_on_disk` updated | PASS |

## Decisions

- **DICOM radiograph + JPEG in one ZIP: accepted, as ANN-80 specifies.** The CTO test refused this ZIP as two
  images. That test predates ANN-80, which treats a PNG or JPEG next to a DICOM radiograph as a CD viewer asset
  (a thumbnail or icon). Refusing it would refuse every hospital CD that ships thumbnails. Main shows the DICOM
  and prunes the JPEG. The CTO's intent, that a refusal for several images still holds, is kept by a new test:
  two DICOM radiographs plus a JPEG are refused with the E11 copy.
- **CTO rule "any unrecognised file means not an X-ray": not ported.** It also conflicts with ANN-80, because CD
  exports carry README, AUTORUN, viewer.exe, HTML and nested ZIPs. The R1 risk is closed more narrowly: only
  DICOM-looking files block the X-ray route. The CTO's README and setup.exe cases are covered by ANN-80 tests
  on main.
- **`xray.description_hint`: not ported.** Main already stores the description suggestion as ids only, in
  `resolved.suggested` (intake and manifest). Main never re-resolves from stored text.
- **CT series picker**: a CT ZIP's listing still shows the series description of the user's own scan. That is
  unchanged CT behaviour and is not a refusal message. Its refusal text (`error`, `problems`) is checked for
  echoes.

## Checks

- `PYTHONPATH=$PWD/src python -m pytest tests -q`: 1007 passed, 1 skipped (main before: 911 passed, 1 skipped; 96 tests added, all in `tests/test_ctapp_xray_review.py`).
- `python scripts/lint_xray_copy.py`: no banned words.
- Viewer untouched. No push, PR or Linear change from this branch.
