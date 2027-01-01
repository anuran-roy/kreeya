# Reference: Protocol and Config

## `@kreeya/protocol`

Exports shared Zod schemas and TypeScript types (`packages/protocol/src/types.ts`, `packages/protocol/src/ipc.ts`).

### Schemas & Types

- **`SecurityPolicySchema`** / **`SecurityPolicy`**
  Fields: `allowDomains` (defaults to package registries: `registry.npmjs.org`, `registry.yarnpkg.com`, `pypi.org`, `files.pythonhosted.org`, `crates.io`, `static.crates.io`, `index.crates.io`; set `[]` for full `--block-net`), `allowRead`, `allowedPlugins`, `hardDeny`, `askCheckpoints`, `blockedPaths` (default `['~/.ssh', '~/.aws', '~/.gnupg', '~/.kreeya']`), `timeoutMs` (`60_000`), `memoryLimitMb` (`2048`), `maxOutputBytes` (`128 * 1024`), `maxConsecutiveBlocks` (`3`), `maxSessionBlocks` (`20`), `maxSubagentDepth` (`1`), `maxConcurrentSubagents` (`3`), `maxProjectInstructionBytes` (`64 * 1024`), `maxReviewRounds` (`3`).
- **`CONFIG_SCHEMA_URL`**: Canonical `$schema` URL for `config.json` / `config.jsonc` (`https://raw.githubusercontent.com/anuran-roy/kreeya/main/schema/config.schema.json`). The JSON Schema lives at `schema/config.schema.json` (kept as strict JSON with Draft 2020-12 `$comment` notes so editors and validators can load it); `bootstrap.sh` and `ConfigService.applyConfigPatch()` write it into new config files and preserve an existing `$schema`. `ConfigService` accepts JSONC comments (`//`, `/* */`) and trailing commas in both `config.json` and `config.jsonc`.
- **`KreeyaConfigSchema`** / **`KreeyaConfig`**
  Top-level keys:
  - `$schema` (optional; accepted and stripped at runtime, preserved on disk)
  - `security`
  - `preferences`:
    - `model` (default `'default'`)
    - `modelAliases` (`Record<string, string>`, default `{}`)
    - `temperature` (`0.2`)
    - `thinkingLevel` (`'off'`)
    - `maxToolCalls` (`200`; `-1` means unlimited)
    - `drainGraceMs` (`15_000`)
    - `allowGlobalClaudeMdFallback` (`false`)
    - `ui`: `theme` (`'kreeya-dark'`), `themeOverrides`, `compactMode`, `showThinking`, `showTokenCounter`, `showTimestamps` (default `true`), `historyScope: 'session' | 'repo' | 'global'`
  - `rootServices`:
    - `classifierSocket` (`'~/.kreeya/run/classifier.sock'`)
    - `classifierMode: 'off' | 'shadow' | 'enforce'`. The schema default is **`'enforce'`**; `bootstrap.sh` writes `'shadow'` into the initial `~/.kreeya/config.json`.
    - `providers` (`Record<string, unknown>`, default `{}`)
    - `mcpServers` (reserved; not wired yet)
    - `plugins` (`string[]`; only loaded if also listed in `security.allowedPlugins`; see [Loading user Cordis plugins](../diving-deeper/extending/loading-cordis-plugins.md))
  - `tools` (host-level network-tool policy; stripped from untrusted repo overlays; `enabled` may only narrow `true -> false`):
    - `webSearch`:
      - `enabled` (`false`)
      - `provider: 'native' | 'brave' | 'tavily' | 'exa' | 'searxng'` (default `'searxng'`)
      - `searxngBaseUrl` (default `'http://127.0.0.1:8888'`; must be `https:`, or `http:` only for `localhost`/`127.0.0.1`)
      - `maxResults` (`5`), `maxTotalChars` (`8_000`), `timeoutMs` (`15_000`)
    - `browse`:
      - `enabled` (`false`)
      - `backend: 'camoufox' | 'patchright' | 'clearcote' | 'nodriver' | 'cloakbrowser' | 'playwright' | 'extension'` (default `'camoufox'`; host-level only — repo overlays cannot switch drivers)
      - `allowedSites` (`string[]`, default `[]`; strict set intersection in overlays)
      - `maxPageChars` (`20_000`), `maxTotalChars` (`40_000`), `timeoutMs` (`30_000`)
