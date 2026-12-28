import { afterEach, beforeEach, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';

import type { SyncRequest, SyncSessionItem } from '../src/api/types';
import { saveConfig, saveCredentials } from '../src/config/config';
import {
  loadProjectMap,
  recordProjectMapping,
} from '../src/config/project-map';
import { loadManifest } from '../src/config/uploads';
import { readSessionBytes } from '../src/discovery/session-file';
import {
  discoverAllSessions,
  discoverSessionsForProject,
  readSessionFile,
  scanSessionCwds,
} from '../src/discovery/sessions';
import { runSync } from '../src/sync';

let home: string;
let cwd: string;
let restore: () => void;

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'wm-codex-'));
  cwd = join(home, 'project');
  mkdirSync(cwd);
  const homeSpy = spyOn(os, 'homedir').mockReturnValue(home);
  const env = {
    TANKA_WM_HOME: join(home, 'state'),
    TANKA_API_URL_TEST: '',
    CLAUDE_CONFIG_DIR: '',
    APPDATA: home,
    XDG_CONFIG_HOME: home,
  };
  const old = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  restore = () => {
    homeSpy.mockRestore();
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
});
afterEach(() => {
  restore();
  rmSync(home, { recursive: true, force: true });
});

function rollout(id: string, dir = cwd): string {
  return `${JSON.stringify({
    type: 'session_meta',
    payload: {
      id,
      cwd: dir,
      timestamp: '2023-01-01T00:00:00Z',
      cli_version: '0.1',
    },
  })}\n{"type":"event_msg","payload":{"message":"完成"}}\n`;
}

function plant(name: string, text: string): string {
  const file = join(home, '.codex', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    file.endsWith('.zst') ? Bun.zstdCompressSync(text) : text,
  );
  return file;
}

test('picker and project discovery agree on unique live and archived Codex sessions', () => {
  const live = plant('sessions/2023/01/01/live.jsonl', rollout('live'));
  plant('archived_sessions/live.jsonl.zst', rollout('live'));
  plant('sessions/compressed.jsonl.zst', rollout('compressed'));
  plant('archived_sessions/plain.jsonl', rollout('plain'));
  const archived = plant(
    'archived_sessions/2023/01/01/archived.jsonl.zst',
    rollout('archived'),
  );
  const sub = join(cwd, 'sub');
  plant('archived_sessions/sub.jsonl.zst', rollout('sub', sub));
  plant('archived_sessions/unrelated.zst', rollout('unrelated'));
  const broken = plant('archived_sessions/broken.jsonl.zst', '');
  writeFileSync(broken, 'invalid zstd');

  const rows = scanSessionCwds().filter((r) => r.agent === 'codex');
  assert.deepEqual(
    rows.find((r) => r.cwd === cwd),
    { cwd, agent: 'codex', sessionCount: 4 },
  );
  assert.equal(rows.find((r) => r.cwd === sub)?.sessionCount, 1);
  const refs = discoverSessionsForProject([cwd]);
  assert.deepEqual(refs.map((r) => r.id).sort(), [
    'archived',
    'compressed',
    'live',
    'plain',
  ]);
  assert.equal(refs.find((r) => r.id === 'live')?.path, live);
  const ref = refs.find((r) => r.id === 'archived')!;
  assert.equal(ref.path, archived);
  assert.equal(ref.meta.version, '0.1');
  assert.equal(ref.sizeBytes, statSync(archived).size);
  assert.equal(readSessionFile(archived), rollout('archived'));
  assert.equal(readSessionFile(broken), '');
  assert.throws(() => readSessionBytes(broken));
  assert.equal(
    discoverAllSessions().filter((r) => r.agent === 'codex').length,
    5,
  );
});

test('large rollouts can be probed from a prefix, but a truncated upload must fail', () => {
  const text =
    rollout('long') +
    JSON.stringify({ data: randomBytes(256 * 1024).toString('base64') }) +
    '\n';
  const file = plant('archived_sessions/long.jsonl.zst', text);
  assert.ok(statSync(file).size > 200 * 1024);
  assert.equal(discoverSessionsForProject([cwd])[0]?.id, 'long');
  assert.equal(readSessionFile(file), text);
  writeFileSync(file, Bun.zstdCompressSync(text).subarray(0, -1));
  assert.throws(() => readSessionBytes(file));
});

test('a small zstd file can expand well beyond the discovery output budget', () => {
  const text =
    rollout('repetitive') + '{"type":"turn_context"}\n'.repeat(200_000);
  plant('archived_sessions/repetitive.jsonl.zst', text);
  assert.equal(discoverSessionsForProject([cwd])[0]?.id, 'repetitive');
});

