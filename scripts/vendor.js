// Copies the browser libraries out of node_modules into vendor/, so the app can be
// served as plain static files (for example from GitHub Pages). Run: npm run vendor
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const from = (...p) => path.join(root, 'node_modules', ...p);
const to = (...p) => path.join(root, 'vendor', ...p);

const items = [
  [from('pdfjs-dist', 'build', 'pdf.min.mjs'), to('pdfjs', 'build', 'pdf.min.mjs')],
  [from('pdfjs-dist', 'build', 'pdf.worker.min.mjs'), to('pdfjs', 'build', 'pdf.worker.min.mjs')],
  [from('pdfjs-dist', 'cmaps'), to('pdfjs', 'cmaps')],
  [from('pdfjs-dist', 'standard_fonts'), to('pdfjs', 'standard_fonts')],
  [from('pdfjs-dist', 'wasm'), to('pdfjs', 'wasm')],
  [from('pdfjs-dist', 'iccs'), to('pdfjs', 'iccs')],
  [from('pdfjs-dist', 'LICENSE'), to('pdfjs', 'LICENSE')],
  [from('pdf-lib', 'dist', 'pdf-lib.min.js'), to('pdf-lib', 'pdf-lib.min.js')],
  [from('pdf-lib', 'LICENSE.md'), to('pdf-lib', 'LICENSE.md')],
  [from('@pdf-lib', 'fontkit', 'dist', 'fontkit.umd.min.js'), to('fontkit', 'fontkit.umd.min.js')],
  [from('@pdf-lib', 'fontkit', 'LICENSE'), to('fontkit', 'LICENSE')],
];

fs.rmSync(to(), { recursive: true, force: true });
for (const [src, dst] of items) {
  if (!fs.existsSync(src)) { console.warn('skipped (not found):', path.relative(root, src)); continue; }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}
console.log('vendor/ updated');
