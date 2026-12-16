// WP-D2: README.md from Doc 0133, the npm file list, and a release script that
// never publishes (scripts/release_checks.ts, scripts/release.sh).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { INTERNAL, linkTargets, packProblems, readmeFromDoc, REPO_BLOB } from '../scripts/release_checks.js';

const COMMIT = 'a'.repeat(40);
const DOC = [
  '---',
  'authority: "REF"',
  'status: "OPEN — as designed (Docs 0131 and 0132)"',
  'classification: "PUBLIC — for users of the connector"',
  'rules: "0000a-documentation-organisation.md"',
  '---',
  '',
  '# Galvanic Voice MCP connector — user manual',
  '',
  'The privacy notice is [PRIVACY.md](PRIVACY.md). Issues: <https://github.com/GalvanicWorks/galvanic-voice-mcp/issues>.',
  'Fields: [docs/fields.md](https://github.com/GalvanicWorks/galvanic-voice-mcp/blob/main/docs/fields.md).',
  '',
].join('\n');

const repoFile = (p: string): string => readFileSync(fileURLToPath(new URL(`../../${p}`, import.meta.url)), 'utf8');

/** Every markdown link target (inline, titled or reference-style) that is not absolute. */
const relativeLinks = (md: string): string[] => linkTargets(md).filter((t) => !/^(https:\/\/|mailto:|#)/.test(t));

test('RD1 README from the manual: no frontmatter, no internal document, no relative link', () => {
  const r = readmeFromDoc(DOC, COMMIT);
  assert.equal(r.includes('authority:') || r.includes('rules:') || r.includes('classification:'), false);
  assert.equal(r.includes('Doc 0132') || r.includes('0132'), false);
  assert.deepEqual(relativeLinks(r), []);
  assert.ok(r.includes(`](${REPO_BLOB}PRIVACY.md)`));
  assert.ok(r.includes('](https://github.com/GalvanicWorks/galvanic-voice-mcp/blob/main/docs/fields.md)'));
  assert.ok(r.includes(`at commit ${COMMIT} of its source repository`));
  assert.equal(r.includes('galvanicvoice commit'), false);
  assert.ok(r.includes('\n# Galvanic Voice MCP connector — user manual\n'));
});

test('RD2 README from the manual: refusals', () => {
  assert.throws(() => readmeFromDoc(DOC.replace(/^---\n/, ''), COMMIT), /frontmatter/);
  assert.throws(() => readmeFromDoc(`${DOC}See Doc 0132 §4.\n`, COMMIT), /internal document/);
  assert.throws(() => readmeFromDoc(`${DOC}CONFIDENTIAL\n`, COMMIT), /internal document/);
  assert.throws(() => readmeFromDoc(`${DOC}[spec](0131-open-integration.md)\n`, COMMIT), /relative link/);
  assert.throws(() => readmeFromDoc(`${DOC}As designed (Docs 0131 and 0132).\n`, COMMIT), /internal document: Docs 0131/);
  assert.throws(() => readmeFromDoc(`${DOC}See document 0132.\n`, COMMIT), /internal document: document 0132/);
  assert.throws(() => readmeFromDoc(`${DOC}The spec is \`0132-open-integration-mcp-implementation.md\`.\n`, COMMIT), /internal document: 0132-open-integration-mcp-implementation\.md/);
  assert.throws(() => readmeFromDoc(`${DOC}[privacy](NOTES.md "Privacy notice")\n`, COMMIT), /relative link.*: NOTES\.md/);
  assert.throws(() => readmeFromDoc(`${DOC}[spec][s]\n\n[s]: notes/spec.md\n`, COMMIT), /relative link.*: notes\/spec\.md/);
  assert.throws(() => readmeFromDoc(`${DOC}[old](http://example.com)\n`, COMMIT), /not https.*: http:\/\/example\.com/);
  assert.throws(() => readmeFromDoc(DOC, 'HEAD'), /not a commit/);
});

test('RD2b README from the manual: titled and reference-style links to carried files become absolute', () => {
  const r = readmeFromDoc(`${DOC}See [privacy](PRIVACY.md "Privacy notice") and [licence][l].\n\n[l]: LICENSE\n`, COMMIT);
  assert.ok(r.includes(`[privacy](${REPO_BLOB}PRIVACY.md "Privacy notice")`));
  assert.ok(r.includes(`[l]: ${REPO_BLOB}LICENSE`));
  assert.deepEqual(relativeLinks(r), []);
});

test('RD3 the committed README.md: no frontmatter, no internal document, no relative link', () => {
  const r = repoFile('README.md');
  assert.equal(r.startsWith('---'), false);
  assert.equal(INTERNAL.test(r), false);
  assert.deepEqual(relativeLinks(r), []);
});

const pack = (paths: string[]): string =>
  JSON.stringify([{ entryCount: paths.length, size: 1, unpackedSize: 1, files: paths.map((path) => ({ path, size: 1, mode: 420 })) }]);

test('RD4 npm pack file list', () => {
  const good = ['LICENSE', 'PRIVACY.md', 'README.md', 'package.json', 'dist/cli.js', 'dist/main.js', 'dist/tools/read.js'];
  assert.deepEqual(packProblems(pack(good)), []);
  assert.deepEqual(packProblems(pack([...good, 'test/fixtures/signed_write_vectors.json'])), ['unexpected: test/fixtures/signed_write_vectors.json']);
  assert.deepEqual(packProblems(pack([...good, 'dist/main.js.map'])), ['unexpected: dist/main.js.map']);
  assert.deepEqual(packProblems(pack(good.filter((p) => p !== 'README.md'))), ['missing: README.md']);
  assert.deepEqual(packProblems(pack(good.filter((p) => p !== 'dist/cli.js'))), ['missing: dist/cli.js']);
  assert.deepEqual(packProblems('[]'), ['npm pack gave no file list']);
});

test('RD5 release.sh never publishes and checks the pack', () => {
  const s = repoFile('scripts/release.sh');
  assert.equal(/npm\s+publish/.test(s), false);
  assert.ok(s.includes('npm pack --dry-run --json'));
  assert.ok(s.includes('status --porcelain -- "$rel"'));
});

// release.sh run for real on two temporary repositories: a copy of this
// repository's script, and a manual's source repository. npm is a stub on PATH,
// so nothing is installed, built or packed.
const SCRIPT = repoFile('scripts/release.sh');
const CHECKS_JS = fileURLToPath(new URL('../scripts/release_checks.js', import.meta.url));
const REL = 'docs/specs/0133-open-integration-mcp-user-manual.md';

function git(dir: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

interface Rig { root: string; here: string; gv: string; env: NodeJS.ProcessEnv }

function rig(): Rig {
  const root = mkdtempSync(join(tmpdir(), 'release-sh-'));
  const here = join(root, 'claude mcp');
  const gv = join(root, 'gv');
  const bin = join(root, 'bin');
  mkdirSync(join(here, 'scripts'), { recursive: true });
  mkdirSync(join(gv, 'docs', 'specs'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(here, 'scripts', 'release.sh'), SCRIPT);
  writeFileSync(join(here, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(here, 'README.md'), 'old\n');
  writeFileSync(join(here, '.gitignore'), 'dist/\ndist-test/\n');
  git(here, 'init', '-q');
  git(here, 'add', '-A');
  git(here, 'commit', '-qm', 'init');
  writeFileSync(join(gv, REL), DOC);
  git(gv, 'init', '-q');
  git(gv, 'add', '-A');
  git(gv, 'commit', '-qm', 'manual');
  // npm stub: "test" puts the compiled checks where release.sh runs them;
  // "pack" prints $PACK_JSON. Every call is logged.
  writeFileSync(
    join(bin, 'npm'),
    [
      '#!/usr/bin/env bash',
      'echo "npm $*" >> "$NPM_LOG"',
      'case "$1" in',
      '  test) mkdir -p dist-test/scripts && cp "$CHECKS_JS" dist-test/scripts/ ;;',
      '  pack) printf "%s" "$PACK_JSON" ;;',
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'npm'), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, NPM_LOG: join(root, 'npm.log'), CHECKS_JS, PACK_JSON: '[]' };
  delete env.CDPATH;
  return { root, here, gv, env };
}

function release(r: Rig, arg: string, cwd = r.root, env: NodeJS.ProcessEnv = r.env): { status: number | null; stdout: string; stderr: string } {
  const p = spawnSync('bash', [join(r.here, 'scripts', 'release.sh'), arg], { cwd, env, encoding: 'utf8' });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr };
}

const npmCalls = (r: Rig): string => {
  try {
    return readFileSync(join(r.root, 'npm.log'), 'utf8');
  } catch {
    return '';
  }
};

test('RD6 release.sh refuses an uncommitted file in this repository, before any npm', () => {
  const r = rig();
  try {
    writeFileSync(join(r.here, 'stray.txt'), 'x\n');
    const p = release(r, r.gv);
    assert.equal(p.status, 1, p.stderr);
    assert.ok(p.stderr.includes(`refused: ${r.here} has uncommitted changes`), p.stderr);
    assert.equal(npmCalls(r), '');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('RD7 release.sh refuses an uncommitted manual, before any npm', () => {
  const r = rig();
  try {
    writeFileSync(join(r.gv, REL), `${DOC}more\n`);
    const p = release(r, r.gv);
    assert.equal(p.status, 1, p.stderr);
    assert.ok(p.stderr.includes('refused:') && p.stderr.includes('0133-open-integration-mcp-user-manual.md has uncommitted changes'), p.stderr);
    assert.equal(npmCalls(r), '');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('RD8 release.sh stops on a git failure on the manual, never reading it as clean', () => {
  const r = rig();
  try {
    rmSync(join(r.gv, '.git'), { recursive: true, force: true });
    writeFileSync(join(r.here, 'stray.txt'), 'x\n');
    // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temporary directory.
    const p = release(r, r.gv, r.root, { ...r.env, GIT_CEILING_DIRECTORIES: r.root });
    assert.notEqual(p.status, 0);
    assert.ok(p.stderr.includes('not a git repository'), p.stderr);
    assert.equal(p.stderr.includes(`refused: ${r.here}`), false, p.stderr);
    assert.equal(npmCalls(r), '');
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('RD9 release.sh ignores CDPATH for a relative argument', () => {
  const r = rig();
  try {
    writeFileSync(join(r.here, 'stray.txt'), 'x\n');
    const p = release(r, 'gv', r.root, { ...r.env, CDPATH: r.root });
    assert.equal(p.stderr.includes('not found'), false, p.stderr);
    assert.ok(p.stderr.includes(`refused: ${r.here} has uncommitted changes`), p.stderr);
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});

test('RD10 release.sh: a pack failure says README.md was rewritten and how to retry', () => {
  const r = rig();
  try {
    const p = release(r, r.gv);
    assert.equal(p.status, 1, p.stderr);
    assert.ok(p.stderr.includes('pack: npm pack gave no file list'), p.stderr);
    assert.ok(p.stderr.includes('README.md was rewritten: git checkout README.md to retry'), p.stderr);
    assert.ok(readFileSync(join(r.here, 'README.md'), 'utf8').includes('of its source repository'));
    assert.ok(npmCalls(r).includes('npm pack --dry-run --json'));
  } finally {
    rmSync(r.root, { recursive: true, force: true });
  }
});
