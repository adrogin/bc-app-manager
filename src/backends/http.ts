import { BcError, RequirementInfo } from '../errors';
import { describeNetworkError, isClientTimeoutCode, TimeoutPhase, timeoutHint } from './networkError';
import { fetchTransport, Transport } from './transport';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export interface HttpOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  headers: Record<string, string>;
  body?: string | FormData;
  expect: 'json' | 'bytes' | 'none';
  log: Logger;
  signal?: AbortSignal;
  /** Retries on 429/503 honouring Retry-After. */
  retries?: number;
  /** Defaults to fetch; NTLM supplies its own. */
  transport?: Transport;
  /**
   * GET requests only: how long to wait for the response to start, and then for each further
   * chunk of the body. Other methods keep Node's default, because installs and publishes can
   * legitimately take minutes before answering.
   */
  readTimeoutMs?: number;
}

/** Aborts the request when one phase stays silent for longer than the limit. */
class Watchdog {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  fired?: TimeoutPhase;

  constructor(readonly ms: number | undefined) {}

  signal(outer?: AbortSignal): AbortSignal | undefined {
    if (!this.ms) {
      return outer;
    }
    return outer ? AbortSignal.any([outer, this.controller.signal]) : this.controller.signal;
  }

  arm(phase: TimeoutPhase): void {
    if (!this.ms) {
      return;
    }
    this.stop();
    this.timer = setTimeout(() => {
      this.fired = phase;
      this.controller.abort();
    }, this.ms);
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

export async function httpRequest<T = unknown>(url: string, opts: HttpOptions): Promise<T> {
  const method = opts.method ?? 'GET';
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    // Only the method and URL are logged; headers and bodies may hold secrets.
    opts.log.debug(`${method} ${redactUrl(url)}`);
    let res: Response;
    const dog = new Watchdog(method === 'GET' ? opts.readTimeoutMs : undefined);
    const signal = dog.signal(opts.signal);
    dog.arm('headers');
    try {
      res = await (opts.transport ?? fetchTransport)(url, { method, headers: opts.headers, body: opts.body, signal });
    } catch (e) {
      dog.stop();
      if (dog.fired) {
        throw timeoutError(dog, method, url, opts.log);
      }
      if (e instanceof BcError) {
        throw e;
      }
      throw networkError(e, method, url, opts.log);
    }
    dog.stop();
    if ((res.status === 429 || res.status === 503) && attempt < retries) {
      const wait = Math.min(Number(res.headers.get('Retry-After')) || 2 ** attempt * 2, 60);
      opts.log.warn(`${res.status} from ${new URL(url).host}; retrying in ${wait}s`);
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok) {
      dog.arm('body');
      try {
        throw await toError(res);
      } finally {
        dog.stop();
      }
    }
    if (opts.expect === 'none' || res.status === 204) {
      await res.body?.cancel().catch(() => undefined);
      return undefined as T;
    }
    const bytes = await readBody(res, method, url, opts.log, dog);
    if (opts.expect === 'bytes') {
      return bytes as T;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch (e) {
      // Only sizes and types are logged: the body may hold customer data.
      opts.log.error(`${method} ${redactUrl(url)}: response is not valid JSON (${bytes.length} bytes, ${describeResponse(res)}).`);
      throw new BcError('operationFailed', `Request to ${new URL(url).host} returned a response that is not valid JSON: ${(e as Error).message}`, res.status);
    }
  }
}

/**
 * Reads the body chunk by chunk, so a connection that breaks mid-response ("terminated") is
 * reported with how much arrived and the response headers that explain the framing.
 */
async function readBody(res: Response, method: string, url: string, log: Logger, dog: Watchdog): Promise<Uint8Array> {
  if (!res.body) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      dog.arm('body');
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      received += value.length;
    }
  } catch (e) {
    if (dog.fired) {
      throw timeoutError(dog, method, url, log, received, res);
    }
    throw networkError(e, method, url, log, {
      phase: 'reading the response',
      context: [`status=${res.status}`, describeResponse(res), `bytesReceived=${received}`],
      received,
      expected: Number(res.headers.get('content-length')) || undefined,
    });
  }
  finally {
    dog.stop();
  }
  const out = new Uint8Array(received);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Headers that describe how the body is framed and encoded; nothing sensitive. */
function describeResponse(res: Response): string {
  return ['content-type', 'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'server']
    .map(h => `${h}=${res.headers.get(h) ?? '-'}`)
    .join(', ');
}

async function toError(res: Response): Promise<BcError> {
  const text = await res.text().catch(() => '');
  let body: { error?: { message?: string; code?: string }; message?: string; code?: string; data?: { requirements?: RequirementInfo[] } } = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON.
  }
  const message = body.error?.message ?? body.message ?? (text.slice(0, 300) || res.statusText);
  const requirements = body.data?.requirements ?? [];
  switch (res.status) {
    case 400:
      return new BcError('badRequest', message, 400, requirements);
    case 401:
      return new BcError('auth', `Not authorized: ${message}`, 401);
    case 403:
      return new BcError('permission', `Permission denied: ${message}`, 403);
    case 404:
      return new BcError('notFound', `Not found: ${message}`, 404);
    case 429:
      return new BcError('throttled', `Throttled by Business Central: ${message}`, 429);
    default:
      return new BcError('operationFailed', `${res.status} ${message}`, res.status, requirements);
  }
}

interface FailureContext {
  phase: string;
  /** Extra log fields, e.g. response headers. */
  context: string[];
  received?: number;
  expected?: number;
}

/** This extension's own limit (bcExtMgr.requestTimeoutSeconds) expired. */
function timeoutError(dog: Watchdog, method: string, url: string, log: Logger, received?: number, res?: Response): BcError {
  const seconds = Math.round(dog.ms! / 1000);
  const phase = dog.fired!;
  const waiting = phase === 'headers' ? 'the response to start' : `more data (${received ?? 0} bytes received)`;
  const extra = res ? `\n  status=${res.status}, ${describeResponse(res)}, bytesReceived=${received ?? 0}` : '';
  log.error(`${method} ${redactUrl(url)} timed out after ${seconds} s waiting for ${waiting}.${extra}`);
  const summary =
    phase === 'headers'
      ? `no response within ${seconds} s (bcExtMgr.requestTimeoutSeconds)`
      : `the response stalled for ${seconds} s after ${received ?? 0} bytes (bcExtMgr.requestTimeoutSeconds)`;
  return new BcError('timeout', `Request to ${new URL(url).host} timed out: ${summary}. ${timeoutHint(phase, `${seconds} s`)}`);
}

/** Logs the whole cause chain and returns an error whose message names the real cause and a hint. */
function networkError(e: unknown, method: string, url: string, log: Logger, ctx?: FailureContext): BcError {
  if (e instanceof Error && e.name === 'AbortError') {
    // Cancelled by the caller (e.g. the user cancelled a progress notification); nothing to diagnose.
    log.debug(`${method} ${redactUrl(url)} cancelled.`);
    return new BcError('network', `Request to ${new URL(url).host} was cancelled.`);
  }
  const info = describeNetworkError(e, url, ctx && { phase: ctx.phase, received: ctx.received, expected: ctx.expected });
  const phase = ctx ? ` while ${ctx.phase}` : '';
  const extra = ctx ? `\n  ${ctx.context.join(', ')}` : '';
  log.error(`${method} ${redactUrl(url)} failed${phase}:${extra}\n${info.details.join('\n')}`);
  const summary = info.summary.replace(/\.$/, '');
  const code = info.code && !summary.includes(info.code) ? ` (${info.code})` : '';
  return new BcError(
    isClientTimeoutCode(info.code) ? 'timeout' : 'network',
    `Request to ${new URL(url).host} failed${phase}: ${summary}${code}.${info.hint ? ` ${info.hint}` : ''}`,
  );
}

function redactUrl(url: string): string {
  const u = new URL(url);
  u.username = '';
  u.password = '';
  return u.toString();
}
