#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KREEYA_HOME="${KREEYA_HOME:-$HOME/.kreeya}"
KREEYA_CONFIG_SCHEMA_URL="${KREEYA_CONFIG_SCHEMA_URL:-https://raw.githubusercontent.com/anuran-roy/kreeya/main/schema/config.schema.json}"

# Reserved hook: a future browse() feature may need a ~150MB Chromium binary.
# Default OFF in this wave; nothing downloads a browser yet. install.sh passes
# this through, and uninstall.sh removes $KREEYA_HOME/browsers if present.
KREEYA_INSTALL_BROWSER="${KREEYA_INSTALL_BROWSER:-0}"

log() {
  printf '[kreeya-bootstrap] %s\n' "$*"
}

fail() {
  printf '[kreeya-bootstrap] ERROR: %s\n' "$*" >&2
  exit 1
}

# 1. Verify OS (Linux or macOS only)
OS="$(uname -s)"
if [[ "$OS" != "Linux" && "$OS" != "Darwin" ]]; then
  fail "kreeya supports Linux and macOS only (detected: $OS)"
fi

# 2. Check prerequisites (bun, pnpm, git, nono)
command -v git >/dev/null 2>&1 || fail "git is required"

if ! command -v bun >/dev/null 2>&1; then
  if [[ -x "$HOME/.bun/bin/bun" ]]; then
    fail "bun is installed at ~/.bun/bin but not on PATH. Run:
  export PATH=\"\$HOME/.bun/bin:\$PATH\""
  fi
  fail "bun is required for OpenTUI (@opentui/core). Install with:
  curl -fsSL https://bun.sh/install | bash"
fi

command -v pnpm >/dev/null 2>&1 || fail "pnpm is required. Install via corepack enable or https://pnpm.io"

MIN_NONO_VERSION="0.74.0"

nono_install_hint() {
  if [[ "$OS" == "Linux" ]]; then
    printf '%s' "curl -fsSL https://nono.sh/install.sh | sh"
  else
    printf '%s' "brew install nono (or: curl -fsSL https://nono.sh/install.sh | sh)"
  fi
}

verify_nono() {
  local install_cmd
  install_cmd="$(nono_install_hint)"

  if ! command -v nono >/dev/null 2>&1; then
    local known_nono_dirs=("$HOME/.local/bin" "$HOME/.cargo/bin" "/opt/homebrew/bin" "/usr/local/bin")
    for dir in "${known_nono_dirs[@]}"; do
      if [[ -x "$dir/nono" ]]; then
        local display_dir="${dir/#$HOME/~}"
        local export_dir="${dir/#$HOME/\$HOME}"
        fail "nono is installed at ${display_dir} but not on PATH. Run:
  export PATH=\"${export_dir}:\$PATH\""
      fi
    done
    fail "'nono' capability-based sandbox (>= ${MIN_NONO_VERSION}) is required on PATH.
Install the real nono sandbox from https://nono.sh:
  ${install_cmd}
NOTE: Do NOT install the unrelated npm package 'nono-cli' — it is a different tool."
  fi

  if ! nono run --help 2>/dev/null | grep -q -- '--block-net'; then
    fail "The 'nono' binary at $(command -v nono) is NOT the capability-based sandbox from https://nono.sh (it lacks 'nono run --block-net').
If you installed the unrelated npm package 'nono-cli', uninstall it and install the real nono (>= ${MIN_NONO_VERSION}) from https://nono.sh:
  ${install_cmd}"
  fi

  local ver
  ver="$(nono --version 2>/dev/null || echo 'unknown')"
  log "Found verified nono sandbox: $ver"
}

verify_nono

# 3. Install workspace dependencies
log "Installing workspace dependencies with pnpm..."
(cd "$REPO_ROOT" && pnpm install)

# 4. Initialize host-only ~/.kreeya directory layout (mode 0700)
log "Initializing $KREEYA_HOME..."
mkdir -p -m 0700 "$KREEYA_HOME" "$KREEYA_HOME/run" "$KREEYA_HOME/sessions" "$KREEYA_HOME/scratch" "$KREEYA_HOME/skills"

# Browser provisioning hook for browse() (off by default). browse() is opt-in
# (tools.browse.enabled) and its default backend is Camoufox (`camoufox-js` +
# `playwright-core`), with patchright, clearcote, nodriver, cloakbrowser, and
# playwright also selectable. Binaries are installed separately so this script
# only provisions the directory and never downloads anything.
if [[ "$KREEYA_INSTALL_BROWSER" != "0" ]]; then
  log "KREEYA_INSTALL_BROWSER=$KREEYA_INSTALL_BROWSER: creating $KREEYA_HOME/browsers. The browser binary itself is not downloaded here — install your chosen backend (default: 'pnpm add camoufox-js \"playwright-core@<1.63.0\" && pnpm exec camoufox-js fetch') before enabling tools.browse."
  mkdir -p -m 0700 "$KREEYA_HOME/browsers"
fi

if [[ ! -f "$KREEYA_HOME/config.json" ]]; then
  cat >"$KREEYA_HOME/config.json" <<EOF
{
  "\$schema": "$KREEYA_CONFIG_SCHEMA_URL",
  "security": {
    "hardDeny": ["rm -rf /"],
    "askCheckpoints": ["git push"],
    "blockedPaths": ["~/.ssh", "~/.aws", "~/.gnupg", "~/.kreeya"]
  },
  "preferences": {
    "model": "default",
    "temperature": 0.2
  },
  "rootServices": {
    "classifierSocket": "~/.kreeya/run/classifier.sock",
    "classifierMode": "shadow"
  }
}
EOF
  chmod 0600 "$KREEYA_HOME/config.json"
  log "Created default $KREEYA_HOME/config.json (classifierMode=shadow)"
fi

# 5. Ensure launcher scripts are executable
chmod +x "$REPO_ROOT/bin/kreeya" "$REPO_ROOT/bin/kreeyad" "$REPO_ROOT/bin/kreeya-classifier"

# 6. Pick a symlink destination on PATH
pick_bin_dir() {
  if [[ -n "${KREEYA_BIN_DIR:-}" ]]; then
    mkdir -p "$KREEYA_BIN_DIR"
    printf '%s' "$KREEYA_BIN_DIR"
    return
  fi

  local candidates=(
    "$HOME/.local/bin"
    "$HOME/.bun/bin"
    "/usr/local/bin"
  )
  for dir in "${candidates[@]}"; do
    if [[ ":$PATH:" == *":$dir:"* && ( -w "$dir" || ( ! -e "$dir" && -w "$(dirname "$dir")" ) ) ]]; then
      mkdir -p "$dir"
      printf '%s' "$dir"
      return
    fi
  done

  mkdir -p "$HOME/.local/bin"
  printf '%s' "$HOME/.local/bin"
}

BIN_DIR="$(pick_bin_dir)"
log "Symlinking binaries into $BIN_DIR..."
ln -sf "$REPO_ROOT/bin/kreeya" "$BIN_DIR/kreeya"
ln -sf "$REPO_ROOT/bin/kreeyad" "$BIN_DIR/kreeyad"
ln -sf "$REPO_ROOT/bin/kreeya-classifier" "$BIN_DIR/kreeya-classifier"

if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  log "NOTE: $BIN_DIR is not on your current PATH. Add this to your shell rc:"
  log "  export PATH=\"$BIN_DIR:\$PATH\""
fi

log "Done! Verify with:"
log "  which kreeya"
log "  kreeya --prompt \"/status\""
