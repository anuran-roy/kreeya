#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KREEYA_HOME="${KREEYA_HOME:-$HOME/.kreeya}"

# Where install.sh puts its managed checkout, and the marker file it writes
# there. A directory without the marker is treated as a hand-made clone and is
# never deleted.
KREEYA_SRC_DIR="${KREEYA_SRC_DIR:-$HOME/.local/share/kreeya}"
INSTALLER_MARKER=".kreeya-installer"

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

# 3. Remove the browser cache if a previous install provisioned one
#    (reserved for the future browse() feature; ~150MB Chromium lives here).
if [[ -d "$KREEYA_HOME/browsers" ]]; then
  rm -rf "$KREEYA_HOME/browsers"
  log "Removed browser cache: $KREEYA_HOME/browsers"
fi

# 4. Remove everything in $KREEYA_HOME except sessions/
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

# 5. Remove the installer-managed checkout created by install.sh, if any.
#    Only directories carrying the installer marker are touched, so a
#    hand-made clone is never deleted. The directory this script is running
#    from is left alone (deleting it mid-run is unsafe).
if [[ -d "$KREEYA_SRC_DIR" && -f "$KREEYA_SRC_DIR/$INSTALLER_MARKER" ]]; then
  src_dir_real="$(cd -P "$KREEYA_SRC_DIR" 2>/dev/null && pwd || printf '%s' "$KREEYA_SRC_DIR")"
  if [[ "$REPO_ROOT" == "$src_dir_real" ]]; then
    log "This uninstall.sh is running from the installer-managed checkout ($src_dir_real)."
    log "Leaving it in place; remove it yourself once this script exits:"
    log "  rm -rf \"$src_dir_real\""
  else
    rm -rf "$KREEYA_SRC_DIR"
    log "Removed installer-managed checkout: $KREEYA_SRC_DIR"
  fi
fi

log "Uninstall complete. $KREEYA_HOME/sessions and any source checkout outside $KREEYA_SRC_DIR were preserved."
