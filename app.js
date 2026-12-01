import * as pdfjsLib from './vendor/pdfjs/build/pdf.min.mjs';
import { stripText, describeFont, fontEncoder, findLocalFont } from './textstrip.js';
import { blankImages, removeAnnotations } from './whiteout.js';

const PDFJS_DIR = new URL('./vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_DIR + 'build/pdf.worker.min.mjs';

const {
  PDFDocument, StandardFonts, rgb, degrees, BlendMode, LineCapStyle,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, setLineJoin,
  beginText, endText, setFontAndSize, setTextMatrix, showText, setFillingColor, PDFHexString,
} = window.PDFLib;

// ---------------------------------------------------------------- constants

const FONT_CSS = {
  Helvetica: 'Arial, Helvetica, sans-serif',
  Times: '"Times New Roman", Times, serif',
  Courier: '"Courier New", Courier, monospace',
};
// Built-in PDF fonts, indexed by (bold ? 1 : 0) + (italic ? 2 : 0).
const FONT_STD = {
  Helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  Times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  Courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
};
// Underline geometry as fractions of the font size: gap below the baseline, and line thickness.
const UNDERLINE_OFFSET = 0.1, UNDERLINE_THICKNESS = 0.065;
const stdFontName = (a) => FONT_STD[a.font][(a.bold ? 1 : 0) + (a.italic ? 2 : 0)];
/** CSS font stack: the PDF's own font first, then the same family if installed, then a generic one. */
const cssFontStack = (a) => (a.face
  ? `${a.face.css ? `"${a.face.css}", ` : ''}${a.face.family ? `"${a.face.family}", ` : ''}${FONT_CSS[a.font]}`
  : FONT_CSS[a.font]);

const spaceFixCache = new Map();
/**
 * pdf.js does not expose the space glyph of an embedded font to the browser, so spaces
 * come from the next font in the stack. Returns the word-spacing (in em) that makes
 * them as wide as the original font's space.
 */
function spaceFix(a) {
  if (!a.face || a.face.space == null) return 0;
  const key = cssFontStack(a) + '|' + a.bold + a.italic + a.face.space;
  if (!spaceFixCache.has(key)) {
    let fix = 0;
    try {
      measureCtx ??= document.createElement('canvas').getContext('2d');
      measureCtx.font = `${a.italic ? 'italic ' : ''}${a.bold ? '700 ' : ''}100px ${cssFontStack(a)}`;
      fix = a.face.space - measureCtx.measureText(' ').width / 100;
    } catch { /* leave spaces as they are */ }
    spaceFixCache.set(key, fix);
  }
  return spaceFixCache.get(key);
}

let measureCtx;
/** Baseline offset from the top of the line box, as a fraction of font size, for the font actually shown. */
function measureBaseline(a) {
  try {
    measureCtx ??= document.createElement('canvas').getContext('2d');
    measureCtx.font = `${a.italic ? 'italic ' : ''}${a.bold ? '700 ' : ''}100px ${cssFontStack(a)}`;
    const m = measureCtx.measureText('Hg');
    const asc = m.fontBoundingBoxAscent, desc = m.fontBoundingBoxDescent;
    if (Number.isFinite(asc) && Number.isFinite(desc) && asc > 0) return ((LINE_HEIGHT * 100 - (asc + desc)) / 2 + asc) / 100;
  } catch { /* fall through */ }
  return BASELINE[a.font];
}
// Distance from the top of a 1.2 line box to the baseline, as a fraction of font size.
const BASELINE = { Helvetica: 0.947, Times: 0.938, Courier: 0.866 };
const LINE_HEIGHT = 1.2;
const BOX_TYPES = ['rect', 'ellipse', 'line', 'arrow', 'highlight', 'whiteout', 'image'];
const DRAG_TOOLS = ['rect', 'ellipse', 'line', 'arrow', 'highlight', 'whiteout'];

// ---------------------------------------------------------------- state

const state = {
  sources: [],   // { bytes, doc, lines: {} }
  pages: [],     // { id, src, index, w, h, vt, nrot, rot, annots: [] }
  scale: 1.25,
  tool: 'select',
  selected: null, // { pageId, id }
  editing: null,  // { pageId, id, el, orig, isNew }
  fileName: 'document',
  dirty: false,
};
const style = { size: 16, width: 2, font: 'Helvetica' };
const colors = { text: '#111111', draw: '#1d4ed8', shape: '#d92d20', highlight: '#ffe94d', whiteout: '#ffffff' };
const undoStack = [];
const redoStack = [];
const pageEls = new Map(); // page id -> { wrap, sheet, canvas, layer }
const visible = new Set();
let drag = null;
let propDirty = false;
let uidN = 0;

const $ = (s) => document.querySelector(s);
const viewer = $('#viewer');
const thumbs = $('#thumbs');
const uid = () => 'n' + (++uidN);
const pageById = (id) => state.pages.find((p) => p.id === id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function el(tag, cls) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
}

let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------------------------------------------------------------- history

function snapshot() {
  return state.pages.map((p) => ({ ...p, annots: p.annots.map((a) => ({ ...a })) }));
}
const signature = (pages) => pages.map((p) => p.id + ':' + p.rot).join(',');

function pushHistory() {
  undoStack.push(snapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
  state.dirty = true;
  updateButtons();
}

function restore(from, to) {
  if (!from.length) return;
  commitEdit();
  to.push(snapshot());
  const before = signature(state.pages);
  state.pages = from.pop();
  state.selected = null;
  state.dirty = true;
  if (signature(state.pages) !== before) buildPages();
  else state.pages.forEach(drawAnnots);
  drawSelection();
  updateButtons();
}

// ---------------------------------------------------------------- loading

async function parsePdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const task = pdfjsLib.getDocument({
    data: bytes.slice(),
    cMapUrl: PDFJS_DIR + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: PDFJS_DIR + 'standard_fonts/',
    wasmUrl: PDFJS_DIR + 'wasm/',
    iccUrl: PDFJS_DIR + 'iccs/',
  });
  const doc = await task.promise;
  const meta = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const pg = await doc.getPage(i);
    const vp = pg.getViewport({ scale: 1 });
    meta.push({ w: vp.width, h: vp.height, vt: vp.transform.slice(), nrot: pg.rotate });
  }
  return { bytes, doc, task, lines: {}, meta };
}

function pagesFromSource(si) {
  return state.sources[si].meta.map((m, index) => ({ id: uid(), src: si, index, ...m, rot: 0, annots: [] }));
}

function describeError(err) {
  if (err && err.name === 'PasswordException') return 'This PDF is password-protected and cannot be opened here.';
  return 'Could not read that file as a PDF.';
}

async function openFile(file) {
  if (!file) return;
  if (state.dirty && !confirm('Open a new file and discard the changes to the current one?')) return;
  toast('Loading ' + file.name + '…', 0);
  let src;
  try {
    src = await parsePdf(file);
  } catch (err) {
    console.error(err);
    toast(describeError(err));
    return;
  }
  state.sources.forEach((s) => s.task.destroy().catch(() => {}));
  state.sources = [src];
  state.pages = pagesFromSource(0);
  state.fileName = file.name.replace(/\.pdf$/i, '');
  state.selected = null;
  state.editing = null;
  state.dirty = false;
  undoStack.length = 0;
  redoStack.length = 0;
  state.scale = Math.min(fitScale(), 1.5);
  buildPages();
  viewer.scrollTop = 0;
  updateButtons();
  $('#toast').hidden = true;
}

async function appendFile(file) {
  if (!file) return;
  toast('Loading ' + file.name + '…', 0);
  let src;
  try {
    src = await parsePdf(file);
  } catch (err) {
    console.error(err);
    toast(describeError(err));
    return;
  }
  commitEdit();
  pushHistory();
  const si = state.sources.push(src) - 1;
  const added = pagesFromSource(si);
  state.pages.push(...added);
  buildPages();
  pageEls.get(added[0].id)?.wrap.scrollIntoView({ block: 'start' });
  toast(`Added ${added.length} page${added.length === 1 ? '' : 's'} from ${file.name}`);
}

