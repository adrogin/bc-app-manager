// Webview client: renders Mermaid text, maps clicks to app nodes, pan and zoom.
(function () {
  const vscode = acquireVsCodeApi();
  const stage = document.getElementById('stage');
  const viewport = document.getElementById('viewport');
  const menu = document.getElementById('menu');
  const dark = document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: dark ? 'dark' : 'default',
    flowchart: { htmlLabels: true, useMaxWidth: false, curve: 'basis' },
    maxTextSize: 1000000,
    maxEdges: 10000,
  });

  let nodes = {};
  let actions = {};
  let seq = 0;
  /** Identifies which nodes are shown; the view is fitted again only when it changes. */
  let shownKey;
  const view = { x: 16, y: 16, scale: 1 };
  const MARGIN = 16;

  const LABELS = {
    focus: 'Focus on this app',
    install: 'Install...',
    uninstall: 'Uninstall...',
    uninstallDeleteData: 'Uninstall and delete data...',
    unpublish: 'Unpublish...',
    collapsePublisher: n => `Collapse ${n.publisher || 'Unknown publisher'} apps`,
    expandPublisher: n => `Expand ${n.publisher || 'Unknown publisher'} apps`,
    showAll: 'Show the whole graph',
  };

  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg && msg.type === 'render') {
      render(msg);
    }
  });

  async function render(msg) {
    document.getElementById('title').textContent = msg.title;
    document.getElementById('subtitle').textContent = msg.subtitle;
    nodes = msg.layout.nodes || {};
    actions = msg.actions || {};
    hideMenu();
    try {
      let svg;
      if (msg.layout.kind === 'mermaid') {
        svg = (await mermaid.render('graph' + ++seq, msg.layout.text)).svg;
      } else {
        svg = msg.layout.svg;
      }
      stage.innerHTML = svg;
      bindNodes();
      // A new set of nodes (focus, Show all, collapse or expand) is fitted into the window; a re-render of
      // the same nodes (highlights while confirming an operation) keeps the user's pan and zoom.
      const key = Object.keys(nodes).sort().join('|');
      if (key !== shownKey) {
        shownKey = key;
        fit();
      } else {
        apply();
      }
    } catch (err) {
      stage.textContent = 'Could not render the graph: ' + (err && err.message ? err.message : String(err));
    }
  }

  function mermaidId(domId) {
    const m = /flowchart-(.+)-\d+$/.exec(domId || '');
    return m ? m[1] : undefined;
  }

  function bindNodes() {
    stage.querySelectorAll('g.node').forEach(el => {
      const id = mermaidId(el.id);
      if (!id || !nodes[id]) {
        return;
      }
      el.classList.add('clickable');
      const tip = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      const n = nodes[id];
      tip.textContent =
        n.collapsedCount !== undefined
          ? `${n.collapsedCount} app(s) by ${n.publisher || 'unknown publisher'}; click to expand`
          : n.publisher
            ? `${n.name} ${n.version}\n${n.publisher}`
            : n.name;
      el.appendChild(tip);
      el.addEventListener('click', ev => {
        ev.stopPropagation();
        const list = actions[id] || [];
        if (list.includes('expandPublisher')) {
          vscode.postMessage({ type: 'nodeAction', id, action: 'expandPublisher' });
        } else if (list.includes('focus')) {
          vscode.postMessage({ type: 'nodeAction', id, action: 'focus' });
        }
      });
      el.addEventListener('contextmenu', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        showMenu(ev.clientX, ev.clientY, id);
      });
    });
  }

  function showMenu(x, y, id) {
    const list = actions[id] || [];
    if (list.length === 0) {
      return;
    }
    menu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'menu-head';
    head.textContent = nodes[id].name;
    menu.appendChild(head);
    for (const a of list) {
      const b = document.createElement('button');
      const label = LABELS[a];
      b.textContent = typeof label === 'function' ? label(nodes[id]) : label || a;
      if (a === 'uninstall' || a === 'uninstallDeleteData' || a === 'unpublish') {
        b.className = 'danger';
      }
      b.addEventListener('click', () => {
        hideMenu();
        vscode.postMessage({ type: 'nodeAction', id, action: a });
      });
      menu.appendChild(b);
    }
    menu.style.left = Math.min(x, window.innerWidth - 220) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - 40 * (list.length + 1)) + 'px';
    menu.hidden = false;
  }

  function hideMenu() {
    menu.hidden = true;
  }

  function apply() {
    stage.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  }

  /** Scales the graph down to fit the window (never above 100%, never below 20%) and centres it. */
  function fit() {
    const svg = stage.querySelector('svg');
    const r = viewport.getBoundingClientRect();
    if (!svg || r.width === 0 || r.height === 0) {
      view.x = MARGIN;
      view.y = MARGIN;
      view.scale = 1;
      apply();
      return;
    }
    stage.style.transform = 'none';
    const box = svg.getBoundingClientRect();
    const w = box.width || 1;
    const h = box.height || 1;
    view.scale = Math.max(0.2, Math.min(1, (r.width - 2 * MARGIN) / w, (r.height - 2 * MARGIN) / h));
    // Centre what fits; a graph still too large at 20% starts at the top left corner.
    view.x = Math.max(MARGIN, (r.width - w * view.scale) / 2);
    view.y = Math.max(MARGIN, (r.height - h * view.scale) / 2);
    apply();
  }

  function zoom(factor, cx, cy) {
    const next = Math.min(4, Math.max(0.1, view.scale * factor));
    const k = next / view.scale;
    view.x = cx - (cx - view.x) * k;
    view.y = cy - (cy - view.y) * k;
    view.scale = next;
    apply();
  }

  viewport.addEventListener('wheel', ev => {
    ev.preventDefault();
    const r = viewport.getBoundingClientRect();
    zoom(ev.deltaY < 0 ? 1.1 : 1 / 1.1, ev.clientX - r.left, ev.clientY - r.top);
  }, { passive: false });

  let drag;
  viewport.addEventListener('mousedown', ev => {
    if (ev.button !== 0) {
      return;
    }
    drag = { x: ev.clientX - view.x, y: ev.clientY - view.y };
    viewport.classList.add('dragging');
  });
  window.addEventListener('mousemove', ev => {
    if (drag) {
      view.x = ev.clientX - drag.x;
      view.y = ev.clientY - drag.y;
      apply();
    }
  });
  window.addEventListener('mouseup', () => {
    drag = undefined;
    viewport.classList.remove('dragging');
  });
  document.addEventListener('click', hideMenu);
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      hideMenu();
    }
  });

  const center = () => {
    const r = viewport.getBoundingClientRect();
    return [r.width / 2, r.height / 2];
  };
  document.getElementById('zoomIn').addEventListener('click', () => zoom(1.2, ...center()));
  document.getElementById('zoomOut').addEventListener('click', () => zoom(1 / 1.2, ...center()));
  document.getElementById('reset').addEventListener('click', fit);
  document.getElementById('showAll').addEventListener('click', () => {
    vscode.postMessage({ type: 'viewAction', action: 'showAll' });
  });

  vscode.postMessage({ type: 'ready' });
})();
