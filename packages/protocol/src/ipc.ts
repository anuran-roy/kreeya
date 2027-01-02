import { z } from 'zod'
import { PromptImageAttachmentSchema } from './attachments'
import { ApprovedSkillPinSchema, FleetUsageSchema, KreeyaConfigSchema, ReviewVerdictSchema, SessionStateSchema, SkillSourceSchema, UiPreferencesSchema } from './types'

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
  status: z.enum(['running', 'completed', 'interrupted', 'failed']),
  startedAt: z.string(),
  updatedAt: z.string(),
  outputPreview: z.string(),
  /** True when this subagent is a `/fleet` member (a Kreeya instance with its own model). */
  fleet: z.boolean().optional(),
  model: z.string().optional(),
  usage: FleetUsageSchema.optional(),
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
    /** Images pasted/attached to this prompt (max PROMPT_IMAGE_MAX_COUNT). */
    attachments: z.array(PromptImageAttachmentSchema).optional(),
  }),
  z.object({
    op: z.literal('btw_ask'),
    sessionId: z.string(),
    question: z.string().min(1),
    history: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant']),
          text: z.string(),
        }),
      )
      .default([]),
  }),
  z.object({
    op: z.literal('btw_history'),
    sessionId: z.string(),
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
      .enum([
        'openrouter',
        'openai',
        'anthropic',
        'google-studio',
        'google-vertex',
        'bedrock',
        'openai-compatible',
        'azure-openai',
        'mistral',
        'groq',
        'deepseek',
        'xai',
        'ollama',
        'lm-studio',
        'vllm',
      ])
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

export const DaemonPushEventSchema = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('ui_state_sync'),
    sessionId: z.string(),
    sessionName: z.string().optional(),
    generation: z.number(),
    preferences: KreeyaConfigSchema.shape.preferences,
    securitySummary: z.object({
      netBlocked: z.boolean(),
      nonoInstalled: z.boolean().optional(),
      nonoVersion: z.string().optional(),
      memoryCap: z.enum(['cgroup', 'rss-watchdog', 'unsupported']).optional(),
      trusted: z.boolean().optional(),
      classifierMode: z.string(),
      consecutiveBlocks: z.number(),
      sessionBlocks: z.number(),
      timeoutMs: z.number(),
    }),
    pendingSkillsCount: z.number(),
    usage: z.object({
      inputTokens: z.number(),
      outputTokens: z.number(),
      cachedTokens: z.number(),
      reasoningTokens: z.number(),
      costUsd: z.number(),
    }),
    pendingApprovals: z.array(
      z.object({
        approvalId: z.string(),
        sessionId: z.string(),
        tool: z.string(),
        command: z.string(),
        reason: z.string(),
      }),
    ),
    pendingQuestions: z.array(
      z.object({
        questionId: z.string(),
        sessionId: z.string(),
        question: z.string(),
        options: z.array(z.string()),
        multiSelect: z.boolean(),
      }),
    ),
  }),
  z.object({
    event: z.literal('ui_config_updated'),
    generation: z.number(),
    ui: UiPreferencesSchema,
  }),
  z.object({
    event: z.literal('approval_request'),
    approvalId: z.string(),
    sessionId: z.string(),
    tool: z.string(),
    command: z.string(),
    reason: z.string(),
  }),
  z.object({
    event: z.literal('approval_resolved'),
    approvalId: z.string(),
    sessionId: z.string(),
    decision: z.enum(['allow-once', 'allow-session', 'deny-once']),
    denialReason: z
      .enum(['user-denied', 'no-approval-channel', 'timeout', 'aborted', 'session-closed'])
      .optional(),
  }),
  z.object({
    event: z.literal('question_request'),
    questionId: z.string(),
    sessionId: z.string(),
    question: z.string(),
    options: z.array(z.string()),
    multiSelect: z.boolean(),
  }),
  z.object({
    event: z.literal('question_resolved'),
    questionId: z.string(),
    sessionId: z.string(),
    cancelled: z.boolean(),
    cancelReason: z.enum(['no-client', 'timeout', 'aborted', 'cleared', 'user']).optional(),
  }),
  z.object({
    event: z.literal('stream_delta'),
    sessionId: z.string(),
    turn: z.number(),
    kind: z.enum(['text', 'thinking']),
    text: z.string(),
    /** When this delta was produced (daemon clock). A rendered block shows its first delta's ts. */
    ts: z.string(),
  }),
  z.object({
    event: z.literal('tool_call'),
    sessionId: z.string(),
    turn: z.number(),
    tool: z.string(),
    target: z.string().optional(),
    /** When the model issued the call (same as the persisted tool_call event). */
    ts: z.string(),
  }),
  z.object({
    event: z.literal('tool_diff'),
    sessionId: z.string(),
    turn: z.number(),
    tool: z.enum(['edit_file', 'write_file']),
    filePath: z.string(),
    diff: z.string(),
    addedLines: z.number(),
    removedLines: z.number(),
    /** When the edit landed on disk. */
    ts: z.string(),
  }),
  z.object({
    event: z.literal('tool_result'),
    sessionId: z.string(),
    turn: z.number(),
    tool: z.string(),
    target: z.string().optional(),
    output: z.string(),
    isError: z.boolean(),
    /** When the result was recorded (same as the persisted tool_result event). */
    ts: z.string(),
  }),
  z.object({
    event: z.literal('subagent_update'),
    rootSessionId: z.string(),
    subagent: SubagentSummarySchema,
  }),
  z.object({
    event: z.literal('subagent_delta'),
    rootSessionId: z.string(),
    subagentId: z.string(),
    kind: z.enum(['text', 'thinking']),
    text: z.string(),
  }),
  z.object({
    event: z.literal('control_alert'),
    level: z.enum(['error', 'warning']),
    reason: z.string(),
  }),
])

export type DaemonPushEvent = z.infer<typeof DaemonPushEventSchema>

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

export interface BtwAnswerResponse {
  answer: string
}

export interface BtwExchangeRecord {
  question: string
  answer: string
  ts: string
}

export interface BtwHistoryResponse {
  exchanges: BtwExchangeRecord[]
}

export interface ReviewCycleIpcResult {
  status: 'approved' | 'escalated_max_rounds' | 'interrupted'
  rounds: number
  headSha: string
  diff: string
  lastVerdict?: z.infer<typeof ReviewVerdictSchema>
}
