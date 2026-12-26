import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionState } from '@kreeya/protocol'
import { rehydrateAllSessions, SessionStore } from './store.js'

describe('SessionStore', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true })
    }
  })

  it('writes session.json atomically and appends events.jsonl, then rehydrates cleanly', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-store-'))
    tmpDirs.push(root)
    const sessionDir = path.join(root, 'sess-1')

    const ctx = new Context()
    const store = new SessionStore(ctx, sessionDir)

    const initial: SessionState = {
      sessionId: 'sess-1',
      parentSessionId: null,
      rootSessionId: 'sess-1',
      depth: 0,
      mode: 'root',
      repoRoot: '/tmp/repo',
      worktreePath: '/tmp/scratch/sess-1/worktree',
      scratchPath: '/tmp/scratch/sess-1',
      configGeneration: 1,
      configHash: 'abc123',
      turnCount: 0,
      breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
      approvedSkills: [],
      status: 'idle',
      updatedAt: new Date().toISOString(),
    }

    await store.init(initial)
    await store.appendEvent({
      type: 'turn_start',
      turn: 1,
      generation: 1,
      ts: new Date().toISOString(),
    })

    const state = await store.readState()
    expect(state?.sessionId).toBe('sess-1')

    const rehydrated = await rehydrateAllSessions(root)
    expect(rehydrated).toHaveLength(1)
    expect(rehydrated[0].state.sessionId).toBe('sess-1')
    expect(rehydrated[0].events).toHaveLength(1)
    expect(rehydrated[0].events[0].type).toBe('turn_start')
  })
})
