# Loading Cordis plugins

## Intent

A Cordis plugin adds services or listeners to the daemon without forking Kreeya. Because plugins run with the daemon's full host privileges, loading is allowlist-only and fails closed. How config layers can only narrow that allowlist is in [Merging configuration and propagating control signals](../design/merging-config-and-propagating-control-signals.md).

## Allowlisting and loading a plugin (`rootServices.plugins`)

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
