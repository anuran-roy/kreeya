# kreeya: Usability Layer, TUI & Multi-Provider Specification

## 1. Overview & Client-Daemon Split

The usability layer turns **kreeya**'s hardened core (`kreeyad` + `kreeya-classifier` + `nono`) into a responsive daily-driver harness while keeping the TUI/CLI a thin, stateless frontend over `~/.kreeya/run/kreeyad.sock`.

* **Daemon owns durability and authority:** Session lifecycles, slash-command execution, LLM streaming, approvals, config validation, and prompt history persistence live in `kreeyad`. Closing or crashing a terminal never kills an active session or corrupts state.
* **TUI owns presentation and input:** Rendering streams, status bars, approval modals, the interactive settings menu, theme tokens, and Up/Down prompt history navigation live in the `kreeya` TUI client, staying live-synced with `kreeyad` over framed NDJSON RPC.
* **Host-only UI state:** Prompt history (`~/.kreeya/history.jsonl`), custom themes (`~/.kreeya/themes/`), and credentials (`~/.kreeya/auth.json` or OS keychain) stay strictly outside `~/.kreeya/scratch/<id>/` and are never readable or writable by `nono`.

```text
~/.kreeya/                              # Host-only (NEVER accessible to nono)
├── config.json                         # Global declarative config (includes preferences.ui)
├── auth.json                           # Mode 0600 fallback credentials (prefer OS Keychain/Secret Service)
├── history.jsonl                       # Append-only user prompt history for Up/Down cycling
├── themes/                             # Custom user TUI theme JSON files
│   └── custom-dark.json
└── commands/                           # Custom user prompt-template slash commands (*.md)
```

---

## 2. Usability Services in `kreeyad`

These Cordis services layer directly onto the core seams (`config`, `controlBus`, `execPolicy`, `sandbox`, `workspace`, `sessionStore`, `sessionSkills`, `sessionInstructions`):

| Service | Scope | Responsibility | Unlocks |
|---|---|---|---|
| **`rpcServer`** | Root | Framed NDJSON server on mode `0600` `kreeyad.sock` with client attach/detach, request IDs, and streaming event fan-out | Reattaching after terminal close; multiple TUI clients observing one session |
| **`sessionManager`** | Root | Creates, lists, resumes, forks, archives, and evicts idle session subtrees; owns crash rehydration from `session.json` + `events.jsonl` | `/new`, `/resume`, `/sessions`, `/fork`, `/archive` |
| **`commandRegistry`** | Root + Session | Routes host RPC **control commands** vs. **prompt template commands**; plugins register commands via `ctx.effect()` | All slash commands + `~/.kreeya/commands/*.md` |
| **`turnEngine`** | Session (`ctx.isolate`) | Main single-agent turn loop, turn mutex, message queueing (steer/queue/abort), streaming deltas, KV-cache-safe tail assembly | Responsive interactive UX; clean `ControlBus` preemption |
| **`approvalBroker`** | Root + Session | Suspends `ask` verdicts (`ExecPolicy`, mutating `git`, MCP) on keyed promises, streams prompts to attached TUIs, logs decisions | `allow-once`, `deny-once`, narrowly scoped `allow-session` |
| **`compaction`** | Session (`ctx.isolate`) | Token accounting, tool-output spillover to `~/.kreeya/scratch/<id>/tmp/tool-outputs/`, manual & automatic summarization | Long sessions without context overflow |
| **`checkpoints`** | Session (`ctx.isolate`) | Creates lightweight refs (`refs/kreeya/sessions/<id>/turn-<n>`) via hardened host `git` before mutating turns | `/diff`, `/undo`, `/rewind`, `/export` |
| **`authStore`** | Root | Resolves API keys and OAuth tokens from macOS Keychain / Linux Secret Service (or mode `0600` `auth.json`) with single-flight refresh | `/login`, `/logout`; keeps secrets out of `config.json` and `nono` |
| **`llm`** | Root | Multi-provider registry, canonical streaming/tool interface, capability specs, retries, and model aliases (`coder`, `reviewer`, `fast`) | `/model`, cross-provider switching, cross-model review |
| **`mcpManager`** | Root | Pools shared stdio/HTTP MCP servers once at root with reconnect backoff and monotonic per-session tool filtering | Shared MCP across sessions and sub-agents |
| **`usageLedger`** | Root + Session | Aggregates input, output, reasoning, and cache tokens + estimated cost, rolling sub-agent spend up to `rootSessionId` | `/cost`, `/status`, monotonic `maxSessionCostUsd` budgets |
| **`historyStore`** | Root | Appends and queries `~/.kreeya/history.jsonl` (tagged with `sessionId`, `repoRoot`, `ts`) for TUI Up/Down cycling & search | Persistent prompt history across sessions |

