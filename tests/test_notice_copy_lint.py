"""ANN-77 N5/N6 lint: the upload notice makes no timing promise and claims nothing that has not shipped.

Scans every string literal (not comments) in the files that hold or render the notice text. Run in CI.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

UPLOAD = Path(__file__).resolve().parents[1] / "web" / "ct-viewer" / "src" / "upload"
NOTICE_FILES = [UPLOAD / "noticeCopy.ts", UPLOAD / "ConsentGate.tsx"]

BANNED = {
    r"\b24\s*h": "no '24 h' timing promise",
    r"\bwithin\b": "no 'within ...' timing promise",
    r"automatically\s+(deleted|removed)": "no 'automatically deleted' promise",
    r"train(ed|ing)?\s+any\s+ai": "'not used to train any AI' needs a recorded decision first (N6)",
    # a retention period is rendered from GET /api/config, never written into the copy
    r"\b\d+(\.\d+)?\s*(h|hrs?|hours?|days?|weeks?|months?)\b": "no hard-coded retention period",
}

_COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.S)
_STRING = re.compile(r"'(?:[^'\\\n]|\\.)*'|\"(?:[^\"\\\n]|\\.)*\"|`(?:[^`\\]|\\.)*`", re.S)
_JSX_TEXT = re.compile(r">([^<>{}]*[A-Za-z][^<>{}]*)<")


def notice_strings(path: Path) -> list[str]:
    src = path.read_text(encoding="utf-8")
    # drop comments, but not '//' inside a string literal (e.g. a URL)
    out, pos = [], 0
    for m in re.finditer(_STRING.pattern + r"|" + _COMMENT.pattern, src, re.S):
        out.append(src[pos:m.start()])
        out.append(m.group(0) if not m.group(0).startswith(("//", "/*")) else " ")
        pos = m.end()
    code = "".join(out) + src[pos:]
    return [m.group(0)[1:-1] for m in _STRING.finditer(code)] + [m.group(1) for m in _JSX_TEXT.finditer(code)]


def find_violations(texts: list[str]) -> list[str]:
    bad = []
    for t in texts:
        for pat, why in BANNED.items():
            if re.search(pat, t, re.I):
                bad.append(f"{why}: {t[:80]!r}")
    return bad


@pytest.mark.parametrize("path", NOTICE_FILES, ids=lambda p: p.name)
def test_notice_copy_has_no_banned_phrases(path):
    strings = notice_strings(path)
    assert strings, f"no strings found in {path}"
    bad = find_violations(strings)
    assert not bad, "\n".join(bad)


def test_lint_catches_the_banned_phrases():
    samples = ["Files are kept for 24 h.", "Removed within a day.", "Uploads are automatically deleted.",
               "Not used to train any AI.", "Kept for 30 days."]
    for s in samples:
        assert find_violations([s]), s
    assert not find_violations(["The server may remove stored files once they are older than ${period}."])
    # delete shipped with ANN-30, so the notice may say the user can delete their upload
    assert not find_violations(["You can delete your upload at any time."])


def test_lint_ignores_comments_but_reads_strings(tmp_path):
    f = tmp_path / "x.ts"
    f.write_text("// never say 24 h\nconst a = 'kept for 24 h'\n/* within */ const b = \"ok\"\n", encoding="utf-8")
    assert notice_strings(f) == ["kept for 24 h", "ok"]


def test_retention_text_is_a_template_filled_from_config():
    src = (UPLOAD / "noticeCopy.ts").read_text(encoding="utf-8")
    assert re.search(r"retention:\s*\(period: string\)\s*=>", src), "retention copy must take the period from config"
    gate = (UPLOAD / "ConsentGate.tsx").read_text(encoding="utf-8")
    # the one retention value (ANN-30 ``CTAPP_RETENTION_DAYS``) through the shared config loader
    assert "loadConfig()" in gate and "retentionPeriod(config.retention_days)" in gate
    # nothing is shown when the server reports no retention period
    assert re.search(r"\{period && \(", gate)


def test_notice_is_marked_draft_and_has_the_grievance_placeholder():
    src = (UPLOAD / "noticeCopy.ts").read_text(encoding="utf-8")
    assert "DRAFT" in src
    assert "'{{GRIEVANCE_CONTACT}}'" in src and "${GRIEVANCE_PLACEHOLDER}" in src
