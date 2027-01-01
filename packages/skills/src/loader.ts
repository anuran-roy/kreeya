import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Context, Service } from 'cordis'
import { ApprovedSkillPin, SkillSource } from '@kreeya/protocol'

declare module 'cordis' {
  interface Context {
    sessionSkills: SessionSkillsService
  }
}

export interface DiscoveredSkill {
  id: string
  canonicalDir: string
  sha256: string
  source: SkillSource
  description: string
  extraFiles: string[]
  extraFileCount: number
}

export interface InspectedSkill {
  id: string
  canonicalDir: string
  sha256: string
  source: SkillSource
  description: string
  skillMd: string
  extraFiles: string[]
  extraFileCount: number
}

export interface TurnSkillScanResult {
  active: ApprovedSkillPin[]
  pending: DiscoveredSkill[]
  tampered: Array<{ pin: ApprovedSkillPin; actualSha256: string | null }>
}

export interface SkillRootSpec {
  dir: string
  source: SkillSource
  allowedTargetRoots: string[] // Boundary roots for symlink resolution (e.g., worktreeRoot or host hubs)
}

function isInsideOrEqual(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function resolveSkillDir(
  candidateDir: string,
  allowedRoots: string[],
): Promise<string | null> {
  const canonicalDir = await fs.realpath(candidateDir).catch(() => null)
  if (!canonicalDir) return null

  const stat = await fs.stat(canonicalDir).catch(() => null)
  if (!stat?.isDirectory()) return null

  const realRoots = await Promise.all(
    allowedRoots.map((r) => fs.realpath(r).catch(() => null)),
  )
  const permitted = realRoots.some(
    (root) => root !== null && isInsideOrEqual(canonicalDir, root),
  )
  if (!permitted) {
    throw new Error(`Skill symlink escapes allowed roots: ${candidateDir} -> ${canonicalDir}`)
  }

  return canonicalDir
}

export async function hashResolvedSkillDir(canonicalSkillDir: string): Promise<string> {
  const hash = crypto.createHash('sha256')
  const files: Array<{ rel: string; realPath: string }> = []
  const visitedDirs = new Set<string>([canonicalSkillDir])

  async function walk(cur: string) {
    const entries = await fs.readdir(cur, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(cur, entry.name)
      const real = await fs.realpath(full).catch(() => null)
      if (!real) {
        throw new Error(`Broken symlink inside skill directory: ${full}`)
      }
      if (!isInsideOrEqual(real, canonicalSkillDir)) {
        throw new Error(`Internal skill symlink escapes skill root: ${full} -> ${real}`)
      }

      const targetStat = await fs.stat(real)
      if (targetStat.isDirectory()) {
        if (visitedDirs.has(real)) continue // Prevent symlink loops
        visitedDirs.add(real)
        await walk(full)
      } else if (targetStat.isFile()) {
        files.push({ rel: path.relative(canonicalSkillDir, full), realPath: real })
      }
    }
  }

  await walk(canonicalSkillDir)
  files.sort((a, b) => a.rel.localeCompare(b.rel))

  for (const file of files) {
    const bytes = await fs.readFile(file.realPath)
    hash.update(file.rel)
    hash.update('\0')
    hash.update(bytes)
    hash.update('\0')
  }
  return hash.digest('hex')
}

export async function listSkillExtraFiles(canonicalSkillDir: string): Promise<string[]> {
  const extras: string[] = []
  const visitedDirs = new Set<string>([canonicalSkillDir])

  async function walk(cur: string) {
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(cur, entry.name)
      const real = await fs.realpath(full).catch(() => null)
      if (!real || !isInsideOrEqual(real, canonicalSkillDir)) continue
      const targetStat = await fs.stat(real).catch(() => null)
      if (!targetStat) continue
      if (targetStat.isDirectory()) {
        if (visitedDirs.has(real)) continue
        visitedDirs.add(real)
        await walk(full)
      } else if (targetStat.isFile()) {
        const rel = path.relative(canonicalSkillDir, full).replace(/\\/g, '/')
        if (rel !== 'SKILL.md') {
          extras.push(rel)
        }
      }
    }
  }

  await walk(canonicalSkillDir)
  return extras.sort((a, b) => a.localeCompare(b))
}

