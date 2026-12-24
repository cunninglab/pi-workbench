#!/usr/bin/env bash
# install-pi-ext.sh — install the she-pi Freehand Pi extension into ~/.pi/agent
#
# Dry-run by default. Pass --apply to make changes.
#
# Usage:
#   scripts/install-pi-ext.sh [--apply] [--set-tui-mode] [--force]
#
#   --apply           create symlink and optionally update settings.json
#   --set-tui-mode    set "tuiMode": "fullscreen" in ~/.pi/agent/settings.json
#                     (with a timestamped backup before editing)
#   --force           replace an existing non-matching destination
set -euo pipefail

APPLY=0
SET_TUI_MODE=0
FORCE=0

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --set-tui-mode) SET_TUI_MODE=1 ;;
    --force) FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC="$REPO_ROOT/packages/pi-freehand-ext/src/index.ts"

PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-${PI_AGENT_DIR:-$HOME/.pi/agent}}"
DEST_DIR="$PI_AGENT_DIR/extensions/she-pi-freehand"
DEST="$DEST_DIR/index.ts"
SETTINGS="$PI_AGENT_DIR/settings.json"

if [[ ! -f "$SRC" ]]; then
  echo "error: extension source not found: $SRC" >&2
  exit 1
fi

if [[ ! -d "$PI_AGENT_DIR" ]]; then
  echo "error: Pi agent directory not found: $PI_AGENT_DIR" >&2
  echo "       Install/run pi first, or set PI_CODING_AGENT_DIR." >&2
  exit 1
fi

if [[ -e "$DEST" || -L "$DEST" ]]; then
  if [[ -L "$DEST" && "$(readlink -f "$DEST" 2>/dev/null || true)" == "$(readlink -f "$SRC")" ]]; then
    LINK_STATE="up-to-date"
  elif [[ "$FORCE" -eq 1 ]]; then
    LINK_STATE="replace"
  else
    echo "error: destination exists and is not the expected symlink: $DEST" >&2
    echo "       Re-run with --force to replace it." >&2
    exit 1
  fi
else
  LINK_STATE="create"
fi

run() {
  if [[ "$APPLY" -eq 1 ]]; then
    "$@"
  else
    printf '  [dry-run]'; printf ' %q' "$@"; printf '\n'
  fi
}

echo "she-pi extension installer"
echo "  source:      $SRC"
echo "  destination: $DEST"
echo "  symlink:     $LINK_STATE"

if [[ "$LINK_STATE" == "create" || "$LINK_STATE" == "replace" ]]; then
  run mkdir -p "$DEST_DIR"
  run ln -sfn "$SRC" "$DEST"
fi

if [[ "$SET_TUI_MODE" -eq 1 ]]; then
  if ! command -v python3 >/dev/null 2>&1; then
    echo "error: python3 is required to update settings.json" >&2
    exit 1
  fi
  if [[ ! -f "$SETTINGS" ]]; then
    echo "  settings:    $SETTINGS (missing; would create)"
  else
    echo "  settings:    $SETTINGS (would set tuiMode=fullscreen with backup)"
  fi

  if [[ "$APPLY" -eq 1 ]]; then
    TS="$(date +%Y%m%d-%H%M%S)"
    BACKUP="$SETTINGS.bak.$TS"
    if [[ -f "$SETTINGS" ]]; then
      cp -p "$SETTINGS" "$BACKUP"
      echo "  backup:      $BACKUP"
    fi
    python3 - "$SETTINGS" <<'PY'
import json, os, sys, tempfile

path = sys.argv[1]
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as exc:
        sys.stderr.write(f"error: cannot parse {path}: {exc}\n")
        sys.exit(1)
    if not isinstance(data, dict):
        sys.stderr.write(f"error: {path} must contain a JSON object\n")
        sys.exit(1)
else:
    data = {}

already = data.get("tuiMode") == "fullscreen"
data["tuiMode"] = "fullscreen"
if already:
    print("  settings:    already set")
    sys.exit(0)

directory = os.path.dirname(os.path.abspath(path))
os.makedirs(directory, exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=".settings.", dir=directory, text=True)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
print("  settings:    tuiMode=fullscreen written")
PY
  else
    echo "  [dry-run] python3 would set tuiMode=fullscreen in $SETTINGS"
  fi
else
  echo "  settings:    unchanged (pass --set-tui-mode to set tuiMode=fullscreen)"
fi

if [[ "$APPLY" -eq 0 ]]; then
  echo "Dry run complete. Re-run with --apply to make changes."
else
  echo "Done."
fi
