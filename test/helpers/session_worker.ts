// Child process of session_store.test.ts: session_worker.js <file> <tag> <N>
// sets gwjwt = <tag>-<i> and reads it back N times; prints "ok N".
//
// Author: Piero Zucchelli

import { SqliteSession } from '../../src/auth/store.js';

const [file, tag, n] = process.argv.slice(2);
if (!file || !tag || !n) {
  process.stderr.write('usage: session_worker.js <file> <tag> <N>\n');
  process.exit(2);
}
const s = await SqliteSession.open(file);
let ok = 0;
for (let i = 0; i < Number(n); i++) {
  await s.set({ gwjwt: `${tag}-${i}`, gwjwt_expires_at: String(i) });
  const rows = await s.all();
  if (typeof rows.gwjwt === 'string') ok++;
}
s.close();
process.stdout.write(`ok ${ok}\n`);