const MAX_SKILL_DESCRIPTION_CHARS = 1024

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

/**
 * Parses the YAML frontmatter `description` field from a SKILL.md document,
 * supporting plain scalars, single/double-quoted strings, literal (`|`, `|-`, `|+`)
 * and folded (`>`, `>-`, `>+`) multi-line block scalars, and multi-line indented
 * continuations. Enforces a 1024-character maximum.
 */
export function parseSkillFrontmatterDescription(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  const fmMatch = normalized.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/)
  const searchArea = fmMatch ? fmMatch[1] : normalized
  const lines = searchArea.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^description\s*:\s*(.*)$/)
    if (!m) continue
    const rest = m[1].trim()

    // Block scalar: |, |-, |+, >, >-, >+
    const blockMatch = rest.match(/^([|>])([+-])?(?:\d+)?(?:\s+#.*)?$/)
    if (blockMatch) {
      const style = blockMatch[1]
      const chomp = blockMatch[2] ?? ''
      const blockLines: string[] = []
      let baseIndent: number | null = null

      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]
        if (line.trim() === '') {
          blockLines.push('')
          continue
        }
        const indent = line.length - line.trimStart().length
        if (indent === 0) break
        if (baseIndent === null) baseIndent = indent
        if (indent < baseIndent) break
        blockLines.push(line.slice(baseIndent))
      }

      // Trim trailing blank lines unless chomp === '+'
      if (chomp !== '+') {
        while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
          blockLines.pop()
        }
      }

      let value: string
      if (style === '|') {
        value = blockLines.join('\n')
      } else {
        // Folded scalar (>): single newlines become spaces, blank lines become newlines
        const paragraphs: string[] = []
        let cur: string[] = []
        for (const bl of blockLines) {
          if (bl === '') {
            if (cur.length > 0) {
              paragraphs.push(cur.join(' '))
              cur = []
            }
            paragraphs.push('')
          } else {
            cur.push(bl.trim())
          }
        }
        if (cur.length > 0) paragraphs.push(cur.join(' '))
        value = paragraphs.join('\n').replace(/\n{3,}/g, '\n\n')
      }

      const trimmed = value.trim()
      return (trimmed || 'No description').slice(0, MAX_SKILL_DESCRIPTION_CHARS)
    }

    // Inline scalar (possibly with indented continuation lines)
    if (rest.length > 0) {
      const parts = [rest]
      const isQuoted =
        (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
        (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2)
      if (!isQuoted) {
        for (let j = i + 1; j < lines.length; j++) {
          const line = lines[j]
          if (line.trim() === '') break
          const indent = line.length - line.trimStart().length
          if (indent === 0) break
          parts.push(line.trim())
        }
      }
      const joined = unquoteYamlScalar(parts.join(' '))
      const trimmed = joined.trim()
      return (trimmed || 'No description').slice(0, MAX_SKILL_DESCRIPTION_CHARS)
    }

    // Empty after `description:` with indented continuation on next line(s)
    const cont: string[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '') break
      const indent = line.length - line.trimStart().length
      if (indent === 0) break
      cont.push(line.trim())
    }
    if (cont.length > 0) {
      const joined = unquoteYamlScalar(cont.join(' ')).trim()
      return (joined || 'No description').slice(0, MAX_SKILL_DESCRIPTION_CHARS)
    }
  }

  return 'No description'
}

export async function extractSafeDescription(skillMdPath: string): Promise<string> {
  const raw = await fs.readFile(skillMdPath, 'utf8')
  return parseSkillFrontmatterDescription(raw)
}

export class SessionSkillsService extends Service {
  private readonly approved = new Map<string, ApprovedSkillPin>()
  private readonly pending = new Map<string, DiscoveredSkill>()

  constructor(
    ctx: Context,
    private readonly getSkillRoots: () => SkillRootSpec[],
    private readonly persistPin: (pin: ApprovedSkillPin) => Promise<void>,
    private readonly revokePin: (id: string, reason: string) => Promise<void>,
    initialPins: ApprovedSkillPin[] = [],
  ) {
    super(ctx, 'sessionSkills')
    for (const pin of initialPins) {
      this.approved.set(pin.id, pin)
    }
  }

