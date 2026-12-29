import { z } from 'zod'
import { ApprovedSkillPinSchema, ReviewVerdictSchema, SessionStateSchema, SkillSourceSchema } from './types'

export const PendingSkillSummarySchema = z.object({
  id: z.string(),
  canonicalDir: z.string(),
  sha256: z.string(),
  source: SkillSourceSchema,
  description: z.string(),
  extraFiles: z.array(z.string()).optional(),
  extraFileCount: z.number().int().min(0).optional(),
})

export type PendingSkillSummary = z.infer<typeof PendingSkillSummarySchema>

export const SavedSessionSummarySchema = z.object({
  sessionId: z.string(),
  name: z.string().optional(),
  repoRoot: z.string(),
  status: SessionStateSchema.shape.status,
  turnCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
  lastPrompt: z.string(),
  activeInDaemon: z.boolean(),
})

export type SavedSessionSummary = z.infer<typeof SavedSessionSummarySchema>

export const SubagentSummarySchema = z.object({
  sessionId: z.string(),
  parentSessionId: z.string(),
  rootSessionId: z.string(),
  depth: z.number().int().nonnegative(),
  mode: z.enum(['readonly', 'isolated-write']),
  role: z.enum(['coder', 'reviewer']).optional(),
  task: z.string(),
  status: z.enum(['running', 'completed', 'interrupted']),
  startedAt: z.string(),
  updatedAt: z.string(),
  outputPreview: z.string(),
})

export type SubagentSummary = z.infer<typeof SubagentSummarySchema>

export const IpcRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ping') }),
  z.object({
    op: z.literal('create_session'),
    repoRoot: z.string(),
    sessionId: z.string().optional(),
    branch: z.string().optional(),
    ephemeralTrust: z.boolean().optional(),
    autoApproveInSandbox: z.boolean().optional(),
  }),
  z.object({ op: z.literal('list_sessions') }),
  z.object({
    op: z.literal('list_saved_sessions'),
    repoRoot: z.string().optional(),
    limit: z.number().int().positive().default(50),
  }),
  z.object({ op: z.literal('get_session'), sessionId: z.string() }),
  z.object({
    op: z.literal('resume_session'),
    sessionId: z.string(),
    repoRoot: z.string().optional(),
  }),
  z.object({
    op: z.literal('send_prompt'),
    sessionId: z.string(),
    prompt: z.string(),
  }),
  z.object({
    op: z.literal('interrupt_turn'),
    sessionId: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    op: z.literal('list_subagents'),
    sessionId: z.string(),
  }),
  z.object({
    op: z.literal('get_subagent'),
    sessionId: z.string(),
    subagentId: z.string(),
  }),
  z.object({
    op: z.literal('interrupt_subagent'),
    sessionId: z.string(),
    subagentId: z.string(),
    reason: z.string().optional(),
  }),
  z.object({
    op: z.literal('cleanup_subagent'),
    sessionId: z.string(),
    subagentId: z.string(),
    force: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('run_shell'),
    sessionId: z.string(),
    command: z.string(),
    intentSummary: z.string().default('user shell command'),
    approvedByUser: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('list_skills'),
    sessionId: z.string(),
    refresh: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('list_files'),
    sessionId: z.string(),
    pattern: z.string().default('**/*'),
  }),
  z.object({
    op: z.literal('enable_skill'),
    sessionId: z.string(),
    skillId: z.string(),
    expectedSha256: z.string(),
  }),
  z.object({
    op: z.literal('run_cycle'),
    sessionId: z.string(),
    task: z.string(),
    acceptanceCriteria: z.array(z.string()).default([]),
    verifyCommand: z.string(),
    maxRounds: z.number().int().positive().optional(),
    coderModel: z.string().optional(),
    reviewerModel: z.string().optional(),
  }),
  z.object({ op: z.literal('reload_config') }),
  z.object({ op: z.literal('auth_status') }),
  z.object({
    op: z.literal('auth_set'),
    provider: z.string().min(1),
    token: z.string().min(1),
  }),
  z.object({
    op: z.literal('list_models'),
    provider: z
      .enum(['openrouter', 'openai', 'anthropic', 'google-studio', 'google-vertex', 'bedrock'])
      .optional(),
    refresh: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('config_patch'),
    scope: z.enum(['nearest', 'global', 'repo']),
    repoRoot: z.string().optional(),
    patch: z.record(z.string(), z.unknown()),
  }),
  z.object({
    op: z.literal('slash'),
    sessionId: z.string(),
    raw: z.string(),
  }),
  z.object({
    op: z.literal('approval_respond'),
    approvalId: z.string(),
    decision: z.enum(['allow-once', 'allow-session', 'deny-once']),
  }),
  z.object({
    op: z.literal('question_respond'),
    questionId: z.string(),
    selectedOptions: z.array(z.string()),
    customText: z.string().optional(),
    cancelled: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('history_list'),
    sessionId: z.string().optional(),
    repoRoot: z.string().optional(),
    limit: z.number().int().positive().default(100),
  }),
  z.object({
    op: z.literal('history_search'),
    query: z.string(),
    limit: z.number().int().positive().default(20),
  }),
  z.object({
    op: z.literal('attach'),
    sessionId: z.string(),
  }),
  z.object({ op: z.literal('close_session'), sessionId: z.string() }),
  z.object({ op: z.literal('shutdown') }),
])

