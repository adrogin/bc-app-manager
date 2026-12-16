export type BcErrorKind =
  | 'auth'
  | 'permission'
  | 'notFound'
  | 'throttled'
  | 'badRequest'
  | 'operationFailed'
  | 'notSupported'
  | 'missingCredential'
  | 'network'
  /** The server accepted the request but did not answer in time; it may still be working on it. */
  | 'timeout';

export interface RequirementInfo {
  appId: string;
  name: string;
  publisher: string;
  version: string;
  type: string;
}

/** Typed error raised by backends and auth strategies; the UI maps `kind` to actions. */
export class BcError extends Error {
  constructor(
    readonly kind: BcErrorKind,
    message: string,
    readonly status?: number,
    /** Admin Center 400 bodies list apps that block or are needed by the operation. */
    readonly requirements: RequirementInfo[] = [],
  ) {
    super(message);
    this.name = 'BcError';
  }
}

/**
 * For the log: the message, plus the stack trace when the error is not a BcError (a BcError is an expected
 * failure with a complete message; anything else is likely a bug, and the stack shows where).
 */
export function errorLogText(e: unknown): string {
  const message = errorMessage(e);
  if (e instanceof Error && !(e instanceof BcError) && e.stack) {
    // The stack starts with "Name: message"; keep only the frames.
    const frames = e.stack.split('\n').filter(l => /^\s+at /.test(l)).join('\n');
    return frames ? `${message}\n${frames}` : message;
  }
  return message;
}

export function errorMessage(e: unknown): string {
  if (e instanceof BcError && e.requirements.length > 0) {
    const reqs = e.requirements.map(r => `${r.name} ${r.version} (${r.type})`).join(', ');
    return `${e.message} Related apps: ${reqs}`;
  }
  return e instanceof Error ? e.message : String(e);
}

export interface EnvironmentFailure {
  environmentId: string;
  environmentName: string;
  error: unknown;
}

/** Raised after every environment was tried, when at least one could not be refreshed. */
export class RefreshError extends Error {
  constructor(
    readonly failures: EnvironmentFailure[],
    readonly total: number,
  ) {
    super(
      `${failures.length} of ${total} environment(s) could not be refreshed: ` +
        failures.map(f => `${f.environmentName}: ${errorMessage(f.error)}`).join('; '),
    );
    this.name = 'RefreshError';
  }
}

/**
 * Runs `refresh` for every environment, one failure never stopping the others, then throws a
 * RefreshError listing all failures. Refreshes run concurrently; the loop only starts them.
 */
export async function refreshEach<E extends { id: string; name: string }>(
  environments: readonly E[],
  refresh: (env: E) => Promise<unknown>,
): Promise<void> {
  const failures: EnvironmentFailure[] = [];
  const running: Promise<void>[] = [];
  for (const env of environments) {
    running.push(
      // A synchronous throw from `refresh` is caught here too.
      Promise.resolve()
        .then(() => refresh(env))
        .then(
          () => undefined,
          error => {
            failures.push({ environmentId: env.id, environmentName: env.name, error });
          },
        ),
    );
  }
  await Promise.all(running);
  if (failures.length > 0) {
    // Report in configuration order, not completion order.
    const order = new Map(environments.map((e, i) => [e.id, i]));
    failures.sort((a, b) => order.get(a.environmentId)! - order.get(b.environmentId)!);
    throw new RefreshError(failures, environments.length);
  }
}
