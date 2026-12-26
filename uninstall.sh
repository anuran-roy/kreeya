#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KREEYA_HOME="${KREEYA_HOME:-$HOME/.kreeya}"

log() {
  printf '[kreeya-uninstall] %s\n' "$*"
}

# 1. Stop running kreeyad / kreeya-classifier processes
log "Stopping any running kreeyad or kreeya-classifier processes..."
pkill -f "$REPO_ROOT/packages/daemon/src/bin.ts" 2>/dev/null || true
pkill -f "$REPO_ROOT/packages/classifier-daemon/src/server.ts" 2>/dev/null || true

# 2. Remove kreeya, kreeyad, and kreeya-classifier symlinks
BIN_DIRS=()
if [[ -n "${KREEYA_BIN_DIR:-}" ]]; then
  BIN_DIRS+=("$KREEYA_BIN_DIR")
else
  BIN_DIRS+=("$HOME/.local/bin" "$HOME/.bun/bin" "/usr/local/bin")
fi

BINARIES=(kreeya kreeyad kreeya-classifier)
for dir in "${BIN_DIRS[@]}"; do
  [[ -d "$dir" ]] || continue
  for bin in "${BINARIES[@]}"; do
    target="$dir/$bin"
    if [[ -L "$target" ]]; then
      rm -f "$target"
      log "Removed symlink: $target"
    fi
  done
done

# 3. Remove everything in $KREEYA_HOME except sessions/
if [[ -d "$KREEYA_HOME" ]]; then
  shopt -s dotglob nullglob
  for entry in "$KREEYA_HOME"/*; do
    base="$(basename "$entry")"
    if [[ "$base" == "sessions" ]]; then
      log "Preserving sessions directory: $entry"
      continue
    fi
    rm -rf "$entry"
    log "Removed: $entry"
  done
  shopt -u dotglob nullglob
else
  log "No $KREEYA_HOME directory found; nothing to clean."
fi

log "Uninstall complete. Source checkout ($REPO_ROOT) and $KREEYA_HOME/sessions were preserved."
