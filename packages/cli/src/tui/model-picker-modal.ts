import {
  BUILTIN_MODEL_CATALOG,
  ModelSpec,
  SUPPORTED_PROVIDERS,
  SupportedProviderId,
} from '@kreeya/llm'
import { formatCompactCount, padEndToWidth, truncateToWidth, wrapTokensToWidth } from './layout'

export type ProviderFilter = 'all' | SupportedProviderId

const PROVIDER_FILTERS: Array<{ id: ProviderFilter; label: string }> = [
  { id: 'all', label: 'All' },
  ...SUPPORTED_PROVIDERS.map((p) => ({ id: p.id as ProviderFilter, label: p.label })),
]

export interface ModelPickerEntry {
  id: string
  provider: SupportedProviderId
  providerLabel: string
  shortName: string
  contextWindow: number
  supportsThinking: boolean
  source: 'builtin' | 'live'
}

function providerLabelFor(provider: string): string {
  return SUPPORTED_PROVIDERS.find((p) => p.id === provider)?.label ?? provider
}

function toEntry(spec: Pick<ModelSpec, 'id' | 'provider' | 'contextWindow'> & { supportsThinking?: boolean }, source: 'builtin' | 'live'): ModelPickerEntry {
  const prefix = `${spec.provider}/`
  const shortName = spec.id.startsWith(prefix) ? spec.id.slice(prefix.length) : spec.id
  return {
    id: spec.id,
    provider: spec.provider as SupportedProviderId,
    providerLabel: providerLabelFor(spec.provider),
    shortName,
    contextWindow: spec.contextWindow,
    supportsThinking: Boolean(spec.supportsThinking),
    source,
  }
}

export class ModelPickerController {
  query = ''
  providerFilter: ProviderFilter = 'all'
  selectedIndex = 0
  scrollOffset = 0
  configScope: 'nearest' | 'repo' | 'global' = 'nearest'
  statusMessage = ''
  readonly openedFromSettings: boolean

  private entries: ModelPickerEntry[]
  private configuredProviders = new Set<string>()

  constructor(opts: {
    activeModel?: string
    openedFromSettings?: boolean
    initialModels?: ModelPickerEntry[]
    configuredProviders?: readonly string[]
  } = {}) {
    this.openedFromSettings = Boolean(opts.openedFromSettings)
    if (opts.configuredProviders) {
      this.configuredProviders = new Set(opts.configuredProviders)
    }
    this.entries =
      opts.initialModels ??
      BUILTIN_MODEL_CATALOG.map((m) => toEntry(m, 'builtin'))

    if (opts.activeModel) {
      const idx = this.getFilteredEntries().findIndex((e) => e.id === opts.activeModel)
      if (idx >= 0) this.selectedIndex = idx
    }
  }

  setConfiguredProviders(providers: readonly string[]) {
    this.configuredProviders = new Set(providers)
    this.clampSelection()
  }

  replaceProviderModels(
    provider: SupportedProviderId,
    models: Array<Pick<ModelSpec, 'id' | 'provider' | 'contextWindow'> & { supportsThinking?: boolean }>,
    source: 'builtin' | 'live',
  ) {
    if (models.length === 0) return
    const others = this.entries.filter((e) => e.provider !== provider)
    const incoming = models.map((m) => toEntry(m, source))
    this.entries = [...others, ...incoming]
    this.clampSelection()
  }

  setQuery(q: string) {
    this.query = q
    this.selectedIndex = 0
    this.scrollOffset = 0
  }

  cycleProviderFilter(delta: 1 | -1 = 1): ProviderFilter {
    const idx = PROVIDER_FILTERS.findIndex((f) => f.id === this.providerFilter)
    const next = (idx + delta + PROVIDER_FILTERS.length) % PROVIDER_FILTERS.length
    this.providerFilter = PROVIDER_FILTERS[next].id
    this.selectedIndex = 0
    this.scrollOffset = 0
    return this.providerFilter
  }

  cycleConfigScope(delta: 1 | -1 = 1): 'nearest' | 'repo' | 'global' {
    const scopes: Array<'nearest' | 'repo' | 'global'> = ['nearest', 'repo', 'global']
    const idx = scopes.indexOf(this.configScope)
    this.configScope = scopes[(idx + delta + scopes.length) % scopes.length]
    return this.configScope
  }

  getFilteredEntries(): ModelPickerEntry[] {
    const byProvider =
      this.providerFilter === 'all'
        ? this.entries
        : this.entries.filter((e) => e.provider === this.providerFilter)

    const q = this.query.trim().toLowerCase()
    const matched = !q
      ? byProvider
      : (() => {
          const tokens = q.split(/\s+/).filter(Boolean)
          return byProvider.filter((e) => {
            const haystack = `${e.id} ${e.providerLabel} ${e.shortName}`.toLowerCase()
            return tokens.every((tok) => haystack.includes(tok))
          })
        })()

    // Rank providers the user already holds a key for first, then prefer direct provider
    // models (e.g. openai/gpt-4.1) over aggregator-prefixed mirrors (openrouter/openai/gpt-4.1).
    return matched
      .map((entry, idx) => ({ entry, idx }))
      .sort((a, b) => {
        const aConfigured = this.configuredProviders.has(a.entry.provider) ? 0 : 1
        const bConfigured = this.configuredProviders.has(b.entry.provider) ? 0 : 1
        if (aConfigured !== bConfigured) return aConfigured - bConfigured

        if (q) {
          const aExact = a.entry.shortName.toLowerCase() === q ? 0 : 1
          const bExact = b.entry.shortName.toLowerCase() === q ? 0 : 1
          if (aExact !== bExact) return aExact - bExact
        }

        const aDirect = a.entry.shortName.includes('/') ? 1 : 0
        const bDirect = b.entry.shortName.includes('/') ? 1 : 0
        if (aDirect !== bDirect) return aDirect - bDirect

        return a.idx - b.idx
      })
      .map((item) => item.entry)
  }

