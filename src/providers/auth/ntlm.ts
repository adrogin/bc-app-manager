// NTLM (NTLMv2) message construction per [MS-NLMP]. Pure code, no `vscode` imports; unit-tested against the spec's vectors.
import { createHmac, randomBytes } from 'crypto';

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1');

const F = {
  UNICODE: 0x00000001,
  OEM: 0x00000002,
  REQUEST_TARGET: 0x00000004,
  NTLM: 0x00000200,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSIONSECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  N128: 0x20000000,
  N56: 0x80000000,
};

export const NEGOTIATE_FLAGS =
  (F.UNICODE | F.OEM | F.REQUEST_TARGET | F.NTLM | F.ALWAYS_SIGN | F.EXTENDED_SESSIONSECURITY | F.TARGET_INFO | F.N128 | F.N56) >>> 0;

const AV_EOL = 0;
const AV_TIMESTAMP = 7;

export interface Challenge {
  flags: number;
  serverChallenge: Buffer;
  targetName: string;
  targetInfo: Buffer;
}

export interface AuthenticateInput {
  user: string;
  domain: string;
  password: string;
  workstation: string;
  challenge: Challenge;
  /** Fixed values for tests; random and current time otherwise. */
  clientChallenge?: Buffer;
  timestamp?: Buffer;
}

/** Type 1 (NEGOTIATE_MESSAGE): no domain or workstation, which servers accept. */
export function createNegotiateMessage(): Buffer {
  const b = Buffer.alloc(32);
  SIGNATURE.copy(b, 0);
  b.writeUInt32LE(1, 8);
  b.writeUInt32LE(NEGOTIATE_FLAGS, 12);
  return b;
}

/** Type 2 (CHALLENGE_MESSAGE). */
export function parseChallengeMessage(buf: Buffer): Challenge {
  if (buf.length < 32 || !buf.subarray(0, 8).equals(SIGNATURE) || buf.readUInt32LE(8) !== 2) {
    throw new Error('Not an NTLM challenge message.');
  }
  const flags = buf.readUInt32LE(20);
  const nameLen = buf.readUInt16LE(12);
  const nameOff = buf.readUInt32LE(16);
  const rawName = buf.subarray(nameOff, nameOff + nameLen);
  const targetName = flags & F.UNICODE ? rawName.toString('utf16le') : rawName.toString('latin1');
  let targetInfo = Buffer.alloc(0);
  if (buf.length >= 48) {
    const len = buf.readUInt16LE(40);
    const off = buf.readUInt32LE(44);
    if (len > 0 && off + len <= buf.length) {
      targetInfo = Buffer.from(buf.subarray(off, off + len));
    }
  }
  return { flags, serverChallenge: Buffer.from(buf.subarray(24, 32)), targetName, targetInfo };
}

/** Type 3 (AUTHENTICATE_MESSAGE) with an NTLMv2 response. */
export function createAuthenticateMessage(input: AuthenticateInput): Buffer {
  const { challenge } = input;
  const serverTimestamp = avValue(challenge.targetInfo, AV_TIMESTAMP);
  const timestamp = serverTimestamp ?? input.timestamp ?? fileTime(Date.now());
  const clientChallenge = input.clientChallenge ?? randomBytes(8);
  const key = ntowfv2(input.password, input.user, input.domain);
  const r = ntlmv2Response(key, challenge.serverChallenge, clientChallenge, timestamp, challenge.targetInfo);
  // With a server timestamp, the LM response must be zeros ([MS-NLMP] 3.1.5.1.2).
  const lm = serverTimestamp ? Buffer.alloc(24) : r.lmResponse;

  const domain = Buffer.from(input.domain, 'utf16le');
  const user = Buffer.from(input.user, 'utf16le');
  const workstation = Buffer.from(input.workstation, 'utf16le');
  const fields = [lm, r.ntResponse, domain, user, workstation, Buffer.alloc(0)];
  const header = Buffer.alloc(64);
  SIGNATURE.copy(header, 0);
  header.writeUInt32LE(3, 8);

  // Payload order: domain, user, workstation, LM, NT; header order: LM, NT, domain, user, workstation, session key.
  let offset = 64;
  const offsets = new Map<Buffer, number>();
  for (const f of [domain, user, workstation, lm, r.ntResponse]) {
    offsets.set(f, offset);
    offset += f.length;
  }
  fields.forEach((f, i) => {
    const at = 12 + i * 8;
    header.writeUInt16LE(f.length, at);
    header.writeUInt16LE(f.length, at + 2);
    header.writeUInt32LE(f.length ? offsets.get(f)! : offset, at + 4);
  });
  header.writeUInt32LE(((challenge.flags & NEGOTIATE_FLAGS) | F.UNICODE) >>> 0, 60);
  return Buffer.concat([header, domain, user, workstation, lm, r.ntResponse]);
}

