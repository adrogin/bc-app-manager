import * as vscode from 'vscode';
import { Transport } from '../backends/transport';
import { EnvironmentConfig } from '../domain/types';
import { BcError } from '../errors';
import { IAuthStrategy } from '../providers/auth/types';
import { ICredentialProvider } from '../providers/credentials/types';
import { Registry } from '../registry';

const SECTION = 'bcExtMgr';

/** Environment configs live in settings (no secrets); secrets go through credential providers. */
export class EnvironmentService implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(
    readonly credentialProviders: Registry<ICredentialProvider>,
    readonly authStrategies: Registry<IAuthStrategy>,
  ) {
    this.sub = vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration(`${SECTION}.environments`)) {
        this.emitter.fire();
      }
    });
  }

  /**
   * Workspace environments followed by user environments. VS Code would let a workspace list
   * replace the user list entirely; merging keeps both visible. Workspace entries win on equal ids.
   */
  all(): EnvironmentConfig[] {
    const { workspace, user } = this.byScope();
    const seen = new Set<string>();
    return [...workspace, ...user].filter(e => !seen.has(e.id) && seen.add(e.id));
  }

  /** Environments as defined in each settings scope. Workspace values count only in trusted workspaces. */
  byScope(): { workspace: EnvironmentConfig[]; user: EnvironmentConfig[] } {
    const i = vscode.workspace.getConfiguration(SECTION).inspect<EnvironmentConfig[]>('environments');
    const valid = (l: EnvironmentConfig[] | undefined) => (Array.isArray(l) ? l.filter(e => e && e.id && e.kind) : []);
    return {
      workspace: vscode.workspace.isTrusted ? valid(i?.workspaceValue) : [],
      user: valid(i?.globalValue),
    };
  }

  get(id: string): EnvironmentConfig | undefined {
    return this.all().find(e => e.id === id);
  }

  require(id: string): EnvironmentConfig {
    const env = this.get(id);
    if (!env) {
      throw new Error(`Environment ${id} is not configured.`);
    }
    return env;
  }

  async add(env: EnvironmentConfig, target: vscode.ConfigurationTarget): Promise<void> {
    const config = vscode.workspace.getConfiguration(SECTION);
    const inspected = config.inspect<EnvironmentConfig[]>('environments');
    const current =
      (target === vscode.ConfigurationTarget.Workspace ? inspected?.workspaceValue : inspected?.globalValue) ?? [];
    await config.update('environments', [...current, stripUndefined(env)], target);
  }

  /** Removes the environment from whichever scope defines it. */
  async remove(id: string): Promise<void> {
    const config = vscode.workspace.getConfiguration(SECTION);
    const inspected = config.inspect<EnvironmentConfig[]>('environments');
    const scopes: [EnvironmentConfig[] | undefined, vscode.ConfigurationTarget][] = [
      [inspected?.workspaceValue, vscode.ConfigurationTarget.Workspace],
      [inspected?.globalValue, vscode.ConfigurationTarget.Global],
    ];
    for (const [value, target] of scopes) {
      if (value?.some(e => e.id === id)) {
        await config.update('environments', value.filter(e => e.id !== id), target);
      }
    }
  }

  credentialProviderFor(env: EnvironmentConfig): ICredentialProvider {
    const id =
      env.credentialProvider ??
      vscode.workspace.getConfiguration(SECTION).get<string>('defaultCredentialProvider') ??
      'vscode-secret-storage';
    return this.credentialProviders.require(id);
  }

  authStrategyFor(env: EnvironmentConfig): IAuthStrategy {
    const strategy = this.authStrategies.all().find(s => s.canHandle(env));
    if (!strategy) {
      const detail =
        env.kind === 'onprem'
          ? `authType "${env.authType}" is not supported yet; use UserPassword or Windows, or register an auth strategy through the extension API.`
          : env.kind === 'saas'
            ? `authFlow "${env.authFlow}" is not supported.`
            : 'no auth strategy is registered for containers.';
      throw new BcError('notSupported', `Cannot authenticate to "${env.name}": ${detail}`);
    }
    return strategy;
  }

  transport(env: EnvironmentConfig): Transport | undefined {
    return this.authStrategyFor(env).createTransport?.(env, this.credentialProviderFor(env));
  }

  async authHeaders(env: EnvironmentConfig): Promise<Record<string, string>> {
    return this.authStrategyFor(env).getAuthHeaders(env, this.credentialProviderFor(env));
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as T;
}