  getApprovedPins(): ApprovedSkillPin[] {
    return [...this.approved.values()]
  }

  getPendingSkills(): DiscoveredSkill[] {
    return [...this.pending.values()]
  }

  // Called ONLY at human turn boundaries (never between autonomous tool steps)
  async scanAtUserTurn(): Promise<TurnSkillScanResult> {
    this.pending.clear()
    const active: ApprovedSkillPin[] = []
    const tampered: TurnSkillScanResult['tampered'] = []
    const seenById = new Map<string, DiscoveredSkill>()
    const seenCanonical = new Set<string>()

    for (const root of this.getSkillRoots()) {
      const entries = await fs.readdir(root.dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

        const candidate = path.join(root.dir, entry.name)
        const canonicalDir = await resolveSkillDir(candidate, root.allowedTargetRoots).catch(
          () => null,
        )
        if (!canonicalDir || seenCanonical.has(canonicalDir)) continue

        const skillMd = path.join(canonicalDir, 'SKILL.md')
        const stat = await fs.stat(skillMd).catch(() => null)
        if (!stat?.isFile()) continue

        const sha256 = await hashResolvedSkillDir(canonicalDir).catch(() => null)
        if (!sha256) continue

        seenCanonical.add(canonicalDir)
        if (!seenById.has(entry.name)) {
          const [description, extraFiles] = await Promise.all([
            extractSafeDescription(skillMd),
            listSkillExtraFiles(canonicalDir),
          ])
          seenById.set(entry.name, {
            id: entry.name,
            canonicalDir,
            sha256,
            source: root.source,
            description,
            extraFiles,
            extraFileCount: extraFiles.length,
          })
        }
      }
    }

    // 1. Re-verify every previously enabled skill against its pinned digest
    for (const [id, pin] of [...this.approved.entries()]) {
      const current = seenById.get(id)
      if (!current || current.sha256 !== pin.sha256 || current.canonicalDir !== pin.canonicalDir) {
        this.approved.delete(id)
        await this.revokePin(id, 'digest_mismatch_or_missing')
        tampered.push({ pin, actualSha256: current?.sha256 ?? null })
        if (current) this.pending.set(id, current)
      } else {
        // Backfill description & extraFileCount for rehydrated pins
        const enriched: ApprovedSkillPin = {
          ...pin,
          description: pin.description ?? current.description,
          extraFileCount: pin.extraFileCount ?? current.extraFileCount,
        }
        this.approved.set(id, enriched)
        active.push(enriched)
      }
    }

    // 2. Stage newly discovered skills for explicit user approval (invisible to LLM)
    for (const [id, skill] of seenById.entries()) {
      if (!this.approved.has(id) && !this.pending.has(id)) {
        this.pending.set(id, skill)
      }
    }

    return { active, pending: [...this.pending.values()], tampered }
  }

  async inspectPendingSkill(skillId: string): Promise<InspectedSkill> {
    const candidate = this.pending.get(skillId)
    if (!candidate) throw new Error(`Skill not pending approval: ${skillId}`)

    const freshHash = await hashResolvedSkillDir(candidate.canonicalDir)
    if (freshHash !== candidate.sha256) {
      throw new Error(`Skill "${skillId}" changed on disk before inspection; run /skills refresh`)
    }

    const [skillMd, extraFiles] = await Promise.all([
      fs.readFile(path.join(candidate.canonicalDir, 'SKILL.md'), 'utf8'),
      listSkillExtraFiles(candidate.canonicalDir),
    ])

    return {
      id: candidate.id,
      canonicalDir: candidate.canonicalDir,
      sha256: freshHash,
      source: candidate.source,
      description: candidate.description,
      skillMd,
      extraFiles,
      extraFileCount: extraFiles.length,
    }
  }

