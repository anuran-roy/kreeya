import { SessionState } from '@kreeya/protocol'
import { displayWidth, truncateToWidth } from './layout'

/**
 * Every transcript entry carries an ISO-8601 `ts` so the TUI can show a `[HH:MM:SS]` stamp
 * next to each turn, reply, thinking block, tool call and tool result.
 */
interface TuiTabTimestamped {
  ts?: string
}

/** Plain transcript line (system banner, user prompt, assistant reply, error). */
export interface TuiTabTextEntry extends TuiTabTimestamped {
  role: 'system' | 'user' | 'assistant' | 'error'
  text: string
}

/** Reasoning block streamed via `stream_delta` (kind=thinking). */
export interface TuiTabThinkingEntry extends TuiTabTimestamped {
  role: 'thinking'
  text: string
}

/** Unified diff emitted by edit_file / write_file via `tool_diff`. */
export interface TuiTabDiffEntry extends TuiTabTimestamped {
  role: 'diff'
  tool: 'edit_file' | 'write_file'
  filePath: string
  addedLines: number
  removedLines: number
  diff: string
}

/** Output of a host tool call (`tool_result` push), shown collapsed unless it is an error. */
export interface TuiTabToolResultEntry extends TuiTabTimestamped {
  role: 'tool_result'
  tool: string
  target?: string
  output: string
  isError: boolean
}

/**
 * One persisted transcript entry for a tab. The tab transcript is the single source of
 * truth: switching tabs rebuilds the view from it, so it must contain everything that was
 * rendered (including streamed text, thinking blocks and diffs).
 */
export type TuiTabSnapshot =
  | TuiTabTextEntry
  | TuiTabThinkingEntry
  | TuiTabDiffEntry
  | TuiTabToolResultEntry

export interface TuiTabData {
  id: string
  session: SessionState
  transcript: TuiTabSnapshot[]
  draft: string
  label?: string
}

export interface TuiTabBarRenderParams {
  width: number
  activeIndex: number
  busyIndices?: number[]
  /** Tabs waiting on the user (pending approval / question) get a `!` marker. */
  attentionIndices?: number[]
  hint?: string
}

/**
 * Shortcut hint shown on the right of the tab bar. Alt+N/Alt+P are the portable cycle keys;
 * Ctrl+Tab also works in terminals that report it (kitty keyboard protocol). Ctrl+W is not
 * used for closing because the prompt input binds it to delete-word-backward.
 */
export const TUI_TAB_SHORTCUT_HINT = 'Ctrl+T new · Alt+N/P switch · Alt+1-9 jump · Alt+W close'

/**
 * Upper bound on open tabs. Each tab is a root session with its own worktree and scratch
 * directory, so the cap bounds host disk usage; 9 also matches the Alt+1..9 jump keys.
 */
export const MAX_TUI_TABS = 9

/** Grace period during which an approval dialog ignores letter keys after it appears. */
export const APPROVAL_INPUT_GUARD_MS = 400

/**
 * Prevents keystrokes typed for the prompt from being taken as an approval decision when a
 * dialog pops up (an approval arriving mid-typing, or switching to a tab that is waiting on
 * one). During the grace period the y/s/n letter keys are swallowed; Esc (an explicit,
 * fail-closed deny that is not part of normal typing) is always honoured.
 */
export class ApprovalInputGuard {
  private shownId: string | null = null
  private shownAt = 0

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly guardMs: number = APPROVAL_INPUT_GUARD_MS,
  ) {}

  /** Call whenever the visible approval changes (`null` when no approval dialog is shown). */
  markShown(approvalId: string | null): void {
    if (approvalId === this.shownId) return
    this.shownId = approvalId
    this.shownAt = this.now()
  }

  /** Whether a decision made with `via` should be honoured for the approval on screen. */
  accepts(via: 'letter' | 'escape'): boolean {
    if (this.shownId === null) return false
    if (via === 'escape') return true
    return this.now() - this.shownAt >= this.guardMs
  }
}

