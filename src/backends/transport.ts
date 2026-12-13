// HTTP transports. No `vscode` imports, so the NTLM handshake is testable under plain Node.
import * as http from 'http';
import * as https from 'https';
import { hostname } from 'os';
import { BcError } from '../errors';
import { createAuthenticateMessage, createNegotiateMessage, parseChallengeMessage, splitUserName } from '../providers/auth/ntlm';

export interface TransportInit {
  method: string;
  headers: Record<string, string>;
  body?: string | FormData;
  signal?: AbortSignal;
}

/** Sends one HTTP request. The default is fetch; auth strategies with a handshake supply their own. */
export type Transport = (url: string, init: TransportInit) => Promise<Response>;

export const fetchTransport: Transport = (url, init) =>
  fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal });

export interface NtlmCredentials {
  /** DOMAIN\user or user@domain. */
  userName: string;
  password: string;
}

/**
 * NTLM over HTTP. NTLM authenticates a connection, so each request runs its whole handshake
 * (negotiate, challenge, authenticate) on one kept-alive socket, and requests are serialized
 * so two handshakes never interleave on that socket.
 */
export function createNtlmTransport(getCredentials: () => Promise<NtlmCredentials>, workstation = hostname()): Transport {
  const agents = {
    'http:': new http.Agent({ keepAlive: true, maxSockets: 1 }),
    'https:': new https.Agent({ keepAlive: true, maxSockets: 1 }),
  };
  let queue: Promise<unknown> = Promise.resolve();
  return (url, init) => {
    const run = queue.then(async () => {
      const u = new URL(url);
      const agent = agents[u.protocol as 'http:' | 'https:'];
      if (!agent) {
        throw new BcError('badRequest', `Unsupported protocol ${u.protocol}`);
      }
      return ntlmRequest(u, init, await getCredentials(), agent, workstation.toUpperCase());
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

async function ntlmRequest(
  url: URL,
  init: TransportInit,
  creds: NtlmCredentials,
  agent: http.Agent,
  workstation: string,
): Promise<Response> {
  // The body is sent up to three times, so it must be bytes.
  const headers: Record<string, string> = { ...init.headers };
  let body: Buffer | undefined;
  if (init.body instanceof FormData) {
    const encoded = new Response(init.body);
    body = Buffer.from(await encoded.arrayBuffer());
    headers['Content-Type'] = encoded.headers.get('content-type')!;
  } else if (typeof init.body === 'string') {
    body = Buffer.from(init.body, 'utf8');
  }
  if (body) {
    headers['Content-Length'] = String(body.length);
  }
  const negotiate = createNegotiateMessage().toString('base64');
  const send = (auth: string) => rawRequest(url, init.method, { ...headers, Authorization: auth }, body, agent, init.signal);

  let scheme = 'NTLM';
  let res = await send(`${scheme} ${negotiate}`);
  if (res.status !== 401) {
    return toResponse(res);
  }
  let token = challengeToken(res.headers, scheme);
  const offered = schemesOffered(res.headers);
  if (!token && offered.includes('negotiate')) {
    // Servers that offer only Negotiate accept raw NTLM tokens in that scheme.
    scheme = 'Negotiate';
    res = await send(`${scheme} ${negotiate}`);
    if (res.status !== 401) {
      return toResponse(res);
    }
    token = challengeToken(res.headers, scheme);
  }
  if (!token) {
    throw new BcError('auth', `The server did not start an NTLM handshake (offered: ${offered.join(', ') || 'none'}). Is it set to Windows authentication?`, 401);
  }

  const { user, domain } = splitUserName(creds.userName);
  const authenticate = createAuthenticateMessage({
    user,
    domain,
    password: creds.password,
    workstation,
    challenge: parseChallengeMessage(Buffer.from(token, 'base64')),
  });
  res = await send(`${scheme} ${authenticate.toString('base64')}`);
  if (res.status === 401) {
    throw new BcError('auth', 'Windows sign-in was rejected. Check the user name (DOMAIN\\user), password, and that the user exists in Business Central.', 401);
  }
  return toResponse(res);
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  agent: http.Agent,
  signal?: AbortSignal,
): Promise<RawResponse> {
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers: { Connection: 'keep-alive', ...headers }, agent, signal }, res => {
      // Read the whole body so the socket goes back to the agent for the next leg of the handshake.
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    // Rejected as is, so httpRequest can report the system error code and its cause.
    req.on('error', reject);
    req.end(body);
  });
}

function authenticateHeaders(h: http.IncomingHttpHeaders): string[] {
  const v = h['www-authenticate'];
  const list = Array.isArray(v) ? v : v ? [v] : [];
  // Several challenges may also be folded into one comma-separated header.
  return list.flatMap(s => s.split(/,\s*(?=[A-Za-z]+(?:\s|$))/));
}

function challengeToken(h: http.IncomingHttpHeaders, scheme: string): string | undefined {
  for (const value of authenticateHeaders(h)) {
    const m = /^\s*(\S+)\s+([A-Za-z0-9+/=]+)\s*$/.exec(value);
    if (m && m[1].toLowerCase() === scheme.toLowerCase()) {
      return m[2];
    }
  }
  return undefined;
}

function schemesOffered(h: http.IncomingHttpHeaders): string[] {
  return authenticateHeaders(h).map(v => v.trim().split(/\s+/)[0].toLowerCase()).filter(Boolean);
}

function toResponse(r: RawResponse): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(r.headers)) {
    if (v === undefined) {
      continue;
    }
    for (const item of Array.isArray(v) ? v : [v]) {
      headers.append(k, item);
    }
  }
  const noBody = r.status === 204 || r.status === 304;
  return new Response(noBody ? null : r.body, { status: r.status, headers });
}
