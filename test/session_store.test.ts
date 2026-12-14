// The session table in the account file and the account pointer (W2 design
// D7, §1.5). Migration of a C1 file never wipes a slot.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  ACCOUNT_POINTER,
  accountFileOfStem,
  accountKeyFile,
  clearAccountPointer,
  readAccountPointer,
  sha256hex,
  writeAccountPointer,
} from '../src/auth/paths.js';
import { SqliteKeySlots, SqliteSession } from '../src/auth/store.js';

const tmp = (): string => mkdtempSync(path.join(tmpdir(), 'gw-mcp-'));

test('SS1 the session table is added to an existing C1 account file and no slot is lost', async () => {
  const dir = tmp();
  try {
    const file = accountKeyFile(dir, 'uid-1');
    const slots = await SqliteKeySlots.open(file);
    await slots.atomically(() => {
      slots.write('galvanic_mcp_person_key_d_uid-1', 'ab');
      slots.write('galvanic_mcp_person_key_ctr_k', '41');
    });
    slots.close();
    const s = await SqliteSession.open(file);
    await s.set({ firebase_uid: 'uid-1', refresh_token: 'r' });
    s.close();
    const again = await SqliteKeySlots.open(file);
    assert.equal(again.read('galvanic_mcp_person_key_d_uid-1'), 'ab');
    assert.equal(again.read('galvanic_mcp_person_key_ctr_k'), '41');
    again.close();
    const s2 = await SqliteSession.open(file);
    assert.deepEqual(await s2.all(), { firebase_uid: 'uid-1', refresh_token: 'r' });
    s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SS2 the account file and the pointer are 0600, the directories 0700', { skip: process.platform === 'win32' }, async () => {
  const dir = path.join(tmp(), 'cfg');
  try {
    const stem = sha256hex('uid-1');
    const s = await SqliteSession.open(accountFileOfStem(dir, stem));
    await s.set({ firebase_uid: 'uid-1' });
    s.close();
    writeAccountPointer(dir, stem);
    assert.equal(statSync(accountFileOfStem(dir, stem)).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(dir, ACCOUNT_POINTER)).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, 'keys')).mode & 0o777, 0o700);
  } finally {
    rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('SS3 pointer: written through a rename, holds the stem only; non-hex or missing reads null; clear is idempotent', () => {
  const dir = tmp();
  try {
    assert.equal(readAccountPointer(dir), null);
    const stem = sha256hex('uid-1');
    writeAccountPointer(dir, stem);
    assert.equal(readFileSync(path.join(dir, ACCOUNT_POINTER), 'utf8'), `${stem}\n`);
    assert.equal(readAccountPointer(dir), stem);
    assert.ok(!readFileSync(path.join(dir, ACCOUNT_POINTER), 'utf8').includes('uid-1'));
    assert.throws(() => writeAccountPointer(dir, 'uid-1'));
    for (const bad of ['', 'xyz\n', stem.toUpperCase(), stem.slice(1)]) {
      writeFileSync(path.join(dir, ACCOUNT_POINTER), bad);
      assert.equal(readAccountPointer(dir), null, bad);
    }
    clearAccountPointer(dir);
    clearAccountPointer(dir);
    assert.equal(readAccountPointer(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SS4 clear() removes the session rows only; the slots table and its rows stay', async () => {
  const dir = tmp();
  try {
    const file = accountKeyFile(dir, 'uid-1');
    const slots = await SqliteKeySlots.open(file);
    await slots.atomically(() => slots.write('k', 'v'));
    const s = await SqliteSession.open(file);
    await s.set({ firebase_uid: 'uid-1', gwjwt: 'j', gwjwt_expires_at: '1' });
    await s.set({ gwjwt: null });
    assert.deepEqual(await s.all(), { firebase_uid: 'uid-1', gwjwt_expires_at: '1' });
    await s.clear();
    assert.deepEqual(await s.all(), {});
    assert.equal(slots.read('k'), 'v');
    s.close();
    slots.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SS5 two processes set and read the same session rows without SQLITE_BUSY failures', async () => {
  const dir = tmp();
  try {
    const file = accountKeyFile(dir, 'uid-1');
    (await SqliteSession.open(file)).close();
    const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'session_worker.js');
    const run = promisify(execFile);
    const [a, b] = await Promise.all([
      run(process.execPath, [worker, file, 'a', '200']),
      run(process.execPath, [worker, file, 'b', '200']),
    ]);
    assert.equal(a.stdout.trim(), 'ok 200');
    assert.equal(b.stdout.trim(), 'ok 200');
    const s = await SqliteSession.open(file);
    const rows = await s.all();
    assert.ok(rows.gwjwt === 'a-199' || rows.gwjwt === 'b-199', String(rows.gwjwt));
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
