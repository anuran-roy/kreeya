#!/bin/sh
# Kreeya one-line installer / updater.
#
#   curl -fsSL <installer-url> | sh
#
# What it does:
#   1. Detects the OS and CPU architecture (Linux and macOS only).
#   2. Installs pnpm, bun and nono if they are missing, saying what it installs.
#   3. Fetches Kreeya from a release tarball verified against a SHA-256 checksum,
#      falling back to a git clone when no release asset is available.
#   4. Runs the repo's own bootstrap.sh.
#
# It is idempotent: re-running it updates an existing install in place, so the
# same command doubles as an updater. Uninstall with uninstall.sh.
#
# Environment overrides (all optional):
#   KREEYA_VERSION=latest|<tag>   release tag to install       (default: latest)
#   KREEYA_SRC_DIR=<dir>          where the checkout lives     (default: ~/.local/share/kreeya)
#   KREEYA_HOME=<dir>             host-only state dir          (default: ~/.kreeya)
#   KREEYA_BIN_DIR=<dir>          where binaries are symlinked (passed to bootstrap.sh)
#   KREEYA_INSTALL_BROWSER=0|1    reserved hook for browse()   (default: 0, off)
#   KREEYA_FORCE_CLONE=1          skip the tarball, clone instead
#   KREEYA_REPO_URL / KREEYA_RELEASE_BASE_URL / KREEYA_GIT_REF
#
# This script is POSIX sh on purpose: it is piped into `sh`, which may be dash,
# ash or bash. Do not use bashisms here.

set -eu

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# TODO(#42): the hosting URL for the installer and for the release assets is
# not decided yet (see docs/roadmap/installer.md -> "Open questions"). These
# three variables are the only knobs that need to change once hosting is
# settled; everything else derives from them.
KREEYA_REPO_URL="${KREEYA_REPO_URL:-https://github.com/anuran-roy/kreeya.git}"
KREEYA_RELEASE_BASE_URL="${KREEYA_RELEASE_BASE_URL:-https://github.com/anuran-roy/kreeya/releases}"
KREEYA_GIT_REF="${KREEYA_GIT_REF:-main}"

# Release assets expected at
#   $KREEYA_RELEASE_BASE_URL/download/<tag>/$KREEYA_TARBALL_NAME
#   $KREEYA_RELEASE_BASE_URL/download/<tag>/$KREEYA_TARBALL_NAME.sha256
# With KREEYA_VERSION=latest the URL becomes
#   $KREEYA_RELEASE_BASE_URL/latest/download/$KREEYA_TARBALL_NAME
# which GitHub resolves to the newest release without an API call.
KREEYA_TARBALL_NAME="${KREEYA_TARBALL_NAME:-kreeya-src.tar.gz}"

KREEYA_VERSION="${KREEYA_VERSION:-latest}"
KREEYA_SRC_DIR="${KREEYA_SRC_DIR:-$HOME/.local/share/kreeya}"
KREEYA_HOME="${KREEYA_HOME:-$HOME/.kreeya}"
KREEYA_FORCE_CLONE="${KREEYA_FORCE_CLONE:-0}"

# Reserved hook: a future browse() feature may need a ~150MB Chromium binary.
# Default OFF in this wave; nothing downloads a browser yet.
KREEYA_INSTALL_BROWSER="${KREEYA_INSTALL_BROWSER:-0}"

MIN_NONO_VERSION="0.74.0"

# Written into an installer-managed checkout so uninstall.sh can tell it apart
# from a hand-made git clone.
INSTALLER_MARKER=".kreeya-installer"

TMP_DIR=""

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

log() {
  printf '[kreeya-install] %s\n' "$*"
}

warn() {
  printf '[kreeya-install] WARNING: %s\n' "$*" >&2
}

fail() {
  printf '[kreeya-install] ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT HUP INT TERM

# ---------------------------------------------------------------------------
# Platform detection
# ---------------------------------------------------------------------------

OS_NAME=""
ARCH_NAME=""

detect_platform() {
  os="$(uname -s)"
  case "$os" in
    Linux) OS_NAME="linux" ;;
    Darwin) OS_NAME="darwin" ;;
    *)
      fail "kreeya supports Linux and macOS only (detected OS: $os).
