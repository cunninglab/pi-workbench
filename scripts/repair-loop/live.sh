#!/usr/bin/env bash
set -euo pipefail
umask 077
if (( $# != 6 )); then
  printf '%s\n' "Usage: bash live.sh ABSOLUTE_SDK ABSOLUTE_EXTENSION ABSOLUTE_AUTH PROVIDER MODEL ABSOLUTE_NEW_EVIDENCE_DIR" >&2
  exit 64
fi
sdk=$1
candidate=$2
auth=$3
provider=$4
model=$5
evidence=$6
harness=$(realpath "$(dirname "$0")/run.mjs")
[[ $sdk = /* && $candidate = /* && $auth = /* && $evidence = /* ]]
mkdir -m 700 "$evidence"
mkdir -m 700 "$evidence"/{home,config,state,cache,runtime}
opts=(FREEHAND_DELEGATED="${FREEHAND_DELEGATED:-0}" PATH="$PATH" HOME="$evidence/home" XDG_CONFIG_HOME="$evidence/config"
  XDG_STATE_HOME="$evidence/state" XDG_CACHE_HOME="$evidence/cache"
  XDG_RUNTIME_DIR="$evidence/runtime" CI=1 LANG=C.UTF-8)
auth_meta=$(stat -c '%i:%s:%Y:%Z' "$auth")
assert_auth_unchanged() {
  [[ $auth_meta = "$(stat -c '%i:%s:%Y:%Z' "$auth")" ]]
}
trap assert_auth_unchanged EXIT
sha256sum "$harness" "$(dirname "$harness")/fixture.py" "$(dirname "$candidate")/"*.ts "$sdk" > "$evidence/sources.sha256"
run_phase() {
  local phase=$1 duration=$2
  if ! env -i "${opts[@]}" timeout "$duration" node "$harness" "$sdk" "$candidate" "$auth" "$provider" "$model" "$phase" "$evidence/session" \
    > "$evidence/$phase.log" 2>&1; then
    cat "$evidence/$phase.log" >&2
    return 1
  fi
  cat "$evidence/$phase.log"
}
run_phase create 300s
run_phase reopen 150s
sha256sum -c --status "$evidence/sources.sha256"
