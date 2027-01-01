import { z } from 'zod'
import {
  KreeyaConfig,
  ThemeTokenOverridesSchema,
  UiPreferences,
  UiPreferencesSchema,
} from '@kreeya/protocol'

export type ConfigDiffSignal =
  | { level: 'none' }
  | { level: 'info'; reason: string; uiChanged?: boolean }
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
    fleetTimeoutMs: z.number().int().positive().optional(),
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

// Derived from UiPreferencesSchema so a new UI preference can never be silently stripped from
// repo overlays (this list used to be hand-copied and drifted: showTimestamps was dropped).
// `.partial()` keeps each field's validation but removes defaults, so omitted fields inherit.
const PartialUiOverlaySchema = UiPreferencesSchema.omit({ themeOverrides: true })
  .partial()
  .extend({ themeOverrides: ThemeTokenOverridesSchema.optional() })
  .optional()

const PartialWebSearchOverlaySchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: z.enum(['native', 'brave', 'tavily', 'exa', 'searxng']).optional(),
    maxResults: z.number().int().positive().optional(),
    maxTotalChars: z.number().int().positive().optional(),
    searxngBaseUrl: z.string().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .optional()

const PartialBrowseOverlaySchema = z
  .object({
    enabled: z.boolean().optional(),
    // Parsed so an overlay that sets it is not silently dropped, but mergeMonotonic always
    // keeps the parent's backend: switching drivers (e.g. to the future `extension` backend,
    // which would drive the user's signed-in browser) is a host-level decision, never a
    // repo-overlay one.
    backend: z.enum(['playwright', 'cloakbrowser', 'extension']).optional(),
    allowedSites: z.array(z.string()).optional(),
    maxPageChars: z.number().int().positive().optional(),
    maxTotalChars: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .optional()

const PartialConfigOverlaySchema = z.object({
  security: PartialSecurityOverlaySchema,
  preferences: z
    .object({
      model: z.string().optional(),
      modelAliases: z.record(z.string(), z.string()).optional(),
      temperature: z.number().min(0).max(2).optional(),
      thinkingLevel: z.enum(['off', 'low', 'medium', 'high']).optional(),
      maxToolCalls: z
        .number()
        .int()
        .refine((n) => n === -1 || n >= 1, 'maxToolCalls must be -1 (unlimited) or >= 1')
        .optional(),
      drainGraceMs: z.number().int().positive().optional(),
      allowGlobalClaudeMdFallback: z.boolean().optional(),
      ui: PartialUiOverlaySchema,
    })
    .optional(),
  rootServices: z
    .object({
      classifierSocket: z.string().optional(),
      classifierMode: z.enum(['off', 'shadow', 'enforce']).optional(),
      providers: z.record(z.string(), z.unknown()).optional(),
      mcpServers: z.record(z.string(), z.unknown()).optional(),
      plugins: z.array(z.string()).optional(),
    })
    .optional(),
  tools: z
    .object({
      webSearch: PartialWebSearchOverlaySchema,
      browse: PartialBrowseOverlaySchema,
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

export function stripUntrustedUiPreferences(raw: Record<string, unknown>): Record<string, unknown> {
  const { preferences, ...rest } = raw
  if (preferences && typeof preferences === 'object' && !Array.isArray(preferences)) {
    const { ui: _ignoredUi, ...safePrefs } = preferences as Record<string, unknown>
    return { ...rest, preferences: safePrefs }
  }
  return raw
}

export function stripUntrustedRepoFields(raw: Record<string, unknown>): Record<string, unknown> {
  // Untrusted repositories cannot alter rootServices (providers, plugins, MCP, classifier),
  // cannot alter tools (network egress policy), and cannot alter preferences.ui
  // (anti-spoofing guard for themes/approval modals)
  const { rootServices: _ignored, tools: _ignoredTools, ...withoutRoot } = raw
  return stripUntrustedUiPreferences(withoutRoot)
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
      fleetTimeoutMs: Math.min(
        pSec.fleetTimeoutMs,
        cSec?.fleetTimeoutMs ?? pSec.fleetTimeoutMs,
      ),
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
      modelAliases: {
        ...parent.preferences.modelAliases,
        ...(parsed.preferences?.modelAliases ?? {}),
      },
      ui: mergeUiPreferences(parent.preferences.ui, parsed.preferences?.ui),
    },
    rootServices: isTrustedRepo
      ? {
          ...parent.rootServices,
          ...(parsed.rootServices ?? {}),
          providers: {
            ...parent.rootServices.providers,
            ...(parsed.rootServices?.providers ?? {}),
          },
          mcpServers: {
            ...parent.rootServices.mcpServers,
            ...(parsed.rootServices?.mcpServers ?? {}),
          },
        }
      : parent.rootServices,
    tools: {
      webSearch: {
        ...parent.tools.webSearch,
        ...(parsed.tools?.webSearch ?? {}),
        // enabled may only go true -> false in a child overlay
        enabled: parent.tools.webSearch.enabled && (parsed.tools?.webSearch?.enabled ?? true),
        maxResults: Math.min(
          parent.tools.webSearch.maxResults,
          parsed.tools?.webSearch?.maxResults ?? parent.tools.webSearch.maxResults,
        ),
        maxTotalChars: Math.min(
          parent.tools.webSearch.maxTotalChars,
          parsed.tools?.webSearch?.maxTotalChars ?? parent.tools.webSearch.maxTotalChars,
        ),
        timeoutMs: Math.min(
          parent.tools.webSearch.timeoutMs,
          parsed.tools?.webSearch?.timeoutMs ?? parent.tools.webSearch.timeoutMs,
        ),
      },
      browse: {
        ...parent.tools.browse,
        ...(parsed.tools?.browse ?? {}),
        // enabled may only go true -> false in a child overlay
        enabled: parent.tools.browse.enabled && (parsed.tools?.browse?.enabled ?? true),
        // The driver is host-level: a child overlay can never switch backends.
        backend: parent.tools.browse.backend,
        allowedSites: intersectStrict(
          parent.tools.browse.allowedSites,
          parsed.tools?.browse?.allowedSites,
        ),
        maxPageChars: Math.min(
          parent.tools.browse.maxPageChars,
          parsed.tools?.browse?.maxPageChars ?? parent.tools.browse.maxPageChars,
        ),
        maxTotalChars: Math.min(
          parent.tools.browse.maxTotalChars,
          parsed.tools?.browse?.maxTotalChars ?? parent.tools.browse.maxTotalChars,
        ),
        timeoutMs: Math.min(
          parent.tools.browse.timeoutMs,
          parsed.tools?.browse?.timeoutMs ?? parent.tools.browse.timeoutMs,
        ),
      },
    },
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
    next.security.fleetTimeoutMs < prev.security.fleetTimeoutMs ||
    next.security.memoryLimitMb < prev.security.memoryLimitMb ||
    next.security.maxOutputBytes < prev.security.maxOutputBytes ||
    next.security.maxConsecutiveBlocks < prev.security.maxConsecutiveBlocks ||
    next.security.maxSessionBlocks < prev.security.maxSessionBlocks ||
    next.security.maxSubagentDepth < prev.security.maxSubagentDepth ||
    next.security.maxConcurrentSubagents < prev.security.maxConcurrentSubagents ||
    next.security.maxProjectInstructionBytes < prev.security.maxProjectInstructionBytes ||
    next.security.maxReviewRounds < prev.security.maxReviewRounds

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

  const toolsTightened =
    (prev.tools.webSearch.enabled && !next.tools.webSearch.enabled) ||
    (prev.tools.browse.enabled && !next.tools.browse.enabled) ||
    prev.tools.browse.allowedSites.some((s) => !next.tools.browse.allowedSites.includes(s))
  if (toolsTightened) {
    return { level: 'critical', reason: 'network tool policy tightened', killInFlight: true }
  }

  if (JSON.stringify(prev.rootServices) !== JSON.stringify(next.rootServices)) {
    return {
      level: 'drain',
      reason: 'root services changed',
      graceMs: next.preferences.drainGraceMs,
    }
  }

  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    const uiChanged = JSON.stringify(prev.preferences.ui) !== JSON.stringify(next.preferences.ui)
    const toolsChanged = JSON.stringify(prev.tools) !== JSON.stringify(next.tools)
    return {
      level: 'info',
      reason: uiChanged
        ? 'ui preferences updated'
        : toolsChanged
          ? 'tools updated'
          : 'preferences updated',
      uiChanged,
    }
  }

  return { level: 'none' }
}
