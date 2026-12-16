import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/domain/dependencyGraph';
import { buildMermaid, esc, wrapLabel } from '../src/graph/mermaidLayout';
import { app } from './fixtures';

describe('buildMermaid', () => {
  const graph = () =>
    new DependencyGraph([
      app('a', '1.0.0.0', [['b', '1.0.0.0'], ['sys', '24.0.0.0'], ['base', '24.0.0.0']]),
      app('b', '1.0.0.0', [['sys', '24.0.0.0']]),
      app('sys', '24.0.0.0', [], { publisher: 'Microsoft' }),
      app('base', '24.0.0.0', [['sys', '24.0.0.0']], { publisher: 'Microsoft' }),
    ]);

  const idOf = (r: { nodes: Record<string, { key: string }> }, key: string) => Object.entries(r.nodes).find(([, n]) => n.key === key)?.[0];

  it('shows every app individually by default', () => {
    const r = buildMermaid(graph(), {});
    assert.ok(r.text.startsWith('flowchart LR'));
    assert.equal(Object.keys(r.nodes).length, 4);
    assert.ok(Object.values(r.nodes).every(n => n.collapsedCount === undefined));
  });

  it('collapses any publisher into one node, deduplicating edges into it', () => {
    const r = buildMermaid(graph(), { collapsedPublishers: new Set(['microsoft']) });
    const c = idOf(r, 'publisher:microsoft')!;
    assert.equal(r.nodes[c].collapsedCount, 2);
    assert.match(r.text, new RegExp(`${c}\\["Microsoft<br/><small>2 apps</small>"\\]`));
    const edgesFromA = r.text.split('\n').filter(l => l.trim().startsWith(`${idOf(r, 'a@1.0.0.0')} -->`));
    assert.equal(edgesFromA.filter(l => l.endsWith(` ${c}`)).length, 1);
    assert.ok(!r.text.includes(`${c} --> ${c}`));
    assert.match(r.text, new RegExp(`class ${c} collapsed`));

    const own = buildMermaid(graph(), { collapsedPublishers: new Set(['contoso']) });
    assert.equal(own.nodes[idOf(own, 'publisher:contoso')!].collapsedCount, 2);
    assert.ok(idOf(own, 'sys@24.0.0.0'));
  });

  it('keeps the focused and highlighted apps of a collapsed publisher visible', () => {
    const r = buildMermaid(graph(), {
      collapsedPublishers: new Set(['microsoft']),
      highlights: new Map([['base@24.0.0.0', 'target']]),
    });
    assert.ok(idOf(r, 'base@24.0.0.0'));
    assert.equal(r.nodes[idOf(r, 'publisher:microsoft')!].collapsedCount, 1);
  });

  it('applies highlight classes after base styles', () => {
    const r = buildMermaid(graph(), {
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
    const r = buildMermaid(g, { focusKey: 'a@1.0.0.0', depth: 1 });
    assert.deepEqual(Object.values(r.nodes).map(n => n.key).sort(), ['a@1.0.0.0', 'b@1.0.0.0']);
  });

  it('draws unsatisfied dependencies as dotted edges', () => {
    const g = new DependencyGraph([app('a', '1.0.0.0', [['x', '2.0.0.0']])]);
    assert.match(buildMermaid(g, {}).text, /-\.->\|"needs 2\.0\.0\.0"\|/);
  });

  it('styles by install state for every publisher, and marks unknown dependencies separately', () => {
    const g = new DependencyGraph([
      app('ms1', '1.0.0.0', [], { publisher: 'Microsoft' }),
      app('ms2', '1.0.0.0', [], { publisher: 'Microsoft', state: 'publishedOnly' }),
      app('own', '1.0.0.0', [], { state: 'publishedOnly', unknownDeps: true }),
    ]);
    const r = buildMermaid(g, {});
    const idOf = (key: string) => Object.entries(r.nodes).find(([, n]) => n.key === key)![0];
    const classesOf = (id: string) =>
      r.text.split('\n').filter(l => /^\s*class /.test(l) && l.trim().split(' ')[1].split(',').includes(id)).map(l => l.trim().split(' ')[2]);
    assert.deepEqual(classesOf(idOf('ms1@1.0.0.0')), ['normal']);
    assert.deepEqual(classesOf(idOf('ms2@1.0.0.0')), ['notInstalled']);
    assert.deepEqual(classesOf(idOf('own@1.0.0.0')), ['notInstalled', 'unresolved']);
    assert.doesNotMatch(r.text, /classDef/);
  });

  it('wraps long names at spaces, then after separators, then anywhere', () => {
    assert.deepEqual(wrapLabel('Base Application'), ['Base Application']);
    assert.deepEqual(wrapLabel('Quality Management Contoso Coffee Demo Dataset'), ['Quality Management', 'Contoso Coffee Demo', 'Dataset']);
    assert.deepEqual(wrapLabel('Contoso_Extension_With_A_Very_Long_Name'), ['Contoso_Extension_With_', 'A_Very_Long_Name']);
    assert.deepEqual(wrapLabel('Abcdefghijklmnopqrstuvwxyz0123456789', 24), ['Abcdefghijklmnopqrstuvwx', 'yz0123456789']);
    assert.deepEqual(wrapLabel('Short Abcdefghijklmnopqrstuvwxyz0123456789'), ['Short', 'Abcdefghijklmnopqrstuvwx', 'yz0123456789']);
    for (const l of wrapLabel('Quality Management Contoso Coffee Demo Dataset')) {
      assert.ok(l.length <= 24);
    }
  });

  it('puts wrapped lines into the label, escaped', () => {
    const g = new DependencyGraph([Object.assign(app('qm'), { name: 'Quality Management & Contoso Coffee Demo Dataset' })]);
    assert.match(buildMermaid(g, {}).text, /\["Quality Management #amp;<br\/>Contoso Coffee Demo<br\/>Dataset<br\/><small>1\.0\.0\.0<\/small>"\]/);
  });

  it('escapes label text', () => {
    assert.equal(esc('A "B" <C> & D'), 'A #quot;B#quot; #lt;C#gt; #amp; D');
  });
});
