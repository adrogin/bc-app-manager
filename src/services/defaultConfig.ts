// Starter configuration written by "BC: Initialize Configuration". No `vscode` imports, so it is unit-tested.
import { randomUUID } from 'crypto';
import { EnvironmentConfig } from '../domain/types';

/** Marks template entries so the user (and the tree) can tell they still need editing. */
export const SAMPLE_TAG = 'sample';

export type EnvironmentKind = EnvironmentConfig['kind'];

export function sampleEnvironment(kind: EnvironmentKind, newId: () => string = randomUUID): EnvironmentConfig {
  if (kind === 'container') {
    return {
      id: newId(),
      name: 'Container (edit me)',
      kind: 'container',
      containerName: 'bcserver',
      tenant: 'default',
      tags: [SAMPLE_TAG],
    };
  }
  return kind === 'saas'
    ? {
        id: newId(),
        name: 'SaaS sandbox (edit me)',
        kind: 'saas',
        tenantId: 'contoso.onmicrosoft.com',
        environmentName: 'Sandbox',
        authFlow: 'vscodeMicrosoft',
        tags: [SAMPLE_TAG],
      }
    : {
        id: newId(),
        name: 'OnPrem server (edit me)',
        kind: 'onprem',
        baseUrl: 'https://bc.contoso.local',
        serverInstance: 'BC',
        apiPort: 7048,
        devPort: 7049,
        authType: 'UserPassword',
        userName: 'admin',
        tags: [SAMPLE_TAG],
      };
}

/**
 * Settings written besides the environment, at their documented defaults, so they are
 * visible in settings.json and can be edited in place. Keys are relative to `bcExtMgr`.
 */
export const DEFAULT_SETTINGS: Readonly<Record<string, unknown>> = {
  defaultCredentialProvider: 'vscode-secret-storage',
  dependencyResolvers: ['symbolManifest'],
  protectedApps: [],
  dryRun: false,
};

export interface InitPlan {
  /** The new entry. */
  added: EnvironmentConfig;
  /** The full list to write: existing entries unchanged, the new one last. */
  environments: EnvironmentConfig[];
  /** Settings the scope does not set yet. */
  settings: Record<string, unknown>;
}

/**
 * Adds one environment of the chosen kind per run, like adding a configuration to an AL
 * launch.json. Existing entries and settings are never changed.
 */
export function planInit(
  kind: EnvironmentKind,
  existingEnvironments: EnvironmentConfig[] | undefined,
  isSetAtScope: (key: string) => boolean,
  newId?: () => string,
): InitPlan {
  const current = existingEnvironments ?? [];
  const added = sampleEnvironment(kind, newId);
  added.name = uniqueName(added.name, current);
  const settings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (!isSetAtScope(k)) {
      settings[k] = v;
    }
  }
  return { added, environments: [...current, added], settings };
}

/** "OnPrem server (edit me)", then "OnPrem server 2 (edit me)", ... */
function uniqueName(name: string, existing: EnvironmentConfig[]): string {
  const taken = new Set(existing.map(e => e.name));
  if (!taken.has(name)) {
    return name;
  }
  const m = /^(.*?)( \(edit me\))?$/.exec(name)!;
  for (let i = 2; ; i++) {
    const candidate = `${m[1]} ${i}${m[2] ?? ''}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}
