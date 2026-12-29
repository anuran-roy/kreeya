/**
 * Transcript timestamps.
 *
 * Every transcript entry (turn, assistant reply, thinking block, tool call, tool result,
 * diff, system notice, error) carries an ISO-8601 `ts`. These helpers turn that into the
 * short local-time `[HH:MM:SS]` prefix shown at the start of the entry, Claude-Code style.
 */

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * Formats an ISO-8601 string, epoch millis, or Date as local wall-clock `HH:MM:SS`.
 * Returns `null` for missing/unparseable input so callers can fall back to no prefix.
 */
export function formatClockTime(ts: string | number | Date | undefined | null): string | null {
  if (ts === undefined || ts === null) return null
  const date = ts instanceof Date ? ts : new Date(ts)
  const ms = date.getTime()
  if (!Number.isFinite(ms)) return null
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/**
 * Renders the `[HH:MM:SS] ` prefix for a transcript entry, or `''` when timestamps are
 * disabled or the value cannot be parsed (never throws, never renders `[NaN:NaN:NaN]`).
 */
export function formatTimestampPrefix(
  ts: string | number | Date | undefined | null,
  opts?: { enabled?: boolean },
): string {
  if (opts?.enabled === false) return ''
  const clock = formatClockTime(ts)
  return clock ? `[${clock}] ` : ''
}

/** Current time as an ISO-8601 string (single source of truth for entry timestamps). */
export function nowIso(): string {
  return new Date().toISOString()
}