test('Codex discovery reads a complete long session_meta line in either store', () => {
  for (const [id, path, instructions] of [
    ['plain', 'sessions/long.jsonl', 'p'.repeat(72 * 1024)],
    [
      'archive',
      'archived_sessions/long.jsonl.zst',
      randomBytes(250 * 1024).toString('base64'),
    ],
    [
      'repetitive',
      'archived_sessions/repetitive.jsonl.zst',
      'q'.repeat(3 * 1024 * 1024),
    ],
  ] as const) {
    const line = JSON.stringify({
      type: 'session_meta',
      payload: { id, cwd, base_instructions: { text: instructions } },
    });
    plant(path, `${line}\n{"type":"event_msg"}\n`);
  }
  assert.deepEqual(
    discoverSessionsForProject([cwd])
      .map((r) => r.id)
      .sort(),
    ['archive', 'plain', 'repetitive'],
  );
  assert.equal(scanSessionCwds().find((r) => r.cwd === cwd)?.sessionCount, 3);
});

function mockBackend() {
  const synced: SyncSessionItem[] = [];
  const projects: string[] = [];
  const puts: Buffer[] = [];
  const applications: Array<{
    localId: string;
    contentLength: number;
    contentType: string;
    contentMD5: string;
  }> = [];
  const ok = (data: unknown) => Response.json({ code: 0, data });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/project/list'))
        return ok([{ projectId: 'project' }]);
      if (url.pathname.endsWith('/project/save'))
        return ok({ projectId: 'project' });
      if (url.pathname.endsWith('/application')) {
        const { files } = (await req.json()) as { files: typeof applications };
        applications.push(...files);
        return ok({
          files: files.map((f) => ({
            localId: f.localId,
            fileId: 'file',
            url: 's3://test/session',
            uploadUrl: `${url.origin}/put`,
          })),
        });
      }
      if (url.pathname === '/put') {
        puts.push(Buffer.from(await req.arrayBuffer()));
        return new Response(null, { status: 200 });
      }
      if (url.pathname.endsWith('/sync')) {
        const body = (await req.json()) as SyncRequest;
        projects.push(body.projectId);
        synced.push(...(body.sessions ?? []));
        return ok({ errors: [] });
      }
      return new Response(null, { status: 404 });
    },
  });
  process.env.TANKA_API_URL_TEST = server.url.origin;
  saveCredentials({ token: 'test-token', env: 'test' });
  return { server, synced, projects, puts, applications };
}

test('all mode limits sync to every cwd mapped to the requested remote project', async () => {
  const { server, projects, synced } = mockBackend();
  try {
    saveConfig({
      version: 1,
      mode: 'all',
      deviceId: 'device',
      deviceName: 'Device',
      cwds: [],
    });
    const sibling = join(home, 'sibling');
    const other = join(home, 'other');
    const fresh = join(home, 'fresh');
    recordProjectMapping('test', cwd, 'a');
    recordProjectMapping('test', sibling, 'a');
    recordProjectMapping('test', other, 'b');
    const mappings = loadProjectMap('test');
    plant('sessions/other.jsonl', rollout('other', other));
    assert.equal((await runSync({ cwd: other })).uploaded, 1);
    plant('sessions/other.jsonl', `${rollout('other', other)}{}\n`);
    plant('sessions/fresh.jsonl', rollout('fresh', fresh));
    plant('sessions/one.jsonl', rollout('one'));
    plant('archived_sessions/two.jsonl.zst', rollout('two', sibling));
    const result = await runSync({ remoteProjectId: 'a' });
    assert.equal(result.uploaded, 2);
    assert.deepEqual(projects, ['b', 'a', 'a']);
    assert.deepEqual(synced.map((s) => s.id).sort(), ['one', 'other', 'two']);
    assert.deepEqual(loadProjectMap('test'), mappings);
    assert.equal((await runSync({ cwd })).cleaned, 0);
    assert.deepEqual(Object.keys(loadManifest('test').entries).sort(), [
      'a/one',
      'a/two',
      'b/other',
    ]);
    await assert.rejects(runSync({ remoteProjectId: 'unknown' }), /unknown/i);
    assert.equal(projects.length, 3);
  } finally {
    server.stop(true);
  }
});

