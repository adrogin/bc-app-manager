import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { CanvasContent, IGraphCanvas, NodeAction } from './canvas';
import { LayoutResult } from './layout';

/** VS Code webview panel; one per environment. Renders Mermaid text with a locally bundled Mermaid. */
export class WebviewCanvas implements IGraphCanvas {
  readonly id = 'vscode-webview';
  private readonly panels = new Map<string, { panel: vscode.WebviewPanel; ready: boolean; pending?: CanvasContent; content?: CanvasContent }>();
  private readonly emitter = new vscode.EventEmitter<{ environmentId: string; key: string; action: NodeAction }>();
  readonly onNodeAction = this.emitter.event;

  constructor(private readonly extensionUri: vscode.Uri) {}

  accepts(kind: LayoutResult['kind']): boolean {
    return kind === 'mermaid' || kind === 'svg';
  }

  isShowing(environmentId: string): boolean {
    return this.panels.has(environmentId);
  }

  async show(content: CanvasContent): Promise<void> {
    let entry = this.panels.get(content.environmentId);
    if (!entry) {
      entry = { panel: this.createPanel(content), ready: false };
      this.panels.set(content.environmentId, entry);
    } else {
      entry.panel.reveal(undefined, true);
    }
    entry.panel.title = content.title;
    entry.content = content;
    if (entry.ready) {
      await entry.panel.webview.postMessage(toMessage(content));
    } else {
      entry.pending = content;
    }
  }

  private createPanel(content: CanvasContent): vscode.WebviewPanel {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel('bcExtMgr.graph', content.title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    panel.webview.html = this.html(panel.webview, media);
    const envId = content.environmentId;
    panel.webview.onDidReceiveMessage(msg => {
      const entry = this.panels.get(envId);
      if (!entry) {
        return;
      }
      if (msg?.type === 'ready') {
        entry.ready = true;
        const next = entry.pending ?? entry.content;
        entry.pending = undefined;
        if (next) {
          void panel.webview.postMessage(toMessage(next));
        }
      } else if (msg?.type === 'viewAction' && msg.action === 'showAll') {
        this.emitter.fire({ environmentId: envId, key: '', action: 'showAll' });
      } else if (msg?.type === 'nodeAction' && typeof msg.id === 'string') {
        const info = entry.content?.layout.nodes[msg.id];
        if (info) {
          this.emitter.fire({ environmentId: envId, key: info.key, action: msg.action as NodeAction });
        }
      }
    });
    panel.onDidDispose(() => this.panels.delete(envId));
    return panel;
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const src = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
      // Mermaid writes <style> into the SVG it generates.
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${src('graph.css')}">
</head>
<body>
<header>
  <div><div id="title"></div><div id="subtitle"></div></div>
  <div class="tools">
    <button id="zoomOut" title="Zoom out">−</button>
    <button id="zoomIn" title="Zoom in">+</button>
    <button id="reset" title="Fit the graph into the window">Fit</button>
    <button id="showAll" title="Show the whole graph">Show all</button>
  </div>
</header>
<div id="legend">
  <span class="sw normal"></span>installed
  <span class="sw notInstalled"></span>published only
  <span class="sw unresolved"></span>dependencies unknown
  <span class="sw missing"></span>missing dependency
  <span class="sw collapsed"></span>collapsed publisher
  <span class="sw target"></span>target
  <span class="sw impacted"></span>impacted
</div>
<div id="viewport"><div id="stage"></div></div>
<div id="menu" hidden></div>
<script nonce="${nonce}" src="${src('mermaid.min.js')}"></script>
<script nonce="${nonce}" src="${src('graph.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const { panel } of this.panels.values()) {
      panel.dispose();
    }
    this.emitter.dispose();
  }
}

function toMessage(c: CanvasContent) {
  return { type: 'render', title: c.title, subtitle: c.subtitle, layout: c.layout, actions: c.actions };
}