Nothing was installed. See https://github.com/anuran-roy/kreeya for details."
      ;;
  esac

  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) ARCH_NAME="x64" ;;
    arm64|aarch64) ARCH_NAME="arm64" ;;
    *)
      # Kreeya itself is installed from source, so an unusual architecture is
      # not fatal here; the bun/nono installers will complain if they cannot
      # support it. Warn loudly instead of failing.
      ARCH_NAME="$arch"
      warn "unrecognised CPU architecture '$arch'; continuing, but bun or nono may not have a build for it"
      ;;
  esac

  log "Detected platform: $OS_NAME/$ARCH_NAME"
}

# ---------------------------------------------------------------------------
# PATH handling
# ---------------------------------------------------------------------------

# Make freshly installed tools visible to the rest of this script (and to
# bootstrap.sh, which runs as a child process).
ensure_path_entries() {
  for dir in "$HOME/.bun/bin" "$HOME/.local/bin" "$HOME/.local/share/pnpm"; do
    if [ -d "$dir" ]; then
      case ":$PATH:" in
        *":$dir:"*) ;;
        *) PATH="$dir:$PATH" ;;
      esac
    fi
  done
  export PATH
}

# ---------------------------------------------------------------------------
# Prerequisite installers
# ---------------------------------------------------------------------------

install_bun() {
  if command -v bun >/dev/null 2>&1; then
    log "bun already installed: $(bun --version 2>/dev/null || echo unknown)"
    return 0
  fi

  log "Installing bun (JavaScript runtime required by OpenTUI) from https://bun.sh/install ..."
  curl -fsSL https://bun.sh/install | bash
  ensure_path_entries

  if ! command -v bun >/dev/null 2>&1; then
    fail "bun was installed but is not on PATH. Add this to your shell rc and re-run:
  export PATH=\"\$HOME/.bun/bin:\$PATH\""
  fi
  log "Installed bun: $(bun --version 2>/dev/null || echo unknown)"
}

install_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    log "pnpm already installed: $(pnpm --version 2>/dev/null || echo unknown)"
    return 0
  fi

  log "Installing pnpm (workspace package manager) from https://get.pnpm.io/install.sh ..."
  if curl -fsSL https://get.pnpm.io/install.sh | env PNPM_HOME="$HOME/.local/share/pnpm" sh -; then
    ensure_path_entries
  else
    warn "the pnpm standalone installer failed"
  fi

  if ! command -v pnpm >/dev/null 2>&1 && command -v corepack >/dev/null 2>&1; then
    log "Falling back to corepack to provide pnpm..."
    corepack enable pnpm || warn "corepack enable pnpm failed"
  fi

  if ! command -v pnpm >/dev/null 2>&1; then
    fail "pnpm is required but could not be installed. Install it manually (https://pnpm.io/installation) and re-run this script."
  fi
  log "Installed pnpm: $(pnpm --version 2>/dev/null || echo unknown)"
}

# True when the `nono` on PATH is the capability-based sandbox from nono.sh
# (and not the unrelated `nono-cli` npm package).
nono_is_real() {
  command -v nono >/dev/null 2>&1 || return 1
  nono run --help 2>/dev/null | grep -q -- '--block-net' || return 1
  return 0
}

install_nono() {
  if nono_is_real; then
    log "nono already installed: $(nono --version 2>/dev/null || echo unknown)"
    return 0
  fi

  if command -v nono >/dev/null 2>&1; then
    warn "found a 'nono' at $(command -v nono) that is not the capability-based sandbox from https://nono.sh (it lacks 'nono run --block-net'); installing the real one"
  fi

  log "Installing nono (>= ${MIN_NONO_VERSION}, capability-based OS sandbox) from https://nono.sh ..."
  if [ "$OS_NAME" = "darwin" ] && command -v brew >/dev/null 2>&1; then
    log "Using Homebrew: brew install nono"
    brew install nono || warn "brew install nono failed; falling back to the nono.sh installer"
  fi

  if ! nono_is_real; then
    curl -fsSL https://nono.sh/install.sh | sh
    ensure_path_entries
  fi

  if ! nono_is_real; then
    fail "'nono' (>= ${MIN_NONO_VERSION}) is required on PATH but could not be installed.
Install it from https://nono.sh and re-run this script.
NOTE: do NOT install the unrelated npm package 'nono-cli' - it is a different tool."
  fi
  log "Installed nono: $(nono --version 2>/dev/null || echo unknown)"
}

