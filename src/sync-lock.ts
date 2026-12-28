/**
 * Cross-process advisory lock for `runSync`.
 *
 * The manifest and the all-mode project-map are both whole-file
 * read-modify-write stores. If a cron-scheduled sync and an interactive Board
 * sync (or two overlapping cron runs) execute concurrently, the last writer
 * wins and silently drops the other's records — and in all mode two processes
 * can each lazily create a remote project for the same new cwd, leaving a
 * duplicate. A single advisory lock around the whole run avoids both.
 *
 * The lock is created exclusively and owned for as long as the pid is alive.
 * Archive backfills can last hours. Only an incomplete lock (e.g. a crash
 * before the pid was written) ages out. A per-acquisition token prevents a
 * delayed release from deleting a subsequent lock held by the same process.
 */
import { Database, SQLiteError } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { scienceExportLockPath, syncLockPath } from './config/paths';

/** Allow time for a writer between opening a new lock and writing its pid. */
const INCOMPLETE_LOCK_TIMEOUT_MS = 30 * 60 * 1000;

export interface SyncLock {
  /** Release the lock. Idempotent and best-effort (never throws). */
  release(): void;
}

interface LockBody {
  pid?: number;
  token?: string;
  startedAt?: string;
}

function isAlive(pid: number): boolean {
  try {
    // signal 0 probes existence without actually signalling.
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    // Only a missing process proves the lock is abandoned.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isStale(path: string): boolean {
  try {
    const body = JSON.parse(readFileSync(path, 'utf8')) as LockBody | null;
    const pid = body?.pid;
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
      return pid !== process.pid && !isAlive(pid);
    }
  } catch (e) {
    // A partial JSON write can be recovered after the grace period. A read
    // error leaves ownership unknown, so don't remove the file.
    if (!(e instanceof SyntaxError)) return false;
  }
  try {
    return Date.now() - statSync(path).mtimeMs > INCOMPLETE_LOCK_TIMEOUT_MS;
  } catch {
    return false;
  }
}

function tryWriteLock(path: string): SyncLock | null {
  const token = randomUUID();
  // Keep exclusive creation and the JSON format for older CLI versions.
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  try {
    writeFileSync(
      fd,
      `${JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })}\n`,
    );
  } finally {
    closeSync(fd);
  }
  return {
    release(): void {
      try {
        const body = JSON.parse(readFileSync(path, 'utf8')) as LockBody;
        if (body.token === token) rmSync(path);
      } catch {
        /* already gone or unreadable — nothing to do */
      }
    },
  };
}

/**
 * Try to acquire the advisory lock at `path`. Returns a {@link SyncLock} on
 * success, or `null` if another live holder already has it (caller should skip).
 * Sync and science export share the same recovery rules.
 */
export function acquireLock(path: string): SyncLock | null {
  mkdirSync(dirname(path), { recursive: true });
  // Serialize the check, unlink and replacement as one critical section.
  // Otherwise two contenders can both read a dead pid, then the second
  // unlinks the fresh lock created by the first. Keep this empty SQLite
  // file at a stable path so every contender locks the same file.
  const guard = new Database(`${path}.sqlite`);
  try {
    guard.exec('PRAGMA busy_timeout = 0');
    try {
      guard.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e instanceof SQLiteError && e.code === 'SQLITE_BUSY') return null;
      throw e;
    }
    const lock = tryWriteLock(path);
    if (lock || !isStale(path)) return lock;
    rmSync(path, { force: true });
    return tryWriteLock(path);
  } finally {
    // Closing releases the writer lock, including on errors. The OS does
    // the same on process death. Only the JSON lock spans the actual sync.
    guard.close();
  }
}

/**
 * Try to acquire the sync lock. Returns a {@link SyncLock} on success, or
 * `null` if another live sync already holds it (caller should skip this run).
 */
export function acquireSyncLock(): SyncLock | null {
  return acquireLock(syncLockPath());
}

/**
 * Try to acquire the science-export lock (distinct from the sync lock). Held
 * only for the export's duration by whichever writer runs it — an interactive
 * refresh or a sync's export step — so the two can't `rmtree`+rewrite the same
 * session dirs at once. `null` means another export is mid-write; skip (the
 * discovery reader tolerates a half-written tree and the next run self-heals).
 */
export function acquireScienceExportLock(): SyncLock | null {
  return acquireLock(scienceExportLockPath());
}
