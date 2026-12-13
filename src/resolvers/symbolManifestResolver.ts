import { IBcBackend } from '../backends/types';
import { AppDependencyRef, AppInfo, appKey, EnvironmentConfig } from '../domain/types';
import { errorMessage } from '../errors';
import { readAppManifest } from './appPackage';
import { IDependencyResolver, mapLimit, ResolveResult } from './types';

export interface ManifestCache {
  get(key: string): AppDependencyRef[] | undefined;
  set(key: string, deps: AppDependencyRef[]): Promise<void>;
}

/**
 * Fallback resolver: downloads each app's symbol package and reads NavxManifest.xml.
 * A published version's manifest never changes, so results are cached by id@version.
 * Microsoft apps are included: they can be uninstalled too. Their packages are large, but each
 * version is downloaded only once.
 */
export class SymbolManifestResolver implements IDependencyResolver {
  readonly id = 'symbolManifest';

  constructor(
    private readonly cache: ManifestCache,
    private readonly concurrency: () => number,
  ) {}

  canResolve(_env: EnvironmentConfig, backend: IBcBackend): boolean {
    return typeof backend.downloadSymbols === 'function';
  }

  async resolve(env: EnvironmentConfig, backend: IBcBackend, apps: AppInfo[], signal?: AbortSignal): Promise<ResolveResult> {
    const dependencies = new Map<string, AppDependencyRef[]>();
    const failures: string[] = [];
    // Own apps first, so they are cached even if a large Microsoft package is cancelled or times out.
    const todo = [...apps.filter(a => !a.isMicrosoft), ...apps.filter(a => a.isMicrosoft)];

    await mapLimit(todo, this.concurrency(), async app => {
      const key = appKey(app);
      const cached = this.cache.get(key);
      if (cached) {
        dependencies.set(key, cached);
        return;
      }
      if (signal?.aborted) {
        return;
      }
      try {
        const bytes = await backend.downloadSymbols!(env, app, signal);
        const manifest = await readAppManifest(bytes);
        dependencies.set(key, manifest.dependencies);
        await this.cache.set(key, manifest.dependencies);
      } catch (e) {
        failures.push(`${app.name} ${app.version}: ${errorMessage(e)}`);
      }
    });

    const warnings = failures.length
      ? [`Could not read dependencies for ${failures.length} app(s) from symbol packages: ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? '; ...' : ''}`]
      : [];
    return { dependencies, source: 'symbolManifest', warnings };
  }
}
