import * as vscode from 'vscode';
import { LayoutResult } from './layout';

export type NodeAction = 'focus' | 'install' | 'uninstall' | 'uninstallDeleteData' | 'unpublish' | 'collapsePublisher' | 'expandPublisher' | 'showAll';

export interface CanvasContent {
  environmentId: string;
  title: string;
  subtitle: string;
  layout: LayoutResult;
  /** Actions offered per layout node id (context menu). */
  actions: Record<string, NodeAction[]>;
}

/** Where a laid-out graph is displayed. Reports interaction back as events. */
export interface IGraphCanvas {
  readonly id: string;
  accepts(kind: LayoutResult['kind']): boolean;
  show(content: CanvasContent): Promise<void>;
  isShowing(environmentId: string): boolean;
  readonly onNodeAction: vscode.Event<{ environmentId: string; key: string; action: NodeAction }>;
  dispose(): void;
}
