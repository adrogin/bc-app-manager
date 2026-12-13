import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BcError, RefreshError, refreshEach } from '../src/errors';

const envs = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
  { id: 'c', name: 'Gamma' },
  { id: 'd', name: 'Delta' },
];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('refreshEach', () => {
  it('resolves when every environment refreshes', async () => {
    const done: string[] = [];
    await refreshEach(envs, async e => {
      done.push(e.id);
    });
    assert.deepEqual(done, ['a', 'b', 'c', 'd']);
  });

  it('refreshes every environment even when the first fails, then throws all failures', async () => {
    const done: string[] = [];
    const err = await refreshEach(envs, async e => {
      if (e.id === 'a') {
        throw new BcError('network', 'unreachable');
      }
      // Gamma fails after Delta has finished: failures are still reported in configuration order.
      await sleep(e.id === 'c' ? 20 : 1);
      if (e.id === 'c') {
        throw new BcError('auth', 'bad password');
      }
      done.push(e.id);
    }).then(
      () => assert.fail('should throw'),
      (x: unknown) => x,
    );
    assert.deepEqual(done.sort(), ['b', 'd']);
    assert.ok(err instanceof RefreshError);
    assert.equal(err.total, 4);
    assert.deepEqual(err.failures.map(f => f.environmentName), ['Alpha', 'Gamma']);
    assert.equal(err.message, '2 of 4 environment(s) could not be refreshed: Alpha: unreachable; Gamma: bad password');
  });

  it('collects synchronous throws as failures too', async () => {
    const done: string[] = [];
    await assert.rejects(
      refreshEach(envs, e => {
        if (e.id === 'b') {
          throw new Error('no backend');
        }
        done.push(e.id);
        return Promise.resolve();
      }),
      (e: RefreshError) => e.failures.length === 1 && e.failures[0].environmentId === 'b',
    );
    assert.deepEqual(done, ['a', 'c', 'd']);
  });

  it('does nothing for an empty setup', async () => {
    await refreshEach([], async () => assert.fail('not called'));
  });
});
