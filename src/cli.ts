#!/usr/bin/env node
// The command galvanic-voice-mcp. It checks the Node.js version against
// package.json "engines" before anything else is loaded: the connector
// imports node:sqlite, which an older Node.js lacks, and would otherwise fail
// with an error that does not say what to install. Then it starts the
// connector (main.ts). stdout stays free for the protocol: the message goes
// to stderr.
//
// Author: Piero Zucchelli

import { nodeVersionProblem } from './node_version.js';
import { ownPackage } from './package_info.js';

const pkg = ownPackage();
const problem = pkg === null ? null : nodeVersionProblem(process.versions.node, pkg.engines.node);
if (problem !== null) {
  process.stderr.write(`[galvanic-voice-mcp] ${problem}\n`);
  process.exit(1);
}
await import('./main.js');
