// The connector's KeySlots: one SQLite file per account (design C1 D5, D8),
// through Node's built-in node:sqlite.
//
// Every read-modify-write of PersonKeyStore runs inside one
// BEGIN IMMEDIATE ... COMMIT, executed synchronously, so several connector
// processes on one account never interleave (two never sign the same a_ctr).
// The exclusion is SQLite's file lock, which the OS releases when a process
// dies: no stale-lock window and no timeout. SQLITE_BUSY is answered by
// yielding to the event loop and trying again.
//
// The file is created 0600 before SQLite opens it (the journal inherits the
// file's mode); the directory 0700. Journal mode is SQLite's default (rollback
// journal), no WAL.
//
// Author: Piero Zucchelli

import { closeSync, chmodSync, openSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import type { KeySlots } from '../signing/key_store.js';
import { ensurePrivateDir } from './paths.js';

const SQLITE_BUSY = 5;

/** Whether e is SQLite's SQLITE_BUSY ("database is locked"). */
export function isBusy(e: unknown): boolean {
  if (e === null || typeof e !== 'object') return false;
  const errcode = (e as { errcode?: unknown }).errcode;
  if (typeof errcode === 'number' && (errcode & 0xff) === SQLITE_BUSY) return true;
  const message = (e as { message?: unknown }).message;
  return typeof message === 'string' && message.includes('database is locked');
}

const yieldOnce = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class SqliteKeySlots implements KeySlots {
  readonly #db: DatabaseSync;
  #select: StatementSync | null = null;
  #upsert: StatementSync | null = null;
  #remove: StatementSync | null = null;
  // One transaction at a time on this connection (a COMMIT that meets
  // SQLITE_BUSY yields, and another call must not BEGIN meanwhile).
  readonly #turns = new Turns();

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Opens (creating when absent) the account file, private to this user. */
  static async open(file: string): Promise<SqliteKeySlots> {
    const slots = new SqliteKeySlots(openPrivateDb(file));
    await slots.atomically(() => {
      slots.#db.exec('CREATE TABLE IF NOT EXISTS slots(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    });
    slots.#select = slots.#db.prepare('SELECT v FROM slots WHERE k = ?');
    slots.#upsert = slots.#db.prepare('INSERT INTO slots(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    slots.#remove = slots.#db.prepare('DELETE FROM slots WHERE k = ?');
    return slots;
  }

  read(key: string): string | null {
    const row = this.#stmt(this.#select).get(key) as { v?: unknown } | undefined;
    return row !== undefined && typeof row.v === 'string' ? row.v : null;
  }

  write(key: string, value: string): void {
    this.#stmt(this.#upsert).run(key, value);
  }

  delete(key: string): void {
    this.#stmt(this.#remove).run(key);
  }

  atomically<T>(fn: () => T): Promise<T> {
    return this.#turns.run(() => this.#transaction(fn));
  }

  close(): void {
    this.#db.close();
  }

  #stmt(s: StatementSync | null): StatementSync {
    if (s === null) throw new Error('SqliteKeySlots used before open() finished');
    return s;
  }

  #transaction<T>(fn: () => T): Promise<T> {
    return immediateTransaction(this.#db, fn);
  }
}

/** Creates the account file 0600 when absent (directory 0700), tightens a broader mode, and opens it. */
export function openPrivateDb(file: string): DatabaseSync {
  ensurePrivateDir(path.dirname(file));
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
  return new DatabaseSync(file);
}

/** fn inside BEGIN IMMEDIATE ... COMMIT on db; SQLITE_BUSY yields and tries again. */
export async function immediateTransaction<T>(db: DatabaseSync, fn: () => T): Promise<T> {
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      break;
    } catch (e) {
      if (!isBusy(e)) throw e;
      await yieldOnce();
    }
  }
  let result: T;
  try {
    result = fn();
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  // COMMIT can meet SQLITE_BUSY while another connection holds a SHARED
  // lock; the transaction stays open and COMMIT is tried again.
  for (;;) {
    try {
      db.exec('COMMIT');
      return result;
    } catch (e) {
      if (!isBusy(e)) {
        // Not isTransaction: it exists only from Node 22.16 (engines >=22.13).
        // A ROLLBACK with no transaction open throws, and is ignored.
        try {
          db.exec('ROLLBACK');
        } catch {
          // SQLite already ended the transaction.
        }
        throw e;
      }
      await yieldOnce();
    }
  }
}

/** Runs functions one at a time, in call order; a failure does not stop the next. */
export class Turns {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const r = this.#tail.then(fn);
    this.#tail = r.catch(() => undefined);
    return r;
  }
}

// The session of the signed-in account (W2 design D7, §1.5): a key/value
// table "session" in the same account file as the key slots. Keys are
// append-only; a reader ignores keys it does not know. Opening an existing
// C1 file adds the table and touches no row of "slots".

export const SESSION_KEYS = [
  'firebase_uid',
  'refresh_token',
  'api_key',
  'gwjwt',
  'gwjwt_expires_at',
  'user_uuid',
  'selected_boat',
  // Doc 0132 WP-C4: the local certificate (key and leaves written together, one transaction).
  'node_key_pem',
  'node_cert_kid',
  'node_leaves',
  'node_refused_set',
] as const;
export type SessionKey = (typeof SESSION_KEYS)[number];

export class SqliteSession {
  readonly #db: DatabaseSync;
  readonly #turns = new Turns();

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static async open(file: string): Promise<SqliteSession> {
    const s = new SqliteSession(openPrivateDb(file));
    await s.#atomically(() => {
      s.#db.exec('CREATE TABLE IF NOT EXISTS session(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    });
    return s;
  }

  /** Every row, read inside a transaction (another process may be writing). */
  all(): Promise<Partial<Record<SessionKey, string>>> {
    return this.#atomically(() => {
      const out: Partial<Record<SessionKey, string>> = {};
      for (const row of this.#db.prepare('SELECT k, v FROM session').all() as { k: unknown; v: unknown }[]) {
        if (typeof row.k === 'string' && typeof row.v === 'string' && (SESSION_KEYS as readonly string[]).includes(row.k)) {
          out[row.k as SessionKey] = row.v;
        }
      }
      return out;
    });
  }

  async get(k: SessionKey): Promise<string | null> {
    return (await this.all())[k] ?? null;
  }

  /** Writes every entry in one transaction; a null value deletes the key. */
  set(entries: Partial<Record<SessionKey, string | null>>): Promise<void> {
    return this.#atomically(() => {
      const up = this.#db.prepare('INSERT INTO session(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
      const del = this.#db.prepare('DELETE FROM session WHERE k = ?');
      for (const [k, v] of Object.entries(entries)) {
        if (v === null || v === undefined) del.run(k);
        else up.run(k, v);
      }
    });
  }

  /** Deletes every session row; the slots table is not touched. */
  clear(): Promise<void> {
    return this.#atomically(() => {
      this.#db.exec('DELETE FROM session');
    });
  }

  close(): void {
    this.#db.close();
  }

  #atomically<T>(fn: () => T): Promise<T> {
    return this.#turns.run(() => immediateTransaction(this.#db, fn));
  }
}
