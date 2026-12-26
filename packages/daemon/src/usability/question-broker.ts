import crypto from 'node:crypto'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    questionBroker: QuestionBrokerService
  }
}

export interface PendingQuestion {
  questionId: string
  sessionId: string
  question: string
  options: string[]
  multiSelect: boolean
}

export interface QuestionAnswer {
  questionId: string
  selectedOptions: string[]
  customText?: string
  cancelled: boolean
}

interface PendingEntry extends PendingQuestion {
  resolve: (answer: QuestionAnswer) => void
}

export class QuestionBrokerService extends Service {
  private readonly pending = new Map<string, PendingEntry>()

  constructor(
    ctx: Context,
    private readonly onQuestionRequested?: (q: PendingQuestion) => void,
  ) {
    super(ctx, 'questionBroker')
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
        entry.resolve({ questionId: id, selectedOptions: [], cancelled: true })
      }
    }
  }

  askUser(params: {
    sessionId: string
    question: string
    options: string[]
    multiSelect?: boolean
    signal?: AbortSignal
  }): Promise<QuestionAnswer> {
    const questionId = `ask_${crypto.randomUUID().slice(0, 8)}`
    if (params.signal?.aborted) {
      return Promise.resolve({ questionId, selectedOptions: [], cancelled: true })
    }

    const info: PendingQuestion = {
      questionId,
      sessionId: params.sessionId,
      question: params.question,
      options: [...params.options],
      multiSelect: Boolean(params.multiSelect),
    }

    return new Promise((resolve) => {
      const onAbort = () => {
        if (this.pending.delete(questionId)) {
          resolve({ questionId, selectedOptions: [], cancelled: true })
        }
      }
      params.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(questionId, {
        ...info,
        resolve: (answer) => {
          params.signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      })

      this.onQuestionRequested?.(info)
    })
  }

  respond(
    questionId: string,
    payload: { selectedOptions: string[]; customText?: string; cancelled?: boolean },
  ): PendingQuestion {
    const entry = this.pending.get(questionId)
    if (!entry) {
      throw new Error(`No pending question found: ${questionId}`)
    }
    this.pending.delete(questionId)
    entry.resolve({
      questionId,
      selectedOptions: payload.selectedOptions,
      customText: payload.customText,
      cancelled: Boolean(payload.cancelled),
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
