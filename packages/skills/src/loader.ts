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

async function extractSafeDescription(skillMdPath: string): Promise<string> {
  const raw = await fs.readFile(skillMdPath, 'utf8')
  const match = raw.match(/^description:\s*(.+)$/m)
  return (match?.[1] ?? 'No description').trim().slice(0, 160)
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
          seenById.set(entry.name, {
            id: entry.name,
            canonicalDir,
            sha256,
            source: root.source,
            description: await extractSafeDescription(skillMd),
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
        active.push(pin)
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
    }

    this.approved.set(skillId, pin)
    this.pending.delete(skillId)
    await this.persistPin(pin)
    return pin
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

    return fs.readFile(path.join(pin.canonicalDir, 'SKILL.md'), 'utf8')
  }
}
