// A test PKI minted in process with src/x509/der.ts (WP-C4): Root, Device CA,
// Voice server leaves, a foreign CA, Node Local CAs and node leaves for a
// given SPKI. Fixed validity, so no fixture expires.
//
// Author: Piero Zucchelli

import { createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';

import { bitString, bool, ctx, int, OID, oid, octetString, pem, seq, set, tlv, utf8 } from '../../src/x509/der.js';

export interface Issued {
  certPem: string;
  keyPem: string;
  key: KeyObject;
  name: Buffer;
}

const utc = (s: string): Buffer => tlv(0x17, Buffer.from(s, 'ascii'));
const NOT_BEFORE = utc('260101000000Z');
const NOT_AFTER = utc('491231235959Z');

function name(cn: string, ou?: string): Buffer {
  const rdns = [];
  if (ou !== undefined) rdns.push(set(seq(oid(OID.organizationalUnit), utf8(ou))));
  rdns.push(set(seq(oid(OID.commonName), utf8(cn))));
  return seq(...rdns);
}

function ext(id: string, critical: boolean, value: Buffer): Buffer {
  return critical ? seq(oid(id), bool(true), octetString(value)) : seq(oid(id), octetString(value));
}

export function certificate(o: {
  subject: Buffer;
  spki: Buffer;
  issuer: Buffer;
  issuerKey: KeyObject;
  ca: boolean;
  eku?: string[];
  /** The Voice serial in OID 1.3.6.1.4.1.99999.1.2, UTF8String (relay-server sign-device-cert.sh:59). */
  serial?: string;
}): string {
  const exts = [ext('2.5.29.19', true, o.ca ? seq(bool(true)) : seq())];
  exts.push(ext('2.5.29.15', true, bitString(Buffer.from([o.ca ? 0x06 : 0x80]))));
  if (o.eku) exts.push(ext('2.5.29.37', false, seq(...o.eku.map(oid))));
  if (o.serial !== undefined) exts.push(ext('1.3.6.1.4.1.99999.1.2', false, utf8(o.serial)));
  const serial = randomBytes(8);
  serial[0]! &= 0x7f;
  const tbs = seq(
    ctx(0, true, int(2)),
    int(serial),
    seq(oid(OID.ecdsaWithSha256)),
    o.issuer,
    seq(NOT_BEFORE, NOT_AFTER),
    o.subject,
    o.spki,
    ctx(3, true, seq(...exts)),
  );
  const sig = sign('sha256', tbs, { key: o.issuerKey, dsaEncoding: 'der' });
  return pem('CERTIFICATE', seq(tbs, seq(oid(OID.ecdsaWithSha256)), bitString(sig)));
}

function keyPair(): { key: KeyObject; keyPem: string; spki: Buffer } {
  const p = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    key: p.privateKey,
    keyPem: p.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    spki: p.publicKey.export({ type: 'spki', format: 'der' }),
  };
}

export function rootCa(cn: string): Issued {
  const k = keyPair();
  const n = name(cn);
  return { certPem: certificate({ subject: n, spki: k.spki, issuer: n, issuerKey: k.key, ca: true }), keyPem: k.keyPem, key: k.key, name: n };
}

export function subCa(parent: Issued, cn: string): Issued {
  const k = keyPair();
  const n = name(cn);
  return { certPem: certificate({ subject: n, spki: k.spki, issuer: parent.name, issuerKey: parent.key, ca: true }), keyPem: k.keyPem, key: k.key, name: n };
}

export function serverLeaf(ca: Issued, cn: string, serial?: string): Issued {
  const k = keyPair();
  const n = name(cn, 'Devices');
  return {
    certPem: certificate({
      subject: n,
      spki: k.spki,
      issuer: ca.name,
      issuerKey: ca.key,
      ca: false,
      eku: ['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'],
      ...(serial === undefined ? {} : { serial }),
    }),
    keyPem: k.keyPem,
    key: k.key,
    name: n,
  };
}

/** A node leaf for spki (the CSR's), clientAuth, as K2 issues it. */
export function nodeLeafPem(ca: Issued, spki: Buffer, cn = 'node'): string {
  return certificate({ subject: name(cn), spki, issuer: ca.name, issuerKey: ca.key, ca: false, eku: ['1.3.6.1.5.5.7.3.2'] });
}

/** The whole test PKI. */
export function testPki() {
  const root = rootCa('Test Root CA');
  const device = subCa(root, 'Test Device CA');
  const voice = serverLeaf(device, 'galvanicvoice-0a1b2c3d', 'GW-GV-2622-0002');
  const otherVoice = serverLeaf(device, 'galvanicvoice-ffffffff', 'GW-GV-2622-0009');
  const voiceNoSerial = serverLeaf(device, 'galvanicvoice-0a1b2c3d');
  const notVoiceForm = serverLeaf(device, 'some-server');
  const foreignRoot = rootCa('Foreign CA');
  const foreignVoice = serverLeaf(foreignRoot, 'galvanicvoice-0a1b2c3d');
  const nodeA = rootCa('Node Local CA A');
  const nodeB = rootCa('Node Local CA B');
  return { root, device, voice, otherVoice, voiceNoSerial, notVoiceForm, foreignRoot, foreignVoice, nodeA, nodeB, trust: [device.certPem, root.certPem] };
}

export const spkiOfKey = (k: KeyObject): Buffer => createPublicKey(k).export({ type: 'spki', format: 'der' });
