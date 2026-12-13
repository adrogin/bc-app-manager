import assert from 'node:assert/strict';
import * as net from 'node:net';
import { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { httpRequest } from '../src/backends/http';
import { createNtlmTransport } from '../src/backends/transport';
import { BcError } from '../src/errors';
import { MAX_BACKOFF_MINUTES, TimeoutBackoff } from '../src/services/backoff';

function recorder() {
  const lines: string[] = [];
  const add = (m: string) => lines.push(m);
  return { lines, log: { info: add, warn: add, error: add, debug: () => undefined } };
}

/** Servers that misbehave in controlled ways; every socket is destroyed when the suite ends. */
describe('read timeout (real sockets)', () => {
  const sockets = new Set<net.Socket>();
  const servers: net.Server[] = [];
  let silent: string;
  let stalls: string;

  async function serve(onRequest: (s: net.Socket) => void): Promise<string> {
    const server = net.createServer(s => {
      sockets.add(s);
      s.once('data', () => onRequest(s));
    });
    servers.push(server);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/BC/api/microsoft/automation/v2.0/companies`;
  }

  before(async () => {
    silent = await serve(() => undefined);
    stalls = await serve(s => s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"value":['));
  });

  after(() => {
    sockets.forEach(s => s.destroy());
    servers.forEach(s => s.close());
  });

  async function failWith(url: string, extra: Partial<Parameters<typeof httpRequest>[1]> = {}) {
    const { lines, log } = recorder();
    const started = Date.now();
    const err = await httpRequest(url, { headers: {}, expect: 'json', log, retries: 0, readTimeoutMs: 1000, ...extra }).then(
      () => assert.fail('should fail'),
      (e: unknown) => e,
    );
    assert.ok(err instanceof BcError);
    return { err, log: lines.join('\n'), ms: Date.now() - started };
  }

  it('GET with no response: times out after the limit, kind timeout', async () => {
    const { err, log, ms } = await failWith(silent);
    assert.equal(err.kind, 'timeout');
    assert.ok(ms >= 900 && ms < 3000, `took ${ms} ms`);
    assert.match(err.message, /timed out: no response within 1 s \(bcExtMgr\.requestTimeoutSeconds\)/);
    assert.match(err.message, /did not start answering within 1 s, so the extension closed the connection/);
    assert.match(log, /GET .*companies timed out after 1 s waiting for the response to start/);
  });

  it('GET whose body stalls: times out while reading, with bytes received', async () => {
    const { err, log } = await failWith(stalls);
    assert.equal(err.kind, 'timeout');
    assert.match(err.message, /the response stalled for 1 s after 10 bytes/);
    assert.match(log, /status=200, content-type=application\/json, content-length=500, .*bytesReceived=10/);
  });

  it('the limit is per phase: a slow but steady body is not cut off', async () => {
    const url = await serve(s => {
      s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n');
      const parts = ['{"value"', ':', '[]', '}  '];
      let i = 0;
      const t = setInterval(() => {
        s.write(parts[i++]);
        if (i === parts.length) {
          clearInterval(t);
        }
      }, 400);
    });
    const { log } = recorder();
    // 4 × 400 ms = 1.6 s in total, longer than the 1 s limit, but no gap exceeds it.
    const r = await httpRequest<{ value: unknown[] }>(url, { headers: {}, expect: 'json', log, retries: 0, readTimeoutMs: 1000 });
    assert.deepEqual(r.value, []);
  });

  it('POST is not limited (installs and publishes may take minutes)', async () => {
    const outer = new AbortController();
    setTimeout(() => outer.abort(), 1500);
    const { err, ms } = await failWith(silent, { method: 'POST', signal: outer.signal });
    assert.equal(err.kind, 'network');
    assert.match(err.message, /was cancelled/);
    assert.ok(ms >= 1400, `aborted by the caller after ${ms} ms, not by the limit`);
  });

  it('applies to the NTLM transport too', async () => {
    const transport = createNtlmTransport(async () => ({ userName: 'D\\u', password: 'p' }), 'ws');
    const { err } = await failWith(silent, { transport });
    assert.equal(err.kind, 'timeout');
  });

  it("undici's own timeouts are kind timeout as well", async () => {
    const cause = Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' });
    const { err } = await failWith('http://bc29-dev:7048/', {
      readTimeoutMs: undefined,
      transport: async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause });
      },
    });
    assert.equal(err.kind, 'timeout');
    assert.match(err.message, /5 minutes \(Node's default\)/);
  });
});

describe('TimeoutBackoff', () => {
  const clock = { t: 0 };
  const now = () => clock.t;
  const min = (m: number) => m * 60_000;

  it('doubles from the base with each timeout in a row, capped at an hour', () => {
    clock.t = 0;
    const b = new TimeoutBackoff(() => 5, now);
    const pauses = [1, 2, 3, 4, 5, 6].map(() => (b.recordTimeout('e')!.until.getTime() - clock.t) / 60_000);
    assert.deepEqual(pauses, [5, 10, 20, 40, MAX_BACKOFF_MINUTES, MAX_BACKOFF_MINUTES]);
  });

  it('is paused until the time passes, then not', () => {
    clock.t = 0;
    const b = new TimeoutBackoff(() => 5, now);
    b.recordTimeout('e');
    clock.t = min(4.9);
    assert.ok(b.pausedUntil('e'));
    clock.t = min(5);
    assert.equal(b.pausedUntil('e'), undefined);
  });

  it('a success resets the count; environments are independent', () => {
    clock.t = 0;
    const b = new TimeoutBackoff(() => 5, now);
    b.recordTimeout('e');
    b.recordTimeout('e');
    b.recordTimeout('other');
    b.recordSuccess('e');
    assert.equal(b.pausedUntil('e'), undefined);
    assert.equal(b.recordTimeout('e')!.timeouts, 1);
    assert.ok(b.pausedUntil('other'));
  });

  it('0 turns it off, also for pauses already running', () => {
    clock.t = 0;
    let base = 5;
    const b = new TimeoutBackoff(() => base, now);
    b.recordTimeout('e');
    base = 0;
    assert.equal(b.pausedUntil('e'), undefined);
    assert.equal(b.recordTimeout('e'), undefined);
  });
});
