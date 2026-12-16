import { AppIdentity, AppInfo, AppScope, AppState, BcOperation, EnvironmentConfig, SaaSEnvironmentConfig } from '../domain/types';
import { BcError, RequirementInfo } from '../errors';
import { describeShape, firstText, text } from './apiValues';
import { httpRequest } from './http';
import { BackendContext, IBcBackend, OperationHandle, OperationStatus } from './types';

const HOST = 'https://api.businesscentral.dynamics.com';

interface AdminApp {
  appId: string;
  name: string;
  publisher: string;
  version: string;
  state: string;
  appType?: string;
  canBeUninstalled?: boolean;
}

interface AdminOperation {
  id: string;
  appId?: string;
  status: string;
  errorMessage?: string;
}

/**
 * SaaS backend: Business Central Admin Center API only.
 * The one other call is the symbol download from the environment's dev endpoint, used as the dependency fallback.
 */
export class SaaSBackend implements IBcBackend {
  readonly id = 'saas';
  readonly listsOnlyInstalledApps = true;

  constructor(private readonly ctx: BackendContext) {}

  canHandle(env: EnvironmentConfig): boolean {
    return env.kind === 'saas';
  }

  capabilities(): Set<BcOperation> {
    // The Admin Center API has no unpublish operation.
    return new Set<BcOperation>(['listApps', 'install', 'uninstall', 'uninstallAndDeleteData', 'publish', 'deploymentStatus']);
  }

  async ping(env: EnvironmentConfig): Promise<string> {
    const apps = await this.listApps(env);
    return `Admin Center API reached; ${apps.length} installed apps.`;
  }

  async listApps(env: EnvironmentConfig, signal?: AbortSignal): Promise<AppInfo[]> {
    const res = await this.admin<{ value?: AdminApp[] }>(env, 'GET', '/apps', undefined, signal);
    if (!Array.isArray(res?.value)) {
      throw new BcError('operationFailed', `Unexpected app list from the Admin Center API (${describeShape(res)}).`);
    }
    const apps: AppInfo[] = [];
    for (const raw of res.value) {
      const a = (raw ?? {}) as unknown as Record<string, unknown>;
      // Documented as appId; accept id as well, since response shapes have differed between API versions.
      const id = firstText(a, 'appId', 'id');
      if (!id) {
        this.ctx.log.warn(`[${env.name}] Skipped an app without an id in the Admin Center API response (${describeShape(raw)}).`);
        continue;
      }
      const publisher = text(a.publisher);
      apps.push({
        id,
        name: text(a.name) || id,
        publisher,
        version: text(a.version),
        state: mapState(text(a.state)),
        scope: mapScope(text(a.appType)),
        isMicrosoft: publisher.toLowerCase() === 'microsoft',
        canBeUninstalled: typeof a.canBeUninstalled === 'boolean' ? a.canBeUninstalled : undefined,
        dependencies: [],
        dependencySource: 'unknown',
      });
    }
    return apps;
  }

