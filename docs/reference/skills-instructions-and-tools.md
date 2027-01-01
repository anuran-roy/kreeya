# Reference: Skills, Instructions, and Tools

## `@kreeya/skills`

Exports `SessionSkillsService`, `resolveSkillDir`, `hashResolvedSkillDir`, `listSkillExtraFiles`, `parseSkillFrontmatterDescription`, and `extractSafeDescription` (`packages/skills/src/loader.ts`).

### Functions

- **`resolveSkillDir(candidateDir: string, allowedRoots: string[]): Promise<string | null>`**
  Resolves `candidateDir` via `fs.realpath()` and verifies the canonical directory stays inside at least one entry of `allowedRoots`. Throws if a symlink escapes.
- **`hashResolvedSkillDir(canonicalSkillDir: string): Promise<string>`**
  Walks all files under `canonicalSkillDir` in sorted relative-path order, rejects broken or escaping internal symlinks, prevents directory cycles, and returns a hex SHA-256 digest.
- **`listSkillExtraFiles(canonicalSkillDir: string): Promise<string[]>`**
  Returns sorted relative paths of all files in `canonicalSkillDir` other than `SKILL.md`.
- **`parseSkillFrontmatterDescription(raw: string): string`** / **`extractSafeDescription(skillMdPath: string): Promise<string>`**
  Parses single-line, quoted, literal (`|`), folded (`>`), and indented multi-line YAML frontmatter descriptions up to 1024 characters.

### `SessionSkillsService` (Cordis Service `'sessionSkills'`)

- `new SessionSkillsService(ctx, getSkillRoots, persistPin, revokePin, initialPins?)`
- `getApprovedPins(): ApprovedSkillPin[]`
- `getPendingSkills(): DiscoveredSkill[]`
- `scanAtUserTurn(): Promise<TurnSkillScanResult>` — Re-verifies approved pins (revoking tampered ones) and discovers pending skills deduplicated by `canonicalDir`.
- `inspectPendingSkill(skillId: string): Promise<InspectedSkill>` — Verifies live digest and returns `SKILL.md` plus `extraFiles` for `/approve` preview.
- `enableByUser(skillId: string, expectedSha256: string, currentTurn: number): Promise<ApprovedSkillPin>` — Verifies fresh digest matches `expectedSha256`, persists pin, and moves skill from `pending` to `approved`.
- `readApprovedSkill(skillId: string): Promise<string>` — Re-verifies SHA-256 on every read, revoking immediately on mismatch, and appends a withheld extra-file notice when `extraFiles.length > 0`.

---

## `@kreeya/instructions`

Exports `SessionInstructionsService`, `formatInstructionBlock`, and `formatInstructionTailUpdate` (`packages/instructions/src/loader.ts`).

### Functions

- **`formatInstructionBlock(entry: InstructionEntry): string`** — Wraps `host-global` or `repo-untrusted` entries in explicit XML trust boundary tags.
- **`formatInstructionTailUpdate(entry: InstructionEntry): string`** — Formats `<instruction_update path="..." sha256="..." trust="...">` for KV-cache-preserving tail updates.

### `SessionInstructionsService` (Cordis Service `'sessionInstructions'`)

- `new SessionInstructionsService(ctx, { hostGlobalPath, hostGlobalFallbackPath?, worktreeRoot, maxProjectBytes? }, initialEntries?)`
- `getLoadedInstructions(): InstructionEntry[]`
- `scanAtUserTurn(cwd: string): Promise<InstructionDelta>` — Scans host-global and `worktreeRoot..cwd` (`AGENTS.md` primary, `CLAUDE.md` fallback, plus `.local.md`), confines symlinks inside `worktreeRoot`, deduplicates by canonical path, and enforces `maxProjectBytes` (default 64 KiB) keeping closest files first.
- `discoverSubdirectory(targetFilePath: string): Promise<InstructionEntry[]>` — Lazy downward discovery for deeper subdirectories.

---

## `@kreeya/tools`

Exports `SessionToolsService` (`packages/tools/src/tools.ts`).

