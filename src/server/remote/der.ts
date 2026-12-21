/**
 * The little DER (ASN.1 distinguished encoding) the certificate needs: an encoder for the certificate request (PKCS#10,
 * RFC 2986) the ACME client sends to Let's Encrypt, and a strict reader (definite lengths only, minimal length octets,
 * no trailing bytes) for checking what was built. Node has no CSR builder of its own; keys and signatures come from
 * node:crypto (`spki` export of the public key, ECDSA signature in DER).
 */
import crypto from 'node:crypto';

export const OID = {
  ecPublicKey: '1.2.840.10045.2.1',
  prime256v1: '1.2.840.10045.3.1.7',
  ecdsaWithSHA256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  extensionRequest: '1.2.840.113549.1.9.14',
  subjectAltName: '2.5.29.17',
} as const;

/** Universal tags used here. */
export const TAG = {
  boolean: 0x01,
  integer: 0x02,
  bitString: 0x03,
  octetString: 0x04,
  null: 0x05,
  oid: 0x06,
  utf8String: 0x0c,
  printableString: 0x13,
  ia5String: 0x16,
  utcTime: 0x17,
  generalizedTime: 0x18,
  sequence: 0x30,
  set: 0x31,
} as const;

/** Length octets: short form below 128, else 0x80|n and n big-endian bytes. */
export function derLength(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`DER: bad length ${n}`);
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One element: identifier octet (low tag numbers only), length, content. */
export function tlv(tag: number, content: Buffer): Buffer {
  if (!Number.isInteger(tag) || tag < 0 || tag > 0xff || (tag & 0x1f) === 0x1f) throw new RangeError(`DER: bad tag ${tag}`);
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

export const seq = (...items: Buffer[]): Buffer => tlv(TAG.sequence, Buffer.concat(items));

/** SET OF: DER orders the encodings of the elements as octet strings. */
export const set = (...items: Buffer[]): Buffer => tlv(TAG.set, Buffer.concat([...items].sort(Buffer.compare)));

/** Non-negative INTEGER: minimal big-endian octets, a leading 0x00 when the high bit is set. */
export function int(v: number | bigint | Buffer): Buffer {
  let bytes: Buffer;
  if (Buffer.isBuffer(v)) {
    bytes = v;
  } else {
    let n = BigInt(v);
    if (n < 0n) throw new RangeError('DER: negative INTEGER is not supported');
    const out: number[] = [];
    do {
      out.unshift(Number(n & 0xffn));
      n >>= 8n;
    } while (n > 0n);
    bytes = Buffer.from(out);
  }
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && !(bytes[i + 1] & 0x80)) i++;
  bytes = bytes.subarray(i);
  if (!bytes.length) bytes = Buffer.from([0]);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(TAG.integer, bytes);
}

/** OBJECT IDENTIFIER from its dotted form. */
export function oid(dotted: string): Buffer {
  const arcs = dotted.split('.').map((a) => {
    if (!/^\d+$/.test(a)) throw new RangeError(`DER: bad OID ${dotted}`);
    return BigInt(a);
  });
  if (arcs.length < 2 || arcs[0] > 2n || (arcs[0] < 2n && arcs[1] > 39n)) throw new RangeError(`DER: bad OID ${dotted}`);
  const out: number[] = [];
  const push = (arc: bigint): void => {
    const chunk: number[] = [Number(arc & 0x7fn)];
    for (let v = arc >> 7n; v > 0n; v >>= 7n) chunk.unshift(Number(v & 0x7fn) | 0x80);
    out.push(...chunk);
  };
  push(arcs[0] * 40n + arcs[1]);
  for (const arc of arcs.slice(2)) push(arc);
  return tlv(TAG.oid, Buffer.from(out));
}

export const utf8 = (s: string): Buffer => tlv(TAG.utf8String, Buffer.from(s, 'utf8'));
export const octets = (b: Buffer): Buffer => tlv(TAG.octetString, b);
/** BIT STRING of whole octets (no unused bits). */
export const bits = (b: Buffer): Buffer => tlv(TAG.bitString, Buffer.concat([Buffer.from([0]), b]));
/** Context-specific tag [n]: constructed (EXPLICIT, or IMPLICIT over a constructed type) or primitive. */
export const ctx = (n: number, content: Buffer, constructed = true): Buffer => tlv((constructed ? 0xa0 : 0x80) | n, content);

/** A host name the certificate may carry: lowercase ASCII labels (an IDN comes in its punycode form). */
const DNS_NAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function isDnsName(name: string): boolean {
  return DNS_NAME_RE.test(name);
}

