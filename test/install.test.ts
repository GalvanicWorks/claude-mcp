// Installing without a Node.js (Erwin Weselmann, 16 Dec 2026: "a normal Mac
// has no Node.js installed"): the version message of the command
// (src/node_version.ts, src/cli.ts), the install scripts (scripts/install.sh,
// scripts/install.ps1) and the Claude Desktop extension's manifest
// (scripts/release_checks.ts mcpbManifest).
//
// install.sh runs for real, against a fake nodejs.org served from files
// (GW_NODE_DIST=file://...), with fake node and claude commands on a PATH that
// holds nothing else.
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MCPB_FILE, mcpbManifest } from '../scripts/release_checks.js';
import { engineMinimum, nodeVersionProblem, parseVersion } from '../src/node_version.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const repoFile = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
const PKG = JSON.parse(repoFile('package.json')) as {
  name: string;
  version: string;
  description: string;
  author: string;
  license: string;
  engines: { node: string };
  bin: Record<string, string>;
};

test('IN1 node version: an older Node.js gets a message that says what to install; the same or newer none', () => {
  assert.deepEqual(parseVersion('v22.13'), [22, 13, 0]);
  assert.equal(engineMinimum('>=22.13'), '22.13');
  assert.throws(() => engineMinimum('^22.13'), /not ">=X.Y"/);
  const m = nodeVersionProblem('18.19.0', '>=22.13');
  assert.ok(m !== null && m.includes('needs Node.js 22.13 or later') && m.includes('has Node.js 18.19.0'), String(m));
  assert.ok(m.includes('https://nodejs.org'));
  assert.ok(m.includes('galvanic-voice.mcpb'));
  assert.notEqual(nodeVersionProblem('22.12.9', '>=22.13'), null);
  assert.equal(nodeVersionProblem('22.13.0', '>=22.13'), null);
  assert.equal(nodeVersionProblem('22.19.0', '>=22.13'), null);
  assert.equal(nodeVersionProblem('26.15.0', '>=22.13'), null);
});

test('IN2 the command is the version check, which then starts the connector', () => {
  assert.equal(PKG.bin['galvanic-voice-mcp'], 'dist/cli.js');
  const cli = repoFile('src/cli.ts');
  // The check runs before main.js is loaded: main.js imports node:sqlite.
  assert.ok(cli.indexOf('nodeVersionProblem(') < cli.indexOf("await import('./main.js')"));
  assert.equal(/^import .*\.\/main\.js/m.test(cli), false, 'main.js is imported statically');
});

test('IN3 the install scripts ask for the Node.js package.json "engines" asks for', () => {
  const [major, minor] = engineMinimum(PKG.engines.node).split('.');
  const sh = repoFile('scripts/install.sh');
  const ps = repoFile('scripts/install.ps1');
  assert.ok(sh.includes(`NEED_MAJOR=${major}\n`) && sh.includes(`NEED_MINOR=${minor}\n`));
  assert.ok(ps.includes(`$NeedMajor = ${major}\n`) && ps.includes(`$NeedMinor = ${minor}\n`));
  assert.ok(ps.includes('claude mcp add galvanic-voice -- cmd /c npx -y $Pkg'), 'Windows: npx through cmd /c');
  for (const s of [sh, ps]) {
    assert.ok(s.includes(`npx -y`) && s.includes(PKG.name));
    assert.ok(s.includes('claude mcp add galvanic-voice --'));
    assert.ok(s.includes(`releases/latest/download/${MCPB_FILE}`));
  }
});