### `SessionToolsService` (Cordis Service `'tools'`)

- `static inject = ['execPolicy', 'sandbox', 'workspace']`
- `new SessionToolsService(ctx, { readOnly, getTurnConfig, onLazyInstructions? })`
- `availableToolNames: string[]` — Omits `edit`, `writeFile`, `gitSnapshotCommit`, and `gitCommit` when `readOnly` is true.
- `read(filePath: string, opts?: { offset?: number; limit?: number }): Promise<string>` — Worktree-bounded read (blocks `.kreeya/skills` and `.agents/skills`); supports 1-based line slicing and triggers lazy instruction discovery. Also accepts paths that resolve under `workspace.paths.extraReadPaths` (the host `node_modules` directories the worktree symlinks to) and, after `load_skill`, under that skill's directory (read-only).
- `edit(filePath: string, target: string, replacement: string): Promise<void>` — Worktree-bounded literal replacement using `() => replacement` (preserving `$&`/`$$` verbatim; requires unique match; blocked in `readOnly` mode; rejects escaping symlinks, skill directories, and `.git`, `.git/*`, `.gitattributes`, `.gitmodules`).
- `writeFile(filePath: string, content: string): Promise<void>` — Worktree-bounded write (blocked in `readOnly` mode; resolves nearest existing ancestor `realpath`; rejects skill directories and `.git`, `.git/*`, `.gitattributes`, `.gitmodules`).
- `glob(pattern: string): Promise<string[]>` — Walks worktree excluding `.git`, `node_modules`, `.kreeya/skills`, and `.agents/skills`.
- `grep(pattern: string, subPath?: string): Promise<GrepMatch[]>` — Regex search with `realpath` confinement inside `worktreeRoot` or the same `extraReadPaths` and loaded-skill roots as `read` (blocks/skips `.kreeya/skills` and `.agents/skills`).
- `load_skill(skillId: string): Promise<string>` — Delegates to `ctx.sessionSkills.readApprovedSkill` (never trimmed).
- `gitHeadSha(cwd?)`, `gitStatus(cwd?)`, `gitDiff(baseSha, headSha, cwd?)`, `gitSnapshotCommit(worktreePath, refName)`, `gitCommit(message, cwd?): Promise<{ sha, branch }>` — Executed via `runHardenedWorktreeGit` when `worktreeGitDir` is present (falling back to `runHardenedGit`); `gitCommit` uses host git `user.name`/`user.email` and excludes root + workspace `node_modules`.
- `shell(req, opts?: { trusted?: boolean; ... }): Promise<ShellToolOutput>` — Evaluates `ctx.execPolicy.evaluate()` then spawns `ctx.sandbox.run()`. Passes `trustedWorkspace: opts.trusted === true` and `toolchainReadPaths` from `security.allowRead` (with `~` expanded), so read-only toolchain grants apply only in trusted workspaces.
- `webSearch(query, opts?): Promise<NetworkToolResult>` — Opt-in (`tools.webSearch.enabled`) web search exposed only in trusted workspaces. Supports `searxng` (default, `http://127.0.0.1:8888`), `brave`, `tavily`, `exa`, and `native`. Every outbound HTTP request passes `ctx.execPolicy.evaluateNetwork()`, and formatted output is capped at `tools.webSearch.maxTotalChars`.
- `browse(req, opts?): Promise<NetworkToolResult>` — Opt-in (`tools.browse.enabled`) headless browser tool (`action: 'read' | 'click' | 'type'`) exposed only in trusted workspaces. Backed by `@kreeya/browser` (`createBrowseBackend`): `camoufox` (default), `patchright`, `clearcote`, `nodriver`, `cloakbrowser`, `playwright`, and reserved `extension`. Every document, redirect, sub-resource, and WebSocket request is gated fail-closed through `authorizeNavigation`; page text is wrapped in `<untrusted_page trust="untrusted">` with forged closing tags neutralized and capped at `maxPageChars` / `maxTotalChars`. `click` and `type` always require a fresh user approval.
