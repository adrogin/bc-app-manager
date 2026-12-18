import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_SETTINGS, planInit, SAMPLE_TAG, sampleEnvironment } from '../src/services/defaultConfig';

// Compiled to out/test, so package.json is two levels up.
const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const props: Record<string, { default?: unknown; items?: { required?: string[] } }> = pkg.contributes.configuration.properties;

let n = 0;
const ids = () => `id-${++n}`;

describe('default configuration', () => {
  it('only writes settings the extension declares, at their declared defaults', () => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      const decl = props[`bcExtMgr.${key}`];
      assert.ok(decl, `bcExtMgr.${key} is not a contributed setting`);
      assert.deepEqual(value, decl.default, `bcExtMgr.${key} default differs from package.json`);
    }
  });

  for (const kind of ['saas', 'onprem', 'container'] as const) {
    it(`the ${kind} sample has the required fields and the sample tag`, () => {
      const required = props['bcExtMgr.environments'].items?.required ?? [];
      const e = sampleEnvironment(kind, ids);
      assert.equal(e.kind, kind);
      for (const r of required) {
        assert.ok((e as unknown as Record<string, unknown>)[r] !== undefined, `${e.name} lacks ${r}`);
      }
      assert.deepEqual(e.tags, [SAMPLE_TAG]);
    });
  }

  it('adds one environment of the chosen kind and all defaults into an empty scope', () => {
    const plan = planInit('onprem', undefined, () => false, ids);
    assert.deepEqual(plan.environments, [plan.added]);
    assert.equal(plan.added.kind, 'onprem');
    assert.deepEqual(Object.keys(plan.settings).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  });

  it('appends to existing environments without changing them or set settings', () => {
    const existing = [sampleEnvironment('saas', ids)];
    const plan = planInit('saas', existing, k => k === 'dryRun', ids);
    assert.equal(plan.environments.length, 2);
    assert.equal(plan.environments[0], existing[0]);
    assert.equal(plan.environments[1], plan.added);
    assert.notEqual(plan.added.id, existing[0].id);
    assert.ok(!('dryRun' in plan.settings));
    assert.ok('protectedApps' in plan.settings);
  });

  it('numbers repeated sample names', () => {
    const first = planInit('onprem', undefined, () => true, ids);
    const second = planInit('onprem', first.environments, () => true, ids);
    const third = planInit('onprem', second.environments, () => true, ids);
    assert.deepEqual(third.environments.map(e => e.name), [
      'OnPrem server (edit me)',
      'OnPrem server 2 (edit me)',
      'OnPrem server 3 (edit me)',
    ]);
  });
});
