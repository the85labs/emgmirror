# Release pipeline (ANN-68)

Research use, not for diagnosis or surgical planning.

A commit merged to `main` reaches the **staging** Cloud Run service by itself. **Production** changes only
when someone runs the workflow and the founder approves it in GitHub. Every running build reports its commit
at `GET /api/version`, and the viewer footer shows the short SHA.

The pipeline is delivered as code. **No cloud resources exist for it until the founder and the Senior PM
approve in Linear (ANN-68, human-only step).** Until the repository variables below are set, every run of
`Release` is green and its `config` job logs:

```
Release pipeline not configured: set repository variables GCP_PROJECT_ID GCP_REGION ... (see deploy/RELEASE.md). Skipping build and deploy.
```

## What it does

| When | Job | What happens |
|---|---|---|
| `CI` passes on a push to `main` | `build + deploy to staging` (environment `staging`) | `deploy/ctapp/stage.sh` exports only code from the commit (`git archive`, allowlisted paths) and refuses to continue if any `.nii`, `.nii.gz`, `.dcm`, `.zip` (or similar) file or DICOM header is in it, except the public demo files listed in `deploy/ctapp/public-data-allowlist.txt`. The image is built from that folder with `APP_SHA` and `APP_BUILD_TIME` baked in, tagged `<region>-docker.pkg.dev/<project>/<AR_REPO>/ctapp:<sha>`, pushed, deployed to `STAGING_SERVICE` **by digest**, and smoke-checked: `/api/version` must report the SHA within 10 minutes. The run summary records the minutes from commit to live against the 20-minute SLO. |
| Run workflow, target `production` | `deploy production (existing image)` (environment `production`) | Waits for the founder's approval. Then resolves the image of the given SHA (empty = the commit staging runs now, from the staging service's `commit-sha` label), deploys **the same digest** to `PROD_SERVICE` (no rebuild), smoke-checks `/api/version`, and writes the previous commit into the summary for a rollback. |
| Run workflow, `sha` = an older commit | same job | Rollback: redeploys that earlier image to the chosen target. |

Details:

- `CI` failing, a pull request, or a branch other than `main` releases nothing.
- Only images this pipeline built can be deployed; a SHA without an image fails with a clear error.
- Google Cloud access uses Workload Identity Federation (GitHub OIDC). There are no service-account keys
  and no GitHub secrets. Only jobs of `85LABS/emgmirror`, on `main`, in the `staging` or `production`
  environment, can get a token, and each environment can impersonate only its own deploy account.
- Third-party actions are pinned to full commit SHAs. The workflow token is read-only.
- One staging release and one production deploy at a time (concurrency groups `release-staging`,
  `release-production`); a newer merge waiting behind a running release replaces older waiting ones.
- Layers are cached in Artifact Registry (`ctapp:buildcache`), so a normal merge rebuilds only the code layers.
- Building locally: `deploy/ctapp/stage.sh /tmp/ctapp-stage` and build from that folder, never from the
  repository root (personal scans can sit in `01_clinical_CT/`, `results/`, `data/`). It exports the
  committed `HEAD`; uncommitted edits are not included.

## One-time setup (founder)

Do these in order, only after the founder and the Senior PM approve ANN-68's human-only step in Linear.

1. **Create the resources with Terraform** (`deploy/terraform/`), from the founder's own login:
   ```bash
   gcloud auth application-default login
   cd deploy/terraform
   cp terraform.tfvars.example terraform.tfvars   # check project_id, region, service names
   terraform init
   # the existing demo service and image repository already exist: import them instead of recreating
   terraform import 'google_cloud_run_v2_service.app["production"]' projects/ct-to-3d-11222226/locations/asia-south1/services/ct-to-3d
   terraform import google_artifact_registry_repository.ct projects/ct-to-3d-11222226/locations/asia-south1/repositories/ct
   terraform plan    # read it: it must only add the staging service, WIF pool/provider, 3 service accounts and IAM bindings
   terraform apply
   terraform output github_repository_variables
   ```
   Note: importing `ct-to-3d` and applying sets its scaling to the module's values (`prod_min_instances`,
   default 0, `max_instance_count` 1). Set `prod_min_instances = 1` in `terraform.tfvars` before a demo.
