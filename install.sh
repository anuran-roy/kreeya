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
#   KREEYA_INSTALL_BROWSER=0|1    install the default browse() backend (camoufox)
#                                 without prompting            (default: 0, off)
#   KREEYA_BROWSE_BACKEND=<id>    camoufox|patchright|playwright|cloakbrowser|skip
#                                 (prompts on a TTY when unset)
#   KREEYA_SEARCH_PROVIDER=<id>   searxng|brave|tavily|exa|native|skip (prompts if TTY)
#   KREEYA_SEARXNG_PORT=<port>    local SearXNG loopback port  (default: 8888)
#   KREEYA_SEARXNG_START=auto|0|1 start local SearXNG container (default: auto)
#   KREEYA_SEARCH_API_KEY=<key>   non-interactive API key for brave/tavily/exa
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

# browse() backend provisioning. Off by default: the installer prompts on a TTY,
# and KREEYA_BROWSE_BACKEND / KREEYA_INSTALL_BROWSER=1 make it non-interactive.
KREEYA_INSTALL_BROWSER="${KREEYA_INSTALL_BROWSER:-0}"
KREEYA_BROWSE_BACKEND="${KREEYA_BROWSE_BACKEND:-}"

# Web search setup options (SearXNG is the default provider).
KREEYA_SEARCH_PROVIDER="${KREEYA_SEARCH_PROVIDER:-}"
KREEYA_SEARXNG_PORT="${KREEYA_SEARXNG_PORT:-8888}"
KREEYA_SEARXNG_START="${KREEYA_SEARXNG_START:-auto}"
KREEYA_SEARCH_API_KEY="${KREEYA_SEARCH_API_KEY:-}"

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
# Web search setup (SearXNG local instance default, or provider API keys)
# ---------------------------------------------------------------------------