### Key Lifecycle Invariants

* **`/new` vs. `/resume` vs. `/reload`:**
  * `/new` allocates a fresh `sessionId`, scratchpad, linked worktree, and isolated Cordis child context.
  * `/resume <id>` rehydrates from `session.json` + `events.jsonl`, verifies the worktree exists, and re-hashes every pinned skill (marking drifted skills `tampered`).
  * `/reload` re-validates `config.json`, rescans `AGENTS.md`/`CLAUDE.md`, and refreshes pending skills on the active session without discarding conversation history.
* **Slash commands are never LLM tools:** They travel over a dedicated RPC op (`{ op: 'slash', sessionId, raw }`). Prompt-injected text cannot invoke `/settings`, `/model`, `/skills enable`, `/trust`, or `/resume`.
* **Session approvals stay out of `config.json`:** `allow-session` grants live in session memory and `events.jsonl`, expire when the session closes, and can never override `hardDeny`.

---

## 3. Slash Commands & Command Registry

Commands are split into **control commands** (immediate host actions, zero LLM tokens) and **prompt commands** (expanded from `~/.kreeya/commands/*.md` into a normal user turn).

* **Session lifecycle:** `/new [branch|dir]`, `/resume [id]`, `/sessions`, `/fork [at-turn]`, `/rename <title>`, `/archive`, `/export [md|jsonl|patch]`
* **Execution & workspace:** `/abort` (`Esc`), `/status`, `/diff`, `/undo [n-turns]`, `/compact [focus]`
* **Settings & appearance:** `/settings [section]` (opens interactive TUI settings modal), `/theme [name|list]` (switches TUI theme live)
* **Models & auth:** `/model [provider/id|alias]`, `/thinking [off|low|medium|high]`, `/login <provider>`, `/logout <provider>`, `/cost`
* **Security & governance:** `/skills` (list active, pending, tampered), `/skills enable <id>`, `/skills disable <id>`, `/trust`, `/config [edit|reload|effective]`, `/classifier [status|shadow|enforce|off]`
* **Context & extensions:** `/instructions`, `/mcp`, `/agents`, `/cycle <spec>` (opt-in trigger for `@kreeya/workflow-review`), `/help`

---

## 4. Multi-LLM Provider Integration (`packages/llm`)

Every major LLM provider speaks one of four wire formats: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, or Google Generative AI. Wrap either **`@earendil-works/pi-ai`** (recommended starting point for coding-agent ergonomics, partial JSON tool streaming, and lazy-loaded SDKs) or four thin native adapters behind a single Cordis `llm` service.

### Five Integration Rules

1. **Canonical, provider-neutral history:** Persist only canonical messages (`user`, `assistant` with `text | thinking | tool_call`, `tool_result`) in `events.jsonl`. On mid-session `/model` switches, each adapter translates or drops provider-specific opaque fields (such as encrypted reasoning signatures) so switching providers never causes 400 errors.
2. **Explicit `ModelSpec` capabilities:** Store `{ contextWindow, maxOutputTokens, supportsThinking, cacheStyle, pricingPerMTok }` per model so `compaction`, `usageLedger`, and prompt-cache breakpoint placement (`anthropic-breakpoints` vs. `auto-prefix`) work accurately.
3. **Secrets stay in `authStore`:** `config.json` stores `authRef` names and optional `baseUrl` (for local `llama-server` / `vLLM` / Ollama). Untrusted repo configs are stripped of `rootServices.providers` so a cloned repo cannot redirect API keys to an attacker's `baseUrl`.
4. **Turn-boundary `/model` switching:** Model aliases (`default`, `coder`, `reviewer`, `fast`) resolve via `LlmService`. Changing `preferences.model` emits an `info` signal (picked up at the next turn boundary) and logs `model_switched` to `events.jsonl`.
5. **Typed error classification:** Retry `429`/`5xx` with jittered backoff honoring `Retry-After`; trigger `compaction` once on `context_overflow`; fail fast to `/login` on `auth_error`; abort immediately on `ControlBus` `critical` preemption.

