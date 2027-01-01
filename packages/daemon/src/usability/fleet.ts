import type { DetectedFleetAgent } from '@kreeya/fleet'
import type { FleetUsage } from '@kreeya/protocol'

export const FLEET_USAGE = [
  'Usage:',
  '  /fleet <task>                         Detect agents, ask which agents/models to use, and run the task in parallel',
  '  /fleet --agents a,b --models a=m,b=m <task>   Skip the selection prompts',
  '  /fleet detect                         Show detected agents and their models',
  '  /fleet models [agent]                 Show models for detected agents',
  '  /fleet compare                        Compare fleet results (files, diff stat, usage)',
  '  /fleet diff <session-id|agent>        Show a fleet member\'s diff',
  '  /fleet merge <session-id|agent> [--cleanup]   Merge a member\'s changes into this session worktree',
  '  /fleet cleanup [<session-id|agent>] [--force] Clean up fleet worktrees',
].join('\n')

export interface FleetComparison {
  sessionId: string
  agent: string
  model: string
  status: string
  task: string
  worktreePath: string
  changedFiles: string[]
  untrackedFiles: string[]
  diffStat: string
  usage?: FleetUsage
  changesApplied: boolean
  worktreeCleaned: boolean
}

export interface FleetMemberRef {
  sessionId: string
  agent?: string
}

export function parseFleetStartArgs(rawArgs: string): {
  task: string
  agentIds?: string[]
  models?: Record<string, string>
} {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  const rest: string[] = []
  let agentIds: string[] | undefined
  let models: Record<string, string> | undefined

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === '--agents' || tok === '--agent') {
      const val = tokens[++i]
      if (val) agentIds = val.split(',').map((s) => s.trim()).filter(Boolean)
      continue
    }
    if (tok.startsWith('--agents=')) {
      agentIds = tok
        .slice('--agents='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      continue
    }
    if (tok === '--models' || tok === '--model') {
      const val = tokens[++i]
      if (val) models = parseModelMap(val)
      continue
    }
    if (tok.startsWith('--models=')) {
      models = parseModelMap(tok.slice('--models='.length))
      continue
    }
    rest.push(tok)
  }

  return { task: rest.join(' ').trim(), agentIds, models }
}

function parseModelMap(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const agent = part.slice(0, idx).trim()
    const model = part.slice(idx + 1).trim()
    if (agent && model) out[agent] = model
  }
  return out
}

export function formatDetectedAgents(agents: DetectedFleetAgent[], filter?: string): string {
  const needle = filter?.trim().toLowerCase()
  const list = needle
    ? agents.filter((a) => a.id.toLowerCase() === needle || a.label.toLowerCase() === needle)
    : agents
  if (list.length === 0) {
    return needle ? `No fleet agent matches "${filter}".` : 'No supported fleet agents found.'
  }
  const lines = ['Fleet agents:']
  for (const a of list) {
    if (!a.installed) {
      lines.push(`  ✗ ${a.id} — ${a.label} (not installed)`)
      continue
    }
    const where = a.binaryPath ? ` (${a.binaryPath})` : a.id === 'kreeya' ? ' (built-in)' : ''
    const version = a.version ? ` v${a.version}` : ''
    const models = a.models.slice(0, 12)
    const more = a.models.length > models.length ? `, +${a.models.length - models.length} more` : ''
    const source =
      a.modelsSource === 'fallback' ? ' [fallback]' : a.modelsSource === 'command' ? ' [live]' : ''
    lines.push(`  ✓ ${a.id} — ${a.label}${where}${version}`)
    lines.push(`      models${source}: ${models.join(', ') || '(none)'}${more}`)
    if (a.modelsError) lines.push(`      model probe failed: ${a.modelsError}`)
  }
  return lines.join('\n')
}

function formatUsage(usage: FleetUsage | undefined): string {
  if (!usage || usage.reportedBy === 'unavailable') return 'usage: not reported'
  const parts: string[] = []
  if (usage.inputTokens !== undefined) parts.push(`in=${usage.inputTokens}`)
  if (usage.outputTokens !== undefined) parts.push(`out=${usage.outputTokens}`)
  if (usage.cachedTokens !== undefined) parts.push(`cached=${usage.cachedTokens}`)
  if (usage.reasoningTokens !== undefined) parts.push(`reasoning=${usage.reasoningTokens}`)
  if (usage.costUsd !== undefined) parts.push(`cost=$${usage.costUsd.toFixed(4)}`)
  return `usage (${usage.reportedBy}): ${parts.join(' ') || 'reported'}`
}

export function formatFleetComparison(members: FleetComparison[]): string {
  if (members.length === 0) {
    return 'No fleet members in this session yet. Start one with /fleet <task>.'
  }
  const lines = [`Fleet comparison (${members.length} member${members.length === 1 ? '' : 's'}):`]
  for (const m of members) {
    const files = [...m.changedFiles, ...m.untrackedFiles]
    lines.push('')
    lines.push(
      `${m.agent} · ${m.model} · ${m.sessionId} [${m.status}]${m.changesApplied ? ' (merged)' : ''}`,
    )
    lines.push(`  files: ${files.length > 0 ? files.join(', ') : '(none)'}`)
    if (m.diffStat) lines.push(`  diff: ${m.diffStat.replace(/\n/g, ' ')}`)
    lines.push(`  ${formatUsage(m.usage)}`)
    lines.push(
      m.worktreeCleaned ? '  worktree: cleaned up' : `  worktree: ${m.worktreePath}`,
    )
  }
  lines.push('', 'Merge a member with /fleet merge <session-id|agent>.')
  return lines.join('\n')
}

export function resolveFleetMemberRef<T extends FleetMemberRef>(
  ref: string,
  members: readonly T[],
): T {
  const trimmed = ref.trim()
  if (!trimmed) throw new Error('Specify a fleet member session id or agent id.')
  const byId = members.find((m) => m.sessionId === trimmed)
  if (byId) return byId
  const byAgent = members.filter((m) => m.agent === trimmed)
  if (byAgent.length === 1) return byAgent[0]
  if (byAgent.length === 0) throw new Error(`Unknown fleet member: ${trimmed}`)
  throw new Error(
    `Multiple fleet members for agent "${trimmed}": ${byAgent.map((m) => m.sessionId).join(', ')}. Use the session id.`,
  )
}