// ---------------------------------------------------------------- page rendering

const NARROW = window.matchMedia('(max-width: 768px)'); // matches the stylesheet's phone/tablet layout
// On phones and small tablets, refit the page when the screen is rotated or resized.
// Only width changes count: the on-screen keyboard changes the height while typing.
let lastWidth = window.innerWidth;
let resizeTimer;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (NARROW.matches && state.pages.length && !state.editing) setScale(fitScale());
  }, 200);
});

function fitScale() {
  const maxW = Math.max(...state.pages.map((p) => (p.rot % 180 ? p.h : p.w)), 1);
  // The page list appears once pages exist, except on narrow screens where it is hidden.
  const sidebar = thumbs.childElementCount || NARROW.matches ? 0 : 150;
  const margin = NARROW.matches ? 20 : 64;
  return clamp((viewer.clientWidth - sidebar - margin) / maxW, 0.25, 4);
}

const pageObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const id = e.target.dataset.page;
    if (e.isIntersecting) {
      visible.add(id);
      const p = pageById(id);
      if (p) {
        renderCanvas(p);
        if (state.tool === 'edittext') ensureTextItems(p);
      }
    } else {
      visible.delete(id);
    }
  }
}, { root: viewer, rootMargin: '600px 0px' });

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    const p = pageById(e.target.dataset.page);
    if (p) renderThumb(p, e.target);
  }
}, { root: thumbs, rootMargin: '300px 0px' });

function buildPages() {
  const keepScroll = viewer.scrollTop;
  pageObserver.disconnect();
  thumbObserver.disconnect();
  pageEls.clear();
  visible.clear();
  viewer.querySelectorAll('.page-wrap').forEach((n) => n.remove());
  thumbs.textContent = '';
  $('#empty').hidden = state.pages.length > 0;
  const S = state.scale;
  const n = state.pages.length;

  state.pages.forEach((p, i) => {
    const sw = p.w * S, sh = p.h * S;
    const swap = p.rot % 180 !== 0;
    const ow = swap ? sh : sw, oh = swap ? sw : sh;

    const wrap = el('div', 'page-wrap');
    wrap.dataset.page = p.id;
    const head = el('div', 'page-head');
    const label = el('span', 'label');
    label.textContent = `Page ${i + 1} of ${n}`;
    head.append(label);
    const actions = [
      ['Rotate left', 'rotl', '⟲'], ['Rotate right', 'rotr', '⟳'],
      ['Move page up', 'up', '↑'], ['Move page down', 'down', '↓'],
      ['Duplicate page', 'dup', 'Duplicate'], ['Insert a blank page after this one', 'blank', '+ Blank'],
      ['Delete page', 'del', 'Delete'],
    ];
    for (const [title, act, text] of actions) {
      const b = el('button');
      b.title = title;
      b.textContent = text;
      b.dataset.act = act;
      if ((act === 'up' && i === 0) || (act === 'down' && i === n - 1)) b.disabled = true;
      head.append(b);
    }

    const frame = el('div', 'frame');
    frame.style.width = ow + 'px';
    frame.style.height = oh + 'px';
    const sheet = el('div', 'sheet');
    Object.assign(sheet.style, {
      width: sw + 'px', height: sh + 'px',
      left: (ow - sw) / 2 + 'px', top: (oh - sh) / 2 + 'px',
      transform: `rotate(${p.rot}deg)`,
    });
    sheet.dataset.page = p.id;
    const canvas = el('canvas');
    const layer = el('div', 'layer');
    sheet.append(canvas, layer);
    frame.append(sheet);
    wrap.append(head, frame);
    viewer.append(wrap);
    pageEls.set(p.id, { wrap, sheet, canvas, layer });
    drawAnnots(p);
    pageObserver.observe(wrap);

    // thumbnail
    const tw = 110, th = tw * (oh / ow);
    const t = el('div', 'thumb');
    t.dataset.page = p.id;
    const box = el('div', 'box');
    box.style.width = tw + 'px';
    box.style.height = th + 'px';
    const num = el('div');
    num.textContent = i + 1;
    t.append(box, num);
    thumbs.append(t);
    thumbObserver.observe(t);
  });

  viewer.scrollTop = keepScroll;
  $('#zoom-label').textContent = Math.round(S * 100) + '%';
  drawSelection();
  updateButtons();
}

async function renderCanvas(p) {
  const pe = pageEls.get(p.id);
  if (!pe || p.src == null) return;
  const key = state.scale;
  if (pe.renderedKey === key || pe.rendering === key) return;
  pe.rendering = key;
  try {
    const page = await state.sources[p.src].doc.getPage(p.index + 1);
    let s = state.scale * Math.min(window.devicePixelRatio || 1, 2);
    const maxPixels = 16e6;
    if (p.w * p.h * s * s > maxPixels) s = Math.sqrt(maxPixels / (p.w * p.h));
    const vp = page.getViewport({ scale: s });
    const c = el('canvas');
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
    if (pageEls.get(p.id) !== pe || state.scale !== key) return;
    pe.canvas.replaceWith(c);
    pe.canvas = c;
    pe.renderedKey = key;
  } catch (err) {
    console.error(err);
  } finally {
    if (pe.rendering === key) pe.rendering = null;
  }
}

async function renderThumb(p, node) {
  if (p.src == null) return;
  try {
    const page = await state.sources[p.src].doc.getPage(p.index + 1);
    const rotation = (p.nrot + p.rot) % 360;
    const base = page.getViewport({ scale: 1, rotation });
    const vp = page.getViewport({ scale: 220 / base.width, rotation });
    const c = el('canvas');
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
    if (node.isConnected) node.querySelector('.box').append(c);
  } catch (err) {
    console.error(err);
  }
}

// ---------------------------------------------------------------- annotations: geometry

const f2 = (n) => Number(n.toFixed(2));

/** Drawable parts of a vector annotation, in page view points (y down). */
function shapeParts(a) {
  const { x1, y1, x2, y2 } = a;
  switch (a.type) {
    case 'path': {
      const pts = a.points;
      let d = `M ${f2(pts[0][0])} ${f2(pts[0][1])}`;
      if (pts.length === 1) d += ` L ${f2(pts[0][0] + 0.01)} ${f2(pts[0][1])}`;
      for (let i = 1; i < pts.length; i++) d += ` L ${f2(pts[i][0])} ${f2(pts[i][1])}`;
      return [{ d, stroke: a.color, width: a.width, join: 'round' }];
    }
    case 'rect':
    case 'highlight':
    case 'whiteout': {
      const d = `M ${f2(x1)} ${f2(y1)} L ${f2(x2)} ${f2(y1)} L ${f2(x2)} ${f2(y2)} L ${f2(x1)} ${f2(y2)} Z`;
      if (a.type === 'rect') return [{ d, stroke: a.color, width: a.width, join: 'miter' }];
      return [{ d, fill: a.color, opacity: a.type === 'highlight' ? 0.45 : 1, blend: a.type === 'highlight' }];
    }
    case 'ellipse': {
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
      const rx = Math.abs(x2 - x1) / 2, ry = Math.abs(y2 - y1) / 2;
      const kx = rx * 0.5523, ky = ry * 0.5523;
      const d = `M ${f2(cx - rx)} ${f2(cy)} `
        + `C ${f2(cx - rx)} ${f2(cy - ky)} ${f2(cx - kx)} ${f2(cy - ry)} ${f2(cx)} ${f2(cy - ry)} `
        + `C ${f2(cx + kx)} ${f2(cy - ry)} ${f2(cx + rx)} ${f2(cy - ky)} ${f2(cx + rx)} ${f2(cy)} `
        + `C ${f2(cx + rx)} ${f2(cy + ky)} ${f2(cx + kx)} ${f2(cy + ry)} ${f2(cx)} ${f2(cy + ry)} `
        + `C ${f2(cx - kx)} ${f2(cy + ry)} ${f2(cx - rx)} ${f2(cy + ky)} ${f2(cx - rx)} ${f2(cy)} Z`;
      return [{ d, stroke: a.color, width: a.width, join: 'round' }];
    }
    case 'line':
      return [{ d: `M ${f2(x1)} ${f2(y1)} L ${f2(x2)} ${f2(y2)}`, stroke: a.color, width: a.width, join: 'round' }];
    case 'arrow': {
      const len = Math.hypot(x2 - x1, y2 - y1) || 1;
      const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      const L = Math.min(Math.max(9, a.width * 4.5), len);
      const bx = x2 - ux * L, by = y2 - uy * L;
      const hw = L * 0.42;
      return [
        { d: `M ${f2(x1)} ${f2(y1)} L ${f2(bx)} ${f2(by)}`, stroke: a.color, width: a.width, join: 'round' },
        { d: `M ${f2(x2)} ${f2(y2)} L ${f2(bx - uy * hw)} ${f2(by + ux * hw)} L ${f2(bx + uy * hw)} ${f2(by - ux * hw)} Z`, fill: a.color },
      ];
    }
  }
  return [];
}

