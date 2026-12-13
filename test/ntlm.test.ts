import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { httpRequest } from '../src/backends/http';
import { createNtlmTransport } from '../src/backends/transport';
import {
  createAuthenticateMessage,
  createNegotiateMessage,
  md4,
  ntlmv2Response,
  ntowfv2,
  parseChallengeMessage,
  splitUserName,
} from '../src/providers/auth/ntlm';

const hex = (b: Buffer) => b.toString('hex');
const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop };

function av(id: number, value: Buffer): Buffer {
  const h = Buffer.alloc(4);
  h.writeUInt16LE(id, 0);
  h.writeUInt16LE(value.length, 2);
  return Buffer.concat([h, value]);
}

function targetInfo(withTimestamp: boolean): Buffer {
  const parts = [av(2, Buffer.from('Domain', 'utf16le')), av(1, Buffer.from('Server', 'utf16le'))];
  if (withTimestamp) {
    parts.push(av(7, Buffer.from('0090d336b734c301', 'hex')));
  }
  return Buffer.concat([...parts, Buffer.alloc(4)]);
}

function challengeMessage(serverChallenge: Buffer, info: Buffer): Buffer {
  const name = Buffer.from('Domain', 'utf16le');
  const h = Buffer.alloc(48);
  Buffer.from('NTLMSSP\0', 'latin1').copy(h, 0);
  h.writeUInt32LE(2, 8);
  h.writeUInt16LE(name.length, 12);
  h.writeUInt16LE(name.length, 14);
  h.writeUInt32LE(48, 16);
  h.writeUInt32LE(0xe28a8235, 20);
  serverChallenge.copy(h, 24);
  h.writeUInt16LE(info.length, 40);
  h.writeUInt16LE(info.length, 42);
  h.writeUInt32LE(48 + name.length, 44);
  return Buffer.concat([h, name, info]);
}

function field(msg: Buffer, at: number): Buffer {
  const len = msg.readUInt16LE(at);
  const off = msg.readUInt32LE(at + 4);
  return msg.subarray(off, off + len);
}

/** Server side of NTLMv2: true when the authenticate message proves knowledge of the password. */
function verify(msg: Buffer, serverChallenge: Buffer, password: string): { ok: boolean; user: string; domain: string } {
  const nt = field(msg, 20);
  const domain = field(msg, 28).toString('utf16le');
  const user = field(msg, 36).toString('utf16le');
  const key = ntowfv2(password, user, domain);
  const proof = createHmac('md5', key).update(Buffer.concat([serverChallenge, nt.subarray(16)])).digest();
  return { ok: proof.equals(nt.subarray(0, 16)), user, domain };
}

describe('NTLM crypto', () => {
  it('MD4 matches RFC 1320 vectors', () => {
    assert.equal(hex(md4(Buffer.from(''))), '31d6cfe0d16ae931b73c59d7e0c089c0');
    assert.equal(hex(md4(Buffer.from('abc'))), 'a448017aaf21d8525fc10ae87aa6729d');
    assert.equal(hex(md4(Buffer.from('abcdefghijklmnopqrstuvwxyz'))), 'd79e1c308aa5bbcdeea8ed63df412da9');
    assert.equal(
      hex(md4(Buffer.from('12345678901234567890123456789012345678901234567890123456789012345678901234567890'))),
      'e33b4ddc9c38f2199c3e7b164fcc0536',
    );
  });

  it('NTOWFv2, NTProofStr and LMv2 match the MS-NLMP 4.2.4 vectors', () => {
    const key = ntowfv2('Password', 'User', 'Domain');
    assert.equal(hex(key), '0c868a403bfd7a93a3001ef22ef02e3f');
    const r = ntlmv2Response(
      key,
      Buffer.from('0123456789abcdef', 'hex'),
      Buffer.from('aaaaaaaaaaaaaaaa', 'hex'),
      Buffer.alloc(8),
      targetInfo(false),
    );
    assert.equal(hex(r.ntProofStr), '68cd0ab851e51c96aabc927bebef6a1c');
    assert.equal(hex(r.lmResponse), '86c35097ac9cec102554764a57cccc19aaaaaaaaaaaaaaaa');
  });
});

