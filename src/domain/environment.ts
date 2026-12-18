import { EnvironmentConfig } from './types';

export function kindLabel(env: EnvironmentConfig): string {
  switch (env.kind) {
    case 'saas':
      return 'SaaS';
    case 'onprem':
      return 'OnPrem';
    case 'container':
      return 'Container';
  }
}

/** What the environment points at, for lists and tooltips. */
export function environmentTarget(env: EnvironmentConfig): string {
  switch (env.kind) {
    case 'saas':
      return env.environmentName;
    case 'onprem':
      return `${env.baseUrl}/${env.serverInstance}`;
    case 'container':
      return env.containerName;
  }
}
