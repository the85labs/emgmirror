#!/usr/bin/env python3
"""Copy lint for X-ray mode (ANN-67 D5). Exit 1 when X-ray-mode copy uses a banned word.

An X-ray is shown on a *reference* skeleton. X-ray-mode copy must never suggest a diagnosis, a measurement or
that the 3D body is the user's own, so these words are banned (case-insensitive, whole words; simple
inflections such as -s, -ed, -ing, -ion, -ment(s) count too, e.g. "fractures", "measurements"):

    diagnose, diagnosis, fracture, normal, abnormal, injury, detect, detected, break, finding, healthy,
    accurate, analysis, reconstruct, measure, "your bones", "true size", "AI reads", "3D from your X-ray"

What counts as X-ray-mode copy (the scanned strings):

1. ``web/ct-viewer/src/ui/copy.ts``: every string literal inside the object assigned to ``const XRAY_COPY``
   (``export const XRAY_COPY = { ... }``). Put all X-ray-mode UI text, alt text and notice copy there.
2. Every ``.ts`` / ``.tsx`` file under ``web/ct-viewer/src/xray/``: JSX text, the user-visible attributes
   ``alt``, ``title``, ``aria-label``, ``aria-description``, ``placeholder`` and ``label`` when they are string
   literals, every string literal inside a ``const XRAY_COPY`` object, and every string literal of a file
   whose name starts with ``copy``. Comments are not scanned.
3. Marketing copy for X-ray mode: text files (.md, .html, .txt, .json, .ts, .tsx) under ``web/marketing/``,
   ``marketing/`` or ``docs/marketing/`` whose path contains ``xray`` or ``x-ray`` (whole file text).

Allow-list (exact match, whole string): only the D1 badge and the D2 sub-line. They must each be one string
literal. When an ``XRAY_COPY`` object exists, both must appear in the scanned copy exactly as listed below,
so editing an allow-listed string without updating this list fails the lint. Changing the list needs
product sign-off (ANN-67 D1/D2).

Usage: ``python scripts/lint_xray_copy.py [--root REPO_ROOT]``. Wired into CI (python-tests job).
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path

BANNED = (
    "diagnose", "diagnosis", "fracture", "normal", "abnormal", "injury", "detect", "detected", "break", "finding",
    "healthy", "accurate", "analysis", "reconstruct", "measure", "your bones", "true size", "AI reads",
    "3D from your X-ray",
)
ALLOWLIST = (
    "Reference anatomy, not your bones.",  # ANN-67 D1
    "This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show "
    "your bones, their shape, size or any injury.",  # ANN-67 D2
)
COPY_FILE = Path("web/ct-viewer/src/ui/copy.ts")
XRAY_DIR = Path("web/ct-viewer/src/xray")
MARKETING_DIRS = (Path("web/marketing"), Path("marketing"), Path("docs/marketing"))
MARKETING_SUFFIXES = {".md", ".html", ".txt", ".json", ".ts", ".tsx"}
COPY_OBJECT = "XRAY_COPY"
VISIBLE_ATTRIBUTES = ("alt", "title", "aria-label", "aria-description", "placeholder", "label")
_SUFFIX = r"(?:s|es|d|ed|ing|ion|ions|ment|ments)?"


def _pattern(term: str) -> re.Pattern:
    words = [re.escape(w) for w in term.split()]
    body = r"\s+".join(words)
    suffix = _SUFFIX if len(words) == 1 else ""
    return re.compile(rf"(?<![\w-]){body}{suffix}(?![\w])", re.IGNORECASE)


PATTERNS = [(term, _pattern(term)) for term in BANNED]


@dataclass
class Text:
    file: str
    line: int
    value: str


@dataclass
class Token:
    start: int
    end: int
    value: str


def _lex(src: str) -> tuple[list[Token], str]:
    """String / template literals of a TS(X) source and the source with comments blanked out.

    Template literal ``${...}`` expressions become a space. Quotes inside JSX text are not special in JSX, but
    an apostrophe in JSX text would start a "string" here, so JSX text is read from the comment-blanked
    source by :func:`_jsx_text` instead.
    """
    tokens: list[Token] = []
    out = list(src)
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            out[i:j] = " " * (j - i)
            i = j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out[i:j] = [ch if ch == "\n" else " " for ch in src[i:j]]
            i = j
        elif c in "'\"":
            j, buf = i + 1, []
            while j < n and src[j] != c and src[j] != "\n":
                if src[j] == "\\" and j + 1 < n:
                    buf.append(src[j + 1])
                    j += 2
                    continue
                buf.append(src[j])
                j += 1
            tokens.append(Token(i, j + 1, "".join(buf)))
            i = j + 1
        elif c == "`":
            j, buf, depth = i + 1, [], 0
            while j < n:
                if depth == 0 and src[j] == "`":
                    break
                if src[j] == "\\" and j + 1 < n and depth == 0:
                    buf.append(src[j + 1])
                    j += 2
                    continue
                if src.startswith("${", j) and depth == 0:
                    depth, j = 1, j + 2
                    buf.append(" ")
                    continue
                if depth:
                    depth += {"{": 1, "}": -1}.get(src[j], 0)
                else:
                    buf.append(src[j])
                j += 1
            tokens.append(Token(i, j + 1, "".join(buf)))
            i = j + 1
        else:
            i += 1
    return tokens, "".join(out)


def _line(src: str, pos: int) -> int:
    return src.count("\n", 0, pos) + 1


def _object_span(code: str, tokens: list[Token], name: str) -> tuple[int, int] | None:
    """Span of the object literal assigned to ``const <name>`` (braces inside strings are skipped)."""
    m = re.search(rf"\bconst\s+{name}\b[^=]*=\s*\{{", code)
    if not m:
        return None
    in_string = {k for t in tokens for k in range(t.start, t.end)}
    depth, i = 0, m.end() - 1
    while i < len(code):
        if i not in in_string:
            if code[i] == "{":
                depth += 1
            elif code[i] == "}":
                depth -= 1
                if depth == 0:
                    return m.end() - 1, i + 1
        i += 1
    return m.end() - 1, len(code)


def _jsx_text(src: str, code: str, tokens: list[Token]) -> list[tuple[int, str]]:
    """Text between JSX tags (``>text<``), read from the comment-blanked source; arrows and comparisons skipped."""
    found = []
    # ">text<" or ">text{" (text before an expression), and "}text<" (text after an expression, before a tag)
    for rx in (r"(?<![=\-])>(?!=)([^<>{}]+)(?=[<{])", r"\}([^<>{}]+)(?=<)"):
        for m in re.finditer(rx, code):
            text = m.group(1)
            if re.search(r"[A-Za-z]{2}", text) and not re.search(r"[;=]|&&|\|\||\breturn\b|\bconst\b", text):
                found.append((m.start(1), " ".join(text.split())))
    return found


def scan_ts(path: Path, rel: str, *, whole_file: bool, xray_dir: bool) -> tuple[list[Text], bool]:
    """Scanned strings of one TS(X) file, and whether it defines an ``XRAY_COPY`` object."""
    src = path.read_text(encoding="utf-8")
    tokens, code = _lex(src)
    texts: list[Text] = []
    span = _object_span(code, tokens, COPY_OBJECT)
    if span:
        texts += [Text(rel, _line(src, t.start), t.value) for t in tokens if span[0] <= t.start < span[1]]
    if whole_file:
        texts += [Text(rel, _line(src, t.start), t.value) for t in tokens]
    if xray_dir:
        attrs = "|".join(re.escape(a) for a in VISIBLE_ATTRIBUTES)
        starts = {t.start: t for t in tokens}
        for m in re.finditer(rf"(?<![\w-])(?:{attrs})\s*=\s*(?:\{{\s*)?(?=['\"`])", code):
            tok = starts.get(m.end())
            if tok:
                texts.append(Text(rel, _line(src, tok.start), tok.value))
        texts += [Text(rel, _line(src, pos), text) for pos, text in _jsx_text(src, code, tokens)]
    return texts, span is not None


def collect(root: Path) -> tuple[list[Text], bool]:
    """All X-ray-mode strings under ``root`` and whether an ``XRAY_COPY`` object was found."""
    texts: list[Text] = []
    has_copy_object = False
    copy_file = root / COPY_FILE
    if copy_file.is_file():
        found, has = scan_ts(copy_file, COPY_FILE.as_posix(), whole_file=False, xray_dir=False)
        texts += found
        has_copy_object |= has
    xray_dir = root / XRAY_DIR
    if xray_dir.is_dir():
        for f in sorted(p for p in xray_dir.rglob("*") if p.suffix in (".ts", ".tsx") and p.is_file()):
            found, has = scan_ts(f, f.relative_to(root).as_posix(), whole_file=f.name.lower().startswith("copy"),
                                 xray_dir=True)
            texts += found
            has_copy_object |= has
    for d in MARKETING_DIRS:
        for f in sorted((root / d).rglob("*")) if (root / d).is_dir() else []:
            rel = f.relative_to(root).as_posix()
            if f.is_file() and f.suffix.lower() in MARKETING_SUFFIXES and re.search(r"x-?ray", rel, re.I):
                for n, line in enumerate(f.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                    texts.append(Text(rel, n, line))
    return texts, has_copy_object


def lint(root: Path) -> list[str]:
    """Problems found under ``root`` (empty when the copy is clean)."""
    texts, has_copy_object = collect(root)
    problems = []
    for t in texts:
        if t.value in ALLOWLIST:
            continue
        for term, pattern in PATTERNS:
            m = pattern.search(t.value)
            if m:
                problems.append(f"{t.file}:{t.line}: banned word {m.group(0)!r} ({term}) in X-ray copy: {t.value!r}")
                break  # one report per string
    if has_copy_object:
        present = {t.value for t in texts}
        for allowed in ALLOWLIST:
            if allowed not in present:
                problems.append(
                    f"allow-listed string not found in the X-ray copy (edited or removed?): {allowed!r}. "
                    "Restore it exactly, or update ALLOWLIST in scripts/lint_xray_copy.py with product sign-off.")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args(argv)
    problems = lint(args.root)
    for p in problems:
        print(p)
    if problems:
        print(f"X-ray copy lint: {len(problems)} problem(s). See scripts/lint_xray_copy.py for the rules.")
        return 1
    texts, has_copy_object = collect(args.root)
    print(f"X-ray copy lint: {len(texts)} strings checked, no banned words"
          f"{'' if has_copy_object else ' (no XRAY_COPY object yet)'}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
