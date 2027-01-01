import { describe, expect, it } from 'vitest'
import {
  AgentsModalController,
  ApiKeyModalController,
  AutoSuggestEngine,
  displayWidth,
  QuestionModalController,
  renderApprovalModalContent,
  SessionsModalController,
  SettingsModalController,
} from '@kreeya/cli'
import { SavedSessionSummary, SessionState, SubagentSummary, UiPreferencesSchema } from '@kreeya/protocol'

const sampleSession: SessionState = {
  sessionId: 'sess_wrap',
  parentSessionId: null,
  rootSessionId: 'sess_wrap',
  depth: 0,
  mode: 'root',
  repoRoot: '/tmp/repo',
  worktreePath: '/tmp/scratch/sess_wrap/worktree',
  scratchPath: '/tmp/scratch/sess_wrap',
  configGeneration: 2,
  configHash: 'hash',
  turnCount: 3,
  breaker: { consecutiveBlocks: 0, sessionBlocks: 1 },
  approvedSkills: [],
  status: 'idle',
  updatedAt: '2026-12-27T00:00:00.000Z',
}

function expectAllLinesWithin(body: string, width: number) {
  for (const line of body.split('\n')) {
    expect(displayWidth(line)).toBeLessThanOrEqual(width)
  }
}

describe('Modal and dialog line wrapping', () => {
  it('wraps Settings tabs and rows instead of truncating them', () => {
    const modal = new SettingsModalController('kreeya-dark')
    const width = 40
    const body = modal.renderContent(
      {
        session: sampleSession,
        ui: UiPreferencesSchema.parse({ showTokenCounter: true }),
        model: 'anthropic/claude-sonnet-4-5',
        thinkingLevel: 'medium',
        maxToolCalls: -1,
        classifierMode: 'shadow',
        netBlocked: true,
        activeSkills: [],
        pendingSkills: [],
        statusMessage: 'Saved theme "kreeya-dark" and refreshed the preview successfully',
      },
      width,
    )

    for (const tab of ['1:Appearance', '2:Models', '3:Security', '4:Skills', '5:Session']) {
      expect(body).toContain(tab)
    }
    expect(body).toContain('Token Counter (below prompt)')
    expect(body).toContain('refreshed the preview successfully')
    expectAllLinesWithin(body, width)
  })

  it('wraps Question dialog question, options, and footer', () => {
    const modal = new QuestionModalController({
      questionId: 'ask_wrap',
      question:
        'Which database engine should we use for the local-first session store in production?',
      options: [
        'SQLite with WAL mode and a long descriptive option label that needs wrapping',
        'Postgres',
      ],
      multiSelect: false,
    })
    const width = 40
    const header = modal.renderHeader(width)
    const footer = modal.renderFooter(width)

    const flatHeader = header.replace(/\s+/g, ' ')
    expect(flatHeader).toContain('local-first session store')
    expect(flatHeader).toContain('long descriptive option label')
    expect(header).toContain('Other…')
    expectAllLinesWithin(header, width)
    expectAllLinesWithin(footer, width)
  })

  it('wraps API key dialog header and footer', () => {
    const modal = new ApiKeyModalController({
      provider: 'openrouter',
      pendingModelId: 'openrouter/anthropic/claude-sonnet-4-5',
      configScope: 'nearest',
    })
    const width = 40
    const header = modal.renderHeader(width)
    const footer = modal.renderFooter(width)

    expect(header).toContain('Connect OpenRouter')
    expect(header).toContain('$OPENROUTER_API_KEY')
    expect(header).toContain('hidden from nono')
    expectAllLinesWithin(header, width)
    expectAllLinesWithin(footer, width)
  })

  it('wraps Approval dialog command, reason, and buttons', () => {
    const body = renderApprovalModalContent(
      {
        approvalId: 'appr_wrap_1234567890',
        tool: 'shell',
        command: 'rm -rf ./dist ./build ./coverage ./node_modules ./tmp-cache',
        reason: 'destructive local delete of generated build artifacts and caches',
      },
      40,
    )

    expect(body).toContain('destructive local delete')
    expect(body).toContain('./node_modules')
    expect(body).toContain('[y] Allow Once')
    expectAllLinesWithin(body, 40)
  })

  it('wraps Sessions rows and header at narrow widths', () => {
    const sessions: SavedSessionSummary[] = [
      {
        sessionId: 'sess_recent_1234567890',
        repoRoot: '/tmp/repo',
        status: 'idle',
        turnCount: 4,
        updatedAt: '2026-12-27T00:00:00.000Z',
        lastPrompt:
          'Refactor the authentication module and add comprehensive regression tests for token refresh',
        activeInDaemon: false,
      },
    ]
    const ctrl = new SessionsModalController({
      sessions,
      currentSessionId: 'sess_recent_1234567890',
      sessionsDir: '/tmp/very/long/path/to/kreeya/sessions/directory',
    })
    const width = 48
    const body = ctrl.renderContent(width, 10, Date.parse('2026-12-27T00:01:00.000Z'))

    expect(body).toContain('sess_recent_1234567890')
    expect(body.replace(/\s+/g, ' ')).toContain('comprehensive regression tests')
    expect(body.replace(/\s+/g, ' ')).toContain('Ctrl+N New session')
    expectAllLinesWithin(body, width)
  })

  it('wraps Agents rows and header at narrow widths', () => {
    const agents: SubagentSummary[] = [
      {
        sessionId: 'sub_run_1234567890',
        parentSessionId: 'root-1',
        rootSessionId: 'root-1',
        depth: 1,
        mode: 'isolated-write',
        role: 'coder',
        task: 'Refactor the authentication module and add comprehensive regression tests for token refresh',
        status: 'running',
        startedAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:30.000Z',
        outputPreview: 'Working...',
      },
    ]
    const ctrl = new AgentsModalController(agents)
    const width = 48
    const body = ctrl.renderContent(width, 10, Date.parse('2026-12-27T00:01:00.000Z'))

    expect(body).toContain('sub_run_1234567890')
    expect(body.replace(/\s+/g, ' ')).toContain('comprehensive regression tests')
    expect(body.replace(/\s+/g, ' ')).toContain('Clean up worktree')
    expectAllLinesWithin(body, width)
  })

  it('wraps auto-suggest popup lines to the popup width', () => {
    const suggest = new AutoSuggestEngine()
    suggest.update('/', { pendingSkills: [], history: [] })
    const width = 40
    const popup = suggest.formatPopup(10, width)
    expect(popup.length).toBeGreaterThan(0)
    expectAllLinesWithin(popup, width)
  })
})
