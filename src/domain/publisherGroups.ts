import { GraphNode } from './dependencyGraph';

export interface PublisherGroup {
  /** Publisher as written by the first app of the group; '' when the apps have none. */
  publisher: string;
  isMicrosoft: boolean;
  /** Sorted by name, then version. */
  nodes: GraphNode[];
}

/**
 * Groups apps by publisher, ignoring case. Order: publishers alphabetically, then apps without a
 * publisher, then Microsoft last (it is usually the largest group and the least interesting).
 */
export function groupByPublisher(nodes: GraphNode[]): PublisherGroup[] {
  const groups = new Map<string, PublisherGroup>();
  for (const n of nodes) {
    const key = n.app.publisher.trim().toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { publisher: n.app.publisher.trim(), isMicrosoft: key === 'microsoft', nodes: [] };
      groups.set(key, g);
    }
    g.nodes.push(n);
  }
  const rank = (g: PublisherGroup) => (g.isMicrosoft ? 2 : g.publisher ? 0 : 1);
  const list = [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || a.publisher.localeCompare(b.publisher, undefined, { sensitivity: 'base' }),
  );
  for (const g of list) {
    g.nodes.sort(
      (a, b) =>
        a.app.name.localeCompare(b.app.name, undefined, { sensitivity: 'base' }) ||
        a.app.version.localeCompare(b.app.version, undefined, { numeric: true }),
    );
  }
  return list;
}
