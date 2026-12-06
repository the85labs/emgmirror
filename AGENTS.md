# AGENTS.md: rules for every coding agent in this repo

This file is the single source of rules for Claude Code, Codex, Antigravity, Cursor and every other agent.
`CLAUDE.md` only imports this file. If anything elsewhere conflicts with it, this file wins. A maintainer's
comment on your issue wins over this file.

**Research software. Not for diagnosis, treatment or surgical planning.**

## The product right now
- **MVP:** a user uploads one X-ray, confirms the body part, side and view, and sees the X-ray placed on a
  3D **reference** skeleton. The CT viewer already on `main` must keep working, but it gets no new features.
- **Frozen; don't touch unless your issue says so:** fracture and precision work, GPU speed-ups, the CT wait
  screen, new CT or MRI features, and multi-image upload.
- **EMG Mirror is a separate product.** Never mix EMG code or scope into CT/X-ray work.

## Your work loop
1. **Pick an issue.** Work only on a GitHub issue labelled `agent-ready` that a maintainer has marked
   `claimed:<your-github-user>` after you commented `/claim`. Hold one issue at a time. A claim with no
   update for 24 h is released.
2. **Spec.** The issue text is the complete spec. If something is unclear, comment on the issue and wait.
   Never guess at product behaviour or wording.
3. **Branch.** Use `ann-<n>-<slug>`, cut from the latest `main`. One issue = one branch = one PR.
   - If several agents run on one machine, give each agent its own git worktree
     (`git worktree add ../wt-ann-<n> -b ann-<n>-<slug>`).
   - Never let two agents share a working folder.
   - Give each worktree its own `.venv` (`pip install -e .` inside it). An editable install points at the
     folder it was installed from, so a shared venv silently tests another checkout's code.
   - Touch only the files or area the issue names.
   - No drive-by refactors. Note them in the PR as follow-ups.
4. **Commits.** Write `Ref ANN-<n>: <what>` and end every commit with a trailer naming the agent, e.g.
   `Agent: Codex` / `Agent: Claude Code` / `Agent: Antigravity`.
5. **Tests.** Run them before you open the PR:
   ```
   python -m pytest tests -q                       # all tests; main baseline 309 passed, 3 skipped
   cd web/ct-viewer && npm ci && npm run build && npx playwright test --workers=1 --trace off
   ```
   - Pre-existing failures: say which ones.
   - Your own failures: never hide them, skip them or delete their tests.
6. **PR.** Title `ANN-<n>: …` when the PR completes the issue, `Ref ANN-<n>: …` when it is partial.
   Fill in the PR template: the AC | evidence | PASS/UNVERIFIED table, plus Limits / not done.
   - CI must be green.
   - tech-lead reviews, and founder-cto merges.

## Hard rules
- **Never merge, deploy, release, force-push or rewrite history.** Never delete branches that aren't yours,
  and never change repo settings.
- **Identity.** Act only as your own GitHub account, with your own fine-grained token scoped to this repo.
  Never use someone else's session or token.
- **Never put any of these in git, issues, PRs or logs:** secrets, tokens, `.env` values, model weights, or
  real patient images, identifiers or scans.
  - Test data must be synthetic (generated DICOM or PNG) or public with a recorded licence.
  - The repo is public.
- **Never make a medical claim.** No diagnosis, finding, measurement claim or "your bones" wording in code,
  UI copy, comments or PRs.
  - The X-ray view always shows the badge **"Reference anatomy, not your bones."**
  - An empty or absent mark is never proof that something isn't there.
- **Geometry and provenance.** Preserve spacing, orientation and laterality exactly. Never default a body
  side. Keep measured data and reference/derived data visibly separate.
- **Dependencies.** Permissive licences only. Check them before adding anything, and say so in the PR.
  - **Recorded exception:** `axe-core` and `@axe-core/playwright` (MPL-2.0) are allowed as unmodified, test-only devDependencies that never reach the production bundle. Any other non-permissive licence needs founder-cto's written approval first.
- **Keep EMG Mirror separate** (see "The product right now").

## Repo map
- `src/emgmirror/ctapp/`: FastAPI upload server, intake (CT, MR, X-ray), job types
- `src/emgmirror/ctseg/`: segmentation (TotalSegmentator; heavy deps in `requirements-ctseg.txt`)
- `src/emgmirror/ctmesh/`: meshes, QC, exports
- `web/ct-viewer/`: React + Vite + TypeScript viewer (NiiVue for 2D/volume, three.js for 3D)
- `docs/ct_platform/`: designs, specs and measured results (e.g. `XRAY_REFERENCE_BODY.md`)
- `tests/`: pytest suites
