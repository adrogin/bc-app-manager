import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DependencyGraph } from '../src/domain/dependencyGraph';
import { groupByPublisher } from '../src/domain/publisherGroups';
import { app } from './fixtures';

describe('groupByPublisher', () => {
  it('groups every publisher, case-insensitively; others alphabetically, no publisher next, Microsoft last', () => {
    const g = new DependencyGraph([
      app('base', '26.0.0.0', [], { publisher: 'Microsoft' }),
      app('zeta', '1.0.0.0', [], { publisher: 'fabrikam' }),
      app('alpha', '1.0.0.0', [], { publisher: 'Fabrikam' }),
      app('orphan', '1.0.0.0', [], { publisher: '' }),
      app('tool', '1.0.0.0', [], { publisher: 'Contoso' }),
    ]);
    const groups = groupByPublisher([...g.nodes.values()]);
    assert.deepEqual(
      groups.map(x => [x.publisher, x.isMicrosoft, x.nodes.map(n => n.app.id)]),
      [
        ['Contoso', false, ['tool']],
        ['fabrikam', false, ['alpha', 'zeta']],
        ['', false, ['orphan']],
        ['Microsoft', true, ['base']],
      ],
    );
  });

  it('keeps several versions of one app in version order', () => {
    const g = new DependencyGraph([app('a', '1.10.0.0'), app('a', '1.9.0.0')]);
    assert.deepEqual(groupByPublisher([...g.nodes.values()])[0].nodes.map(n => n.app.version), ['1.9.0.0', '1.10.0.0']);
  });
});
