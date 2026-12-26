# Reference: Protocol and Config

## `@kreeya/protocol`

Exports shared Zod schemas and TypeScript types (`packages/protocol/src/types.ts`, `packages/protocol/src/ipc.ts`).

### Schemas & Types

- **`SecurityPolicySchema`** / **`SecurityPolicy`**
  Fields: `allowDomains`, `allowRead`, `allowedPlugins`, `hardDeny`, `askCheckpoints`, `blockedPaths` (default `['~/.ssh', '~/.aws', '~/.gnupg', '~/.kreeya']`), `timeoutMs` (`60_000`), `memoryLimitMb` (`2048`), `maxOutputBytes` (`128 * 1024`), `maxConsecutiveBlocks` (`3`), `maxSessionBlocks` (`20`), `maxSubagentDepth` (`1`), `maxConcurrentSubagents` (`3`), `maxProjectInstructionBytes` (`64 * 1024`), `maxReviewRounds` (`3`).
- **`KreeyaConfigSchema`** / **`KreeyaConfig`**
  Top-level keys: `security`, `preferences` (`model`, `temperature`, `drainGraceMs`, `allowGlobalClaudeMdFallback`), `rootServices` (`classifierSocket`, `classifierMode: 'off' | 'shadow' | 'enforce'`, `mcpServers`, `plugins`).
- **`SkillSourceSchema`** / **`SkillSource`**: `'host-global' | 'repo-locked' | 'repo-committed' | 'worktree-untracked'`.
- **`ApprovedSkillPinSchema`** / **`ApprovedSkillPin`**: `{ id, canonicalDir, sha256, source, approvedAtTurn }`.
- **`ReviewFindingSchema`** / **`ReviewFinding`**: `{ id, severity: 'blocker' | 'major' | 'nit', file, line, issue, reproOrEvidence }`.
- **`ReviewVerdictSchema`** / **`ReviewVerdict`**: `{ verdict: 'approve' | 'request_changes', findings, summary }`.
- **`SessionStateSchema`** / **`SessionState`**: Durable `session.json` schema (`sessionId`, `parentSessionId`, `rootSessionId`, `depth`, `mode`, `role?`, `repoRoot`, `worktreePath`, `scratchPath`, `configGeneration`, `configHash`, `turnCount`, `breaker`, `approvedSkills`, `status`, `updatedAt`).
- **`SessionEvent`**: Discriminated union for `events.jsonl` entries (`turn_start`, `user_message`, `assistant_message`, `tool_call`, `tool_result`, `classifier_verdict`, `subagent_spawn`, `subagent_complete`, `review_verdict`, `skill_enabled`, `skill_revoked`, `instruction_updated`, `turn_interrupted`).
- **`IpcRequestSchema`** / **`IpcRequest`**: Discriminated union on `op` (`ping`, `create_session`, `list_sessions`, `get_session`, `send_prompt`, `run_shell`, `list_skills`, `enable_skill`, `run_cycle`, `reload_config`, `close_session`, `shutdown`).
- **`IpcResponseSchema`** / **`IpcResponse`**: `{ ok: true, data }` or `{ ok: false, error, code? }`.

---

## `@kreeya/config`

Exports monotonic config merging, diff classification, and staged file watching (`packages/config/src/merge.ts`, `packages/config/src/loader.ts`).

### Functions

- **`stripUntrustedRepoFields(raw: Record<string, unknown>): Record<string, unknown>`**
  Removes `rootServices` from untrusted repository config objects.
- **`mergeMonotonic(parent: KreeyaConfig, rawChild: Record<string, unknown>, isTrustedRepo: boolean): KreeyaConfig`**
  Parses `rawChild` with a deep-partial overlay schema (preserving omitted parent fields), intersects allowlists strictly (throwing on escalation), unions denylists, takes `Math.min` on numeric budgets, and applies last-writer-wins on `preferences`.
- **`classifyConfigDiff(prev: KreeyaConfig, next: KreeyaConfig): ConfigDiffSignal`**
  Returns `{ level: 'critical' | 'drain' | 'info' | 'none', ... }`. Any revoked allowlist entry, added deny/checkpoint/blocked path, or lowered numeric security budget classifies as `critical`.
- **`expandHome(p: string, homeDir?: string): string`**
- **`hashConfig(cfg: KreeyaConfig): string`**

### `ConfigService` (Cordis Service `'config'`)

- `new ConfigService(ctx, { kreeyaHome, repoRoot?, onReload?, watchDebounceMs? })`
- `getSnapshot(): ConfigSnapshot` — Returns `{ generation, hash, config }` with deeply frozen `config`.
- `loadAndStage(repoRoot?: string): Promise<ConfigReloadResult>` — Loads `~/.kreeya/config.json` and optional `<repoRoot>/.kreeya/config.json`, checks `~/.kreeya/trusted-repos.json`, stages monotonic merge, and classifies diff without mutating active state on failure.
- `startWatching(): void` / `stopWatching(): void` — Debounced `fs.watch` on `~/.kreeya/config.json`, auto-disposed via `ctx.effect()`.
