import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { KreeyaConfig, KreeyaConfigSchema } from '@kreeya/protocol'
import { classifyConfigDiff, ConfigDiffSignal, mergeMonotonic } from './merge.js'

declare module 'cordis' {
  interface Context {
    config: ConfigService
  }
}

export interface ConfigSnapshot {
  generation: number
  hash: string
  config: Readonly<KreeyaConfig>
}

export interface ConfigReloadResult {
  ok: boolean
  signal: ConfigDiffSignal | { level: 'error'; reason: string }
  snapshot: ConfigSnapshot
  warnings: string[]
}

export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === '~') return homeDir
  if (p.startsWith('~/')) return path.join(homeDir, p.slice(2))
  return p
}

export function hashConfig(cfg: KreeyaConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex')
}

function deepFreeze<T>(obj: T): Readonly<T> {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val)
    }
  }
  return obj
}

export interface ConfigServiceOptions {
  kreeyaHome: string
  repoRoot?: string
  onReload?: (result: ConfigReloadResult) => void | Promise<void>
  watchDebounceMs?: number
}

export class ConfigService extends Service {
  private generation = 0
  private active: KreeyaConfig
  private activeHash: string
  private watcher: fs.FSWatcher | null = null
  private debounceTimer: NodeJS.Timeout | null = null

  constructor(
    ctx: Context,
    private readonly opts: ConfigServiceOptions,
  ) {
    super(ctx, 'config')
    this.active = KreeyaConfigSchema.parse({})
    this.activeHash = hashConfig(this.active)
  }

  getSnapshot(): ConfigSnapshot {
    return {
      generation: this.generation,
      hash: this.activeHash,
      config: deepFreeze(structuredClone(this.active)),
    }
  }