function colorGroup(typeOrTool) {
  if (typeOrTool === 'text' || typeOrTool === 'edittext') return 'text';
  if (typeOrTool === 'draw' || typeOrTool === 'path') return 'draw';
  if (typeOrTool === 'highlight' || typeOrTool === 'whiteout') return typeOrTool;
  if (typeOrTool === 'select' || typeOrTool === 'image') return 'text';
  return 'shape';
}

// ---------------------------------------------------------------- annotations: DOM

function fillAnnot(root, p, a) {
  const S = state.scale;
  root.style.mixBlendMode = a.type === 'highlight' ? 'multiply' : '';
  if (a.type === 'text') {
    let cover = root.querySelector('.cover');
    if (a.cover) {
      if (!cover) { cover = el('div', 'cover'); root.prepend(cover); }
      Object.assign(cover.style, {
        left: a.cover.x * S + 'px', top: a.cover.y * S + 'px',
        width: a.cover.w * S + 'px', height: a.cover.h * S + 'px',
        background: a.cover.color,
      });
    }
    let t = root.querySelector('.text');
    if (!t) { t = el('div', 'text'); root.append(t); }
    Object.assign(t.style, {
      left: a.x * S + 'px', top: a.y * S + 'px',
      fontSize: a.size * S + 'px', color: a.color, fontFamily: cssFontStack(a),
      fontWeight: a.bold ? '700' : '400', fontStyle: a.italic ? 'italic' : 'normal',
      // The PDF's own font is already the right weight; never fake bold or italic on top of it.
      fontSynthesis: a.face && !a.face.derived ? 'none' : '',
      textDecoration: a.underline ? 'underline' : 'none',
      textDecorationThickness: UNDERLINE_THICKNESS + 'em', textUnderlineOffset: UNDERLINE_OFFSET + 'em',
      wordSpacing: spaceFix(a) * a.size * S + 'px',
    });
    if (!t.classList.contains('editing')) t.textContent = a.text;
  } else if (a.type === 'image') {
    let img = root.querySelector('img');
    if (!img) { img = el('img'); img.draggable = false; img.src = a.src; root.append(img); }
    Object.assign(img.style, {
      left: a.x1 * S + 'px', top: a.y1 * S + 'px',
      width: (a.x2 - a.x1) * S + 'px', height: (a.y2 - a.y1) * S + 'px',
    });
  } else {
    let html = '';
    for (const part of shapeParts(a)) {
      html += `<path d="${part.d}" fill="${part.fill || 'none'}" stroke="${part.stroke || 'none'}"`
        + ` stroke-width="${part.width || 0}" stroke-linecap="round" stroke-linejoin="${part.join || 'miter'}"`
        + ` opacity="${part.opacity ?? 1}"/>`;
      if (part.stroke) {
        html += `<path class="hit-s" d="${part.d}" fill="none" stroke="transparent" stroke-width="${Math.max(part.width, 12 / S)}"/>`;
      }
      if (part.fill) html += `<path class="hit-f" d="${part.d}" fill="transparent"/>`;
    }
    root.innerHTML = `<svg viewBox="0 0 ${p.w} ${p.h}" preserveAspectRatio="none">${html}</svg>`;
  }
}

function refreshAnnot(p, a) {
  const pe = pageEls.get(p.id);
  if (!pe) return;
  let root = pe.layer.querySelector(`.annot[data-id="${a.id}"]`);
  if (!root) {
    root = el('div', 'annot');
    root.dataset.id = a.id;
    pe.layer.append(root);
  }
  fillAnnot(root, p, a);
}

function drawAnnots(p) {
  const pe = pageEls.get(p.id);
  if (!pe) return;
  pe.layer.textContent = '';
  p.annots.forEach((a) => refreshAnnot(p, a));
  if (state.tool === 'edittext') ensureTextItems(p);
}

function getSelected() {
  if (!state.selected) return null;
  const p = pageById(state.selected.pageId);
  const a = p && p.annots.find((x) => x.id === state.selected.id);
  return a ? { p, a } : null;
}

function select(pageId, id) {
  state.selected = pageId ? { pageId, id } : null;
  drawSelection();
  syncProps();
  updateButtons();
}

function drawSelection() {
  viewer.querySelectorAll('.selbox, .handle').forEach((n) => n.remove());
  const sel = getSelected();
  if (!sel) return;
  const { p, a } = sel;
  const pe = pageEls.get(p.id);
  if (!pe) return;
  const S = state.scale;
  let x, y, w, h;
  if (a.type === 'text') {
    const t = pe.layer.querySelector(`.annot[data-id="${a.id}"] .text`);
    if (!t) return;
    if (!a.text && a.cover) {
      x = a.cover.x * S; y = a.cover.y * S; w = a.cover.w * S; h = a.cover.h * S;
    } else {
      x = t.offsetLeft; y = t.offsetTop; w = t.offsetWidth; h = t.offsetHeight;
    }
  } else if (a.type === 'path') {
    const xs = a.points.map((q) => q[0]), ys = a.points.map((q) => q[1]);
    const m = a.width / 2;
    x = (Math.min(...xs) - m) * S; y = (Math.min(...ys) - m) * S;
    w = (Math.max(...xs) + m) * S - x; h = (Math.max(...ys) + m) * S - y;
  } else {
    x = Math.min(a.x1, a.x2) * S; y = Math.min(a.y1, a.y2) * S;
    w = Math.abs(a.x2 - a.x1) * S; h = Math.abs(a.y2 - a.y1) * S;
  }
  const box = el('div', 'selbox');
  Object.assign(box.style, { left: x - 4 + 'px', top: y - 4 + 'px', width: w + 8 + 'px', height: h + 8 + 'px' });
  pe.layer.append(box);
  if (BOX_TYPES.includes(a.type)) {
    const ends = a.type === 'line' || a.type === 'arrow' ? ['1', '2'] : ['2'];
    for (const k of ends) {
      const hd = el('div', 'handle');
      hd.dataset.h = k;
      hd.style.left = a['x' + k] * S + 'px';
      hd.style.top = a['y' + k] * S + 'px';
      pe.layer.append(hd);
    }
  }
}

function deleteSelected() {
  const sel = getSelected();
  if (!sel) return;
  commitEdit();
  pushHistory();
  sel.p.annots = sel.p.annots.filter((x) => x.id !== sel.a.id);
  select(null);
  drawAnnots(sel.p);
}

// ---------------------------------------------------------------- existing text detection