- **`SkillSourceSchema`** / **`SkillSource`**: `'host-global' | 'repo-locked' | 'repo-committed' | 'worktree-untracked'`.
- **`ApprovedSkillPinSchema`** / **`ApprovedSkillPin`**: `{ id, canonicalDir, sha256, source, approvedAtTurn, description?, extraFileCount? }`.
- **`PendingSkillSummarySchema`** / **`PendingSkillSummary`**: `{ id, canonicalDir, sha256, source, description, extraFiles?, extraFileCount? }`.
- **`ReviewFindingSchema`** / **`ReviewFinding`**: `{ id, severity: 'blocker' | 'major' | 'nit', file, line, issue, reproOrEvidence }`.
- **`ReviewVerdictSchema`** / **`ReviewVerdict`**: `{ verdict: 'approve' | 'request_changes', findings, summary }`.
- **`SessionStateSchema`** / **`SessionState`**: Durable `session.json` schema (`sessionId`, `name?`, `branch?`, `baseBranch?`, `trustedCommit?`, `parentSessionId`, `rootSessionId`, `depth`, `mode`, `role?`, `repoRoot`, `worktreePath`, `scratchPath`, `configGeneration`, `configHash`, `turnCount`, `breaker`, `approvedSkills`, `status`, `updatedAt`).
- **`SubagentSummarySchema`** / **`SubagentSummary`**: `{ sessionId, parentSessionId, rootSessionId, depth, mode, role?, task, status: 'running' | 'completed' | 'interrupted', startedAt, updatedAt, outputPreview }`.
- **`SessionEvent`**: Discriminated union for `events.jsonl` entries (`turn_start`, `user_message`, `assistant_thinking` (text, `opaqueSignature`, `reasoningDetails`, provider, model), `assistant_message` (optional `startedAt`, provider, model), `tool_call` (optional `thoughtSignature`, provider, model), `tool_result`, `classifier_verdict`, `subagent_spawn`, `subagent_complete`, `review_verdict`, `skill_enabled`, `skill_revoked`, `instruction_updated`, `model_switched`, `compaction_created`, `approval_decision`, `usage_recorded`, `checkpoint_created`, `turn_interrupted`).
- **`IpcRequestSchema`** / **`IpcRequest`**: Discriminated union on `op` (`ping`, `create_session` with optional `branch`, `ephemeralTrust`, `autoApproveInSandbox`, `list_sessions`, `list_saved_sessions`, `get_session`, `resume_session`, `send_prompt`, `interrupt_turn`, `list_subagents`, `get_subagent`, `interrupt_subagent`, `cleanup_subagent`, `run_shell`, `list_skills`, `list_files`, `enable_skill`, `run_cycle`, `reload_config`, `auth_status`, `auth_set`, `list_models`, `config_patch`, `slash`, `approval_respond`, `question_respond`, `history_list`, `history_search`, `attach`, `close_session`, `shutdown`).
- **`DaemonPushEventSchema`** / **`DaemonPushEvent`**: Server-pushed JSON frames over `attach`, validated with the schema at the IPC seam (`ui_state_sync`, `ui_config_updated`, `approval_request`, `approval_resolved`, `question_request`, `question_resolved`, `stream_delta`, `tool_call` with `{ sessionId, turn, tool, target?, ts }`, `tool_diff`, `tool_result`, `subagent_update`, `subagent_delta`, `control_alert`).
- **`IpcResponseSchema`** / **`IpcResponse`**: `{ ok: true, data }` or `{ ok: false, error, code? }`.

### Transcript (`transcript.ts`)

- **`TranscriptEntrySchema`** / **`TranscriptEntry`**: Discriminated union on `role` (`user`, `assistant`, `thinking`, `tool_call`, `tool_result`, `diff`, `system`, `error`). Every entry carries an ISO-8601 `ts` from the daemon clock.
- `transcriptFromEvents(events, opts?: { skipTurn? }): TranscriptEntry[]` — Rebuilds the visible transcript from `events.jsonl`. Used by resume and `/export`.
- `describeToolTarget(tool, args): string` — Short target for a tool call (path, command, or grep scope), shared by live and replayed entries.
- `stripToolNoticeLines(text): string` — Removes legacy inline `> tool` notice lines from assistant text.
- `formatClockTime(iso): string | null` — Local `HH:MM:SS`, or `null` for an unparseable time.
- `formatTranscriptMarkdown(entries, { sessionId, repoRoot, turnCount, exportedAt }): string` — Markdown for `/export`: a header naming the local time zone, then `## [HH:MM:SS] User` and `## [HH:MM:SS] Assistant` sections, with other entries one level down (``### [HH:MM:SS] Tool call: `read_file` (src/app.ts)``).

### Slash commands (`slash-commands.ts`)

- **`SLASH_COMMANDS`** / **`SlashCommandSpec`**: The single command list (`{ name, args?, description, runsIn: 'daemon' | 'client', controlOnly, noEcho?, argChoices?, hidden? }`). `/help`, auto-suggest, transcript echo, and `/export` filtering derive from it. Toggle commands are generated from `UI_TOGGLES`.
- `slashCommandName(text)`, `findSlashCommand(text)` — Parse and look up a `/command` line.
- `isControlOnlySlashCommand(text)` — True for commands that never run a model turn (left out of `/export`).
- `isNoEchoSlashCommand(text)` — True when the TUI does not echo the line as a user turn.

### UI toggles (`ui-preferences.ts`)

- **`UI_TOGGLES`** / **`UiToggleSpec`**: One entry per boolean UI preference (`{ key, label, slash?, description, noun }`), in Settings → Appearance order: `showTokenCounter` (`/tokens`), `compactMode`, `showThinking`, `showTimestamps` (`/timestamps`).
- `findUiToggle(key)`, `findUiToggleBySlash(name)` — Look up a toggle.
- `UI_TOGGLE_ARGS` (`['on', 'off', 'toggle']`) and `resolveUiToggleArg(current, rawArg): boolean | null` — Parse a toggle argument.
- `uiTogglePatch(key, next)` — Config patch that sets the toggle.

---

## `@kreeya/config`

Exports monotonic config merging, diff classification, and staged file watching (`packages/config/src/merge.ts`, `packages/config/src/loader.ts`).

### Functions

- **`stripUntrustedRepoFields(raw: Record<string, unknown>): Record<string, unknown>`**
  Removes `rootServices`, `tools`, and `preferences.ui` from untrusted repository config objects.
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
