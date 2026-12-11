"""Copy lint for retention statements (ANN-30 AC 12, shared with ANN-77 N5).

Any retention statement in the UI must be generated from the server's config (``GET /api/config``
``retention_days``, i.e. ``CTAPP_RETENTION_DAYS``). Since MVP-3 the one retention statement is the ANN-77 notice
(``NOTICE.retention`` in ``web/ct-viewer/src/upload/noticeCopy.ts``, rendered by ``ConsentGate``). Hard-coded timing promises
are banned from UI copy: "24 h" / "24 hours", "within <time>" / "within …", and "automatically deleted".
Distances such as "within 5 mm" are not timing statements and stay allowed.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

VIEWER = Path(__file__).resolve().parents[1] / "web" / "ct-viewer"
UI_FILES = sorted([*(VIEWER / "src").rglob("*.ts"), *(VIEWER / "src").rglob("*.tsx"), VIEWER / "index.html",
                   VIEWER / "public" / "sw.js"])
TIME_UNIT = r"(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?)\b"
BANNED = {
    "24 h": re.compile(r"\b24\s*-?\s*(?:h\b|hrs?\b|hours?\b)", re.I),
    "within <time>": re.compile(r"\bwithin\s+(?:\d+(?:\.\d+)?|a|an|one|two|few|several|\$\{[^}]*\})\s*" + TIME_UNIT, re.I),
    "within …": re.compile(r"\bwithin\s*(?:…|\.\.\.)", re.I),
    "automatically deleted": re.compile(r"\bautomatic(?:ally)?\s+(?:deleted|deletion|removed|erased)", re.I),
}


def banned_in(text: str) -> list[str]:
    return [name for name, rx in BANNED.items() if rx.search(text)]


@pytest.mark.parametrize("path", UI_FILES, ids=lambda p: str(p.relative_to(VIEWER)))
def test_no_hard_coded_retention_promises(path):
    hits = [(n, ln.strip()) for n, ln in enumerate(path.read_text(encoding="utf-8").splitlines(), 1) if banned_in(ln)]
    assert not hits, f"{path.relative_to(VIEWER)}: retention copy must come from config: {hits}"


@pytest.mark.parametrize("text", [
    "Jobs are eligible for cleanup after the configured retention period (default 24 hours).",
    "Results are kept for 24 h.",
    "Your upload is removed within 7 days.",
    "We delete it within an hour.",
    "Deleted within …",
    "Files are automatically deleted after a week.",
    "automatic deletion runs nightly",
])
def test_lint_catches_banned_phrases(text):
    assert banned_in(text)


@pytest.mark.parametrize("text", [
    "This structure is within 5 mm of the scan boundary.",
    "You can delete an upload and its results at any time from its result page.",
    "Uploads and their results are kept for ${days} days after upload, then removed.",
])
def test_lint_allows_other_copy(text):
    assert not banned_in(text)


def test_retention_copy_is_generated_from_config():
    notice = (VIEWER / "src" / "upload" / "noticeCopy.ts").read_text(encoding="utf-8")
    assert "retention: (period: string) =>" in notice
    assert "export function retentionPeriod(days: number | null | undefined)" in notice
    gate = (VIEWER / "src" / "upload" / "ConsentGate.tsx").read_text(encoding="utf-8")
    assert "loadConfig()" in gate and "retentionPeriod(config.retention_days)" in gate
    jobs = (VIEWER / "src" / "lib" / "jobs.ts").read_text(encoding="utf-8")
    assert "fetch('/api/config'" in jobs and "retention_days: number | null" in jobs
    # the upload page renders the notice before the file picker, so the statement is always shown first
    home = (VIEWER / "src" / "upload" / "UploadHome.tsx").read_text(encoding="utf-8")
    assert "<ConsentGate" in home