### `LlmService` Reference (`packages/llm/src/service.ts`)

```ts
import { Context, Service } from 'cordis'

export type CanonicalContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; opaqueSignature?: string; originProvider: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }

export type CanonicalMessage =
  | { role: 'user'; content: string | Array<{ type: 'text'; text: string }> }
  | { role: 'assistant'; content: CanonicalContentBlock[]; provider: string; model: string }
  | { role: 'tool_result'; toolCallId: string; name: string; output: string; isError: boolean }

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call_delta'; id: string; name?: string; partialJson: string }
  | { type: 'tool_call_complete'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'done'
      stopReason: 'stop' | 'tool_use' | 'max_tokens' | 'aborted'
      usage: { inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number }
    }

export interface ModelSpec {
  id: string
  provider: string
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-genai'
  baseUrl?: string
  authRef?: string
  contextWindow: number
  maxOutputTokens: number
  supportsThinking: boolean
  cacheStyle: 'none' | 'anthropic-breakpoints' | 'auto-prefix'
  pricingPerMTok: { input: number; output: number; cachedInput?: number }
}

export interface LlmRequest {
  model: ModelSpec
  systemPrefix: string
  tailContext?: string
  messages: CanonicalMessage[]
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  temperature?: number
  thinkingLevel?: 'off' | 'low' | 'medium' | 'high'
  signal: AbortSignal
}

export interface ProviderAdapter {
  readonly id: string
  stream(req: LlmRequest, apiKey: string | undefined): AsyncIterable<LlmStreamEvent>
}

export class LlmService extends Service {
  private readonly adapters = new Map<string, ProviderAdapter>()
  private readonly models = new Map<string, ModelSpec>()
  private readonly aliases = new Map<string, string>()

  constructor(
    ctx: Context,
    private readonly resolveSecret: (authRef: string) => Promise<string | undefined>,
  ) {
    super(ctx, 'llm')
  }

  registerAdapter(adapter: ProviderAdapter) {
    this.ctx.effect(() => {
      this.adapters.set(adapter.id, adapter)
      return () => {
        this.adapters.delete(adapter.id)
      }
    })
  }

  registerModel(spec: ModelSpec) {
    this.models.set(spec.id, spec)
  }

  setAlias(alias: string, modelId: string) {
    this.aliases.set(alias, modelId)
  }

  resolveModel(nameOrAlias: string): ModelSpec {
    const resolvedId = this.aliases.get(nameOrAlias) ?? nameOrAlias
    const spec = this.models.get(resolvedId)
    if (!spec) throw new Error(`Unknown model or alias: ${nameOrAlias}`)
    return spec
  }

  async *stream(req: LlmRequest): AsyncIterable<LlmStreamEvent> {
    const adapter = this.adapters.get(req.model.provider)
    if (!adapter) throw new Error(`No LLM adapter registered for provider: ${req.model.provider}`)

    const apiKey = req.model.authRef ? await this.resolveSecret(req.model.authRef) : undefined
    if (req.model.authRef && !apiKey) {
      throw new Error(`Missing credential "${req.model.authRef}". Run /login ${req.model.provider}.`)
    }

    yield* adapter.stream(req, apiKey)
  }
}
```

---

## 5. TUI Architecture & Live State Reflection