find_json_runtime() {
  # Prefer node: the config snippets below pass values through the environment,
  # and node propagates process.env reliably everywhere (bun has been observed
  # to expose an empty process.env under some sandboxes, which silently turns
  # these updates into no-ops).
  if command -v node >/dev/null 2>&1; then
    printf '%s' "node"
    return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    printf '%s' "bun"
    return 0
  fi
  if [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s' "$HOME/.bun/bin/bun"
    return 0
  fi
  return 1
}

update_kreeya_web_search_config() {
  provider="$1"
  searxng_url="${2:-}"
  rt="$(find_json_runtime || true)"
  if [ -z "$rt" ]; then
    warn "Neither bun nor node is on PATH; skipping automatic $KREEYA_HOME/config.json update."
    return 0
  fi
  KREEYA_CFG_PATH="$KREEYA_HOME/config.json" \
  KREEYA_WS_PROVIDER="$provider" \
  KREEYA_WS_SEARXNG_URL="$searxng_url" \
  "$rt" -e '
    const fs = require("fs");
    const path = require("path");
    const cfgPath = process.env.KREEYA_CFG_PATH;
    const provider = process.env.KREEYA_WS_PROVIDER;
    const searxngUrl = process.env.KREEYA_WS_SEARXNG_URL;
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {}
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    if (!data.tools || typeof data.tools !== "object" || Array.isArray(data.tools)) data.tools = {};
    const prev = (data.tools.webSearch && typeof data.tools.webSearch === "object") ? data.tools.webSearch : {};
    const next = { ...prev, enabled: true, provider };
    if (provider === "searxng" && searxngUrl) {
      next.searxngBaseUrl = searxngUrl;
    }
    data.tools.webSearch = next;
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(cfgPath, 0o600);
  '
}

store_kreeya_search_api_key() {
  provider="$1"
  api_key="$2"
  rt="$(find_json_runtime || true)"
  if [ -z "$rt" ]; then
    warn "Neither bun nor node is on PATH; could not write $KREEYA_HOME/auth.json."
    return 1
  fi
  KREEYA_AUTH_PATH="$KREEYA_HOME/auth.json" \
  KREEYA_AUTH_PROVIDER="$provider" \
  KREEYA_AUTH_KEY="$api_key" \
  "$rt" -e '
    const fs = require("fs");
    const path = require("path");
    const authPath = process.env.KREEYA_AUTH_PATH;
    const provider = process.env.KREEYA_AUTH_PROVIDER;
    const key = process.env.KREEYA_AUTH_KEY;
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(authPath, "utf8"));
    } catch {}
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    data[provider] = key;
    fs.mkdirSync(path.dirname(authPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(authPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(authPath, 0o600);
  '
}

generate_searxng_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
    return 0
  fi
  rt="$(find_json_runtime || true)"
  if [ -n "$rt" ]; then
    "$rt" -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'
    return 0
  fi
  # POSIX fallback if neither openssl nor bun/node is present.
  od -An -tx1 -N 32 /dev/urandom 2>/dev/null | tr -d ' \n'
  printf '\n'
}

setup_local_searxng() {
  port="$KREEYA_SEARXNG_PORT"
  case "$port" in
    ''|*[!0-9]*)
      fail "KREEYA_SEARXNG_PORT must be a numeric TCP port (got: $port)"
      ;;
  esac

  searxng_dir="$KREEYA_HOME/searxng"
  mkdir -p -m 0700 "$searxng_dir"

  settings_file="$searxng_dir/settings.yml"
  if [ ! -f "$settings_file" ]; then
    secret_key="$(generate_searxng_secret)"
    cat >"$settings_file" <<EOF
use_default_settings: true
server:
  secret_key: "$secret_key"
  limiter: false
  bind_address: "0.0.0.0"
  port: 8080
search:
  formats:
    - html
    - json
EOF
    chmod 0600 "$settings_file"
    log "Wrote local SearXNG settings to $settings_file (JSON API enabled)."
  else
    log "Keeping existing SearXNG settings at $settings_file."
  fi

  start_script="$searxng_dir/start-searxng.sh"
  cat >"$start_script" <<EOF
#!/bin/sh
set -eu
PORT="\${KREEYA_SEARXNG_PORT:-$port}"
SEARXNG_DIR="$searxng_dir"
if ! command -v docker >/dev/null 2>&1; then
  printf 'ERROR: docker is required to run the local SearXNG container.\n' >&2
  exit 1
fi
docker rm -f kreeya-searxng >/dev/null 2>&1 || true
docker run -d \\
  --name kreeya-searxng \\
  --restart unless-stopped \\
  -p "127.0.0.1:\${PORT}:8080" \\
  -v "\${SEARXNG_DIR}:/etc/searxng:rw" \\
  searxng/searxng:latest >/dev/null
printf 'Local SearXNG is running at http://127.0.0.1:%s\n' "\$PORT"
EOF
  chmod 0700 "$start_script"

  if [ "$KREEYA_SEARXNG_START" != "0" ]; then
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
      log "Starting local SearXNG container on http://127.0.0.1:$port ..."
      if ! "$start_script"; then
        if [ "$KREEYA_SEARXNG_START" = "1" ]; then
          fail "Failed to start local SearXNG Docker container."
        fi
        warn "Could not start the SearXNG container now; run $start_script later."
      fi
    else
      if [ "$KREEYA_SEARXNG_START" = "1" ]; then
        fail "KREEYA_SEARXNG_START=1 requested, but Docker is not installed or not running."
      fi
      log "Docker is not running; local SearXNG config is ready at $searxng_dir."
      log "Start it anytime once Docker is running with: $start_script"
    fi
  else
    log "KREEYA_SEARXNG_START=0: skipped starting Docker container; start later with $start_script"
  fi

  update_kreeya_web_search_config "searxng" "http://127.0.0.1:$port"
  log "Configured tools.webSearch -> searxng (http://127.0.0.1:$port) in $KREEYA_HOME/config.json."
}

setup_api_key_search_provider() {
  provider="$1"
  env_name="$2"
  api_key="$KREEYA_SEARCH_API_KEY"

  if [ -z "$api_key" ] && [ -r /dev/tty ] && [ -z "${CI:-}" ]; then
    printf '[kreeya-install] Enter %s API key (leave empty to set %s later): ' "$provider" "$env_name" >/dev/tty
    stty -echo </dev/tty 2>/dev/null || true
    IFS= read -r api_key </dev/tty || api_key=""
    stty echo </dev/tty 2>/dev/null || true
    printf '\n' >/dev/tty
  fi

  if [ -n "$api_key" ]; then
    store_kreeya_search_api_key "$provider" "$api_key"
    log "Stored $provider API key in $KREEYA_HOME/auth.json (mode 0600)."
  else
    log "No API key entered; set $env_name or run '/login $provider <api-key>' inside Kreeya."
  fi

  update_kreeya_web_search_config "$provider" ""
  log "Configured tools.webSearch -> $provider in $KREEYA_HOME/config.json."
}

