import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { dispatchCliInput, type KreeyaIpcClient } from '@kreeya/cli'
import {
  KreeyaDaemon,
  buildUserMessageContent,
  reconstructHistoryFromEvents,
  userContentImageCount,
  userContentText,
  userContentTokenEstimate,
  type TurnContext,
} from '@kreeya/daemon'
import {
  formatUserMessageDisplay,
  PROMPT_IMAGE_MAX_COUNT,
  type IpcRequest,
  type IpcResponse,
  type PromptImageAttachment,
  type SessionEvent,
} from '@kreeya/protocol'
import { runHardenedGit } from '@kreeya/workspace'

// 1x1 transparent PNG
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const PNG_SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex')

const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64')
const JPEG_SHA256 = crypto
  .createHash('sha256')
  .update(Buffer.from(JPEG_BASE64, 'base64'))
  .digest('hex')

async function initTempGitRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-attach-git-'))
  await runHardenedGit(dir, ['init'])
  await fs.writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8')
  await runHardenedGit(dir, ['add', '.'])
  await runHardenedGit(dir, ['commit', '-m', 'init'], {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@local',
  })
  return dir
}

async function readEvents(home: string, sessionId: string): Promise<SessionEvent[]> {
  const raw = await fs
    .readFile(path.join(home, 'sessions', sessionId, 'events.jsonl'), 'utf8')
    .catch(() => '')
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionEvent)
}

async function readHistory(home: string): Promise<Array<{ prompt: string; sessionId: string }>> {
  const raw = await fs.readFile(path.join(home, 'history.jsonl'), 'utf8').catch(() => '')
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { prompt: string; sessionId: string })
}

/**
 * Drives the daemon's real IPC request handler in-process (no socket bind), so the request
 * schema, attachment validation, persistence, and error-code mapping are all exercised.
 */
type RawIpc = { handleRawIpc(line: string): Promise<IpcResponse> }

