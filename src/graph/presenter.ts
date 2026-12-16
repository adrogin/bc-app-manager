import * as vscode from 'vscode';
import { isProtected, OperationPlan } from '../domain/planner';
import { BcOperation } from '../domain/types';
import { Registry } from '../registry';
import { CatalogService } from '../services/catalogService';
import { EnvironmentService } from '../services/environmentService';
import { CanvasContent, IGraphCanvas, NodeAction } from './canvas';
import { Highlight, IGraphLayoutEngine, LayoutResult } from './layout';

interface ViewState {
  focusKey?: string;
  /** Publishers (lower case) shown as one node each. */
  collapsedPublishers?: ReadonlySet<string>;
  highlights?: Map<string, Highlight>;
}

/** Picks the configured layout engine and canvas, renders, and routes canvas actions to commands. */
export class GraphPresenter implements vscode.Disposable {
  private readonly views = new Map<string, ViewState>();
  private readonly subs: vscode.Disposable[] = [];
  private readonly wired = new Set<IGraphCanvas>();

  constructor(
    private readonly envs: EnvironmentService,
    private readonly catalog: CatalogService,
    readonly engines: Registry<IGraphLayoutEngine>,
    readonly canvases: Registry<IGraphCanvas>,
  ) {
    this.subs.push(
      catalog.onDidChange(envId => {
        if (this.canvasIfShowing(envId) && catalog.loadState(envId).kind === 'idle') {
          void this.show(envId, {});
        }
      }),
    );
  }

  async show(envId: string, patch: Partial<ViewState>): Promise<void> {
    const env = this.envs.require(envId);
    const graph = this.catalog.graph(envId) ?? (await this.catalog.refresh(envId), this.catalog.graph(envId)!);
    const view = { ...this.views.get(envId), ...patch };
    this.views.set(envId, view);

    const { engine, canvas } = this.pick();
    const layout = await engine.layout(graph, {
      collapsedPublishers: view.collapsedPublishers,
      focusKey: view.focusKey,
      highlights: view.highlights,
      clusterByPublisher: true,
    });

    const caps = this.catalog.backendFor(env).capabilities(env);
    const focus = view.focusKey ? graph.get(view.focusKey)?.app : undefined;
    const snap = this.catalog.snapshot(envId)!;
    const content: CanvasContent = {
      environmentId: envId,
      title: `${env.name}: dependencies`,
      subtitle: [
        focus ? `Focused on ${focus.name} ${focus.version}` : `${graph.nodes.size} apps`,
        `retrieved ${new Date(snap.retrievedAt).toLocaleString()}`,
        view.highlights?.size ? `${view.highlights.size} highlighted` : '',
        'arrows point from an app to what it depends on; right-click an app for actions',
      ]
        .filter(Boolean)
        .join(' · '),
      layout,
      actions: this.actionsFor(layout, caps, env.readOnly === true, key => {
        const app = graph.get(key)?.app;
        return !!app && isProtected(app, vscode.workspace.getConfiguration('bcExtMgr').get<string[]>('protectedApps') ?? []);
      }),
    };
    this.wire(canvas);
    await canvas.show(content);
  }

  async highlightPlan(plan: OperationPlan): Promise<void> {
    const highlights = new Map<string, Highlight>();
    for (const k of plan.impactedKeys) {
      highlights.set(k, 'impacted');
    }
    highlights.set(plan.targetKey, 'target');
    await this.show(plan.environmentId, { focusKey: plan.targetKey, highlights });
  }

  async clearHighlights(envId: string): Promise<void> {
    const view = this.views.get(envId);
    if (view?.highlights) {
      view.highlights = undefined;
      if (this.canvasIfShowing(envId)) {
        await this.show(envId, {});
      }
    }
  }