  private async readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
    const raw = await fsp.readFile(filePath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (raw === null) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Config file must contain a JSON object: ${filePath}`)
    }
    return parsed as Record<string, unknown>
  }

  async isTrustedRepo(repoRoot: string): Promise<boolean> {
    const registryPath = path.join(this.opts.kreeyaHome, 'trusted-repos.json')
    const raw = await fsp.readFile(registryPath, 'utf8').catch(() => null)
    if (!raw) return false
    try {
      const parsed = JSON.parse(raw) as unknown
      const realRepo = await fsp.realpath(repoRoot).catch(() => repoRoot)
      const repoHash = crypto.createHash('sha256').update(realRepo).digest('hex')
      if (Array.isArray(parsed)) {
        return parsed.includes(realRepo) || parsed.includes(repoHash)
      }
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>
        return Boolean(record[realRepo] || record[repoHash])
      }
      return false
    } catch {
      return false
    }
  }

  async trustRepo(repoRoot: string): Promise<string> {
    const registryPath = path.join(this.opts.kreeyaHome, 'trusted-repos.json')
    const realRepo = await fsp.realpath(repoRoot).catch(() => repoRoot)
    const repoHash = crypto.createHash('sha256').update(realRepo).digest('hex')
    const raw = await fsp.readFile(registryPath, 'utf8').catch(() => null)
    let list: string[] = []
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === 'string')
      } catch {
        list = []
      }
    }
    if (!list.includes(repoHash)) list.push(repoHash)
    await this.writeJsonAtomic(registryPath, list)
    return repoHash
  }

  private async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
    const handle = await fsp.open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      await fsp.rename(tmp, filePath)
    } catch (err) {
      await handle.close().catch(() => {})
      await fsp.rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  }

  /**
   * Validates and atomically writes a config patch for global or repo scope.
   * Rejects non-monotonic security escalations before writing to disk.
   */
  async applyConfigPatch(
    scope: 'global' | 'repo',
    patch: Record<string, unknown>,
    repoRoot = this.opts.repoRoot,
  ): Promise<ConfigReloadResult> {
    const globalPath = path.join(this.opts.kreeyaHome, 'config.json')
    const globalRaw = (await this.readJsonFile(globalPath)) ?? {}
    const globalCfg = KreeyaConfigSchema.parse(globalRaw)

    if (scope === 'global') {
      const mergedGlobal = deepMergeObjects(globalRaw, patch)
      try {
        KreeyaConfigSchema.parse(mergedGlobal)
      } catch (err) {
        return {
          ok: false,
          signal: { level: 'error', reason: (err as Error).message },
          snapshot: this.getSnapshot(),
          warnings: [],
        }
      }
      await this.writeJsonAtomic(globalPath, mergedGlobal)
      return this.loadAndStage(repoRoot)
    }

    if (!repoRoot) {
      return {
        ok: false,
        signal: { level: 'error', reason: 'repoRoot is required for repo-scoped config_patch' },
        snapshot: this.getSnapshot(),
        warnings: [],
      }
    }

    const trusted = await this.isTrustedRepo(repoRoot)
    const repoPath = path.join(repoRoot, '.kreeya', 'config.json')
    const existingRepoRaw = (await this.readJsonFile(repoPath)) ?? {}
    const candidateRepoRaw = deepMergeObjects(existingRepoRaw, patch)

    // Validate schema (including strict #RRGGBB hex rules even before untrusted stripping)
    // and enforce monotonic merge against global config BEFORE writing
    try {
      mergeMonotonic(globalCfg, candidateRepoRaw, true)
      mergeMonotonic(globalCfg, candidateRepoRaw, trusted)
    } catch (err) {
      return {
        ok: false,
        signal: { level: 'error', reason: (err as Error).message },
        snapshot: this.getSnapshot(),
        warnings: [],
      }
    }

    await this.writeJsonAtomic(repoPath, candidateRepoRaw)
    return this.loadAndStage(repoRoot)
  }

  async loadAndStage(repoRoot = this.opts.repoRoot): Promise<ConfigReloadResult> {
    const warnings: string[] = []
    try {
      const globalPath = path.join(this.opts.kreeyaHome, 'config.json')
      const globalRaw = await this.readJsonFile(globalPath)
      let staged = KreeyaConfigSchema.parse(globalRaw ?? {})

      if (repoRoot) {
        const repoConfigPath = path.join(repoRoot, '.kreeya', 'config.json')
        const repoRaw = await this.readJsonFile(repoConfigPath)
        if (repoRaw) {
          const trusted = await this.isTrustedRepo(repoRoot)
          if (!trusted && 'rootServices' in repoRaw) {
            warnings.push(
              `Stripped untrusted rootServices from ${repoConfigPath} (repo not in trusted-repos.json)`,
            )
          }
          staged = mergeMonotonic(staged, repoRaw, trusted)
        }
      }

      const prev = this.active
      const signal = classifyConfigDiff(prev, staged)
      if (signal.level !== 'none') {
        this.active = staged
        this.generation += 1
        this.activeHash = hashConfig(staged)
      }

      return {
        ok: true,
        signal,
        snapshot: this.getSnapshot(),
        warnings,
      }
    } catch (err) {
      return {
        ok: false,
        signal: { level: 'error', reason: (err as Error).message },
        snapshot: this.getSnapshot(),
        warnings,
      }
    }
  }

  startWatching() {
    const globalPath = path.join(this.opts.kreeyaHome, 'config.json')
    const dir = path.dirname(globalPath)
    if (!fs.existsSync(dir)) return

    const debounceMs = this.opts.watchDebounceMs ?? 150
    this.watcher = fs.watch(dir, (_eventType, filename) => {
      if (filename && filename !== 'config.json') return
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(async () => {
        const result = await this.loadAndStage()
        await this.opts.onReload?.(result)
      }, debounceMs)
    })

    this.ctx.effect(() => () => {
      this.stopWatching()
    })
  }

  stopWatching() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.watcher?.close()
    this.watcher = null
  }
}

function deepMergeObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, val] of Object.entries(patch)) {
    const prev = out[key]
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      prev &&
      typeof prev === 'object' &&
      !Array.isArray(prev)
    ) {
      out[key] = deepMergeObjects(prev as Record<string, unknown>, val as Record<string, unknown>)
    } else {
      out[key] = val
    }
  }
  return out
}
