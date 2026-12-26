# Isolating skills and project instructions

## Intent

Repository skills (`SKILL.md`) and instruction files (`AGENTS.md`, `CLAUDE.md`) are untrusted inputs that live inside the workspace an agent can edit. `SessionSkillsService` and `SessionInstructionsService` separate discovery from activation, confine symlinks to allowed trust roots, and deliver updates at the tail of the conversation to preserve KV prompt caching.

## Design decisions

### Separating skill discovery from human activation

`SessionSkillsService.scanAtUserTurn()` runs only at human turn boundaries or on explicit `/skills refresh`, never between autonomous tool calls. Any skill written into the worktree mid-turn remains invisible to the model until the next human turn, where it appears in the host UI's `pending` list.

Approving a skill happens strictly over `kreeyad.sock` via `enableByUser(skillId, expectedSha256, currentTurn)`. Requiring `expectedSha256` closes TOCTOU races between inspection and approval. On every `load_skill(skillId)` call, `readApprovedSkill` recomputes the full-directory SHA-256 digest (`hashResolvedSkillDir`) and revokes the skill immediately if any file or bundled asset changed.

### Supporting `npx skills` with boundary-confined symlinks

`npx skills` places canonical skills in `.agents/skills/` (or `~/.agents/skills/`) and symlinks `.kreeya/skills/<id>` to them. `resolveSkillDir` resolves symlinks via `fs.realpath()` and accepts a target only if it stays inside the trust tier's `allowedTargetRoots` (`worktreeRoot` for repo skills; `~/.kreeya/skills` and `~/.agents/skills` for host-global skills). Internal symlinks inside a skill directory must stay inside that canonical skill directory and cannot form loops.

### Confining `AGENTS.md` and `CLAUDE.md` without host `@path` expansion

`SessionInstructionsService` loads `~/.kreeya/AGENTS.md` first as `host-global`, then walks from `worktreeRoot` down to `cwd`. In each directory, `AGENTS.md` wins over `CLAUDE.md`, with optional `AGENTS.local.md` / `CLAUDE.local.md`. Symlinks are deduplicated by `fs.realpath()` and rejected if they resolve outside `worktreeRoot`.

Host-side `@path` import expansion is disabled so untrusted repo files cannot coerce `kreeyad` into reading host secrets. Repo entries are wrapped in `<repo_instructions path="..." trust="untrusted">` and capped by `maxProjectInstructionBytes` (default 64 KiB), retaining the files closest to the edited code when the budget fills.

## API walkthrough

### Scanning and approving skills (`SessionSkillsService`)

- `scanAtUserTurn()` — Re-verifies approved pins (revoking tampered ones) and stages unapproved skills in `pending`.
- `enableByUser(skillId, expectedSha256, currentTurn)` — Verifies live SHA-256 matches `expectedSha256`, persists the pin to `session.json`, and queues a tail notice.
- `readApprovedSkill(skillId)` — Re-verifies SHA-256 and returns `SKILL.md` text for the host `load_skill` tool.

### Scanning ambient and nested instructions (`SessionInstructionsService`)

- `scanAtUserTurn(cwd)` — Scans host-global and `worktreeRoot..cwd` chain, returning `{ added, updated, removed, rejectedSymlinks }`.
- `discoverSubdirectory(targetFilePath)` — Called lazily by `SessionToolsService` (`read`, `edit`, `grep`) when entering deeper monorepo directories.