The `kreeya` TUI (built with Ink/React or OpenTUI over `kreeyad.sock`) subscribes to a single reactive state stream from `kreeyad` so every setting change, theme swap, `ControlBus` signal, pending skill, and approval prompt reflects immediately without restarting the client.

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ kreeya · sess_4a1c (main) · anthropic/sonnet · nono:block-net · cls:enforce │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  [Transcript / Streaming Assistant Output / Collapsible Tool Calls & Diffs]  │
│                                                                              │
│  ┌─ Approval Required (ExecPolicy: high risk) ────────────────────────────┐  │
│  │ $ rm -rf ./dist && npm run build                                       │  │
│  │ Reason: recursive delete inside worktree (conf: 0.84)                  │  │
│  │ [y] Allow Once   [s] Allow Session   [n] Deny   [i] Inspect Envelope   │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
├──────────────────────────────────────────────────────────────────────────────┤
│ > Fix the race condition in ControlBus.broadcast█                            │
├──────────────────────────────────────────────────────────────────────────────┤
│ ↑/↓ history · Ctrl+R search · Ctrl+, settings · /skills (1 pending) · $0.14  │
└──────────────────────────────────────────────────────────────────────────────┘
```

### Reactive Sync Contract (`kreeyad` -> TUI)

Whenever `config.json` changes (whether edited in the TUI Settings Menu or externally in `$EDITOR`), `kreeyad` broadcasts a `ui_state_sync` frame to all attached clients containing:

* Active `preferences` (model, thinking level, `preferences.ui` theme & overrides, compact mode, show thinking blocks)
* Effective `security` summary (network mode, classifier mode, breaker counts, active timeouts)
* Pending counts (unapproved skills, active sub-agents, active `ControlBus` alerts)

**Immediate UI repaint on `info`:** While model/temperature preference changes wait for the next turn boundary so in-flight turns stay deterministic, `preferences.ui` does not affect LLM prompts or security policy. On any `info` signal touching `preferences.ui`, `rpcServer` fans out `ui_config_updated` immediately so every attached TUI repaints live without interrupting an active stream or `nono` run.

---

## 6. Prompt History & Up/Down Arrow Cycling

The TUI input editor provides shell-grade prompt history cycling backed by `historyStore` (`~/.kreeya/history.jsonl`).

### Interaction & Cursor Rules

1. **Multi-line aware Up/Down arrows:**
   * Pressing **Up** cycles to the previous history entry *only* when the cursor is on the **first line** of the input buffer (otherwise Up moves the cursor up one line normally).
   * Pressing **Down** cycles forward in history *only* when the cursor is on the **last line** of the input buffer.
2. **Draft preservation:** When the user starts typing a new prompt and presses **Up** to look at an earlier prompt, the in-progress text is saved in `draftBuffer`. Pressing **Down** past the newest history entry restores `draftBuffer` verbatim.
3. **Consecutive deduplication & slash-command filtering:** Identical consecutive prompts are collapsed. Sensitive inputs (such as API keys pasted into `/login`) are never written to `history.jsonl`.
4. **Scoped filtering & reverse search:** Default Up/Down cycles the current session's prompts first, then falls back seamlessly to global history for the same repository. **`Ctrl+R`** opens an incremental fuzzy reverse-search overlay across all stored prompts.

### Prompt History Navigator (`packages/cli/src/tui/history-navigator.ts`)

```ts
export interface HistoryEntry {
  id: string
  prompt: string
  sessionId: string
  repoRoot: string
  ts: string
}

export class PromptHistoryNavigator {
  private index = -1 // -1 means user is on the live draft buffer
  private draft = ''

  constructor(private entries: HistoryEntry[]) {}

  push(entry: HistoryEntry) {
    const last = this.entries[this.entries.length - 1]
    if (last?.prompt === entry.prompt) return
    this.entries.push(entry)
    this.reset()
  }

  reset() {
    this.index = -1
    this.draft = ''
  }

  /**
   * Call on Up Arrow when cursor is on line 0.
   * Returns the new buffer string, or null if already at oldest entry.
   */
  previous(currentBuffer: string): string | null {
    if (this.entries.length === 0) return null
    if (this.index === -1) {
      this.draft = currentBuffer
      this.index = this.entries.length - 1
    } else if (this.index > 0) {
      this.index -= 1
    } else {
      return null
    }
    return this.entries[this.index].prompt
  }

