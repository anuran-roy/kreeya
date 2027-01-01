import { displayWidth, wrapTextToWidth } from './layout'

export const OTHER_OPTION_LABEL = 'Other…'

export interface QuestionModalSpec {
  questionId: string
  question: string
  options: string[]
  multiSelect: boolean
}

export interface QuestionSubmission {
  questionId: string
  selectedOptions: string[]
  customText?: string
  cancelled: boolean
}

export class QuestionModalController {
  readonly questionId: string
  readonly question: string
  readonly multiSelect: boolean
  /** Provided options + automatically appended "Other…" custom option */
  readonly options: string[]
  readonly otherIndex: number

  selectedIndex = 0
  readonly checkedIndices = new Set<number>()
  otherInputActive = false
  otherText = ''
  errorMessage = ''

  constructor(spec: QuestionModalSpec) {
    this.questionId = spec.questionId
    this.question = spec.question
    this.multiSelect = spec.multiSelect
    // Strip any duplicate "Other" supplied by caller and always append canonical "Other…"
    const cleaned = spec.options.filter((o) => !/^other(\.{3}|…)?$/i.test(o.trim()))
    this.options = [...cleaned, OTHER_OPTION_LABEL]
    this.otherIndex = this.options.length - 1
  }

  get isOtherHighlighted(): boolean {
    return this.selectedIndex === this.otherIndex
  }

  moveSelection(delta: 1 | -1) {
    this.selectedIndex = (this.selectedIndex + delta + this.options.length) % this.options.length
    this.errorMessage = ''
  }

  selectByNumber(num1Based: number): boolean {
    const idx = num1Based - 1
    if (idx < 0 || idx >= this.options.length) return false
    this.selectedIndex = idx
    this.errorMessage = ''
    return true
  }

  toggleCurrentMultiSelect(): { focusOtherInput: boolean } {
    if (!this.multiSelect) return { focusOtherInput: false }
    if (this.checkedIndices.has(this.selectedIndex)) {
      this.checkedIndices.delete(this.selectedIndex)
      if (this.selectedIndex === this.otherIndex) {
        this.otherInputActive = false
      }
      return { focusOtherInput: false }
    }
    this.checkedIndices.add(this.selectedIndex)
    if (this.selectedIndex === this.otherIndex) {
      this.otherInputActive = true
      return { focusOtherInput: true }
    }
    return { focusOtherInput: false }
  }

  /**
   * Handles pressing Enter on the option list (not inside the Other textbox).
   * - If "Other…" is selected and its textbox is not yet active, activates & requests focus on the textbox.
   * - Otherwise builds and returns the final submission.
   */
  confirmSelection():
    | { action: 'focus_other_input' }
    | { action: 'submit'; submission: QuestionSubmission }
    | { action: 'error'; error: string } {
    if (!this.multiSelect) {
      if (this.isOtherHighlighted && !this.otherInputActive) {
        this.otherInputActive = true
        this.errorMessage = ''
        return { action: 'focus_other_input' }
      }
      if (this.isOtherHighlighted) {
        return this.submitOtherText(this.otherText)
      }
      return {
        action: 'submit',
        submission: {
          questionId: this.questionId,
          selectedOptions: [this.options[this.selectedIndex]],
          cancelled: false,
        },
      }
    }

    // Multi-select
    if (this.checkedIndices.has(this.otherIndex) && !this.otherText.trim()) {
      this.otherInputActive = true
      return { action: 'focus_other_input' }
    }
    const indices =
      this.checkedIndices.size > 0
        ? [...this.checkedIndices].sort((a, b) => a - b)
        : [this.selectedIndex]

    if (indices.length === 1 && indices[0] === this.otherIndex && !this.otherText.trim()) {
      this.checkedIndices.add(this.otherIndex)
      this.otherInputActive = true
      return { action: 'focus_other_input' }
    }

    const selectedOptions = indices.map((i) => this.options[i])
    return {
      action: 'submit',
      submission: {
        questionId: this.questionId,
        selectedOptions,
        ...(this.otherText.trim() ? { customText: this.otherText.trim() } : {}),
        cancelled: false,
      },
    }
  }

  submitOtherText(
    rawText: string,
  ): { action: 'submit'; submission: QuestionSubmission } | { action: 'error'; error: string } {
    const trimmed = rawText.trim()
    this.otherText = trimmed
    if (!trimmed) {
      this.errorMessage = 'Please type a response or press Esc to go back.'
      return { action: 'error', error: this.errorMessage }
    }
    this.errorMessage = ''

    if (!this.multiSelect) {
      return {
        action: 'submit',
        submission: {
          questionId: this.questionId,
          selectedOptions: [OTHER_OPTION_LABEL],
          customText: trimmed,
          cancelled: false,
        },
      }
    }

    this.checkedIndices.add(this.otherIndex)
    const selectedOptions = [...this.checkedIndices]
      .sort((a, b) => a - b)
      .map((i) => this.options[i])
    return {
      action: 'submit',
      submission: {
        questionId: this.questionId,
        selectedOptions,
        customText: trimmed,
        cancelled: false,
      },
    }
  }

  cancel(): QuestionSubmission {
    return {
      questionId: this.questionId,
      selectedOptions: [],
      cancelled: true,
    }
  }

  renderHeader(innerWidth = 64): string {
    const width = Math.max(40, innerWidth)
    const rule = '─'.repeat(Math.min(width, 84))
    const modeTag = this.multiSelect ? 'multi-select' : 'single-select'

    const optionLines = this.options.flatMap((opt, idx) => {
      const pointer = idx === this.selectedIndex ? '▸' : ' '
      const num = `${idx + 1}.`
      let mark: string
      if (this.multiSelect) {
        mark = this.checkedIndices.has(idx) ? '[x]' : '[ ]'
      } else {
        mark = idx === this.selectedIndex ? '◉' : '○'
      }
      const suffix =
        idx === this.otherIndex && this.otherText.trim()
          ? ` ("${this.otherText.trim()}")`
          : idx === this.otherIndex
            ? ' (type custom answer)'
            : ''
      const prefix = `${pointer} ${mark} ${num} `
      return wrapTextToWidth(`${opt}${suffix}`, width, {
        firstPrefix: prefix,
        continuationPrefix: ' '.repeat(displayWidth(prefix)),
      })
    })

    const lines = [
      ...wrapTextToWidth(`? ${this.question} (${modeTag})`, width, {
        continuationPrefix: '  ',
      }),
      rule,
      '',
      ...optionLines,
    ]
    if (this.errorMessage) {
      lines.push(
        '',
        ...wrapTextToWidth(`✗ ${this.errorMessage}`, width, { continuationPrefix: '  ' }),
      )
    }
    return lines.join('\n')
  }

  renderFooter(innerWidth = 64): string {
    const hint = this.otherInputActive
      ? 'Type your answer · Enter submit · Esc back to options'
      : this.multiSelect
        ? '↑/↓ or 1-9 move · Space toggle · Enter confirm · Esc cancel'
        : '↑/↓ or 1-9 select · Enter confirm (Other… opens textbox) · Esc cancel'
    return wrapTextToWidth(hint, Math.max(40, innerWidth), { continuationPrefix: '  ' }).join('\n')
  }
}
