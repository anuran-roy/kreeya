# One-line installer

[Back to roadmap](README.md) · Tracking issue: [#42](https://github.com/anuran-roy/kreeya/issues/42) · **Status: Shipped**

## Problem

Installing Kreeya means cloning the repo and running `bootstrap.sh`, which stops if bun, pnpm or nono are missing.

## Goals

- [x] A script users run with `curl -fsSL <url> | sh` (`install.sh`, strict POSIX `sh`).
- [x] Detect the OS and architecture (Linux and macOS only, as today).
- [x] Install pnpm, bun and nono if they're missing, and say what's being installed.
- [x] Fetch Kreeya and run the existing bootstrap.
- [x] Safe to re-run, so it also works as an updater.
- [x] Pairs with the existing `uninstall.sh`.

## Shipped implementation

- **`install.sh`** downloads release tarballs verified against `.sha256` checksums (falling back to `git clone` when no release asset exists), reuses a local checkout when invoked as `./install.sh`, and hands off to `bootstrap.sh`.
- **Optional `web_search` provider setup:** After `bootstrap.sh`, `install.sh` offers an interactive menu (or non-interactive `KREEYA_SEARCH_PROVIDER=searxng|brave|tavily|exa|native|skip`; skipped in CI/non-TTY runs when unset):
  - `searxng` (default): provisions `~/.kreeya/searxng/settings.yml` (JSON API enabled) and `~/.kreeya/searxng/start-searxng.sh` (Docker container on `127.0.0.1:${KREEYA_SEARXNG_PORT:-8888}`), starts it when Docker is running, and updates `~/.kreeya/config.json`.
  - `brave` / `tavily` / `exa`: stores the API key in `~/.kreeya/auth.json` (mode `0600`) and updates `~/.kreeya/config.json`.
  - `native` / `skip`: configures native model-provider search or leaves `web_search` disabled.
- **Open note:** The final custom hosting domain for `install.sh` and release assets is still configurable via `KREEYA_REPO_URL` / `KREEYA_RELEASE_BASE_URL` (currently pointing at GitHub).
