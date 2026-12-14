// Child process of store_sqlite.test.ts.
//
//   counter_worker.js count <file> <kid> <M>   nextCounter M times, prints one JSON array
//   counter_worker.js hold <file>              BEGIN IMMEDIATE, prints "held", keeps stdin open until killed
//
// Author: Piero Zucchelli

import { DatabaseSync } from 'node:sqlite';

import { SqliteKeySlots } from '../../src/auth/store.js';
import { PersonKeyStore } from '../../src/signing/key_store.js';

const [mode, file, kid, m] = process.argv.slice(2);

if (mode === 'count' && file && kid && m) {
  const slots = await SqliteKeySlots.open(file);
  const store = new PersonKeyStore({ slots, prefix: PersonKeyStore.mcpPrefix });
  const got: number[] = [];
  for (let i = 0; i < Number(m); i++) got.push(await store.nextCounter(kid));
  slots.close();
  process.stdout.write(JSON.stringify(got) + '\n');
} else if (mode === 'hold' && file) {
  const db = new DatabaseSync(file);
  db.exec('BEGIN IMMEDIATE');
  db.exec("INSERT INTO slots(k, v) VALUES('held_by_killed_child', '1')");
  process.stdout.write('held\n');
  // Stay alive, the lock held, until the parent kills this process.
  process.stdin.resume();
} else {
  process.stderr.write('usage: counter_worker.js count <file> <kid> <M> | hold <file>\n');
  process.exit(2);
}