setup_web_search() {
  choice="$KREEYA_SEARCH_PROVIDER"

  if [ -z "$choice" ]; then
    # Prompt only when an interactive terminal is available and not running in CI.
    if [ -n "${CI:-}" ] || [ ! -r /dev/tty ] || { [ ! -t 0 ] && [ ! -t 1 ]; }; then
      log "Non-interactive install: skipping web_search setup (set KREEYA_SEARCH_PROVIDER=searxng|brave|tavily|exa|native|skip to configure automatically)."
      return 0
    fi
    printf '\n' >/dev/tty
    printf '[kreeya-install] Configure web_search provider (default: 1 - local SearXNG):\n' >/dev/tty
    printf '  1) Local SearXNG instance (default, self-hosted via Docker, no API key)\n' >/dev/tty
    printf '  2) Brave Search (API key -> ~/.kreeya/auth.json)\n' >/dev/tty
    printf '  3) Tavily       (API key -> ~/.kreeya/auth.json)\n' >/dev/tty
    printf '  4) Exa          (API key -> ~/.kreeya/auth.json)\n' >/dev/tty
    printf '  5) Native       (use model provider built-in search)\n' >/dev/tty
    printf '  6) Skip         (leave web_search disabled for now)\n' >/dev/tty
    printf '[kreeya-install] Select [1-6] (default 1): ' >/dev/tty
    IFS= read -r selection </dev/tty || selection="6"
    case "${selection:-1}" in
      1|searxng) choice="searxng" ;;
      2|brave)   choice="brave" ;;
      3|tavily)  choice="tavily" ;;
      4|exa)     choice="exa" ;;
      5|native)  choice="native" ;;
      6|skip)    choice="skip" ;;
      *)
        warn "Unrecognized choice '$selection'; skipping web_search setup."
        choice="skip"
        ;;
    esac
  fi

  case "$choice" in
    searxng)
      setup_local_searxng
      ;;
    brave)
      setup_api_key_search_provider "brave" "BRAVE_API_KEY"
      ;;
    tavily)
      setup_api_key_search_provider "tavily" "TAVILY_API_KEY"
      ;;
    exa)
      setup_api_key_search_provider "exa" "EXA_API_KEY"
      ;;
    native)
      update_kreeya_web_search_config "native" ""
      log "Configured tools.webSearch -> native in $KREEYA_HOME/config.json."
      ;;
    skip)
      log "Skipped web_search provider setup."
      ;;
    *)
      fail "Unknown KREEYA_SEARCH_PROVIDER='$choice'. Expected one of: searxng, brave, tavily, exa, native, skip."
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Browse backend setup (optional; browse() is opt-in)
# ---------------------------------------------------------------------------

# The single source of truth for each backend's install command. Mirrors the
# table in README.md -> "Browse" and the `browse:install*` scripts in
# package.json, so the three cannot drift apart.
browse_install_command() {
  case "$1" in
    camoufox)     printf '%s' 'pnpm add camoufox-js "playwright-core@<1.63.0" && pnpm exec camoufox-js fetch' ;;
    patchright)   printf '%s' 'pnpm add patchright && pnpm exec patchright install chromium' ;;
    playwright)   printf '%s' 'pnpm exec playwright install chromium' ;;
    cloakbrowser) printf '%s' 'pnpm add cloakbrowser playwright-core' ;;
    *) return 1 ;;
  esac
}

install_browse_backend() {
  # install_browse_backend <backend> <repo-dir>
  backend="$1"
  dir="$2"
  cmd="$(browse_install_command "$backend")" || return 1

  log "Installing the '$backend' browse backend in $dir:"
  log "  $cmd"
  if ! (cd "$dir" && sh -c "$cmd"); then
    warn "Failed to install the '$backend' browse backend."
    warn "Run it yourself from $dir: $cmd"
    return 1
  fi
  return 0
}