test('IN4 the extension manifest follows package.json and names the connector as inside Claude', () => {
  const m = mcpbManifest(PKG) as {
    name: string;
    version: string;
    server: { type: string; entry_point: string; mcp_config: { command: string; args: string[] } };
    compatibility: { runtimes: { node: string } };
  };
  assert.equal(m.name, 'galvanic-voice');
  assert.equal(m.version, PKG.version);
  assert.equal(m.server.type, 'node');
  assert.equal(m.server.entry_point, 'dist/cli.js');
  assert.deepEqual(m.server.mcp_config, { command: 'node', args: ['${__dirname}/dist/cli.js'] });
  assert.equal(m.compatibility.runtimes.node, PKG.engines.node);
  // Anthropic's own validator accepts it.
  const dir = mkdtempSync(join(tmpdir(), 'mcpb-'));
  try {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    const r = spawnSync(join(ROOT, 'node_modules', '.bin', 'mcpb'), ['validate', join(dir, 'manifest.json')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- install.sh, for real ----------------------------------------------------

const TOOLS = ['sh', 'awk', 'curl', 'uname', 'mktemp', 'rm', 'cut', 'grep', 'tar', 'xz', 'gzip', 'mkdir', 'ln', 'sha256sum', 'cat', 'printf'];
const FAKE_LTS = 'v99.1.0';

interface ShRig { root: string; home: string; bin: string; dist: string; log: string }

function which(cmd: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
  const p = r.stdout.trim();
  return r.status === 0 && p.startsWith('/') ? p : null;
}

function exe(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function shRig(): ShRig {
  const root = mkdtempSync(join(tmpdir(), 'install-sh-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const dist = join(root, 'dist');
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(dist);
  for (const t of TOOLS) {
    const p = which(t);
    if (p !== null) symlinkSync(p, join(bin, t));
  }
  return { root, home, bin, dist, log: join(root, 'calls.log') };
}

/** A fake node at `version` (node -p 'process.versions.node' prints it). */
function fakeNode(dir: string, version: string): void {
  exe(join(dir, 'node'), `echo "${version}"`);
}

/** A fake claude: logs every call; `mcp get` succeeds only when $1 says so. */
function fakeClaude(r: ShRig, registered: boolean): void {
  exe(join(r.bin, 'claude'), `echo "claude $*" >> "${r.log}"\n[ "$1 $2" = "mcp get" ] && exit ${registered ? 0 : 1}\nexit 0`);
}

/** A fake nodejs.org: index.tab with one LTS release, its linux archive and SHASUMS256.txt. */
function fakeDist(r: ShRig, o: { corrupt?: boolean; os?: 'linux' | 'darwin'; arch?: string } = {}): string {
  const os = o.os ?? 'linux';
  const arch = o.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64');
  const name = `node-${FAKE_LTS}-${os}-${arch}`;
  const src = join(r.root, 'src', name, 'bin');
  mkdirSync(src, { recursive: true });
  fakeNode(src, '99.1.0');
  exe(join(src, 'npx'), 'exit 0');
  exe(join(src, 'npm'), 'exit 0');
  mkdirSync(join(r.dist, FAKE_LTS));
  const file = os === 'darwin' ? `${name}.tar.gz` : `${name}.tar.xz`;
  const t = spawnSync('tar', [os === 'darwin' ? '-czf' : '-cJf', join(r.dist, FAKE_LTS, file), '-C', join(r.root, 'src'), name]);
  assert.equal(t.status, 0, String(t.stderr));
  const sum = createHash('sha256').update(readFileSync(join(r.dist, FAKE_LTS, file))).digest('hex');
  writeFileSync(join(r.dist, FAKE_LTS, 'SHASUMS256.txt'), `${o.corrupt ? '0'.repeat(64) : sum}  ${file}\n`);
  const cols = 'version\tdate\tfiles\tnpm\tv8\tuv\tzlib\topenssl\tmodules\tlts\tsecurity';
  // Newest first: a Current release (lts "-"), then the LTS one.
  writeFileSync(join(r.dist, 'index.tab'), `${cols}\nv100.0.0\t2026-12-01\t-\t-\t-\t-\t-\t-\t-\t-\tfalse\n${FAKE_LTS}\t2026-11-01\t-\t-\t-\t-\t-\t-\t-\tTest\tfalse\n`);
  return name;
}

function installSh(r: ShRig, env: Record<string, string>): { status: number | null; out: string } {
  const p = spawnSync(join(r.bin, 'sh'), [join(ROOT, 'scripts', 'install.sh')], {
    env: { PATH: r.bin, HOME: r.home, GW_NODE_DIST: `file://${r.dist}`, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: p.status, out: p.stdout + p.stderr };
}

const calls = (r: ShRig): string => (existsSync(r.log) ? readFileSync(r.log, 'utf8') : '');
const linuxOnly = process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64');

test('IN5 install.sh, no Node.js, answer no: says so, installs nothing, exit 1', () => {
  const r = shRig();
  try {
    fakeClaude(r, false);
    const p = installSh(r, { GW_ANSWER: 'n' });
    assert.equal(p.status, 1, p.out);
    assert.ok(p.out.includes('Node.js is not installed. The connector needs Node.js 22.13 or later.'), p.out);
    assert.ok(p.out.includes('Nothing installed.') && p.out.includes('galvanic-voice.mcpb'), p.out);
    assert.equal(existsSync(join(r.home, '.local')), false);
    assert.equal(calls(r), '');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN6 install.sh, an older Node.js: says which, asks, and stops on no', () => {
  const r = shRig();
  try {
    fakeNode(r.bin, '18.19.0');
    const p = installSh(r, { GW_ANSWER: 'n' });
    assert.equal(p.status, 1, p.out);
    assert.ok(p.out.includes('Node.js 18.19.0 is older than 22.13'), p.out);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN7 install.sh, no terminal and no answer: never installs', () => {
  const r = shRig();
  try {
    fakeDist(r);
    const p = spawnSync('setsid', ['-w', join(r.bin, 'sh'), join(ROOT, 'scripts', 'install.sh')], {
      env: { PATH: r.bin, HOME: r.home, GW_NODE_DIST: `file://${r.dist}` },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (p.error !== undefined) return; // no setsid on this system
    assert.equal(p.status, 1, p.stdout + p.stderr);
    assert.ok(p.stdout.includes('(no terminal: no)'), p.stdout);
    assert.equal(existsSync(join(r.home, '.local')), false);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN8 install.sh, Node.js present: adds the connector to Claude Code, once', () => {
  const r = shRig();
  try {
    fakeNode(r.bin, '22.19.0');
    fakeClaude(r, false);
    let p = installSh(r, {});
    assert.equal(p.status, 0, p.out);
    assert.ok(p.out.includes('Node.js 22.19.0 found.'), p.out);
    assert.ok(calls(r).includes(`claude mcp add galvanic-voice -- npx -y ${PKG.name}\n`), calls(r));
    fakeClaude(r, true);
    rmSync(r.log);
    p = installSh(r, {});
    assert.equal(p.status, 0, p.out);
    assert.ok(p.out.includes('already in Claude Code'), p.out);
    assert.equal(calls(r).includes('mcp add'), false, calls(r));
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN9 install.sh, no Claude Code: Node.js ready, prints the command and the extension', () => {
  const r = shRig();
  try {
    fakeNode(r.bin, '22.13.0');
    const p = installSh(r, {});
    assert.equal(p.status, 0, p.out);
    assert.ok(p.out.includes(`claude mcp add galvanic-voice -- npx -y ${PKG.name}`), p.out);
    assert.ok(p.out.includes(`releases/latest/download/${MCPB_FILE}`), p.out);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN10 install.sh on Linux, answer yes: the LTS (not the newer Current) checked, unpacked in ~/.local, linked, connector added', { skip: !linuxOnly }, () => {
  const r = shRig();
  try {
    const name = fakeDist(r);
    fakeClaude(r, false);
    const p = installSh(r, { GW_ANSWER: 'y' });
    assert.equal(p.status, 0, p.out);
    for (const b of ['node', 'npm', 'npx']) {
      assert.equal(readlinkSync(join(r.home, '.local', 'bin', b)), join(r.home, '.local', 'lib', 'nodejs', name, 'bin', b));
    }
    assert.ok(p.out.includes(`Node.js ${FAKE_LTS} installed`), p.out);
    // ~/.local/bin was not on PATH: the same "y" added it to ~/.profile.
    assert.ok(readFileSync(join(r.home, '.profile'), 'utf8').includes('export PATH="$HOME/.local/bin:$PATH"'));
    assert.ok(calls(r).includes(`claude mcp add galvanic-voice -- npx -y ${PKG.name}`), calls(r));
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN10b install.sh on a Mac (zsh), answer yes: the darwin archive, no sudo, PATH in ~/.zprofile', { skip: process.platform !== 'linux' }, () => {
  const r = shRig();
  try {
    const name = fakeDist(r, { os: 'darwin', arch: 'arm64' });
    // uname as a Mac answers it.
    rmSync(join(r.bin, 'uname'));
    exe(join(r.bin, 'uname'), 'case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac');
    fakeClaude(r, false);
    const p = installSh(r, { GW_ANSWER: 'y', SHELL: '/bin/zsh' });
    assert.equal(p.status, 0, p.out);
    assert.equal(readlinkSync(join(r.home, '.local', 'bin', 'node')), join(r.home, '.local', 'lib', 'nodejs', name, 'bin', 'node'));
    assert.ok(readFileSync(join(r.home, '.zprofile'), 'utf8').includes('export PATH="$HOME/.local/bin:$PATH"'));
    assert.equal(existsSync(join(r.home, '.profile')), false);
    assert.equal(/sudo/.test(repoFile('scripts/install.sh').replace(/^#.*$/gm, '')), false, 'install.sh calls sudo');
    assert.ok(calls(r).includes(`claude mcp add galvanic-voice -- npx -y ${PKG.name}`), calls(r));
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('IN11 install.sh: an archive that does not match its SHA-256 is refused, nothing unpacked', { skip: !linuxOnly }, () => {
  const r = shRig();
  try {
    fakeDist(r, { corrupt: true });
    const p = installSh(r, { GW_ANSWER: 'y' });
    assert.equal(p.status, 1, p.out);
    assert.ok(p.out.includes('does not match its SHA-256 on nodejs.org'), p.out);
    assert.equal(existsSync(join(r.home, '.local', 'lib', 'nodejs')), false);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

// ---- install.ps1, where PowerShell is installed -------------------------------

const PWSH = which('pwsh');

test('IN12a install.ps1 never asks for administrator rights', () => {
  const ps = repoFile('scripts/install.ps1').replace(/^#.*$/gm, '');
  assert.equal(/msiexec|RunAs|'Machine'/.test(ps), false);
  assert.ok(ps.includes(".zip") && ps.includes("'User'"));
});

test('IN12 install.ps1 parses, and without Node.js answers no without installing', { skip: PWSH === null }, () => {
  const ps1 = join(ROOT, 'scripts', 'install.ps1');
  const parse = spawnSync(
    PWSH!,
    ['-NoProfile', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1}', [ref]$null, [ref]$e); if ($e.Count) { $e | % { $_.ToString() }; exit 1 }`],
    { encoding: 'utf8' },
  );
  assert.equal(parse.status, 0, parse.stdout + parse.stderr);
  const root = mkdtempSync(join(tmpdir(), 'install-ps1-'));
  try {
    const p = spawnSync(PWSH!, ['-NoProfile', '-File', ps1], {
      env: { ...process.env, PATH: root, GW_ANSWER: 'n', HOME: root },
      encoding: 'utf8',
    });
    const out = p.stdout + p.stderr;
    assert.ok(out.includes('Node.js is not installed. The connector needs Node.js 22.13 or later.'), out);
    assert.ok(out.includes('Nothing installed.'), out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
