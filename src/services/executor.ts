import * as vscode from 'vscode';
import { Logger } from '../backends/http';
import { IBcBackend, OperationHandle } from '../backends/types';
import { OperationPlan, PlanStep } from '../domain/planner';
import { EnvironmentConfig } from '../domain/types';
import { errorLogText, errorMessage } from '../errors';

export interface StepResult {
  step: PlanStep;
  status: 'succeeded' | 'failed' | 'notRun';
  message?: string;
}

const POLL_MS = 5_000;
const POLL_TIMEOUT_MS = 30 * 60_000;

/** Runs plan steps one at a time, stops at the first failure, never rolls back. */
export class Executor {
  private readonly locks = new Set<string>();

  constructor(private readonly log: Logger) {}

  isBusy(envId: string): boolean {
    return this.locks.has(envId);
  }

  async run(
    plan: OperationPlan,
    env: EnvironmentConfig,
    backend: IBcBackend,
    files: Map<string, { bytes: Uint8Array; fileName: string }>,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    token: vscode.CancellationToken,
  ): Promise<StepResult[]> {
    if (this.locks.has(env.id)) {
      throw new Error(`Another operation is already running on "${env.name}".`);
    }
    this.locks.add(env.id);
    const results: StepResult[] = plan.steps.map(step => ({ step, status: 'notRun' }));
    try {
      for (let i = 0; i < plan.steps.length; i++) {
        if (token.isCancellationRequested) {
          this.log.warn(`[${env.name}] cancelled before step ${i + 1}.`);
          break;
        }
        const step = plan.steps[i];
        const label = `${verb(step)} ${step.app.name} ${step.app.version}`;
        progress.report({ message: `${i + 1}/${plan.steps.length}: ${label}`, increment: 100 / plan.steps.length });
        this.log.info(`[${env.name}] ${label}`);
        try {
          const handle = await this.start(step, env, backend, files);
          await this.wait(handle, env, backend, token);
          results[i] = { step, status: 'succeeded' };
        } catch (e) {
          results[i] = { step, status: 'failed', message: errorMessage(e) };
          this.log.error(`[${env.name}] ${label} failed: ${errorLogText(e)}`);
          break;
        }
      }
    } finally {
      this.locks.delete(env.id);
    }
    return results;
  }

  private start(
    step: PlanStep,
    env: EnvironmentConfig,
    backend: IBcBackend,
    files: Map<string, { bytes: Uint8Array; fileName: string }>,
  ): Promise<OperationHandle> {
    switch (step.action) {
      case 'install':
        return backend.install(env, step.app);
      case 'uninstall':
        return backend.uninstall(env, step.app, { deleteData: !!step.deleteData });
      case 'unpublish':
        return backend.unpublish(env, step.app);
      case 'publish': {
        const file = files.get(step.key);
        if (!file) {
          throw new Error(`No file supplied for ${step.app.name}.`);
        }
        return backend.publish(env, file.bytes, file.fileName);
      }
    }
  }

  /** Polls an asynchronous operation until it finishes. */
  async wait(
    handle: OperationHandle,
    env: EnvironmentConfig,
    backend: IBcBackend,
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (handle.kind === 'completed') {
      return;
    }
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const status = await backend.pollStatus(env, handle);
      if (status.state === 'succeeded') {
        return;
      }
      if (status.state === 'failed') {
        throw new Error(status.message ?? 'Operation failed.');
      }
      if (token.isCancellationRequested) {
        // The server-side operation keeps running; we only stop waiting.
        throw new Error('Stopped waiting; the operation may still complete in Business Central.');
      }
      await new Promise(r => setTimeout(r, POLL_MS));
    }
    throw new Error('Timed out after 30 minutes waiting for the operation.');
  }
}

export function verb(step: PlanStep): string {
  switch (step.action) {
    case 'install':
      return 'Install';
    case 'uninstall':
      return step.deleteData ? 'Uninstall (delete data)' : 'Uninstall';
    case 'publish':
      return 'Publish';
    case 'unpublish':
      return 'Unpublish';
  }
}
