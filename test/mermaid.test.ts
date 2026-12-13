import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/domain/dependencyGraph';
import { buildMermaid, esc } from '../src/graph/mermaidLayout';
import { app } from './fixtures';

describe('buildMermaid', () => {
  const graph = () =>
    new DependencyGraph([
      app('a', '1.0.0.0', [['b', '1.0.0.0'], ['sys', '24.0.0.0'], ['base', '24.0.0.0']]),
      app('b', '1.0.0.0', [['sys', '24.0.0.0']]),
      app('sys', '24.0.0.0', [], { publisher: 'Microsoft' }),
      app('base', '24.0.0.0', [['sys', '24.0.0.0']], { publisher: 'Microsoft' }),
    ]);

  it('collapses Microsoft apps into one node and deduplicates edges into it', () => {
    const r = buildMermaid(graph(), { hideMicrosoftApps: true });
    assert.ok(r.text.startsWith('flowchart LR'));
    assert.match(r.text, /ms\["Microsoft platform<br\/><small>2 apps<\/small>"\]/);
    const aId = Object.entries(r.nodes).find(([, n]) => n.key === 'a@1.0.0.0')![0];
    const edgesFromA = r.text.split('\n').filter(l => l.trim().startsWith(`${aId} -->`));
    assert.equal(edgesFromA.filter(l => l.endsWith(' ms')).length, 1);
    assert.ok(!r.text.includes('ms --> ms'));
  });

  it('shows Microsoft apps individually when not hidden', () => {
    const r = buildMermaid(graph(), { hideMicrosoftApps: false });
    assert.equal(Object.keys(r.nodes).length, 4);
    assert.ok(!('ms' in r.nodes));
  });

  it('applies highlight classes after base styles', () => {
    const r = buildMermaid(graph(), {
      hideMicrosoftApps: true,
      highlights: new Map([
        ['a@1.0.0.0', 'impacted'],
        ['b@1.0.0.0', 'target'],
      ]),
    });
    const lines = r.text.split('\n');
    const impacted = lines.findIndex(l => /class .* impacted$/.test(l));
    const normal = lines.findIndex(l => /class .* normal$/.test(l));
    assert.ok(impacted > normal && normal > 0);
  });

  it('limits the view around a focused app', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['b', '1.0.0.0']]), app('b', '1.0.0.0', [['c', '1.0.0.0']]), app('c'), app('z')]);
    const r = buildMermaid(g, { hideMicrosoftApps: true, focusKey: 'a@1.0.0.0', depth: 1 });
    assert.deepEqual(Object.values(r.nodes).map(n => n.key).sort(), ['a@1.0.0.0', 'b@1.0.0.0']);
  });

  it('draws unsatisfied dependencies as dotted edges', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['x', '2.0.0.0']])]);
    assert.match(buildMermaid(g, { hideMicrosoftApps: true }).text, /-\.->\|"needs 2\.0\.0\.0"\|/);
  });

  it('escapes label text', () => {
    assert.equal(esc('A "B" <C> & D'), 'A #quot;B#quot; #lt;C#gt; #amp; D');
  });
});
