import * as vscode from 'vscode';
import { DependencyGraph, GraphNode } from '../domain/dependencyGraph';
import { environmentTarget, kindLabel } from '../domain/environment';
import { isProtected } from '../domain/planner';
import { groupByPublisher } from '../domain/publisherGroups';
import { BcOperation, EnvironmentConfig } from '../domain/types';
import { CatalogService } from '../services/catalogService';
import { EnvironmentService } from '../services/environmentService';

export interface AppRef {
  envId: string;
  key: string;
}

export class EnvItem extends vscode.TreeItem {
  constructor(readonly env: EnvironmentConfig, description: string, caps: Set<BcOperation>, error?: string) {
    super(env.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `env:${env.id}`;
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(error ? 'error' : env.kind === 'saas' ? 'cloud' : env.kind === 'container' ? 'vm' : 'server-environment');
    const flags = [...caps].map(c => `can${c[0].toUpperCase()}${c.slice(1)}`);
    if (env.readOnly) {
      flags.length = 0;
    }
    this.contextValue = ['environment', env.kind, ...flags].join(' ');
    this.tooltip = new vscode.MarkdownString(
      [
        `**${env.name}** (${kindLabel(env)}: ${environmentTarget(env)})`,
        env.tags?.length ? `Tags: ${env.tags.join(', ')}` : '',
        env.readOnly ? 'Read-only' : '',
        error ? `Error: ${error}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  }
}

export class AppItem extends vscode.TreeItem implements AppRef {
  constructor(
    readonly envId: string,
    readonly node: GraphNode,
    hasChildren: boolean,
    contextFlags: string[],
  ) {
    super(node.app.name, hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.id = `app:${envId}:${node.key}`;
    const app = node.app;
    this.description = `${app.version}${node.installed ? '' : ' (published only)'} · ${app.publisher}`;
    this.iconPath = new vscode.ThemeIcon(
      node.missing ? 'warning' : node.installed ? (app.dependencySource === 'unknown' ? 'question' : 'package') : 'circle-outline',
    );
    this.contextValue = ['app', node.installed ? 'installed' : 'published', ...contextFlags].join(' ');
    this.tooltip = new vscode.MarkdownString(
      [
        `**${app.name}** ${app.version}`,
        `Publisher: ${app.publisher}`,
        `App id: \`${app.id}\``,
        `Scope: ${app.scope} · State: ${app.state}`,
        `Dependencies: ${app.dependencySource === 'unknown' ? 'unknown' : `${app.dependencies.length} (from ${app.dependencySource})`}`,
      ].join('\n\n'),
    );
  }

  get key(): string {
    return this.node.key;
  }
}

class FolderItem extends vscode.TreeItem {
  constructor(
    readonly envId: string,
    label: string,
    readonly children: () => vscode.TreeItem[],
    id: string,
    icon: string,
    state = vscode.TreeItemCollapsibleState.Collapsed,
  ) {
    super(label, state);
    this.id = id;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'folder';
  }
}

class MessageItem extends vscode.TreeItem {
  constructor(label: string, icon: string, tooltip?: string, command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.tooltip = tooltip;
    this.command = command;
    this.contextValue = 'message';
  }
}

export class EnvironmentsTree implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly subs: vscode.Disposable[];

  constructor(
    private readonly envs: EnvironmentService,
    private readonly catalog: CatalogService,
  ) {
    this.subs = [envs.onDidChange(() => this.emitter.fire(undefined)), catalog.onDidChange(() => this.emitter.fire(undefined))];
  }

  getTreeItem(item: vscode.TreeItem): vscode.TreeItem {
    return item;
  }

  getChildren(item?: vscode.TreeItem): vscode.TreeItem[] {
    if (!item) {
      return this.envs.all().map(env => this.envItem(env));
    }
    if (item instanceof EnvItem) {
      return this.envChildren(item.env);
    }
    if (item instanceof FolderItem) {
      return item.children();
    }
    if (item instanceof AppItem) {
      return this.appChildren(item);
    }
    return [];
  }