async function getLines(p) {
  const src = state.sources[p.src];
  if (src.lines[p.index]) return src.lines[p.index];
  const page = await src.doc.getPage(p.index + 1);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const lines = [];
  for (const item of tc.items) {
    if (!item.str || !item.str.trim()) continue;
    const m = pdfjsLib.Util.transform(vp.transform, item.transform);
    const fh = Math.hypot(m[2], m[3]);
    if (fh < 2 || Math.abs(Math.atan2(m[1], m[0])) > 0.02) continue; // skip rotated or tiny text
    const fam = (tc.styles[item.fontName]?.fontFamily || '').toLowerCase();
    const font = fam.includes('mono') ? 'Courier' : fam.includes('sans') ? 'Helvetica' : fam.includes('serif') ? 'Times' : 'Helvetica';
    const x = m[4], y = m[5], w = item.width;
    const last = lines[lines.length - 1];
    const gap = last ? x - (last.x + last.w) : 0;
    if (last && last.font === font && Math.abs(last.y - y) < fh * 0.15 && Math.abs(last.fh - fh) < 0.5
        && gap > -fh * 0.3 && gap < fh * 1.2) {
      const space = gap > fh * 0.18 && !/\s$/.test(last.str) && !/^\s/.test(item.str);
      last.str += (space ? ' ' : '') + item.str;
      last.w = x + w - last.x;
      last.css[item.fontName] = (last.css[item.fontName] || 0) + item.str.length;
    } else {
      lines.push({ x, y, w, fh, str: item.str, font, css: { [item.fontName]: item.str.length } });
    }
  }

  // Work out which font each line is really set in, so edits can match it.
  try {
    const loaded = () => new Set([...document.fonts].map((f) => f.family.replace(/^["']|["']$/g, '')));
    let have = loaded();
    if (lines.some((ln) => Object.keys(ln.css).some((n) => !have.has(n)))) {
      await page.getOperatorList(); // makes pdf.js register the page's fonts with the browser
      have = loaded();
    }
    src.lib ??= PDFDocument.load(src.bytes, { ignoreEncryption: true }).catch(() => null);
    const lib = await src.lib;
    const found = lib
      ? stripText(lib, lib.getPage(p.index), lines.map(lineTarget), vp.transform, { dryRun: true }).fonts
      : [];
    lines.forEach((ln, i) => {
      const css = Object.entries(ln.css).sort((a, b) => b[1] - a[1])[0][0];
      const d = found[i] ? describeFont(found[i].dict) : null;
      if (d) ln.font = d.generic;
      ln.face = {
        css: have.has(css) ? css : '',
        family: d ? d.family : '', ps: d ? d.name : '', bold: !!d?.bold, italic: !!d?.italic,
      };
      // Characters the line's own font can write; anything else needs another font when saving.
      ln.enc = found[i] ? fontEncoder(found[i].dict, found[i].info) : null;
      const space = ln.enc?.get(32);
      if (space !== undefined) ln.face.space = found[i].info.w(space);
      else if (ln.enc && ln.enc.size > 3) {
        // A fixed-width font without a space glyph: a space is as wide as any other character.
        const ws = [...ln.enc.values()].map((code) => found[i].info.w(code));
        if (ws[0] > 0.05 && ws.every((w) => Math.abs(w - ws[0]) < 0.002)) ln.face.space = ws[0];
      }
    });
  } catch (err) {
    console.error(err);
  }
  src.lines[p.index] = lines;
  return lines;
}

const lineTarget = (ln) => ({ x0: ln.x - 1, x1: ln.x + ln.w + 1, y: ln.y, tol: Math.max(1, ln.fh * 0.2) });

const lineBox = (ln) => ({ x: ln.x - 1, y: ln.y - ln.fh * 0.92, w: ln.w + 2, h: ln.fh * 1.22 });

async function ensureTextItems(p) {
  const pe = pageEls.get(p.id);
  if (!pe || p.src == null) return;
  let lines;
  try {
    lines = await getLines(p);
  } catch (err) {
    console.error(err);
    return;
  }
  const now = pageById(p.id);
  if (pageEls.get(p.id) !== pe || !now) return;
  pe.layer.querySelectorAll('.titem').forEach((n) => n.remove());
  const used = new Set(now.annots.map((a) => a.lineKey).filter((k) => k != null));
  const S = state.scale;
  lines.forEach((ln, i) => {
    if (used.has(i)) return;
    const b = lineBox(ln);
    const d = el('div', 'titem');
    d.dataset.line = i;
    Object.assign(d.style, { left: b.x * S + 'px', top: b.y * S + 'px', width: b.w * S + 'px', height: b.h * S + 'px' });
    pe.layer.prepend(d);
  });
}

/** Estimate background and ink colour of a region from the rendered page. */
function sampleColors(p, box) {
  const fallback = { bg: '#ffffff', fg: '#000000' };
  const cv = pageEls.get(p.id)?.canvas;
  if (!cv || !cv.width || p.src == null) return fallback;
  const k = cv.width / p.w;
  const x = clamp(Math.floor(box.x * k), 0, cv.width - 1), y = clamp(Math.floor(box.y * k), 0, cv.height - 1);
  const w = Math.min(cv.width - x, Math.ceil(box.w * k)), h = Math.min(cv.height - y, Math.ceil(box.h * k));
  if (w < 2 || h < 2) return fallback;
  let data;
  try {
    data = cv.getContext('2d').getImageData(x, y, w, h).data;
  } catch {
    return fallback;
  }
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 20000)));
  const counts = new Map();
  for (let yy = 0; yy < h; yy += step) {
    for (let xx = 0; xx < w; xx += step) {
      const i = (yy * w + xx) * 4;
      const key = ((data[i] >> 2) << 12) | ((data[i + 1] >> 2) << 6) | (data[i + 2] >> 2);
      const c = counts.get(key);
      if (c) c.n++;
      else counts.set(key, { n: 1, r: data[i], g: data[i + 1], b: data[i + 2] });
    }
  }
  let bg = null;
  for (const c of counts.values()) if (!bg || c.n > bg.n) bg = c;
  let fg = null, far = 0;
  for (const c of counts.values()) {
    const d = Math.abs(c.r - bg.r) + Math.abs(c.g - bg.g) + Math.abs(c.b - bg.b);
    if (d > far) { far = d; fg = c; }
  }
  const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('');
  const lum = bg.r * 0.299 + bg.g * 0.587 + bg.b * 0.114;
  return { bg: hex(bg), fg: fg && far > 90 ? hex(fg) : lum > 128 ? '#000000' : '#ffffff' };
}

// ---------------------------------------------------------------- text editing

function startEdit(p, a, isNew = false) {
  commitEdit();
  const pe = pageEls.get(p.id);
  const t = pe?.layer.querySelector(`.annot[data-id="${a.id}"] .text`);
  if (!t) return;
  state.editing = { pageId: p.id, id: a.id, el: t, orig: a.text, isNew };
  select(null);
  t.classList.add('editing');
  try { t.contentEditable = 'plaintext-only'; } catch { t.contentEditable = 'true'; }
  t.addEventListener('blur', commitEdit, { once: true });
  t.focus();
  const r = document.createRange();
  r.selectNodeContents(t);
  if (isNew || !a.cover) r.collapse(false);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
}

function commitEdit(event) {
  const ed = state.editing;
  if (!ed) return;
  state.editing = null;
  ed.el.classList.remove('editing');
  ed.el.contentEditable = 'false';
  const p = pageById(ed.pageId);
  const a = p && p.annots.find((x) => x.id === ed.id);
  if (!a) return;
  const text = ed.el.innerText.replace(/\r/g, '').replace(/\n$/, '');
  // Leaving an untouched PDF line for a toolbar control (font, size, colour) keeps it
  // selected so it can be restyled without retyping it.
  const toToolbar = !!(event && event.relatedTarget && event.relatedTarget.closest && event.relatedTarget.closest('#toolbar'));
  if (ed.isNew && text === ed.orig && !(a.cover && (toToolbar || ed.styled))) {
    // Nothing typed (or existing text left unchanged): drop the annotation again.
    p.annots = p.annots.filter((x) => x.id !== a.id);
    undoStack.pop();
    drawAnnots(p);
    updateButtons();
    syncProps();
    return;
  }
  if (!ed.isNew && text === '' && !a.cover) {
    pushHistory();
    p.annots = p.annots.filter((x) => x.id !== a.id);
    drawAnnots(p);
    syncProps();
    return;
  }
  if (text !== ed.orig) {
    if (!ed.isNew) pushHistory();
    a.text = text;
  }
  refreshAnnot(p, a);
  select(p.id, a.id);
}

// ---------------------------------------------------------------- pointer interaction

function toLocal(e, p) {
  const sheet = pageEls.get(p.id).sheet;
  const r = sheet.getBoundingClientRect();
  const t = (p.rot * Math.PI) / 180;
  const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const lx = dx * Math.cos(t) + dy * Math.sin(t), ly = -dx * Math.sin(t) + dy * Math.cos(t);
  const S = state.scale;
  return { x: (lx + (p.w * S) / 2) / S, y: (ly + (p.h * S) / 2) / S };
}

function onPointerDown(e) {
  const sheet = e.target.closest('.sheet');
  if (!sheet || e.button !== 0) return;
  const p = pageById(sheet.dataset.page);
  if (!p) return;
  if (state.editing) {
    if (e.target.closest('.text.editing')) return;
    commitEdit();
  }
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  const pt = toLocal(e, p);
  const tool = state.tool;
  const root = e.target.closest('.annot');
  const hit = root && p.annots.find((x) => x.id === root.dataset.id);
  const begin = (d) => {
    drag = { pageId: p.id, start: pt, moved: false, ...d };
    sheet.setPointerCapture(e.pointerId);
  };

  if (e.target.classList.contains('handle')) {
    const sel = getSelected();
    if (sel) begin({ kind: 'resize', id: sel.a.id, end: e.target.dataset.h, orig: { ...sel.a } });
    return;
  }
  if (tool === 'select') {
    if (hit) {
      select(p.id, hit.id);
      begin({ kind: 'move', id: hit.id, orig: { ...hit } });
    } else {
      select(null);
    }
    return;
  }
  if (tool === 'text' || tool === 'edittext') {
    if (hit && hit.type === 'text') { startEdit(p, hit); return; }
    const ti = e.target.closest('.titem');
    if (ti) {
      const i = Number(ti.dataset.line);
      const ln = state.sources[p.src].lines[p.index][i];
      const box = lineBox(ln);
      const { bg, fg } = sampleColors(p, box);
      pushHistory();
      const a = {
        id: uid(), type: 'text', x: ln.x, y: 0, text: ln.str,
        size: f2(ln.fh), color: fg, font: ln.font, cover: { ...box, color: bg }, lineKey: i,
      };
      // face0 remembers the detected font, so it can be picked again after trying another one.
      if (ln.face) {
        a.face = a.face0 = { ...ln.face, generic: ln.font };
        a.bold = ln.face.bold;
        a.italic = ln.face.italic;
      }
      a.base = measureBaseline(a);
      a.y = ln.y - a.base * ln.fh;
      p.annots.push(a);
      ti.remove();
      refreshAnnot(p, a);
      startEdit(p, a, true);
      return;
    }
    if (tool === 'text') {
      pushHistory();
      const a = {
        id: uid(), type: 'text', x: pt.x, y: pt.y - style.size * 0.6, text: '',
        size: style.size, color: colors.text, font: style.font,
        bold: !!style.bold, italic: !!style.italic, underline: !!style.underline,
      };
      p.annots.push(a);
      refreshAnnot(p, a);
      startEdit(p, a, true);
    }
    return;
  }
  select(null);
  let a;
  if (tool === 'draw') {
    a = { id: uid(), type: 'path', points: [[pt.x, pt.y]], color: colors.draw, width: style.width };
  } else if (DRAG_TOOLS.includes(tool)) {
    a = { id: uid(), type: tool, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y, color: colors[colorGroup(tool)] };
    if (tool !== 'highlight' && tool !== 'whiteout') a.width = style.width;
  } else {
    return;
  }
  pushHistory();
  p.annots.push(a);
  refreshAnnot(p, a);
  begin({ kind: 'create', id: a.id });
}

function onPointerMove(e) {
  if (!drag) return;
  const p = pageById(drag.pageId);
  const a = p && p.annots.find((x) => x.id === drag.id);
  if (!a) { drag = null; return; }
  const pt = toLocal(e, p);
  const dx = pt.x - drag.start.x, dy = pt.y - drag.start.y;
  const o = drag.orig;

  if (drag.kind === 'create') {
    drag.moved = true;
    if (a.type === 'path') {
      const last = a.points[a.points.length - 1];
      if (Math.hypot(pt.x - last[0], pt.y - last[1]) < 0.7 / state.scale) return;
      a.points.push([pt.x, pt.y]);
    } else {
      a.x2 = pt.x;
      a.y2 = pt.y;
      if (e.shiftKey && (a.type === 'line' || a.type === 'arrow')) {
        if (Math.abs(dx) > Math.abs(dy)) a.y2 = a.y1; else a.x2 = a.x1;
      }
    }
    refreshAnnot(p, a);
    return;
  }

  if (!drag.moved) {
    if (Math.hypot(dx, dy) * state.scale < 2) return;
    drag.moved = true;
    pushHistory();
  }
  if (drag.kind === 'move') {
    if (a.type === 'text') {
      a.x = o.x + dx; a.y = o.y + dy;
    } else if (a.type === 'path') {
      a.points = o.points.map(([x, y]) => [x + dx, y + dy]);
    } else {
      a.x1 = o.x1 + dx; a.y1 = o.y1 + dy; a.x2 = o.x2 + dx; a.y2 = o.y2 + dy;
    }
  } else if (drag.kind === 'resize') {
    if (drag.end === '1') {
      a.x1 = o.x1 + dx; a.y1 = o.y1 + dy;
    } else if (a.type === 'image' && !e.shiftKey) {
      const ratio = (o.y2 - o.y1) / (o.x2 - o.x1);
      const w = Math.max(8, o.x2 - o.x1 + dx);
      a.x2 = o.x1 + w; a.y2 = o.y1 + w * ratio;
    } else if (a.type === 'line' || a.type === 'arrow') {
      a.x2 = o.x2 + dx; a.y2 = o.y2 + dy;
    } else {
      a.x2 = Math.max(o.x1 + 4, o.x2 + dx); a.y2 = Math.max(o.y1 + 4, o.y2 + dy);
    }
  }
  refreshAnnot(p, a);
  drawSelection();
}

function onPointerUp() {
  if (!drag) return;
  const d = drag;
  drag = null;
  const p = pageById(d.pageId);
  const a = p && p.annots.find((x) => x.id === d.id);
  if (!a || d.kind !== 'create') return;
  if (a.type !== 'path') {
    const tooSmall = a.type === 'line' || a.type === 'arrow'
      ? Math.hypot(a.x2 - a.x1, a.y2 - a.y1) < 3
      : Math.abs(a.x2 - a.x1) < 3 || Math.abs(a.y2 - a.y1) < 3;
    if (tooSmall) {
      p.annots = p.annots.filter((x) => x.id !== a.id);
      undoStack.pop();
      drawAnnots(p);
      updateButtons();
      return;
    }
    if (a.type !== 'line' && a.type !== 'arrow') {
      [a.x1, a.x2] = [Math.min(a.x1, a.x2), Math.max(a.x1, a.x2)];
      [a.y1, a.y2] = [Math.min(a.y1, a.y2), Math.max(a.y1, a.y2)];
    }
  }
  refreshAnnot(p, a);
}

viewer.addEventListener('pointerdown', onPointerDown);
viewer.addEventListener('pointermove', onPointerMove);
viewer.addEventListener('pointerup', onPointerUp);
viewer.addEventListener('pointercancel', onPointerUp);
viewer.addEventListener('mousedown', (e) => {
  // Keep focus and native selection under our control while working on a page.
  if (e.target.closest('.sheet') && !e.target.closest('.text.editing')) e.preventDefault();
});
viewer.addEventListener('dblclick', (e) => {
  if (!e.target.closest('.sheet') || state.tool !== 'select') return;
  const sel = getSelected();
  if (sel && sel.a.type === 'text') startEdit(sel.p, sel.a);
});

// ---------------------------------------------------------------- page operations

viewer.addEventListener('click', (e) => {
  const b = e.target.closest('.page-head button');
  if (!b) return;
  const id = b.closest('.page-wrap').dataset.page;
  const i = state.pages.findIndex((p) => p.id === id);
  if (i < 0) return;
  commitEdit();
  pushHistory();
  const pages = state.pages;
  const p = pages[i];
  switch (b.dataset.act) {
    case 'rotl': p.rot = (p.rot + 270) % 360; break;
    case 'rotr': p.rot = (p.rot + 90) % 360; break;
    case 'up': [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]]; break;
    case 'down': [pages[i + 1], pages[i]] = [pages[i], pages[i + 1]]; break;
    case 'dup':
      pages.splice(i + 1, 0, { ...p, id: uid(), annots: p.annots.map((a) => ({ ...a, id: uid() })) });
      break;
    case 'blank': {
      const swap = p.rot % 180 !== 0;
      pages.splice(i + 1, 0, {
        id: uid(), src: null, index: 0, w: swap ? p.h : p.w, h: swap ? p.w : p.h,
        vt: null, nrot: 0, rot: 0, annots: [],
      });
      break;
    }
    case 'del': pages.splice(i, 1); break;
  }
  select(null);
  buildPages();
});