export type IpcRequest = z.infer<typeof IpcRequestSchema>

export type DaemonPushEvent =
  | {
      event: 'ui_state_sync'
      sessionId: string
      sessionName?: string
      generation: number
      preferences: Record<string, unknown>
      securitySummary: {
        netBlocked: boolean
        nonoInstalled?: boolean
        nonoVersion?: string
        memoryCap?: 'cgroup' | 'rlimit' | 'unsupported'
        classifierMode: string
        consecutiveBlocks: number
        sessionBlocks: number
        timeoutMs: number
      }
      pendingSkillsCount: number
      usage: {
        inputTokens: number
        outputTokens: number
        cachedTokens: number
        reasoningTokens: number
        costUsd: number
      }
      pendingApprovals: Array<{
        approvalId: string
        sessionId: string
        tool: string
        command: string
        reason: string
      }>
      pendingQuestions: Array<{
        questionId: string
        sessionId: string
        question: string
        options: string[]
        multiSelect: boolean
      }>
    }
  | {
      event: 'ui_config_updated'
      generation: number
      ui: Record<string, unknown>
    }
  | {
      event: 'approval_request'
      approvalId: string
      sessionId: string
      tool: string
      command: string
      reason: string
    }
  | {
      event: 'approval_resolved'
      approvalId: string
      sessionId: string
      decision: 'allow-once' | 'allow-session' | 'deny-once'
      denialReason?: 'user-denied' | 'no-approval-channel' | 'timeout' | 'aborted' | 'session-closed'
    }
  | {
      event: 'question_request'
      questionId: string
      sessionId: string
      question: string
      options: string[]
      multiSelect: boolean
    }
  | {
      event: 'question_resolved'
      questionId: string
      sessionId: string
      cancelled: boolean
      cancelReason?: 'no-client' | 'timeout' | 'aborted' | 'cleared' | 'user'
    }
  | {
      event: 'stream_delta'
      sessionId: string
      turn: number
      kind: 'text' | 'thinking'
      text: string
      /** ISO-8601 timestamp of the first delta of this streamed block. */
      ts?: string
    }
  | {
      event: 'tool_diff'
      sessionId: string
      turn: number
      tool: 'edit_file' | 'write_file'
      filePath: string
      diff: string
      addedLines: number
      removedLines: number
      ts?: string
    }
  | {
      event: 'tool_result'
      sessionId: string
      turn: number
      tool: string
      target?: string
      output: string
      isError: boolean
      ts?: string
    }
  | {
      event: 'subagent_update'
      rootSessionId: string
      subagent: SubagentSummary
    }
  | {
      event: 'subagent_delta'
      rootSessionId: string
      subagentId: string
      kind: 'text' | 'thinking'
      text: string
    }
  | {
      event: 'control_alert'
      level: 'error' | 'warning'
      reason: string
    }

export const IpcResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    data: z.unknown(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    code: z.string().optional(),
  }),
])

export type IpcResponse = z.infer<typeof IpcResponseSchema>

export interface SessionTurnResponse {
  sessionId: string
  turn: number
  response: string
  pendingSkills: PendingSkillSummary[]
  activeSkills: z.infer<typeof ApprovedSkillPinSchema>[]
  instructionUpdates: number
  state: z.infer<typeof SessionStateSchema>
}

export interface ReviewCycleIpcResult {
  status: 'approved' | 'escalated_max_rounds' | 'interrupted'
  rounds: number
  headSha: string
  diff: string
  lastVerdict?: z.infer<typeof ReviewVerdictSchema>
}
