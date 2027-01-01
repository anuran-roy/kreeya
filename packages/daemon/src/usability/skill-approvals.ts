import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SkillSource } from '@kreeya/protocol'

/**
 * Host-only record of a user's skill approval. It lives under `~/.kreeya` and is keyed by the
 * repository's real path, skill id and approved SHA-256. Repository files are never consulted.
 */
export interface HostSkillApproval {
  repoRealPath: string
  skillId: string
  sha256: string
  source?: SkillSource
  approvedAt?: string
}

interface HostSkillApprovalsFile {
  version: 1
  approvals: HostSkillApproval[]
}

const FILE_NAME = 'skill-approvals.json'

export function hostSkillApprovalsPath(kreeyaHome: string): string {
  return path.join(kreeyaHome, FILE_NAME)
}

export async function realRepoPath(repoRoot: string): Promise<string> {
  return fs.realpath(repoRoot).catch(() => path.resolve(repoRoot))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseApproval(value: unknown): HostSkillApproval | null {
  if (!isRecord(value)) return null
  const { repoRealPath, skillId, sha256, source, approvedAt } = value
  if (
    typeof repoRealPath !== 'string' ||
    !repoRealPath ||
    typeof skillId !== 'string' ||
    !skillId ||
    typeof sha256 !== 'string' ||
    !sha256
  ) {
    return null
  }
  return {
    repoRealPath,
    skillId,
    sha256,
    ...(typeof source === 'string' ? { source: source as SkillSource } : {}),
    ...(typeof approvedAt === 'string' ? { approvedAt } : {}),
  }
}

export async function readHostSkillApprovals(kreeyaHome: string): Promise<HostSkillApproval[]> {
  const raw = await fs.readFile(hostSkillApprovalsPath(kreeyaHome), 'utf8').catch(() => null)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.approvals)) return []
    return parsed.approvals
      .map(parseApproval)
      .filter((approval): approval is HostSkillApproval => approval !== null)
  } catch {
    return []
  }
}

async function writeHostSkillApprovals(
  kreeyaHome: string,
  approvals: HostSkillApproval[],
): Promise<void> {
  const filePath = hostSkillApprovalsPath(kreeyaHome)
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  const handle = await fs.open(tmp, 'w', 0o600)
  try {
    const data: HostSkillApprovalsFile = { version: 1, approvals }
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmp, filePath)
}

const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 10_000

async function withApprovalsLock<T>(kreeyaHome: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${hostSkillApprovalsPath(kreeyaHome)}.lock`
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let handle: fs.FileHandle | null = null

  while (!handle) {
    try {
      handle = await fs.open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${process.pid}\n`, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw err
      // Reclaim abandoned lock files older than LOCK_STALE_MS.
      const st = await fs.stat(lockPath).catch(() => null)
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await fs.unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock ${lockPath}`)
      }
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  try {
    return await fn()
  } finally {
    await handle.close().catch(() => {})
    await fs.unlink(lockPath).catch(() => {})
  }
}

export async function saveHostSkillApproval(
  kreeyaHome: string,
  approval: HostSkillApproval,
): Promise<void> {
  await withApprovalsLock(kreeyaHome, async () => {
    const existing = await readHostSkillApprovals(kreeyaHome)
    const next = existing.filter(
      (entry) =>
        !(entry.repoRealPath === approval.repoRealPath && entry.skillId === approval.skillId),
    )
    next.push(approval)
    await writeHostSkillApprovals(kreeyaHome, next)
  })
}

export async function revokeHostSkillApproval(
  kreeyaHome: string,
  repoRealPath: string,
  skillId: string,
): Promise<boolean> {
  return await withApprovalsLock(kreeyaHome, async () => {
    const existing = await readHostSkillApprovals(kreeyaHome)
    const next = existing.filter(
      (entry) => !(entry.repoRealPath === repoRealPath && entry.skillId === skillId),
    )
    if (next.length === existing.length) return false
    await writeHostSkillApprovals(kreeyaHome, next)
    return true
  })
}

/**
 * Returns approvals that may be restored for this repository. Untrusted repositories never
 * receive host approvals, and callers must still verify the current skill hash before enabling.
 */
export async function loadRestorableHostSkillApprovals(
  kreeyaHome: string,
  repoRealPath: string,
  isRepoTrusted: boolean,
): Promise<HostSkillApproval[]> {
  if (!isRepoTrusted) return []
  const all = await readHostSkillApprovals(kreeyaHome)
  return all.filter((entry) => entry.repoRealPath === repoRealPath)
}