for (const mode of ['select', 'all'] as const) {
  test(`${mode} reports discovery errors once and retains upload state until a complete scan`, async () => {
    const { server, synced } = mockBackend();
    try {
      saveConfig({
        version: 1,
        mode,
        deviceId: 'device',
        deviceName: 'Device',
        cwds: [{ id: 'cwd', name: 'Project', cwd }],
        projects: [
          {
            id: 'local',
            remoteProjectId: 'project',
            name: 'Project',
            cwdIds: ['cwd'],
            origin: 'joined',
            env: 'test',
          },
        ],
      });
      const file = plant('archived_sessions/old.jsonl.zst', rollout('old'));
      assert.equal((await runSync()).uploaded, 1);
      const prior = loadManifest('test').entries['project/old'];
      assert.ok(prior);
      writeFileSync(file, 'invalid zstd');
      plant('sessions/new.jsonl', rollout('new'));
      const result = await runSync();
      assert.equal(result.uploaded, 1);
      assert.equal(result.failed, 1);
      assert.match(result.errors[0]!, /old\.jsonl\.zst/);
      assert.equal(result.cleaned, 0);
      assert.deepEqual(loadManifest('test').entries['project/old'], prior);
      writeFileSync(file, Bun.zstdCompressSync(rollout('old')));
      assert.equal((await runSync()).skipped, 2);
      assert.equal(synced.length, 2);
      rmSync(file);
      assert.equal((await runSync()).cleaned, 1);
    } finally {
      server.stop(true);
    }
  });

  test(`${mode} sync backfills archived history and registers only changed JSONL`, async () => {
    const { server, synced, puts, applications } = mockBackend();
    try {
      saveConfig({
        version: 1,
        mode,
        deviceId: 'device',
        deviceName: 'Device',
        cwds: [{ id: 'cwd', name: 'Project', cwd }],
        projects: [
          {
            id: 'local',
            remoteProjectId: 'project',
            name: 'Project',
            cwdIds: ['cwd'],
            origin: 'joined',
            env: 'test',
          },
        ],
      });
      const text = rollout('old');
      const file = plant('archived_sessions/old.jsonl.zst', text);
      utimesSync(file, new Date('2023-01-01'), new Date('2023-01-01'));
      const first = await runSync();
      assert.equal(first.uploaded, 1, first.errors.join('\n'));
      assert.equal(applications[0]?.localId, 'transcript.jsonl');
      assert.equal(applications[0]?.contentType, 'application/x-ndjson');
      assert.equal(applications[0]?.contentLength, Buffer.byteLength(text));
      assert.equal(
        applications[0]?.contentMD5,
        createHash('md5').update(text).digest('base64'),
      );
      assert.deepEqual(puts, [Buffer.from(text)]);
      assert.equal(synced[0]?.id, 'old');
      assert.equal(synced[0]?.agent, 'codex');
      assert.equal(synced[0]?.cwd, cwd);
      assert.equal(synced[0]?.sizeBytes, Buffer.byteLength(text));
      assert.equal(
        loadManifest('test').entries['project/old']?.transcriptSizeBytes,
        statSync(file).size,
      );
      assert.equal((await runSync()).skipped, 1);
      assert.equal(applications.length, 1);

      const updated = `${text}{"type":"turn_context"}\n`;
      writeFileSync(file, Bun.zstdCompressSync(updated));
      assert.equal((await runSync()).uploaded, 1);
      assert.deepEqual(puts[1], Buffer.from(updated));

      const live = plant('sessions/move.jsonl', rollout('move'));
      assert.equal((await runSync()).uploaded, 1);
      const archive = join(home, '.codex', 'archived_sessions', 'move.jsonl');
      renameSync(live, archive);
      const moved = await runSync();
      assert.equal(moved.cleaned, 0);
      assert.equal(moved.skipped, 2);
      writeFileSync(`${archive}.zst`, Bun.zstdCompressSync(rollout('move')));
      rmSync(archive);
      assert.equal((await runSync()).skipped, 2);
      assert.equal(synced.length, 3);
      assert.equal(
        loadManifest('test').entries['project/move']?.transcriptSizeBytes,
        statSync(`${archive}.zst`).size,
      );
      assert.equal((await runSync({ sessionId: 'move' })).uploaded, 1);
    } finally {
      server.stop(true);
    }
  });
}

test('an unreadable archive at upload time stays pending for the next sync', async () => {
  const { server, applications } = mockBackend();
  try {
    saveConfig({
      version: 1,
      mode: 'all',
      cwds: [],
      deviceId: 'id',
      deviceName: 'device',
    });
    const text = rollout('retry');
    const file = plant('archived_sessions/retry.jsonl.zst', text);
    const failed = await runSync({
      onEvent(event) {
        if (event.phase === 'upload' && !event.fileProgress)
          writeFileSync(file, 'broken');
      },
    });
    assert.equal(failed.failed, 1);
    assert.equal(applications.length, 0);
    assert.equal(loadManifest('test').entries['project/retry'], undefined);
    writeFileSync(file, Bun.zstdCompressSync(text));
    assert.equal((await runSync()).uploaded, 1);
    assert.equal(applications.length, 1);
  } finally {
    server.stop(true);
  }
});