describe('NTLM messages', () => {
  it('builds a negotiate message', () => {
    const m = createNegotiateMessage();
    assert.equal(m.subarray(0, 8).toString('latin1'), 'NTLMSSP\0');
    assert.equal(m.readUInt32LE(8), 1);
  });

  it('parses a challenge and builds a verifiable authenticate message', () => {
    const sc = randomBytes(8);
    const challenge = parseChallengeMessage(challengeMessage(sc, targetInfo(false)));
    assert.equal(challenge.targetName, 'Domain');
    assert.ok(challenge.serverChallenge.equals(sc));
    const msg = createAuthenticateMessage({ user: 'jdoe', domain: 'CONTOSO', password: 'S3cret!', workstation: 'WS', challenge });
    assert.equal(msg.readUInt32LE(8), 3);
    assert.deepEqual(verify(msg, sc, 'S3cret!'), { ok: true, user: 'jdoe', domain: 'CONTOSO' });
    assert.equal(verify(msg, sc, 'wrong').ok, false);
    assert.equal(field(msg, 44).toString('utf16le'), 'WS');
  });

  it('uses the server timestamp and zero LM response when the server sends one', () => {
    const sc = randomBytes(8);
    const challenge = parseChallengeMessage(challengeMessage(sc, targetInfo(true)));
    const msg = createAuthenticateMessage({ user: 'u', domain: 'D', password: 'p', workstation: '', challenge });
    assert.ok(field(msg, 12).equals(Buffer.alloc(24)));
    assert.equal(hex(field(msg, 20).subarray(24, 32)), '0090d336b734c301');
    assert.ok(verify(msg, sc, 'p').ok);
  });

  it('rejects a message that is not a challenge', () => {
    assert.throws(() => parseChallengeMessage(createNegotiateMessage()), /Not an NTLM challenge/);
  });

  it('splits user names', () => {
    assert.deepEqual(splitUserName('CONTOSO\\jdoe'), { domain: 'CONTOSO', user: 'jdoe' });
    assert.deepEqual(splitUserName('jdoe@contoso.com'), { domain: '', user: 'jdoe@contoso.com' });
  });
});

/**
 * A fake server doing the server side of NTLM: it challenges on the connection that sent type 1
 * and accepts type 3 only on that same connection, so a handshake split across sockets fails.
 */
describe('NTLM transport against a fake server', () => {
  const password = 'P@ssw0rd';
  let server: http.Server;
  let base: string;
  let scheme = 'NTLM';
  const bodies: string[] = [];

  before(async () => {
    const challenges = new WeakMap<object, Buffer>();
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const auth = req.headers.authorization ?? '';
        const [s, token] = auth.split(' ');
        if (s?.toLowerCase() !== scheme.toLowerCase() || !token) {
          res.writeHead(401, { 'WWW-Authenticate': scheme }).end();
          return;
        }
        const msg = Buffer.from(token, 'base64');
        const type = msg.readUInt32LE(8);
        if (type === 1) {
          const sc = randomBytes(8);
          challenges.set(req.socket, sc);
          res.writeHead(401, { 'WWW-Authenticate': `${scheme} ${challengeMessage(sc, targetInfo(true)).toString('base64')}` }).end();
          return;
        }
        const sc = challenges.get(req.socket);
        if (type !== 3 || !sc || !verify(msg, sc, password).ok) {
          res.writeHead(401, { 'WWW-Authenticate': scheme }).end();
          return;
        }
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        if (req.url === '/empty') {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ path: req.url, method: req.method }));
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const creds = (pw = password) => async () => ({ userName: 'CONTOSO\\jdoe', password: pw });

  it('authenticates GETs, keeping each handshake on one connection', async () => {
    const t = createNtlmTransport(creds(), 'ws');
    const results = await Promise.all(
      [1, 2, 3].map(i => httpRequest<{ path: string }>(`${base}/r${i}`, { headers: {}, expect: 'json', transport: t, log })),
    );
    assert.deepEqual(results.map(r => r.path), ['/r1', '/r2', '/r3']);
  });

  it('resends string and multipart bodies on every leg', async () => {
    const t = createNtlmTransport(creds(), 'ws');
    bodies.length = 0;
    await httpRequest(`${base}/post`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}', expect: 'json', transport: t, log });
    const form = new FormData();
    form.append('file.app', new Blob([Buffer.from('APPBYTES')]), 'file.app');
    await httpRequest(`${base}/upload`, { method: 'POST', headers: {}, body: form, expect: 'none', transport: t, log });
    assert.equal(bodies[0], '{"a":1}');
    assert.match(bodies[1], /APPBYTES/);
    assert.match(bodies[1], /filename="file.app"/);
  });

  it('handles 204 responses', async () => {
    const t = createNtlmTransport(creds(), 'ws');
    await httpRequest(`${base}/empty`, { method: 'POST', headers: {}, expect: 'none', transport: t, log });
  });

  it('falls back to the Negotiate scheme when the server offers only that', async () => {
    scheme = 'Negotiate';
    try {
      const t = createNtlmTransport(creds(), 'ws');
      const r = await httpRequest<{ path: string }>(`${base}/neg`, { headers: {}, expect: 'json', transport: t, log });
      assert.equal(r.path, '/neg');
    } finally {
      scheme = 'NTLM';
    }
  });

  it('reports a wrong password as an auth error', async () => {
    const t = createNtlmTransport(creds('nope'), 'ws');
    await assert.rejects(httpRequest(`${base}/x`, { headers: {}, expect: 'json', transport: t, log }), (e: Error & { kind?: string }) => {
      assert.equal(e.kind, 'auth');
      assert.match(e.message, /Windows sign-in was rejected/);
      return true;
    });
  });

  it('reports a server that is not set to Windows authentication', async () => {
    scheme = 'Basic';
    try {
      const t = createNtlmTransport(creds(), 'ws');
      await assert.rejects(httpRequest(`${base}/x`, { headers: {}, expect: 'json', transport: t, log }), /did not start an NTLM handshake \(offered: basic\)/);
    } finally {
      scheme = 'NTLM';
    }
  });
});
