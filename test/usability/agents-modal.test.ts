import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentsModalController,
  AutoSuggestEngine,
  dispatchCliInput,
  KreeyaIpcClient,
  SubagentInspectController,
} from '@kreeya/cli'
import { KreeyaDaemon, stripToolNoticeLines } from '@kreeya/daemon'
import { DaemonPushEvent, SubagentSummary } from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-agents-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'README.md'), '# Agents Test\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

describe('/agents dialog and read-only subagent progress view', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('sorts running subagents first, updates live, and uses Esc/Backspace to exit and x to interrupt in read-only inspect mode', () => {
    const olderDone: SubagentSummary = {
      sessionId: 'sub_done1',
      parentSessionId: 'root-1',
      rootSessionId: 'root-1',
      depth: 1,
      mode: 'readonly',
      task: 'Inspect config files',
      status: 'completed',
      startedAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:01:00.000Z',
      outputPreview: 'Done.',
    }
    const activeRun: SubagentSummary = {
      sessionId: 'sub_run1',
      parentSessionId: 'root-1',
      rootSessionId: 'root-1',
      depth: 1,
      mode: 'isolated-write',
      role: 'coder',
      task: 'Refactor auth module',
      status: 'running',
      startedAt: '2026-12-27T00:00:30.000Z',
      updatedAt: '2026-12-27T00:00:45.000Z',
      outputPreview: 'Reading auth.ts...',
    }

    const modal = new AgentsModalController([olderDone, activeRun])
    expect(modal.getSelected()?.sessionId).toBe('sub_run1')
    const rendered = modal.renderContent(90, 10, Date.parse('2026-12-27T00:01:10.000Z'))
    expect(rendered).toContain('Subagents (2 total · 1 running)')
    expect(rendered).toContain('sub_run1')
    expect(rendered).toContain('isolated-write/coder')

    modal.moveSelection(1)
    expect(modal.getSelected()?.sessionId).toBe('sub_done1')

    // Read-only inspect controller: Esc always returns to parent; `x` interrupts once
    const inspect = new SubagentInspectController({
      summary: activeRun,
      output: 'Step 1',
      thinking: 'Planning...',
    })
    expect(inspect.renderFooter(200)).toContain('Typing disabled')
    expect(inspect.renderFooter(200)).toContain('Esc/Backspace Back to main session')
    expect(inspect.renderFooter(200)).toContain('x Interrupt subagent')
    expect(inspect.handleEscape()).toBe('exit')
    expect(inspect.interruptRequested).toBe(false)
    expect(inspect.requestInterrupt()).toBe(true)
    expect(inspect.renderFooter(200)).toContain('Interrupting sub_run1')
    expect(inspect.requestInterrupt()).toBe(false)
    expect(inspect.handleEscape()).toBe('exit')

    // Completed subagent exits immediately on Esc
    const inspectDone = new SubagentInspectController({
      summary: olderDone,
      output: 'Done.',
      thinking: '',
    })
    expect(inspectDone.renderFooter(200)).toContain('Esc/Backspace Back to main session')
    expect(inspectDone.requestInterrupt()).toBe(false)
    expect(inspectDone.handleEscape()).toBe('exit')

    // AutoSuggest suggests /agents
    const suggest = new AutoSuggestEngine()
    suggest.update('/ag', { pendingSkills: [], history: [] })
    expect(suggest.suggestions.some((s) => s.value === '/agents')).toBe(true)

    // stripToolNoticeLines strips UI-only `> tool ...` lines so LLMs never mimic them as plain text
    const cleaned = stripToolNoticeLines(
      'Checking state.\n> tool `spawn_subagent` (sub_123): ok\n\n> tool `git_status`: ok\n\nDone.',
    )
    expect(cleaned).toBe('Checking state.\n\nDone.')
  })

  it('streams live subagent_update + subagent_delta events over IPC, supports list/get, and interrupts individual subagents cleanly', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-agents-home-'))

    let childStreamRes: http.ServerResponse | null = null
    let callCount = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          callCount += 1
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>
            stream?: boolean
          }
          const lastMsg = parsed.messages[parsed.messages.length - 1]

          // Parent turn spawns a subagent
          if (lastMsg.role === 'user' && lastMsg.content === 'START_SUBAGENT') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: 'tc_sub_1',
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({
                              task: 'LONG_STREAMING_CHILD',
                              mode: 'readonly',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // Child subagent streams SSE chunks and stays open until interrupted via Esc/interrupt_subagent
          if (lastMsg.role === 'user' && lastMsg.content === 'LONG_STREAMING_CHILD') {
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            })
            childStreamRes = res
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: 'Working on step 1... ' }, finish_reason: null }],
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: 'step 2...' }, finish_reason: null }],
              })}\n\n`,
            )
            // Keep open until client aborts
            req.on('close', () => {
              res.end()
            })
            return
          }

          // Final parent summary after subagent completes/interrupts
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `Parent observed: ${lastMsg.content}` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/agents-test',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      childStreamRes?.end()
      await daemon.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/agents-test' } }, repo)
    await client.createSession(repo, 'agents-root-1')

    // /agents command dispatches openModal: 'agents'
    const cmdRes = await dispatchCliInput(client, 'agents-root-1', '/agents')
    expect(cmdRes.openModal).toBe('agents')

    const updates: Array<Extract<DaemonPushEvent, { event: 'subagent_update' }>> = []
    const deltas: Array<Extract<DaemonPushEvent, { event: 'subagent_delta' }>> = []

    let sawChildDeltaResolve: (() => void) | null = null
    const sawChildDelta = new Promise<void>((resolve) => {
      sawChildDeltaResolve = resolve
    })

    const conn = await client.attach('agents-root-1', (ev) => {
      if (ev.event === 'subagent_update') updates.push(ev)
      if (ev.event === 'subagent_delta') {
        deltas.push(ev)
        if (deltas.map((d) => d.text).join('').includes('step 2...')) {
          sawChildDeltaResolve?.()
        }
      }
    })

    // Fire parent turn (do not await yet — subagent will stay running while we inspect & interrupt it)
    const parentTurnPromise = client.sendPrompt('agents-root-1', 'START_SUBAGENT')

    // Wait until the subagent has streamed both chunks
    await sawChildDelta

    // 1. listSubagents shows the running subagent
    const listed = await client.listSubagents('agents-root-1')
    expect(listed.subagents.length).toBe(1)
    const sub = listed.subagents[0]
    expect(sub.status).toBe('running')
    expect(sub.task).toBe('LONG_STREAMING_CHILD')

    // 2. getSubagent returns full buffered output so far
    const detail = await client.getSubagent('agents-root-1', sub.sessionId)
    expect(detail.output).toContain('Working on step 1...')
    expect(detail.output).toContain('step 2...')

    // 3. Interrupt the individual subagent (simulating Esc in read-only subagent view)
    const interruptRes = await client.interruptSubagent('agents-root-1', sub.sessionId, 'user pressed Esc')
    expect(interruptRes.interrupted).toBe(true)

    // 4. Parent turn completes cleanly after subagent interruption
    const parentRes = await parentTurnPromise
    conn.detach()

    expect(parentRes.response).toContain('"interrupted":true')
    expect(updates.some((u) => u.subagent.status === 'running')).toBe(true)
    expect(updates.some((u) => u.subagent.status === 'interrupted')).toBe(true)
    expect(callCount).toBeGreaterThanOrEqual(2)
  })

  it('inherits parent model in spawn_subagent by default and overrides it when model argument is provided', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-submodel-home-'))

    const seenModelsByPrompt: Array<{ prompt: string; model: string }> = []
    let tcSeq = 0
    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            model: string
            messages: Array<{ role: string; content: string }>
          }
          const lastMsg = parsed.messages[parsed.messages.length - 1]
          seenModelsByPrompt.push({ prompt: lastMsg.content, model: parsed.model })

          if (lastMsg.role === 'user' && lastMsg.content === 'SPAWN_INHERIT') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({ task: 'CHILD_INHERIT', mode: 'readonly' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          if (lastMsg.role === 'user' && lastMsg.content === 'SPAWN_OVERRIDE') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({
                              task: 'CHILD_OVERRIDE',
                              mode: 'readonly',
                              model: 'openrouter/child-fast-model',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `ok(${parsed.model})` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    for (const id of ['openrouter/parent-model', 'openrouter/child-fast-model']) {
      daemon.llm.registerModel({
        id,
        provider: 'openrouter',
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        authRef: 'openrouter',
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        supportsThinking: false,
        cacheStyle: 'auto-prefix',
        pricingPerMTok: { input: 1, output: 2 },
      })
    }
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/parent-model' } }, repo)
    await client.createSession(repo, 'submodel-root')

    // 1. Default: child inherits parent model
    await client.sendPrompt('submodel-root', 'SPAWN_INHERIT')
    const inheritCall = seenModelsByPrompt.find((e) => e.prompt === 'CHILD_INHERIT')
    expect(inheritCall?.model).toBe('parent-model')

    // 2. Explicit model argument: child uses overridden model while parent stays on parent-model
    await client.sendPrompt('submodel-root', 'SPAWN_OVERRIDE')
    const overrideCall = seenModelsByPrompt.find((e) => e.prompt === 'CHILD_OVERRIDE')
    expect(overrideCall?.model).toBe('child-fast-model')
  })

  it('returns worktree & diff details from spawn_subagent, supports multi-turn message_subagent, applies changes via apply_subagent_changes, and cleans up on session close', async () => {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-submsg-home-'))

    const captured: { spawnPayload: Record<string, unknown> | null } = { spawnPayload: null }
    let childTurn2SawPriorHistory = false
    let tcSeq = 0

    const mockLlm = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        let body = ''
        req.on('data', (c) => {
          body += c.toString('utf8')
        })
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            messages: Array<{ role: string; content: string }>
          }
          const lastMsg = parsed.messages[parsed.messages.length - 1]

          // Parent Turn 1: spawn isolated-write subagent
          if (lastMsg.role === 'user' && lastMsg.content === 'RUN_MULTI_TURN_SUBAGENT') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'spawn_subagent',
                            arguments: JSON.stringify({
                              task: 'CHILD_STEP_1',
                              mode: 'isolated-write',
                              role: 'coder',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // Child Turn 1: write a new file and edit README.md
          if (lastMsg.role === 'user' && lastMsg.content === 'CHILD_STEP_1') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'sub-note.txt',
                              content: 'draft-v1\n',
                            }),
                          },
                        },
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'edit_file',
                            arguments: JSON.stringify({
                              path: 'README.md',
                              target: '# Agents Test',
                              replacement: '# Agents Test (updated by subagent)',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // Parent receives spawn_subagent result -> send follow-up via message_subagent
          if (lastMsg.role === 'tool' && lastMsg.content.includes('"worktreePath"')) {
            const payload = JSON.parse(lastMsg.content) as Record<string, unknown>
            if (!captured.spawnPayload) {
              captured.spawnPayload = payload
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(
                JSON.stringify({
                  choices: [
                    {
                      message: {
                        content: '',
                        tool_calls: [
                          {
                            id: `tc_${++tcSeq}`,
                            type: 'function',
                            function: {
                              name: 'message_subagent',
                              arguments: JSON.stringify({
                                subagentId: payload.sessionId,
                                message: 'CHILD_STEP_2',
                              }),
                            },
                          },
                        ],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 5 },
                }),
              )
              return
            }

            // Second tool result (from message_subagent) -> call apply_subagent_changes
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'apply_subagent_changes',
                            arguments: JSON.stringify({
                              subagentId: payload.sessionId,
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          // Child Turn 2: verify prior history is present and update sub-note.txt in the SAME worktree
          if (lastMsg.role === 'user' && lastMsg.content === 'CHILD_STEP_2') {
            childTurn2SawPriorHistory = parsed.messages.some(
              (m) => m.role === 'user' && m.content.includes('CHILD_STEP_1'),
            )
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: `tc_${++tcSeq}`,
                          type: 'function',
                          function: {
                            name: 'edit_file',
                            arguments: JSON.stringify({
                              path: 'sub-note.txt',
                              target: 'draft-v1',
                              replacement: 'final-v2',
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              }),
            )
            return
          }

          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ message: { content: `DONE: ${lastMsg.content}` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()))
    const port = (mockLlm.address() as { port: number }).port

    const daemon = new KreeyaDaemon({ kreeyaHome: home, repoRoot: repo })
    daemon.llm.registerModel({
      id: 'openrouter/multi-sub',
      provider: 'openrouter',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      authRef: 'openrouter',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      supportsThinking: false,
      cacheStyle: 'auto-prefix',
      pricingPerMTok: { input: 1, output: 2 },
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()))
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })

    const client = new KreeyaIpcClient(daemon.socketPath)
    await client.setAuth('openrouter', 'sk-or-v1-testkey12345')
    await client.configPatch('global', { preferences: { model: 'openrouter/multi-sub' } }, repo)
    const session = await client.createSession(repo, 'submsg-root')
    await client.slash('submsg-root', '/trust')

    const res = await client.sendPrompt('submsg-root', 'RUN_MULTI_TURN_SUBAGENT')

    // 1. spawn_subagent returned worktreePath, changedFiles, untrackedFiles, patchPath, diffBytes, model
    //    (raw diff is omitted by default to avoid bloating parent context; full diff is written to patchPath)
    expect(captured.spawnPayload).not.toBeNull()
    expect(typeof captured.spawnPayload?.worktreePath).toBe('string')
    expect(captured.spawnPayload?.changedFiles).toEqual(['README.md'])
    expect(captured.spawnPayload?.untrackedFiles).toEqual(['sub-note.txt'])
    expect(captured.spawnPayload?.diff).toBeUndefined()
    expect(Number(captured.spawnPayload?.diffBytes)).toBeGreaterThan(0)
    expect(typeof captured.spawnPayload?.patchPath).toBe('string')
    expect(await fs.readFile(String(captured.spawnPayload?.patchPath), 'utf8')).toContain(
      'updated by subagent',
    )
    expect(captured.spawnPayload?.model).toBe('openrouter/multi-sub')

    // 2. Child Turn 2 saw prior conversation history and edited sub-note.txt in the SAME worktree
    expect(childTurn2SawPriorHistory).toBe(true)

    // 3. apply_subagent_changes merged both README.md and updated sub-note.txt into parent worktree
    expect(res.response).toContain('README.md')
    expect(res.response).toContain('sub-note.txt')
    expect(await fs.readFile(path.join(session.worktreePath, 'README.md'), 'utf8')).toContain(
      'updated by subagent',
    )
    expect(await fs.readFile(path.join(session.worktreePath, 'sub-note.txt'), 'utf8')).toBe(
      'final-v2\n',
    )

    // 4. Child worktree is retained after apply until explicitly cleaned via cleanupSubagent IPC
    const childWt = String(captured.spawnPayload?.worktreePath)
    const childId = String(captured.spawnPayload?.sessionId)
    expect(await fs.stat(childWt).then((s) => s.isDirectory())).toBe(true)

    const cleanRes1 = await client.cleanupSubagent('submsg-root', childId)
    expect(cleanRes1.cleaned).toBe(true)
    const existsAfterCleanup = await fs
      .stat(childWt)
      .then(() => true)
      .catch(() => false)
    expect(existsAfterCleanup).toBe(false)

    // Calling cleanupSubagent a second time is idempotent
    const cleanRes2 = await client.cleanupSubagent('submsg-root', childId)
    expect(cleanRes2.cleaned).toBe(false)

    await client.closeSession('submsg-root')
  })
})
