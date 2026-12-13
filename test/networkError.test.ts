import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { httpRequest } from '../src/backends/http';
import { describeNetworkError } from '../src/backends/networkError';
import { createNtlmTransport } from '../src/backends/transport';
import { BcError } from '../src/errors';

function recorder() {
  const lines: string[] = [];
  const add = (m: string) => lines.push(m);
  return { lines, log: { info: add, warn: add, error: add, debug: () => undefined } };
}

async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise(r => s.close(r));
  return port;
}

async function fail(url: string, transport?: Parameters<typeof httpRequest>[1]['transport'], kind: BcError['kind'] = 'network') {
  const { lines, log } = recorder();
  const err = await httpRequest(url, { headers: {}, expect: 'json', log, retries: 0, transport }).then(
    () => assert.fail('should fail'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof BcError);
  assert.equal(err.kind, kind);
  return { err, log: lines.join('\n') };
}

describe('network error details (real failures)', () => {
  it('connection refused: names the code, logs address and port, hints at the service', async () => {
    const port = await closedPort();
    const { err, log } = await fail(`http://127.0.0.1:${port}/BC/api/v2.0/companies`);
    assert.match(err.message, /^Request to 127\.0\.0\.1:\d+ failed: .*ECONNREFUSED/);
    assert.match(err.message, /nothing accepts connections on port \d+/);
    assert.match(log, /TypeError: fetch failed/);
    assert.match(log, new RegExp(`code=ECONNREFUSED.*syscall=connect.*address=127\\.0\\.0\\.1, port=${port}`));
  });

  it('unknown host: ENOTFOUND with the host name', async () => {
    const { err, log } = await fail('http://bc28-dev.invalid:7048/BC/api');
    assert.match(err.message, /ENOTFOUND/);
    assert.match(err.message, /"bc28-dev\.invalid" does not resolve/);
    assert.match(log, /hostname=bc28-dev\.invalid/);
  });

  it('https against a plain http server: TLS hint', async () => {
    const server = http.createServer((_, res) => res.end('{}'));
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const { err } = await fail(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      assert.match(err.message, /does not speak HTTPS/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('server that hangs up: protocol mismatch hint', async () => {
    const server = net.createServer(s => s.destroy());
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const { err } = await fail(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      assert.match(err.message, /closed the connection/);
      assert.match(err.message, /expects https/);
    } finally {
      server.close();
    }
  });

  it('the NTLM transport reports the same details', async () => {
    const port = await closedPort();
    const t = createNtlmTransport(async () => ({ userName: 'D\\u', password: 'p' }), 'ws');
    const { err, log } = await fail(`http://127.0.0.1:${port}/`, t);
    assert.match(err.message, /ECONNREFUSED/);
    assert.match(log, /code=ECONNREFUSED/);
  });
});

/** A server that answers with `head`, then whatever `body` writes, then kills the socket. */
async function rawServer(respond: (socket: net.Socket) => void) {
  const server = net.createServer(socket => socket.once('data', () => respond(socket)));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/BC/api/microsoft/automation/v2.0/companies`, close: () => server.close() };
}

describe('response body failures ("terminated")', () => {
  it('connection dropped mid-body: phase, bytes received and headers in message and log', async () => {
    const srv = await rawServer(s => {
      s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nServer: Microsoft-HTTPAPI/2.0\r\n\r\n');
      s.write('{"value":[' + ' '.repeat(90));
      setTimeout(() => s.destroy(), 20);
    });
    try {
      const { err, log } = await fail(srv.url);
      assert.match(err.message, /failed while reading the response/);
      assert.match(err.message, /closed after 100 of 1000 bytes/);
      assert.doesNotMatch(err.message, /: terminated/);
      assert.match(log, /status=200, content-type=application\/json, content-length=1000, .*server=Microsoft-HTTPAPI\/2\.0, bytesReceived=100/);
      assert.match(log, /TypeError: terminated/);
    } finally {
      srv.close();
    }
  });

  it('chunked response dropped mid-body: bytes received without a total', async () => {
    const srv = await rawServer(s => {
      s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
      s.write('a\r\n{"value":[\r\n');
      setTimeout(() => s.destroy(), 20);
    });
    try {
      const { err, log } = await fail(srv.url);
      assert.match(err.message, /closed after 10 bytes/);
      assert.match(log, /transfer-encoding=chunked/);
    } finally {
      srv.close();
    }
  });

  it('corrupt compressed body: decoding hint', async () => {
    const srv = await rawServer(s => {
      s.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: 12\r\nConnection: close\r\n\r\nnot gzip!!!!');
    });
    try {
      const { err, log } = await fail(srv.url);
      assert.match(err.message, /compressed response .* could not be decoded/);
      assert.match(log, /content-encoding=gzip/);
      assert.match(log, /code=Z_DATA_ERROR/);
    } finally {
      srv.close();
    }
  });

  it('complete but invalid JSON: says so without logging the body', async () => {
    const srv = await rawServer(s => {
      s.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 15\r\nConnection: close\r\n\r\n<html>secret</>');
    });
    try {
      const { lines, log } = recorder();
      const err = await httpRequest(srv.url, { headers: {}, expect: 'json', log, retries: 0 }).then(() => assert.fail('should fail'), (e: unknown) => e);
      assert.ok(err instanceof BcError && err.kind === 'operationFailed');
      assert.match(err.message, /not valid JSON/);
      assert.match(lines.join(), /15 bytes, content-type=text\/html/);
      assert.doesNotMatch(lines.join(), /secret/);
    } finally {
      srv.close();
    }
  });
});

/** Error shapes as undici 7 (Node's fetch) produces them; checked against real timeouts. */
function undiciTimeout(kind: 'headers' | 'body'): Error {
  const cause =
    kind === 'headers'
      ? Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError', code: 'UND_ERR_HEADERS_TIMEOUT' })
      : Object.assign(new Error('Body Timeout Error'), { name: 'BodyTimeoutError', code: 'UND_ERR_BODY_TIMEOUT' });
  return Object.assign(new TypeError(kind === 'headers' ? 'fetch failed' : 'terminated'), { cause });
}

describe('client timeouts', () => {
  it('no headers in time: says the extension gave up, not that the server closed', async () => {
    const { err, log } = await fail('http://bc29-dev:7048/BC/api/microsoft/automation/v2.0/companies', async () => {
      throw undiciTimeout('headers');
    }, 'timeout');
    assert.match(err.message, /no response from the server within the client timeout; the request was abandoned \(UND_ERR_HEADERS_TIMEOUT\)/);
    assert.match(err.message, /did not start answering within 5 minutes \(Node's default\), so the extension closed the connection/);
    assert.match(err.message, /thread pool starvation/);
    assert.doesNotMatch(err.message, /protocol mismatch|server closed/);
    assert.match(log, /HeadersTimeoutError: Headers Timeout Error \[code=UND_ERR_HEADERS_TIMEOUT\]/);
  });

  it('body stalls: reported while reading the response, with bytes received', async () => {
    // First read delivers 4 bytes, the next one fails as undici does when the body stalls.
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (reads++ === 0) {
          c.enqueue(new TextEncoder().encode('{"va'));
        } else {
          c.error(undiciTimeout('body'));
        }
      },
    });
    const { err, log } = await fail('http://bc29-dev:7048/BC/api', async () =>
      new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'content-length': '100' } }),
    'timeout');
    assert.match(err.message, /failed while reading the response: the server stopped sending the response; the request was abandoned after the client timeout \(UND_ERR_BODY_TIMEOUT\)/);
    assert.match(err.message, /sent nothing for 5 minutes \(Node's default\)/);
    assert.doesNotMatch(err.message, /connection was closed after/);
    assert.match(log, /bytesReceived=4/);
    assert.match(log, /BodyTimeoutError/);
  });
});

describe('network error details (synthetic)', () => {
  const wrap = (cause: Error) => Object.assign(new TypeError('fetch failed'), { cause });
  const sys = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);

  it('untrusted certificate: trust hint and certificate fields in the log', () => {
    const info = describeNetworkError(
      wrap(
        sys('self-signed certificate in certificate chain', {
          code: 'SELF_SIGNED_CERT_IN_CHAIN',
          cert: { subject: { CN: 'bc28-dev' }, issuer: { CN: 'Contoso Root' }, subjectaltname: 'DNS:bc28-dev', valid_from: 'a', valid_to: 'b' },
        }),
      ),
      'https://bc28-dev:7048/',
    );
    assert.equal(info.code, 'SELF_SIGNED_CERT_IN_CHAIN');
    assert.match(info.hint!, /not trusted/);
    assert.match(info.details[1], /cert\.issuer=Contoso Root, cert\.san=DNS:bc28-dev/);
  });

  it('several addresses: prefers the system code inside an AggregateError', () => {
    const agg = Object.assign(
      new AggregateError([sys('connect ETIMEDOUT ::1:7048', { code: 'ETIMEDOUT' }), sys('connect ETIMEDOUT 10.0.0.5:7048', { code: 'ETIMEDOUT' })]),
      { code: 'ETIMEDOUT' },
    );
    const info = describeNetworkError(wrap(Object.assign(agg, {})), 'http://bc28-dev:7048/');
    assert.equal(info.code, 'ETIMEDOUT');
    assert.match(info.hint!, /firewall/);
    assert.equal(info.details.length, 4);
  });

  it('prefers a system code over an undici wrapper code', () => {
    const inner = sys('read ECONNRESET', { code: 'ECONNRESET' });
    const info = describeNetworkError(wrap(sys('other side closed', { code: 'UND_ERR_SOCKET', cause: inner })), 'http://x:7048/');
    assert.equal(info.code, 'ECONNRESET');
  });

  it('unknown errors still produce a summary', () => {
    const info = describeNetworkError(wrap(new Error('something odd')), 'http://x/');
    assert.equal(info.summary, 'something odd');
    assert.equal(info.hint, undefined);
  });
});