# ---------------------------------------------------------------------------
# Fetching Kreeya
# ---------------------------------------------------------------------------

http_get() {
  # http_get <url> <dest>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    fail "curl or wget is required to download Kreeya"
  fi
}

release_url() {
  if [ "$KREEYA_VERSION" = "latest" ]; then
    printf '%s/latest/download/%s' "$KREEYA_RELEASE_BASE_URL" "$KREEYA_TARBALL_NAME"
  else
    printf '%s/download/%s/%s' "$KREEYA_RELEASE_BASE_URL" "$KREEYA_VERSION" "$KREEYA_TARBALL_NAME"
  fi
}

verify_sha256() {
  # verify_sha256 <file> <checksum-file>
  expected="$(awk 'NR==1 {print $1}' "$2")"
  if [ -z "$expected" ]; then
    fail "checksum file $2 is empty or malformed"
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$1" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$1" | awk '{print $1}')"
  else
    fail "no sha256sum or shasum available to verify the download. Install coreutils, or set KREEYA_FORCE_CLONE=1 to clone instead."
  fi

  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 checksum mismatch for $1
  expected: $expected
  actual:   $actual
Refusing to install. Nothing was changed."
  fi
  log "Verified SHA-256 checksum of the release tarball"
}

# Replace $1 with the contents of $2, creating it if needed.
replace_dir_contents() {
  dest="$1"
  src="$2"
  rm -rf "$dest"
  mkdir -p "$dest"
  cp -R "$src/." "$dest/"
}

write_marker() {
  # write_marker <dir> <method>
  {
    printf 'method=%s\n' "$2"
    printf 'version=%s\n' "$KREEYA_VERSION"
    printf 'source=%s\n' "$KREEYA_REPO_URL"
  } >"$1/$INSTALLER_MARKER"
}

clone_kreeya() {
  dest="$1"
  command -v git >/dev/null 2>&1 || fail "git is required for the clone fallback but was not found on PATH"

  if [ -d "$dest/.git" ]; then
    log "Updating existing git checkout in $dest (fetch + hard reset to $KREEYA_GIT_REF)..."
    git -C "$dest" fetch --depth 1 origin "$KREEYA_GIT_REF"
    git -C "$dest" reset --hard FETCH_HEAD
  else
    log "Cloning $KREEYA_REPO_URL ($KREEYA_GIT_REF) into $dest..."
    rm -rf "$dest"
    mkdir -p "$(dirname "$dest")"
    git clone --depth 1 --branch "$KREEYA_GIT_REF" "$KREEYA_REPO_URL" "$dest"
  fi
  write_marker "$dest" "git-clone"
}

