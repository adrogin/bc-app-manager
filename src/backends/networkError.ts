// Turns Node's connection errors into something a user can act on. No `vscode` imports; unit-tested.
//
// fetch (undici) reports every connection problem as `TypeError: fetch failed` and puts the real
// error in `cause`; with several addresses for one host the cause is an AggregateError holding one
// error per address. node:http rejects with the system error directly.

export interface NetworkErrorInfo {
  /** Most specific error code found, e.g. ECONNREFUSED or SELF_SIGNED_CERT_IN_CHAIN. */
  code?: string;
  /** One line for the notification: the innermost message. */
  summary: string;
  /** What the code usually means for a Business Central server, if known. */
  hint?: string;
  /** Every error in the chain, outermost first, with its system fields, for the log. */
  details: string[];
}

interface SysError extends Error {
  code?: string | number;
  errno?: number;
  syscall?: string;
  address?: string;
  port?: number;
  hostname?: string;
  host?: string;
  reason?: string;
  cert?: { subject?: { CN?: string }; issuer?: { CN?: string }; subjectaltname?: string; valid_from?: string; valid_to?: string };
  cause?: unknown;
  errors?: unknown[];
}

export interface ReadContext {
  phase: string;
  received?: number;
  expected?: number;
}

export function describeNetworkError(error: unknown, url: string, read?: ReadContext): NetworkErrorInfo {
  const chain: { e: SysError; depth: number }[] = [];
  const walk = (e: unknown, depth: number) => {
    if (!(e instanceof Error) || chain.length > 20) {
      return;
    }
    const s = e as SysError;
    chain.push({ e: s, depth });
    if (Array.isArray(s.errors)) {
      s.errors.forEach(x => walk(x, depth + 1));
    }
    walk(s.cause, depth + 1);
  };
  walk(error, 0);

  const details = chain.map(({ e, depth }) => '  '.repeat(depth) + line(e));
  // DOMException (e.g. AbortError) has a numeric `code`; only string codes are Node/undici error codes.
  const withCode = chain.filter(c => typeof c.e.code === 'string' && c.e.code).map(c => c.e);
  // Prefer the deepest system/TLS code over undici wrapper codes such as UND_ERR_SOCKET.
  const specific = [...withCode].reverse().find(e => !String(e.code).startsWith('UND_ERR')) ?? withCode[withCode.length - 1];
  const innermost = chain[chain.length - 1]?.e;
  const code = specific?.code as string | undefined;
  const timeout = code ? CLIENT_TIMEOUTS[code] : undefined;
  if (timeout) {
    return { code, summary: timeout.summary, hint: timeout.hint, details };
  }
  const hint = (read && readHint(code, read)) ?? hintFor(code, chain.map(c => c.e), url);
  // undici's outer message for a broken body is just "terminated"; the cause says why.
  const useful = (specific ?? innermost)?.message;
  return { code, summary: useful && useful !== 'terminated' ? useful : 'the connection was closed before the whole response arrived', hint, details };
}

function line(e: SysError): string {
  const fields: string[] = [];
  for (const k of ['code', 'errno', 'syscall', 'hostname', 'host', 'address', 'port', 'reason'] as const) {
    if (e[k] !== undefined && e[k] !== '') {
      fields.push(`${k}=${e[k]}`);
    }
  }
  if (e.cert) {
    const c = e.cert;
    fields.push(
      `cert.subject=${c.subject?.CN ?? '?'}`,
      `cert.issuer=${c.issuer?.CN ?? '?'}`,
      `cert.san=${c.subjectaltname ?? '-'}`,
      `cert.valid=${c.valid_from ?? '?'} .. ${c.valid_to ?? '?'}`,
    );
  }
  return `${e.name}: ${e.message}${fields.length ? ` [${fields.join(', ')}]` : ''}`;
}

export type TimeoutPhase = 'headers' | 'body';