/**
 * True when an `approval_respond` error indicates the approval is no longer pending on the
 * daemon (e.g. it timed out, was aborted, or was already answered by another client).
 * Retrying in the dialog can never succeed for these errors.
 */
export function isStaleApprovalError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ('code' in err && (err as { code?: unknown }).code === 'APPROVAL_NOT_FOUND') return true
  const message = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '')
  return /no pending approval found/i.test(message)
}

/** Upper bound on prompt input length (OpenTUI's InputRenderable defaults to 1,000). */
export const MAX_PROMPT_INPUT_LENGTH = 100_000

export interface PromptPasteResult {
  text: string
  truncated: boolean
  droppedChars: number
  lineCount: number
}

/**
 * Sanitizes pasted text for the single-line prompt input: replaces newlines with spaces
 * (instead of stripping them and mashing adjacent lines together) and reports truncation
 * when the paste would exceed `maxLength`.
 */
export function sanitizePromptPaste(
  rawText: string,
  existingLength: number,
  maxLength = MAX_PROMPT_INPUT_LENGTH,
): PromptPasteResult {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const lineCount = normalized ? normalized.split('\n').length : 0
  const flattened = normalized.replace(/\n+/g, ' ')
  const remaining = Math.max(0, maxLength - Math.max(0, existingLength))
  if (flattened.length > remaining) {
    return {
      text: flattened.slice(0, remaining),
      truncated: true,
      droppedChars: flattened.length - remaining,
      lineCount,
    }
  }
  return {
    text: flattened,
    truncated: false,
    droppedChars: 0,
    lineCount,
  }
}

/**
 * True when a `question_respond` error indicates the question is no longer pending on the
 * daemon (e.g. it timed out, was aborted, or was already answered).
 */
export function isStaleQuestionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ('code' in err && (err as { code?: unknown }).code === 'QUESTION_NOT_FOUND') return true
  const message = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '')
  return /no pending question found/i.test(message)
}

/**
 * Pure state machine for multiple TUI session tabs. Each tab owns a session, transcript,
 * and draft prompt so switching tabs never loses in-progress input or conversation state.
 *
 * The controller is generic so the TUI can store additional per-tab runtime state (busy
 * flag, queue, live connection, …) on the same objects. Tabs are stored by reference: the
 * objects returned by `active`, `at()` and `add()` are the live tab records.
 */
export class TuiTabsController<T extends TuiTabData = TuiTabData> {
  private tabs: T[]
  private activeIndex = 0
  private nextId: number
  readonly maxTabs: number

