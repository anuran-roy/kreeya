import { z } from 'zod'
import { WebToolsConfigSchema } from './web-tools'
import type { UserMessageImageRef } from './attachments'

/** Canonical URL written into `$schema` in every Kreeya `config.json`. */
export const CONFIG_SCHEMA_URL =
  'https://raw.githubusercontent.com/anuran-roy/kreeya/main/schema/config.schema.json'

export const DEFAULT_PACKAGE_REGISTRY_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
] as const

export const SecurityPolicySchema = z.object({
  allowDomains: z.array(z.string()).default([...DEFAULT_PACKAGE_REGISTRY_DOMAINS]),
  allowRead: z.array(z.string()).default([]),
  allowedPlugins: z.array(z.string()).default([]),
  hardDeny: z.array(z.string()).default([]),
  askCheckpoints: z.array(z.string()).default([]),
  blockedPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg', '~/.kreeya']),
  timeoutMs: z.number().int().positive().default(60_000),
  memoryLimitMb: z.number().int().positive().default(2048),
  maxOutputBytes: z.number().int().positive().default(128 * 1024),
  maxConsecutiveBlocks: z.number().int().positive().default(3),
  maxSessionBlocks: z.number().int().positive().default(20),
  maxSubagentDepth: z.number().int().min(0).default(1),
  maxConcurrentSubagents: z.number().int().positive().default(3),
  maxProjectInstructionBytes: z.number().int().positive().default(64 * 1024),
  maxReviewRounds: z.number().int().positive().default(3),
})

export type SecurityPolicy = z.infer<typeof SecurityPolicySchema>

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Must be #RRGGBB hex')

export const ThemeTokenOverridesSchema = z
  .object({
    accent: HexColorSchema.optional(),
    border: HexColorSchema.optional(),
    bg: HexColorSchema.optional(),
    text: HexColorSchema.optional(),
    textMuted: HexColorSchema.optional(),
    // Security-critical slots (danger, warning, approval borders) are intentionally excluded
  })
  .strict()

export const UiPreferencesSchema = z.object({
  theme: z.string().min(1).default('kreeya-dark'),
  themeOverrides: ThemeTokenOverridesSchema.default({}),
  compactMode: z.boolean().default(false),
  showThinking: z.boolean().default(true),
  showTokenCounter: z.boolean().default(true),
  /** Show a local-time `[HH:MM:SS]` stamp on every transcript entry (turn, reply, tool call). */
  showTimestamps: z.boolean().default(true),
  historyScope: z.enum(['session', 'repo', 'global']).default('repo'),
})

export type ThemeTokenOverrides = z.infer<typeof ThemeTokenOverridesSchema>
export type UiPreferences = z.infer<typeof UiPreferencesSchema>

export const KreeyaConfigSchema = z.object({
  security: SecurityPolicySchema.default({}),
  preferences: z
    .object({
      model: z.string().default('default'),
      modelAliases: z.record(z.string(), z.string()).default({}),
      temperature: z.number().min(0).max(2).default(0.2),
      thinkingLevel: z.enum(['off', 'low', 'medium', 'high']).default('off'),
      maxToolCalls: z
        .number()
        .int()
        .refine((n) => n === -1 || n >= 1, 'maxToolCalls must be -1 (unlimited) or >= 1')
        .default(200),
      drainGraceMs: z.number().int().positive().default(15_000),
      allowGlobalClaudeMdFallback: z.boolean().default(false),
      ui: UiPreferencesSchema.default({}),
    })
    .default({}),
  rootServices: z
    .object({
      classifierSocket: z.string().default('~/.kreeya/run/classifier.sock'),
      classifierMode: z.enum(['off', 'shadow', 'enforce']).default('enforce'),
      providers: z.record(z.string(), z.unknown()).default({}),
      mcpServers: z.record(z.string(), z.unknown()).default({}),
      plugins: z.array(z.string()).default([]),
    })
    .default({}),
  tools: WebToolsConfigSchema.default({}),
})

export type KreeyaConfig = z.infer<typeof KreeyaConfigSchema>

export type SkillSource =
  | 'host-global'
  | 'repo-locked'
  | 'repo-committed'
  | 'worktree-untracked'

export const SkillSourceSchema = z.enum([
  'host-global',
  'repo-locked',
  'repo-committed',
  'worktree-untracked',
])

export const ApprovedSkillPinSchema = z.object({
  id: z.string(),
  canonicalDir: z.string(),
  sha256: z.string(),
  source: SkillSourceSchema,
  approvedAtTurn: z.number().int().min(0),
  description: z.string().optional(),
  extraFileCount: z.number().int().min(0).optional(),
})

export type ApprovedSkillPin = z.infer<typeof ApprovedSkillPinSchema>

export const ReviewFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(['blocker', 'major', 'nit']),
  file: z.string(),
  line: z.number().int().min(0),
  issue: z.string(),
  reproOrEvidence: z.string(),
})

export const ReviewVerdictSchema = z.object({
  verdict: z.enum(['approve', 'request_changes']),
  findings: z.array(ReviewFindingSchema),
  summary: z.string(),
})

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

/**
 * Best-effort token/cost usage for a fleet member. Internal Kreeya members report exact usage
 * from their child session; external agents report it when their CLI emits JSON/text usage,
 * otherwise `reportedBy: 'unavailable'`.
 */