  /** Mermaid text of the current view, for export. */
  async mermaidText(envId: string): Promise<string | undefined> {
    const graph = this.catalog.graph(envId);
    const engine = this.engines.get('mermaid');
    if (!graph || !engine) {
      return undefined;
    }
    const view = this.views.get(envId) ?? {};
    const layout = await engine.layout(graph, {
      collapsedPublishers: view.collapsedPublishers,
      focusKey: view.focusKey,
      clusterByPublisher: true,
    });
    return layout.kind === 'mermaid' ? layout.text : undefined;
  }

  private pick(): { engine: IGraphLayoutEngine; canvas: IGraphCanvas } {
    const cfg = vscode.workspace.getConfiguration('bcExtMgr.graph');
    const engine = this.engines.get(cfg.get<string>('layoutEngine') ?? 'mermaid');
    const canvas = this.canvases.get(cfg.get<string>('canvas') ?? 'vscode-webview');
    if (engine && canvas && canvas.accepts(engine.outputKind)) {
      return { engine, canvas };
    }
    void vscode.window.showWarningMessage(
      'The configured graph layout engine and canvas are missing or incompatible; using Mermaid in a webview.',
    );
    return { engine: this.engines.require('mermaid'), canvas: this.canvases.require('vscode-webview') };
  }

  private canvasIfShowing(envId: string): IGraphCanvas | undefined {
    return this.canvases.all().find(c => c.isShowing(envId));
  }

  private wire(canvas: IGraphCanvas): void {
    if (this.wired.has(canvas)) {
      return;
    }
    this.wired.add(canvas);
    this.subs.push(canvas.onNodeAction(e => void this.onAction(e.environmentId, e.key, e.action)));
  }

  private async onAction(envId: string, key: string, action: NodeAction): Promise<void> {
    const view = this.views.get(envId) ?? {};
    switch (action) {
      case 'focus':
        return this.show(envId, { focusKey: key });
      case 'showAll':
        return this.show(envId, { focusKey: undefined });
      case 'collapsePublisher':
      case 'expandPublisher': {
        // From an app node the key is its app key; from a collapsed node it is `publisher:<name>`.
        const publisher = key.startsWith('publisher:')
          ? key.slice('publisher:'.length)
          : this.catalog.graph(envId)?.get(key)?.app.publisher.trim().toLowerCase();
        if (publisher === undefined) {
          return;
        }
        const next = new Set(view.collapsedPublishers);
        if (action === 'collapsePublisher') {
          next.add(publisher);
        } else {
          next.delete(publisher);
        }
        return this.show(envId, { collapsedPublishers: next });
      }
      case 'install':
        return void vscode.commands.executeCommand('bcExtMgr.installApp', { envId, key });
      case 'uninstall':
        return void vscode.commands.executeCommand('bcExtMgr.uninstallApp', { envId, key });
      case 'uninstallDeleteData':
        return void vscode.commands.executeCommand('bcExtMgr.uninstallAppDeleteData', { envId, key });
      case 'unpublish':
        return void vscode.commands.executeCommand('bcExtMgr.unpublishApp', { envId, key });
    }
  }

  private actionsFor(
    layout: LayoutResult,
    caps: Set<BcOperation>,
    readOnly: boolean,
    isProtectedKey: (key: string) => boolean,
  ): Record<string, NodeAction[]> {
    const out: Record<string, NodeAction[]> = {};
    for (const [id, info] of Object.entries(layout.nodes)) {
      if (info.collapsedCount !== undefined) {
        out[id] = ['expandPublisher'];
        continue;
      }
      const isMissing = info.key.endsWith('@missing');
      const list: NodeAction[] = isMissing ? ['focus'] : ['focus', 'collapsePublisher'];
      if (!readOnly && !isMissing && !isProtectedKey(info.key)) {
        if (info.installed && caps.has('uninstall')) {
          list.push('uninstall');
        }
        if (info.installed && caps.has('uninstallAndDeleteData')) {
          list.push('uninstallDeleteData');
        }
        if (!info.installed && caps.has('install')) {
          list.push('install');
        }
        if (caps.has('unpublish')) {
          list.push('unpublish');
        }
      }
      out[id] = list;
    }
    return out;
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}
