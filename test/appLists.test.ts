import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OnPremBackend } from '../src/backends/onPremBackend';
import { SaaSBackend } from '../src/backends/saasBackend';
import { BackendContext } from '../src/backends/types';
import { EnvironmentConfig } from '../src/domain/types';
import { BcError, errorLogText } from '../src/errors';

function context(bodies: unknown[]): BackendContext & { warnings: string[] } {
  const warnings: string[] = [];
  const queue = [...bodies];
  return {
    warnings,
    authHeaders: async () => ({}),
    transport: () => async () => new Response(JSON.stringify(queue.shift()), { status: 200, headers: { 'content-type': 'application/json' } }),
    adminApiVersion: () => 'v2.29',
    readTimeoutMs: () => undefined,
    log: { info: () => undefined, warn: m => void warnings.push(m), error: () => undefined, debug: () => undefined },
  };
}

const saasEnv = { id: 's', name: 'SaaS', kind: 'saas', tenantId: 't', environmentName: 'sandbox' } as EnvironmentConfig;
const onPremEnv = { id: 'o', name: 'OnPrem', kind: 'onprem', baseUrl: 'http://bc', serverInstance: 'BC', companyId: 'c1' } as EnvironmentConfig;

describe('SaaS app list', () => {
  it('reads documented fields, accepts id instead of appId, and tolerates missing ones', async () => {
    const ctx = context([
      {
        value: [
          { appId: 'A1', name: 'Base', publisher: 'Microsoft', version: '26.0.0.0', state: 'Installed', appType: 'global', canBeUninstalled: false },
          { id: 'B2', name: 'Other', version: '1.0.0.0' },
          { name: 'No id at all' },
        ],
      },
    ]);
    const apps = await new SaaSBackend(ctx).listApps(saasEnv);
    assert.deepEqual(apps.map(a => [a.id, a.publisher, a.isMicrosoft, a.canBeUninstalled]), [
      ['A1', 'Microsoft', true, false],
      ['B2', '', false, undefined],
    ]);
    assert.match(ctx.warnings[0], /without an id .*fields: name/);
  });

  it('reports an unexpected response shape as a BcError', async () => {
    await assert.rejects(new SaaSBackend(context([{ apps: [] }])).listApps(saasEnv), (e: unknown) => e instanceof BcError && /fields: apps/.test(e.message));
  });
});

describe('OnPrem extension list', () => {
  it('tolerates missing publisher and version parts', async () => {
    const ctx = context([{ value: [{ id: 'X', displayName: 'X App', isInstalled: true, versionMajor: 1 }, { displayName: 'No id' }] }]);
    const apps = await new OnPremBackend(ctx).listApps(onPremEnv);
    assert.deepEqual(apps.map(a => [a.id, a.publisher, a.version, a.isMicrosoft]), [['X', '', '1.0.0.0', false]]);
    assert.equal(ctx.warnings.length, 1);
  });
});

describe('errorLogText', () => {
  it('adds stack frames for unexpected errors only', () => {
    let bug: unknown;
    try {
      (undefined as unknown as string).toLowerCase();
    } catch (e) {
      bug = e;
    }
    assert.match(errorLogText(bug), /toLowerCase[\s\S]*\n\s+at /);
    assert.equal(errorLogText(new BcError('network', 'Server not reachable.')), 'Server not reachable.');
  });
});
