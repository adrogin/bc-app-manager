import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { AppDependencyRef, AppInfo, AppScope, BcOperation, ContainerEnvironmentConfig, EnvironmentConfig } from '../domain/types';
import { compareVersions } from '../domain/version';
import { BcError } from '../errors';
import { CONTAINER_NAME } from '../powershell/docker';
import { ContainerCommandRunner, HostCommand, RunOptions } from '../powershell/host';
import { describeShape, text } from './apiValues';
import { Logger } from './http';
import { IBcBackend, OperationHandle, OperationStatus } from './types';

interface ContainerAppDependency {
  id?: string;
  name?: string;
  publisher?: string;
  minVersion?: string;
}

/** As written by ConvertTo-AppDto in powershell/containerHost.ps1. */
interface ContainerApp {
  id?: string;
  packageId?: string;
  name?: string;
  publisher?: string;
  version?: string;
  scope?: string;
  isInstalled?: boolean;
  /** Version of the app's stored data; empty when it has none. */
  dataVersion?: string;
  dependencies?: ContainerAppDependency[] | null;
}

/** Reads may first have to start PowerShell, import the module and open a session. */
const READ_TIMEOUT_FACTOR = 3;

/**
 * Local Docker containers, managed with the BcContainerHelper PowerShell module. Needs no Business
 * Central user, web services or ports, and the server itself reports the dependencies.
 */
export class ContainerBackend implements IBcBackend {
  readonly id = 'container';
  readonly listsOnlyInstalledApps = false;

  constructor(
    private readonly runner: ContainerCommandRunner,
    private readonly ctx: { log: Logger; readTimeoutMs(): number | undefined },
  ) {}

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'container';
  }

  capabilities(): Set<BcOperation> {
    return new Set<BcOperation>(['listApps', 'install', 'uninstall', 'uninstallAndDeleteData', 'unpublish', 'publish']);
  }

  async ping(env: EnvironmentConfig): Promise<string> {
    const r = await this.run<{ version?: string; moduleVersion?: string }>(env, 'ping', {}, this.readOptions());
    const apps = await this.listApps(env);
    return (
      `Container reached (BC ${r?.version || 'version unknown'}, BcContainerHelper ${r?.moduleVersion || 'version unknown'}); ` +
      `${apps.length} published apps (${apps.filter(a => a.state === 'installed').length} installed).`
    );
  }

  async listApps(env: EnvironmentConfig, signal?: AbortSignal): Promise<AppInfo[]> {
    const res = await this.run<{ apps?: ContainerApp[] }>(env, 'list', {}, this.readOptions(signal));
    if (!Array.isArray(res?.apps)) {
      throw new BcError('operationFailed', `Unexpected app list from BcContainerHelper (${describeShape(res)}).`);
    }
    const apps: AppInfo[] = [];
    for (const x of res.apps) {
      const id = text(x?.id);
      if (!id) {
        this.ctx.log.warn(`[${env.name}] Skipped an app without an id (${describeShape(x)}).`);
        continue;
      }
      const publisher = text(x.publisher);
      const version = text(x.version) || '0.0.0.0';
      const dataVersion = text(x.dataVersion);
      apps.push({
        id,
        packageId: text(x.packageId) || undefined,
        name: text(x.name) || id,
        publisher,
        version,
        state: x.isInstalled ? 'installed' : 'publishedOnly',
        scope: mapScope(text(x.scope)),
        isMicrosoft: publisher.toLowerCase() === 'microsoft',
        needsDataUpgrade: (!x.isInstalled && !!dataVersion && compareVersions(dataVersion, version) < 0) || undefined,
        // null: the server did not report them, so the app stays "unknown" rather than "none".
        dependencies: Array.isArray(x.dependencies) ? x.dependencies.map(toDependency).filter(d => d.id) : [],
        dependencySource: Array.isArray(x.dependencies) ? 'server' : 'unknown',
      });
    }
    return apps;
  }

  async install(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle> {
    return this.change(env, 'install', { ...identity(app), upgrade: !!app.needsDataUpgrade });
  }

  async uninstall(env: EnvironmentConfig, app: AppInfo, opts: { deleteData: boolean }): Promise<OperationHandle> {
    return this.change(env, 'uninstall', { ...identity(app), deleteData: opts.deleteData });
  }

  async unpublish(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle> {
    return this.change(env, 'unpublish', identity(app));
  }

  async publish(env: EnvironmentConfig, bytes: Uint8Array, fileName: string): Promise<OperationHandle> {
    const dir = await mkdtemp(join(tmpdir(), 'bcem-'));
    try {
      // The module expands wildcards in paths, so only plain characters are kept.
      const base = fileName.replace(/\.app$/i, '').replace(/[^\p{L}\p{N}_. -]/gu, '_') || 'app';
      const file = join(dir, `${base}.app`);
      await writeFile(file, bytes);
      return await this.change(env, 'publish', { file });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async pollStatus(_env: EnvironmentConfig, _handle: OperationHandle): Promise<OperationStatus> {
    // The module's commands return when they are done.
    return { state: 'succeeded' };
  }

  private async change(env: EnvironmentConfig, command: HostCommand, args: Record<string, unknown>): Promise<OperationHandle> {
    await this.run(env, command, args);
    return { kind: 'completed' };
  }

  private async run<T>(env: EnvironmentConfig, command: HostCommand, args: Record<string, unknown>, options?: RunOptions): Promise<T> {
    const c = asContainer(env);
    return this.runner.run<T>(env.id, command, { container: c.containerName, tenant: c.tenant || 'default', ...args }, options);
  }

  private readOptions(signal?: AbortSignal): RunOptions {
    const ms = this.ctx.readTimeoutMs();
    return { signal, timeoutMs: ms === undefined ? undefined : ms * READ_TIMEOUT_FACTOR };
  }
}

function asContainer(env: EnvironmentConfig): ContainerEnvironmentConfig {
  if (env.kind !== 'container') {
    throw new BcError('notSupported', 'Not a container environment.');
  }
  if (!CONTAINER_NAME.test(env.containerName ?? '')) {
    throw new BcError('badRequest', `Set a valid containerName for "${env.name}" in the environment settings.`);
  }
  return env;
}

const identity = (app: AppInfo) => ({ name: app.name, publisher: app.publisher, version: app.version });

function toDependency(d: ContainerAppDependency): AppDependencyRef {
  return { id: text(d?.id), name: text(d?.name), publisher: text(d?.publisher), minVersion: text(d?.minVersion) || '0.0.0.0' };
}

function mapScope(scope: string): AppScope {
  switch (scope.trim().toLowerCase()) {
    case 'tenant':
      return 'tenant';
    case 'dev':
      return 'dev';
    default:
      return 'global';
  }
}
