# Managing skills and instructions

## Intent

Two session services hold untrusted repository text at arm's length. `SessionSkillsService` stages skills until a person approves them, and `SessionInstructionsService` tracks `AGENTS.md` and `CLAUDE.md` files as the agent moves through the repository. The reasoning is in [Isolating skills and project instructions](../design/isolating-skills-and-project-instructions.md).

## Scanning and approving skills (`SessionSkillsService`)

- `scanAtUserTurn()` — Re-verifies approved pins (revoking tampered ones) and stages unapproved skills in `pending`.
- `inspectPendingSkill(skillId)` — Verifies live SHA-256 and returns `SKILL.md` plus the sorted list of other files in the skill directory.
- `enableByUser(skillId, expectedSha256, currentTurn)` — Verifies live SHA-256 matches `expectedSha256`, persists the pin to `session.json`, and queues a tail notice for mid-session approvals.
- `readApprovedSkill(skillId)` — Re-verifies SHA-256 and returns `SKILL.md` text for the host `load_skill` tool, followed by a notice listing the skill's other files, which become readable read-only.

## Scanning ambient and nested instructions (`SessionInstructionsService`)

- `scanAtUserTurn(cwd)` — Scans host-global and `worktreeRoot..cwd` chain, returning `{ added, updated, removed, rejectedSymlinks }`.
- `discoverSubdirectory(targetFilePath)` — Called lazily by `SessionToolsService` (`read`, `edit`, `grep`) when entering deeper monorepo directories.
