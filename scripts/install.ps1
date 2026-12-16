# Installs the Galvanic Voice MCP connector in Claude Code, on Windows (PowerShell):
#
#   irm https://raw.githubusercontent.com/GalvanicWorks/galvanic-voice-mcp/main/scripts/install.ps1 | iex
#
# 1. Checks for Node.js at the version package.json "engines" asks for.
# 2. When it is missing or older, asks before installing the current LTS
#    release from nodejs.org, checked against nodejs.org's SHA-256 list: the
#    official .zip in the user's own folder, on the user's PATH. No
#    administrator rights are needed (Piero, 16 Dec 2026: "We don't have a
#    sudo access").
# 3. Adds the connector to Claude Code (claude mcp add galvanic-voice ...).
#
# Nothing is installed without a "y". In Claude Desktop, use the extension
# galvanic-voice.mcpb instead: it needs no Node.js of its own.
#
# Environment, for tests: GW_NODE_DIST (default https://nodejs.org/dist),
# GW_ANSWER (y or n: the answer, instead of asking).
#
# Author: Piero Zucchelli

$ErrorActionPreference = 'Stop'

$NeedMajor = 22
$NeedMinor = 13
$Dist = if ($env:GW_NODE_DIST) { $env:GW_NODE_DIST } else { 'https://nodejs.org/dist' }
$Pkg = '@galvanicworks/galvanic-voice-mcp'
$Mcpb = 'https://github.com/GalvanicWorks/galvanic-voice-mcp/releases/latest/download/galvanic-voice.mcpb'

function Ask([string]$Question) {
  if ($env:GW_ANSWER) { $a = $env:GW_ANSWER; Write-Host "$Question [y/N] $a" }
  else { $a = Read-Host "$Question [y/N]" }
  return $a -match '^(y|yes)$'
}

function Test-NodeOk {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { return $false }
  $v = (& node -p 'process.versions.node').Trim()
  $p = $v.Split('.')
  return ([int]$p[0] -gt $NeedMajor) -or (([int]$p[0] -eq $NeedMajor) -and ([int]$p[1] -ge $NeedMinor))
}

# The official .zip, unpacked in %LOCALAPPDATA%\Programs\nodejs and put on the
# user's PATH: no administrator rights.
function Install-Node {
  # index.json lists the releases newest first; "lts" is false or the codename.
  $ver = (Invoke-RestMethod "$Dist/index.json" | Where-Object { $_.lts -ne $false } | Select-Object -First 1).version
  if (-not $ver) { throw "no LTS release in $Dist/index.json" }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $name = "node-$ver-win-$arch"
  $file = "$name.zip"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp $file
    Invoke-WebRequest "$Dist/$ver/$file" -OutFile $zip -UseBasicParsing
    $sums = (Invoke-WebRequest "$Dist/$ver/SHASUMS256.txt" -UseBasicParsing).Content -split "`n"
    $want = ($sums | Where-Object { ($_ -split '\s+')[1] -eq $file } | ForEach-Object { ($_ -split '\s+')[0] }) | Select-Object -First 1
    if (-not $want) { throw "$file is not in $Dist/$ver/SHASUMS256.txt" }
    if ((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -ne $want.ToLower()) { throw "$file does not match its SHA-256 on nodejs.org" }
    $root = Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    Expand-Archive -Path $zip -DestinationPath $root -Force
  } finally {
    Remove-Item -Recurse -Force $tmp
  }
  $dir = Join-Path $root $name
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', (@($dir) + ($userPath -split ';' | Where-Object { $_ })) -join ';', 'User')
  }
  $env:Path = "$dir;$env:Path"
  Write-Host "Node.js $ver installed in $dir, on your PATH. Open a new terminal before starting Claude Code."
  if (-not (Test-NodeOk)) { throw "Node.js is still not available at $NeedMajor.$NeedMinor or later" }
}

if (Test-NodeOk) {
  Write-Host "Node.js $((& node -p 'process.versions.node').Trim()) found."
} else {
  if (Get-Command node -ErrorAction SilentlyContinue) {
    Write-Host "Node.js $((& node -p 'process.versions.node').Trim()) is older than $NeedMajor.$NeedMinor, which the connector needs."
  } else {
    Write-Host "Node.js is not installed. The connector needs Node.js $NeedMajor.$NeedMinor or later."
  }
  if (Ask 'Install the current LTS release of Node.js from nodejs.org now?') {
    Install-Node
  } else {
    Write-Host 'Nothing installed. Install Node.js from https://nodejs.org and run this again.'
    Write-Host "In Claude Desktop, the extension needs no Node.js: $Mcpb"
    return
  }
}

if (Get-Command claude -ErrorAction SilentlyContinue) {
  & claude mcp get galvanic-voice *> $null
  if ($LASTEXITCODE -eq 0) {
    Write-Host 'The connector galvanic-voice is already in Claude Code.'
  } else {
    # On Windows, Claude Code starts npx through cmd /c (npx is npx.cmd).
    & claude mcp add galvanic-voice -- cmd /c npx -y $Pkg
    Write-Host 'Added to Claude Code. Start Claude Code and ask it to sign in to Galvanic Voice.'
  }
} else {
  Write-Host 'Claude Code (the claude command) is not installed. Node.js is ready; add the connector with:'
  Write-Host "  claude mcp add galvanic-voice -- cmd /c npx -y $Pkg"
  Write-Host "In Claude Desktop, use the extension instead: $Mcpb"
}