  async install(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle> {
    return this.installById(env, app.id, { targetVersion: app.version, installDependencies: false });
  }

  /** The caller must have the user's agreement: this sets acceptIsvEula, which the API requires. */
  async installById(env: EnvironmentConfig, appId: string, opts: { targetVersion?: string; installDependencies: boolean }): Promise<OperationHandle> {
    const op = await this.admin<AdminOperation>(env, 'POST', `/apps/${appId}/install`, {
      targetVersion: opts.targetVersion,
      useEnvironmentUpdateWindow: false,
      installOrUpdateNeededDependencies: opts.installDependencies,
      acceptIsvEula: true,
    });
    return { kind: 'adminOperation', appId, operationId: op.id };
  }

  async uninstall(env: EnvironmentConfig, app: AppInfo, opts: { deleteData: boolean }): Promise<OperationHandle> {
    // Dependents are uninstalled explicitly by the plan, in order, so uninstallDependents stays false.
    const op = await this.admin<AdminOperation>(env, 'POST', `/apps/${app.id}/uninstall`, {
      useEnvironmentUpdateWindow: false,
      uninstallDependents: false,
      deleteData: opts.deleteData,
    });
    return { kind: 'adminOperation', appId: app.id, operationId: op.id };
  }

  async publish(env: EnvironmentConfig, bytes: Uint8Array, fileName: string): Promise<OperationHandle> {
    const form = new FormData();
    form.append('extensionFile', new Blob([bytes]), fileName.endsWith('.app') ? fileName : `${fileName}.app`);
    form.append('deploymentSchedule', 'Immediate');
    form.append('syncMode', 'Add');
    form.append('acceptIsvEula', 'true');
    form.append('installOrUpdateNeededDependencies', 'false');
    const op = await this.admin<AdminOperation>(env, 'POST', '/apps/pteInstall', form);
    if (!op.appId) {
      return { kind: 'completed' };
    }
    return { kind: 'adminOperation', appId: op.appId, operationId: op.id };
  }

  async unpublish(): Promise<OperationHandle> {
    throw new BcError('notSupported', 'The Admin Center API cannot unpublish apps.');
  }

  async pollStatus(env: EnvironmentConfig, handle: OperationHandle): Promise<OperationStatus> {
    if (handle.kind === 'completed') {
      return { state: 'succeeded' };
    }
    const res = await this.admin<AdminOperation | { value: AdminOperation[] }>(
      env,
      'GET',
      `/apps/${handle.appId}/operations/${handle.operationId}`,
    );
    const op = 'value' in res ? res.value.find(o => o.id === handle.operationId) ?? res.value[0] : res;
    const status = (op?.status ?? '').toLowerCase();
    if (status === 'succeeded') {
      return { state: 'succeeded' };
    }
    if (status === 'failed' || status === 'canceled' || status === 'skipped') {
      return { state: 'failed', message: op?.errorMessage || `Operation ${status}.` };
    }
    return { state: 'running' };
  }

  async uninstallRequirements(env: EnvironmentConfig, app: AppIdentity): Promise<RequirementInfo[]> {
    const res = await this.admin<{ value: (RequirementInfo & { type?: string })[] }>(env, 'GET', `/apps/${app.id}/uninstallRequirements`);
    return res.value;
  }

  async downloadSymbols(env: EnvironmentConfig, app: AppIdentity, signal?: AbortSignal): Promise<Uint8Array> {
    const saas = asSaaS(env);
    const q = new URLSearchParams({ publisher: app.publisher, appName: app.name, versionText: app.version, appId: app.id });
    const url = `${HOST}/v2.0/${encodeURIComponent(saas.tenantId)}/${encodeURIComponent(saas.environmentName)}/dev/packages?${q}`;
    return httpRequest<Uint8Array>(url, { headers: await this.ctx.authHeaders(env), transport: this.ctx.transport(env), expect: 'bytes', log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs(), signal });
  }

  private async admin<T>(
    env: EnvironmentConfig,
    method: 'GET' | 'POST',
    path: string,
    body?: object | FormData,
    signal?: AbortSignal,
  ): Promise<T> {
    const saas = asSaaS(env);
    const url = `${HOST}/admin/${this.ctx.adminApiVersion()}/applications/BusinessCentral/environments/${encodeURIComponent(saas.environmentName)}${path}`;
    const headers = await this.ctx.authHeaders(env);
    let payload: string | FormData | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    return httpRequest<T>(url, { method, headers, body: payload, expect: 'json', log: this.ctx.log, readTimeoutMs: this.ctx.readTimeoutMs(), signal, transport: this.ctx.transport(env) });
  }
}

function asSaaS(env: EnvironmentConfig): SaaSEnvironmentConfig {
  if (env.kind !== 'saas') {
    throw new BcError('notSupported', 'Not a SaaS environment.');
  }
  return env;
}

function mapState(s: string): AppState {
  switch ((s ?? '').toLowerCase()) {
    case 'updatepending':
      return 'updatePending';
    case 'updating':
      return 'updating';
    default:
      return 'installed';
  }
}

function mapScope(t?: string): AppScope {
  switch ((t ?? '').toLowerCase()) {
    case 'tenant':
    case 'pte':
      return 'tenant';
    case 'dev':
      return 'dev';
    default:
      return 'global';
  }
}
