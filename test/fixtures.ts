import { AppInfo, AppState, BcOperation } from '../src/domain/types';

let n = 0;

/** Builds an app. `deps` entries are [id, minVersion]. Ids are short names for readability. */
export function app(
  id: string,
  version = '1.0.0.0',
  deps: [string, string][] = [],
  opts: { state?: AppState; publisher?: string; unknownDeps?: boolean } = {},
): AppInfo {
  n++;
  const publisher = opts.publisher ?? 'Contoso';
  return {
    id,
    name: id.toUpperCase(),
    publisher,
    version,
    packageId: `pkg-${n}`,
    state: opts.state ?? 'installed',
    scope: 'tenant',
    isMicrosoft: publisher === 'Microsoft',
    dependencies: deps.map(([depId, minVersion]) => ({ id: depId, name: depId.toUpperCase(), publisher: 'Contoso', minVersion })),
    dependencySource: opts.unknownDeps ? 'unknown' : 'symbolManifest',
  };
}

export const ALL_CAPS = new Set<BcOperation>(['listApps', 'install', 'uninstall', 'uninstallAndDeleteData', 'publish', 'unpublish']);
