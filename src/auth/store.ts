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
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Opens (creating when absent) the account file, private to this user. */
  static async open(file: string): Promise<SqliteKeySlots> {
    ensurePrivateDir(path.dirname(file));
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
    const slots = new SqliteKeySlots(new DatabaseSync(file));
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
    const run = this.#tail.then(() => this.#transaction(fn));
    this.#tail = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.#db.close();
  }

  #stmt(s: StatementSync | null): StatementSync {
    if (s === null) throw new Error('SqliteKeySlots used before open() finished');
    return s;
  }

  async #transaction<T>(fn: () => T): Promise<T> {
    for (;;) {
      try {
        this.#db.exec('BEGIN IMMEDIATE');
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
      this.#db.exec('ROLLBACK');
      throw e;
    }
    // COMMIT can meet SQLITE_BUSY while another connection holds a SHARED
    // lock; the transaction stays open and COMMIT is tried again.
    for (;;) {
      try {
        this.#db.exec('COMMIT');
        return result;
      } catch (e) {
        if (!isBusy(e)) {
          // Not isTransaction: it exists only from Node 22.16 (engines >=22.13).
          // A ROLLBACK with no transaction open throws, and is ignored.
          try {
            this.#db.exec('ROLLBACK');
          } catch {
            // SQLite already ended the transaction.
          }
          throw e;
        }
        await yieldOnce();
      }
    }
  }
}
