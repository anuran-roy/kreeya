import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthStoreService } from './auth-store'

describe('AuthStoreService tool credentials', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('resolves search keys but keeps them out of listConfiguredProviders', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-auth-'))
    cleanups.push(async () => {
      await fs.rm(home, { recursive: true, force: true })
    })
    const ctx = new Context()
    const store = new AuthStoreService(ctx, home)
    await store.setSecret('brave', 'brave-key')
    await store.setSecret('openai', 'openai-key')

    expect(await store.resolveSecret('brave')).toBe('brave-key')
    expect(await store.listConfiguredProviders()).toContain('openai')
    expect(await store.listConfiguredProviders()).not.toContain('brave')
    expect(await store.listConfiguredToolKeys()).toContain('brave')
    expect(await store.listConfiguredToolKeys()).not.toContain('openai')
  })
})