/**
 * PKCS#10 certificate request for `names` (the first one is also the subject CN when it fits the 64-character limit
 * of CN; SAN — every name), public key and signature (ecdsa-with-SHA256) by `key` — a P-256 private key.
 */
export function buildCsr(names: string[], key: crypto.KeyObject): Buffer {
  if (!names.length) throw new RangeError('CSR: no names');
  for (const n of names) if (!isDnsName(n)) throw new RangeError(`CSR: bad name ${JSON.stringify(n)}`);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new TypeError('CSR: the key must be a P-256 private key');
  }
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const subject = names[0].length <= 64 ? seq(set(seq(oid(OID.commonName), utf8(names[0])))) : seq();
  // GeneralName dNSName is [2] IMPLICIT IA5String
  const generalNames = seq(...names.map((n) => ctx(2, Buffer.from(n, 'ascii'), false)));
  const extensions = seq(seq(oid(OID.subjectAltName), octets(generalNames)));
  // attributes [0] IMPLICIT SET OF Attribute; Attribute = SEQUENCE { type, SET OF value }
  const attributes = ctx(0, seq(oid(OID.extensionRequest), set(extensions)));
  const info = seq(int(0), subject, spki, attributes);
  const signature = crypto.sign('sha256', info, { key, dsaEncoding: 'der' });
  return seq(info, seq(oid(OID.ecdsaWithSHA256)), bits(signature));
}

// ---------- reading ---------------------------------------------------------------------------------------

export interface DerNode {
  /** 0 universal, 1 application, 2 context-specific, 3 private */
  cls: number;
  constructed: boolean;
  /** the tag number (low-tag-number form) */
  tag: number;
  /** the identifier octet as it was */
  id: number;
  content: Buffer;
  /** the whole element: identifier, length, content */
  raw: Buffer;
  /** constructed elements: their children; primitive: null */
  children: DerNode[] | null;
}

function readAt(buf: Buffer, pos: number, depth: number): DerNode {
  if (depth > 32) throw new RangeError('DER: nested too deep');
  if (pos + 2 > buf.length) throw new RangeError('DER: truncated header');
  const id = buf[pos];
  if ((id & 0x1f) === 0x1f) throw new RangeError('DER: high tag numbers are not supported');
  let len = buf[pos + 1];
  let at = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0) throw new RangeError('DER: indefinite length');
    if (n > 4) throw new RangeError('DER: length too long');
    if (at + n > buf.length) throw new RangeError('DER: truncated length');
    if (buf[at] === 0) throw new RangeError('DER: length has leading zero');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[at + i];
    if (len < 0x80) throw new RangeError('DER: long form for a short length');
    at += n;
  }
  const end = at + len;
  if (end > buf.length) throw new RangeError('DER: truncated content');
  const content = buf.subarray(at, end);
  const constructed = (id & 0x20) !== 0;
  let children: DerNode[] | null = null;
  if (constructed) {
    children = [];
    let p = 0;
    while (p < content.length) {
      const child = readAt(content, p, depth + 1);
      children.push(child);
      p += child.raw.length;
    }
  }
  return { cls: id >> 6, constructed, tag: id & 0x1f, id, content, raw: buf.subarray(pos, end), children };
}

/** One DER element filling `buf` exactly; RangeError on anything not DER. */
export function parseDer(buf: Buffer): DerNode {
  const node = readAt(buf, 0, 0);
  if (node.raw.length !== buf.length) throw new RangeError('DER: trailing bytes');
  return node;
}

/** Dotted form of an OBJECT IDENTIFIER element. */
export function readOid(node: DerNode): string {
  if (node.id !== TAG.oid || !node.content.length) throw new RangeError('DER: not an OID');
  const arcs: bigint[] = [];
  let v = 0n;
  for (let i = 0; i < node.content.length; i++) {
    const b = node.content[i];
    if (v === 0n && b === 0x80) throw new RangeError('DER: OID arc has leading zero');
    v = (v << 7n) | BigInt(b & 0x7f);
    if (!(b & 0x80)) {
      arcs.push(v);
      v = 0n;
    } else if (i === node.content.length - 1) {
      throw new RangeError('DER: OID truncated');
    }
  }
  const first = arcs[0] < 40n ? 0n : arcs[0] < 80n ? 1n : 2n;
  return [first, arcs[0] - first * 40n, ...arcs.slice(1)].join('.');
}

/** A non-negative INTEGER element. */
export function readInt(node: DerNode): bigint {
  if (node.id !== TAG.integer || !node.content.length) throw new RangeError('DER: not an INTEGER');
  if (node.content[0] & 0x80) throw new RangeError('DER: negative INTEGER');
  return BigInt(`0x${node.content.toString('hex')}`);
}
