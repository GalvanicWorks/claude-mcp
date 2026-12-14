#!/usr/bin/env bash
# Copies the signed-write vectors from a galvanicvoice-firmware checkout into
# test/fixtures/, byte for byte, and rewrites test/fixtures/PROVENANCE.md from
# the firmware commit that last changed the file and the sha256 of the copy.
# Refuses when the source file has uncommitted changes.
#
# Usage: scripts/vendor-vectors.sh <galvanicvoice-firmware checkout>
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <galvanicvoice-firmware checkout>" >&2
  exit 2
fi
fw="$1"
rel="tests/fixtures/signed_write_vectors.json"
src="$fw/$rel"
here="$(cd "$(dirname "$0")/.." && pwd)"
dst="$here/test/fixtures/signed_write_vectors.json"
prov="$here/test/fixtures/PROVENANCE.md"

[ -f "$src" ] || { echo "not found: $src" >&2; exit 1; }
if [ -n "$(git -C "$fw" status --porcelain -- "$rel")" ]; then
  echo "refused: $src has uncommitted changes" >&2
  exit 1
fi
commit="$(git -C "$fw" log -1 --format=%H -- "$rel")"
[ -n "$commit" ] || { echo "refused: $rel has no commit in $fw" >&2; exit 1; }
commit_date="$(git -C "$fw" log -1 --format=%cs -- "$rel")"

mkdir -p "$(dirname "$dst")"
cp "$src" "$dst"
sum="$(sha256sum "$dst" | cut -d' ' -f1)"

cat > "$prov" <<PROV
# Provenance of signed_write_vectors.json

- source: galvanicvoice-firmware/$rel
- generator: galvanicvoice-firmware/tools/gen_signed_write_vectors.py
- firmware commit: $commit ($commit_date)
- copied: $(date -u +%Y-%m-%d)
- sha256: $sum

The file is an exact copy; it is not edited here. Every private key in it is a test-only key.
PROV
echo "vendored $commit sha256 $sum"
