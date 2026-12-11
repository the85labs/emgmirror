#!/usr/bin/env bash
# Stage the deploy/ctapp build context: a folder that holds ONLY code (ANN-68).
#
#   deploy/ctapp/stage.sh OUT_DIR
#
# Never build the image from the repository root: a working copy can hold personal scans
# (01_clinical_CT/, results/, data/). This script exports an allowlist of paths from the
# committed tree (git archive HEAD), so untracked or ignored files can never reach the image,
# then refuses to finish if any imaging or archive file is in the folder. The only exception is
# the public demo volume listed, file by file, in deploy/ctapp/public-data-allowlist.txt.
#
# Output layout (what deploy/ctapp/Dockerfile expects):
#   Dockerfile  requirements-ctseg.txt  requirements-ctmesh.txt  src/emgmirror/  web/ct-viewer/
set -euo pipefail

out=${1:?usage: stage.sh OUT_DIR}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
allowlist="$here/public-data-allowlist.txt"

# paths copied into the build context (git pathspecs, committed content only)
paths=(
  deploy/ctapp/Dockerfile
  requirements-ctseg.txt
  requirements-ctmesh.txt
  src/emgmirror
  web/ct-viewer
  ":(exclude)web/ct-viewer/tests"
  ":(exclude)**/__pycache__"
)

if [ -e "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null)" ]; then
  echo "stage.sh: refusing: $out exists and is not empty" >&2
  exit 1
fi
mkdir -p "$out"

git -C "$repo" archive --format=tar HEAD -- "${paths[@]}" | tar -x -C "$out"
mv "$out/deploy/ctapp/Dockerfile" "$out/Dockerfile"
rm -rf "$out/deploy"

# public, licensed demo files that may contain image data (exact paths, one per line)
declare -A allowed=()
if [ -f "$allowlist" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line=$(echo "$line" | xargs)
    [ -n "$line" ] && allowed["$line"]=1
  done < "$allowlist"
fi

bad=()
while IFS= read -r -d '' f; do
  rel=${f#"$out"/}
  [ -n "${allowed[$rel]:-}" ] && continue
  lower=$(printf '%s' "$rel" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *.nii | *.nii.gz | *.dcm | *.dicom | *.ima | *.zip | *.nrrd | *.mha | *.mhd)
      bad+=("$rel"); continue ;;
  esac
  # DICOM files often have no extension: "DICM" at byte offset 128
  if [ "$(head -c 132 "$f" | tail -c +129 | tr -d '\000')" = "DICM" ]; then
    bad+=("$rel (DICOM header)")
  fi
done < <(find "$out" -type f -print0)

if [ "${#bad[@]}" -gt 0 ]; then
  echo "stage.sh: refusing to stage imaging/archive data (not in $(basename "$allowlist")):" >&2
  printf '  %s\n' "${bad[@]}" >&2
  rm -rf "$out"
  exit 1
fi

count=$(find "$out" -type f | wc -l | tr -d ' ')
size=$(du -sh "$out" | cut -f1)
echo "stage.sh: staged $count files ($size) from $(git -C "$repo" rev-parse --short HEAD) into $out"