thumbs.addEventListener('click', (e) => {
  const t = e.target.closest('.thumb');
  if (t) pageEls.get(t.dataset.page)?.wrap.scrollIntoView({ block: 'start' });
});

// ---------------------------------------------------------------- toolbar

function setTool(tool) {
  commitEdit();
  state.tool = tool;
  viewer.dataset.tool = tool;
  document.querySelectorAll('#tools [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  if (tool !== 'select') select(null);
  syncProps();
  if (tool === 'edittext') {
    for (const id of visible) {
      const p = pageById(id);
      if (p) ensureTextItems(p);
    }
  }
}

const ORIGINAL_FONT = '__original';
const faceLabel = (f) => [f.family || f.ps || 'Original font', f.bold ? 'Bold' : '', f.italic ? 'Italic' : ''].filter(Boolean).join(' ');

/** The text being typed in, if any, otherwise the selected item. */
function activeItem() {
  if (state.editing) {
    const p = pageById(state.editing.pageId);
    const a = p && p.annots.find((x) => x.id === state.editing.id);
    if (a) return { p, a };
  }
  return getSelected();
}

function syncProps() {
  const a = activeItem()?.a;
  $('#prop-color').value = (a && a.color) || colors[colorGroup(state.tool)];
  $('#prop-size').value = a?.size ?? style.size;
  $('#prop-width').value = a?.width ?? style.width;
  // Text taken from the PDF offers its own detected font, and shows it as the current choice.
  const fontSel = $('#prop-font');
  let orig = fontSel.querySelector(`option[value="${ORIGINAL_FONT}"]`);
  if (a?.face0) {
    if (!orig) { orig = new Option('', ORIGINAL_FONT); fontSel.prepend(orig); }
    orig.textContent = faceLabel(a.face || a.face0) + ' (from PDF)';
  } else if (orig) {
    orig.remove();
  }
  fontSel.value = a?.face ? ORIGINAL_FONT : a?.font ?? style.font;
  const isText = a && a.type === 'text';
  for (const key of TEXT_STYLES) {
    const on = isText ? !!a[key] : !a && !!style[key];
    const btn = $('#prop-' + key);
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

const TEXT_STYLES = ['bold', 'italic', 'underline'];

/**
 * After bold or italic changes on text that follows a font detected in the PDF: the
 * embedded font only exists in its own weight and slant, so any other combination uses
 * the same family in the new style instead. The baseline stays where it is.
 */
function restyleFace(a) {
  if (!a.face) return;
  const f0 = a.face0 || a.face;
  const baselineY = a.y + (a.base ?? BASELINE[a.font]) * a.size;
  a.face = a.bold === f0.bold && a.italic === f0.italic && !f0.derived
    ? f0
    : { css: '', family: f0.family, ps: '', bold: a.bold, italic: a.italic, generic: f0.generic, derived: true };
  a.base = measureBaseline(a);
  a.y = baselineY - a.base * a.size;
}

function applyProp(key, value) {
  const sel = activeItem();
  // One undo step per change; while typing, style changes join that edit.
  const record = () => {
    const ed = state.editing;
    if (ed) {
      if (!ed.styled) { if (!ed.isNew) pushHistory(); ed.styled = true; }
    } else if (!propDirty) {
      pushHistory();
      propDirty = true;
    }
  };
  if (key === 'font' && value === ORIGINAL_FONT) {
    // Back to the font detected in the PDF, keeping the baseline where it is.
    const a = sel?.a;
    if (!a || !a.face0 || a.face === a.face0) return;
    record();
    const baselineY = a.y + (a.base ?? BASELINE[a.font]) * a.size;
    a.face = a.face0;
    a.font = a.face0.generic;
    a.bold = a.face0.bold;
    a.italic = a.face0.italic;
    a.base = measureBaseline(a);
    a.y = baselineY - a.base * a.size;
    refreshAnnot(sel.p, a);
    drawSelection();
    syncProps();
    return;
  }
  if (key === 'color') colors[colorGroup(sel ? sel.a.type : state.tool)] = value;
  else style[key] = value;
  const isStyle = TEXT_STYLES.includes(key);
  if (!sel || !(isStyle ? sel.a.type === 'text' : key in sel.a)) return;
  record();
  sel.a[key] = value;
  if (key === 'font' && sel.a.face) {
    // Choosing a font by hand overrides matching the original one; keep the baseline where it is.
    const baselineY = sel.a.y + (sel.a.base ?? BASELINE[value]) * sel.a.size;
    sel.a.face = undefined;
    sel.a.base = undefined;
    sel.a.y = baselineY - BASELINE[value] * sel.a.size;
  }
  if (key === 'bold' || key === 'italic') restyleFace(sel.a);
  refreshAnnot(sel.p, sel.a);
  drawSelection();
}

/** Flip bold, italic or underline on the active text (or for the next text added). */
function toggleStyle(key) {
  const a = activeItem()?.a;
  const current = a && a.type === 'text' ? !!a[key] : !!style[key];
  applyProp(key, !current);
  propDirty = false;
  syncProps();
}
for (const key of TEXT_STYLES) {
  const btn = $('#prop-' + key);
  btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the caret in the text being typed
  btn.addEventListener('click', () => toggleStyle(key));
}

function bindProp(sel, key, parse) {
  const input = $(sel);
  input.addEventListener('input', () => {
    const v = parse(input);
    if (v != null) applyProp(key, v);
  });
  input.addEventListener('change', () => { propDirty = false; });
}
const num = (input) => {
  const v = parseFloat(input.value);
  return Number.isFinite(v) ? clamp(v, Number(input.min), Number(input.max)) : null;
};
bindProp('#prop-color', 'color', (i) => i.value);
bindProp('#prop-size', 'size', num);
bindProp('#prop-width', 'width', num);
bindProp('#prop-font', 'font', (i) => i.value);

function updateButtons() {
  const has = state.pages.length > 0;
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
  $('#btn-delete').disabled = !getSelected();
  $('#btn-save').disabled = !has;
  $('#btn-append').disabled = !state.sources.length;
}

function setScale(s) {
  commitEdit();
  const ratio = viewer.scrollHeight ? viewer.scrollTop / viewer.scrollHeight : 0;
  state.scale = clamp(Math.round(s * 100) / 100, 0.25, 4);
  buildPages();
  viewer.scrollTop = ratio * viewer.scrollHeight;
}

function currentPage() {
  const mid = viewer.getBoundingClientRect().top + viewer.clientHeight / 2;
  let best = null, bestDist = Infinity;
  for (const p of state.pages) {
    const r = pageEls.get(p.id).sheet.getBoundingClientRect();
    const dist = mid < r.top ? r.top - mid : mid > r.bottom ? mid - r.bottom : 0;
    if (dist < bestDist) { best = p; bestDist = dist; }
  }
  return best;
}

async function insertImage(file) {
  const p = currentPage();
  if (!file || !p) return;
  try {
    let src = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(file);
    });
    const img = new Image();
    img.src = src;
    await img.decode();
    if (!/^data:image\/(png|jpeg)/.test(src)) {
      const c = el('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      src = c.toDataURL('image/png');
    }
    const w = Math.min(img.naturalWidth * 0.75, p.w * 0.5);
    const h = w * (img.naturalHeight / img.naturalWidth);
    commitEdit();
    pushHistory();
    const a = { id: uid(), type: 'image', x1: (p.w - w) / 2, y1: (p.h - h) / 2, x2: (p.w + w) / 2, y2: (p.h + h) / 2, src };
    p.annots.push(a);
    refreshAnnot(p, a);
    setTool('select');
    select(p.id, a.id);
  } catch (err) {
    console.error(err);
    toast('Could not read that image.');
  }
}

$('#tools').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tool]');
  if (b) setTool(b.dataset.tool);
});
const pick = (id, fn) => {
  const input = $(id);
  input.addEventListener('change', () => {
    const f = input.files[0];
    input.value = '';
    fn(f);
  });
  return () => input.click();
};
const pickPdf = pick('#file-pdf', openFile);
const pickAppend = pick('#file-append', appendFile);
const pickImage = pick('#file-image', insertImage);
$('#btn-open').onclick = pickPdf;
$('#btn-open-2').onclick = pickPdf;
$('#btn-append').onclick = pickAppend;
$('#btn-image').onclick = () => (state.pages.length ? pickImage() : toast('Open a PDF first.'));
$('#btn-undo').onclick = () => restore(undoStack, redoStack);
$('#btn-redo').onclick = () => restore(redoStack, undoStack);
$('#btn-delete').onclick = deleteSelected;
$('#btn-zoom-in').onclick = () => setScale(state.scale * 1.2);
$('#btn-zoom-out').onclick = () => setScale(state.scale / 1.2);
$('#btn-fit').onclick = () => state.pages.length && setScale(fitScale());
$('#btn-save').onclick = () => savePdf();

