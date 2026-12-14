// Doc 0132 WP-C6: the app's JSON encoders, so a command tool writes the bytes
// the app's publisher writes (pinned by test/fixtures/mcp_publisher_bodies.json,
// produced by galvanic test/core/services/mqtt/mcp_publisher_fixture_test.dart).
//
// dartJsonEncode = dart:convert jsonEncode for the values the catalogue
// builds. A map keeps insertion order (a JS object would move integer-like
// keys first, so ordered members are a Map). A Dart double prints as
// double.toString: integer values with ".0", -0.0 as "-0.0", exponents as JS
// prints them ("1e+21", "1e-7"); the dart_json samples of the fixture pin
// every rule (DJ1). A string is escaped exactly as JSON.stringify escapes it
// (the same samples).
//
// crewEncode = CrewHandler._encode (galvanic crew_handler.dart:551-599): its
// own writer, which escapes only \ " \n \r \t and writes every other
// character raw.
//
// dartJsonDecode = dart:convert jsonDecode's number split: a JSON number with
// a fraction or an exponent is a double, any other an int (for _signCopies,
// which re-encodes a decoded body).
//
// A number given by an MCP caller in a free-form member (a waypoint, a
// schedule) arrives through JSON.parse, which drops the ".0" of an
// integer-valued double: fromJs writes it as an integer there. A Voice reads
// both as the same JSON number.
//
// Author: Piero Zucchelli

/** A Dart double. */
export class DartDouble {
  constructor(readonly value: number) {
    if (!Number.isFinite(value)) throw new RangeError('jsonEncode has no form for a non-finite double');
  }
}

export type DartValue =
  | null
  | boolean
  | string
  | number
  | DartDouble
  | readonly DartValue[]
  | ReadonlyMap<string, DartValue>
  | { readonly [k: string]: DartValue };

export const dbl = (n: number): DartDouble => new DartDouble(n);

/** Dart's double.toString for a finite double. */
export function dartDoubleString(x: number): string {
  if (Object.is(x, -0)) return '-0.0';
  const s = String(x);
  return /^-?[0-9]+$/.test(s) ? `${s}.0` : s;
}

function intString(n: number): string {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${n} is not a Dart int the connector writes`);
  return String(n);
}

function entries(v: ReadonlyMap<string, DartValue> | { readonly [k: string]: DartValue }): [string, DartValue][] {
  return v instanceof Map ? [...v.entries()] : Object.entries(v);
}

export function dartJsonEncode(v: DartValue): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') return intString(v);
  if (v instanceof DartDouble) return dartDoubleString(v.value);
  if (Array.isArray(v)) return `[${v.map((x) => dartJsonEncode(x as DartValue)).join(',')}]`;
  return `{${entries(v as ReadonlyMap<string, DartValue>)
    .map(([k, x]) => `${JSON.stringify(k)}:${dartJsonEncode(x)}`)
    .join(',')}}`;
}

function crewEscape(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
}

/** CrewHandler._encode / _writeValue (crew_handler.dart:551-599). */
export function crewEncode(v: DartValue): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return `"${crewEscape(v)}"`;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return intString(v);
  if (v instanceof DartDouble) return dartDoubleString(v.value);
  if (Array.isArray(v)) return `[${v.map((x) => crewEncode(x as DartValue)).join(',')}]`;
  // _encode writes the key unescaped.
  return `{${entries(v as ReadonlyMap<string, DartValue>)
    .map(([k, x]) => `"${k}":${crewEncode(x)}`)
    .join(',')}}`;
}

/** A value from JSON.parse (an MCP caller's free-form member) as a Dart value: non-integers are doubles. */
export function fromJs(v: unknown): DartValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isInteger(v) && !Object.is(v, -0) ? v : new DartDouble(v);
  if (Array.isArray(v)) return v.map(fromJs);
  if (typeof v === 'object') {
    const m = new Map<string, DartValue>();
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) m.set(k, fromJs(x));
    return m;
  }
  throw new TypeError(`no Dart value for ${typeof v}`);
}

/** jsonDecode keeping dart:convert's int/double split and the member order. Throws SyntaxError on bad JSON. */
export function dartJsonDecode(text: string): DartValue {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
  };
  const fail = (): never => {
    throw new SyntaxError(`bad JSON at ${i}`);
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail();
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): DartValue => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const m = new Map<string, DartValue>();
      ws();
      if (text[i] === '}') {
        i++;
        return m;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const k = str();
        ws();
        if (text[i] !== ':') fail();
        i++;
        m.set(k, value());
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return m;
        }
        fail();
      }
    }
    if (c === '[') {
      i++;
      const a: DartValue[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return a;
      }
      for (;;) {
        a.push(value());
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return a;
        }
        fail();
      }
    }
    if (c === '"') return str();
    for (const [lit, v] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (text.startsWith(lit, i)) {
        i += lit.length;
        return v;
      }
    }
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (m === null) return fail();
    i += m[0].length;
    const n = Number(m[0]);
    return m[2] !== undefined || m[3] !== undefined ? new DartDouble(n) : n;
  };
  const v = value();
  ws();
  if (i !== text.length) fail();
  return v;
}
