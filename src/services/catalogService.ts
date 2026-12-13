import * as vscode from 'vscode';
import { Logger } from '../backends/http';
import { IBcBackend } from '../backends/types';
import { DependencyGraph } from '../domain/dependencyGraph';
import { AppDependencyRef, AppInfo, appKey, EnvironmentConfig, EnvironmentSnapshot } from '../domain/types';
import { BcError, errorMessage, refreshEach } from '../errors';
import { Registry } from '../registry';
import { ManifestCache } from '../resolvers/symbolManifestResolver';
import { IDependencyResolver } from '../resolvers/types';
import { TimeoutBackoff } from './backoff';
import { EnvironmentService } from './environmentService';

const SNAPSHOT_KEY = (id: string) => `bcExtMgr.snapshot.${id}`;
const MANIFEST_KEY = 'bcExtMgr.manifestCache';

export type LoadState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error'; message: string };

/** Per-environment snapshots of apps and dependencies, persisted so the tree opens instantly. */
export class CatalogService implements vscode.Disposable {
  private readonly snapshots = new Map<string, EnvironmentSnapshot>();
  private readonly graphs = new Map<string, DependencyGraph>();
  private readonly states = new Map<string, LoadState>();
  private readonly inflight = new Map<string, Promise<EnvironmentSnapshot>>();
  private readonly emitter = new vscode.EventEmitter<string>();
  /** Fires with the environment id whose snapshot or load state changed. */
  readonly onDidChange = this.emitter.event;
  /** Pauses automatic refreshes after timeouts (bcExtMgr.timeoutBackoffMinutes). */
  readonly backoff = new TimeoutBackoff(() => vscode.workspace.getConfiguration('bcExtMgr').get<number>('timeoutBackoffMinutes') ?? 5);

  constructor(
    private readonly envs: EnvironmentService,
    readonly backends: Registry<IBcBackend>,
    readonly resolvers: Registry<IDependencyResolver>,
    private readonly state: vscode.Memento,
    private readonly log: Logger,
  ) {}

  readonly manifestCache: ManifestCache = {
    get: key => this.state.get<Record<string, AppDependencyRef[]>>(MANIFEST_KEY)?.[key],
    set: async (key, deps) => {
      const all = this.state.get<Record<string, AppDependencyRef[]>>(MANIFEST_KEY) ?? {};
      all[key] = deps;
      await this.state.update(MANIFEST_KEY, all);
    },
  };

  backendFor(env: EnvironmentConfig): IBcBackend {
    const backend = this.backends.all().find(b => b.canHandle(env));
    if (!backend) {
      throw new BcError('notSupported', `No backend can handle environment "${env.name}" (${env.kind}).`);
    }
    return backend;
  }

  loadState(envId: string): LoadState {
    return this.states.get(envId) ?? { kind: 'idle' };
  }

  snapshot(envId: string): EnvironmentSnapshot | undefined {
    let snap = this.snapshots.get(envId);
    if (!snap) {
      snap = this.state.get<EnvironmentSnapshot>(SNAPSHOT_KEY(envId));
      if (snap) {
        this.snapshots.set(envId, snap);
      }
    }
    return snap;
  }

  graph(envId: string): DependencyGraph | undefined {
    const snap = this.snapshot(envId);
    if (!snap) {
      return undefined;
    }
    let g = this.graphs.get(envId);
    if (!g) {
      g = new DependencyGraph(snap.apps);
      this.graphs.set(envId, g);
    }
    return g;
  }

  ageMinutes(envId: string): number {
    const snap = this.snapshot(envId);
    return snap ? (Date.now() - Date.parse(snap.retrievedAt)) / 60_000 : Infinity;
  }

  /** Refreshes when the snapshot is older than bcExtMgr.maxSnapshotAgeMinutes. */
  async ensureFresh(envId: string): Promise<EnvironmentSnapshot> {
    const max = vscode.workspace.getConfiguration('bcExtMgr').get<number>('maxSnapshotAgeMinutes') ?? 5;
    const snap = this.snapshot(envId);
    return snap && this.ageMinutes(envId) <= max ? snap : this.refresh(envId);
  }

  refresh(envId: string, signal?: AbortSignal): Promise<EnvironmentSnapshot> {
    const running = this.inflight.get(envId);
    if (running) {
      return running;
    }
    const p = this.doRefresh(envId, signal).finally(() => this.inflight.delete(envId));
    this.inflight.set(envId, p);
    return p;
  }