  constructor(initial: T | T[], opts?: { maxTabs?: number }) {
    const list = Array.isArray(initial) ? initial : [initial]
    if (list.length === 0) throw new Error('At least one tab is required')
    this.maxTabs = Math.max(1, opts?.maxTabs ?? MAX_TUI_TABS)
    if (list.length > this.maxTabs) {
      throw new RangeError(`At most ${this.maxTabs} tabs are allowed`)
    }
    this.tabs = list.map((tab) => ({ ...tab, transcript: [...tab.transcript] }))
    // Never hand out an id that collides with one supplied by the caller (e.g. `tab-2`).
    const numericIds = this.tabs
      .map((tab) => /^tab-(\d+)$/.exec(tab.id)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
    this.nextId = Math.max(1, ...numericIds) + 1
  }

  get count(): number {
    return this.tabs.length
  }

  get active(): T {
    return this.tabs[this.activeIndex]
  }

  get activeIdx(): number {
    return this.activeIndex
  }

  list(): ReadonlyArray<T> {
    return this.tabs
  }

  at(index: number): T | undefined {
    return this.tabs[index]
  }

  indexOf(id: string): number {
    return this.tabs.findIndex((tab) => tab.id === id)
  }

  /** True while `tab` is still open (i.e. has not been closed). */
  has(tab: T): boolean {
    return this.tabs.includes(tab)
  }

  setActiveIndex(index: number): T {
    if (!Number.isInteger(index) || index < 0 || index >= this.tabs.length) {
      throw new RangeError(`Tab index ${index} out of range`)
    }
    this.activeIndex = index
    return this.active
  }

  setDraft(draft: string): void {
    this.active.draft = draft
  }

  setSession(session: SessionState): void {
    this.active.session = session
  }

  appendTranscript(entry: TuiTabSnapshot): void {
    this.active.transcript.push(entry)
  }

  clearTranscript(): void {
    this.active.transcript = []
  }

  /** True when another tab can be opened without exceeding `maxTabs`. */
  get canAdd(): boolean {
    return this.tabs.length < this.maxTabs
  }

  add(tab: Omit<T, 'id'> & { id?: string }, currentDraft?: string): T {
    if (!this.canAdd) throw new RangeError(`At most ${this.maxTabs} tabs are allowed`)
    if (currentDraft !== undefined) this.active.draft = currentDraft
    let id = tab.id ?? `tab-${this.nextId++}`
    while (this.indexOf(id) !== -1) id = `tab-${this.nextId++}`
    const created = { ...tab, id, transcript: [...tab.transcript] } as T
    this.tabs.push(created)
    this.activeIndex = this.tabs.length - 1
    return created
  }

  /**
   * Closes the tab at `index` (defaults to active). Returns the removed tab and the
   * newly active tab, or `null` when attempting to close the final tab.
   */
  close(index = this.activeIndex): {
    removed: T
    active: T
  } | null {
    if (this.tabs.length <= 1) return null
    if (!Number.isInteger(index) || index < 0 || index >= this.tabs.length) return null
    const [removed] = this.tabs.splice(index, 1)
    if (index < this.activeIndex) {
      this.activeIndex -= 1
    } else if (this.activeIndex >= this.tabs.length) {
      this.activeIndex = this.tabs.length - 1
    }
    return { removed, active: this.active }
  }

  cycle(delta: 1 | -1): T {
    this.activeIndex =
      (this.activeIndex + delta + this.tabs.length) % this.tabs.length
    return this.active
  }

  selectByNumber(n: number): T | null {
    if (!Number.isInteger(n) || n < 1 || n > this.tabs.length) return null
    return this.setActiveIndex(n - 1)
  }

  /**
   * Renders the one-line tab strip. The visible window always contains the active tab and
   * grows outwards from it; hidden tabs are summarised as `+N` on the side they were cut from.
   * The shortcut hint is dropped before the active tab would be clipped.
   */
  renderBar(params: TuiTabBarRenderParams): string {
    const n = this.tabs.length
    const active = Math.min(Math.max(0, Math.trunc(params.activeIndex) || 0), n - 1)
    const busy = new Set(params.busyIndices ?? [])
    const attention = new Set(params.attentionIndices ?? [])
    const parts = this.tabs.map((tab, idx) => {
      const raw = tab.label ?? `Tab ${idx + 1} · ${tab.session.sessionId.slice(0, 12)}`
      const marks = `${busy.has(idx) ? ' ⋯' : ''}${attention.has(idx) ? ' !' : ''}`
      return idx === active ? `[▸ ${raw}${marks}]` : `   ${raw}${marks} `
    })

    const separator = ' │ '
    const hint = params.hint ?? (n > 1 ? TUI_TAB_SHORTCUT_HINT : '')
    const innerWidth = Math.max(20, params.width - 2)

    const compose = (lo: number, hi: number): string => {
      const hiddenLeft = lo > 0 ? `+${lo} ` : ''
      const hiddenRight = hi < n - 1 ? ` +${n - 1 - hi}` : ''
      return `${hiddenLeft}${parts.slice(lo, hi + 1).join(separator)}${hiddenRight}`
    }
    const layout = (budget: number): string | null => {
      if (displayWidth(compose(active, active)) > budget) return null
      let lo = active
      let hi = active
      let grew = true
      while (grew) {
        grew = false
        if (hi < n - 1 && displayWidth(compose(lo, hi + 1)) <= budget) {
          hi += 1
          grew = true
        }
        if (lo > 0 && displayWidth(compose(lo - 1, hi)) <= budget) {
          lo -= 1
          grew = true
        }
      }
      return compose(lo, hi)
    }

    if (hint) {
      const hintWidth = displayWidth(hint)
      const left = layout(innerWidth - hintWidth - 2)
      if (left !== null) {
        return `${left}${' '.repeat(innerWidth - displayWidth(left) - hintWidth)}${hint}`
      }
    }
    return layout(innerWidth) ?? truncateToWidth(compose(active, active), innerWidth)
  }
}

/** Subset of OpenTUI's KeyEvent used for tab shortcuts. OpenTUI reports Alt as `meta`/`option`. */
export interface TabShortcutKey {
  name?: string
  ctrl?: boolean
  shift?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  sequence?: string
}

export type TabShortcutAction =
  | { kind: 'new' }
  | { kind: 'close' }
  | { kind: 'cycle'; delta: 1 | -1 }
  | { kind: 'select'; index: number }

/**
 * Maps a keypress to a tab action:
 * - Ctrl+T → new tab
 * - Alt+W → close tab (Ctrl+W is left to the prompt's delete-word-backward)
 * - Alt+N / Alt+P, Alt+] / Alt+[ → next / previous (portable across terminals)
 * - Ctrl+Tab / Ctrl+Shift+Tab → next / previous (terminals that report it, e.g. kitty protocol)
 * - Alt+1..9 → jump to tab N
 */
export function matchTabShortcut(key: TabShortcutKey): TabShortcutAction | null {
  const alt = Boolean(key.meta || key.option)
  const name = key.name?.toLowerCase()
  if (key.ctrl && !alt && name === 't') return { kind: 'new' }
  if (key.ctrl && name === 'tab') return { kind: 'cycle', delta: key.shift ? -1 : 1 }
  if (!alt || key.ctrl) return null
  if (name === 'w') return { kind: 'close' }
  if (name === 'n' || name === ']') return { kind: 'cycle', delta: 1 }
  if (name === 'p' || name === '[') return { kind: 'cycle', delta: -1 }
  const digit = name && /^[1-9]$/.test(name) ? name : null
  if (digit) return { kind: 'select', index: Number(digit) - 1 }
  return null
}

/** OSC 0 terminal title sequence; sets the tab/window title to `kreeya`. */
export const KREEYA_TERMINAL_TITLE = 'kreeya'
export const KREEYA_TITLE_OSC = `\x1b]0;${KREEYA_TERMINAL_TITLE}\x07`
/** XTWINOPS push/pop of the icon+window title stack (xterm, iTerm2, kitty, WezTerm, VTE…). */
export const TERMINAL_TITLE_PUSH = '\x1b[22;0t'
export const TERMINAL_TITLE_POP = '\x1b[23;0t'

/**
 * Writes the `kreeya` title directly to `stream`. Only call this while no renderer owns the
 * terminal; inside the TUI use `renderer.setTerminalTitle()` so the sequence is serialized
 * with frame output instead of interleaving with it.
 */
export function setTerminalTitle(stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return
  try {
    stream.write(KREEYA_TITLE_OSC)
  } catch {
    // Ignore write failures on detached/closing terminals.
  }
  try {
    process.title = KREEYA_TERMINAL_TITLE
  } catch {
    // Ignore platforms that restrict process.title.
  }
}

/** Saves the user's current terminal title so it can be restored on exit. */
export function saveTerminalTitle(stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return
  try {
    stream.write(TERMINAL_TITLE_PUSH)
  } catch {
    // Ignore write failures on detached/closing terminals.
  }
}

/**
 * Restores the title saved by `saveTerminalTitle`. Call only after the renderer has torn
 * down the alternate screen. Terminals without a title stack ignore the sequence.
 */
export function restoreTerminalTitle(stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return
  try {
    stream.write(TERMINAL_TITLE_POP)
  } catch {
    // Ignore write failures on detached/closing terminals.
  }
}
