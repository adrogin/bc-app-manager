import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IBcBackend } from '../src/backends/types';
import { AppDependencyRef, AppIdentity, appKey, EnvironmentConfig } from '../src/domain/types';
import { ManifestCache, SymbolManifestResolver } from '../src/resolvers/symbolManifestResolver';
import { app } from './fixtures';

async function navx(id: string, deps: { id: string; publisher: string }[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    'NavxManifest.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/navx/2015/manifest">
  <App Id="${id}" Name="${id}" Publisher="X" Version="1.0.0.0" />
  <Dependencies>${deps.map(d => `<Dependency Id="${d.id}" Name="${d.id}" Publisher="${d.publisher}" MinVersion="1.0.0.0" />`).join('')}</Dependencies>
</Package>`,
  );
  const body = await zip.generateAsync({ type: 'uint8array' });
  const bytes = new Uint8Array(40 + body.length);
  bytes.set([0x4e, 0x41, 0x56, 0x58]);
  bytes.set(body, 40);
  return bytes;
}

function memoryCache(): ManifestCache & { data: Map<string, AppDependencyRef[]> } {
  const data = new Map<string, AppDependencyRef[]>();
  return { data, get: k => data.get(k), set: async (k, v) => void data.set(k, v) };
}

const env = { id: 'e', name: 'E', kind: 'onprem' } as EnvironmentConfig;

describe('SymbolManifestResolver', () => {
  it('resolves Microsoft apps too, own apps first', async () => {
    const base = app('base', '1.0.0.0', [], { publisher: 'Microsoft', unknownDeps: true });
    const sys = app('sys', '1.0.0.0', [], { publisher: 'Microsoft', unknownDeps: true });
    const own = app('own', '1.0.0.0', [], { unknownDeps: true });
    const downloaded: string[] = [];
    const backend = {
      downloadSymbols: async (_e: EnvironmentConfig, a: AppIdentity) => {
        downloaded.push(a.id);
        return navx(a.id, a.id === 'base' ? [{ id: 'sys', publisher: 'Microsoft' }] : a.id === 'own' ? [{ id: 'base', publisher: 'Microsoft' }] : []);
      },
    } as unknown as IBcBackend;
    const cache = memoryCache();
    const r = await new SymbolManifestResolver(cache, () => 1).resolve(env, backend, [base, sys, own]);

    assert.deepEqual(downloaded, ['own', 'base', 'sys']);
    assert.deepEqual(r.dependencies.get(appKey(base))?.map(d => d.id), ['sys']);
    assert.deepEqual(r.dependencies.get(appKey(sys)), []);
    assert.deepEqual(r.dependencies.get(appKey(own))?.map(d => d.id), ['base']);
    assert.equal(cache.data.size, 3);
    assert.deepEqual(r.warnings, []);
  });

  it('uses the cache and reports failed downloads', async () => {
    const base = app('base', '1.0.0.0', [], { publisher: 'Microsoft', unknownDeps: true });
    const broken = app('broken', '1.0.0.0', [], { unknownDeps: true });
    const cache = memoryCache();
    await cache.set(appKey(base), []);
    const backend = {
      downloadSymbols: async () => {
        throw new Error('404 Not Found');
      },
    } as unknown as IBcBackend;
    const r = await new SymbolManifestResolver(cache, () => 4).resolve(env, backend, [base, broken]);

    assert.deepEqual(r.dependencies.get(appKey(base)), []);
    assert.equal(r.dependencies.has(appKey(broken)), false);
    assert.match(r.warnings[0], /1 app\(s\).*BROKEN 1\.0\.0\.0: 404 Not Found/);
  });
});