  private envItem(env: EnvironmentConfig): EnvItem {
    const state = this.catalog.loadState(env.id);
    const snap = this.catalog.snapshot(env.id);
    let caps = new Set<BcOperation>();
    try {
      caps = this.catalog.backendFor(env).capabilities(env);
    } catch {
      // No backend: no actions.
    }
    const parts: string[] = [];
    if (env.tags?.some(t => /^prod/i.test(t))) {
      parts.push('PROD');
    }
    if (state.kind === 'loading') {
      parts.push('loading...');
    } else if (state.kind === 'error') {
      const paused = this.catalog.autoRefreshPausedUntil(env.id);
      parts.push(paused ? `timed out · paused until ${paused.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'error');
    } else if (snap) {
      parts.push(`${snap.apps.length} apps · ${age(snap.retrievedAt)}`);
    } else {
      parts.push(kindLabel(env));
    }
    return new EnvItem(env, parts.join(' · '), caps, state.kind === 'error' ? state.message : undefined);
  }

  private envChildren(env: EnvironmentConfig): vscode.TreeItem[] {
    const state = this.catalog.loadState(env.id);
    const graph = this.catalog.graph(env.id);
    const refresh: vscode.Command = { command: 'bcExtMgr.refresh', title: 'Refresh', arguments: [{ envId: env.id }] };
    if (state.kind === 'error' && !graph) {
      return [new MessageItem(`Error: ${state.message}`, 'error', state.message, refresh)];
    }
    if (!graph) {
      if (state.kind !== 'loading') {
        const loading = this.catalog.refreshAutomatically(env.id);
        if (!loading) {
          return [new MessageItem('Paused after timeouts. Click to refresh now.', 'debug-pause', 'The server did not answer recently; automatic loading is paused.', refresh)];
        }
        void loading.catch(() => undefined);
      }
      return [new MessageItem('Loading apps...', 'loading~spin')];
    }
    const out: vscode.TreeItem[] = [];
    const snap = this.catalog.snapshot(env.id)!;
    if (state.kind === 'error') {
      out.push(new MessageItem(`Last refresh failed: ${state.message}`, 'error', state.message, refresh));
    }
    if (snap.warnings.length > 0) {
      out.push(new MessageItem(`${snap.warnings.length} warning(s)`, 'warning', snap.warnings.join('\n')));
    }
    const nodes = [...graph.nodes.values()].filter(n => !n.missing).sort(byPublisherName);
    const caps = this.safeCaps(env);
    // One folder per publisher; other publishers' folders start expanded, Microsoft's (usually large) collapsed.
    for (const group of groupByPublisher(nodes)) {
      out.push(
        new FolderItem(
          env.id,
          `${group.publisher || 'Unknown publisher'} (${group.nodes.length})`,
          () => group.nodes.map(n => this.appItem(env, graph, n, caps)),
          `pub:${env.id}:${group.publisher.toLowerCase()}`,
          group.isMicrosoft ? 'library' : 'organization',
          group.isMicrosoft ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded,
        ),
      );
    }
    const missing = [...graph.nodes.values()].filter(n => n.missing);
    if (missing.length > 0) {
      out.push(
        new FolderItem(env.id, `Missing dependencies (${missing.length})`, () => missing.map(n => this.appItem(env, graph, n, caps)), `missing:${env.id}`, 'warning'),
      );
    }
    return out;
  }

  private appChildren(item: AppItem): vscode.TreeItem[] {
    const env = this.envs.get(item.envId);
    const graph = this.catalog.graph(item.envId);
    if (!env || !graph) {
      return [];
    }
    const caps = this.safeCaps(env);
    const deps = graph.dependenciesOf(item.key).sort(byPublisherName);
    const users = graph.dependentsOf(item.key).sort(byPublisherName);
    const out: vscode.TreeItem[] = [];
    if (deps.length > 0) {
      out.push(
        new FolderItem(item.envId, `Depends on (${deps.length})`, () => deps.map(n => this.appItem(env, graph, n, caps, true)), `deps:${item.id}`, 'arrow-right'),
      );
    }
    if (users.length > 0) {
      out.push(
        new FolderItem(item.envId, `Used by (${users.length})`, () => users.map(n => this.appItem(env, graph, n, caps, true)), `users:${item.id}`, 'arrow-left'),
      );
    }
    return out;
  }

  private appItem(env: EnvironmentConfig, graph: DependencyGraph, n: GraphNode, caps: Set<BcOperation>, nested = false): AppItem {
    const flags: string[] = [];
    const protectedApps = vscode.workspace.getConfiguration('bcExtMgr').get<string[]>('protectedApps') ?? [];
    if (!env.readOnly && !n.missing) {
      const removable = !isProtected(n.app, protectedApps);
      if (n.installed && removable && caps.has('uninstall')) {
        flags.push('canUninstall');
      }
      if (n.installed && removable && caps.has('uninstallAndDeleteData')) {
        flags.push('canDeleteData');
      }
      if (!n.installed && caps.has('install')) {
        flags.push('canInstall');
      }
      if (removable && caps.has('unpublish')) {
        flags.push('canUnpublish');
      }
    }
    const hasChildren = !nested && (graph.outgoingEdges(n.key).length > 0 || graph.incomingEdges(n.key).length > 0);
    const item = new AppItem(env.id, n, hasChildren, flags);
    if (nested) {
      // Nested references need unique ids distinct from the top-level item.
      item.id = undefined;
    }
    return item;
  }

  private safeCaps(env: EnvironmentConfig): Set<BcOperation> {
    try {
      return this.catalog.backendFor(env).capabilities(env);
    } catch {
      return new Set();
    }
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
    this.emitter.dispose();
  }
}

function byPublisherName(a: GraphNode, b: GraphNode): number {
  return a.app.publisher.localeCompare(b.app.publisher) || a.app.name.localeCompare(b.app.name);
}

function age(iso: string): string {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 1) {
    return 'just now';
  }
  if (min < 60) {
    return `${min} min ago`;
  }
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}