describe('prompt image attachments (send_prompt → persist → replay)', () => {
  const cleanups: Array<() => Promise<void>> = []
  // A harness that pins GIT_DIR/GIT_WORK_TREE in the environment would redirect the temp
  // repos created below; clear them for this worker and restore afterwards.
  const savedGitEnv: Record<string, string | undefined> = {}
  const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'] as const

  beforeAll(() => {
    for (const key of GIT_ENV_KEYS) {
      savedGitEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterAll(() => {
    for (const key of GIT_ENV_KEYS) {
      if (savedGitEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedGitEnv[key]
    }
  })

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  async function startDaemon(): Promise<{
    daemon: KreeyaDaemon
    home: string
    repo: string
    contexts: TurnContext[]
    ipc: (req: IpcRequest) => Promise<IpcResponse>
  }> {
    const repo = await initTempGitRepo()
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-attach-home-'))
    const contexts: TurnContext[] = []
    const daemon = new KreeyaDaemon({
      kreeyaHome: home,
      repoRoot: repo,
      turnHandler: async (ctx) => {
        contexts.push(ctx)
        return `ack:${ctx.turn}`
      },
    })
    cleanups.push(async () => {
      await daemon.stop().catch(() => {})
      await fs.rm(repo, { recursive: true, force: true })
      await fs.rm(home, { recursive: true, force: true })
    })
    await daemon.createSession(repo, 'attach-e2e')
    const raw = daemon as unknown as RawIpc
    const ipc = (req: IpcRequest) => raw.handleRawIpc(JSON.stringify(req))
    return { daemon, home, repo, contexts, ipc }
  }

  async function sendPrompt(
    ipc: (req: IpcRequest) => Promise<IpcResponse>,
    prompt: string,
    attachments?: PromptImageAttachment[],
  ): Promise<IpcResponse> {
    return ipc({ op: 'send_prompt', sessionId: 'attach-e2e', prompt, ...(attachments ? { attachments } : {}) })
  }

  it('sends image blocks to the turn handler, persists blobs, and records a compact ref', async () => {
    const { home, contexts, ipc } = await startDaemon()

    const res = await sendPrompt(ipc, 'What is in this image?', [
      { mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' },
    ])
    expect(res).toMatchObject({ ok: true, data: { response: 'ack:1', turn: 1 } })

    // The turn handler receives a canonical image block alongside the prompt text.
    expect(contexts).toHaveLength(1)
    expect(contexts[0].prompt).toBe('What is in this image?')
    expect(contexts[0].attachments).toEqual([
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' },
    ])

    // Bytes are stored content-addressed under the session directory.
    const blobPath = path.join(home, 'sessions', 'attach-e2e', 'attachments', PNG_SHA256)
    expect(Buffer.from(await fs.readFile(blobPath)).equals(PNG_BYTES)).toBe(true)

    // events.jsonl only keeps a small reference, not the base64 payload.
    const events = await readEvents(home, 'attach-e2e')
    const userEvent = events.find((e) => e.type === 'user_message')
    expect(userEvent).toMatchObject({
      type: 'user_message',
      turn: 1,
      text: 'What is in this image?',
      attachments: [
        { sha256: PNG_SHA256, mediaType: 'image/png', bytes: PNG_BYTES.byteLength, name: 'shot.png' },
      ],
    })
    expect(JSON.stringify(userEvent)).not.toContain(PNG_BASE64)
  })

  it('replays earlier images into the history of later turns', async () => {
    const { contexts, ipc } = await startDaemon()

    await sendPrompt(ipc, 'first', [{ mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' }])
    await sendPrompt(ipc, 'and now?')

    expect(contexts).toHaveLength(2)
    expect(contexts[1].attachments).toBeUndefined()
    const history = contexts[1].history
    const firstUser = history.find((m) => m.role === 'user')
    expect(firstUser).toBeDefined()
    expect(Array.isArray(firstUser!.content)).toBe(true)
    const blocks = firstUser!.content as Array<Record<string, unknown>>
    expect(blocks[0]).toEqual({ type: 'text', text: 'first' })
    expect(blocks[1]).toEqual({
      type: 'image',
      mediaType: 'image/png',
      data: PNG_BASE64,
      name: 'shot.png',
    })
  })

  it('accepts an image-only prompt (empty text) and shows a marker in the transcript', async () => {
    const { contexts, home, ipc } = await startDaemon()

    const sent = await sendPrompt(ipc, '', [{ mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' }])
    expect(sent).toMatchObject({ ok: true, data: { response: 'ack:1' } })
    expect(contexts[0].prompt).toBe('')
    expect(contexts[0].attachments?.[0]).toMatchObject({ type: 'image', data: PNG_BASE64 })

    // Resume transcript shows the image marker instead of an empty user bubble.
    const resumed = await ipc({ op: 'resume_session', sessionId: 'attach-e2e' })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    const transcript = (resumed.data as { transcript: Array<{ role: string; text: string }> })
      .transcript
    const userEntry = transcript.find((e) => e.role === 'user')
    expect(userEntry?.text).toBe(
      formatUserMessageDisplay('', [
        { name: 'shot.png', mediaType: 'image/png', bytes: PNG_BYTES.byteLength },
      ]),
    )
    expect(userEntry?.text).toContain('shot.png')

    // Prompt history stores a human-readable summary rather than an empty line.
    const history = await readHistory(home)
    expect(history.some((h) => h.prompt === '[image attached]')).toBe(true)
  })

  it('keeps the typed prompt in history when images are attached to it', async () => {
    const { home, ipc } = await startDaemon()
    await sendPrompt(ipc, 'describe this screenshot', [
      { mediaType: 'image/png', data: PNG_BASE64 },
    ])
    const history = await readHistory(home)
    expect(history.some((h) => h.prompt === 'describe this screenshot')).toBe(true)
    expect(history.some((h) => h.prompt.includes('[image'))).toBe(false)
  })

  it('rejects invalid attachments before recording anything', async () => {
    const { home, contexts, ipc } = await startDaemon()

    expect(
      await sendPrompt(ipc, 'bad', [{ mediaType: 'image/png', data: 'not-base64!' }]),
    ).toMatchObject({ ok: false, code: 'INVALID_ATTACHMENT' })

    expect(
      await sendPrompt(ipc, 'wrong type', [{ mediaType: 'image/png', data: JPEG_BASE64 }]),
    ).toMatchObject({ ok: false, code: 'INVALID_ATTACHMENT' })

    expect(
      await sendPrompt(
        ipc,
        'too many',
        Array.from({ length: PROMPT_IMAGE_MAX_COUNT + 1 }, () => ({
          mediaType: 'image/png' as const,
          data: PNG_BASE64,
        })),
      ),
    ).toMatchObject({ ok: false, code: 'IMAGE_LIMIT' })

    // Nothing reached the model, no events or history entries were written.
    expect(contexts).toHaveLength(0)
    const events = await readEvents(home, 'attach-e2e')
    expect(events.filter((e) => e.type === 'user_message')).toHaveLength(0)
    expect(await readHistory(home)).toEqual([])
    const state = await ipc({ op: 'get_session', sessionId: 'attach-e2e' })
    expect(state).toMatchObject({ ok: true, data: { turnCount: 0 } })
    // No orphaned blob from the rejected payloads.
    const blob = await fs
      .readFile(path.join(home, 'sessions', 'attach-e2e', 'attachments', PNG_SHA256))
      .catch(() => null)
    expect(blob).toBeNull()
  })

  it('accepts multiple images in one prompt and dedupes blobs by content', async () => {
    const { home, contexts, ipc } = await startDaemon()
    const attachments: PromptImageAttachment[] = [
      { mediaType: 'image/png', data: PNG_BASE64, name: 'a.png' },
      { mediaType: 'image/jpeg', data: JPEG_BASE64, name: 'b.jpg' },
    ]
    await sendPrompt(ipc, 'compare', attachments)
    expect(contexts[0].attachments).toHaveLength(2)

    const events = await readEvents(home, 'attach-e2e')
    const userEvent = events.find((e) => e.type === 'user_message')
    if (userEvent?.type !== 'user_message') throw new Error('missing user event')
    expect(userEvent.attachments).toHaveLength(2)
    expect(userEvent.attachments?.[1].name).toBe('b.jpg')

    // Sending the same PNG again (different turn) reuses the same content-addressed blob.
    await sendPrompt(ipc, 'again', [{ mediaType: 'image/png', data: PNG_BASE64 }])
    const files = await fs.readdir(path.join(home, 'sessions', 'attach-e2e', 'attachments'))
    expect(files.sort()).toEqual([PNG_SHA256, JPEG_SHA256].sort())
  })

  it('dispatchCliInput forwards attachments from the TUI to send_prompt', async () => {
    const calls: Array<{ prompt: string; attachments?: PromptImageAttachment[] }> = []
    const client = {
      async sendPrompt(_sessionId: string, prompt: string, _turn?: number, opts?: { attachments?: PromptImageAttachment[] }) {
        calls.push({ prompt, attachments: opts?.attachments })
        return { response: 'ack:1', turn: 1 }
      },
    } as unknown as KreeyaIpcClient

    const res = await dispatchCliInput(client, 'attach-e2e', 'what is this?', [], [
      { mediaType: 'image/png', data: PNG_BASE64, name: 'pasted.png' },
    ])
    expect(res.output).toBe('ack:1')
    expect(calls).toEqual([
      {
        prompt: 'what is this?',
        attachments: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'pasted.png' }],
      },
    ])
  })

  it('dispatchCliInput sends an image-only prompt (blank text) but ignores images for slash commands', async () => {
    const calls: Array<{ prompt: string; attachments?: PromptImageAttachment[] }> = []
    const client = {
      async sendPrompt(_sessionId: string, prompt: string, _turn?: number, opts?: { attachments?: PromptImageAttachment[] }) {
        calls.push({ prompt, attachments: opts?.attachments })
        return { response: 'ack:1', turn: 1 }
      },
      async getSession(sessionId: string) {
        return {
          sessionId,
          mode: 'root',
          status: 'idle',
          worktreePath: '/tmp/wt',
          configGeneration: 1,
          turnCount: 0,
          breaker: { consecutiveBlocks: 0, sessionBlocks: 0 },
          approvedSkills: [],
        }
      },
    } as unknown as KreeyaIpcClient

    const imageOnly = await dispatchCliInput(client, 'attach-e2e', '   ', [], [
      { mediaType: 'image/png', data: PNG_BASE64 },
    ])
    expect(imageOnly.output).toBe('ack:1')
    expect(calls).toHaveLength(1)
    expect(calls[0].prompt).toBe('')

    // Blank text with no images is still a no-op.
    const blank = await dispatchCliInput(client, 'attach-e2e', '   ', [], [])
    expect(blank.output).toBe('')
    expect(calls).toHaveLength(1)

    // Slash commands never carry images.
    const slash = await dispatchCliInput(client, 'attach-e2e', '/status', [], [
      { mediaType: 'image/png', data: PNG_BASE64 },
    ])
    expect(slash.output.length).toBeGreaterThan(0)
    expect(calls).toHaveLength(1)
  })

  it('reconstructs history text safely when an attachment blob is missing', () => {
    const events: SessionEvent[] = [
      {
        type: 'user_message',
        turn: 1,
        text: 'look',
        ts: '2025-01-01T00:00:00.000Z',
        attachments: [
          { sha256: PNG_SHA256, mediaType: 'image/png', bytes: PNG_BYTES.byteLength, name: 'shot.png' },
        ],
      },
    ]
    // No resolver → no image blocks; the model still learns an image existed.
    const withoutBlob = reconstructHistoryFromEvents(events, 'model-x', 10_000)
    expect(withoutBlob).toHaveLength(1)
    const noBlobMsg = withoutBlob[0]
    if (noBlobMsg.role !== 'user') throw new Error('expected user message')
    expect(typeof noBlobMsg.content).toBe('string')
    expect(noBlobMsg.content as string).toContain('attached image no longer available')

    // Resolver returns the block → canonical array content.
    const withBlob = reconstructHistoryFromEvents(events, 'model-x', 10_000, () => ({
      type: 'image',
      mediaType: 'image/png',
      data: PNG_BASE64,
      name: 'shot.png',
    }))
    const blobMsg = withBlob[0]
    if (blobMsg.role !== 'user') throw new Error('expected user message')
    expect(blobMsg.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' },
    ])
  })

  it('builds and accounts for user content blocks without counting base64 as text tokens', () => {
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: PNG_BASE64 }
    expect(buildUserMessageContent('', [image])).toEqual([image])
    expect(buildUserMessageContent('hi', [image])).toEqual([{ type: 'text', text: 'hi' }, image])
    expect(buildUserMessageContent('hi', [])).toBe('hi')

    const content = buildUserMessageContent('describe', [image, { ...image, name: 'b.png' }])
    expect(userContentImageCount(content)).toBe(2)
    expect(userContentText(content)).toBe('describe')
    // 8 chars/4 → 2 tokens + 2 images × fixed 1600 — definitely not ~base64 length/4.
    expect(userContentTokenEstimate(content)).toBe(2 + 2 * 1600)
    expect(userContentTokenEstimate(content)).toBeLessThan(4000)
  })

  it('rejects images for supportsImages:false models without recording history, and degrades prior images after switching to a text-only model', async () => {
    const { daemon, home, repo, contexts, ipc } = await startDaemon()

    // Configure a vision model and a text-only model in host config.
    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify(
        {
          preferences: { model: 'openai/vision-model' },
          rootServices: {
            providers: {
              openai: {
                models: {
                  'vision-model': { supportsImages: true },
                  'text-only-model': { supportsImages: false },
                },
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    await daemon.reloadConfig(repo)

    // Turn 1 on vision model: image succeeds and is persisted.
    const t1 = await sendPrompt(ipc, 'check this chart', [
      { mediaType: 'image/png', data: PNG_BASE64, name: 'chart.png' },
    ])
    expect(t1).toMatchObject({ ok: true, data: { turn: 1 } })
    expect(contexts).toHaveLength(1)
    expect(contexts[0].attachments).toHaveLength(1)

    // Switch to text-only model.
    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify(
        {
          preferences: { model: 'openai/text-only-model' },
          rootServices: {
            providers: {
              openai: {
                models: {
                  'vision-model': { supportsImages: true },
                  'text-only-model': { supportsImages: false },
                },
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    await daemon.reloadConfig(repo)

    // Sending a NEW image to the text-only model must fail with UNSUPPORTED_MODEL and leave history untouched.
    const historyBefore = await readHistory(home)
    const rejected = await sendPrompt(ipc, 'should not be recorded', [
      { mediaType: 'image/png', data: PNG_BASE64, name: 'second.png' },
    ])
    expect(rejected).toMatchObject({ ok: false, code: 'UNSUPPORTED_MODEL' })
    expect(await readHistory(home)).toEqual(historyBefore)
    expect(contexts).toHaveLength(1)

    // Sending a text-only follow-up on the text-only model must succeed and degrade Turn 1's image
    // to text-only (no UserImageBlock in history).
    const t2 = await sendPrompt(ipc, 'follow up in text')
    expect(t2).toMatchObject({ ok: true, data: { turn: 2 } })
    expect(contexts).toHaveLength(2)
    const firstUserMsg = contexts[1].history.find((m) => m.role === 'user')
    expect(firstUserMsg).toBeDefined()
    expect(userContentImageCount(firstUserMsg!.content)).toBe(0)
    expect(userContentText(firstUserMsg!.content)).toContain('check this chart')
  })
})
