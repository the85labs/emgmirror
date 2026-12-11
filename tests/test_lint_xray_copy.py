"""ANN-67 D5: the X-ray copy lint (scripts/lint_xray_copy.py) passes on the repo and catches seeded problems."""

from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "lint_xray_copy.py"
_spec = importlib.util.spec_from_file_location("lint_xray_copy", SCRIPT)
lint_mod = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = lint_mod  # dataclasses look the module up while the class is created
_spec.loader.exec_module(lint_mod)

D1, D2 = lint_mod.ALLOWLIST

COPY_TS = f"""// Interface text
export const COPY = {{
  notice: 'Not for diagnosis. Measurements are approximate.',  // CT copy: not X-ray mode, not scanned
}}

/** X-ray-mode copy (scanned by scripts/lint_xray_copy.py) */
export const XRAY_COPY = {{
  badge: '{D1}',
  subline:
    '{D2}',
  plane: 'Your X-ray (original image).',
  // a comment saying diagnose is not scanned
  sideConflict: (file: string, chosen: string) => `The file says ${{file}}, but you chose ${{chosen}}. Which is correct?`,
  nested: {{ e1: "We couldn't tell which part of the body this X-ray shows. Please choose it." }},
}}

export const AFTER = {{ other: 'normal text outside XRAY_COPY is not scanned' }}
"""

VIEW_TSX = """import { XRAY_COPY } from '../ui/copy'
export default function XrayView() {
  const cls = 'normal-weight'  // code strings are not copy
  return (
    <div className={cls}>
      <img src="x.png" alt="Your X-ray (display copy)" />
      <p>Your X-ray{' '}is shown next to the reference skeleton.</p>
      {/* a comment with fracture is not scanned */}
    </div>
  )
}
"""


def make_tree(root: Path, copy_ts: str = COPY_TS, view: str = VIEW_TSX) -> Path:
    (root / "web/ct-viewer/src/ui").mkdir(parents=True)
    (root / "web/ct-viewer/src/xray").mkdir(parents=True)
    (root / "web/ct-viewer/src/ui/copy.ts").write_text(copy_ts, encoding="utf-8")
    (root / "web/ct-viewer/src/xray/XrayView.tsx").write_text(view, encoding="utf-8")
    return root


def test_repo_copy_is_clean():
    assert lint_mod.lint(ROOT) == []
    assert subprocess.run([sys.executable, str(SCRIPT)], cwd=ROOT).returncode == 0


def test_clean_tree_passes_and_scopes_are_right(tmp_path):
    root = make_tree(tmp_path)
    assert lint_mod.lint(root) == []
    texts, has_object = lint_mod.collect(root)
    values = {t.value for t in texts}
    assert has_object and D1 in values and D2 in values
    assert "Your X-ray (display copy)" in values  # alt text
    assert any(v.startswith("is shown next to the reference skeleton") for v in values)  # JSX text
    assert not any("Measurements" in v or "outside XRAY_COPY" in v or "normal-weight" in v for v in values)


@pytest.mark.parametrize("word", ["diagnose", "diagnosis", "fracture", "normal", "abnormal", "injury", "detect",
                                  "detected", "break", "finding", "healthy", "accurate", "analysis", "reconstruct",
                                  "measure", "your bones", "true size", "AI reads", "3D from your X-ray",
                                  "Fractures", "measurements", "YOUR   BONES"])
def test_seeded_banned_word_in_copy_object_fails(tmp_path, word):
    root = make_tree(tmp_path, COPY_TS.replace("Your X-ray (original image).", f"Your X-ray ({word})."))
    problems = lint_mod.lint(root)
    assert len(problems) == 1 and "copy.ts:" in problems[0], problems
    assert subprocess.run([sys.executable, str(SCRIPT), "--root", str(root)], capture_output=True).returncode == 1


@pytest.mark.parametrize("seed", [
    VIEW_TSX.replace('alt="Your X-ray (display copy)"', 'alt="X-ray with a fracture"'),
    VIEW_TSX.replace("is shown next to the reference skeleton.", "AI reads your scan."),
    VIEW_TSX.replace("<div className={cls}>", '<div className={cls} title="Healthy knee">'),
])
def test_seeded_banned_word_in_xray_component_fails(tmp_path, seed):
    problems = lint_mod.lint(make_tree(tmp_path, view=seed))
    assert len(problems) == 1 and "XrayView.tsx:" in problems[0], problems


def test_words_containing_banned_words_are_fine(tmp_path):
    # whole words only: "Breakfast" and "outbreaks" do not contain the word "break"
    root = make_tree(tmp_path, COPY_TS.replace("Your X-ray (original image).", "Breakfast and outbreaks."))
    assert lint_mod.lint(root) == []


def test_editing_an_allow_listed_string_fails(tmp_path):
    edited = COPY_TS.replace(D1, "Reference anatomy, not your own bones.")
    problems = lint_mod.lint(make_tree(tmp_path, edited))
    assert any("allow-listed string not found" in p for p in problems)
    assert not any("banned word" in p for p in problems)  # only the allow-list check catches this edit
    reworded = COPY_TS.replace(D2, D2.replace("public dataset", "open dataset"))
    problems = lint_mod.lint(make_tree(tmp_path / "b", reworded))
    assert any("allow-listed string not found" in p for p in problems)  # edited without updating the list
    assert any("banned word" in p for p in problems)  # and its banned words are no longer exempt


def test_allow_list_is_exactly_d1_and_d2():
    assert lint_mod.ALLOWLIST == (
        "Reference anatomy, not your bones.",
        "This is a standard skeleton from a public dataset. It shows where your X-ray was taken. It does not show "
        "your bones, their shape, size or any injury.",
    )


def test_marketing_copy_for_xray_is_scanned(tmp_path):
    root = make_tree(tmp_path)
    (root / "web/marketing").mkdir(parents=True)
    (root / "web/marketing/xray-landing.md").write_text("# See it in 3D\nGet 3D from your X-ray today.\n")
    (root / "web/marketing/ct-landing.md").write_text("Measure your CT.\n")  # not X-ray copy
    problems = lint_mod.lint(root)
    assert len(problems) == 1 and "xray-landing.md:2" in problems[0], problems