  // Invoked ONLY by host CLI/UI over kreeyad.sock, never exposed as an LLM tool
  async enableByUser(skillId: string, expectedSha256: string, currentTurn: number) {
    const candidate = this.pending.get(skillId)
    if (!candidate) throw new Error(`Skill not pending approval: ${skillId}`)

    const freshHash = await hashResolvedSkillDir(candidate.canonicalDir)
    if (freshHash !== expectedSha256) {
      throw new Error(`Skill "${skillId}" changed on disk before approval; re-inspect required`)
    }

    const pin: ApprovedSkillPin = {
      id: candidate.id,
      canonicalDir: candidate.canonicalDir,
      sha256: freshHash,
      source: candidate.source,
      approvedAtTurn: currentTurn,
      description: candidate.description,
      extraFileCount: candidate.extraFileCount,
    }

    this.approved.set(skillId, pin)
    this.pending.delete(skillId)
    await this.persistPin(pin)
    return pin
  }

  /**
   * Restores a host-persisted approval only when the currently discovered skill has the exact
   * approved SHA-256. The current canonical directory is used so approvals survive new sessions.
   */
  restoreApprovedPin(skillId: string, sha256: string): ApprovedSkillPin | null {
    const existing = this.approved.get(skillId)
    if (existing) return existing.sha256 === sha256 ? existing : null

    const candidate = this.pending.get(skillId)
    if (!candidate || candidate.sha256 !== sha256) return null

    const pin: ApprovedSkillPin = {
      id: candidate.id,
      canonicalDir: candidate.canonicalDir,
      sha256: candidate.sha256,
      source: candidate.source,
      approvedAtTurn: 0,
      description: candidate.description,
      extraFileCount: candidate.extraFileCount,
    }
    this.approved.set(skillId, pin)
    this.pending.delete(skillId)
    return pin
  }

  // Invoked ONLY by host CLI/UI over kreeyad.sock, never exposed as an LLM tool
  async revokeByUser(skillId: string): Promise<boolean> {
    const pin = this.approved.get(skillId)
    if (!pin) return false
    this.approved.delete(skillId)
    try {
      await this.revokePin(skillId, 'user_revoked')
    } catch (err) {
      // Restore the in-memory pin if persistence failed so session state stays consistent.
      this.approved.set(skillId, pin)
      throw err
    }
    return true
  }

  // Called by the host-owned load_skill tool; re-verifies SHA-256 on every read
  async readApprovedSkill(skillId: string): Promise<string> {
    const pin = this.approved.get(skillId)
    if (!pin) throw new Error(`Skill "${skillId}" is not approved for this session`)

    const liveHash = await hashResolvedSkillDir(pin.canonicalDir)
    if (liveHash !== pin.sha256) {
      this.approved.delete(skillId)
      await this.revokePin(skillId, 'mid_turn_tamper_detected')
      throw new Error(`Skill "${skillId}" failed SHA-256 verification and was revoked`)
    }

    const [content, extraFiles] = await Promise.all([
      fs.readFile(path.join(pin.canonicalDir, 'SKILL.md'), 'utf8'),
      listSkillExtraFiles(pin.canonicalDir),
    ])
    if (extraFiles.length > 0) {
      const preview = extraFiles.slice(0, 20).join(', ')
      const more = extraFiles.length > 20 ? `, … (+${extraFiles.length - 20} more)` : ''
      return `${content}\n\n[kreeya:skills] ${extraFiles.length} extra file(s) available read-only under ${pin.canonicalDir}: ${preview}${more}`
    }
    return content
  }

  /**
   * Re-verifies full-directory SHA-256 when a file tool reads inside an approved skill's
   * directory, revoking the pin immediately if any file was tampered with after approval.
   * Returns the matched skill's `canonicalDir` if `realPath` belongs to an approved skill.
   */
  async verifyApprovedSkillPath(realPath: string): Promise<string | null> {
    for (const [skillId, pin] of [...this.approved.entries()]) {
      const canon = await fs.realpath(pin.canonicalDir).catch(() => path.resolve(pin.canonicalDir))
      const rel = path.relative(canon, realPath)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        const liveHash = await hashResolvedSkillDir(pin.canonicalDir)
        if (liveHash !== pin.sha256) {
          this.approved.delete(skillId)
          await this.revokePin(skillId, 'mid_turn_tamper_detected')
          throw new Error(`Skill "${skillId}" failed SHA-256 verification and was revoked`)
        }
        return canon
      }
    }
    return null
  }
}
