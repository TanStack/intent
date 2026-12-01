import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, relative } from 'node:path'
import { projectPath } from './project.js'

export interface FileChange {
  path: string
  source: string | null
  content: string
}

interface PendingWrite {
  temporary: string
  path: string
}

export function writeChanges(root: string, changes: Array<FileChange>): void {
  for (const change of changes) {
    projectPath(root, relative(root, change.path).replaceAll('\\', '/'))
    const current = existsSync(change.path)
      ? readFileSync(change.path, 'utf8')
      : null
    if (current !== change.source)
      throw new Error(
        `File changed during maintainer operation: ${change.path}. Run the command again.`,
      )
  }
  // Every temporary file is written before the first rename, so a directory
  // that cannot be written fails the command before any target changes.
  const pending: Array<PendingWrite> = []
  try {
    for (const { path, source, content } of changes) {
      if (content === source) continue
      mkdirSync(dirname(path), { recursive: true })
      const temporary = `${path}.${randomUUID()}.tmp`
      pending.push({ temporary, path })
      writeFileSync(temporary, content, {
        flag: 'wx',
        mode: source === null ? 0o644 : statSync(path).mode,
      })
    }
    for (const { temporary, path } of pending) renameSync(temporary, path)
  } finally {
    for (const { temporary } of pending) rmSync(temporary, { force: true })
  }
}

function readLockOwner(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim() || 'no owner recorded'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function acquireLock(path: string): number {
  for (let attempt = 1; ; attempt++) {
    try {
      return openSync(path, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // The holder can release between our open and our read. One more open
      // decides whether the lock is free; a killed command leaves its lock
      // behind, and the recorded owner lets a person judge whether that
      // process still runs.
      const owner = readLockOwner(path)
      if (owner === undefined && attempt === 1) continue
      throw new Error(
        `Another maintainer command holds .intent/maintainer.lock (${owner ?? 'no owner recorded'}). Wait for it to finish; remove the lock only after confirming that process has stopped.`,
      )
    }
  }
}

export async function withMaintainerLock(
  root: string,
  action: () => void | Promise<void>,
): Promise<void> {
  const path = projectPath(root, '.intent/maintainer.lock')
  mkdirSync(dirname(path), { recursive: true })
  const fd = acquireLock(path)
  try {
    const started = new Date().toISOString()
    writeSync(fd, `pid ${process.pid}, started ${started}\n`)
    await action()
  } finally {
    closeSync(fd)
    rmSync(path)
  }
}