  private clampSelection() {
    const len = this.getFilteredEntries().length
    if (len === 0) {
      this.selectedIndex = 0
      this.scrollOffset = 0
    } else if (this.selectedIndex >= len) {
      this.selectedIndex = len - 1
    }
  }

  moveSelection(delta: 1 | -1, maxVisibleRows = 10) {
    const len = this.getFilteredEntries().length
    if (len === 0) return
    this.selectedIndex = (this.selectedIndex + delta + len) % len
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex
    } else if (this.selectedIndex >= this.scrollOffset + maxVisibleRows) {
      this.scrollOffset = this.selectedIndex - maxVisibleRows + 1
    }
  }

  getSelectedEntry(): ModelPickerEntry | null {
    const filtered = this.getFilteredEntries()
    return filtered[this.selectedIndex] ?? null
  }

  /** Provider filter pills wrapped to fit `width`, so no provider is ever cut off-screen. */
  getPillLines(width: number, configuredProviders?: readonly string[]): string[] {
    const configuredSet = new Set(configuredProviders ?? [...this.configuredProviders])
    const tokens = PROVIDER_FILTERS.map((f) => {
      const keyDot =
        f.id !== 'all' && configuredProviders
          ? configuredSet.has(f.id)
            ? ' ✓'
            : ' ○'
          : ''
      return f.id === this.providerFilter ? `[${f.label}${keyDot}]` : ` ${f.label}${keyDot} `
    })
    return wrapTokensToWidth(tokens, width)
  }

  /** Rows that fit in the modal after accounting for wrapped provider pills. */
  effectiveMaxVisibleRows(innerWidth: number, baseMaxRows: number): number {
    const width = Math.max(44, innerWidth)
    const extraPillLines = Math.max(0, this.getPillLines(width).length - 1)
    return Math.max(4, baseMaxRows - extraPillLines)
  }

  renderBody(params: {
    activeModel: string
    configuredProviders?: readonly string[]
    innerWidth?: number
    maxVisibleRows?: number
  }): string {
    const width = Math.max(44, params.innerWidth ?? 70)
    const rule = '─'.repeat(Math.min(width, 96))
    const configuredSet = new Set(params.configuredProviders ?? [...this.configuredProviders])

    const pillLines = this.getPillLines(width, params.configuredProviders)
    const maxRows = Math.max(4, params.maxVisibleRows ?? 10)

    const filtered = this.getFilteredEntries()
    const visibleSlice = filtered.slice(this.scrollOffset, this.scrollOffset + maxRows)

    const rows: string[] = []
    if (filtered.length === 0) {
      rows.push('  (no models match your search — press Backspace or Tab to change provider)')
    } else {
      const labelCol = Math.max(28, width - 26)
      for (let i = 0; i < visibleSlice.length; i++) {
        const entry = visibleSlice[i]
        const absIdx = this.scrollOffset + i
        const pointer = absIdx === this.selectedIndex ? '▸' : ' '
        const activeMark = entry.id === params.activeModel ? '✓' : ' '
        const keyMark = configuredSet.has(entry.provider) ? '★' : ' '
        const ctxTag = `${formatCompactCount(entry.contextWindow)} ctx`
        const liveTag = entry.source === 'live' ? ' · live' : ''
        const thinkTag = entry.supportsThinking ? ' · think' : ''
        // Put provider first in the row label (`<provider>/<model>`) so the owning provider is never hidden.
        const line = `${pointer} ${activeMark}${keyMark} ${padEndToWidth(entry.id, labelCol)} ${ctxTag}${thinkTag}${liveTag}`
        rows.push(truncateToWidth(line, width))
      }
    }

    const scrollHint =
      filtered.length > maxRows
        ? `Showing ${this.scrollOffset + 1}–${Math.min(this.scrollOffset + maxRows, filtered.length)} of ${filtered.length}`
        : `${filtered.length} model${filtered.length === 1 ? '' : 's'}`

    const lines = [
      ...pillLines,
      rule,
      ...rows,
      rule,
      truncateToWidth(
        `${scrollHint}  ·  Save target: ${this.configScope} config.json${this.statusMessage ? `  ·  ${this.statusMessage}` : ''}`,
        width,
      ),
      truncateToWidth(
        '↑/↓ select · Enter save · Tab provider · Ctrl+R load live · Ctrl+T scope · Esc back',
        width,
      ),
    ]

    return lines.join('\n')
  }
}
