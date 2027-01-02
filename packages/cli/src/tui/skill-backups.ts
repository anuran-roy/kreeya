/**
 * Notice shown when Kreeya moved locally edited or untracked skill files out of the session
 * worktree (so sandboxed shells can't read them) instead of deleting them.
 * Returns null when nothing was moved.
 */
export function formatSkillBackupNotice(
  backups: ReadonlyArray<{ from: string; to: string }> | undefined,
): string | null {
  if (!backups || backups.length === 0) return null
  return [
    `Moved ${backups.length} skill folder${backups.length === 1 ? '' : 's'} with uncommitted changes out of the session worktree (shells can't read skill folders). Nothing was deleted:`,
    ...backups.map((b) => `  ${b.from} -> ${b.to}`),
    'Kreeya uses the committed versions. To use your changes, commit them in the repo and start a new session.',
  ].join('\n')
}

/**
 * Notice shown when Kreeya skipped uncommitted files (nested git repos, escaping symlinks,
 * blocked git control files) while copying host edits into a new session worktree.
 */
export function formatUncommittedCopyWarningsNotice(
  warnings: ReadonlyArray<string> | undefined,
): string | null {
  if (!warnings || warnings.length === 0) return null
  return [
    `Skipped ${warnings.length} uncommitted file${warnings.length === 1 ? '' : 's'} when starting this session:`,
    ...warnings.map((w) => `  - ${w}`),
  ].join('\n')
}
