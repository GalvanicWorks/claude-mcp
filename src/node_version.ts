// The Node.js the connector needs: package.json "engines" ">=X.Y[.Z]", and
// the message that says so when the computer's Node.js is older.
//
// Author: Piero Zucchelli

/** X.Y.Z from "22.13.0", "v22.13" or ">=22.13"; missing parts are 0. */
export function parseVersion(v: string): [number, number, number] {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v);
  if (m === null) throw new Error(`not a version: ${v}`);
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

/** The minimum of an engines range written ">=X.Y[.Z]", the only form the package uses. */
export function engineMinimum(range: string): string {
  const m = /^\s*>=\s*(\d+(?:\.\d+){0,2})\s*$/.exec(range);
  if (m === null) throw new Error(`engines.node is not ">=X.Y": ${range}`);
  return m[1]!;
}

/** A message for the user when `running` is older than the engines range, else null. */
export function nodeVersionProblem(running: string, range: string): string | null {
  const need = engineMinimum(range);
  const a = parseVersion(running);
  const b = parseVersion(need);
  for (let i = 0; i < 3; i++) {
    if (a[i]! > b[i]!) return null;
    if (a[i]! < b[i]!) {
      return (
        `The Galvanic Voice MCP connector needs Node.js ${need} or later; this computer has Node.js ${running}. ` +
        'Install the LTS version from https://nodejs.org, then restart your assistant. ' +
        'In Claude Desktop, the connector\'s extension (galvanic-voice.mcpb) needs no Node.js of its own: ' +
        'https://github.com/GalvanicWorks/galvanic-voice-mcp#21-add-the-connector'
      );
    }
  }
  return null;
}
