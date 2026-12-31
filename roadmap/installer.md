# One-line installer

[Back to roadmap](README.md) · Tracking issue: [#42](https://github.com/anuran-roy/kreeya/issues/42)

## Problem

Installing Kreeya means cloning the repo and running `bootstrap.sh`, which stops if bun, pnpm or nono are missing.

## Goals

- [ ] A script users run with `curl -fsSL <url> | sh`.
- [ ] Detect the OS and architecture (Linux and macOS only, as today).
- [ ] Install pnpm, bun and nono if they're missing, and say what's being installed.
- [ ] Fetch Kreeya and run the existing bootstrap.
- [ ] Safe to re-run, so it also works as an updater.
- [ ] Pairs with the existing `uninstall.sh`.

## Open questions

- Where is the script hosted?
- Install from a release tarball or a git clone?