  /** When automatic refreshes of this environment resume after timeouts; undefined if not paused. */
  autoRefreshPausedUntil(envId: string): Date | undefined {
    return this.backoff.pausedUntil(envId);
  }

  /**
   * For refreshes nobody asked for (auto-refresh, the view loading an environment): skipped while
   * the environment is paused after timeouts. Returns undefined when skipped.
   */
  refreshAutomatically(envId: string): Promise<EnvironmentSnapshot> | undefined {
    const until = this.backoff.pausedUntil(envId);
    if (until) {
      this.log.debug(`Automatic refresh of ${envId} skipped: paused after timeouts until ${until.toISOString()}.`);
      return undefined;
    }
    return this.refresh(envId);
  }

  /**
   * Refreshes every configured environment. Each one updates its own tree state (snapshot or
   * error) as it finishes; failures are collected and thrown together as a RefreshError at the end.
   */
  refreshAll(signal?: AbortSignal): Promise<void> {
    return refreshEach(this.envs.all(), env => this.refresh(env.id, signal));
  }

  async clear(envId: string): Promise<void> {
    this.snapshots.delete(envId);
    this.graphs.delete(envId);
    this.states.delete(envId);
    this.backoff.clear(envId);
    await this.state.update(SNAPSHOT_KEY(envId), undefined);
    this.emitter.fire(envId);
  }

  private async doRefresh(envId: string, signal?: AbortSignal): Promise<EnvironmentSnapshot> {
    const env = this.envs.require(envId);
    this.setState(envId, { kind: 'loading' });
    try {
      const backend = this.backendFor(env);
      const apps = await backend.listApps(env, signal);
      const warnings = await this.resolveDependencies(env, backend, apps, signal);
      const graph = new DependencyGraph(apps);
      for (const cycle of graph.cycles()) {
        warnings.push(`Dependency cycle: ${cycle.join(' -> ')}`);
      }
      const snap: EnvironmentSnapshot = { environmentId: envId, retrievedAt: new Date().toISOString(), apps, warnings };
      this.snapshots.set(envId, snap);
      this.graphs.set(envId, graph);
      await this.state.update(SNAPSHOT_KEY(envId), snap);
      for (const w of snap.warnings) {
        this.log.warn(`[${env.name}] ${w}`);
      }
      this.log.info(`[${env.name}] ${apps.length} apps retrieved.`);
      this.backoff.recordSuccess(envId);
      this.setState(envId, { kind: 'idle' });
      return snap;
    } catch (e) {
      let message = errorMessage(e);
      if (e instanceof BcError && e.kind === 'timeout') {
        const paused = this.backoff.recordTimeout(envId);
        if (paused) {
          const at = paused.until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          message += ` Automatic refresh of this environment is paused until ${at} (${paused.timeouts} timeout(s) in a row); Refresh still runs it now.`;
        }
      }
      this.log.error(`[${env.name}] refresh failed: ${message}`);
      this.setState(envId, { kind: 'error', message });
      throw e instanceof BcError && message !== errorMessage(e) ? new BcError(e.kind, message, e.status, e.requirements) : e;
    }
  }

  private async resolveDependencies(
    env: EnvironmentConfig,
    backend: IBcBackend,
    apps: AppInfo[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const order = vscode.workspace.getConfiguration('bcExtMgr').get<string[]>('dependencyResolvers') ?? ['symbolManifest'];
    const warnings: string[] = [];
    let unresolved = apps.filter(a => a.dependencySource === 'unknown');
    for (const id of order) {
      if (unresolved.length === 0) {
        break;
      }
      const resolver = this.resolvers.get(id);
      if (!resolver) {
        warnings.push(`Dependency resolver "${id}" is not registered.`);
        continue;
      }
      if (!resolver.canResolve(env, backend)) {
        continue;
      }
      const result = await resolver.resolve(env, backend, unresolved, signal);
      warnings.push(...result.warnings);
      for (const app of unresolved) {
        const deps = result.dependencies.get(appKey(app));
        if (deps) {
          app.dependencies = deps;
          app.dependencySource = result.source;
        }
      }
      unresolved = unresolved.filter(a => a.dependencySource === 'unknown');
    }
    return warnings;
  }

  private setState(envId: string, s: LoadState): void {
    this.states.set(envId, s);
    this.emitter.fire(envId);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
