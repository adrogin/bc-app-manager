import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/domain/dependencyGraph';
import { planInstall, planPublish, planUninstall, planUnpublish } from '../src/domain/planner';
import { BcOperation } from '../src/domain/types';
import { ALL_CAPS, app } from './fixtures';

const steps = (p: { steps: { action: string; key: string }[] }) => p.steps.map(s => `${s.action} ${s.key}`);

describe('planUninstall', () => {
  // a -> b -> c, plus an unrelated d
  const chain = () =>
    new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']]), app('b', '1.0.0.0', [['c', '1.0.0.0']]), app('c'), app('d')]);

  it('removes transitive dependents first and the target last', () => {
    const plan = planUninstall('env', chain(), 'c@1.0.0.0', { capabilities: ALL_CAPS });
    assert.deepEqual(steps(plan), ['uninstall a@1.0.0.0', 'uninstall b@1.0.0.0', 'uninstall c@1.0.0.0']);
    assert.deepEqual(plan.impactedKeys.sort(), ['a@1.0.0.0', 'b@1.0.0.0']);
    assert.equal(plan.needsImpactReview, true);
    assert.equal(plan.blockers.length, 0);
  });

  it('needs only a single confirmation for an app without dependents', () => {
    const plan = planUninstall('env', chain(), 'a@1.0.0.0', { capabilities: ALL_CAPS });
    assert.deepEqual(steps(plan), ['uninstall a@1.0.0.0']);
    assert.equal(plan.needsImpactReview, false);
  });

  it('orders a diamond so every dependent goes before what it needs', () => {
    // d -> b, d -> c, b -> a, c -> a
    const g = new DependencyGraph([
      app('a'),
      app('b', '1.0.0.0', [['a', '1.0.0.0']]),
      app('c', '1.0.0.0', [['a', '1.0.0.0']]),
      app('d', '1.0.0.0', [['b', '1.0.0.0'], ['c', '1.0.0.0']]),
    ]);
    const order = planUninstall('env', g, 'a@1.0.0.0', { capabilities: ALL_CAPS }).steps.map(s => s.app.id);
    assert.equal(order[0], 'd');
    assert.equal(order[3], 'a');
    assert.deepEqual(order.slice(1, 3).sort(), ['b', 'c']);
  });

  it('ignores dependents that are published but not installed', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']], { state: 'publishedOnly' }), app('b')]);
    assert.deepEqual(steps(planUninstall('env', g, 'b@1.0.0.0', { capabilities: ALL_CAPS })), ['uninstall b@1.0.0.0']);
  });

  it('marks data deletion on every step and requires review', () => {
    const plan = planUninstall('env', chain(), 'b@1.0.0.0', { capabilities: ALL_CAPS, deleteData: true });
    assert.ok(plan.steps.every(s => s.deleteData));
    assert.equal(plan.needsImpactReview, true);
  });

  it('blocks removal of protected apps, by publisher or id', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']], { publisher: 'Fabrikam' }), app('b')]);
    const plan = planUninstall('env', g, 'b@1.0.0.0', { capabilities: ALL_CAPS, protectedApps: ['fabrikam'] });
    assert.equal(plan.blockers.length, 1);
    assert.match(plan.blockers[0].message, /protected/);
  });

  it('allows removing Microsoft apps, with their dependents', () => {
    const g = new DependencyGraph([
      app('base', '24.0.0.0', [], { publisher: 'Microsoft' }),
      app('ext', '24.0.0.0', [['base', '24.0.0.0']], { publisher: 'Microsoft' }),
    ]);
    const plan = planUninstall('env', g, 'base@24.0.0.0', { capabilities: ALL_CAPS });
    assert.equal(plan.blockers.length, 0);
    assert.deepEqual(steps(plan), ['uninstall ext@24.0.0.0', 'uninstall base@24.0.0.0']);
  });

  it('protects all Microsoft apps when "Microsoft" is in protectedApps', () => {
    const g = new DependencyGraph([app('base', '24.0.0.0', [], { publisher: 'Microsoft' })]);
    const plan = planUninstall('env', g, 'base@24.0.0.0', { capabilities: ALL_CAPS, protectedApps: ['Microsoft'] });
    assert.match(plan.blockers[0].message, /protected/);
  });

  it('warns when Microsoft apps have unknown dependencies', () => {
    const g = new DependencyGraph([app('a'), app('base', '24.0.0.0', [], { publisher: 'Microsoft', unknownDeps: true })]);
    const plan = planUninstall('env', g, 'a@1.0.0.0', { capabilities: ALL_CAPS });
    assert.match(plan.warnings.map(w => w.message).join(' '), /Dependencies of 1 app\(s\) are unknown \(BASE\)/);
  });

  it('blocks on read-only environments and missing capabilities', () => {
    const readOnly = planUninstall('env', chain(), 'a@1.0.0.0', { capabilities: ALL_CAPS, readOnly: true });
    assert.match(readOnly.blockers[0].message, /read-only/);
    const noCap = planUninstall('env', chain(), 'a@1.0.0.0', { capabilities: new Set<BcOperation>(['listApps']) });
    assert.match(noCap.blockers[0].message, /does not support/);
  });

  it('merges dependents reported by Business Central that the graph missed', () => {
    const plan = planUninstall('env', chain(), 'c@1.0.0.0', { capabilities: ALL_CAPS, extraDependentIds: ['d'] });
    assert.ok(steps(plan).includes('uninstall d@1.0.0.0'));
    assert.equal(steps(plan).at(-1), 'uninstall c@1.0.0.0');
    assert.ok(plan.warnings.some(w => /reported as a dependent/.test(w.message)));
  });

  it('warns when some apps have unknown dependencies', () => {
    const g = new DependencyGraph([app('a'), app('x', '1.0.0.0', [], { unknownDeps: true })]);
    const plan = planUninstall('env', g, 'a@1.0.0.0', { capabilities: ALL_CAPS });
    assert.ok(plan.warnings.some(w => /unknown/.test(w.message)));
    assert.equal(plan.needsImpactReview, true);
  });
});

