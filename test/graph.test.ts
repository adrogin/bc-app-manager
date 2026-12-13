import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/domain/dependencyGraph';
import { compareVersions } from '../src/domain/version';
import { app } from './fixtures';

describe('compareVersions', () => {
  it('compares numerically, part by part', () => {
    assert.equal(compareVersions('24.0.16410.0', '24.0.9999.0'), 1);
    assert.equal(compareVersions('1.0', '1.0.0.0'), 0);
    assert.equal(compareVersions('2.0.0.0', '10.0.0.0'), -1);
  });
});

describe('DependencyGraph', () => {
  // a -> b -> c (a depends on b, b depends on c)
  const chain = () => new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']]), app('b', '1.0.0.0', [['c', '1.0.0.0']]), app('c')]);

  it('finds transitive dependents and dependencies', () => {
    const g = chain();
    assert.deepEqual(g.dependentsOf('c@1.0.0.0', true).map(n => n.key).sort(), ['a@1.0.0.0', 'b@1.0.0.0']);
    assert.deepEqual(g.dependenciesOf('a@1.0.0.0', true).map(n => n.key).sort(), ['b@1.0.0.0', 'c@1.0.0.0']);
    assert.deepEqual(g.dependentsOf('c@1.0.0.0').map(n => n.key), ['b@1.0.0.0']);
  });

  it('orders dependencies first', () => {
    assert.deepEqual(chain().topologicalOrder(), ['c@1.0.0.0', 'b@1.0.0.0', 'a@1.0.0.0']);
  });

  it('resolves a dependency to the installed version when it satisfies the minimum', () => {
    const g = new DependencyGraph([
      app('a', '1.0.0.0', [['b', '1.0.0.0']]),
      app('b', '1.0.0.0', [], { state: 'installed' }),
      app('b', '2.0.0.0', [], { state: 'publishedOnly' }),
    ]);
    assert.equal(g.outgoingEdges('a@1.0.0.0')[0].to, 'b@1.0.0.0');
  });

  it('falls back to the highest satisfying published version', () => {
    const g = new DependencyGraph([
      app('a', '1.0.0.0', [['b', '2.0.0.0']], { state: 'publishedOnly' }),
      app('b', '1.0.0.0'),
      app('b', '2.0.0.0', [], { state: 'publishedOnly' }),
      app('b', '3.0.0.0', [], { state: 'publishedOnly' }),
    ]);
    assert.equal(g.outgoingEdges('a@1.0.0.0')[0].to, 'b@3.0.0.0');
  });

  it('creates a missing node for an unsatisfied dependency', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['x', '5.0.0.0']])]);
    const edge = g.outgoingEdges('a@1.0.0.0')[0];
    assert.equal(edge.to, 'x@missing');
    assert.equal(edge.satisfied, false);
    assert.equal(g.get('x@missing')!.missing, true);
  });

  it('matches app ids case-insensitively', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['B', '1.0.0.0']]), app('b')]);
    assert.equal(g.outgoingEdges('a@1.0.0.0')[0].to, 'b@1.0.0.0');
  });

  it('detects cycles and still returns every node in topological order', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']]), app('b', '1.0.0.0', [['a', '1.0.0.0']]), app('c')]);
    assert.deepEqual(g.cycles(), [['a@1.0.0.0', 'b@1.0.0.0']]);
    assert.equal(g.topologicalOrder().length, 3);
  });
});
