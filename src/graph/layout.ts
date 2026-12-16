// Renderer-neutral layout contracts. No `vscode` imports, so layout engines are testable under plain Node.
import { DependencyGraph } from '../domain/dependencyGraph';

export type Highlight = 'impacted' | 'selected' | 'target' | 'missing';

export interface LayoutOptions {
  title?: string;
  /** Publishers (lower case) whose apps are shown as one node; the focus and highlighted apps stay visible. */
  collapsedPublishers?: ReadonlySet<string>;
  /** Show only the neighbourhood of this app key. */
  focusKey?: string;
  /** Levels up and down from focusKey (default 2). */
  depth?: number;
  installedOnly?: boolean;
  clusterByPublisher?: boolean;
  highlights?: Map<string, Highlight>;
}

export interface LayoutNodeInfo {
  /** App key (id@version), or `publisher:<name in lower case>` for a collapsed publisher. */
  key: string;
  name: string;
  version: string;
  publisher: string;
  installed: boolean;
  /** Set on a collapsed publisher's node: how many apps it stands for. */
  collapsedCount?: number;
}

/** Layout key of the node that stands for a collapsed publisher's apps. */
export const publisherKey = (publisher: string): string => `publisher:${publisher.trim().toLowerCase()}`;

export interface MermaidLayoutResult {
  kind: 'mermaid';
  text: string;
  /** Mermaid node id -> app info, so the canvas can map clicks back to apps. */
  nodes: Record<string, LayoutNodeInfo>;
}

export interface SvgLayoutResult {
  kind: 'svg';
  svg: string;
  nodes: Record<string, LayoutNodeInfo>;
}

export type LayoutResult = MermaidLayoutResult | SvgLayoutResult;

export interface IGraphLayoutEngine {
  readonly id: string;
  readonly outputKind: LayoutResult['kind'];
  layout(graph: DependencyGraph, opts: LayoutOptions): Promise<LayoutResult>;
}
