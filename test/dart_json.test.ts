// The connector's Dart JSON encoder against the Dart samples of the publisher
// fixture (dart_json: produced by jsonEncode in the app's test).
//
// Author: Piero Zucchelli

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { crewEncode, DartDouble, dartJsonDecode, dartJsonEncode, dbl } from '../src/write/dart_json.js';

const FIXTURE = new URL('../../test/fixtures/mcp_publisher_bodies.json', import.meta.url);

test('DJ1 dartJsonEncode matches every dart_json sample', () => {
  const samples = JSON.parse(readFileSync(fileURLToPath(FIXTURE), 'utf8')).dart_json as {
    kind: string;
    input: string | number[];
    json: string;
  }[];
  assert.ok(samples.length > 20);
  for (const s of samples) {
    if (s.kind === 'double') {
      assert.equal(dartJsonEncode(dbl(Number(s.input as string))), s.json, `double ${s.input}`);
    } else {
      assert.equal(dartJsonEncode(String.fromCharCode(...(s.input as number[]))), s.json, `string ${s.json}`);
    }
  }
});

test('DJ2 dartJsonDecode keeps the int/double split and the member order', () => {
  const text = '{"b":1,"a":1.0,"c":[2,2.5,1e3,-0.0],"9":null,"1":"x"}';
  const v = dartJsonDecode(text);
  assert.equal(dartJsonEncode(v), '{"b":1,"a":1.0,"c":[2,2.5,1000.0,-0.0],"9":null,"1":"x"}');
  assert.ok(v instanceof Map);
  assert.ok((v.get('a') as unknown) instanceof DartDouble);
  assert.throws(() => dartJsonDecode('{"a":1'), SyntaxError);
  assert.throws(() => dartJsonDecode('[1] x'), SyntaxError);
});

test('DJ3 crewEncode escapes only \\ " \\n \\r \\t (crew_handler.dart:592-599)', () => {
  assert.equal(crewEncode(new Map([['k', 'a"b\\c\n\r\t\u0001é/']])), '{"k":"a\\"b\\\\c\\n\\r\\t\u0001é/"}');
  assert.equal(crewEncode(new Map<string, null | DartDouble>([['x', dbl(1)], ['y', null]])), '{"x":1.0,"y":null}');
});
