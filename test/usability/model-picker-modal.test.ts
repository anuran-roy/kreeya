import { describe, expect, it } from 'vitest'
import { displayWidth, dispatchCliInput, KreeyaIpcClient, ModelPickerController } from '@kreeya/cli'

describe('Nested OpenCode-style Model Picker Dialog (ModelPickerController)', () => {
  it('filters across all 5 providers with multi-token search and provider pills', () => {
    const picker = new ModelPickerController({
      activeModel: 'anthropic/claude-sonnet-4-5',
      openedFromSettings: true,
    })

    expect(picker.openedFromSettings).toBe(true)
    expect(picker.getSelectedEntry()?.id).toBe('anthropic/claude-sonnet-4-5')

    // Multi-token search across provider label + model name
    picker.setQuery('vertex 2.5')
    const vertexMatches = picker.getFilteredEntries()
    expect(vertexMatches.length).toBeGreaterThan(0)
    expect(vertexMatches.every((m) => m.provider === 'google-vertex')).toBe(true)

    // Clear query and filter by provider pill
    picker.setQuery('')
    expect(picker.cycleProviderFilter(1)).toBe('openrouter')
    expect(picker.getFilteredEntries().every((m) => m.provider === 'openrouter')).toBe(true)

    // Empty search result renders helpful message
    picker.setQuery('nonexistent-xyz-model')
    const emptyBody = picker.renderBody({ activeModel: 'anthropic/claude-sonnet-4-5' })
    expect(emptyBody).toContain('no models match your search')
  })

  it('scrolls viewport smoothly, merges live models, cycles write target, and opens via /models', async () => {
    const picker = new ModelPickerController()

    // Inject 20 live models into openrouter
    const liveModels = Array.from({ length: 20 }, (_, i) => ({
      id: `openrouter/live-model-${i + 1}`,
      provider: 'openrouter',
      contextWindow: 128_000,
      supportsThinking: i % 2 === 0,
    }))
    picker.replaceProviderModels('openrouter', liveModels, 'live')
    picker.providerFilter = 'openrouter'

    // Move down 7 times in a 5-row viewport -> scrollOffset advances
    for (let i = 0; i < 7; i++) {
      picker.moveSelection(1, 5)
    }
    expect(picker.selectedIndex).toBe(7)
    expect(picker.scrollOffset).toBeGreaterThan(0)

    const rendered = picker.renderBody({
      activeModel: 'openrouter/live-model-8',
      innerWidth: 76,
      maxVisibleRows: 5,
    })
    expect(rendered).toContain('live-model-8')
    expect(rendered).toContain('live')
    expect(rendered).toContain('Save target: nearest config.json')

    expect(picker.cycleConfigScope(1)).toBe('repo')
    expect(picker.cycleConfigScope(1)).toBe('global')
    expect(picker.cycleConfigScope(1)).toBe('nearest')

    // /models and bare /model open the nested dialog without hitting daemon
    const dummyClient = new KreeyaIpcClient('/tmp/unused.sock')
    expect(await dispatchCliInput(dummyClient, 's1', '/models')).toEqual({
      output: '',
      openModal: 'models',
    })
    expect(await dispatchCliInput(dummyClient, 's1', '/model')).toEqual({
      output: '',
      openModal: 'models',
    })
  })

  it('wraps provider pills across lines so no provider is cut off at narrow widths', () => {
    const picker = new ModelPickerController()
    const width = 44
    const body = picker.renderBody({
      activeModel: 'default',
      configuredProviders: ['openrouter'],
      innerWidth: width,
      maxVisibleRows: 5,
    })

    // Every provider label must appear in full somewhere in the rendered body.
    for (const label of [
      'All',
      'OpenRouter',
      'OpenAI',
      'Anthropic',
      'Google (Gemini Studio)',
      'Google (Vertex AI)',
      'Amazon Bedrock',
      'OpenAI-compatible endpoint',
      'Azure OpenAI',
      'Mistral',
      'Groq',
      'DeepSeek',
      'xAI',
      'Ollama (local)',
      'LM Studio (local)',
      'vLLM (local)',
    ]) {
      expect(body).toContain(label)
    }

    // No rendered line may exceed the modal width.
    for (const line of body.split('\n')) {
      expect(displayWidth(line)).toBeLessThanOrEqual(width)
    }

    // Wrapping consumes extra lines, so the effective row budget shrinks accordingly.
    expect(picker.getPillLines(width).length).toBeGreaterThan(1)
    expect(picker.effectiveMaxVisibleRows(width, 5)).toBeLessThan(5)
  })
})
