import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, setSystemTime, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncLockPath } from '../src/config/paths';
import {
  lookupRemoteProjectId,
  pruneProjectMap,
  recordProjectMapping,
} from '../src/config/project-map';
import { acquireScienceExportLock, acquireSyncLock } from '../src/sync-lock';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'wm-tui-lock-'));
  process.env.TANKA_WM_HOME = home;
});
afterEach(() => {
  delete process.env.TANKA_WM_HOME;
  rmSync(home, { recursive: true, force: true });
});

test('acquire creates the lock file and records our pid', () => {
  const lock = acquireSyncLock();
  assert.ok(lock, 'first acquire should succeed');
  assert.equal(existsSync(syncLockPath()), true);
  const body = JSON.parse(readFileSync(syncLockPath(), 'utf8'));
  assert.equal(body.pid, process.pid);
  lock?.release();
  assert.equal(existsSync(syncLockPath()), false);
});

test('second acquire is refused while a live lock is held', () => {
  const first = acquireSyncLock();
  assert.ok(first);
  // A lock owned by THIS (alive) pid must not be stealable.
  const second = acquireSyncLock();
  assert.equal(second, null, 'live lock should refuse a second acquire');
  first?.release();
});

test('a stale lock (dead pid) is stolen', () => {
  // Forge a lock owned by a pid that cannot exist (kernel pids are never this high).
  writeFileSync(
    syncLockPath(),
    JSON.stringify({ pid: 2 ** 30, startedAt: '2000-01-01T00:00:00.000Z' }),
  );
  const lock = acquireSyncLock();
  assert.ok(lock, 'dead-pid lock should be stolen');
  const body = JSON.parse(readFileSync(syncLockPath(), 'utf8'));
  assert.equal(body.pid, process.pid);
  lock?.release();
});

test('a second process cannot reclaim the same orphan during the pid check', () => {
  const deadPid = 2 ** 30;
  writeFileSync(syncLockPath(), JSON.stringify({ pid: deadPid }));
  // Pause the first contender after it reads the orphan and before it can
  // unlink anything. Force a competing process into that exact window.
  const kill = process.kill;
  let competitor: number | undefined;
  const probe = spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === deadPid && signal === 0) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { acquireSyncLock } from './src/sync-lock';
           process.exit(acquireSyncLock() ? 10 : 0);`,
        ],
        {
          cwd: join(import.meta.dir, '..'),
          env: { ...process.env, TANKA_WM_HOME: home },
        },
      );
      competitor = child.exitCode;
    }
    return kill(pid, signal);
  });
  try {
    const lock = acquireSyncLock();
    assert.ok(lock);
    assert.equal(competitor, 0, 'the other process must skip recovery');
    assert.equal(
      JSON.parse(readFileSync(syncLockPath(), 'utf8')).pid,
      process.pid,
    );
    lock.release();
  } finally {
    probe.mockRestore();
  }
});

test('an interrupted recovery can be retried and does not block science export', () => {
  const orphan = JSON.stringify({ pid: 2 ** 30 });
  writeFileSync(syncLockPath(), orphan);
  const db = new Database(`${syncLockPath()}.sqlite`);
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.equal(acquireSyncLock(), null);
    assert.equal(readFileSync(syncLockPath(), 'utf8'), orphan);
    const science = acquireScienceExportLock();
    assert.ok(science);
    science.release();
  } finally {
    db.close();
  }
  const lock = acquireSyncLock();
  assert.ok(lock);
  lock.release();
});

test('a long-running holder retains its lock and releases it on completion', () => {
  const lock = acquireSyncLock();
  assert.ok(lock);
  const longAgo = new Date('2000-01-01T00:00:00.000Z');
  utimesSync(syncLockPath(), longAgo, longAgo);
  try {
    setSystemTime(new Date(Date.now() + 90 * 60 * 1000));
    assert.equal(acquireSyncLock(), null);
    lock.release();
    assert.equal(existsSync(syncLockPath()), false);
  } finally {
    setSystemTime();
  }
});

test('an abandoned incomplete lock can still be reclaimed', () => {
  writeFileSync(syncLockPath(), 'incomplete');
  const longAgo = new Date('2000-01-01T00:00:00.000Z');
  utimesSync(syncLockPath(), longAgo, longAgo);
  const lock = acquireSyncLock();
  assert.ok(lock);
  lock.release();
});

test('a fresh but empty lock file is NOT stolen (mid-creation window)', () => {
  // Simulates the window between openSync('wx') and writeFileSync: the file
  // exists, is fresh, but has no parseable body. Stealing it would let two runs
  // both enter the critical section — so acquire must back off and return null.
  writeFileSync(syncLockPath(), '');
  const lock = acquireSyncLock();
  assert.equal(lock, null, 'fresh empty lock must not be stolen');
});

test('a fresh unparseable lock file is NOT stolen', () => {
  writeFileSync(syncLockPath(), 'not json at all');
  const lock = acquireSyncLock();
  assert.equal(lock, null, 'fresh garbage lock must not be stolen');
});

test('release only removes a lock we still own', () => {
  const lock = acquireSyncLock();
  assert.ok(lock);
  // Someone else steals/overwrites the lock with their pid.
  writeFileSync(syncLockPath(), JSON.stringify({ pid: 999_999 }));
  lock?.release();
  // Our release must NOT delete a lock owned by another pid.
  assert.equal(existsSync(syncLockPath()), true);
});

test('a late release cannot delete a replacement lock with the same pid', () => {
  const old = acquireSyncLock();
  assert.ok(old);
  old.release();
  const replacement = acquireSyncLock();
  assert.ok(replacement);
  old.release();
  assert.equal(acquireSyncLock(), null);
  replacement.release();
});

test('pruneProjectMap drops mappings whose remote id is gone, keeps the rest', () => {
  recordProjectMapping('test', '/work/alpha', 'remoteAAA');
  recordProjectMapping('test', '/work/beta', 'remoteBBB');
  recordProjectMapping('test', '/work/gamma', 'remoteCCC');

  const dropped = pruneProjectMap('test', new Set(['remoteAAA', 'remoteCCC']));
  assert.deepEqual(dropped, ['remoteBBB']);

  assert.equal(lookupRemoteProjectId('test', '/work/alpha'), 'remoteAAA');
  assert.equal(lookupRemoteProjectId('test', '/work/beta'), undefined);
  assert.equal(lookupRemoteProjectId('test', '/work/gamma'), 'remoteCCC');
});

test('pruneProjectMap with a fully-valid set changes nothing', () => {
  recordProjectMapping('test', '/work/alpha', 'remoteAAA');
  const dropped = pruneProjectMap('test', new Set(['remoteAAA']));
  assert.deepEqual(dropped, []);
  assert.equal(lookupRemoteProjectId('test', '/work/alpha'), 'remoteAAA');
});