const TOOL_KEYS = { v: 'select', t: 'text', e: 'edittext', d: 'draw', h: 'highlight', w: 'whiteout', r: 'rect', o: 'ellipse', l: 'line', a: 'arrow' };
document.addEventListener('keydown', (e) => {
  const typing = e.target.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (e.key === 'Escape') {
    if (state.editing) state.editing.el.blur();
    else select(null);
    return;
  }
  if (mod && k === 's') { e.preventDefault(); if (state.pages.length) savePdf(); return; }
  if (mod && k === 'o') { e.preventDefault(); pickPdf(); return; }
  const styleKey = mod && !e.shiftKey && !e.altKey ? { b: 'bold', i: 'italic', u: 'underline' }[k] : null;
  if (styleKey && (!typing || state.editing)) {
    const item = activeItem();
    if (item && item.a.type === 'text') { e.preventDefault(); toggleStyle(styleKey); return; }
  }
  if (typing) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? restore(redoStack, undoStack) : restore(undoStack, redoStack); return; }
  if (mod && k === 'y') { e.preventDefault(); restore(redoStack, undoStack); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
  if (!mod && !e.altKey && TOOL_KEYS[k]) setTool(TOOL_KEYS[k]);
});

// Drag and drop
window.addEventListener('dragover', (e) => { e.preventDefault(); viewer.classList.add('dragover'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) viewer.classList.remove('dragover'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  viewer.classList.remove('dragover');
  const f = e.dataTransfer.files[0];
  if (!f) return;
  if (f.type.startsWith('image/')) {
    if (state.pages.length) insertImage(f);
  } else if (state.pages.length && e.shiftKey) {
    appendFile(f);
  } else {
    openFile(f);
  }
});
window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });

