import { AppDependencyRef, AppInfo, appKey, isInstalledState } from './types';
import { compareVersions, satisfies } from './version';

export type NodeStyle = 'normal' | 'microsoft' | 'unresolved' | 'notInstalled' | 'missing';

export interface GraphNode {
  /** id@version, or id@missing for a dependency that is not published. */
  key: string;
  app: AppInfo;
  installed: boolean;
  /** True for a placeholder created from an unsatisfied dependency. */
  missing: boolean;
  style: NodeStyle;
}

export interface GraphEdge {
  /** Dependent app key. */
  from: string;
  /** Dependency app key. */
  to: string;
  minVersion: string;
  satisfied: boolean;
}

/**
 * Directed graph: an edge runs from a dependent app to the app it depends on.
 * Every published version is its own node, so unpublish analysis can tell versions apart.
 */
export class DependencyGraph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  private readonly outgoing = new Map<string, GraphEdge[]>();
  private readonly incoming = new Map<string, GraphEdge[]>();
  private readonly byId = new Map<string, GraphNode[]>();

  constructor(apps: AppInfo[]) {
    for (const app of apps) {
      const installed = isInstalledState(app.state);
      const node: GraphNode = {
        key: appKey(app),
        app,
        installed,
        missing: false,
        style: app.isMicrosoft
          ? 'microsoft'
          : app.dependencySource === 'unknown'
            ? 'unresolved'
            : installed
              ? 'normal'
              : 'notInstalled',
      };
      this.addNode(node);
    }
    for (const node of [...this.nodes.values()]) {
      for (const dep of node.app.dependencies) {
        const target = this.resolve(dep) ?? this.missingNode(dep);
        this.addEdge({
          from: node.key,
          to: target.key,
          minVersion: dep.minVersion,
          satisfied: !target.missing,
        });
      }
    }
  }

  get(key: string): GraphNode | undefined {
    return this.nodes.get(key);
  }

  /** All nodes (every version) of one app id. */
  versionsOf(appId: string): GraphNode[] {
    return this.byId.get(appId.toLowerCase()) ?? [];
  }

  /** The installed node of an app id, if any. */
  installedOf(appId: string): GraphNode | undefined {
    return this.versionsOf(appId).find(n => n.installed);
  }

  outgoingEdges(key: string): GraphEdge[] {
    return this.outgoing.get(key) ?? [];
  }

  incomingEdges(key: string): GraphEdge[] {
    return this.incoming.get(key) ?? [];
  }

  dependenciesOf(key: string, transitive = false): GraphNode[] {
    return this.walk(key, transitive, k => this.outgoingEdges(k).map(e => e.to));
  }

  dependentsOf(key: string, transitive = false, filter?: (n: GraphNode) => boolean): GraphNode[] {
    return this.walk(key, transitive, k => this.incomingEdges(k).map(e => e.from), filter);
  }

  /**
   * Topological order with dependencies first. Restricted to `subset` when given.
   * Nodes caught in a cycle are appended at the end in key order.
   */
  topologicalOrder(subset?: Iterable<string>): string[] {
    const keys = new Set(subset ?? this.nodes.keys());
    const indegree = new Map<string, number>();
    for (const k of keys) {
      indegree.set(k, this.outgoingEdges(k).filter(e => keys.has(e.to)).length);
    }
    const ready = [...keys].filter(k => indegree.get(k) === 0).sort();
    const order: string[] = [];
    while (ready.length > 0) {
      const k = ready.shift()!;
      order.push(k);
      const next: string[] = [];
      for (const e of this.incomingEdges(k)) {
        if (!keys.has(e.from)) {
          continue;
        }
        const d = indegree.get(e.from)! - 1;
        indegree.set(e.from, d);
        if (d === 0) {
          next.push(e.from);
        }
      }
      ready.push(...next.sort());
    }
    if (order.length < keys.size) {
      const placed = new Set(order);
      order.push(...[...keys].filter(k => !placed.has(k)).sort());
    }
    return order;
  }

  /** Strongly connected components with more than one node, or a self-loop. */
  cycles(): string[][] {
    let index = 0;
    const idx = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const result: string[][] = [];

    const strong = (v: string): void => {
      idx.set(v, index);
      low.set(v, index);
      index++;
      stack.push(v);
      onStack.add(v);
      for (const e of this.outgoingEdges(v)) {
        if (!idx.has(e.to)) {
          strong(e.to);
          low.set(v, Math.min(low.get(v)!, low.get(e.to)!));
        } else if (onStack.has(e.to)) {
          low.set(v, Math.min(low.get(v)!, idx.get(e.to)!));
        }
      }
      if (low.get(v) === idx.get(v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1 || this.outgoingEdges(v).some(e => e.to === v)) {
          result.push(comp.sort());
        }
      }
    };

    for (const k of this.nodes.keys()) {
      if (!idx.has(k)) {
        strong(k);
      }
    }
    return result;
  }

  /** Installed version first, otherwise the highest published version that satisfies the constraint. */
  private resolve(dep: AppDependencyRef): GraphNode | undefined {
    const candidates = this.versionsOf(dep.id).filter(n => !n.missing && satisfies(n.app.version, dep.minVersion));
    const installed = candidates.find(n => n.installed);
    if (installed) {
      return installed;
    }
    return candidates.sort((a, b) => compareVersions(b.app.version, a.app.version))[0];
  }

  private missingNode(dep: AppDependencyRef): GraphNode {
    const key = `${dep.id.toLowerCase()}@missing`;
    const existing = this.nodes.get(key);
    if (existing) {
      return existing;
    }
    const node: GraphNode = {
      key,
      app: {
        id: dep.id,
        name: dep.name,
        publisher: dep.publisher,
        version: `>= ${dep.minVersion}`,
        state: 'publishedOnly',
        scope: 'global',
        isMicrosoft: dep.publisher.toLowerCase() === 'microsoft',
        dependencies: [],
        dependencySource: 'unknown',
      },
      installed: false,
      missing: true,
      style: 'missing',
    };
    this.addNode(node);
    return node;
  }

  private addNode(node: GraphNode): void {
    this.nodes.set(node.key, node);
    const id = node.app.id.toLowerCase();
    const list = this.byId.get(id) ?? [];
    list.push(node);
    this.byId.set(id, list);
  }

  private addEdge(edge: GraphEdge): void {
    this.edges.push(edge);
    (this.outgoing.get(edge.from) ?? this.outgoing.set(edge.from, []).get(edge.from)!).push(edge);
    (this.incoming.get(edge.to) ?? this.incoming.set(edge.to, []).get(edge.to)!).push(edge);
  }

  private walk(
    start: string,
    transitive: boolean,
    next: (k: string) => string[],
    filter?: (n: GraphNode) => boolean,
  ): GraphNode[] {
    const seen = new Set<string>([start]);
    const out: GraphNode[] = [];
    const queue = [start];
    while (queue.length > 0) {
      const k = queue.shift()!;
      for (const n of next(k)) {
        if (seen.has(n)) {
          continue;
        }
        seen.add(n);
        const node = this.nodes.get(n);
        if (!node || (filter && !filter(node))) {
          continue;
        }
        out.push(node);
        if (transitive) {
          queue.push(n);
        }
      }
    }
    return out;
  }
}
