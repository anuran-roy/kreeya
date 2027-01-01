import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { CONFIG_SCHEMA_URL, KreeyaConfig, KreeyaConfigSchema } from '@kreeya/protocol'
import { classifyConfigDiff, ConfigDiffSignal, mergeMonotonic } from './merge'

declare module 'cordis' {
  interface Context {
    config: ConfigService
  }
  interface Events {
    'config/reloaded'(result: ConfigReloadResult): void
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
  writtenPath?: string
}

export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === '~') return homeDir
  if (p.startsWith('~/')) return path.join(homeDir, p.slice(2))
  return p
}

export function hashConfig(cfg: KreeyaConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex')
}

/**
 * Strips JSONC single-line (`// ...`), block (`/* ... *\/`), and trailing commas outside
 * double-quoted strings while preserving newlines so JSON parse error positions stay accurate.
 */
export function stripJsonComments(input: string): string {
  let out = ''
  let i = 0
  let inString = false
  let escaped = false

  while (i < input.length) {
    const ch = input[i]
    const next = input[i + 1]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n' || input[i] === '\r') out += input[i]
        i++
      }
      i += 2
      continue
    }

    out += ch
    i++
  }

  // Strip trailing commas before `}` or `]` outside strings
  let cleaned = ''
  inString = false
  escaped = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k])) k++
      if (out[k] === '}' || out[k] === ']') {
        continue
      }
    }
    cleaned += ch
  }
  return cleaned
}

/** Parses strict JSON or JSONC (single-line/block comments and trailing commas). */
export function parseJsonc(raw: string): unknown {
  return JSON.parse(stripJsonComments(raw))
}

const CONFIG_FILENAMES = ['config.json', 'config.jsonc'] as const

