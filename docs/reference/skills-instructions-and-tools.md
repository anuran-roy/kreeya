# Reference: Skills, Instructions, and Tools

## `@kreeya/skills`

Exports `SessionSkillsService`, `resolveSkillDir`, and `hashResolvedSkillDir` (`packages/skills/src/loader.ts`).

### Functions

- **`resolveSkillDir(candidateDir: string, allowedRoots: string[]): Promise<string | null>`**
  Resolves `candidateDir` via `fs.realpath()` and verifies the canonical directory stays inside at least one entry of `allowedRoots`. Throws if a symlink escapes.
- **`hashResolvedSkillDir(canonicalSkillDir: string): Promise<string>`**
  Walks all files under `canonicalSkillDir` in sorted relative-path order, rejects broken or escaping internal symlinks, prevents directory cycles, and returns a hex SHA-256 digest.

### `SessionSkillsService` (Cordis Service `'sessionSkills'`)

- `new SessionSkillsService(ctx, getSkillRoots, persistPin, revokePin, initialPins?)`
- `getApprovedPins(): ApprovedSkillPin[]`
- `getPendingSkills(): DiscoveredSkill[]`
- `scanAtUserTurn(): Promise<TurnSkillScanResult>` — Re-verifies approved pins (revoking tampered ones) and discovers pending skills deduplicated by `canonicalDir`.
- `enableByUser(skillId: string, expectedSha256: string, currentTurn: number): Promise<ApprovedSkillPin>` — Verifies fresh digest matches `expectedSha256`, persists pin, and moves skill from `pending` to `approved`.
- `readApprovedSkill(skillId: string): Promise<string>` — Re-verifies SHA-256 on every read, revoking immediately on mismatch.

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
- `read(filePath: string): Promise<string>` — Worktree-bounded read; triggers lazy instruction discovery.
- `edit(filePath: string, target: string, replacement: string): Promise<void>` — Worktree-bounded literal replacement using `() => replacement` (preserving `$&`/`$$` verbatim; blocked in `readOnly` mode; rejects escaping symlinks and `.git`, `.git/*`, `.gitattributes`, `.gitmodules`).
- `writeFile(filePath: string, content: string): Promise<void>` — Worktree-bounded write (blocked in `readOnly` mode; resolves nearest existing ancestor `realpath`; rejects `.git`, `.git/*`, `.gitattributes`, and `.gitmodules`).
- `glob(pattern: string): Promise<string[]>` — Walks worktree excluding `.git` and `node_modules`.
- `grep(pattern: string, subPath?: string): Promise<GrepMatch[]>` — Regex search with `realpath` confinement inside `worktreeRoot`.
- `load_skill(skillId: string): Promise<string>` — Delegates to `ctx.sessionSkills.readApprovedSkill`.
- `gitHeadSha(cwd?)`, `gitStatus(cwd?)`, `gitDiff(baseSha, headSha, cwd?)`, `gitSnapshotCommit(worktreePath, refName)`, `gitCommit(message, cwd?)` — Executed via `runHardenedWorktreeGit` when `worktreeGitDir` is present (falling back to `runHardenedGit`).
- `shell(req, opts?): Promise<ShellToolOutput>` — Evaluates `ctx.execPolicy.evaluate()` then spawns `ctx.sandbox.run()`.
