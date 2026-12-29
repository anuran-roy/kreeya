# Merging configuration and propagating control signals

## Intent

`kreeya` loads configuration top-down from host-global `~/.kreeya/config.json` into repository `.kreeya/config.json` and sub-agent overrides. Lower layers may tighten security policies or adjust preferences, but can never widen parent permissions.

## Design decisions

### Enforcing monotonic merge operators

`mergeMonotonic(parent, rawChild, isTrustedRepo)` validates child overlays against a deep-partial schema with no default values so omitted nested fields inherit parent values intact. It then applies four operators:

- **Allowlists (`allowDomains`, `allowRead`, `allowedPlugins`):** Strict set intersection. Any child entry absent from the parent throws an error.
- **Denylists (`hardDeny`, `askCheckpoints`, `blockedPaths`):** Set union.
- **Numeric budgets (`timeoutMs`, `memoryLimitMb`, `maxOutputBytes`, `maxConsecutiveBlocks`, `maxSessionBlocks`, `maxSubagentDepth`, `maxConcurrentSubagents`, `maxProjectInstructionBytes`, `maxReviewRounds`):** `Math.min(parent, child)`.
- **Preferences (`model`, `temperature`, `drainGraceMs`, `allowGlobalClaudeMdFallback`):** Last-writer-wins.
- **Keyed maps (`preferences.modelAliases`, `rootServices.providers`):** Shallow merge. Child keys override or add to parent keys, and parent keys not mentioned by the child are kept.

For repositories absent from `~/.kreeya/trusted-repos.json`, `stripUntrustedRepoFields` removes `rootServices` before merging so cloned repos cannot swap `classifierSocket`, weaken `classifierMode`, change `providers`, register MCP servers, or load Cordis plugins.

### Loading user Cordis plugins (`rootServices.plugins`)

`KreeyaDaemon.start()` calls `loadConfiguredPlugins()` once, after the initial config load, and mounts each accepted plugin on `rootCtx`. It is fail-closed by default:

- If `rootServices.plugins` is non-empty but `security.allowedPlugins` is empty, **every** plugin is rejected.
- A specifier is only loaded if it appears **exactly** in `security.allowedPlugins`. Because `allowedPlugins` is an allowlist, it can only shrink as config is merged downward.
- Specifiers can be `file://` URLs, `~/` paths (relative to your home directory), absolute paths, `./` or `../` paths (resolved against `~/.kreeya`), or bare package names (resolved by the runtime).
- The module must export a Cordis plugin, either as its default export or as the module itself. It can be a function `(ctx) => void` or an object `{ name?, apply(ctx) }`. Anything else is rejected.
- Rejections, and load errors, never stop the daemon. Each one is emitted as a `control/alert` `warning` (`Rejected plugin "<specifier>": <reason>`). When the daemon shuts down, loaded plugins are disposed in LIFO order.

```json
{
  "security": { "allowedPlugins": ["~/.kreeya/plugins/audit-log.js"] },
  "rootServices": { "plugins": ["~/.kreeya/plugins/audit-log.js"] }
}
```

Plugins run in the daemon process with full host privileges, outside the `nono` sandbox. Only allowlist code you trust.

### Writing `nearest` patches only where they take effect

`/model`, the model picker, and the UI toggles save through `applyConfigPatch('nearest', ...)`, which writes the closest `.kreeya/config.json` walking up from the repository. An untrusted repository's config loses `rootServices` and UI preferences at merge time, so a toggle written there would be saved and then ignored. When the nearest file belongs to an untrusted repository, every `nearest` patch, including `/model`, goes to `~/.kreeya/config.json` instead. Patches run one at a time through a queue, and toggles use `applyConfigUpdate`, which reads the latest snapshot inside that queue, so two quick flips never overwrite each other. `/theme`, `/thinking`, and `/classifier` always write the global config.

### Staging reloads before touching live sessions

`ConfigService.loadAndStage()` parses JSON, validates schemas, and computes the monotonic merge into a staging object. Invalid JSON or escalation attempts emit a `control/alert` `error` event while active sessions continue running on the last valid generation.

### Classifying diffs into `ControlBus` signals

`classifyConfigDiff(prev, next)` picks the lowest-impact signal:

- **`info`:** Preference changes only. Root sessions pick up the new frozen snapshot at the next turn boundary.
- **`drain`:** `rootServices` changes. Sessions latch against new turns, wait for in-flight turns and review cycles up to `drainGraceMs`, reap lingering sandbox PIDs, and flush `session.json`.
- **`critical`:** Any security tightening (revoked domain/read/plugin, added `hardDeny`/`askCheckpoints`/`blockedPaths`, or lowered security budget). `ControlBus.broadcast` calls `latchClosedSync(reason)` on every root session and sub-agent synchronously on the current tick before any `await`, then aborts active turns, `SIGKILL`s sandbox trees, and appends `turn_interrupted` to `events.jsonl`.

## API walkthrough

### Registering a session with `ControlBus`

```ts
const unregister = rootCtx.controlBus.register(sessionCtx, {
  sessionId,
  latchClosedSync(reason) {
    policy.latchClosedSync(reason)
  },
  async onSignal(signal) {
    await handleControlSignal(signal)
  },
})
```

Registration binds to `sessionCtx.effect()`, removing the handle automatically when the session fiber disposes.
