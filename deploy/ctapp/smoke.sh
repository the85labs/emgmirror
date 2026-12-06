#!/usr/bin/env bash
# Smoke check after a deploy (ANN-68): GET <url>/api/version until it reports the expected commit SHA.
#
#   deploy/ctapp/smoke.sh URL EXPECTED_SHA [TIMEOUT_SECONDS]
#
# Cold starts of the CT image take a while, so it retries for TIMEOUT_SECONDS (default 600).
# A public service answers without a token; for a private one (401/403) it retries with an identity
# token from the active gcloud credentials, if gcloud can mint one for that audience.
set -euo pipefail

url=${1:?usage: smoke.sh URL EXPECTED_SHA [TIMEOUT_SECONDS]}
want=${2:?usage: smoke.sh URL EXPECTED_SHA [TIMEOUT_SECONDS]}
timeout=${3:-600}
url=${url%/}
deadline=$(( $(date +%s) + timeout ))
auth=()
got=""

while :; do
  body=$(curl -sS --max-time 30 -w '\n%{http_code}' "${auth[@]}" "$url/api/version" 2>/dev/null || printf '\n000')
  code=${body##*$'\n'}
  body=${body%$'\n'*}
  if [ "$code" = 200 ]; then
    got=$(printf '%s' "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || true)
    if [ "$got" = "$want" ]; then
      echo "smoke: $url/api/version reports $got"
      exit 0
    fi
    echo "smoke: $url still serves ${got:-<no sha>}, waiting for $want"
  elif { [ "$code" = 401 ] || [ "$code" = 403 ]; } && [ "${#auth[@]}" -eq 0 ]; then
    if token=$(gcloud auth print-identity-token --audiences="$url" 2>/dev/null) && [ -n "$token" ]; then
      echo "smoke: service is private (HTTP $code), retrying with an identity token"
      auth=(-H "Authorization: Bearer $token")
      continue
    fi
    echo "smoke: HTTP $code and no identity token available" >&2
  else
    echo "smoke: HTTP $code from $url/api/version"
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "smoke: FAILED: $url/api/version did not report $want within ${timeout}s (last: ${got:-HTTP $code})" >&2
    exit 1
  fi
  sleep 15
done
