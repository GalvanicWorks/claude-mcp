#!/usr/bin/env bash
# WP-D2 (Doc 0132 §4.1.6): builds and checks the npm package of the connector.
#   1. refuses when this repository or Doc 0133 has uncommitted changes;
#   2. builds from an empty dist/ with the locked dependencies, and runs the tests;
#   3. writes README.md from Doc 0133 (scripts/release_checks.ts readme);
#   4. runs npm pack --dry-run --json and checks its file list (release_checks.ts pack);
#   5. builds the Claude Desktop extension release/galvanic-voice.mcpb: dist/ with
#      the production dependencies and manifest.json (release_checks.ts manifest),
#      validated and packed by Anthropic's mcpb tool. Claude Desktop runs it with
#      the Node.js it ships, so its user installs nothing else.
# If step 4 fails, README.md is already rewritten: the tree is then dirty and a
# rerun is refused until README.md is restored (git checkout README.md).
# The version, "private" and the publication are WP-D1: nothing here publishes.
#
# Usage: scripts/release.sh <galvanicvoice directory, holding docs/specs/0133-…>
# (the galvanicvoice directory of the galvanic-works repository; the commit
# written into README.md is that repository's last commit of Doc 0133).
#
# Author: Piero Zucchelli
set -euo pipefail
unset CDPATH

if [ $# -ne 1 ]; then
  echo "usage: $0 <galvanicvoice directory>" >&2
  exit 2
fi
gv="$(cd "$1" && pwd)"
rel="docs/specs/0133-open-integration-mcp-user-manual.md"
doc="$gv/$rel"
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"

[ -f "$doc" ] || { echo "not found: $doc" >&2; exit 1; }
# Assigned first, so that a git failure stops the script (set -e) instead of reading as clean.
st="$(git -C "$gv" status --porcelain -- "$rel")"
if [ -n "$st" ]; then
  echo "refused: $doc has uncommitted changes" >&2
  exit 1
fi
st="$(git status --porcelain)"
if [ -n "$st" ]; then
  echo "refused: $here has uncommitted changes" >&2
  exit 1
fi
commit="$(git -C "$gv" log -1 --format=%H -- "$rel")"
[ -n "$commit" ] || { echo "refused: $rel has no commit in $gv" >&2; exit 1; }
source_repo="$(git -C "$gv" rev-parse --show-toplevel)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

rm -rf dist dist-test
npm ci
npm run build
npm test

node dist-test/scripts/release_checks.js readme "$doc" "$commit" > "$tmp/README.md"
cp "$tmp/README.md" README.md

if ! { npm pack --dry-run --json > "$tmp/pack.json" && node dist-test/scripts/release_checks.js pack "$tmp/pack.json"; }; then
  echo "README.md was rewritten: git checkout README.md to retry" >&2
  exit 1
fi

stage="$tmp/mcpb"
mkdir -p "$stage"
cp -R dist package.json package-lock.json LICENSE README.md PRIVACY.md "$stage/"
node dist-test/scripts/release_checks.js manifest package.json > "$stage/manifest.json"
(cd "$stage" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm package-lock.json)
npx --no-install mcpb validate "$stage/manifest.json"
mkdir -p release
rm -f release/galvanic-voice.mcpb
npx --no-install mcpb pack "$stage" release/galvanic-voice.mcpb
echo "Claude Desktop extension: $here/release/galvanic-voice.mcpb"

if [ -n "$(git status --porcelain -- README.md)" ]; then
  echo "README.md written from Doc 0133 at commit $commit of $source_repo: commit it"
else
  echo "README.md unchanged"
fi
echo "not published: publishing is WP-D1"