export function ntowfv2(password: string, user: string, domain: string): Buffer {
  return hmacMd5(md4(Buffer.from(password, 'utf16le')), Buffer.from(user.toUpperCase() + domain, 'utf16le'));
}

export function ntlmv2Response(
  responseKey: Buffer,
  serverChallenge: Buffer,
  clientChallenge: Buffer,
  timestamp: Buffer,
  targetInfo: Buffer,
): { ntProofStr: Buffer; ntResponse: Buffer; lmResponse: Buffer } {
  const temp = Buffer.concat([
    Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]),
    timestamp,
    clientChallenge,
    Buffer.alloc(4),
    targetInfo,
    Buffer.alloc(4),
  ]);
  const ntProofStr = hmacMd5(responseKey, Buffer.concat([serverChallenge, temp]));
  const lmResponse = Buffer.concat([hmacMd5(responseKey, Buffer.concat([serverChallenge, clientChallenge])), clientChallenge]);
  return { ntProofStr, ntResponse: Buffer.concat([ntProofStr, temp]), lmResponse };
}

/** "CONTOSO\jdoe" -> domain CONTOSO; "jdoe@contoso.com" (UPN) -> user name as given, empty domain. */
export function splitUserName(userName: string): { user: string; domain: string } {
  const i = userName.indexOf('\\');
  return i > 0 ? { domain: userName.slice(0, i), user: userName.slice(i + 1) } : { domain: '', user: userName };
}

/** Windows FILETIME (100 ns since 1601-01-01), little-endian. */
export function fileTime(ms: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE((BigInt(ms) + 11644473600000n) * 10000n);
  return b;
}

function avValue(targetInfo: Buffer, id: number): Buffer | undefined {
  let p = 0;
  while (p + 4 <= targetInfo.length) {
    const avId = targetInfo.readUInt16LE(p);
    const len = targetInfo.readUInt16LE(p + 2);
    if (avId === AV_EOL) {
      return undefined;
    }
    if (avId === id) {
      return Buffer.from(targetInfo.subarray(p + 4, p + 4 + len));
    }
    p += 4 + len;
  }
  return undefined;
}

function hmacMd5(key: Buffer, data: Buffer): Buffer {
  return createHmac('md5', key).update(data).digest();
}

/**
 * MD4 (RFC 1320). Implemented here because OpenSSL 3 builds of Node disable it,
 * and the NT hash depends on it.
 */
export function md4(msg: Buffer): Buffer {
  const len = msg.length;
  const blocks = ((len + 8) >>> 6) + 1;
  const w = new Uint32Array(blocks * 16);
  for (let i = 0; i < len; i++) {
    w[i >>> 2] |= msg[i] << ((i % 4) * 8);
  }
  w[len >>> 2] |= 0x80 << ((len % 4) * 8);
  w[blocks * 16 - 2] = (len * 8) >>> 0;
  w[blocks * 16 - 1] = Math.floor((len * 8) / 0x100000000);

  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0;
  const fF = (x: number, y: number, z: number) => (x & y) | (~x & z);
  const fG = (x: number, y: number, z: number) => (x & y) | (x & z) | (y & z);
  const fH = (x: number, y: number, z: number) => x ^ y ^ z;
  const R2 = [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15];
  const R3 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
  const S1 = [3, 7, 11, 19];
  const S2 = [3, 5, 9, 13];
  const S3 = [3, 9, 11, 15];
  // Target register for step i: a, d, c, b, a, d, ...
  const T = [0, 3, 2, 1];

  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let blk = 0; blk < w.length; blk += 16) {
    const v = [...h];
    const step = (i: number, fn: (x: number, y: number, z: number) => number, k: number, s: number, add: number) => {
      const t = T[i % 4];
      v[t] = rotl((v[t] + fn(v[(t + 1) % 4], v[(t + 2) % 4], v[(t + 3) % 4]) + w[blk + k] + add) >>> 0, s);
    };
    for (let i = 0; i < 16; i++) step(i, fF, i, S1[i % 4], 0);
    for (let i = 0; i < 16; i++) step(i, fG, R2[i], S2[i % 4], 0x5a827999);
    for (let i = 0; i < 16; i++) step(i, fH, R3[i], S3[i % 4], 0x6ed9eba1);
    for (let i = 0; i < 4; i++) h[i] = (h[i] + v[i]) >>> 0;
  }
  const out = Buffer.alloc(16);
  h.forEach((x, i) => out.writeUInt32LE(x, i * 4));
  return out;
}