  /**
   * Call on Down Arrow when cursor is on the last line.
   * Returns the next history entry, the preserved draft, or null if already at draft.
   */
  next(): string | null {
    if (this.index === -1) return null
    if (this.index < this.entries.length - 1) {
      this.index += 1
      return this.entries[this.index].prompt
    }
    this.index = -1
    return this.draft
  }

  search(query: string): HistoryEntry[] {
    const q = query.trim().toLowerCase()
    if (!q) return [...this.entries].reverse().slice(0, 20)
    return [...this.entries]
      .reverse()
      .filter((e) => e.prompt.toLowerCase().includes(q))
      .slice(0, 20)
  }
}
```

---

## 7. Dedicated Settings Menu & Live Config Sync

Invoking **`/settings`** or pressing **`Ctrl+,`** opens a full-screen keyboard-driven modal inside the TUI. Every change is submitted to `kreeyad` via `{ op: 'config_patch', scope: 'global' | 'repo', patch }`—the TUI never writes `config.json` directly.

### Settings Menu Sections

| Tab | Configurable Fields | Signal Emitted on Save |
|---|---|---|
| **1. Appearance & TUI** | `preferences.ui.theme`, `preferences.ui.themeOverrides`, `preferences.ui.compactMode`, `showThinking`, `historyScope` | `info` + immediate `ui_config_updated` TUI redraw |
| **2. Models & Inference** | Default `model`, `coder` / `reviewer` / `fast` aliases, `temperature`, `thinkingLevel`, `drainGraceMs` | `info` (next turn boundary) |
| **3. Security & Sandbox** | `classifierMode` (`off`/`shadow`/`enforce`), `allowDomains`, `hardDeny`, `askCheckpoints`, `timeoutMs`, `memoryLimitMb`, `maxSubagentDepth` | `critical` if tightened; `info` if non-breaking |
| **4. Skills & Instructions** | Pending/active skills toggle (with SHA-256 display), `maxProjectInstructionBytes`, `allowGlobalClaudeMdFallback`, `trusted-repos.json` viewer | Immediate session update (`sessionSkills` / `info`) |
| **5. Providers & MCP** | Provider `baseUrl` / `authRef` status (masked), MCP server enable/disable & health | `drain` (graceful root reload) |

### Monotonicity & Safety UX in the Settings Menu

* **Visual lock badges:** When viewing `repo` scope, any security field constrained by global `config.json` (or an untrusted repo override—including `preferences.ui`—that was stripped) displays a `[locked by global]` or `[untrusted repo ignored]` badge and refuses invalid edits before sending the RPC.
* **Pre-save signal preview:** Before applying a change that triggers `drain` or `critical` (e.g., adding a new `hardDeny` rule or changing an MCP server), the modal shows a one-line warning (`"This change will preempt active shell commands"` or `"Active turns will drain before reload"`) and requires `Enter` to confirm.
* **Atomic write & rollback:** `kreeyad` validates the patch against `KreeyaConfigSchema`, checks monotonicity, writes atomically (`temp -> fsync -> rename`), and broadcasts `ui_state_sync`. If validation fails, the TUI shows the inline Zod error without closing the modal.

---

## 8. Built-In Theming System & `config.json` Inheritance

Theming is inherited directly from `config.json` under **`preferences.ui`**, riding the same top-down merge, `ControlBus` `info` broadcast, and atomic write pipeline without introducing a separate TUI state file.

### Inheritance & Resolution Precedence

From lowest to highest priority:

1. **Built-in fallback palette** in `@kreeya/tui` (`kreeya-dark`)
2. **Global `~/.kreeya/config.json`** (`preferences.ui.theme` + `preferences.ui.themeOverrides`)
3. **Trusted parent/local `.kreeya/config.json`** (`preferences.ui.theme` + `preferences.ui.themeOverrides` — e.g., overriding `accent` to red in an infra/prod repo)
4. **Optional CLI flag (`kreeya --theme <name>`)** for a single ephemeral client window without writing to disk

Full custom palettes live as JSON files in host-only `~/.kreeya/themes/<name>.json` (unwritable by `nono`), keeping `config.json` lightweight.

### Security Guards for Inherited Themes

* **Strip `preferences.ui` from untrusted repos (anti-spoofing):** A malicious cloned repo must not be able to override semantic colors in `.kreeya/config.json` to make an `ask` approval prompt or `tampered` skill warning blend into the background. `preferences.ui` is stripped from untrusted repos by default and only takes effect after explicit `/trust`.
* **Strict `#RRGGBB` hex validation:** All color token overrides are validated strictly as `#RRGGBB` hex strings (never raw ANSI escape sequences), blocking terminal escape injection. Security-critical slots (`danger`, approval modal borders) are omitted from `ThemeTokenOverridesSchema` so even trusted repos cannot hide warnings.
* **No-color compliance:** Respect `NO_COLOR=1` and `TERM=dumb` automatically by degrading to monochrome structural borders.

