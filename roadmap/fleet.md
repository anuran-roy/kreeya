# Fleet

## What it does

`/fleet` runs several Kreeya instances on the same task in parallel, each with a different model in its own sandboxed git worktree, so you can compare results side-by-side and merge the best one.

The flow:

1. Gate on `/trust` (since fleet members run in `isolated-write` mode).
2. Ask which Kreeya models to use for the task (multi-select, with `Other…` for custom model IDs), or skip the prompt with `--models m1,m2`.
3. Give each model its own sandboxed linked git worktree, and prompt it with its model ID, worktree path, base branch, and base commit (never the host `repoRoot`).
4. Stream live progress and results in the existing `/agents` subagent view.
5. Compare, inspect diffs (including newly created untracked files), merge, and clean up worktrees.

## Goals

- [x] Model selection for the fleet (interactive multi-select + `--models` flag + `/fleet models`).
- [x] Sandboxed `isolated-write` worktree for each Kreeya instance, with a worktree-aware prompt.
- [x] Reuse the `/agents` subagent view for live progress, inspect view, status badges (`failed`), and exact usage/cost.
- [x] Compare, diff, merge, and clean up fleet results safely.

## Final implementation

### Command surface (`packages/daemon/src/usability/fleet.ts`, `packages/daemon/src/daemon.ts`)

- `/fleet <task>` — prompts for models (multi-select) and starts one `isolated-write` Kreeya subagent per selected model.
- `/fleet --models m1,m2 <task>` — skips the interactive model prompt.
- `/fleet models` — lists registered Kreeya models and marks only the current one (`● ... (current)`).
- `/fleet compare` — compares all fleet members (status, changed + untracked files, `git diff --shortstat`, exact token/cost usage, merge/cleanup state, or an explicit `comparison error` if git inspection fails).
- `/fleet diff <session-id|model>` — shows tracked `git diff --binary` plus contents of newly created untracked files (capped at 4 KiB/file, skipping binaries, symlinks, and escaping paths).
- `/fleet merge <session-id|model> [--cleanup]` — applies the member's worktree changes into the session worktree and optionally cleans up its worktree.
- `/fleet cleanup [<session-id|model>] [--force]` — cleans up one or all fleet worktrees (refusing unmerged edits unless `--force`).

### Security & architecture (`packages/daemon/src/session.ts`, `packages/subagent/src/spawn.ts`, `packages/workspace/src/workspace.ts`)

- **Kreeya-only subagents (no external CLIs):** Every fleet member runs through the standard `spawnSubagent` → `defaultTurnHandler` pipeline. The 5-stage `ExecPolicy` gate, `kreeya-classifier`, root circuit-breaker rollup, untrusted-instruction framing, SHA-256 skill pinning, host-only `~/.kreeya/auth.json` keys, and monotonic `nono` network/budget policies all apply unchanged without touching `packages/sandbox-nono`.
- **Trust gating, fleet cap & model validation:** `startFleet()` refuses untrusted repos up front with a `/trust` hint, caps a fleet at 12 members (refusing larger selections before any worktree is created), validates selected models via `resolveOrSynthesizeModelSpec` before launching, and marks no-model / auth / LLM failure outputs as `failed`.
- **Merge safety:** `applySubagentChanges` serializes merges per session via a promise queue (`mergeChain`) so concurrent merges cannot overwrite each other. `applyWorktreeChanges` checks every parent and target path segment via `lstat`/`realpath`, rejecting tracked or untracked writes that traverse a symlinked parent or escape the target worktree.
- **Lifecycle & capacity:** Fleet workers assign each launch a unique pre-generated `memberId`, wait for shared `security.maxConcurrentSubagents` capacity instead of failing on capacity rejection, recheck a per-fleet durable abort signal plus `draining` / `closing` before every launch, and are aborted and awaited during `drain` (bounded by the configured `drainGraceMs` deadline) and `close()` (bounded by a 2-second grace wait). `spawnSubagent` installs `cleanupWorktree` at `onSpawn` time, honours `parentSignal` during provisioning, and cleans up any provisioned worktree if setup throws before ownership transfers.
- **Persistence across restarts (`packages/protocol/src/types.ts`):** Synthetic startup failures persist `subagent_spawn` + `subagent_complete` (`failed: true`) events, and successful merges persist a `subagent_merged` event so `changesApplied` and failed members survive daemon restart and rehydration.

## Decisions on open questions

- **Kreeya-only vs. external agent CLIs:** External CLIs (`claude`, `codex`, `opencode`, `agy`) were prototyped and dropped because they bypass `ExecPolicy`, require copying provider credentials and widening `allowDomains` inside `nono`, and add brittle CLI/stream-parsing glue. Running Kreeya across multiple models keeps the full security model intact with zero new dependencies.
- **Same task or split:** Every selected model receives the same task so diffs, file lists, and token costs are directly comparable. Splitting work is left to the user's prompt.
- **Cost and token reporting:** Exact usage and cost are aggregated from each child session's `usage_recorded` events and displayed in `/fleet compare` and the `/agents` inspect footer.
