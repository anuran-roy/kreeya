import { z } from 'zod'
import { KreeyaConfig } from '@kreeya/protocol'

export type ConfigDiffSignal =
  | { level: 'none' }
  | { level: 'info'; reason: string }
  | { level: 'drain'; reason: string; graceMs: number }
  | { level: 'critical'; reason: string; killInFlight: boolean }

// Deep-partial overlay schema with NO defaults, so omitted child fields inherit parent values
const PartialSecurityOverlaySchema = z
  .object({
    allowDomains: z.array(z.string()).optional(),
    allowRead: z.array(z.string()).optional(),
    allowedPlugins: z.array(z.string()).optional(),
    hardDeny: z.array(z.string()).optional(),
    askCheckpoints: z.array(z.string()).optional(),
    blockedPaths: z.array(z.string()).optional(),
    timeoutMs: z.number().int().positive().optional(),
    memoryLimitMb: z.number().int().positive().optional(),
    maxOutputBytes: z.number().int().positive().optional(),
    maxConsecutiveBlocks: z.number().int().positive().optional(),
    maxSessionBlocks: z.number().int().positive().optional(),
    maxSubagentDepth: z.number().int().min(0).optional(),
    maxConcurrentSubagents: z.number().int().positive().optional(),
    maxProjectInstructionBytes: z.number().int().positive().optional(),
    maxReviewRounds: z.number().int().positive().optional(),
  })
  .optional()

const PartialConfigOverlaySchema = z.object({
  security: PartialSecurityOverlaySchema,
  preferences: z
    .object({
      model: z.string().optional(),
      temperature: z.number().min(0).max(2).optional(),
      drainGraceMs: z.number().int().positive().optional(),
      allowGlobalClaudeMdFallback: z.boolean().optional(),
    })
    .optional(),
  rootServices: z
    .object({
      classifierSocket: z.string().optional(),
      classifierMode: z.enum(['off', 'shadow', 'enforce']).optional(),
      mcpServers: z.record(z.string(), z.unknown()).optional(),
      plugins: z.array(z.string()).optional(),
    })
    .optional(),
})

function intersectStrict(parent: string[], child?: string[]): string[] {
  if (!child) return [...parent]
  const parentSet = new Set(parent)
  for (const item of child) {
    if (!parentSet.has(item)) {
      throw new Error(`Non-monotonic allowlist escalation rejected: "${item}"`)
    }
  }
  return [...new Set(child)]
}

function union(parent: string[], child?: string[]): string[] {
  return [...new Set([...parent, ...(child ?? [])])]
}

export function stripUntrustedRepoFields(raw: Record<string, unknown>): Record<string, unknown> {
  // Untrusted repositories cannot alter rootServices, plugins, MCP, or classifier sockets
  const { rootServices: _ignored, ...safe } = raw
  return safe
}

export function mergeMonotonic(
  parent: KreeyaConfig,
  rawChild: Record<string, unknown>,
  isTrustedRepo: boolean,
): KreeyaConfig {
  const sanitized = isTrustedRepo ? rawChild : stripUntrustedRepoFields(rawChild)
  const parsed = PartialConfigOverlaySchema.parse(sanitized)
  const pSec = parent.security
  const cSec = parsed.security

  return {
    security: {
      allowDomains: intersectStrict(pSec.allowDomains, cSec?.allowDomains),
      allowRead: intersectStrict(pSec.allowRead, cSec?.allowRead),
      allowedPlugins: intersectStrict(pSec.allowedPlugins, cSec?.allowedPlugins),
      hardDeny: union(pSec.hardDeny, cSec?.hardDeny),
      askCheckpoints: union(pSec.askCheckpoints, cSec?.askCheckpoints),
      blockedPaths: union(pSec.blockedPaths, cSec?.blockedPaths),
      timeoutMs: Math.min(pSec.timeoutMs, cSec?.timeoutMs ?? pSec.timeoutMs),
      memoryLimitMb: Math.min(pSec.memoryLimitMb, cSec?.memoryLimitMb ?? pSec.memoryLimitMb),
      maxOutputBytes: Math.min(pSec.maxOutputBytes, cSec?.maxOutputBytes ?? pSec.maxOutputBytes),
      maxConsecutiveBlocks: Math.min(
        pSec.maxConsecutiveBlocks,
        cSec?.maxConsecutiveBlocks ?? pSec.maxConsecutiveBlocks,
      ),
      maxSessionBlocks: Math.min(
        pSec.maxSessionBlocks,
        cSec?.maxSessionBlocks ?? pSec.maxSessionBlocks,
      ),
      maxSubagentDepth: Math.min(
        pSec.maxSubagentDepth,
        cSec?.maxSubagentDepth ?? pSec.maxSubagentDepth,
      ),
      maxConcurrentSubagents: Math.min(
        pSec.maxConcurrentSubagents,
        cSec?.maxConcurrentSubagents ?? pSec.maxConcurrentSubagents,
      ),
      maxProjectInstructionBytes: Math.min(
        pSec.maxProjectInstructionBytes,
        cSec?.maxProjectInstructionBytes ?? pSec.maxProjectInstructionBytes,
      ),
      maxReviewRounds: Math.min(
        pSec.maxReviewRounds,
        cSec?.maxReviewRounds ?? pSec.maxReviewRounds,
      ),
    },
    preferences: {
      ...parent.preferences,
      ...(parsed.preferences ?? {}),
    },
    rootServices: isTrustedRepo
      ? { ...parent.rootServices, ...(parsed.rootServices ?? {}) }
      : parent.rootServices,
  }
}

export function classifyConfigDiff(prev: KreeyaConfig, next: KreeyaConfig): ConfigDiffSignal {
  const revokedDomain = prev.security.allowDomains.some((d) => !next.security.allowDomains.includes(d))
  const revokedRead = prev.security.allowRead.some((p) => !next.security.allowRead.includes(p))
  const addedDeny = next.security.hardDeny.some((r) => !prev.security.hardDeny.includes(r))
  const addedCheckpoint = next.security.askCheckpoints.some(
    (r) => !prev.security.askCheckpoints.includes(r),
  )
  const addedBlockedPath = next.security.blockedPaths.some(
    (p) => !prev.security.blockedPaths.includes(p),
  )
  const revokedPlugin = prev.security.allowedPlugins.some(
    (p) => !next.security.allowedPlugins.includes(p),
  )
  const tightenedBudget =
    next.security.timeoutMs < prev.security.timeoutMs ||
    next.security.memoryLimitMb < prev.security.memoryLimitMb ||
    next.security.maxOutputBytes < prev.security.maxOutputBytes ||
    next.security.maxConsecutiveBlocks < prev.security.maxConsecutiveBlocks ||
    next.security.maxSessionBlocks < prev.security.maxSessionBlocks

  if (
    revokedDomain ||
    revokedRead ||
    addedDeny ||
    addedCheckpoint ||
    addedBlockedPath ||
    revokedPlugin ||
    tightenedBudget
  ) {
    return { level: 'critical', reason: 'security policy tightened', killInFlight: true }
  }

  if (JSON.stringify(prev.rootServices) !== JSON.stringify(next.rootServices)) {
    return {
      level: 'drain',
      reason: 'root services changed',
      graceMs: next.preferences.drainGraceMs,
    }
  }

  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    return { level: 'info', reason: 'preferences updated' }
  }

  return { level: 'none' }
}
