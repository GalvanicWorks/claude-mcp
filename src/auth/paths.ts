// Where the connector keeps its files (design C1 D7, D8).
//
//   Linux    $XDG_CONFIG_HOME/galvanic-voice-mcp when absolute, else ~/.config/galvanic-voice-mcp
//   macOS    ~/Library/Application Support/galvanic-voice-mcp
//   Windows  %APPDATA%\galvanic-voice-mcp
//   any      GW_MCP_CONFIG_DIR when set (tests)
//
// One key file per account: keys/<hex sha256(utf8 firebase uid)>.sqlite, so
// two uids never share a file on a case-insensitive file system.
//
// Directories are created 0700 and tightened to 0700 when broader. On
// Windows modes are ignored: the protection is the per-user ACL of %APPDATA%.
//
// Author: Piero Zucchelli

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const APP_DIR_NAME = 'galvanic-voice-mcp';

export function configDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env['GW_MCP_CONFIG_DIR'];
  if (override) return override;
  if (platform === 'win32') {
    const appData = env['APPDATA'] || path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, APP_DIR_NAME);
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  const xdg = env['XDG_CONFIG_HOME'];
  // XDG Base Directory: a relative value is invalid and ignored.
  return path.posix.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.config'), APP_DIR_NAME);
}

export function sha256hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function accountKeyFile(dir: string, firebaseUid: string): string {
  return path.join(dir, 'keys', `${sha256hex(firebaseUid)}.sqlite`);
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

// The session pointer (W2 design D7): <configDir>/account holds one line, the
// hex file stem of the signed-in account's key file (sha256 of the uid, not
// the uid). Written 0600 through a temporary file and a rename.

export const ACCOUNT_POINTER = 'account';

const STEM = /^[0-9a-f]{64}$/;

export function accountFileOfStem(dir: string, stem: string): string {
  return path.join(dir, 'keys', `${stem}.sqlite`);
}

export function readAccountPointer(dir: string): string | null {
  let s: string;
  try {
    s = readFileSync(path.join(dir, ACCOUNT_POINTER), 'utf8');
  } catch {
    return null;
  }
  const line = s.split('\n')[0] ?? '';
  return STEM.test(line) ? line : null;
}

export function writeAccountPointer(dir: string, stem: string): void {
  if (!STEM.test(stem)) throw new Error('account pointer: not a 64-hex stem');
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `${ACCOUNT_POINTER}.tmp-${process.pid}`);
  writeFileSync(tmp, `${stem}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, path.join(dir, ACCOUNT_POINTER));
}

export function clearAccountPointer(dir: string): void {
  try {
    unlinkSync(path.join(dir, ACCOUNT_POINTER));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
