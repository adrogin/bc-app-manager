import { DependencyGraph, GraphNode } from '../domain/dependencyGraph';
import { IGraphLayoutEngine, LayoutNodeInfo, LayoutOptions, MermaidLayoutResult, publisherKey } from './layout';

/**
 * Node classes, in increasing precedence: state (normal, notInstalled, missing), then unresolved, then a
 * highlight (impacted, target, selected). No classDef: the canvas colours them from the VS Code theme
 * (media/graph.css); Mermaid keeps the class names on the nodes.
 */

/** Emits a Mermaid `flowchart LR`; Mermaid itself does the layout and rendering in the canvas. */
export class MermaidLayoutEngine implements IGraphLayoutEngine {
  readonly id = 'mermaid';
  readonly outputKind = 'mermaid' as const;

  async layout(graph: DependencyGraph, opts: LayoutOptions): Promise<MermaidLayoutResult> {
    return buildMermaid(graph, opts);
  }
}

export function buildMermaid(graph: DependencyGraph, opts: LayoutOptions): MermaidLayoutResult {
  const visible = visibleKeys(graph, opts);
  const collapsed = opts.collapsedPublishers ?? new Set<string>();
  // Missing dependencies, the focus and highlighted apps are never folded away.
  const collapse = (n: GraphNode): boolean =>
    !n.missing && collapsed.has(n.app.publisher.trim().toLowerCase()) && n.key !== opts.focusKey && !opts.highlights?.has(n.key);

  // Assign stable Mermaid ids in key order; a collapsed publisher's apps share one node.
  const idOf = new Map<string, string>();
  const nodes: Record<string, LayoutNodeInfo> = {};
  const sorted = [...visible].sort((a, b) => {
    const na = graph.get(a)!.app;
    const nb = graph.get(b)!.app;
    return na.publisher.localeCompare(nb.publisher) || na.name.localeCompare(nb.name) || a.localeCompare(b);
  });
  let counter = 0;
  const collapsedIds = new Map<string, string>();
  for (const k of sorted) {
    const n = graph.get(k)!;
    if (collapse(n)) {
      const pk = publisherKey(n.app.publisher);
      let id = collapsedIds.get(pk);
      if (!id) {
        id = `c${collapsedIds.size + 1}`;
        collapsedIds.set(pk, id);
        nodes[id] = { key: pk, name: n.app.publisher.trim(), version: '', publisher: n.app.publisher.trim(), installed: true, collapsedCount: 0 };
      }
      nodes[id].collapsedCount!++;
      idOf.set(k, id);
      continue;
    }
    const id = `n${++counter}`;
    idOf.set(k, id);
    nodes[id] = { key: k, name: n.app.name, version: n.app.version, publisher: n.app.publisher, installed: n.installed };
  }

  const lines: string[] = [];
  if (opts.title) {
    lines.push('---', `title: ${opts.title.replace(/[\r\n]/g, ' ')}`, '---');
  }
  lines.push('flowchart LR');

  // Nodes, optionally clustered by publisher.
  const byPublisher = new Map<string, string[]>();
  for (const [id, info] of Object.entries(nodes)) {
    const list = byPublisher.get(info.publisher) ?? [];
    list.push(id);
    byPublisher.set(info.publisher, list);
  }
  let p = 0;
  for (const [publisher, ids] of byPublisher) {
    // A publisher shown only as its collapsed node needs no cluster around it.
    const onlyCollapsed = ids.length === 1 && nodes[ids[0]].collapsedCount !== undefined;
    const cluster = opts.clusterByPublisher !== false && byPublisher.size > 1 && !onlyCollapsed;
    if (cluster) {
      lines.push(`  subgraph p${++p}["${esc(publisher || 'Unknown publisher')}"]`);
    }
    for (const id of ids) {
      const info = nodes[id];
      const sub = info.collapsedCount !== undefined ? `${info.collapsedCount} app${info.collapsedCount === 1 ? '' : 's'}` : info.version;
      const name = info.collapsedCount !== undefined ? info.name || 'Unknown publisher' : info.name;
      lines.push(`${cluster ? '    ' : '  '}${id}["${wrapLabel(name).map(esc).join('<br/>')}<br/><small>${esc(sub)}</small>"]`);
    }
    if (cluster) {
      lines.push('  end');
    }
  }

  // Edges: dependent --> dependency; deduplicated after collapsing.
  const seen = new Set<string>();
  for (const e of graph.edges) {
    const from = idOf.get(e.from);
    const to = idOf.get(e.to);
    if (!from || !to || from === to) {
      continue;
    }
    const sig = `${from}>${to}>${e.satisfied}`;
    if (seen.has(sig)) {
      continue;
    }
    seen.add(sig);
    lines.push(e.satisfied ? `  ${from} --> ${to}` : `  ${from} -.->|"needs ${esc(e.minVersion)}"| ${to}`);
  }

  // Classes: state first, unknown dependencies next, highlight last (the canvas CSS gives later ones precedence).
  const groups = new Map<string, string[]>();
  const add = (cls: string, id: string): void => {
    const list = groups.get(cls) ?? [];
    list.push(id);
    groups.set(cls, list);
  };
  for (const [id, info] of Object.entries(nodes)) {
    if (info.collapsedCount !== undefined) {
      add('collapsed', id);
      continue;
    }
    const n = graph.get(info.key)!;
    add(n.style, id);
    if (!n.missing && n.app.dependencySource === 'unknown') {
      add('unresolved', id);
    }
  }
  for (const [key, hl] of opts.highlights ?? []) {
    const id = idOf.get(key);
    if (id && nodes[id].collapsedCount === undefined) {
      add(hl, id);
    }
  }
  for (const [cls, ids] of groups) {
    lines.push(`  class ${ids.join(',')} ${cls}`);
  }

  return { kind: 'mermaid', text: lines.join('\n'), nodes };
}