/** What a client-side timeout means, for both this extension's limit and undici's own. */
export function timeoutHint(phase: TimeoutPhase, limit: string): string {
  const what =
    phase === 'headers'
      ? `The server accepted the request but did not start answering within ${limit}, so the extension closed the connection.`
      : `The server started answering but then sent nothing for ${limit}, so the extension closed the connection.`;
  return (
    `${what} Business Central usually keeps working on an abandoned request (its event log shows it as canceled by the user), ` +
    'so the server is overloaded or blocked: look for thread pool starvation, throttled or queued requests, SQL blocking or a paused debugger around this time.'
  );
}

/**
 * fetch (undici) gives up on its own when the server stays silent: 5 minutes by default for the
 * response headers, and again for each gap between chunks of the body.
 */
const CLIENT_TIMEOUTS: Record<string, { summary: string; hint: string }> = {
  UND_ERR_HEADERS_TIMEOUT: {
    summary: 'no response from the server within the client timeout; the request was abandoned',
    hint: timeoutHint('headers', "5 minutes (Node's default)"),
  },
  UND_ERR_BODY_TIMEOUT: {
    summary: 'the server stopped sending the response; the request was abandoned after the client timeout',
    hint: timeoutHint('body', "5 minutes (Node's default)"),
  },
};

export function isClientTimeoutCode(code: string | undefined): boolean {
  return !!code && code in CLIENT_TIMEOUTS;
}

/** Failures after the status line and headers arrived: the body was cut off or could not be decoded. */
function readHint(code: string | undefined, r: ReadContext): string | undefined {
  const got = r.received !== undefined ? `${r.received}${r.expected ? ` of ${r.expected}` : ''} bytes` : 'part of the body';
  if (code?.startsWith('Z_') || code === 'ERR_BROTLI_DECOMPRESSION_FAILED' || code === 'ERR_ZLIB_INITIALIZATION_FAILED') {
    return `The server sent a compressed response (content-encoding in the log) that could not be decoded after ${got}. A proxy or the server may be altering the encoding.`;
  }
  if (code === 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH') {
    return `The server sent a different number of bytes than its Content-Length header announced (${got}).`;
  }
  return `The server accepted the request and started answering, but the connection was closed after ${got}. Check the server's event log for the request (a crash or timeout in the service tier), and whether a proxy or the Docker network drops long responses.`;
}

const CERT_UNTRUSTED = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

function hintFor(code: string | undefined, chain: SysError[], url: string): string | undefined {
  const u = new URL(url);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const other = u.protocol === 'https:' ? 'http' : 'https';
  const text = chain.map(e => e.message).join(' ').toLowerCase();
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `The name "${u.hostname}" does not resolve. Check the base URL, DNS or the hosts file (a container name only resolves on its Docker host), and the VPN.`;
    case 'ECONNREFUSED':
      return `${u.hostname} answered but nothing accepts connections on port ${port}. Check that the server instance is running, that API services are enabled (ApiServicesEnabled) on this port, and the apiPort/devPort settings.`;
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `No answer from ${u.hostname}:${port}. A firewall may be dropping the connection, or the host is not reachable from this machine (VPN, wrong network).`;
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
    case 'EPIPE':
      return `The server closed the connection. This often means a protocol mismatch: the URL uses ${u.protocol.slice(0, -1)} but the server expects ${other}. Otherwise check for a proxy or load balancer in between.`;
    case 'ERR_SSL_WRONG_VERSION_NUMBER':
    case 'ERR_SSL_PACKET_LENGTH_TOO_LONG':
    case 'EPROTO':
      return `TLS handshake failed: the server does not speak HTTPS on port ${port}. Try an http:// base URL, or enable SSL on the server instance.`;
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return `The server certificate is not issued for "${u.hostname}". Use the host name in the certificate (see cert.san in the log) as the base URL.`;
    case 'CERT_HAS_EXPIRED':
      return 'The server certificate has expired.';
  }
  if (code && CERT_UNTRUSTED.has(code)) {
    return 'The server certificate is not trusted (self-signed or private CA). Trust its CA on this machine; VS Code passes system certificates to extensions when the http.systemCertificates setting is on. NODE_EXTRA_CA_CERTS also works.';
  }
  if (text.includes('other side closed')) {
    return `The server closed the connection before answering, often an ${other}/${u.protocol.slice(0, -1)} mismatch.`;
  }
  return undefined;
}
