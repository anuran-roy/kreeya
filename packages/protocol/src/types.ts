import { z } from 'zod'

export const SecurityPolicySchema = z.object({
  allowDomains: z.array(z.string()).default([]),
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

export const KreeyaConfigSchema = z.object({
  security: SecurityPolicySchema.default({}),
  preferences: z
    .object({
      model: z.string().default('default'),
      temperature: z.number().min(0).max(2).default(0.2),
      drainGraceMs: z.number().int().positive().default(15_000),
      allowGlobalClaudeMdFallback: z.boolean().default(false),
    })
    .default({}),
  rootServices: z
    .object({
      classifierSocket: z.string().default('~/.kreeya/run/classifier.sock'),
      classifierMode: z.enum(['off', 'shadow', 'enforce']).default('enforce'),
      mcpServers: z.record(z.string(), z.unknown()).default({}),
      plugins: z.array(z.string()).default([]),
    })
    .default({}),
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

export const SessionStateSchema = z.object({
  sessionId: z.string(),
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
  status: z.enum(['idle', 'running', 'draining', 'interrupted', 'closed']),
  updatedAt: z.string(),
})

export type SessionState = z.infer<typeof SessionStateSchema>

export type SessionEvent =
  | { type: 'turn_start'; turn: number; generation: number; ts: string }
  | { type: 'user_message'; turn: number; text: string; ts: string }
  | { type: 'assistant_message'; turn: number; text: string; ts: string }
  | { type: 'tool_call'; turn: number; tool: string; args: unknown; ts: string }
  | { type: 'tool_result'; turn: number; tool: string; ok: boolean; output: string; ts: string }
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
      ts: string
    }
  | {
      type: 'subagent_complete'
      childId: string
      ok: boolean
      summary: string
      patchRef?: string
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
  | { type: 'turn_interrupted'; turn: number; reason: string; killedPid?: number; ts: string }