export const FleetUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  reportedBy: z.enum(['agent-json', 'agent-text', 'internal', 'unavailable']),
})

export type FleetUsage = z.infer<typeof FleetUsageSchema>

export const SessionStateSchema = z.object({
  sessionId: z.string(),
  name: z.string().optional(),
  branch: z.string().optional(),
  baseBranch: z.string().optional(),
  trustedCommit: z.string().optional(),
  parentSessionId: z.string().nullable(),
  rootSessionId: z.string(),
  depth: z.number().int().min(0),
  mode: z.enum(['root', 'readonly', 'isolated-write']),
  role: z.enum(['coordinator', 'coder', 'reviewer']).optional(),
  repoRoot: z.string(),
  worktreePath: z.string(),
  scratchPath: z.string(),
  configGeneration: z.number().int().min(0),
  configHash: z.string(),
  turnCount: z.number().int().min(0),
  breaker: z.object({
    consecutiveBlocks: z.number().int().min(0),
    sessionBlocks: z.number().int().min(0),
  }),
  approvedSkills: z.array(ApprovedSkillPinSchema),
  /**
   * Skill dirs whose on-disk contents differed from git when this session's worktree was last
   * provisioned. They were moved here (not deleted) so they stay out of sandboxed shells.
   * Reset on every provisioning, so it only ever describes the latest start/resume.
   */
  skillDirBackups: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
  /** Warnings for uncommitted host files that were skipped when provisioning this session's worktree. */
  uncommittedCopyWarnings: z.array(z.string()).optional(),
  status: z.enum(['idle', 'running', 'draining', 'interrupted', 'closed']),
  updatedAt: z.string(),
})

export type SessionState = z.infer<typeof SessionStateSchema>

export type SessionEvent =
  | { type: 'turn_start'; turn: number; generation: number; ts: string }
  | {
      type: 'user_message'
      turn: number
      text: string
      /** Images attached to this prompt; bytes live under `<sessionDir>/attachments/<sha256>`. */
      attachments?: UserMessageImageRef[]
      ts: string
    }
  | {
      type: 'assistant_thinking'
      turn: number
      provider: string
      model?: string
      text: string
      opaqueSignature?: string
      reasoningDetails?: unknown[]
      ts: string
    }
  | {
      type: 'assistant_message'
      turn: number
      text: string
      provider?: string
      model?: string
      /** When the reply was persisted (turn end). */
      ts: string
      /** When the first assistant text delta streamed, so resume stamps match the live view. */
      startedAt?: string
    }
  | {
      type: 'tool_call'
      turn: number
      callId?: string
      tool: string
      args: unknown
      provider?: string
      model?: string
      thoughtSignature?: string
      ts: string
    }
  | {
      type: 'tool_result'
      turn: number
      callId?: string
      tool: string
      ok: boolean
      output: string
      ts: string
    }
  | {
      type: 'classifier_verdict'
      command: string
      risk: 'low' | 'high'
      category?: string
      confidence?: number
      reason: string
      latencyMs?: number
      modelId?: string
      ts: string
    }
  | {
      type: 'subagent_spawn'
      childId: string
      mode: 'readonly' | 'isolated-write'
      role?: 'coder' | 'reviewer'
      task: string
      baseSha?: string
      /** True when this subagent is a `/fleet` member (a Kreeya instance with its own model). */
      fleet?: boolean
      model?: string
      ts: string
    }
  | {
      type: 'subagent_complete'
      childId: string
      ok: boolean
      summary: string
      patchRef?: string
      usage?: FleetUsage
      failed?: boolean
      ts: string
    }
  | {
      type: 'subagent_merged'
      childId: string
      appliedFiles: string[]
      ts: string
    }
  | {
      type: 'review_verdict'
      round: number
      headSha: string
      verdict: 'approve' | 'request_changes'
      findingCount: number
      ts: string
    }
  | { type: 'skill_enabled'; id: string; sha256: string; source: SkillSource; turn: number; ts: string }
  | { type: 'skill_revoked'; id: string; reason: string; ts: string }
  | {
      type: 'instruction_updated'
      logicalPath: string
      sha256: string
      trust: 'host-global' | 'repo-untrusted'
      ts: string
    }
  | { type: 'model_switched'; from: string; to: string; ts: string }
  | { type: 'compaction_created'; summary: string; compactedCount: number; ts: string }
  | {
      type: 'approval_decision'
      approvalId: string
      tool: string
      command: string
      decision: 'allow-once' | 'allow-session' | 'deny-once'
      ts: string
    }
  | {
      type: 'usage_recorded'
      turn: number
      model: string
      inputTokens: number
      outputTokens: number
      cachedTokens: number
      reasoningTokens: number
      costUsd: number
      /** Set when the spend came from a `/btw` side question rather than a main turn. */
      source?: 'btw'
      ts: string
    }
  | {
      type: 'btw_exchange'
      question: string
      answer: string
      ts: string
    }
  | { type: 'checkpoint_created'; turn: number; ref: string; sha: string; ts: string }
  | { type: 'turn_interrupted'; turn: number; reason: string; killedPid?: number; ts: string }
