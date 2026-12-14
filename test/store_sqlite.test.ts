// SqliteKeySlots on real files: permissions, persistence, SQLITE_BUSY,
// several processes on one account, a crashed holder (design C1 D5, D8).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';

import { SqliteKeySlots } from '../src/auth/store.js';
import { PersonKeyStore } from '../src/signing/key_store.js';

const WORKER = fileURLToPath(new URL('./helpers/counter_worker.js', import.meta.url));

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const storeOn = (slots: SqliteKeySlots) => new PersonKeyStore({ slots, prefix: PersonKeyStore.mcpPrefix });

function worker(args: string[]): { child: ChildProcess; out: Promise<string> } {
  const child = fork(WORKER, args, { stdio: ['pipe', 'pipe', 'inherit', 'ipc'], execArgv: ['--no-warnings'] });
  let text = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => (text += d));
  const out = new Promise<string>((resolve, reject) => {
    child.on('exit', (code, signal) =>
      code === 0 || signal === 'SIGKILL' ? resolve(text) : reject(new Error(`worker exit ${code} ${signal}`)),
    );
  });
  return { child, out };
}

test(
  'S3 the account file and directories are private',
  { skip: process.platform === 'win32' ? 'win32: file modes are not used; %APPDATA% per-user ACL is the protection' : false },
  async () => {
    const keys = path.join(dir, 'cfg', 'keys');
    const file = path.join(keys, 'a.sqlite');
    const slots = await SqliteKeySlots.open(file);
    slots.close();
    assert.equal(statSync(keys).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    // A pre-existing 0755 directory is tightened to 0700.
    const loose = path.join(dir, 'loose');
    mkdirSync(loose);
    chmodSync(loose, 0o755);
    const s2 = await SqliteKeySlots.open(path.join(loose, 'b.sqlite'));
    s2.close();
    assert.equal(statSync(loose).mode & 0o777, 0o700);
    // A pre-existing 0644 file is tightened to 0600.
    const looseFile = path.join(loose, 'c.sqlite');
    writeFileSync(looseFile, '');
    chmodSync(looseFile, 0o644);
    (await SqliteKeySlots.open(looseFile)).close();
    assert.equal(statSync(looseFile).mode & 0o777, 0o600);
  },
);

/**
 * S4's process count, a test fan-out, not a product constant:
 * GW_MCP_S4_PROCESSES when set to a positive integer, else the CPUs available
 * up to 4; never below 2, since one process tests nothing between processes
 * (a 1-CPU runner).
 */
export function s4Processes(env: NodeJS.ProcessEnv, cpus: number): number {
  const v = env['GW_MCP_S4_PROCESSES'];
  const n = v !== undefined && /^[0-9]+$/.test(v) && Number(v) > 0 ? Number(v) : Math.min(cpus, 4);
  return Math.max(2, n);
}

test('S4a S4 runs at least two processes, on a 1-CPU runner too', () => {
  assert.equal(s4Processes({}, 1), 2);
  assert.equal(s4Processes({}, 3), 3);
  assert.equal(s4Processes({ GW_MCP_S4_PROCESSES: '1' }, 24), 2);
  assert.equal(s4Processes({ GW_MCP_S4_PROCESSES: 'x' }, 3), 3);
});

test('S4b S4 defaults to at most four processes; GW_MCP_S4_PROCESSES overrides', () => {
  assert.equal(s4Processes({}, 4), 4);
  assert.equal(s4Processes({}, 24), 4);
  assert.equal(s4Processes({ GW_MCP_S4_PROCESSES: 'x' }, 24), 4);
  assert.equal(s4Processes({ GW_MCP_S4_PROCESSES: '3' }, 24), 3);
  assert.equal(s4Processes({ GW_MCP_S4_PROCESSES: '16' }, 24), 16);
});

test('S4 counter: several processes never sign the same a_ctr', async () => {
  // P and M are test-load parameters, not product limits.
  const P = s4Processes(process.env, availableParallelism());
  const M = 200;
  const file = path.join(dir, 'keys', 'acct.sqlite');
  (await SqliteKeySlots.open(file)).close();
  const runs = Array.from({ length: P }, () => worker(['count', file, 'kid-1', String(M)]).out);
  const all = (await Promise.all(runs)).flatMap((o) => JSON.parse(o.trim()) as number[]);
  assert.equal(all.length, P * M);
  assert.equal(new Set(all).size, P * M);
  assert.deepEqual([...all].sort((a, b) => a - b), Array.from({ length: P * M }, (_, i) => i + 1));
  const slots = await SqliteKeySlots.open(file);
  assert.equal(slots.read(`${PersonKeyStore.mcpPrefix}person_key_ctr_kid-1`), String(P * M));
  slots.close();
});

test('S5 SQLITE_BUSY is retried, not thrown', async () => {
  const file = path.join(dir, 'keys', 'acct.sqlite');
  const slots = await SqliteKeySlots.open(file);
  const holder = new DatabaseSync(file);
  holder.exec('BEGIN IMMEDIATE');
  let settled = false;
  const pending = storeOn(slots)
    .nextCounter('k')
    .finally(() => (settled = true));
  await new Promise<void>((resolve) =>
    setImmediate(() => {
      assert.equal(settled, false, 'nextCounter finished while another connection held the lock');
      holder.exec('COMMIT');
      resolve();
    }),
  );
  assert.equal(await pending, 1);
  holder.close();
  slots.close();
});

test('S6 values persist across open/close', async () => {
  const file = path.join(dir, 'keys', 'acct.sqlite');
  const a = await SqliteKeySlots.open(file);
  const sa = storeOn(a);
  const k = await sa.keyFor('fb');
  await sa.markRegistered(k.kid);
  assert.equal(await sa.nextCounter(k.kid), 1);
  await sa.markRegistered('other');
  await sa.markWithdrawn('other');
  a.close();
  const b = await SqliteKeySlots.open(file);
  const sb = storeOn(b);
  assert.equal((await sb.existingKey('fb'))!.kid, k.kid);
  assert.equal(await sb.isRegistered(k.kid), true);
  assert.equal(await sb.nextCounter(k.kid), 2);
  assert.equal(await sb.isWithdrawn('other'), true);
  assert.equal(await sb.isRegistered('other'), false);
  b.close();
});

test('S7 a crashed holder does not block', async () => {
  const file = path.join(dir, 'keys', 'acct.sqlite');
  const slots = await SqliteKeySlots.open(file);
  const { child, out } = worker(['hold', file]);
  await new Promise<void>((resolve) => {
    child.stdout!.on('data', (d: string) => {
      if (d.includes('held')) resolve();
    });
  });
  let settled = false;
  const pending = storeOn(slots)
    .nextCounter('k')
    .finally(() => (settled = true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'nextCounter finished while the child held the lock');
  child.kill('SIGKILL');
  await out;
  assert.equal(await pending, 1);
  // The killed child's uncommitted write was rolled back.
  assert.equal(slots.read('held_by_killed_child'), null);
  slots.close();
});

test('S8 an existing file is not truncated on open', async () => {
  const file = path.join(dir, 'keys', 'acct.sqlite');
  const a = await SqliteKeySlots.open(file);
  await storeOn(a).keyFor('fb');
  a.close();
  const before = readFileSync(file);
  assert.ok(before.length > 0);
  const b = await SqliteKeySlots.open(file);
  assert.ok(readFileSync(file).equals(before));
  assert.notEqual(await storeOn(b).existingKey('fb'), null);
  b.close();
});

test('S9 a COMMIT refused for another reason than busy is rolled back, and the next transaction runs', async () => {
  const file = path.join(dir, 'keys', 'acct.sqlite');
  const slots = await SqliteKeySlots.open(file);
  // A deferred foreign key makes COMMIT fail (SQLITE_CONSTRAINT_FOREIGNKEY)
  // and leaves the transaction open, as SQLITE_FULL or SQLITE_IOERR may.
  const other = new DatabaseSync(file);
  other.exec(`CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE child(pid INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER boom AFTER INSERT ON slots WHEN new.k = 'boom' BEGIN INSERT INTO child VALUES(42); END;`);
  other.close();
  await assert.rejects(slots.atomically(() => slots.write('boom', '1')), /FOREIGN KEY/);
  assert.equal(await storeOn(slots).nextCounter('k'), 1);
  assert.equal(slots.read('boom'), null);
  slots.close();
});