fetch_kreeya() {
  dest="$1"

  if [ -e "$dest" ] && [ ! -f "$dest/$INSTALLER_MARKER" ]; then
    fail "$dest already exists but was not created by this installer.
Move it aside, or point KREEYA_SRC_DIR at a different directory, then re-run."
  fi

  if [ "$KREEYA_FORCE_CLONE" = "1" ]; then
    log "KREEYA_FORCE_CLONE=1: skipping the release tarball"
    clone_kreeya "$dest"
    return 0
  fi

  url="$(release_url)"
  sha_url="$url.sha256"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kreeya-install.XXXXXX")"
  tarball="$TMP_DIR/$KREEYA_TARBALL_NAME"
  checksum="$TMP_DIR/$KREEYA_TARBALL_NAME.sha256"

  log "Downloading Kreeya release tarball: $url"
  if ! http_get "$url" "$tarball"; then
    warn "release tarball not available at $url"
    warn "falling back to a git clone of $KREEYA_REPO_URL ($KREEYA_GIT_REF) - this is NOT reproducible"
    clone_kreeya "$dest"
    return 0
  fi

  log "Downloading checksum: $sha_url"
  if ! http_get "$sha_url" "$checksum"; then
    # A tarball without a checksum is not verifiable, so treat it as
    # unavailable rather than installing it unverified.
    warn "no checksum published at $sha_url; refusing to install an unverified tarball"
    warn "falling back to a git clone of $KREEYA_REPO_URL ($KREEYA_GIT_REF) - this is NOT reproducible"
    clone_kreeya "$dest"
    return 0
  fi

  # A checksum mismatch is fatal: it means tampering or corruption, so we do
  # NOT fall back to a clone.
  verify_sha256 "$tarball" "$checksum"

  command -v tar >/dev/null 2>&1 || fail "tar is required to unpack the release tarball"

  extract_dir="$TMP_DIR/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$tarball" -C "$extract_dir"

  # Release tarballs normally wrap everything in a single top-level directory.
  count=0
  root=""
  for entry in "$extract_dir"/*; do
    count=$((count + 1))
    root="$entry"
  done
  if [ "$count" -eq 1 ] && [ -d "$root" ]; then
    src="$root"
  else
    src="$extract_dir"
  fi

  if [ ! -f "$src/bootstrap.sh" ]; then
    fail "the downloaded tarball does not look like a Kreeya release (no bootstrap.sh inside)"
  fi

  log "Installing Kreeya into $dest..."
  replace_dir_contents "$dest" "$src"
  write_marker "$dest" "release-tarball"
}

# When run as ./install.sh from inside a Kreeya checkout, reuse that checkout
# instead of downloading a second copy. Skipped for `curl | sh`, where $0 is
# the shell itself and has no path separator.
detect_local_checkout() {
  case "$0" in
    */*) ;;
    *) return 1 ;;
  esac
  dir="$(cd -P "$(dirname "$0")" 2>/dev/null && pwd)" || return 1
  if [ -f "$dir/bootstrap.sh" ] && [ -f "$dir/bin/kreeya" ]; then
    printf '%s' "$dir"
    return 0
  fi
  return 1
}

# ---------------------------------------------------------------------------
# Reserved browser hook
# ---------------------------------------------------------------------------

maybe_install_browser() {
  if [ "$KREEYA_INSTALL_BROWSER" = "0" ]; then
    return 0
  fi
  log "KREEYA_INSTALL_BROWSER=$KREEYA_INSTALL_BROWSER: browser provisioning is reserved for the future browse() feature (~150MB Chromium)."
  log "It is not implemented in this release; continuing without a browser."
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  detect_platform

  command -v git >/dev/null 2>&1 || fail "git is required by Kreeya's bootstrap but was not found on PATH. Install git and re-run this script."
  command -v bash >/dev/null 2>&1 || fail "bash is required by Kreeya's bootstrap.sh but was not found on PATH. Install bash and re-run this script."
  if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
    fail "curl (or wget) is required to download Kreeya and its prerequisites. Install curl and re-run this script."
  fi

  # 1. Prerequisites: install only what is missing, and say what is installed.
  install_bun
  install_pnpm
  install_nono

  # 2. Fetch Kreeya (release tarball + checksum, else git clone).
  local_src="$(detect_local_checkout || true)"
  if [ -n "$local_src" ]; then
    log "Using the local Kreeya checkout at $local_src (skipping download)"
    src_dir="$local_src"
  else
    src_dir="$KREEYA_SRC_DIR"
    fetch_kreeya "$src_dir"
  fi

  # 3. Reserved hook for the future browse() feature (off by default).
  maybe_install_browser

  # 4. Hand over to the repo's own bootstrap.
  log "Running bootstrap.sh from $src_dir ..."
  export KREEYA_HOME
  export KREEYA_INSTALL_BROWSER
  # bootstrap.sh is bash-only (arrays, [[ ]], BASH_SOURCE); bash was checked above.
  (cd "$src_dir" && bash ./bootstrap.sh)

  log "Kreeya is installed at $src_dir"
  log "Re-run this script at any time to update; run $src_dir/uninstall.sh to remove it."
}

main "$@"
