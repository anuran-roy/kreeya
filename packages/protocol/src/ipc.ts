import { z } from 'zod'
import { ApprovedSkillPinSchema, ReviewVerdictSchema, SessionStateSchema, SkillSourceSchema } from './types.js'

export const PendingSkillSummarySchema = z.object({
  id: z.string(),
  canonicalDir: z.string(),
  sha256: z.string(),
  source: SkillSourceSchema,
  description: z.string(),
})

export type PendingSkillSummary = z.infer<typeof PendingSkillSummarySchema>

export const IpcRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ping') }),
  z.object({
    op: z.literal('create_session'),
    repoRoot: z.string(),
    sessionId: z.string().optional(),
  }),
  z.object({ op: z.literal('list_sessions') }),
  z.object({ op: z.literal('get_session'), sessionId: z.string() }),
  z.object({
    op: z.literal('send_prompt'),
    sessionId: z.string(),
    prompt: z.string(),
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
  z.object({ op: z.literal('close_session'), sessionId: z.string() }),
  z.object({ op: z.literal('shutdown') }),
])

export type IpcRequest = z.infer<typeof IpcRequestSchema>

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
