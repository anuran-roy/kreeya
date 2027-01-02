import { z } from 'zod'
import { SessionEvent } from './types'
import { formatUserMessageDisplay } from './attachments'

/**
 * One visible transcript entry. The daemon produces these from the session event log and
 * live turn callbacks; the TUI renders them; /export writes them. Every entry is stamped with
 * the ISO-8601 time it happened, taken from the daemon clock.
 *
 * - `user` / `assistant` / `thinking`: conversation text. Streamed assistant/thinking blocks
 *   are stamped when their first delta arrives.
 * - `tool_call`: a tool invocation, stamped when the model issued it.
 * - `tool_result`: its output (edit/write results are shown as `diff` instead when ok).
 * - `diff`: unified diff produced by edit_file / write_file.
 * - `system` / `error`: client-side notices (never produced by the daemon).
 */
export const TranscriptEntrySchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), text: z.string(), ts: z.string() }),
  z.object({ role: z.literal('assistant'), text: z.string(), ts: z.string() }),
  z.object({ role: z.literal('thinking'), text: z.string(), ts: z.string() }),
  z.object({ role: z.literal('system'), text: z.string(), ts: z.string() }),
  z.object({ role: z.literal('error'), text: z.string(), ts: z.string() }),
  z.object({
    role: z.literal('tool_call'),
    tool: z.string(),
    target: z.string().optional(),
    ts: z.string(),
  }),
  z.object({
    role: z.literal('tool_result'),
    tool: z.string(),
    target: z.string().optional(),
    output: z.string(),
    isError: z.boolean(),
    ts: z.string(),
  }),
  z.object({
    role: z.literal('diff'),
    tool: z.enum(['edit_file', 'write_file']),
    filePath: z.string(),
    addedLines: z.number().int(),
    removedLines: z.number().int(),
    diff: z.string(),
    ts: z.string(),
  }),
])

export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>
export type TranscriptRole = TranscriptEntry['role']

/**
 * Short human-readable target for a tool call (path, command, or grep scope). Shared by the
 * live turn loop and transcript replay so a resumed `tool_call` reads exactly like a live one.
 */
export function describeToolTarget(tool: string, args: unknown): string {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  if (tool === 'grep_files') {
    return `${String(input.subPath ?? input.path ?? '.')} · /${String(input.pattern ?? '')}/`
  }
  if (typeof input.path === 'string') return input.path
  if (typeof input.command === 'string') return input.command
  if (typeof input.subagentId === 'string') return input.subagentId
  if (typeof input.skillId === 'string') return input.skillId
  return ''
}

/** Matches the inline `> tool \`x\` (...): ok` notice lines the turn loop used to stream. */
const TOOL_NOTICE_LINE = /^> tool `[^`\n]+`[^\n]*$/gm

/** Removes legacy inline tool notice lines from assistant text (tool calls are now entries). */
export function stripToolNoticeLines(text: string): string {
  return text.replace(TOOL_NOTICE_LINE, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Rebuilds the visible transcript from a session's event log. This is what resume shows, so a
 * resumed session lists the same user/assistant/tool entries, with the same timestamps, that
 * were shown live. Thinking text is not persisted, so it can't be replayed.
 *
 * Turns whose user message satisfies `skipTurn` (e.g. control-only slash commands) are omitted.
 */
export function transcriptFromEvents(
  events: readonly SessionEvent[],
  opts: { skipTurn?: (userText: string) => boolean } = {},
): TranscriptEntry[] {
  const skipped = new Set<number>()
  if (opts.skipTurn) {
    for (const ev of events) {
      if (ev.type === 'user_message' && opts.skipTurn(ev.text)) skipped.add(ev.turn)
    }
  }
  const out: TranscriptEntry[] = []
  for (const ev of events) {
    if ('turn' in ev && skipped.has(ev.turn)) continue
    switch (ev.type) {
      case 'user_message':
        out.push({
          role: 'user',
          text: formatUserMessageDisplay(ev.text, ev.attachments),
          ts: ev.ts,
        })
        break
      case 'assistant_message': {
        // A reply's stamp is when the turn began answering: the earliest assistant-side event
        // of the turn if one was recorded, otherwise when the reply was persisted.
        const text = stripToolNoticeLines(ev.text)
        if (text) out.push({ role: 'assistant', text, ts: ev.startedAt ?? ev.ts })
        break
      }
      case 'tool_call':
        out.push({
          role: 'tool_call',
          tool: ev.tool,
          target: describeToolTarget(ev.tool, ev.args) || undefined,
          ts: ev.ts,
        })
        break
      case 'tool_result':
        if (ev.ok && (ev.tool === 'edit_file' || ev.tool === 'write_file')) break
        out.push({
          role: 'tool_result',
          tool: ev.tool,
          output: ev.output,
          isError: !ev.ok,
          ts: ev.ts,
        })
        break
      default:
        break
    }
  }
  return out
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * Local wall-clock `HH:MM:SS` for an ISO-8601 timestamp, or `null` if it can't be parsed
 * (so callers render no stamp rather than `[NaN:NaN:NaN]`). Used by the TUI and /export so
 * both show the same clock.
 */
export function formatClockTime(iso: string | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return null
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** Heading label for an entry, e.g. `Tool call: \`read_file\` (src/app.ts)`. */
function entryHeading(entry: TranscriptEntry): string {
  switch (entry.role) {
    case 'user':
      return 'User'
    case 'assistant':
      return 'Assistant'
    case 'thinking':
      return 'Thinking'
    case 'system':
      return 'System'
    case 'error':
      return 'Error'
    case 'tool_call':
      return `Tool call: \`${entry.tool}\`${entry.target ? ` (${entry.target})` : ''}`
    case 'tool_result':
      return `Tool result: \`${entry.tool}\` (${entry.isError ? 'error' : 'ok'})`
    case 'diff':
      return `${entry.tool}: ${entry.filePath} (+${entry.addedLines} -${entry.removedLines})`
  }
}

/**
 * Renders transcript entries as Markdown for /export. Each heading carries the same local
 * `[HH:MM:SS]` stamp the TUI shows; the document header records the full export time and
 * timezone so the stamps can be placed on a date.
 */
export function formatTranscriptMarkdown(
  entries: readonly TranscriptEntry[],
  meta: { sessionId: string; repoRoot: string; turnCount: number; exportedAt: Date },
): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const lines: string[] = [
    `# Kreeya Session ${meta.sessionId}`,
    '',
    `- **Repository:** \`${meta.repoRoot}\``,
    `- **Turns:** ${meta.turnCount}`,
    `- **Exported:** ${meta.exportedAt.toISOString()}`,
    `- **Timestamps:** local time (${tz})`,
    '',
    '---',
    '',
  ]
  for (const entry of entries) {
    const clock = formatClockTime(entry.ts)
    const stamp = clock ? `[${clock}] ` : ''
    const level = entry.role === 'user' || entry.role === 'assistant' ? '##' : '###'
    lines.push(`${level} ${stamp}${entryHeading(entry)}`, '')
    if (entry.role === 'tool_result') {
      const lang = /^---\s+a\//m.test(entry.output) && /^\+\+\+\s+b\//m.test(entry.output) ? 'diff' : ''
      lines.push(`\`\`\`${lang}`, entry.output, '```', '')
    } else if (entry.role === 'diff') {
      lines.push('```diff', entry.diff, '```', '')
    } else if ('text' in entry) {
      lines.push(entry.text, '')
    }
  }
  return lines.join('\n')
}
