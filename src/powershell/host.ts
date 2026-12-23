// Runs powershell/containerHost.ps1 and talks to it. No `vscode` imports: tested under plain Node.
import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as path from 'path';
import { Logger } from '../backends/http';
import { BcError, BcErrorKind } from '../errors';

const MARKER = '@@BCEM@@';
const IDLE_MS = 10 * 60_000;

export type HostCommand = 'ping' | 'list' | 'install' | 'uninstall' | 'unpublish' | 'publish';

export interface RunOptions {
  /**
   * For reads only: the host is ended when there is no answer in time. Leave out for operations
   * that change the container; ending those half-way could leave an app in between.
   */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Runs commands for one environment, one at a time. */
export interface ContainerCommandRunner {
  run<T>(environmentId: string, command: HostCommand, args: Record<string, unknown>, options?: RunOptions): Promise<T>;
}

interface Reply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

interface Pending {
  id: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** Safe to end the process while this runs. */
  isRead: boolean;
}

const ERROR_KINDS: Record<string, BcErrorKind> = {
  badRequest: 'badRequest',
  moduleMissing: 'notSupported',
  notBcContainer: 'notSupported',
  dockerMissing: 'notSupported',
  dockerAccess: 'permission',
  dockerDown: 'network',
  containerNotFound: 'notFound',
  containerStopped: 'network',
};

export interface HostOptions {
  scriptPath: string;
  log: Logger;
  /** Extra script arguments; tests select a fake module with it. */
  scriptArgs?: string[];
  idleMs?: number;
  platform?: NodeJS.Platform;
}

/**
 * One Windows PowerShell process per environment, started on first use and ended after ten idle
 * minutes. Kept running because importing BcContainerHelper and opening a session to the container
 * take several seconds each.
 */
export class PowerShellHosts implements ContainerCommandRunner {
  private readonly hosts = new Map<string, Host>();

  constructor(private readonly options: HostOptions) {}

  run<T>(environmentId: string, command: HostCommand, args: Record<string, unknown>, options: RunOptions = {}): Promise<T> {
    if ((this.options.platform ?? process.platform) !== 'win32') {
      return Promise.reject(
        new BcError(
          'notSupported',
          'Container environments need Windows: BcContainerHelper runs in Windows PowerShell on the machine that hosts the container.',
        ),
      );
    }
    let host = this.hosts.get(environmentId);
    if (!host) {
      host = new Host(this.options);
      this.hosts.set(environmentId, host);
    }
    return host.run(command, args, options) as Promise<T>;
  }

  dispose(): void {
    for (const h of this.hosts.values()) {
      h.dispose();
    }
    this.hosts.clear();
  }
}

class Host {
  private child: ChildProcessWithoutNullStreams | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private pending: Pending | undefined;
  private idle: NodeJS.Timeout | undefined;
  private nextId = 1;
  private disposed = false;

  constructor(private readonly options: HostOptions) {}

  run(command: HostCommand, args: Record<string, unknown>, options: RunOptions): Promise<unknown> {
    const p = this.queue.then(() => this.send(command, args, options));
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** An operation that is changing the container finishes first; the process ends when stdin closes. */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.idle);
    if (this.pending?.isRead) {
      this.abort(new BcError('operationFailed', 'The extension is shutting down.'));
    } else {
      this.child?.stdin.end();
    }
  }

  private send(command: HostCommand, args: Record<string, unknown>, options: RunOptions): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new BcError('operationFailed', 'The extension is shutting down.'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new BcError('operationFailed', 'Cancelled.'));
    }
    clearTimeout(this.idle);
    const child = (this.child ??= this.start());
    const id = this.nextId++;
    const started = Date.now();
    const isRead = command === 'list' || command === 'ping';
    const onAbort = () => this.abort(new BcError('operationFailed', 'Cancelled.'));
    let timer: NodeJS.Timeout | undefined;

    return new Promise<unknown>((resolve, reject) => {
      this.pending = { id, resolve, reject, isRead };
      if (isRead) {
        options.signal?.addEventListener('abort', onAbort, { once: true });
        const ms = options.timeoutMs;
        if (ms) {
          timer = setTimeout(
            () => this.abort(new BcError('timeout', `The container did not answer "${command}" within ${Math.round(ms / 1000)} seconds.`)),
            ms,
          );
        }
      }
      child.stdin.write(Buffer.from(JSON.stringify({ id, command, args }), 'utf8').toString('base64') + '\n');
    }).finally(() => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      this.pending = undefined;
      this.options.log.debug(`PowerShell host: ${command} took ${((Date.now() - started) / 1000).toFixed(1)} s.`);
      if (!this.disposed) {
        this.idle = setTimeout(() => this.stop(), this.options.idleMs ?? IDLE_MS);
        this.idle.unref();
      }
    });
  }

  private start(): ChildProcessWithoutNullStreams {
    const { log, scriptPath, scriptArgs = [] } = this.options;
    log.debug('PowerShell host: starting.');
    const child = spawn(
      system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs],
      { env: hostEnvironment(process.env), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let lastError = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    onLines(child.stdout, line => {
      if (line.startsWith(MARKER)) {
        this.onReply(child, line.slice(MARKER.length));
      } else if (line.trim()) {
        log.debug(`PowerShell: ${line}`);
      }
    });
    onLines(child.stderr, line => {
      if (line.trim()) {
        lastError = line.trim();
        log.debug(`PowerShell error: ${line}`);
      }
    });
    // A write to a process that just ended must not become an uncaught error; 'close' reports it.
    child.stdin.on('error', () => undefined);
    child.on('error', e => this.onEnd(child, `Windows PowerShell could not be started: ${e.message}`));
    child.on('close', code =>
      this.onEnd(child, `The PowerShell host ended unexpectedly (exit code ${code}).${lastError ? ` ${lastError}` : ''}`),
    );
    return child;
  }

  private onReply(child: ChildProcessWithoutNullStreams, encoded: string): void {
    if (child !== this.child || !this.pending) {
      return;
    }
    let reply: Reply;
    try {
      reply = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Reply;
    } catch (e) {
      this.pending.reject(new BcError('operationFailed', `Unreadable answer from the PowerShell host: ${(e as Error).message}`));
      return;
    }
    if (reply.id !== this.pending.id) {
      return;
    }
    if (reply.ok) {
      this.pending.resolve(reply.result);
    } else {
      const { code = 'failed', message = 'Unknown error.' } = reply.error ?? {};
      this.pending.reject(new BcError(ERROR_KINDS[code] ?? 'operationFailed', message));
    }
  }

  private onEnd(child: ChildProcessWithoutNullStreams, message: string): void {
    if (child !== this.child) {
      return;
    }
    this.child = undefined;
    this.pending?.reject(new BcError('operationFailed', message));
  }

  private abort(error: BcError): void {
    this.pending?.reject(error);
    this.kill();
  }

  private stop(): void {
    const child = this.child;
    this.child = undefined;
    child?.stdin.end();
  }

  /** Ends the host with the docker processes it started. The next command starts a new one. */
  private kill(): void {
    const child = this.child;
    this.child = undefined;
    if (child?.pid) {
      spawn(system32('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () =>
        child.kill(),
      );
    }
  }
}

function system32(...parts: string[]): string {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...parts);
}

/** PowerShell 7 puts its own module folders in PSModulePath, which breaks Windows PowerShell when inherited. */
export function hostEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
}

function onLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let rest = '';
  stream.on('data', (chunk: string) => {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop()!;
    lines.forEach(onLine);
  });
  stream.on('end', () => rest && onLine(rest));
}
