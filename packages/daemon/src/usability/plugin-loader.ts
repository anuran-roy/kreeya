import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from 'cordis'
import type { KreeyaConfig } from '@kreeya/protocol'

export type PluginFork = ReturnType<Context['plugin']>

export interface LoadedPluginEntry {
  specifier: string
  name?: string
  fork: PluginFork
}

export interface RejectedPluginEntry {
  specifier: string
  reason: string
}

export interface LoadedPluginsHandle {
  loaded: LoadedPluginEntry[]
  rejected: RejectedPluginEntry[]
  disposeAll(): Promise<void>
}

type CordisPluginCandidate =
  | ((ctx: Context) => void)
  | { name?: string; apply: (ctx: Context) => void }

function isPluginCandidate(value: unknown): value is CordisPluginCandidate {
  if (typeof value === 'function') return true
  if (value && typeof value === 'object' && typeof (value as { apply?: unknown }).apply === 'function') {
    return true
  }
  return false
}

function extractCordisPlugin(mod: unknown): { plugin: CordisPluginCandidate; name?: string } | null {
  if (mod && typeof mod === 'object' && 'default' in mod) {
    const def = (mod as { default: unknown }).default
    if (isPluginCandidate(def)) {
      const name =
        typeof def === 'object' && def !== null && 'name' in def && typeof (def as { name?: unknown }).name === 'string'
          ? (def as { name: string }).name
          : typeof def === 'function' && def.name
            ? def.name
            : undefined
      return { plugin: def, name }
    }
  }
  if (isPluginCandidate(mod)) {
    const name =
      typeof mod === 'object' && mod !== null && 'name' in mod && typeof (mod as { name?: unknown }).name === 'string'
        ? (mod as { name: string }).name
        : typeof mod === 'function' && mod.name
          ? mod.name
          : undefined
    return { plugin: mod, name }
  }
  return null
}

function resolveImportTarget(specifier: string, baseDir?: string): string {
  if (specifier.startsWith('file://')) {
    return specifier
  }
  if (specifier.startsWith('~/')) {
    return pathToFileURL(path.join(os.homedir(), specifier.slice(2))).href
  }
  if (path.isAbsolute(specifier)) {
    return pathToFileURL(specifier).href
  }
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return pathToFileURL(path.resolve(baseDir ?? process.cwd(), specifier)).href
  }
  return specifier
}

export async function loadConfiguredPlugins(
  rootCtx: Context,
  config: KreeyaConfig,
  opts?: { kreeyaHome?: string },
): Promise<LoadedPluginsHandle> {
  const plugins = config.rootServices?.plugins ?? []
  const allowedPlugins = config.security?.allowedPlugins ?? []

  const loaded: LoadedPluginEntry[] = []
  const rejected: RejectedPluginEntry[] = []
  let disposed = false

  if (plugins.length > 0 && allowedPlugins.length === 0) {
    for (const specifier of plugins) {
      rejected.push({
        specifier,
        reason: 'security.allowedPlugins is empty; explicitly allowlist plugins before loading',
      })
    }
    return {
      loaded,
      rejected,
      async disposeAll() {
        disposed = true
      },
    }
  }

  const allowedSet = new Set(allowedPlugins)

  for (const specifier of plugins) {
    if (!allowedSet.has(specifier)) {
      rejected.push({
        specifier,
        reason: `Plugin "${specifier}" is not in security.allowedPlugins`,
      })
      continue
    }

    try {
      const target = resolveImportTarget(specifier, opts?.kreeyaHome)
      const mod: unknown = await import(target)
      const extracted = extractCordisPlugin(mod)
      if (!extracted) {
        rejected.push({
          specifier,
          reason: `Module "${specifier}" does not export a Cordis plugin function or { apply(ctx) } object`,
        })
        continue
      }
      const fork = rootCtx.plugin(extracted.plugin)
      loaded.push({
        specifier,
        name: extracted.name,
        fork,
      })
    } catch (err) {
      rejected.push({
        specifier,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    loaded,
    rejected,
    async disposeAll() {
      if (disposed) return
      disposed = true
      for (let i = loaded.length - 1; i >= 0; i--) {
        try {
          await loaded[i].fork.dispose()
        } catch {
          // Continue disposing remaining plugin forks
        }
      }
    },
  }
}
