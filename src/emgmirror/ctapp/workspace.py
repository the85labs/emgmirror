"""The doctor's workspace for one upload (ANN-85 DW-4): measurements, notes (annotations) and bookmarked views.

Stored as ``workspace.json`` in the job folder (not under ``result/``, so it is never served as a result file),
read and written through ``GET`` / ``PUT /api/jobs/{job}/workspace``. Access is the ANN-30 per-owner middleware
(the route is under ``/api/jobs/{job}/``); the file goes with the job folder when the job is deleted.

The free text (note text, measurement labels, bookmark names) is the doctor's own note. It is never logged, never
written to the audit log or to analytics, and error messages never echo it.

Validation (``validate``): a fixed shape, finite coordinates within ``MAX_COORD_MM``, bounded list lengths and text
lengths, a bounded bookmark view state, and a request body of at most ``MAX_BYTES``. Anything else is a 400 with a
generic message. X-ray jobs have no workspace (ANN-67 C4: no measurement tools on an X-ray): 409.
"""
from __future__ import annotations

import json
import math
import time
from pathlib import Path

FILE = "workspace.json"
VERSION = 1
MAX_BYTES = 256 * 1024
MAX_MEASUREMENTS = 200
MAX_ANNOTATIONS = 200
MAX_BOOKMARKS = 50
MAX_TEXT = 280
MAX_NAME = 80
MAX_ID = 40
MAX_STATE_BYTES = 8 * 1024
MAX_STATE_DEPTH = 5
MAX_COORD_MM = 100_000.0
VIEWS = ("slices", "model", "volume")
KINDS = {"distance": 2, "angle": 3}


class WorkspaceError(ValueError):
    """Invalid workspace document; ``message`` is safe to return (it never contains the user's text)."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def empty() -> dict:
    return {"version": VERSION, "measurements": [], "annotations": [], "bookmarks": []}


def _fail(what: str) -> None:
    raise WorkspaceError(f"Invalid workspace: {what}.")


def _id(v, where: str) -> str:
    if not isinstance(v, str) or not 1 <= len(v) <= MAX_ID or not all(c.isalnum() or c in "-_" for c in v):
        _fail(f"{where} id")
    return v


def _text(v, where: str, limit: int, required: bool = False) -> str:
    if v is None and not required:
        return ""
    if not isinstance(v, str) or len(v) > limit or (required and not v.strip()):
        _fail(f"{where} text")
    if any(ord(c) < 32 and c not in "\n\t" for c in v):
        _fail(f"{where} text")
    return v


def _point(v, where: str) -> list[float]:
    if not isinstance(v, list) or len(v) != 3:
        _fail(f"{where} point")
    out = []
    for x in v:
        if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) or abs(x) > MAX_COORD_MM:
            _fail(f"{where} point")
        out.append(float(x))
    return out


def _state(v, depth: int = 0):
    """A bookmark's view state: JSON objects, arrays, finite numbers, short strings, booleans and null."""
    if depth > MAX_STATE_DEPTH:
        _fail("bookmark view state")
    if v is None or isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        if not math.isfinite(v):
            _fail("bookmark view state")
        return v
    if isinstance(v, str):
        if len(v) > 200:
            _fail("bookmark view state")
        return v
    if isinstance(v, list):
        if len(v) > 500:
            _fail("bookmark view state")
        return [_state(x, depth + 1) for x in v]
    if isinstance(v, dict):
        if len(v) > 50 or not all(isinstance(k, str) and len(k) <= 40 for k in v):
            _fail("bookmark view state")
        return {k: _state(x, depth + 1) for k, x in v.items()}
    _fail("bookmark view state")


def validate(doc) -> dict:
    """The cleaned workspace document, or ``WorkspaceError``. Unknown keys are dropped."""
    if not isinstance(doc, dict):
        _fail("not an object")
    if doc.get("version", VERSION) != VERSION:
        _fail("version")
    lists = {k: doc.get(k, []) for k in ("measurements", "annotations", "bookmarks")}
    for k, v in lists.items():
        if not isinstance(v, list):
            _fail(k)
    if len(lists["measurements"]) > MAX_MEASUREMENTS or len(lists["annotations"]) > MAX_ANNOTATIONS \
            or len(lists["bookmarks"]) > MAX_BOOKMARKS:
        _fail("too many items")
    out = empty()
    seen: set[str] = set()

    def unique(i: str) -> str:
        if i in seen:
            _fail("duplicate id")
        seen.add(i)
        return i

    for m in lists["measurements"]:
        if not isinstance(m, dict):
            _fail("measurement")
        kind = m.get("kind")
        if kind not in KINDS or m.get("view") not in VIEWS:
            _fail("measurement kind or view")
        pts = m.get("points")
        if not isinstance(pts, list) or len(pts) != KINDS[kind]:
            _fail("measurement points")
        item = {"id": unique(_id(m.get("id"), "measurement")), "kind": kind, "view": m["view"],
                "points": [_point(p, "measurement") for p in pts],
                "label": _text(m.get("label"), "measurement", MAX_NAME)}
        plane = m.get("plane")
        if plane is not None:
            if not isinstance(plane, int) or isinstance(plane, bool) or plane not in (0, 1, 2):
                _fail("measurement plane")
            item["plane"] = plane
        out["measurements"].append(item)
    for a in lists["annotations"]:
        if not isinstance(a, dict):
            _fail("note")
        out["annotations"].append({"id": unique(_id(a.get("id"), "note")), "lps": _point(a.get("lps"), "note"),
                                   "text": _text(a.get("text"), "note", MAX_TEXT, required=True)})
    for b in lists["bookmarks"]:
        if not isinstance(b, dict) or not isinstance(b.get("state"), dict):
            _fail("bookmark")
        state = _state(b["state"])
        if len(json.dumps(state)) > MAX_STATE_BYTES:
            _fail("bookmark view state")
        out["bookmarks"].append({"id": unique(_id(b.get("id"), "bookmark")),
                                 "name": _text(b.get("name"), "bookmark", MAX_NAME, required=True), "state": state})
    return out


def parse(body: bytes) -> dict:
    if len(body) > MAX_BYTES:
        raise WorkspaceError("Workspace is too large.", 413)
    try:
        doc = json.loads(body or b"null")
    except (ValueError, UnicodeDecodeError):
        raise WorkspaceError("Invalid workspace: not JSON.") from None
    return validate(doc)


def read(d: Path) -> dict:
    f = d / FILE
    if not f.is_file():
        return empty()
    try:
        return validate(json.loads(f.read_text(encoding="utf-8")))
    except (ValueError, WorkspaceError):
        return empty()


def write(d: Path, doc: dict) -> str:
    """Write atomically; returns the save time (ISO 8601, UTC)."""
    saved_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    f = d / FILE
    tmp = f.with_name(f.name + ".tmp")
    tmp.write_text(json.dumps({**doc, "saved_at": saved_at}), encoding="utf-8")
    tmp.replace(f)
    return saved_at
