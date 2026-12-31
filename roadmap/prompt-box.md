# Prompt box fixes

[Back to roadmap](README.md) · Tracking issue: [#37](https://github.com/anuran-roy/kreeya/issues/37)

## Problem

The prompt box has a lot to fix:

- Multiline paste doesn't work directly. Today the workaround is `/edit`, which opens an external editor.
- Pasting images isn't supported.

## Goals

- [ ] Native multiline paste using bracketed paste mode, so a pasted block arrives as one input instead of being submitted line by line.
- [ ] Collapse large pastes into a placeholder (for example `[pasted 120 lines]`) that can be expanded.
- [ ] Image paste: read an image from the clipboard, attach it to the message, and send it to providers that accept images.
- [ ] Keep `/edit` as an option for long prompts.

## Open questions

- How should clipboard images be read on Linux (X11 and Wayland) and macOS?
- What should happen when the selected model doesn't accept images?