describe('planUnpublish', () => {
  it('unpublishes only the target when another version satisfies dependents', () => {
    const g = new DependencyGraph([
      app('x', '1.0.0.0', [], { state: 'publishedOnly' }),
      app('x', '2.0.0.0'),
      app('y', '1.0.0.0', [['x', '1.0.0.0']], { state: 'publishedOnly' }),
    ]);
    assert.deepEqual(steps(planUnpublish('env', g, 'x@1.0.0.0', { capabilities: ALL_CAPS })), ['unpublish x@1.0.0.0']);
  });

  it('uninstalls, then unpublishes dependents that only the target satisfies', () => {
    const g = new DependencyGraph([
      app('x', '1.0.0.0', [], { state: 'publishedOnly' }),
      app('x', '2.0.0.0'),
      app('z', '1.0.0.0', [['x', '2.0.0.0']]),
    ]);
    const plan = planUnpublish('env', g, 'x@2.0.0.0', { capabilities: ALL_CAPS });
    assert.deepEqual(steps(plan), [
      'uninstall z@1.0.0.0',
      'uninstall x@2.0.0.0',
      'unpublish z@1.0.0.0',
      'unpublish x@2.0.0.0',
    ]);
  });

  it('is blocked when the backend cannot unpublish', () => {
    const g = new DependencyGraph([app('x', '1.0.0.0', [], { state: 'publishedOnly' })]);
    const caps = new Set<BcOperation>(['listApps', 'uninstall']);
    assert.match(planUnpublish('env', g, 'x@1.0.0.0', { capabilities: caps }).blockers[0].message, /unpublish/);
  });
});

describe('planInstall', () => {
  it('installs needed dependencies first', () => {
    const g = new DependencyGraph([
      app('p', '1.0.0.0', [['q', '1.0.0.0']], { state: 'publishedOnly' }),
      app('q', '1.0.0.0', [['r', '1.0.0.0']], { state: 'publishedOnly' }),
      app('r'),
    ]);
    assert.deepEqual(steps(planInstall('env', g, 'p@1.0.0.0', { capabilities: ALL_CAPS })), [
      'install q@1.0.0.0',
      'install p@1.0.0.0',
    ]);
  });

  it('is blocked by a dependency that is not published', () => {
    const g = new DependencyGraph([app('p', '1.0.0.0', [['q', '9.0.0.0']], { state: 'publishedOnly' })]);
    assert.match(planInstall('env', g, 'p@1.0.0.0', { capabilities: ALL_CAPS }).blockers[0].message, /not published/);
  });
});

describe('planPublish', () => {
  const file = app('new', '1.0.0.0', [['lib', '2.0.0.0']], { state: 'publishedOnly' });

  it('blocks when a dependency is not in the environment', () => {
    const g = new DependencyGraph([app('lib', '1.0.0.0')]);
    assert.equal(planPublish('env', g, file, { capabilities: ALL_CAPS }).blockers.length, 1);
  });

  it('only warns when the backend cannot see published-only apps', () => {
    const g = new DependencyGraph([]);
    const plan = planPublish('env', g, file, { capabilities: ALL_CAPS, onlyInstalledVisible: true });
    assert.equal(plan.blockers.length, 0);
    assert.equal(plan.warnings.length, 1);
  });

  it('passes when the dependency is satisfied', () => {
    const g = new DependencyGraph([app('lib', '2.1.0.0')]);
    const plan = planPublish('env', g, file, { capabilities: ALL_CAPS });
    assert.equal(plan.blockers.length, 0);
    assert.deepEqual(steps(plan), ['publish new@1.0.0.0']);
  });
});
