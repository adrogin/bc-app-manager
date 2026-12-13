import { IBcBackend } from '../backends/types';
import { AppDependencyRef, AppInfo, DependencySource, EnvironmentConfig } from '../domain/types';

export interface ResolveResult {
  /** Keyed by appKey (id@version). Apps missing from the map stay unresolved. */
  dependencies: Map<string, AppDependencyRef[]>;
  source: DependencySource;
  warnings: string[];
}

export interface IDependencyResolver {
  readonly id: string;
  canResolve(env: EnvironmentConfig, backend: IBcBackend): boolean;
  /** Resolves dependencies for `apps` (only those still unresolved are passed in). */
  resolve(env: EnvironmentConfig, backend: IBcBackend, apps: AppInfo[], signal?: AbortSignal): Promise<ResolveResult>;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}
