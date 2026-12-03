<!--
Title: "ANN-<n>: <summary>" if this PR COMPLETES the issue; "Ref ANN-<n>: <summary>" if it is partial.
Branch: ann-<n>-<slug>. Only for an issue labelled agent-ready that a maintainer marked claimed:<you>.
Rules: AGENTS.md. tech-lead reviews; founder-cto merges. Never merge your own PR.
-->

## Issue
Closes #<github-issue> (ANN-<n>)

## What changed and why
-

## Acceptance criteria: evidence
Copy every AC from the issue. Write PASS only with linked evidence (a test name, screenshot or recording).
Anything not demonstrated is UNVERIFIED.

| # | Acceptance criterion | Evidence (test name / screenshot / recording) | PASS / UNVERIFIED |
|---|---|---|---|
| 1 | | | |

## Failure states demonstrated
List every failure or edge state named in the issue, with its evidence. The happy path alone doesn't clear an item.

| State | Evidence | PASS / UNVERIFIED |
|---|---|---|
| | | |

## Tests (exact commands + counts)
```
python -m pytest tests -q
cd web/ct-viewer && npm ci && npm run build && npx playwright test --workers=1 --trace off
```
Result (passed / skipped / failed). Mark pre-existing failures separately from new ones:

## Limits / not done
What this PR does not do, what is untested, and any known risks:
-

## Data provenance
Test data used (synthetic, or public with its licence). No patient data:

## Checklist
- [ ] Only my claimed issue's files and area were changed
- [ ] No secrets, tokens, `.env` values, model weights or patient data
- [ ] No diagnostic, finding, measurement or "your bones" wording
- [ ] Geometry and laterality preserved; no default body side
- [ ] New dependencies (if any) are permissively licensed and named above
- [ ] Commits carry `Ref ANN-<n>:` and an `Agent:` trailer
