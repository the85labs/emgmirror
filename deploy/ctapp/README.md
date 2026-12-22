# CT to 3D: lean hosted app

Research use, not for diagnosis or surgical planning.

One container on Google Cloud Run: the web viewer, an upload API and a CPU worker
(`src/emgmirror/ctapp/server.py`). Upload a CT package or 3D image volume → TotalSegmentator `total`
(Apache-licensed weights baked in, usage statistics off) → SurfaceNets meshes → 3D viewer. The app's default
`skeletal` profile also schedules MOOSE peripheral bones, but this container excludes `moosez`; those structures
are reported as unavailable in this deployment and the resulting skeleton is incomplete.

Live: https://ct-to-3d-249544398214.asia-south1.run.app (project `ct-to-3d-11222226`, region asia-south1).

## Build and deploy

Automated (ANN-68): `.github/workflows/release.yml` builds every commit merged to `main`, deploys it to
staging and, after the founder's approval, to production. Setup, promotion and rollback: `deploy/RELEASE.md`.
The running build's commit is at `GET /api/version`. The manual steps below remain for reference.

Build from a staging folder (`deploy/ctapp/stage.sh STAGE` creates one from the committed code and refuses
imaging data) that holds only code (never the repo root, which has personal scans in
`01_clinical_CT/`, `results/` and `data/`):

```bash
# stage: Dockerfile, requirements-ctseg.txt, requirements-ctmesh.txt, src/emgmirror, web/ct-viewer (no node_modules)
gcloud builds submit STAGE --project ct-to-3d-11222226 --region asia-south1 \
  --tag asia-south1-docker.pkg.dev/ct-to-3d-11222226/ct/ctapp:vN --machine-type=e2-highcpu-8 --timeout=3600s
gcloud run deploy ct-to-3d --project ct-to-3d-11222226 --region asia-south1 \
  --image asia-south1-docker.pkg.dev/ct-to-3d-11222226/ct/ctapp:vN \
  --cpu 8 --memory 32Gi --no-cpu-throttling --max-instances 1 --min-instances 1 \
  --concurrency 40 --timeout 3600 --execution-environment gen2 --allow-unauthenticated
```

## Access, deletion and retention (ANN-30)

Real-user uploads stay blocked until the ANN-30 gate is recorded (retention value and consent-record rule from
the ANN-79 owner, founder + Senior PM approval for any cloud resource, and the public URL closed or behind
sign-in). The app side is in place:

- **Sign-in comes from an authenticating reverse proxy** (identity provider pending founder decision). The app
  reads the user's e-mail from `CTAPP_AUTH_HEADER` (default `X-Auth-Request-Email`, oauth2-proxy) or
  `X-Goog-Authenticated-User-Email` (IAP). **The container must only be reachable through that proxy**: the
  `--allow-unauthenticated` deploy above must not take real uploads. Set `CTAPP_PROXY_SECRET` (and have the proxy
  send it in `X-Ctapp-Proxy-Secret`, or `CTAPP_PROXY_SECRET_HEADER`) so direct hits are refused with 401.
  Without an identity every job route and `/results/...` file answers 401; another user's job answers 404.
  The viewer app and the public demo stay public. `CTAPP_OWNER_SALT` salts the stored `owner_id` hash.
- **Development:** `CTAPP_DEV=1` runs without the proxy as one fixed local user and refuses any non-localhost
  host (`python -m emgmirror.ctapp.server` binds 127.0.0.1 in this mode). "Localhost" is the socket address, not
  the `Host` header. Requests a local tunnel relays (`CF-Connecting-IP`, `X-Forwarded-For`, ...) are refused in dev
  mode unless `CTAPP_DEV_TUNNEL=1` is also set: a supervised-demo opt-in that prints a warning at startup
  (`docs/ct_platform/DEMO_003_RUNBOOK.md`). Never use either flag in a hosted deployment.
- **Delete:** `DELETE /api/jobs/{job}` (the "Delete upload" button) removes the whole job of any kind, stopping
  its worker if it is running, and returns `deleted_at`.
- **Retention:** a background sweeper runs every `CTAPP_SWEEP_INTERVAL_S` (default 3600) and deletes jobs older
  than `CTAPP_RETENTION_DAYS`. Unset (the default, pending the ANN-79 owner) means nothing is deleted
  automatically; `GET /api/config` reports the value and the UI words its retention statement from it only.
  `CTAPP_RETENTION_HOURS` and the upload-triggered clean-up are gone.
- **Audit log:** `CTAPP_DATA/audit.log`, append-only JSON lines (owner hash, one-way job reference, action,
  time; no image-derived data). `CTAPP_KEEP_CONSENT_AFTER_DELETE=1` keeps a minimal consent line after a delete
  (pending regulatory; default off: the consent record is deleted with the job).
- **Doctor sign-in (`CTAPP_AUTH=session`):** `/signin.html` signs doctors in with Google, Microsoft or an e-mail
  link through Google Identity Platform; `POST /api/session` verifies the ID token on the server and sets a signed
  `HttpOnly`/`Secure` session cookie. Settings: `CTAPP_SESSION_SECRET` (32+ random characters, from Secret
  Manager), `CTAPP_FIREBASE_PROJECT_ID`, `CTAPP_FIREBASE_API_KEY`, `CTAPP_FIREBASE_AUTH_DOMAIN`, optional
  `CTAPP_SIGNIN_PROVIDERS` (default `google,microsoft,email`), `CTAPP_SESSION_HOURS` (default 12) and
  `CTAPP_ALLOWED_EMAILS` (invite-only pilot: addresses or `@domain`). In this mode proxy identity headers are
  ignored. One-time console setup: enable Identity Platform, turn on the Google, Microsoft and Email-link
  providers, and add the app's domain to the authorised domains.
- **Storage:** `emgmirror.ctapp.storage` (local disk today). Persistent object storage awaits founder +
  Senior PM approval; until then jobs do not survive a redeploy.

The demo result shown by "See a finished example" is the public TotalSegmentator subject s0024
(CC BY 4.0), staged into `web/ct-viewer/public/demo/` at build time only.

## Known limits (2026-11-23)

- About 70 minutes per scan on CPU (segmentation ~27 min, meshing ~43 min). Next: a GPU worker and a
  meshing speed fix.
- Peripheral-bone extension is unavailable in the hosted image because `moosez` is excluded. No hairline
  fracture detection model is integrated; the finding-analysis result is `not_scheduled`.
- Jobs and results live on the instance's temporary disk; a redeploy or restart deletes them. One
  instance only (`--max-instances 1`).
- `--min-instances 1` keeps the demo fast but bills continuously; set it to 0 after demos.
