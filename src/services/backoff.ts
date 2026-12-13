// Pause for automatic refreshes after timeouts. No `vscode` imports, so it is unit-tested.

export const MAX_BACKOFF_MINUTES = 60;

interface Entry {
  timeouts: number;
  until: number;
}

/**
 * Tracks consecutive refresh timeouts per environment. A server that does not answer usually keeps
 * working on the abandoned request, so each automatic retry adds another stuck request. After the
 * n-th consecutive timeout, automatic refreshes wait base × 2^(n-1) minutes, capped at an hour.
 * Any successful refresh clears it.
 */
export class TimeoutBackoff {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly baseMinutes: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a timeout; returns when automatic refreshes may resume, or undefined when backoff is off. */
  recordTimeout(envId: string): { until: Date; timeouts: number } | undefined {
    const base = this.baseMinutes();
    if (base <= 0) {
      this.entries.delete(envId);
      return undefined;
    }
    const timeouts = (this.entries.get(envId)?.timeouts ?? 0) + 1;
    const minutes = Math.min(base * 2 ** (timeouts - 1), MAX_BACKOFF_MINUTES);
    const until = this.now() + minutes * 60_000;
    this.entries.set(envId, { timeouts, until });
    return { until: new Date(until), timeouts };
  }

  recordSuccess(envId: string): void {
    this.entries.delete(envId);
  }

  /** When automatic refreshes of this environment may run again; undefined if they may run now. */
  pausedUntil(envId: string): Date | undefined {
    const e = this.entries.get(envId);
    return e && e.until > this.now() && this.baseMinutes() > 0 ? new Date(e.until) : undefined;
  }

  clear(envId: string): void {
    this.entries.delete(envId);
  }
}
