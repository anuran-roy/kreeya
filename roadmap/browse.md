# Browser extension: `browse()`

[Back to roadmap](README.md) · Tracking issue: [#40](https://github.com/anuran-roy/kreeya/issues/40)

## Problem

The agent can't open and interact with web pages: read docs behind JavaScript, test a local web app, or fill in a form.

## Options

1. **Plug into the user's browser**: a browser extension that Kreeya talks to. It can use the user's signed-in sessions, which makes it more useful and riskier.
2. **Headless agentic browser**: Kreeya starts its own browser (for example Playwright with Chromium). Isolated and easier to sandbox, but not signed in to anything.

## Goals

- [ ] A `browse()` tool: open a URL, read the page as text, click, type, take screenshots.
- [ ] Ship one backend first (likely headless) behind an interface, so the other can be added later.
- [ ] Approval rules for which sites the agent may open and act on.
- [ ] Cap page text returned to the model.

## Open questions

- Which backend goes first?
- How do we stop prompt injection from page content?
