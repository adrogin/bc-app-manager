import { AppIdentity, AppInfo, AppScope, BcOperation, EnvironmentConfig, OnPremEnvironmentConfig } from '../domain/types';
import { BcError } from '../errors';
import { describeShape, text } from './apiValues';
import { httpRequest } from './http';
import { BackendContext, IBcBackend, OperationHandle, OperationStatus } from './types';

interface AutomationExtension {
  packageId: string;
  id: string;
  displayName: string;
  publisher: string;
  versionMajor: number;
  versionMinor: number;
  versionBuild: number;
  versionRevision: number;
  isInstalled: boolean;
  publishedAs: string;
}

/**
 * OnPrem backend: HTTP APIs built into the service tier.
 * Automation API (API port) for listing and lifecycle actions; developer endpoint (dev port) for publish and symbols.
 */
export class OnPremBackend implements IBcBackend {
  readonly id = 'onprem';
  readonly listsOnlyInstalledApps = false;
  private readonly companyCache = new Map<string, string>();

  constructor(private readonly ctx: BackendContext) {}

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'onprem';
  }

  capabilities(): Set<BcOperation> {
    // unpublish needs BC 25.4 or later; older servers return an error that is shown to the user.
    return new Set<BcOperation>(['listApps', 'install', 'uninstall', 'uninstallAndDeleteData', 'unpublish', 'publish']);
  }

  async ping(env: EnvironmentConfig): Promise<string> {
    const apps = await this.listApps(env);
    return `Automation API reached; ${apps.length} published apps (${apps.filter(a => a.state === 'installed').length} installed).`;
  }

  async listApps(env: EnvironmentConfig, signal?: AbortSignal): Promise<AppInfo[]> {
    const res = await this.automation<{ value?: AutomationExtension[] }>(env, 'GET', 'extensions', signal);
    if (!Array.isArray(res?.value)) {
      throw new BcError('operationFailed', `Unexpected extension list from the Automation API (${describeShape(res)}).`);
    }
    const apps: AppInfo[] = [];
    for (const x of res.value) {
      const id = text(x?.id);
      if (!id) {
        this.ctx.log.warn(`[${env.name}] Skipped an extension without an id in the Automation API response (${describeShape(x)}).`);
        continue;
      }
      const publisher = text(x.publisher);
      apps.push({
        id,
        packageId: text(x.packageId) || undefined,
        name: text(x.displayName) || id,
        publisher,
        version: [x.versionMajor, x.versionMinor, x.versionBuild, x.versionRevision].map(v => text(v) || '0').join('.'),
        state: x.isInstalled ? 'installed' : 'publishedOnly',
        scope: mapScope(x.publishedAs),
        isMicrosoft: publisher.toLowerCase() === 'microsoft',
        dependencies: [],
        dependencySource: 'unknown',
      });
    }
    return apps;
  }

  async install(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle> {
    await this.action(env, app, 'Microsoft.NAV.install');
    return { kind: 'completed' };
  }

  async uninstall(env: EnvironmentConfig, app: AppInfo, opts: { deleteData: boolean }): Promise<OperationHandle> {
    await this.action(env, app, opts.deleteData ? 'Microsoft.NAV.uninstallAndDeleteExtensionData' : 'Microsoft.NAV.uninstall');
    return { kind: 'completed' };
  }

  async unpublish(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle> {
    await this.action(env, app, 'Microsoft.NAV.unpublish');
    return { kind: 'completed' };
  }

  async publish(env: EnvironmentConfig, bytes: Uint8Array, fileName: string): Promise<OperationHandle> {
    const op = asOnPrem(env);
    const form = new FormData();
    // Multipart upload as the AL Language extension does it; the app lands in dev scope.
    form.append(fileName, new Blob([bytes]), fileName);
    const url = this.url(op, op.devPort ?? 7049, `dev/apps`, { SchemaUpdateMode: 'synchronize' });
    await httpRequest(url, { method: 'POST', headers: await this.ctx.authHeaders(env), transport: this.ctx.transport(env), body: form, expect: 'none', log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs() });
    return { kind: 'completed' };
  }

  async pollStatus(_env: EnvironmentConfig, _handle: OperationHandle): Promise<OperationStatus> {
    // Automation API actions and dev endpoint publishing complete synchronously.
    return { state: 'succeeded' };
  }

  async downloadSymbols(env: EnvironmentConfig, app: AppIdentity, signal?: AbortSignal): Promise<Uint8Array> {
    const op = asOnPrem(env);
    const url = this.url(op, op.devPort ?? 7049, 'dev/packages', {
      publisher: app.publisher,
      appName: app.name,
      versionText: app.version,
      appId: app.id,
    });
    return httpRequest<Uint8Array>(url, { headers: await this.ctx.authHeaders(env), transport: this.ctx.transport(env), expect: 'bytes', log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs(), signal });
  }

  private async action(env: EnvironmentConfig, app: AppInfo, action: string): Promise<void> {
    if (!app.packageId) {
      throw new BcError('badRequest', `${app.name} has no package id; refresh the environment and try again.`);
    }
    await this.automation(env, 'POST', `extensions(${app.packageId})/${action}`);
  }

  private async automation<T>(env: EnvironmentConfig, method: 'GET' | 'POST', path: string, signal?: AbortSignal): Promise<T> {
    const op = asOnPrem(env);
    const companyId = await this.companyId(op, signal);
    const url = this.url(op, op.apiPort ?? 7048, `api/microsoft/automation/v2.0/companies(${companyId})/${path}`);
    return httpRequest<T>(url, {
      method,
      headers: await this.ctx.authHeaders(env), transport: this.ctx.transport(env),
      expect: method === 'GET' ? 'json' : 'none',
      log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs(),
      signal,
    });
  }

  private async companyId(env: OnPremEnvironmentConfig, signal?: AbortSignal): Promise<string> {
    if (env.companyId) {
      return env.companyId;
    }
    const cached = this.companyCache.get(env.id);
    if (cached) {
      return cached;
    }
    const url = this.url(env, env.apiPort ?? 7048, 'api/microsoft/automation/v2.0/companies');
    const res = await httpRequest<{ value: { id: string }[] }>(url, {
      headers: await this.ctx.authHeaders(env), transport: this.ctx.transport(env),
      expect: 'json',
      log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs(),
      signal,
    });
    const first = res.value[0]?.id;
    if (!first) {
      throw new BcError('notFound', `No company found in "${env.name}"; set companyId in the environment settings.`);
    }
    this.companyCache.set(env.id, first);
    return first;
  }

  private url(env: OnPremEnvironmentConfig, port: number, path: string, query: Record<string, string> = {}): string {
    const u = new URL(env.baseUrl);
    u.port = String(port);
    u.pathname = `/${encodeURIComponent(env.serverInstance)}/${path}`;
    for (const [k, v] of Object.entries(query)) {
      u.searchParams.set(k, v);
    }
    if (env.tenant) {
      u.searchParams.set('tenant', env.tenant);
    }
    return u.toString();
  }
}

function asOnPrem(env: EnvironmentConfig): OnPremEnvironmentConfig {
  if (env.kind !== 'onprem') {
    throw new BcError('notSupported', 'Not an OnPrem environment.');
  }
  return env;
}

function mapScope(publishedAs: string): AppScope {
  // The API pads the value (" PTE"), so trim before comparing.
  switch ((publishedAs ?? '').trim().toLowerCase()) {
    case 'pte':
    case 'tenant':
      return 'tenant';
    case 'dev':
      return 'dev';
    default:
      return 'global';
  }
}
