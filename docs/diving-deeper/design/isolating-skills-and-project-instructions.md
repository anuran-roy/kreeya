# Isolating skills and project instructions

## Intent

Repository skills (`SKILL.md`) and instruction files (`AGENTS.md`, `CLAUDE.md`) are untrusted inputs that live inside the workspace an agent can edit. `SessionSkillsService` and `SessionInstructionsService` separate discovery from activation, confine symlinks to allowed trust roots, and deliver updates at the tail of the conversation to preserve KV prompt caching.

## Design decisions

### Separating skill discovery from human activation

`SessionSkillsService.scanAtUserTurn()` runs only at human turn boundaries or on explicit `/skills refresh`, never between autonomous tool calls. Any skill written into the worktree mid-turn remains invisible to the model until the next human turn, where it appears in the host UI's `pending` list.

Approving a skill happens strictly over `kreeyad.sock`. Running `/approve <skill-id>` inspects the pending skill (`inspectPendingSkill`), previews the full `SKILL.md` contents and every other file in the skill folder (noting how many extra files are withheld from the model), and requires explicit interactive confirmation before calling `enableByUser(skillId, expectedSha256, currentTurn)`. Requiring `expectedSha256` closes TOCTOU races between inspection and approval. On every `load_skill(skillId)` call, `readApprovedSkill` recomputes the full-directory SHA-256 digest (`hashResolvedSkillDir`), revokes the skill immediately if any file or bundled asset changed, and appends a notice if extra files were withheld.

### Enforcing skill adherence without breaking KV caching

- **YAML description parsing:** `parseSkillFrontmatterDescription` parses single-line, quoted, literal (`|`, `|-`, `|+`), folded (`>`, `>-`, `>+`), and indented multi-line YAML descriptions up to 1024 characters.
- **Prompt placement & sub-agent inheritance:** Skills approved at session start (`approvedAtTurn === 0`) are listed with their `id`, `description`, withheld extra-file count, and adherence rule (check for a match before acting, call `load_skill` first, follow steps in order, and state which step was skipped and why) in the initial `systemPrefix`. Skills approved mid-session are announced at the tail (`tailContext`) without mutating `systemPrefix`. Sub-agents inherit the same approved skill list. Unapproved skills are never exposed.
- **Untrimmed & compaction-safe `load_skill`:** `load_skill` outputs are never truncated or trimmed by `trimHistoryToTokenBudget`, and previously loaded skills are restored verbatim after both `/compact` and in-turn overflow compaction.
- **Single route (`load_skill` only):** Both `SessionToolsService` (`read`, `edit`, `writeFile`, `glob`, `grep`) and `NonoCliSandbox` (`filesystem.deny` on `$WORKDIR/.kreeya/skills` and `$WORKDIR/.agents/skills`) block direct access to skill directories.

### Supporting `npx skills` with boundary-confined symlinks

`npx skills` places canonical skills in `.agents/skills/` (or `~/.agents/skills/`) and symlinks `.kreeya/skills/<id>` to them. `resolveSkillDir` resolves symlinks via `fs.realpath()` and accepts a target only if it stays inside the trust tier's `allowedTargetRoots` (`worktreeRoot` for repo skills; `~/.kreeya/skills` and `~/.agents/skills` for host-global skills). Internal symlinks inside a skill directory must stay inside that canonical skill directory and cannot form loops.

### Confining `AGENTS.md` and `CLAUDE.md` without host `@path` expansion

`SessionInstructionsService` loads `~/.kreeya/AGENTS.md` first as `host-global`, then walks from `worktreeRoot` down to `cwd`. In each directory, `AGENTS.md` wins over `CLAUDE.md`, with optional `AGENTS.local.md` / `CLAUDE.local.md`. Symlinks are deduplicated by `fs.realpath()` and rejected if they resolve outside `worktreeRoot`.

Host-side `@path` import expansion is disabled so untrusted repo files cannot coerce `kreeyad` into reading host secrets. Repo entries are wrapped in `<repo_instructions path="..." trust="untrusted">` and capped by `maxProjectInstructionBytes` (default 64 KiB), retaining the files closest to the edited code when the budget fills.

## Related

- [Managing skills and instructions (APIs)](../apis/managing-skills-and-instructions.md)
