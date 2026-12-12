# Demo 003 runbook: X-ray phone photo on the reference skeleton (ANN-33)

The demo: on an Android phone, open the demo link, upload a **phone photo of a printed X-ray film**, say which body
area / side / view it is, and see the 3D **reference** skeleton with that area highlighted and the photo placed on
the body. The phone reaches the server on the demo laptop through a Cloudflare quick tunnel.

Research use only. Not for diagnosis. The skeleton is reference anatomy, not the person's bones.

**PASS** = every step below works on the phone, first try, in under 2 minutes, for a knee, a hand and a chest photo,
and the highlighted side is never the wrong one.

Automated rehearsal of exactly this flow (Pixel 7 emulation, throttled like a phone on a tunnel, real server):
`web/ct-viewer/tests/demo003_phone.spec.ts` (see "Rehearse" below). Last run: 9/9 photo runs PASS, 18-21 s from
opening the link to the 3D view, correct side every time.

---

## 1. Prepare the demo laptop (once)

Needs Git, Python 3.10+ and Node.js 22+.

```bash
git clone https://github.com/teerthasrirathod/emgmirror.git
cd emgmirror
git checkout demo-003-phone-flow          # or the branch this was merged into

python3 -m venv .venv
source .venv/bin/activate                 # Windows PowerShell: .venv\Scripts\Activate.ps1
python -m pip install -e ".[dev]"         # the X-ray path needs no segmentation models

cd web/ct-viewer
npm ci
npm run build                             # writes web/ct-viewer/dist, which the server serves
cd ../..
```

Notes:
- **Windows:** use PowerShell; set variables with `$env:NAME = "value"` instead of `NAME=value` (see section 2).
- **macOS:** `python3` from python.org or Homebrew; everything else is the same as Linux.
- The CT segmentation stack (`requirements-ctseg.txt`, `requirements-ctmesh.txt`) is **not** needed for Demo 003.

## 2. Start the server

Pick a private data folder **outside the repository** (uploads live there until deleted) and port 8080.

Linux / macOS:

```bash
source .venv/bin/activate
export CTAPP_DATA="$HOME/ctapp-demo003-data"
CTAPP_DEV=1 CTAPP_DEV_TUNNEL=1 HOST=127.0.0.1 PORT=8080 python -m emgmirror.ctapp.server
```

Windows PowerShell:

```powershell
.venv\Scripts\Activate.ps1
$env:CTAPP_DATA = "$HOME\ctapp-demo003-data"
$env:CTAPP_DEV = "1"; $env:CTAPP_DEV_TUNNEL = "1"; $env:HOST = "127.0.0.1"; $env:PORT = "8080"
python -m emgmirror.ctapp.server
```

What the two flags do (keep both; do not remove any gate):

| Flag | Meaning |
|---|---|
| `CTAPP_DEV=1` | ANN-30 development mode: no sign-in proxy, one fixed local user. The server refuses to bind to anything but localhost. "Localhost only" is decided from the socket the request arrived on, never from the `Host` header. |
| `CTAPP_DEV_TUNNEL=1` | Demo opt-in: also serve requests a local tunnel relays (they arrive on 127.0.0.1 but carry `CF-Connecting-IP` / `X-Forwarded-For` / `CF-Ray`). Without it such requests get 403 *"Development mode serves this computer only..."*. Has no effect without `CTAPP_DEV=1`; production sign-in never reads it. |

The server prints a loud `!!!` banner: **anyone with the tunnel address can upload as the one dev user**. That is why
the tunnel address stays private and comes down right after the demo.

Check on the laptop: open <http://127.0.0.1:8080> - the notice page appears.

Consent (ANN-77, two ticks: notice + 18 or older) and covering printed names (ANN-78) stay on in this mode. They are
part of the demo.

## 3. Start the Cloudflare quick tunnel

Install `cloudflared` (no Cloudflare account is needed for a quick tunnel):

- Linux (Debian/Ubuntu): download the `.deb` from
  <https://github.com/cloudflare/cloudflared/releases/latest> and `sudo dpkg -i cloudflared-linux-amd64.deb`
- macOS: `brew install cloudflared`
- Windows: `winget install --id Cloudflare.cloudflared`

Run, in a second terminal:

```bash
cloudflared tunnel --url http://localhost:8080
```

It prints a line like `https://random-words-here.trycloudflare.com`. That is the **demo link**. Send it to the phone
privately (type it, or a QR code shown on the laptop screen). Do not post it in Discord, Linear or a recording.

## 4. On the phone (Android, Chrome) - the flow

1. **Open the demo link.** The page says "Have an X-ray or a photo of an X-ray film? Read the notice below, then tap
   Upload X-ray."
2. **Notice:** tick "I have read this notice..." and "I am 18 or older", tap **Continue to upload**.
3. **Tap Upload X-ray** (the first box on the screen). Android offers Camera or the photo gallery; pick the photo of
   the film.
4. **Cover printed names:** drag a black box over the printed name / hospital details (or tap **Add a box** and move
   it). Only if nothing is printed, tap **Nothing to hide**. Tap **Upload this X-ray**.
5. **Check your X-ray:** nothing is pre-filled for a photo. Choose **Body area**, **View**, and for a knee or hand
   the **Side** (there is no default side). Tap **Confirm**.
6. **The 3D view:** the reference skeleton with the area's bones highlighted, the camera on that area, the photo as a
   flat image on the body and the badge **"Reference anatomy, not your bones."** One finger rotates, two fingers
   zoom. Switch **On body / Side by side / X-ray only**. If left and right look swapped on the photo, tap **Flip
   image**.

