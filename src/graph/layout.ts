// Renderer-neutral layout contracts. No `vscode` imports, so layout engines are testable under plain Node.
import { DependencyGraph } from '../domain/dependencyGraph';

export type Highlight = 'impacted' | 'selected' | 'target' | 'missing';

export interface LayoutOptions {
  title?: string;
  /** Collapse Microsoft apps into one node. */
  hideMicrosoftApps: boolean;
  /** Show only the neighbourhood of this app key. */
  focusKey?: string;
  /** Levels up and down from focusKey (default 2). */
  depth?: number;
  installedOnly?: boolean;
  clusterByPublisher?: boolean;
  highlights?: Map<string, Highlight>;
}

export interface LayoutNodeInfo {
  /** App key (id@version), or `microsoft` for the collapsed platform node. */
  key: string;
  name: string;
  version: string;
  publisher: string;
  installed: boolean;
}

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