// ---------------------------------------------------------------- export

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const inv = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
const hexRgb = (hex) => rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255);

// Installed fonts (Local Font Access API), used for typed characters that the PDF's
// own font does not contain. null until the user has granted access.
let localFonts = null;

/** True if some edited line contains a character its original font cannot write. */
function needsSystemFont() {
  return state.pages.some((p) => p.annots.some((a) => {
    if (a.type !== 'text' || !a.face || a.lineKey == null || !a.text) return false;
    if (a.face.derived) return true; // restyled: the embedded font does not have this weight or slant
    const enc = state.sources[p.src]?.lines[p.index]?.[a.lineKey]?.enc;
    if (!enc) return true;
    for (const ch of a.text) if (ch !== '\n' && !enc.has(ch.codePointAt(0))) return true;
    return false;
  }));
}

/** Ask the browser for the installed fonts. Must run straight from a click. */
async function loadSystemFonts() {
  if (localFonts || !window.queryLocalFonts || !needsSystemFont()) return;
  try {
    localFonts = await window.queryLocalFonts();
  } catch (err) {
    console.warn('Installed fonts are not available:', err);
  }
}

async function buildPdf() {
  const out = await PDFDocument.create();
  if (window.fontkit) out.registerFontkit(window.fontkit);
  const pages = state.pages;
  const copies = new Array(pages.length);

  for (let si = 0; si < state.sources.length; si++) {
    const idxs = pages.map((p, i) => (p.src === si ? i : -1)).filter((i) => i >= 0);
    if (!idxs.length) continue;
    const doc = await PDFDocument.load(state.sources[si].bytes, { ignoreEncryption: true });
    // A page used more than once needs a separate copy pass so each copy is independent.
    // So does a page with replaced text: its content is rewritten in place, which must
    // not touch streams shared with other pages.
    const seen = new Set(), first = [], repeats = [];
    for (const i of idxs) {
      const own = seen.has(pages[i].index) || pages[i].annots.some((a) => a.lineKey != null || a.type === 'whiteout');
      (own ? repeats : first).push(i);
      seen.add(pages[i].index);
    }
    const batch = await out.copyPages(doc, first.map((i) => pages[i].index));
    first.forEach((pi, k) => { copies[pi] = batch[k]; });
    for (const pi of repeats) [copies[pi]] = await out.copyPages(doc, [pages[pi].index]);
  }

  const fonts = {}, charsets = {}, images = new Map();
  let replaced = false;
  let covered = 0; // edited lines whose original text could not be removed
  let substituted = false; // some typed characters are not in the line's original font
  let partlyCovered = 0; // images partly under a whiteout box that could not be cut
  const getFont = async (name) => {
    if (!fonts[name]) {
      fonts[name] = await out.embedFont(name);
      charsets[name] = new Set(fonts[name].getCharacterSet());
    }
    return fonts[name];
  };
  const systemKeys = new Map(); // postscript name -> key into fonts, or null if it cannot be embedded
  const getSystemFont = async (face) => {
    const fd = window.fontkit ? findLocalFont(localFonts, face) : null;
    if (!fd) return null;
    const key = 'system:' + fd.postscriptName;
    if (!systemKeys.has(key)) {
      let ok = false;
      try {
        const data = new Uint8Array(await (await fd.blob()).arrayBuffer());
        fonts[key] = await out.embedFont(data, { subset: true });
        charsets[key] = new Set(fonts[key].getCharacterSet());
        ok = true;
      } catch (err) {
        console.error('Could not embed installed font ' + fd.fullName, err);
      }
      systemKeys.set(key, ok ? key : null);
    }
    return systemKeys.get(key);
  };
  const encodable = (name, s) => {
    let res = '';
    for (const ch of s) {
      if (charsets[name].has(ch.codePointAt(0))) res += ch;
      else if (ch === '\t') res += '    ';
      else { res += '?'; replaced = true; }
    }
    return res;
  };
  const getImage = async (src) => {
    if (!images.has(src)) {
      const bytes = Uint8Array.from(atob(src.slice(src.indexOf(',') + 1)), (c) => c.charCodeAt(0));
      images.set(src, src.startsWith('data:image/png') ? await out.embedPng(bytes) : await out.embedJpg(bytes));
    }
    return images.get(src);
  };

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const pg = copies[i] ? out.addPage(copies[i]) : out.addPage([p.w, p.h]);

    // Take the original text of edited lines out of the page content. Lines that
    // cannot be removed fall back to being covered.
    const stripped = new Set();
    const originals = new Map(); // annotation id -> { key, enc, info } for the line's own font
    const edits = p.annots.filter((a) => a.lineKey != null && copies[i]);
    // Whiteout boxes: whatever is under them is taken out of the page, not just hidden.
    const boxes = !copies[i] ? [] : p.annots.filter((a) => a.type === 'whiteout').map((a) => ({
      x0: Math.min(a.x1, a.x2), y0: Math.min(a.y1, a.y2),
      x1: Math.max(a.x1, a.x2), y1: Math.max(a.y1, a.y2), color: a.color,
    }));
    if (edits.length || boxes.length) {
      const lines = state.sources[p.src].lines[p.index] || [];
      const targets = [], owners = [];
      for (const a of edits) {
        const ln = lines[a.lineKey];
        if (!ln) continue;
        targets.push(lineTarget(ln));
        owners.push(a);
      }
      const { counts, fonts: lineFonts, erase } = stripText(out, pg, targets, p.vt, { erase: boxes });
      if (boxes.length) {
        const original = await state.sources[p.src].doc.getPage(p.index + 1);
        partlyCovered += erase.leftovers + await blankImages(out, original, erase, boxes, p.vt);
        removeAnnotations(out, pg, boxes, p.vt);
      }
      const keys = new Map();
      counts.forEach((n, k) => {
        if (n > 0) stripped.add(owners[k].id);
        const f = lineFonts[k];
        if (!f || !f.ref || !owners[k].face || owners[k].face.derived) return;
        try {
          const enc = fontEncoder(f.dict, f.info);
          if (!enc) return;
          if (!keys.has(f.dict)) keys.set(f.dict, pg.node.newFontDictionary('Orig', f.ref));
          originals.set(owners[k].id, { key: keys.get(f.dict), enc, info: f.info });
        } catch (err) {
          console.error(err);
        }
      });
      covered += edits.length - stripped.size;
    }

    if (p.annots.length) {
      // Draw in "view space" (origin bottom-left of the page as displayed, y up),
      // mapped back to the page's own coordinate system so rotated pages and offset boxes work.
      pg.node.normalize?.();
      const M = p.vt ? mul(inv(p.vt), [1, 0, 0, -1, 0, p.h]) : [1, 0, 0, 1, 0, 0];
      pg.pushOperators(pushGraphicsState(), concatTransformationMatrix(...M));
      const fillRect = (b, color) => pg.drawRectangle({ x: b.x, y: p.h - b.y - b.h, width: b.w, height: b.h, color: hexRgb(color) });
      for (const a of p.annots) {
        if (a.type === 'text') {
          if (a.cover && !stripped.has(a.id)) fillRect(a.cover, a.cover.color);
          if (!a.text) continue;
          // Fallback font: for an edited line, the matching installed font if there is one,
          // otherwise the closest built-in font.
          const system = a.face ? await getSystemFont(a.face) : null;
          const std = system || stdFontName(a);
          const font = system ? fonts[system] : await getFont(std);
          const orig = originals.get(a.id);
          const color = hexRgb(a.color);
          const base = a.base ?? BASELINE[a.font];
          a.text.split('\n').forEach((line, n) => {
            const y = p.h - (a.y + base * a.size + n * a.size * LINE_HEIGHT);
            let x = a.x;
            // Characters the line's original font contains are written with that font;
            // anything else falls back to the closest built-in font.
            const runs = [];
            for (const ch of line) {
              const code = orig ? orig.enc.get(ch.codePointAt(0)) : undefined;
              const own = code !== undefined;
              // The original font has no space glyph but its space width is known: just move along.
              if (!own && ch === ' ' && orig && a.face?.space != null) {
                runs.push({ gap: a.face.space * a.size });
                continue;
              }
              let r = runs[runs.length - 1];
              if (!r || r.gap !== undefined || r.own !== own) runs.push(r = { own, codes: [], str: '' });
              if (own) r.codes.push(code);
              else { r.str += ch; if (a.face && !system && ch.trim()) substituted = true; }
            }
            for (const r of runs) {
              if (r.gap !== undefined) {
                x += r.gap;
              } else if (r.own) {
                const digits = orig.info.bytesPer * 2;
                const hex = r.codes.map((c) => c.toString(16).padStart(digits, '0')).join('');
                pg.pushOperators(
                  pushGraphicsState(), setFillingColor(color), beginText(),
                  setFontAndSize(orig.key, a.size), setTextMatrix(1, 0, 0, 1, x, y),
                  showText(PDFHexString.of(hex)), endText(), popGraphicsState(),
                );
                x += r.codes.reduce((sum, c) => sum + orig.info.w(c), 0) * a.size;
              } else {
                const s = encodable(std, r.str);
                if (!s) continue;
                pg.drawText(s, { x, y, size: a.size, font, color });
                x += font.widthOfTextAtSize(s, a.size);
              }
            }
            if (a.underline && x > a.x) {
              const uy = y - (UNDERLINE_OFFSET + UNDERLINE_THICKNESS / 2) * a.size;
              pg.drawLine({ start: { x: a.x, y: uy }, end: { x, y: uy }, thickness: UNDERLINE_THICKNESS * a.size, color });
            }
          });
        } else if (a.type === 'image') {
          pg.drawImage(await getImage(a.src), { x: a.x1, y: p.h - a.y2, width: a.x2 - a.x1, height: a.y2 - a.y1 });
        } else {
          for (const part of shapeParts(a)) {
            const o = { x: 0, y: p.h };
            if (part.fill) { o.color = hexRgb(part.fill); o.opacity = part.opacity ?? 1; }
            if (part.stroke) {
              o.borderColor = hexRgb(part.stroke);
              o.borderWidth = part.width;
              o.borderLineCap = LineCapStyle.Round;
            }
            if (part.blend) o.blendMode = BlendMode.Multiply;
            pg.pushOperators(setLineJoin(part.join === 'round' ? 1 : 0));
            pg.drawSvgPath(part.d, o);
          }
        }
      }
      pg.pushOperators(popGraphicsState());
    }
    const base = copies[i] ? pg.getRotation().angle : 0;
    if (p.rot) pg.setRotation(degrees((((base + p.rot) % 360) + 360) % 360));
  }
  return { bytes: await out.save(), replaced, covered, substituted, partlyCovered };
}