### `UiPreferencesSchema` & Untrusted Stripping (`packages/cli/src/tui/theme-config.ts`)

```ts
import { z } from 'zod'

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Must be #RRGGBB hex')

export const ThemeTokenOverridesSchema = z.object({
  accent: HexColorSchema.optional(),
  border: HexColorSchema.optional(),
  bg: HexColorSchema.optional(),
  text: HexColorSchema.optional(),
  textMuted: HexColorSchema.optional(),
  // Security-critical slots (danger, warning, approval borders) are intentionally excluded
}).strict()

export const UiPreferencesSchema = z.object({
  theme: z.string().min(1).default('kreeya-dark'),
  themeOverrides: ThemeTokenOverridesSchema.default({}),
  compactMode: z.boolean().default(false),
})

export type UiPreferences = z.infer<typeof UiPreferencesSchema>

// Usability-layer filter applied when merging repo configs for untrusted repos
export function stripUntrustedUiPreferences(raw: Record<string, unknown>): Record<string, unknown> {
  const { preferences, ...rest } = raw
  if (preferences && typeof preferences === 'object' && !Array.isArray(preferences)) {
    const { ui: _ignoredUi, ...safePrefs } = preferences as Record<string, unknown>
    return { ...rest, preferences: safePrefs }
  }
  return raw
}

export function mergeUiPreferences(
  parent: UiPreferences,
  child?: Partial<UiPreferences>,
): UiPreferences {
  return {
    ...parent,
    ...(child ?? {}),
    themeOverrides: {
      ...parent.themeOverrides,
      ...(child?.themeOverrides ?? {}),
    },
  }
}
```

### Semantic Theme Schema & Built-In Presets (`packages/cli/src/tui/theme.ts`)

Built-in presets include `kreeya-dark` (default), `kreeya-light`, `high-contrast`, `nord`, `catppuccin-mocha`, and `ansi-16`.