update_kreeya_browse_config() {
  backend="$1"
  rt="$(find_json_runtime || true)"
  if [ -z "$rt" ]; then
    warn "Neither bun nor node is on PATH; skipping automatic $KREEYA_HOME/config.json update."
    return 0
  fi
  KREEYA_CFG_PATH="$KREEYA_HOME/config.json" \
  KREEYA_BROWSE_BACKEND_ID="$backend" \
  "$rt" -e '
    const fs = require("fs");
    const path = require("path");
    const cfgPath = process.env.KREEYA_CFG_PATH;
    const backend = process.env.KREEYA_BROWSE_BACKEND_ID;
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {}
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    if (!data.tools || typeof data.tools !== "object" || Array.isArray(data.tools)) data.tools = {};
    const prev = (data.tools.browse && typeof data.tools.browse === "object") ? data.tools.browse : {};
    data.tools.browse = { ...prev, enabled: true, backend };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(cfgPath, 0o600);
  '
}

setup_browse() {
  browse_dir="${1:-$PWD}"
  choice="$KREEYA_BROWSE_BACKEND"

  if [ -z "$choice" ]; then
    if [ "$KREEYA_INSTALL_BROWSER" = "1" ]; then
      choice="camoufox"
    elif [ -n "${CI:-}" ] || [ ! -r /dev/tty ] || { [ ! -t 0 ] && [ ! -t 1 ]; }; then
      log "Non-interactive install: skipping browse() backend setup (set KREEYA_BROWSE_BACKEND=camoufox|patchright|playwright|cloakbrowser|skip to configure automatically)."
      return 0
    else
      printf '\n' >/dev/tty
      printf '[kreeya-install] Configure browse() backend (optional; default: 5 - skip):\n' >/dev/tty
      printf '  1) Camoufox     (default backend, anti-detect Firefox, ~300MB download)\n' >/dev/tty
      printf '  2) Playwright   (stock headless Chromium)\n' >/dev/tty
      printf '  3) Patchright   (stealth-patched Chromium)\n' >/dev/tty
      printf '  4) CloakBrowser (stealth-patched Chromium)\n' >/dev/tty
      printf '  5) Skip         (leave browse() disabled for now)\n' >/dev/tty
      printf '[kreeya-install] Select [1-5] (default 5): ' >/dev/tty
      IFS= read -r selection </dev/tty || selection="5"
      case "${selection:-5}" in
        1|camoufox)     choice="camoufox" ;;
        2|playwright)   choice="playwright" ;;
        3|patchright)   choice="patchright" ;;
        4|cloakbrowser) choice="cloakbrowser" ;;
        5|skip)         choice="skip" ;;
        *)
          warn "Unrecognized choice '$selection'; skipping browse() setup."
          choice="skip"
          ;;
      esac
    fi
  fi

  case "$choice" in
    skip)
      log "Skipped browse() backend setup."
      ;;
    camoufox|patchright|playwright|cloakbrowser)
      if install_browse_backend "$choice" "$browse_dir"; then
        update_kreeya_browse_config "$choice"
        log "Configured tools.browse -> $choice in $KREEYA_HOME/config.json."
        log "Add hosts you want auto-approved to tools.browse.allowedSites (exact hostnames, no wildcards)."
      else
        warn "browse() stays disabled until the '$choice' backend is installed."
      fi
      ;;
    *)
      fail "Unknown KREEYA_BROWSE_BACKEND='$choice'. Expected one of: camoufox, patchright, playwright, cloakbrowser, skip."
      ;;
  esac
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

  # 3. Hand over to the repo's own bootstrap (installs workspace deps).
  log "Running bootstrap.sh from $src_dir ..."
  export KREEYA_HOME
  export KREEYA_INSTALL_BROWSER
  # bootstrap.sh is bash-only (arrays, [[ ]], BASH_SOURCE); bash was checked above.
  (cd "$src_dir" && bash ./bootstrap.sh)

  # 4. Optional web_search provider setup (local SearXNG by default, or API keys).
  setup_web_search

  # 5. Optional browse() backend setup. Runs after bootstrap so node_modules
  #    exists; prompts on a TTY and is skipped when non-interactive.
  setup_browse "$src_dir"

  log "Kreeya is installed at $src_dir"
  log "Re-run this script at any time to update; run $src_dir/uninstall.sh to remove it."
}

main "$@"
