import type { FleetUsage } from '@kreeya/protocol'

export const FLEET_USAGE = [
  'Usage:',
  '  /fleet <task>                         Ask which Kreeya models to use and run the task in parallel',
  '  /fleet --models m1,m2 <task>          Skip the model prompt',
  '  /fleet models                         List available Kreeya models',
  '  /fleet compare                        Compare fleet results (files, diff stat, usage)',
  '  /fleet diff <session-id|model>        Show a fleet member\'s diff',
  '  /fleet merge <session-id|model> [--cleanup]   Merge a member\'s changes into this session worktree',
  '  /fleet cleanup [<session-id|model>] [--force] Clean up fleet worktrees',
].join('\n')

export interface FleetComparison {
  sessionId: string
  model: string
  status: string
  task: string
  worktreePath: string
  changedFiles: string[]
  untrackedFiles: string[]
  diffStat: string
  comparisonError?: string
  usage?: FleetUsage
  changesApplied: boolean
  worktreeCleaned: boolean
}

export interface FleetMemberRef {
  sessionId: string
  model?: string
}

export function parseFleetStartArgs(rawArgs: string): {
  task: string
  models?: string[]
} {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  const rest: string[] = []
  let models: string[] | undefined

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === '--models' || tok === '--model') {
      const val = tokens[++i]
      if (val) models = parseModelList(val)
      continue
    }
    if (tok.startsWith('--models=')) {
      models = parseModelList(tok.slice('--models='.length))
      continue
    }
    rest.push(tok)
  }

  return { task: rest.join(' ').trim(), models }
}

function parseModelList(raw: string): string[] {
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))]
}

export function formatFleetModels(models: string[], currentModel?: string): string {
  if (models.length === 0) {
    return 'No Kreeya models are registered. Configure a provider with /login or /models first.'
  }
  const lines = ['Available Kreeya models:']
  for (const model of models) {
    lines.push(`  ${model === currentModel ? '●' : ' '} ${model}${model === currentModel ? ' (current)' : ''}`)
  }
  lines.push('', 'Use /fleet --models <m1,m2> <task> to skip the model prompt.')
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
      `${m.model} · ${m.sessionId} [${m.status}]${m.changesApplied ? ' (merged)' : ''}`,
    )
    if (m.comparisonError) {
      lines.push(`  comparison error: ${m.comparisonError}`)
    } else {
      lines.push(`  files: ${files.length > 0 ? files.join(', ') : '(none)'}`)
      if (m.diffStat) lines.push(`  diff: ${m.diffStat.replace(/\n/g, ' ')}`)
    }
    lines.push(`  ${formatUsage(m.usage)}`)
    lines.push(
      m.worktreeCleaned ? '  worktree: cleaned up' : `  worktree: ${m.worktreePath}`,
    )
  }
  lines.push('', 'Merge a member with /fleet merge <session-id|model>.')
  return lines.join('\n')
}

export function resolveFleetMemberRef<T extends FleetMemberRef>(
  ref: string,
  members: readonly T[],
): T {
  const trimmed = ref.trim()
  if (!trimmed) throw new Error('Specify a fleet member session id or model.')
  const byId = members.find((m) => m.sessionId === trimmed)
  if (byId) return byId
  const byModel = members.filter((m) => m.model === trimmed)
  if (byModel.length === 1) return byModel[0]
  if (byModel.length === 0) throw new Error(`Unknown fleet member: ${trimmed}`)
  throw new Error(
    `Multiple fleet members for model "${trimmed}": ${byModel.map((m) => m.sessionId).join(', ')}. Use the session id.`,
  )
}

export function buildFleetPrompt(opts: {
  task: string
  model: string
  worktreePath: string
  baseBranch?: string
  baseSha?: string
}): string {
  return [
    `You are one member of a Kreeya fleet working in parallel on the same task with a different model (${opts.model}).`,
    `Your sandboxed git worktree is at: ${opts.worktreePath}`,
    opts.baseBranch ? `Your worktree is based on branch: ${opts.baseBranch}` : '',
    opts.baseSha ? `Base commit: ${opts.baseSha}` : '',
    '',
    'IMPORTANT: You are working inside an isolated sandboxed worktree. Only read and write files inside that worktree. Do not attempt to access the host repository or files outside it. Leave your changes uncommitted in the worktree; Kreeya captures the diff. Your changes will be compared with the other fleet members and merged only if selected.',
    '',
    'Task:',
    opts.task,
    '',
    'When you are done, summarize the files you changed and any tests or checks you ran.',
  ]
    .filter(Boolean)
    .join('\n')
}
