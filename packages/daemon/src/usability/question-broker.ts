import crypto from 'node:crypto'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    questionBroker: QuestionBrokerService
  }
  interface Events {
    'question/requested'(question: PendingQuestion): void
    'question/resolved'(resolution: QuestionResolution): void
  }
}

export interface PendingQuestion {
  questionId: string
  sessionId: string
  question: string
  options: string[]
  multiSelect: boolean
}

export type QuestionCancelReason = 'no-client' | 'timeout' | 'aborted' | 'cleared' | 'user'

export interface QuestionAnswer {
  questionId: string
  selectedOptions: string[]
  customText?: string
  cancelled: boolean
  /** Why the question was cancelled (only set when `cancelled` is true). */
  cancelReason?: QuestionCancelReason
}

export interface QuestionResolution {
  questionId: string
  sessionId: string
  cancelled: boolean
  cancelReason?: QuestionCancelReason
}

export class QuestionNotFoundError extends Error {
  readonly code = 'QUESTION_NOT_FOUND' as const

  constructor(questionId: string) {
    super(`No pending question found: ${questionId}`)
    this.name = 'QuestionNotFoundError'
  }
}

interface PendingEntry extends PendingQuestion {
  resolve: (answer: QuestionAnswer) => void
}

export class QuestionBrokerService extends Service {
  private readonly pending = new Map<string, PendingEntry>()

  constructor(
    ctx: Context,
    private readonly onQuestionRequested?: (q: PendingQuestion) => void,
    private readonly opts?: {
      hasAttachedClient?: (sessionId: string) => boolean
      defaultTimeoutMs?: number
    },
  ) {
    super(ctx, 'questionBroker')
    this.ctx.effect(() => () => {
      this.clearAll()
    })
  }

  listPending(sessionId?: string): PendingQuestion[] {
    const items = [...this.pending.values()].map(
      ({ questionId, sessionId: sid, question, options, multiSelect }) => ({
        questionId,
        sessionId: sid,
        question,
        options,
        multiSelect,
      }),
    )
    return sessionId ? items.filter((i) => i.sessionId === sessionId) : items
  }

  clearSession(sessionId: string) {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(id)
        entry.resolve({ questionId: id, selectedOptions: [], cancelled: true, cancelReason: 'cleared' })
      }
    }
  }

  clearAll() {
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id)
      entry.resolve({ questionId: id, selectedOptions: [], cancelled: true, cancelReason: 'cleared' })
    }
  }

  askUser(params: {
    sessionId: string
    question: string
    options: string[]
    multiSelect?: boolean
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<QuestionAnswer> {
    const questionId = `ask_${crypto.randomUUID().slice(0, 8)}`
    if (params.signal?.aborted) {
      return Promise.resolve({ questionId, selectedOptions: [], cancelled: true, cancelReason: 'aborted' })
    }
    if (this.opts?.hasAttachedClient && !this.opts.hasAttachedClient(params.sessionId)) {
      return Promise.resolve({ questionId, selectedOptions: [], cancelled: true, cancelReason: 'no-client' })
    }

    const info: PendingQuestion = {
      questionId,
      sessionId: params.sessionId,
      question: params.question,
      options: [...params.options],
      multiSelect: Boolean(params.multiSelect),
    }
    const timeoutMs = params.timeoutMs ?? this.opts?.defaultTimeoutMs ?? 120_000

    return new Promise((resolve) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        params.signal?.removeEventListener('abort', onAbort)
      }
      // Single settlement path for timeout, abort, session clear, and user response so
      // `question/resolved` is emitted through Cordis exactly once per pending question.
      const settle = (answer: QuestionAnswer) => {
        cleanup()
        this.ctx.emit('question/resolved', {
          questionId,
          sessionId: params.sessionId,
          cancelled: answer.cancelled,
          ...(answer.cancelReason ? { cancelReason: answer.cancelReason } : {}),
        })
        resolve(answer)
      }
      const onAbort = () => {
        if (this.pending.delete(questionId)) {
          settle({ questionId, selectedOptions: [], cancelled: true, cancelReason: 'aborted' })
        }
      }
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(questionId)) {
                settle({ questionId, selectedOptions: [], cancelled: true, cancelReason: 'timeout' })
              }
            }, timeoutMs)
          : null
      timer?.unref?.()
      params.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(questionId, {
        ...info,
        resolve: settle,
      })

      this.ctx.emit('question/requested', info)
      this.onQuestionRequested?.(info)
    })
  }

  respond(
    questionId: string,
    payload: { selectedOptions: string[]; customText?: string; cancelled?: boolean },
  ): PendingQuestion {
    const entry = this.pending.get(questionId)
    if (!entry) {
      throw new QuestionNotFoundError(questionId)
    }
    this.pending.delete(questionId)
    entry.resolve({
      questionId,
      selectedOptions: payload.selectedOptions,
      customText: payload.customText,
      cancelled: Boolean(payload.cancelled),
      ...(payload.cancelled ? { cancelReason: 'user' as const } : {}),
    })
    return {
      questionId: entry.questionId,
      sessionId: entry.sessionId,
      question: entry.question,
      options: entry.options,
      multiSelect: entry.multiSelect,
    }
  }
}