Then **Delete upload** (top right) and confirm (section 5).

Demo cases: knee - Left, View AP; hand - Right, View PA; chest - View PA (no side is asked).

**Sample photos** (if no real film is at hand): `docs/ct_platform/demo003_samples/knee_film_photo.jpg`,
`hand_film_photo.jpg`, `chest_film_photo.jpg` - phone-style photos derived from the public CC BY / CC0 registry
X-rays (see `ATTRIBUTION.md` there). Copy them to the phone (e.g. USB, or open them on the laptop screen and
photograph the screen with the phone camera). They contain no personal data; the hand sample has a printed clinic
logo, good for practising the cover step.

## 5. D-012 handling rules (the film photo is personal data)

- **Cover the printed name before the photo is uploaded** (step 4). Covering happens in the phone's browser; only
  the covered picture is sent. File names and EXIF (including GPS) never leave the phone: the browser re-encodes the
  image without metadata and sends it as `xray.png`.
- The film photo and anything showing it **never go into git, screen recordings, screenshots, Linear or Discord**.
  If you record the demo, record only with the synthetic or public test images.
- **Delete the job after the demo:** tap **Delete upload** -> **Delete** on the phone. It answers "Upload deleted".
  Or, on the laptop, stop the server and remove the job folder: `rm -rf "$CTAPP_DATA/jobs/<job id>"` (the job id is
  the `job=` value in the phone's address bar). To remove everything from the demo: `rm -rf "$CTAPP_DATA"`.
- **Verify the deletion:** `ls "$CTAPP_DATA/jobs"` shows no folder for the job (PowerShell:
  `Get-ChildItem $env:CTAPP_DATA\jobs`), and opening the old result link answers "not found".
- Also delete the photo from the phone's gallery if it was taken only for the demo.
- **Take the tunnel down:** Ctrl+C in the `cloudflared` terminal, then Ctrl+C the server. The trycloudflare address
  stops working at once.

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Notice page loads, upload says "Development mode serves this computer only..." | The server was started without `CTAPP_DEV_TUNNEL=1`. Restart it with both flags (section 2). |
| Server exits with "CTAPP_DEV=1 ... may only bind to localhost" | `HOST` is not 127.0.0.1. Use `HOST=127.0.0.1`; the tunnel connects to localhost. |
| Link does not open at all | `cloudflared` not running, or it points at the wrong port. The URL changes each time `cloudflared` restarts: send the new one. |
| **Blank / black 3D area** on the phone, or "The reference skeleton could not be loaded" | WebGL is off or blocked. In Chrome open `chrome://gpu` and check "WebGL: Hardware accelerated"; turn off Battery Saver / Data Saver; close other tabs; update Chrome. "Side by side" and "X-ray only" still show the photo. |
| **Upload is slow** (progress bar crawls) | The phone's uplink or the tunnel is slow. Large photos are already scaled to 2560 px greyscale (~2 MB) and sent in 1 MB parts; use Wi-Fi rather than mobile data, keep the laptop on a wired or strong connection, and stay on the page until the form appears. |
| "iPhone photos (HEIC) aren't supported yet" | The photo is HEIC/HEIF (some Samsung "High efficiency pictures" setting). Turn that off in the camera settings or share the photo as JPEG. |
| Old version of the page after a rebuild | Chrome cached the app: pull down to reload, or clear site data for the trycloudflare address. |
| The image looks rotated | Phones store some photos rotated with an EXIF tag; the browser applies it before covering and upload (tested with orientation 6 and 8). If it still looks wrong, retake the photo holding the phone upright. |
| Left/right look swapped on the photo | Tap **Flip image**. The highlighted side follows the Side you chose, never the photo. |

## 7. Rehearse (automated)

```bash
cd web/ct-viewer
npx playwright install chromium            # once
npm run build
npx playwright test tests/demo003_phone.spec.ts
```

It fetches the public test X-rays (FracAtlas knee and hand, CC BY 4.0; Wikimedia chest, CC0) with
`scripts/fetch_test_data.py`, makes "photo of a film" JPEGs from them in a temporary folder (tilt, glare, blur,
paper border, EXIF with GPS, 4000 x 3000, cropped edge, EXIF-rotated), starts its own server on port 4431 with a
temporary `CTAPP_DATA`, runs the flow above on an emulated Pixel 7 and deletes everything afterwards. Results:
`web/ct-viewer/test-results/demo003/results.md` and a screenshot per step (public / synthetic images only; still,
do not commit them).

## 8. Pass / fail checklist (fill in on the day)

| Check | Knee (Left) | Hand (Right) | Chest |
|---|---|---|---|
| Link opens on the phone, notice shown | | | |
| Consent + 18+ accepted | | | |
| Upload X-ray offers camera / gallery, photo chosen | | | |
| Printed name covered (or "Nothing to hide" if none) | | | |
| Confirm form empty, no side pre-selected | | | |
| Skeleton shown, camera on the area | | | |
| Highlighted side = side chosen (never the other) | | n/a: both sides of the rib cage | |
| Photo on the body; badge "Reference anatomy, not your bones." visible | | | |
| Rotate / zoom with fingers works | | | |
| On body / Side by side / X-ray only work | | | |
| Time from opening the link to the 3D view < 2 min | | | |
| First try (no reload, no retry) | | | |
| Upload deleted on the phone, job folder gone on the laptop | | | |

After all three: tunnel stopped, server stopped, `$CTAPP_DATA` removed, demo photos removed from the phone.