function visibleKeys(graph: DependencyGraph, opts: LayoutOptions): Set<string> {
  let keys = new Set<string>(graph.nodes.keys());
  if (opts.focusKey && graph.get(opts.focusKey)) {
    const depth = opts.depth ?? 2;
    const focus = new Set<string>([opts.focusKey]);
    const expand = (next: (k: string) => string[]): void => {
      let frontier = [opts.focusKey!];
      for (let d = 0; d < depth && frontier.length > 0; d++) {
        const nextFrontier: string[] = [];
        for (const k of frontier) {
          for (const n of next(k)) {
            if (!focus.has(n)) {
              focus.add(n);
              nextFrontier.push(n);
            }
          }
        }
        frontier = nextFrontier;
      }
    };
    expand(k => graph.outgoingEdges(k).map(e => e.to));
    expand(k => graph.incomingEdges(k).map(e => e.from));
    for (const k of opts.highlights?.keys() ?? []) {
      focus.add(k);
    }
    keys = focus;
  }
  if (opts.installedOnly) {
    keys = new Set([...keys].filter(k => {
      const n = graph.get(k)!;
      return n.installed || n.missing || k === opts.focusKey;
    }));
  }
  return keys;
}

/** Characters per label line; about 200 px in Mermaid's default font. */
export const LABEL_WIDTH = 24;

/**
 * Breaks a name into lines of at most `width` characters: at spaces, then after "_", "-" or ".",
 * then anywhere. Done here rather than by Mermaid, whose text measurement can disagree with the
 * webview's rendering and clip the label.
 */
export function wrapLabel(name: string, width = LABEL_WIDTH): string[] {
  // Pieces that fit on a line; `space` says whether a space preceded the piece in the name.
  const pieces: { text: string; space: boolean }[] = [];
  name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .forEach((word, w) => {
      const parts = word.length <= width ? [word] : word.split(/(?<=[_\-.])/);
      parts.forEach((part, p) => {
        for (let i = 0; i < part.length; i += width) {
          pieces.push({ text: part.slice(i, i + width), space: w > 0 && p === 0 && i === 0 });
        }
      });
    });
  const lines: string[] = [];
  let line = '';
  for (const { text, space } of pieces) {
    const joined = line ? line + (space ? ' ' : '') + text : text;
    if (line && joined.length > width) {
      lines.push(line);
      line = text;
    } else {
      line = joined;
    }
  }
  if (line) {
    lines.push(line);
  }
  return lines.length ? lines : [name];
}

/** Escapes text for a quoted Mermaid label. */
export function esc(s: string): string {
  return s
    .replace(/&/g, '#amp;')
    .replace(/"/g, '#quot;')
    .replace(/</g, '#lt;')
    .replace(/>/g, '#gt;')
    .replace(/[\r\n]+/g, ' ');
}
