#!/bin/sh
# Installs the Galvanic Voice MCP connector in Claude Code, on macOS and Linux:
#
#   curl -fsSL https://raw.githubusercontent.com/GalvanicWorks/galvanic-voice-mcp/main/scripts/install.sh | sh
#
# 1. Checks for Node.js at the version package.json "engines" asks for.
# 2. When it is missing or older, asks before installing the current LTS
#    release from nodejs.org, checked against nodejs.org's SHA-256 list: the
#    official archive, in ~/.local, linked into ~/.local/bin. No administrator
#    rights and no password are needed (Piero, 16 Dec 2026: "We don't have a
#    sudo access").
# 3. Adds the connector to Claude Code (claude mcp add galvanic-voice ...).
#
# Nothing is installed without a "y". In Claude Desktop, use the extension
# galvanic-voice.mcpb instead: it needs no Node.js of its own.
#
# Environment, for tests: GW_NODE_DIST (default https://nodejs.org/dist),
# GW_ANSWER (y or n: the answer, instead of asking the terminal).
#
# Author: Piero Zucchelli
set -eu

NEED_MAJOR=22
NEED_MINOR=13
DIST="${GW_NODE_DIST:-https://nodejs.org/dist}"
PKG='@galvanicworks/galvanic-voice-mcp'
MCPB='https://github.com/GalvanicWorks/galvanic-voice-mcp/releases/latest/download/galvanic-voice.mcpb'

say() { printf '%s\n' "$*"; }
fail() { printf 'galvanic-voice-mcp install: %s\n' "$*" >&2; exit 1; }

# The answer to a yes/no question: GW_ANSWER, else the terminal (stdin is the
# script itself under curl | sh), else no.
ask() {
  printf '%s [y/N] ' "$1"
  if [ -n "${GW_ANSWER:-}" ]; then
    a="$GW_ANSWER"; say "$a"
  elif (: </dev/tty) 2>/dev/null; then
    read -r a </dev/tty || a=''
  else
    a=''; say '(no terminal: no)'
  fi
  case "$a" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

# 0 when the node on PATH is at least NEED_MAJOR.NEED_MINOR.
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  v="$(node -p 'process.versions.node' 2>/dev/null)" || return 1
  major="${v%%.*}"; rest="${v#*.}"; minor="${rest%%.*}"
  [ "$major" -gt "$NEED_MAJOR" ] || { [ "$major" -eq "$NEED_MAJOR" ] && [ "$minor" -ge "$NEED_MINOR" ]; }
}

fetch() { curl -fsSL "$1" -o "$2" || fail "download failed: $1"; }

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else sha256sum "$1" | cut -d' ' -f1; fi
}

# The newest LTS version (vX.Y.Z), from nodejs.org's index.tab: one release per
# line, newest first, column 10 the LTS codename or "-".
latest_lts() {
  fetch "$DIST/index.tab" "$tmp/index.tab"
  v="$(awk -F'\t' 'NR > 1 && $10 != "-" { print $1; exit }' "$tmp/index.tab")"
  [ -n "$v" ] || fail "no LTS release in $DIST/index.tab"
  printf '%s' "$v"
}

# Downloads $DIST/$ver/$file into $tmp and checks it against SHASUMS256.txt.
download_checked() {
  fetch "$DIST/$1/$2" "$tmp/$2"
  fetch "$DIST/$1/SHASUMS256.txt" "$tmp/SHASUMS256.txt"
  want="$(awk -v f="$2" '$2 == f { print $1 }' "$tmp/SHASUMS256.txt")"
  [ -n "$want" ] || fail "$2 is not in $DIST/$1/SHASUMS256.txt"
  [ "$(sha256 "$tmp/$2")" = "$want" ] || fail "$2 does not match its SHA-256 on nodejs.org"
}

# The official archive for this system, unpacked in ~/.local/lib/nodejs and
# linked into ~/.local/bin: no administrator rights, no password.
install_node() {
  ver="$(latest_lts)"
  case "$(uname -s)" in
    Darwin) os=darwin; ext=tar.gz ;;
    Linux) os=linux; ext=tar.xz ;;
    *) fail "unsupported system $(uname -s): on Windows use install.ps1" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail "no Node.js build for $(uname -m): install Node.js $NEED_MAJOR.$NEED_MINOR or later from https://nodejs.org" ;;
  esac
  name="node-$ver-$os-$arch"
  download_checked "$ver" "$name.$ext"
  mkdir -p "$HOME/.local/lib/nodejs" "$HOME/.local/bin"
  tar -xf "$tmp/$name.$ext" -C "$HOME/.local/lib/nodejs"
  for b in node npm npx; do
    ln -sf "$HOME/.local/lib/nodejs/$name/bin/$b" "$HOME/.local/bin/$b"
  done
  PATH="$HOME/.local/bin:$PATH"; export PATH
  say "Node.js $ver installed in ~/.local/lib/nodejs, linked into ~/.local/bin."
  ensure_local_bin_on_path
  node_ok || fail "Node.js is still not available at $NEED_MAJOR.$NEED_MINOR or later"
}

# Claude Code starts the connector with npx: ~/.local/bin must be on the PATH
# of the shells it starts from.
ensure_local_bin_on_path() {
  case ":${ORIG_PATH}:" in *":$HOME/.local/bin:"*) return 0 ;; esac
  # The file a login shell reads: zsh (the macOS default) ~/.zprofile, else ~/.profile.
  case "${SHELL:-}" in *zsh) rc="$HOME/.zprofile" ;; *) rc="$HOME/.profile" ;; esac
  line='export PATH="$HOME/.local/bin:$PATH"'
  if grep -qsF "$line" "$rc"; then return 0; fi
  if ask "~/.local/bin is not on your PATH. Add it in ~/${rc##*/}?"; then
    printf '\n%s\n' "$line" >> "$rc"
    say "Added to ~/${rc##*/}: open a new terminal before starting Claude Code."
  else
    say "Add ~/.local/bin to your PATH before starting Claude Code."
  fi
}

ORIG_PATH="$PATH"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

if node_ok; then
  say "Node.js $(node -p 'process.versions.node') found."
else
  if command -v node >/dev/null 2>&1; then
    say "Node.js $(node -p 'process.versions.node' 2>/dev/null || echo '?') is older than $NEED_MAJOR.$NEED_MINOR, which the connector needs."
  else
    say "Node.js is not installed. The connector needs Node.js $NEED_MAJOR.$NEED_MINOR or later."
  fi
  if ask "Install the current LTS release of Node.js from nodejs.org now?"; then
    install_node
  else
    say "Nothing installed. Install Node.js from https://nodejs.org and run this again."
    say "In Claude Desktop, the extension needs no Node.js: $MCPB"
    exit 1
  fi
fi

if command -v claude >/dev/null 2>&1; then
  if claude mcp get galvanic-voice >/dev/null 2>&1; then
    say "The connector galvanic-voice is already in Claude Code."
  else
    claude mcp add galvanic-voice -- npx -y "$PKG"
    say "Added to Claude Code. Start Claude Code and ask it to sign in to Galvanic Voice."
  fi
else
  say "Claude Code (the claude command) is not installed. Node.js is ready; add the connector with:"
  say "  claude mcp add galvanic-voice -- npx -y $PKG"
  say "In Claude Desktop, use the extension instead: $MCPB"
fi