2. **Set the repository variables** (GitHub > `85LABS/emgmirror` > Settings > Secrets and variables >
   Actions > Variables > New repository variable), from the Terraform output:

   | Variable | Example |
   |---|---|
   | `GCP_PROJECT_ID` | `ct-to-3d-11222226` |
   | `GCP_REGION` | `asia-south1` |
   | `GCP_WIF_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/github-release/providers/github` |
   | `GCP_DEPLOY_SA` | `ctapp-deploy-staging@ct-to-3d-11222226.iam.gserviceaccount.com` |
   | `GCP_PROD_DEPLOY_SA` (optional; falls back to `GCP_DEPLOY_SA`) | `ctapp-deploy-prod@ct-to-3d-11222226.iam.gserviceaccount.com` |
   | `AR_REPO` | `ct` (repository id, not the full path) |
   | `STAGING_SERVICE` | `ct-to-3d-staging` |
   | `PROD_SERVICE` | `ct-to-3d` |

   These are identifiers, not secrets. Never add a service-account key.
3. **Create the `production` environment** (Settings > Environments > New environment > `production`):
   - Required reviewers: the founder. Tick "Prevent self-review" if anyone else can run the workflow.
   - Deployment branches and tags: "Selected branches and tags", add `main`.
   - Without a required reviewer production is NOT protected: check this before setting the variables.
4. **Create the `staging` environment** (same page): no reviewers; deployment branches `main`. (GitHub
   creates it on first use if you skip this, but then without the branch rule.)
5. **First release:** merge any commit to `main` (or re-run the latest `CI` run on `main`). Watch Actions >
   Release. The staging URL is printed in the job summary and is the environment URL on the
   `staging` environment page (`terraform output staging_url`).

## Promote to production

Actions > **Release** > **Run workflow** > branch `main`, target `production`, sha empty (= what staging
runs now) or a specific full SHA > Run. The founder gets an approval request (email / GitHub); after
approval the job deploys the same image digest staging ran, and checks `/api/version`.

## Roll back (one click)

Actions > **Release** > **Run workflow** > target `production` (or `staging`), **sha = the previous
commit** > Run (production waits for approval). The previous commit is in the summary of the deploy you are
undoing ("Previous commit" row) and in the Artifact Registry tags. Images older than 90 days, beyond the 30
most recent, are cleaned up, so they cannot be rolled back to.

Emergency alternative without GitHub: Cloud Run console > service > Revisions > pick the previous revision >
Manage traffic > 100%. The next pipeline deploy replaces it again.

## 20-minute staging SLO check

AC: after a merge, staging shows the new SHA within 20 minutes.

- Automatic: the staging job's summary has a "Merge to staging" row (minutes from the commit's committer
  time, which is the merge time for a GitHub merge, to the smoke check passing) and emits a
  `Staging SLO missed` warning above 20 minutes.
- Manual: `curl -s https://<staging-url>/api/version` and compare `sha` with `git rev-parse origin/main`.
- Budget: CI ~10 min, cached image build ~3-6 min, deploy and cold start ~2-5 min. The first build (no
  cache: torch and model weights) takes longer and will miss the SLO once.

## Files

- `.github/workflows/release.yml`: the pipeline.
- `deploy/ctapp/stage.sh`: code-only build context; `deploy/ctapp/public-data-allowlist.txt`: the public
  demo files it may include.
- `deploy/ctapp/smoke.sh`: `/api/version` check.
- `deploy/ctapp/Dockerfile`: `APP_SHA` / `APP_BUILD_TIME` build args.
- `src/emgmirror/ctapp/version.py`: `GET /api/version`; `web/ct-viewer/src/ui/VersionTag.tsx`: footer tag.
- `deploy/terraform/`: Artifact Registry, Cloud Run services, WIF, deploy accounts (apply needs approval).
