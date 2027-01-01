# Browser extension: `browse()`

[Back to roadmap](README.md) · Tracking issue: [#40](https://github.com/anuran-roy/kreeya/issues/40) · **Status: Shipped (headless drivers; `extension` seam reserved)**

## Problem

The agent can't open and interact with web pages: read docs behind JavaScript, test a local web app, or fill in a form.

## Options

1. **Plug into the user's browser**: a browser extension that Kreeya talks to. It can use the user's signed-in sessions, which makes it more useful and riskier. Reserved as `tools.browse.backend: "extension"` (not yet implemented).
2. **Headless agentic browser**: Kreeya starts its own browser. Isolated and easier to sandbox, and not signed in to anything.

## Goals

- [x] A `browse()` tool: open a URL, read the page as text, click, type, and a `screenshot()` method on the backend interface (deferred from the LLM tool surface until image content blocks are added).
- [x] Ship headless backends behind a unified `BrowseBackend` interface (`@kreeya/browser`), with the `extension` backend reserved.
- [x] Approval rules for which sites the agent may open (`allowedSites` for `read`; fresh approval required on every `click` and `type`).
- [x] Cap page text returned to the model (`maxPageChars` and `maxTotalChars`).

## Shipped implementation

- **Backends (`packages/browser/src/`):**
  - `camoufox` (**default**): anti-detect Firefox via `camoufox-js` + `playwright-core` (`geoip: false` pinned).
  - `patchright`: stealth-patched Playwright fork for Chromium.
  - `clearcote`: engine-level anti-fingerprint Chromium (`cloud: false` pinned).
  - `nodriver`: Python 3.10+ direct-CDP Chrome controller over stdio JSON-RPC with CDP `Fetch.enable` egress interception.
  - `cloakbrowser`: stealth-patched Chromium (`CloakHQ/CloakBrowser`, `geoip: false` pinned).
  - `playwright`: stock headless Chromium via Playwright.
  - `extension`: reserved future option; selecting it throws `BrowseBackendUnavailableError`.
- **Host-level driver lock:** `tools.browse.backend` is host-level only (`~/.kreeya/config.json`); repository overlays cannot switch drivers.
- **Fail-closed egress & prompt-injection defense:** Every backend gates initial documents, redirects, sub-resources, and WebSocket upgrades through `authorizeNavigation` (blocking service workers, downloads, and CSP bypass). Page text is wrapped in `<untrusted_page trust="untrusted">` with any forged closing tags neutralized.