async function savePdf() {
  commitEdit();
  await loadSystemFonts(); // first, while the click still counts as a user action
  toast('Building PDF…', 0);
  try {
    const { bytes, replaced, covered, substituted, partlyCovered } = await buildPdf();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const link = el('a');
    link.href = url;
    link.download = state.fileName + '-edited.pdf';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    state.dirty = false;
    const notes = [];
    if (covered) {
      notes.push(`${covered} edited line${covered === 1 ? '' : 's'} could not be removed from the page and ${covered === 1 ? 'was' : 'were'} covered instead, so the original text is still in the file.`);
    }
    if (partlyCovered) {
      notes.push(`${partlyCovered} image${partlyCovered === 1 ? '' : 's'} partly under a whiteout box could not be cut and ${partlyCovered === 1 ? 'is' : 'are'} only covered, so the hidden part is still in the file.`);
    }
    if (substituted) {
      const why = !window.queryLocalFonts ? 'this browser cannot read installed fonts (Chrome and Edge can)'
        : !localFonts ? 'access to installed fonts was not granted'
          : 'no matching font is installed';
      notes.push(`Some text could not use the PDF's own font (it lacks those letters, or that weight or slant), and ${why}, so it uses a similar built-in font.`);
    }
    if (replaced) notes.push('Some characters are not available in the built-in fonts and were replaced with "?".');
    toast(notes.length ? 'Saved. ' + notes.join(' ') : 'Saved ' + link.download, notes.length ? 10000 : 3500);
  } catch (err) {
    console.error(err);
    toast('Could not build the PDF: ' + (err.message || err), 8000);
  }
}

// Exposed for automated checks.
window.__pdfEditor = { state, buildPdf, openFile, setTool, getLines, loadSystemFonts };

syncProps();
updateButtons();