```ts
import { z } from 'zod'

export const ThemeSchema = z.object({
  id: z.string(),
  name: z.string(),
  appearance: z.enum(['dark', 'light']),
  colors: z.object({
    bg: z.string(),
    surface: z.string(),
    border: z.string(),
    borderFocused: z.string(),
    text: z.string(),
    textMuted: z.string(),
    accent: z.string(),
    userPrompt: z.string(),
    assistantText: z.string(),
    thinkingText: z.string(),
    toolHeader: z.string(),
    diffAdd: z.string(),
    diffRemove: z.string(),
    success: z.string(),
    warning: z.string(),
    danger: z.string(),
    badgeBg: z.string(),
    badgeText: z.string(),
  }),
})

export type KreeyaTheme = z.infer<typeof ThemeSchema>

export const BUILTIN_THEMES: Record<string, KreeyaTheme> = {
  'kreeya-dark': {
    id: 'kreeya-dark',
    name: 'Kreeya Dark',
    appearance: 'dark',
    colors: {
      bg: '#0f1117',
      surface: '#161b22',
      border: '#30363d',
      borderFocused: '#58a6ff',
      text: '#e6edf3',
      textMuted: '#8b949e',
      accent: '#58a6ff',
      userPrompt: '#79c0ff',
      assistantText: '#e6edf3',
      thinkingText: '#8b949e',
      toolHeader: '#d2a8ff',
      diffAdd: '#3fb950',
      diffRemove: '#f85149',
      success: '#3fb950',
      warning: '#d29922',
      danger: '#f85149',
      badgeBg: '#1f6feb',
      badgeText: '#ffffff',
    },
  },
  'kreeya-light': {
    id: 'kreeya-light',
    name: 'Kreeya Light',
    appearance: 'light',
    colors: {
      bg: '#ffffff',
      surface: '#f6f8fa',
      border: '#d0d7de',
      borderFocused: '#0969da',
      text: '#1f2328',
      textMuted: '#656d76',
      accent: '#0969da',
      userPrompt: '#0550ae',
      assistantText: '#1f2328',
      thinkingText: '#656d76',
      toolHeader: '#8250df',
      diffAdd: '#1a7f37',
      diffRemove: '#cf222e',
      success: '#1a7f37',
      warning: '#9a6700',
      danger: '#cf222e',
      badgeBg: '#0969da',
      badgeText: '#ffffff',
    },
  },
}
```

### Live Theme Preview in Settings

When highlighting a theme inside `/settings -> Appearance`, the TUI applies a live preview immediately across the modal and status bar; pressing `Enter` persists `preferences.ui.theme` via `config_patch` (`info` signal -> immediate `ui_config_updated` repaint across all attached clients), while pressing `Esc` reverts to the previously active theme.

---

## 9. Phased Usability Rollout & Verification Checklist

### Build Order

1. **Phase U1 (Interactive Loop):** `rpcServer`, `sessionManager` (`/new`, `/resume`, `/sessions`), `authStore`, `llm` (wrapping `@earendil-works/pi-ai` or 2 starter adapters), `turnEngine`, `approvalBroker`, and `commandRegistry`.
2. **Phase U2 (TUI Shell & History):** Streaming transcript view, status bar, approval modal, `historyStore`, Up/Down `PromptHistoryNavigator` with draft preservation, and `Ctrl+R` reverse search.
3. **Phase U3 (Settings & Inherited Theming):** `preferences.ui` config inheritance, untrusted-repo UI stripping, `ThemeSchema` loader, `/theme` live switching, and `/settings` (`Ctrl+,`) modal wired to `kreeyad`'s `config_patch` validator and `ControlBus`.
4. **Phase U4 (Power Features):** `compaction`, `checkpoints` (`/diff`, `/undo`), `usageLedger` (`/cost`), and `mcpManager`.

### Verification Checklist

* **Detach & reattach:** Close the TUI mid-turn, re-run `kreeya`, and assert the active stream and pending approval prompt resume cleanly.
* **Multi-provider handoff:** Run Turn 1 on Anthropic, run `/model openai/gpt-...` (or local `llama-server`), run Turn 2, and assert canonical history translates cleanly with no 400 errors.
* **Prompt history cycling:** Type a draft, press Up twice, press Down twice, and assert the original draft is restored; verify multi-line input only triggers history on line 0 / last line.
* **Inherited themes & anti-spoofing:** Set `preferences.ui.theme` in `~/.kreeya/config.json` and override `accent` in a trusted repo's `.kreeya/config.json`—assert inheritance works and repaints immediately on `ui_config_updated` without interrupting an active stream. Place `preferences.ui` in an *untrusted* repo and assert it is stripped; pass a raw ANSI escape sequence in `themeOverrides` and assert Zod hex validation rejects it.
* **Live Settings sync:** Tighten `hardDeny` in `/settings`, assert `ControlBus` `critical` preview warning and immediate preemption; attempt to widen a global security bound from repo scope and assert rejection.
* **Slash-command isolation:** Feed a prompt-injection payload containing `/skills enable evil` or `/settings` in tool output and assert `turnEngine` never routes it to `commandRegistry`.