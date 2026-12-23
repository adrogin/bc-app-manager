// Runs the real containerHost.ps1 in Windows PowerShell against a fake module and a fake docker.
import assert from 'node:assert/strict';
import { delimiter, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BcError } from '../src/errors';
import { hostEnvironment, PowerShellHosts } from '../src/powershell/host';

// Compiled to out/test, so the project root is two levels up.
const root = join(__dirname, '..', '..');
const fake = join(root, 'test', 'fake');
const scriptPath = join(root, 'powershell', 'containerHost.ps1');
const app = { name: "O'Brien; $(exit)", publisher: 'Contoso "A"', version: '1.0.0.0' };

const lines: string[] = [];
const log = { info: () => {}, warn: () => {}, error: () => {}, debug: (m: string) => void lines.push(m) };
const calls = () => lines.filter(l => l.includes('CALL ')).map(l => l.slice(l.indexOf('CALL ') + 5));
const kind = (k: string, message: RegExp) => (e: unknown) => e instanceof BcError && e.kind === k && message.test(e.message);

const make = (extra = {}) => new PowerShellHosts({ scriptPath, log, scriptArgs: ['-ModuleName', join(fake, 'FakeContainerHelper.psm1')], ...extra });

it('does not pass PSModulePath on', () => {
  assert.deepEqual(hostEnvironment({ PSMODULEPATH: 'x', psModulePath: 'y', Path: 'z' }), { Path: 'z' });
});

it('explains that containers need Windows', async () => {
  await assert.rejects(make({ platform: 'linux' }).run('e', 'list', {}), kind('notSupported', /need Windows/));
});

describe('container host', { skip: process.platform !== 'win32' }, () => {
  const originalPath = process.env.PATH;
  const hosts = make();
  const target = { container: 'bc', tenant: 'default' };

  before(() => {
    process.env.PATH = fake + delimiter + originalPath;
  });
  after(() => {
    hosts.dispose();
    process.env.PATH = originalPath;
  });

  it('lists apps with dependencies, telling none from unknown, despite module output', async () => {
    const r = await hosts.run<{ apps: Record<string, unknown>[] }>('e', 'list', target);
    assert.equal(r.apps.length, 3);
    assert.equal(r.apps[0].name, 'Caf\u00e9 App');
    assert.equal(r.apps[0].version, '1.2.3.4');
    assert.equal(r.apps[0].isInstalled, true);
    assert.equal(r.apps[0].dataVersion, '1.2.3.0');
    assert.deepEqual(r.apps[0].dependencies, [
      { id: '22222222-2222-2222-2222-222222222222', name: 'Base', publisher: 'Microsoft', minVersion: '29.0.0.0' },
    ]);
    assert.equal(r.apps[1].isInstalled, false);
    assert.deepEqual(r.apps[1].dependencies, []);
    assert.equal(r.apps[2].dependencies, null);
  });

  it('runs requests one at a time in one process', async () => {
    const starts = lines.filter(l => l.includes('starting')).length;
    const [a, b] = await Promise.all([hosts.run('e', 'ping', target), hosts.run('e', 'ping', target)]);
    assert.deepEqual(a, b);
    assert.equal((a as { version: string }).version, '29.0.1.0');
    assert.equal(lines.filter(l => l.includes('starting')).length, starts);
  });

  it('passes names as plain values and maps each operation', async () => {
    lines.length = 0;
    await hosts.run('e', 'install', { ...target, ...app, upgrade: false });
    await hosts.run('e', 'install', { ...target, ...app, upgrade: true });
    await hosts.run('e', 'uninstall', { ...target, ...app, deleteData: false });
    await hosts.run('e', 'uninstall', { ...target, ...app, deleteData: true });
    await hosts.run('e', 'unpublish', { ...target, ...app });
    await hosts.run('e', 'publish', { ...target, file: scriptPath });
    const c = calls().map(l => ({ op: l.split(' ')[0], args: JSON.parse(l.slice(l.indexOf(' ') + 1)) }));
    assert.deepEqual(c.map(x => x.op), ['Sync', 'Install', 'Sync', 'Upgrade', 'Uninstall', 'Uninstall', 'SyncClean', 'Unpublish', 'Publish']);
    assert.equal(c[1].args.appName, app.name);
    assert.equal(c[1].args.appPublisher, app.publisher);
    assert.equal(c[1].args.tenant, 'default');
    assert.deepEqual([c[4].args.deleteData, c[4].args.force], [false, false]);
    assert.deepEqual([c[5].args.deleteData, c[5].args.force], [true, false]);
    assert.deepEqual([c[8].args.exists, c[8].args.scope, c[8].args.upgrade], [true, 'Tenant', true]);
  });

  it('reports errors of the module and keeps working', async () => {
    await assert.rejects(
      hosts.run('e', 'uninstall', { ...target, name: 'Blocked', publisher: 'x', version: '1' }),
      kind('operationFailed', /Other apps depend on Blocked/),
    );
    await hosts.run('e', 'ping', target);
  });

  for (const [container, k, message] of [
    ['missing', 'notFound', /does not exist/],
    ['stopped', 'network', /not running \(state: exited\)/],
    ['other', 'notSupported', /not a Business Central container/],
    ['down', 'network', /Docker does not answer/],
    ['denied', 'permission', /docker-users/],
    ['--help', 'badRequest', /not a valid container name/],
  ] as const) {
    it(`explains a container that is: ${container}`, async () => {
      await assert.rejects(hosts.run('e', 'list', { container, tenant: 'default' }), kind(k, message));
    });
  }

  it('says when the module is not installed', async () => {
    const h = make({ scriptArgs: ['-ModuleName', 'NoSuchModule-bcem'] });
    await assert.rejects(h.run('e', 'ping', target), kind('notSupported', /Install-Module BcContainerHelper/));
    h.dispose();
  });

  it('ends a read that takes too long, and starts a new process for the next one', async () => {
    const h = make();
    await h.run('e', 'ping', target);
    await assert.rejects(h.run('e', 'list', { ...target, tenant: 'slow' }, { timeoutMs: 500 }), kind('timeout', /did not answer "list"/));
    await h.run('e', 'ping', target);
    h.dispose();
  });

  it('reports a process that ends unexpectedly', async () => {
    const h = make();
    await assert.rejects(h.run('e', 'list', { ...target, tenant: 'exit' }), kind('operationFailed', /ended unexpectedly \(exit code 3\)/));
    h.dispose();
  });

  it('cancels a read and ends when idle', async () => {
    const h = make({ idleMs: 50 });
    const abort = new AbortController();
    const p = h.run('e', 'list', { ...target, tenant: 'slow' }, { signal: abort.signal });
    setTimeout(() => abort.abort(), 200);
    await assert.rejects(p, kind('operationFailed', /Cancelled/));
    await h.run('e', 'ping', target);
    await new Promise(r => setTimeout(r, 200));
    const starts = lines.filter(l => l.includes('starting')).length;
    await h.run('e', 'ping', target);
    assert.equal(lines.filter(l => l.includes('starting')).length, starts + 1);
    h.dispose();
  });
});
