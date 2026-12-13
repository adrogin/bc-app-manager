import { AppIdentity, AppInfo, BcOperation, EnvironmentConfig } from '../domain/types';
import { RequirementInfo } from '../errors';
import { Logger } from './http';
import { Transport } from './transport';

export type OperationHandle =
  | { kind: 'completed' }
  | { kind: 'adminOperation'; appId: string; operationId: string };

export interface OperationStatus {
  state: 'running' | 'succeeded' | 'failed';
  message?: string;
}

export interface BackendContext {
  authHeaders(env: EnvironmentConfig): Promise<Record<string, string>>;
  /** Request sender for the environment's auth scheme (NTLM needs its own); undefined means fetch. */
  transport(env: EnvironmentConfig): Transport | undefined;
  adminApiVersion(): string;
  /** bcExtMgr.requestTimeoutSeconds in ms for GET requests; undefined keeps Node's default (5 minutes). */
  readTimeoutMs(): number | undefined;
  log: Logger;
}

/** All calls to Business Central go through a backend. Capabilities decide what the UI offers. */
export interface IBcBackend {
  readonly id: string;
  /** True when listApps returns installed apps only (published-only apps are invisible). */
  readonly listsOnlyInstalledApps: boolean;
  canHandle(env: EnvironmentConfig): boolean;
  capabilities(env: EnvironmentConfig): Set<BcOperation>;
  /** Returns a short description of what was reached. */
  ping(env: EnvironmentConfig): Promise<string>;
  listApps(env: EnvironmentConfig, signal?: AbortSignal): Promise<AppInfo[]>;
  install(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle>;
  uninstall(env: EnvironmentConfig, app: AppInfo, opts: { deleteData: boolean }): Promise<OperationHandle>;
  publish(env: EnvironmentConfig, bytes: Uint8Array, fileName: string): Promise<OperationHandle>;
  unpublish(env: EnvironmentConfig, app: AppInfo): Promise<OperationHandle>;
  pollStatus(env: EnvironmentConfig, handle: OperationHandle): Promise<OperationStatus>;
  /** Symbol package for the symbol-manifest dependency resolver. */
  downloadSymbols?(env: EnvironmentConfig, app: AppIdentity, signal?: AbortSignal): Promise<Uint8Array>;
  /** Dependents Business Central itself would require uninstalling first. */
  uninstallRequirements?(env: EnvironmentConfig, app: AppIdentity): Promise<RequirementInfo[]>;
  /** Install an app that is not in the snapshot (SaaS: AppSource app by id). */
  installById?(env: EnvironmentConfig, appId: string, opts: { targetVersion?: string; installDependencies: boolean }): Promise<OperationHandle>;
}
