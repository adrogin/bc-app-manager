// Copies the bundled Mermaid build into media/ so the webview loads it locally (no CDN).
const fs = require('fs');
const path = require('path');
const src = path.join(__dirname, '..', 'node_modules', 'mermaid', 'dist', 'mermaid.min.js');
const dst = path.join(__dirname, '..', 'media', 'mermaid.min.js');
if (!fs.existsSync(src)) {
  console.error('mermaid.min.js not found; run npm install first');
  process.exit(1);
}
fs.copyFileSync(src, dst);
