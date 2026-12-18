// Domain model. No `vscode` imports here: everything in src/domain is unit-tested under plain Node.

export interface EnvironmentBase {
  /** Stable id; keys secrets, caches and snapshots. */
  id: string;
  name: string;
  /** Credential provider id; defaults to bcExtMgr.defaultCredentialProvider. */
  credentialProvider?: string;
  tags?: string[];
  /** Blocks every lifecycle operation. */
  readOnly?: boolean;
}

export interface SaaSEnvironmentConfig extends EnvironmentBase {
  kind: 'saas';
  /** Entra ID tenant (GUID or domain). */
  tenantId: string;
  environmentName: string;
  authFlow: 'vscodeMicrosoft' | 'clientCredentials';
  /** Required for clientCredentials; optional override for vscodeMicrosoft. */
  clientId?: string;
}

export interface OnPremEnvironmentConfig extends EnvironmentBase {
  kind: 'onprem';
  /** e.g. https://bc.contoso.local */
  baseUrl: string;
  serverInstance: string;
  tenant?: string;
  companyId?: string;
  apiPort?: number;
  devPort?: number;
  authType: 'UserPassword' | 'Windows' | 'EntraId';
  userName?: string;
}

/** A Business Central container on this machine, managed with the BcContainerHelper PowerShell module. */
export interface ContainerEnvironmentConfig extends EnvironmentBase {
  kind: 'container';
  containerName: string;
  /** Defaults to "default". */
  tenant?: string;
}

export type EnvironmentConfig = SaaSEnvironmentConfig | OnPremEnvironmentConfig | ContainerEnvironmentConfig;

export interface AppIdentity {
  /** App GUID from app.json. */
  id: string;
  name: string;
  publisher: string;
  version: string;
}

export interface AppDependencyRef {
  id: string;
  name: string;
  publisher: string;
  /** BC dependencies are minimum-version constraints. */
  minVersion: string;
}

export type AppState = 'installed' | 'publishedOnly' | 'updatePending' | 'updating';
export type AppScope = 'global' | 'tenant' | 'dev';
export type DependencySource = 'symbolManifest' | 'appFile' | 'server' | 'unknown';

export interface AppInfo extends AppIdentity {
  /** OnPrem Automation API package id, needed for bound actions. */
  packageId?: string;
  state: AppState;
  scope: AppScope;
  isMicrosoft: boolean;
  /** Reported by the Admin Center API; undefined when the backend does not say. */
  canBeUninstalled?: boolean;
  /** Data of an older version exists, so installing this version means running its data upgrade. */
  needsDataUpgrade?: boolean;
  dependencies: AppDependencyRef[];
  dependencySource: DependencySource;
}

export interface EnvironmentSnapshot {
  environmentId: string;
  /** ISO timestamp. */
  retrievedAt: string;
  apps: AppInfo[];
  warnings: string[];
}

export type BcOperation =
  | 'listApps'
  | 'install'
  | 'uninstall'
  | 'uninstallAndDeleteData'
  | 'publish'
  | 'unpublish'
  | 'deploymentStatus';

export const appKey = (app: AppIdentity): string => `${app.id.toLowerCase()}@${app.version}`;

export const isInstalledState = (s: AppState): boolean => s !== 'publishedOnly';
