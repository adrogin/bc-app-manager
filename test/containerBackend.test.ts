import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, it } from 'node:test';
import { ContainerBackend } from '../src/backends/containerBackend';
import { ContainerEnvironmentConfig } from '../src/domain/types';
import { BcError } from '../src/errors';
import { parseContainers } from '../src/powershell/docker';
import { ContainerCommandRunner, HostCommand, RunOptions } from '../src/powershell/host';
import { app } from './fixtures';

const env: ContainerEnvironmentConfig = { id: 'e1', name: 'BC29', kind: 'container', containerName: 'bc29-dev' };

function backend(result: unknown, onRun?: (args: Record<string, unknown>) => void, timeout: number | undefined = 60_000) {
  const calls: { envId: string; command: HostCommand; args: Record<string, unknown>; options?: RunOptions }[] = [];
  const warnings: string[] = [];
  const runner: ContainerCommandRunner = {
    run: async (envId, command, args, options) => {
      calls.push({ envId, command, args, options });
      onRun?.(args);
      return result as never;
    },
  };
  const log = { info: () => {}, warn: (m: string) => void warnings.push(m), error: () => {}, debug: () => {} };
  return { calls, warnings, b: new ContainerBackend(runner, { log, readTimeoutMs: () => timeout }) };
}

describe('container backend', () => {
  it('maps apps; dependencies reported by the server count as resolved', async () => {
    const { b, warnings } = backend({
      apps: [
        { id: 'a', name: 'A', publisher: 'Contoso', version: '1.0.0.0', scope: 'Tenant', isInstalled: true, dataVersion: '1.0.0.0', dependencies: [{ id: 'b', name: 'B', publisher: 'Microsoft', minVersion: '2.0.0.0' }] },
        { id: 'b', name: 'B', publisher: 'Microsoft', version: '2.0.0.0', scope: 'Global', isInstalled: false, dataVersion: '1.9.0.0', dependencies: [] },
        { id: 'c', name: 'C', publisher: 'Contoso', version: '1.0.0.0', dependencies: null },
        { name: 'no id' },
      ],
    });
    const apps = await b.listApps(env);
    assert.deepEqual(apps.map(a => [a.id, a.state, a.scope, a.dependencySource, a.isMicrosoft, !!a.needsDataUpgrade]), [
      ['a', 'installed', 'tenant', 'server', false, false],
      ['b', 'publishedOnly', 'global', 'server', true, true],
      ['c', 'publishedOnly', 'global', 'unknown', false, false],
    ]);
    assert.equal(apps[0].dependencies[0].id, 'b');
    assert.equal(warnings.length, 1);
  });

  it('upgrades data only when the stored data is older than the version to install', async () => {
    const version = (dataVersion: string | undefined) => ({ id: 'a', name: 'A', publisher: 'Contoso', version: '1.2.0.0', isInstalled: false, dataVersion });
    for (const [data, expected] of [['1.1.0.0', true], ['1.2.0.0', false], ['1.10.0.0', false], ['', false], [undefined, false]] as const) {
      const [a] = await backend({ apps: [version(data)] }).b.listApps(env);
      assert.equal(!!a.needsDataUpgrade, expected, `data version ${data}`);
    }
  });

  it('rejects an unexpected answer', async () => {
    await assert.rejects(backend({}).b.listApps(env), (e: unknown) => e instanceof BcError && /Unexpected app list/.test(e.message));
  });

  it('limits reads but never operations that change the container', async () => {
    const { b, calls } = backend({ apps: [] });
    await b.listApps(env);
    await b.install(env, { ...app('x'), needsDataUpgrade: true });
    await b.uninstall(env, app('x'), { deleteData: true });
    assert.equal(calls[0].options?.timeoutMs, 180_000);
    assert.equal(calls[1].options, undefined);
    assert.equal(calls[2].options, undefined);
    assert.deepEqual(calls[1].args, { container: 'bc29-dev', tenant: 'default', name: 'X', publisher: 'Contoso', version: '1.0.0.0', upgrade: true });
    assert.equal(calls[2].args.deleteData, true);
  });

  it('publishes through a temporary file with a plain name and removes it', async () => {
    let file = '';
    const { b } = backend(undefined, args => {
      file = args.file as string;
      assert.deepEqual([...readFileSync(file)], [1, 2, 3]);
    });
    await b.publish(env, new Uint8Array([1, 2, 3]), 'Contoso_[My]*App_1.0.app');
    assert.equal(basename(file), 'Contoso__My__App_1.0.app');
    assert.equal(existsSync(file), false);
  });

  it('asks for a container name when it is missing or invalid', async () => {
    for (const containerName of [undefined, '-v', 'a b'] as string[]) {
      await assert.rejects(backend({ apps: [] }).b.listApps({ ...env, containerName }), /Set a valid containerName/);
    }
  });

  it('lists running containers first', () => {
    assert.deepEqual(parseContainers('bc16-dev|exited\r\nbc29-dev|running\r\nbc17-dev|exited\r\n'), [
      { name: 'bc29-dev', running: true },
      { name: 'bc16-dev', running: false },
      { name: 'bc17-dev', running: false },
    ]);
  });
});
