# Fullscreen and viewport handling

[Back to roadmap](README.md) · Tracking issue: [#36](https://github.com/anuran-roy/kreeya/issues/36)

## Problem

The TUI doesn't adapt well to the terminal it runs in. Long lines don't wrap cleanly, and the layout doesn't respond well to the terminal's size.

## Goals

- [ ] Fullscreen mode (alternate screen) with a clean exit back to the shell.
- [ ] Word wrap for transcript text, code blocks and diffs, without breaking inside words where avoidable.
- [ ] Viewport detection: read the terminal size at startup and on resize, and re-layout.
- [ ] Sensible behaviour below `MIN_TERMINAL_WIDTH`.

## Open questions

- Should fullscreen be the default, or opt-in?
- How should scrollback work in fullscreen mode?
