"""X-ray confirm API (ANN-67): the region vocabulary for the confirm form and the user's confirmed choice.

``GET /api/xray/regions`` returns :func:`vocabulary_payload`, a stable client-facing view of
``xray_regions.json`` (the same file the resolver reads, so the form and the resolver never disagree).

``POST /api/jobs/{job}/xray/confirm`` calls :func:`confirm` with the body
``{"region": id, "view": "AP"|"PA"|"LAT"|"OBL"|"OTHER", "side": "L"|"R"|"B"|null, "flipped": bool}``.
The choice is stored in ``intake.json``:

* ``xray_confirmed``: ``{region, view, side, flipped, by, at}``. ``by`` is ``"file_confirmed"`` when region,
  view and side all equal the values the resolver read from the file, otherwise ``"user"``. ``at`` is ISO 8601
  UTC. When the file carries a laterality tag and the chosen side differs from it (E4), ``file_side`` records
  the tags and ``side_differs_from_file`` is true.
* ``xray_confirm_history``: every confirm, appended in order (the same entries), so a side change after
  viewing stays on record (B4).

The result manifest is updated with the same ``xray.confirmed`` entry. Errors raise :class:`ConfirmError`
with an HTTP status (400 invalid body, 409 not a finished X-ray job) and a plain message.
"""

from __future__ import annotations

import datetime as _dt
import json
import threading
from pathlib import Path

from emgmirror.ctapp import xray_regions

VIEWS = ("AP", "PA", "LAT", "OBL", "OTHER")
VIEW_NAMES = {"AP": "AP", "PA": "PA", "LAT": "Lateral", "OBL": "Oblique", "OTHER": "Other"}
SIDES = ("L", "R", "B")
SIDE_NAMES = {"L": "Left", "R": "Right", "B": "Both"}
XRAY_KIND = "xray_2d"
_LOCK = threading.Lock()


class ConfirmError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def vocabulary_payload() -> dict:
    """The 13 MVP regions, views and sides for the confirm form (stable shape; ids match the resolver)."""
    vocab = xray_regions.vocabulary()
    regions = []
    for r in vocab["regions"]:
        bones = [b["id"] if isinstance(b, dict) else b for b in r["reference_bones"]]
        regions.append({
            "id": r["id"],
            "name": r["display"],
            "laterality": r["laterality"],  # "required": the form asks for a side; "none": no side
            "bones_template": bones,  # "{s}" is "left" / "right"; see xray_regions.bones()
            "dimmed_bones": [b["id"] for b in r["reference_bones"] if isinstance(b, dict) and b.get("dimmed")],
            # the part of a long bone the viewer's camera frames ("distal" / "proximal" / "acetabulum"), by id
            # template; framing only, the whole bone is still highlighted
            "focus": {b["id"]: b["focus"] for b in r["reference_bones"] if isinstance(b, dict) and b.get("focus")},
            "typical_views": list(r.get("typical_views", [])),
            "partial": r["id"] == "elbow",  # F1: the reference elbow is incomplete
        })
    return {
        "version": vocab.get("version", 1),
        "reference_model": vocab.get("reference_model"),
        "regions": regions,
        "views": [{"id": v, "name": VIEW_NAMES[v]} for v in VIEWS],
        "sides": [{"id": s, "name": SIDE_NAMES[s]} for s in SIDES],
    }


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def validate(body) -> dict:
    """Check a confirm body against the vocabulary; return the normalised choice or raise ``ConfirmError(400)``."""
    if not isinstance(body, dict):
        raise ConfirmError(400, "Send the body area, view and side as a JSON object.")
    unknown = set(body) - {"region", "view", "side", "flipped"}
    if unknown:
        raise ConfirmError(400, f"Unknown field: {sorted(unknown)[0]}.")
    region, view, side = body.get("region"), body.get("view"), body.get("side")
    flipped = body.get("flipped", False)
    entry = xray_regions.regions().get(region) if isinstance(region, str) else None
    if entry is None:
        raise ConfirmError(400, "Choose a body area from the list.")
    if view not in VIEWS:
        raise ConfirmError(400, "Choose a view: AP, PA, Lateral, Oblique or Other.")
    if entry["laterality"] == "required":
        if side not in SIDES:
            raise ConfirmError(400, f"Choose a side for the {entry['display'].lower()}: Left, Right or Both.")
    elif side is not None:
        raise ConfirmError(400, f"The {entry['display'].lower()} has no side; send side as null.")
    if not isinstance(flipped, bool):
        raise ConfirmError(400, "flipped must be true or false.")
    return {"region": region, "view": view, "side": side, "flipped": flipped}


def _read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _write(path: Path, doc: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(doc, indent=2), encoding="utf-8")
    tmp.replace(path)


def confirm(job_dir: Path, body) -> dict:
    """Validate and store a confirm for a finished X-ray job; return the stored ``xray_confirmed`` entry."""
    status_file, intake_file = job_dir / "status.json", job_dir / "intake.json"
    with _LOCK:
        status = _read(status_file) if status_file.is_file() else {}
        info = _read(intake_file) if intake_file.is_file() else {}
        if info.get("kind") != XRAY_KIND or status.get("state") != "done":
            raise ConfirmError(409, "Only a finished X-ray job can be confirmed.")
        choice = validate(body)
        resolved = info.get("resolved") or xray_regions.resolve(info.get("xray"))
        from_file = (resolved.get("region") is not None and resolved.get("view") in VIEWS
                     and (resolved["region"], resolved["view"], resolved.get("side"))
                     == (choice["region"], choice["view"], choice["side"]))
        entry = {**choice, "by": "file_confirmed" if from_file else "user", "at": _now()}
        xray = info.get("xray") or {}
        file_side = {k: xray[k] for k in ("ImageLaterality", "Laterality") if xray.get(k) in SIDES}
        if file_side and choice["side"] is not None:  # E4: the user's side against the file's tags
            entry["file_side"] = file_side
            entry["side_differs_from_file"] = any(v != choice["side"] for v in file_side.values())
        info["xray_confirmed"] = entry
        info.setdefault("xray_confirm_history", []).append(entry)
        _write(intake_file, info)
        manifest_file = job_dir / "result" / "manifest.json"
        if manifest_file.is_file():
            manifest = _read(manifest_file)
            manifest.setdefault("xray", {})["confirmed"] = entry
            manifest["intake"] = info
            _write(manifest_file, manifest)
    return entry