/** Resolves an existing `config.json` or `config.jsonc` inside `dir`, defaulting to `config.json`. */
function resolveConfigFileInDir(dir: string): string {
  for (const name of CONFIG_FILENAMES) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return path.join(dir, 'config.json')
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
  private patchChain: Promise<unknown> = Promise.resolve()

  constructor(
    ctx: Context,
    private readonly opts: ConfigServiceOptions,
  ) {
    super(ctx, 'config')
    this.active = KreeyaConfigSchema.parse({})
    this.activeHash = hashConfig(this.active)
  }

  /** Serializes config read-modify-write operations so concurrent patches never clobber each other. */
  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.patchChain.then(fn, fn)
    this.patchChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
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
    const parsed = parseJsonc(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Config file must contain a JSON object: ${filePath}`)
    }
    return parsed as Record<string, unknown>
  }

  async isTrustedRepo(repoRoot: string): Promise<boolean> {
    return this.isTrustedRepoSync(repoRoot)
  }

  isTrustedRepoSync(repoRoot: string): boolean {
    const registryPath = path.join(this.opts.kreeyaHome, 'trusted-repos.json')
    let raw: string
    try {
      raw = fs.readFileSync(registryPath, 'utf8')
    } catch {
      return false
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      let realRepo = repoRoot
      try {
        realRepo = fs.realpathSync(repoRoot)
      } catch {
        // Use repoRoot as-is
      }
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
   * Resolves the nearest existing `.kreeya/config.json` (or `config.jsonc`) walking upward
   * from `repoRoot`, falling back to `~/.kreeya/config.json` (or `config.jsonc`) when none exists.
   */
  resolveNearestConfigTarget(repoRoot = this.opts.repoRoot): {
    scope: 'global' | 'repo'
    path: string
    repoDir?: string
  } {
    if (repoRoot) {
      let cur = path.resolve(repoRoot)
      const homeKreeya = path.resolve(this.opts.kreeyaHome)
      while (true) {
        const dir = path.join(cur, '.kreeya')
        if (dir !== homeKreeya) {
          for (const name of CONFIG_FILENAMES) {
            const candidate = path.join(dir, name)
            if (fs.existsSync(candidate)) {
              return { scope: 'repo', path: candidate, repoDir: cur }
            }
          }
        }
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    }
    return {
      scope: 'global',
      path: resolveConfigFileInDir(this.opts.kreeyaHome),
    }
  }

  /**
   * Validates and atomically writes a config patch for nearest, global, or repo scope.
   * Rejects non-monotonic security escalations before writing to disk.
   * Serialized so concurrent patches never read stale on-disk state and overwrite each other.
   */
  applyConfigPatch(
    scope: 'nearest' | 'global' | 'repo',
    patch: Record<string, unknown>,
    repoRoot = this.opts.repoRoot,
  ): Promise<ConfigReloadResult> {
    return this.runSerialized(() => this.applyConfigPatchUnlocked(scope, patch, repoRoot))
  }

  /**
   * Atomically computes and applies a config patch from the latest snapshot inside the
   * serialized config queue (used by toggle commands so concurrent flips are never lost).
   */
  applyConfigUpdate(
    scope: 'nearest' | 'global' | 'repo',
    buildPatch: (snapshot: ConfigSnapshot) => Record<string, unknown> | null,
    repoRoot = this.opts.repoRoot,
  ): Promise<ConfigReloadResult | null> {
    return this.runSerialized(async () => {
      const patch = buildPatch(this.getSnapshot())
      if (!patch) return null
      return this.applyConfigPatchUnlocked(scope, patch, repoRoot)
    })
  }

  private async applyConfigPatchUnlocked(
    scope: 'nearest' | 'global' | 'repo',
    patch: Record<string, unknown>,
    repoRoot = this.opts.repoRoot,
  ): Promise<ConfigReloadResult> {
    let resolvedTarget =
      scope === 'nearest'
        ? this.resolveNearestConfigTarget(repoRoot)
        : scope === 'global'
          ? { scope: 'global' as const, path: path.join(this.opts.kreeyaHome, 'config.json') }
          : {
              scope: 'repo' as const,
              path: repoRoot ? path.join(repoRoot, '.kreeya', 'config.json') : '',
              repoDir: repoRoot,
            }

    // For `nearest`, only write to a repo config when the repo is trusted (untrusted repo
    // configs strip UI/privileged keys, so writing there would not take effect).
    if (scope === 'nearest' && resolvedTarget.scope === 'repo') {
      const candidateRepoDir = resolvedTarget.repoDir ?? repoRoot
      if (!candidateRepoDir || !(await this.isTrustedRepo(candidateRepoDir))) {
        resolvedTarget = {
          scope: 'global',
          path: path.join(this.opts.kreeyaHome, 'config.json'),
        }
      }
    }

    const globalPath = path.join(this.opts.kreeyaHome, 'config.json')
    const globalRaw = (await this.readJsonFile(globalPath)) ?? {}
    const globalCfg = KreeyaConfigSchema.parse(globalRaw)

    if (resolvedTarget.scope === 'global') {
      const mergedGlobal = withConfigSchema(deepMergeObjects(globalRaw, patch))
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
      const res = await this.loadAndStage(repoRoot)
      return { ...res, writtenPath: globalPath }
    }

    const targetRepoDir = resolvedTarget.repoDir ?? repoRoot
    if (!targetRepoDir) {
      return {
        ok: false,
        signal: { level: 'error', reason: 'repoRoot is required for repo-scoped config_patch' },
        snapshot: this.getSnapshot(),
        warnings: [],
      }
    }

    const trusted = await this.isTrustedRepo(targetRepoDir)
    const repoPath = resolvedTarget.path
    const existingRepoRaw = (await this.readJsonFile(repoPath)) ?? {}
    const candidateRepoRaw = withConfigSchema(deepMergeObjects(existingRepoRaw, patch))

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
    const res = await this.loadAndStage(targetRepoDir)
    return { ...res, writtenPath: repoPath }
  }

  async loadAndStage(repoRoot = this.opts.repoRoot): Promise<ConfigReloadResult> {
    const warnings: string[] = []
    try {
      const globalPath = resolveConfigFileInDir(this.opts.kreeyaHome)
      const globalRaw = await this.readJsonFile(globalPath)
      let staged = KreeyaConfigSchema.parse(globalRaw ?? {})

      if (repoRoot) {
        const repoConfigPath = resolveConfigFileInDir(path.join(repoRoot, '.kreeya'))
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
      if (filename && filename !== 'config.json' && filename !== 'config.jsonc') return
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(async () => {
        const result = await this.loadAndStage()
        this.ctx.emit('config/reloaded', result)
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

/** Adds the canonical `$schema` URL when a config file does not already declare one. */
function withConfigSchema(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.$schema === 'string' && raw.$schema.length > 0) return raw
  const { $schema: _ignored, ...rest } = raw
  return { $schema: CONFIG_SCHEMA_URL, ...rest }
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
