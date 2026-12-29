# Diving Deeper

These pages build the mental model that Getting Started leaves out. They come in three parts, each in its own folder:

| Folder | Read it when you want to |
|---|---|
| [design/](./design/README.md) | Know why a boundary or mechanism works the way it does |
| [apis/](./apis/README.md) | Call Kreeya's services from code, in the order they run |
| [extending/](./extending/README.md) | Add a slash command, a UI toggle, a Cordis plugin, or a classifier backend |

One page spans all three parts, so it stays here:

- [Tracing kreeya's trust boundaries](./tracing-trust-boundaries.md) — the security model in one page. It names what Kreeya protects and what it treats as hostile, then links each boundary to its design page.

New to the codebase? Read the trust-boundaries page first, then the design page for whichever layer you are changing.
