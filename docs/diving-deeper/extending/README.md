# Extending Kreeya

These pages cover the supported extension points. Each lists the steps and the files to touch.

| Page | Extension point |
|---|---|
| [Adding slash commands and UI toggles](./adding-slash-commands-and-ui-toggles.md) | One entry in `SLASH_COMMANDS` or `UI_TOGGLES`, plus a handler |
| [Loading Cordis plugins](./loading-cordis-plugins.md) | Allowlisted daemon plugins through `rootServices.plugins` |
| [Replacing the classifier backend](./replacing-the-classifier-backend.md) | A local guard model or a custom `RiskScorer` behind `classifier.sock` |

Plugins and classifier backends run outside the `nono` sandbox with your user's privileges. Read [Tracing kreeya's trust boundaries](../tracing-trust-boundaries.md) before loading code you didn't write.
