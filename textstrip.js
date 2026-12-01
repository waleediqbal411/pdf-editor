// Removes text from a page's content streams (and the form XObjects it uses) so that
// edited lines are genuinely replaced in the saved file instead of being painted over.
//
// The page content is interpreted just far enough to know where every shown string
// lands on the page. Strings that fall on a target line are swapped for an equivalent
// horizontal displacement, so any text that follows them keeps its exact position.

const {
  PDFName, PDFArray, PDFDict, PDFNumber, PDFRawStream, PDFRef,
  decodePDFRawStream, StandardFontEmbedder,
} = window.PDFLib;

const N = (s) => PDFName.of(s);
const IDENT = [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const numOf = (o, fallback = 0) => (o instanceof PDFNumber ? o.asNumber() : fallback);
const fmt = (n) => String(Number(n.toFixed(3)));

// ---------------------------------------------------------------- lexer

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const hexVal = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

class Lexer {
  constructor(bytes) {
    this.b = bytes;
    this.i = 0;
  }

  ascii(from, to) {
    let s = '';
    for (let k = from; k < to; k++) s += String.fromCharCode(this.b[k]);
    return s;
  }

  next() {
    const b = this.b, n = b.length;
    for (;;) {
      while (this.i < n && WS[b[this.i]]) this.i++;
      if (this.i < n && b[this.i] === 37) { // % comment
        while (this.i < n && b[this.i] !== 10 && b[this.i] !== 13) this.i++;
      } else break;
    }
    if (this.i >= n) return null;
    const start = this.i;
    const c = b[start];

    if (c === 40) return this.literal(start);
    if (c === 60) {
      if (b[start + 1] === 60) {
        this.i += 2;
        for (;;) {
          const t = this.next();
          if (!t || t.type === 'dictend') break;
        }
        return { type: 'dict', start, end: this.i };
      }
      return this.hex(start);
    }
    if (c === 62) {
      if (b[start + 1] === 62) { this.i += 2; return { type: 'dictend', start, end: this.i }; }
      this.i++;
      return { type: 'junk', start, end: this.i };
    }
    if (c === 91) {
      this.i++;
      const items = [];
      for (;;) {
        const t = this.next();
        if (!t || t.type === 'arrend') break;
        items.push(t);
      }
      return { type: 'arr', items, start, end: this.i };
    }
    if (c === 93) { this.i++; return { type: 'arrend', start, end: this.i }; }
    if (c === 47) {
      this.i++;
      while (this.i < n && !WS[b[this.i]] && !DELIM[b[this.i]]) this.i++;
      const raw = this.ascii(start + 1, this.i);
      const value = raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      return { type: 'name', value, start, end: this.i };
    }
    while (this.i < n && !WS[b[this.i]] && !DELIM[b[this.i]]) this.i++;
    if (this.i === start) { this.i++; return { type: 'junk', start, end: this.i }; }
    const s = this.ascii(start, this.i);
    if (NUMBER.test(s)) return { type: 'num', value: parseFloat(s), start, end: this.i };
    return { type: 'op', value: s, start, end: this.i };
  }

  literal(start) {
    const b = this.b, n = b.length, out = [];
    let i = start + 1, depth = 1;
    while (i < n) {
      let c = b[i++];
      if (c === 92) { // backslash
        c = b[i++];
        if (c === 110) out.push(10);
        else if (c === 114) out.push(13);
        else if (c === 116) out.push(9);
        else if (c === 98) out.push(8);
        else if (c === 102) out.push(12);
        else if (c >= 48 && c <= 55) {
          let v = c - 48;
          for (let k = 0; k < 2 && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
          out.push(v & 255);
        } else if (c === 13) { if (b[i] === 10) i++; } else if (c === 10) { /* line continuation */ } else if (c !== undefined) out.push(c);
      } else if (c === 40) { depth++; out.push(c); } else if (c === 41) {
        if (--depth === 0) break;
        out.push(c);
      } else out.push(c);
    }
    this.i = i;
    return { type: 'str', value: Uint8Array.from(out), start, end: i };
  }

  hex(start) {
    const b = this.b, n = b.length, out = [];
    let i = start + 1, hi = -1;
    while (i < n && b[i] !== 62) {
      const v = hexVal(b[i++]);
      if (v < 0) continue;
      if (hi < 0) hi = v;
      else { out.push(hi * 16 + v); hi = -1; }
    }
    if (hi >= 0) out.push(hi * 16);
    this.i = Math.min(n, i + 1);
    return { type: 'str', value: Uint8Array.from(out), start, end: this.i };
  }

  /** Skip the binary payload of an inline image; called right after the ID operator. */
  skipInlineImage() {
    const b = this.b, n = b.length;
    let j = this.i + 1;
    for (; j < n - 1; j++) {
      if (b[j] === 69 && b[j + 1] === 73 && WS[b[j - 1]] && (j + 2 >= n || WS[b[j + 2]])) break;
    }
    this.i = Math.min(n, j + 2);
  }
}

// ---------------------------------------------------------------- font widths

const fontCache = new WeakMap();
const stdCache = new Map();

function standardWidths(baseFont) {
  const n = baseFont || '';
  const bold = /bold/i.test(n), ital = /italic|oblique/i.test(n);
  let name;
  if (/courier/i.test(n)) name = 'Courier' + (bold || ital ? '-' + (bold ? 'Bold' : '') + (ital ? 'Oblique' : '') : '');
  else if (/times/i.test(n)) name = bold && ital ? 'Times-BoldItalic' : bold ? 'Times-Bold' : ital ? 'Times-Italic' : 'Times-Roman';
  else name = 'Helvetica' + (bold || ital ? '-' + (bold ? 'Bold' : '') + (ital ? 'Oblique' : '') : '');
  if (stdCache.has(name)) return stdCache.get(name);
  const fallback = name.startsWith('Courier') ? 0.6 : 0.5;
  const table = new Float64Array(256).fill(fallback);
  try {
    const emb = StandardFontEmbedder.for(name);
    for (let c = 32; c < 256; c++) {
      try { table[c] = emb.widthOfTextAtSize(String.fromCharCode(c), 1); } catch { /* keep fallback */ }
    }
  } catch { /* keep fallback */ }
  stdCache.set(name, table);
  return table;
}

/** Returns { bytesPer, w(code) } with widths in text-space units per unit of font size. */
function fontInfo(dict) {
  if (fontCache.has(dict)) return fontCache.get(dict);
  let info;
  const subtype = dict.lookup(N('Subtype'));
  if (subtype === N('Type0')) {
    const desc = dict.lookup(N('DescendantFonts'));
    const d0 = desc instanceof PDFArray ? desc.lookup(0) : null;
    const dw = d0 instanceof PDFDict ? numOf(d0.lookup(N('DW')), 1000) : 1000;
    const single = new Map(), ranges = [];
    const W = d0 instanceof PDFDict ? d0.lookup(N('W')) : null;
    if (W instanceof PDFArray) {
      let i = 0;
      while (i + 1 < W.size()) {
        const first = numOf(W.lookup(i));
        const second = W.lookup(i + 1);
        if (second instanceof PDFArray) {
          for (let k = 0; k < second.size(); k++) single.set(first + k, numOf(second.lookup(k)));
          i += 2;
        } else {
          ranges.push([first, numOf(second), numOf(W.lookup(i + 2))]);
          i += 3;
        }
      }
    }
    info = {
      bytesPer: 2,
      w: (code) => {
        if (single.has(code)) return single.get(code) / 1000;
        for (const r of ranges) if (code >= r[0] && code <= r[1]) return r[2] / 1000;
        return dw / 1000;
      },
    };
  } else {
    const widths = dict.lookup(N('Widths'));
    if (widths instanceof PDFArray) {
      const first = numOf(dict.lookup(N('FirstChar')));
      const fd = dict.lookup(N('FontDescriptor'));
      const missing = fd instanceof PDFDict ? numOf(fd.lookup(N('MissingWidth'))) : 0;
      const fm = dict.lookup(N('FontMatrix'));
      const unit = subtype === N('Type3') && fm instanceof PDFArray ? numOf(fm.lookup(0), 0.001) : 0.001;
      const table = [];
      for (let k = 0; k < widths.size(); k++) table.push(numOf(widths.lookup(k)));
      info = { bytesPer: 1, w: (code) => (table[code - first] ?? missing) * unit };
    } else {
      const base = dict.lookup(N('BaseFont'));
      const table = standardWidths(base instanceof PDFName ? base.decodeText() : '');
      info = { bytesPer: 1, w: (code) => table[code] };
    }
  }
  fontCache.set(dict, info);
  return info;
}

const NO_FONT = { bytesPer: 1, w: () => 0.5 };

// ---------------------------------------------------------------- interpreter

/**
 * @param doc      pdf-lib PDFDocument that owns the page
 * @param page     pdf-lib PDFPage. Everything it references must be private to this page,
 *                 because streams are rewritten in place.
 * @param targets  lines to remove, in view space: { x0, x1, y (baseline), tol }
 * @param vt       matrix mapping PDF user space to view space
 * @param opts     { dryRun: true } only locates the text and reports its font
 * @returns { counts, fonts }: strings found per target, and the font most of each
 *          target line is set in ({ ref, dict, info } or null)
 */
export function stripText(doc, page, targets, vt, opts = {}) {
  const ctx = doc.context;
  const counts = targets.map(() => 0);
  const tallies = targets.map(() => new Map()); // font dict -> { n, ref, dict, info }
  const dryRun = !!opts.dryRun;
  // Whiteout areas ({ x0, y0, x1, y1 } in view space): everything under them is removed.
  const erase = dryRun ? [] : opts.erase || [];
  const erased = { glyphs: 0, paths: 0, images: 0 };
  const imageJobs = []; // images partly under an area; their pixels are blanked afterwards
  const imageUses = new Map(); // image ref -> { uses, gone, entries: [{ dict, name }] }
  let leftovers = 0; // things partly under an area that cannot be cut (stencil masks, inline images)
  let seq = 0;
  const result = () => ({
    counts,
    fonts: tallies.map((m) => [...m.values()].sort((a, b) => b.n - a.n)[0] || null),
    erase: { erased, leftovers, jobs: imageJobs, uses: imageUses },
  });
  const forms = new Map(); // ref -> { bytes, dict }
  const active = new Set();

  const boxOf = (pts) => [
    Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])),
    Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1])),
  ];
  const touchesErase = (b) => erase.some((r) => Math.min(b[2], r.x1) - Math.max(b[0], r.x0) > 0.05
    && Math.min(b[3], r.y1) - Math.max(b[1], r.y0) > 0.05);
  const insideErase = (b) => erase.some((r) => b[0] >= r.x0 - 0.5 && b[2] <= r.x1 + 0.5
    && b[1] >= r.y0 - 0.5 && b[3] <= r.y1 + 0.5);

  const match = (S, E) => {
    const lo = Math.min(S[0], E[0]), hi = Math.max(S[0], E[0]), len = hi - lo;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (Math.abs(S[1] - t.y) > t.tol || Math.abs(E[1] - t.y) > t.tol) continue;
      if (len < 0.01) {
        if (lo >= t.x0 && lo <= t.x1) return i;
      } else if ((Math.min(hi, t.x1) - Math.max(lo, t.x0)) / len >= 0.5) {
        return i;
      }
    }
    return -1;
  };

  const run = (bytes, resources, ctm0, depth) => {
    const lex = new Lexer(bytes);
    const edits = [];
    const fontDict = resources instanceof PDFDict ? resources.lookup(N('Font')) : null;
    const xobjDict = resources instanceof PDFDict ? resources.lookup(N('XObject')) : null;
    let gs = { ctm: ctm0, Tc: 0, Tw: 0, Th: 1, Tl: 0, Tfs: 0, rise: 0, font: NO_FONT };
    const stack = [];
    let Tm = IDENT, Tlm = IDENT;

    const advance = (s) => {
      const f = gs.font;
      let tx = 0;
      if (f.bytesPer === 2) {
        for (let i = 0; i < s.length; i += 2) {
          const code = i + 1 < s.length ? (s[i] << 8) | s[i + 1] : s[i];
          tx += (f.w(code) * gs.Tfs + gs.Tc) * gs.Th;
        }
      } else {
        for (let i = 0; i < s.length; i++) tx += (f.w(s[i]) * gs.Tfs + gs.Tc + (s[i] === 32 ? gs.Tw : 0)) * gs.Th;
      }
      return tx;
    };
    const here = () => {
      const u = apply(mul(gs.ctm, Tm), 0, gs.rise);
      return apply(vt, u[0], u[1]);
    };
    /** Advance past a string; returns the replacement displacement if it is on a target line. */
    /**
     * Remove the glyphs of a string that sit under a whiteout area. Returns the items of
     * a TJ array (kept glyphs as hex strings, removed ones as displacements) or null.
     */
    const eraseGlyphs = (s, base, tx) => {
      const f = gs.font;
      const M = mul(vt, mul(gs.ctm, base));
      // The middle band of the glyphs, so a line merely brushed by the box is left alone.
      const lo = gs.rise + 0.1 * gs.Tfs, hi = gs.rise + 0.6 * gs.Tfs;
      const band = (xa, xb) => boxOf([apply(M, xa, lo), apply(M, xb, lo), apply(M, xb, hi), apply(M, xa, hi)]);
      if (!touchesErase(band(0, tx))) return null;
      const unit = gs.Tfs * gs.Th;
      const hex = (v) => v.toString(16).padStart(2, '0');
      const items = [];
      let keep = '', x = 0, any = false;
      for (let i = 0; i < s.length; i += f.bytesPer) {
        const two = f.bytesPer === 2 && i + 1 < s.length;
        const code = two ? (s[i] << 8) | s[i + 1] : s[i];
        const w = f.w(code) * unit;
        const adv = (f.w(code) * gs.Tfs + gs.Tc + (f.bytesPer === 1 && code === 32 ? gs.Tw : 0)) * gs.Th;
        if (touchesErase(band(x, x + w))) {
          if (keep) { items.push(`<${keep}>`); keep = ''; }
          items.push(unit ? fmt((-adv * 1000) / unit) : '0');
          any = true;
          erased.glyphs++;
        } else {
          keep += hex(s[i]) + (two ? hex(s[i + 1]) : '');
        }
        x += adv;
      }
      if (!any) return null;
      if (keep) items.push(`<${keep}>`);
      return items.join(' ');
    };
    const show = (s) => {
      const tx = advance(s);
      const S = here();
      const base = Tm;
      Tm = mul(Tm, [1, 0, 0, 1, tx, 0]);
      const hit = s.length ? match(S, here()) : -1;
      if (hit < 0) return erase.length && s.length ? eraseGlyphs(s, base, tx) : null;
      counts[hit]++;
      if (gs.fontDict) {
        const e = tallies[hit].get(gs.fontDict) || { n: 0, ref: gs.fontRaw, dict: gs.fontDict, info: gs.font };
        e.n += s.length;
        tallies[hit].set(gs.fontDict, e);
      }
      if (dryRun) return null;
      return gs.Tfs && gs.Th ? fmt((-tx * 1000) / (gs.Tfs * gs.Th)) : '0';
    };
    const newline = (tx, ty) => {
      Tlm = mul(Tlm, [1, 0, 0, 1, tx, ty]);
      Tm = Tlm;
    };
    const nums = (ops, k) => {
      if (ops.length < k) return null;
      const tail = ops.slice(-k);
      return tail.every((t) => t.type === 'num') ? tail.map((t) => t.value) : null;
    };

    // Current path, tracked so that graphics lying wholly under a whiteout area can be dropped.
    let path = { start: null, box: null, clip: false, bad: false };
    const pathAdd = (opTok, operands, pts) => {
      if (path.start === null) path.start = operands.length ? operands[0].start : opTok.start;
      if (!pts) { path.bad = true; return; }
      const M = mul(vt, gs.ctm);
      const all = pts.map((q) => apply(M, q[0], q[1]));
      if (path.box) all.push([path.box[0], path.box[1]], [path.box[2], path.box[3]]);
      path.box = boxOf(all);
    };
    /** Bounding box in view space of an image, which fills the unit square of its CTM. */
    const unitBox = () => {
      const M = mul(vt, gs.ctm);
      return boxOf([apply(M, 0, 0), apply(M, 1, 0), apply(M, 1, 1), apply(M, 0, 1)]);
    };

    const ops = [];
    let tok;
    while ((tok = lex.next())) {
      if (tok.type !== 'op') { ops.push(tok); continue; }
      const last = ops[ops.length - 1];
      let v;
      switch (tok.value) {
        case 'm': case 'l':
          v = nums(ops, 2);
          pathAdd(tok, ops, v && [[v[0], v[1]]]);
          break;
        case 'c':
          v = nums(ops, 6);
          pathAdd(tok, ops, v && [[v[0], v[1]], [v[2], v[3]], [v[4], v[5]]]);
          break;
        case 'v': case 'y':
          v = nums(ops, 4);
          pathAdd(tok, ops, v && [[v[0], v[1]], [v[2], v[3]]]);
          break;
        case 're':
          v = nums(ops, 4);
          pathAdd(tok, ops, v && [[v[0], v[1]], [v[0] + v[2], v[1]], [v[0] + v[2], v[1] + v[3]], [v[0], v[1] + v[3]]]);
          break;
        case 'h': if (path.start === null) path.start = tok.start; break;
        case 'W': case 'W*': path.clip = true; break;
        case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*':
          if (erase.length && path.start !== null && path.box && !path.clip && !path.bad && insideErase(path.box)) {
            edits.push({ start: path.start, end: tok.end, parts: [' '] });
            erased.paths++;
          }
          path = { start: null, box: null, clip: false, bad: false };
          break;
        case 'n': path = { start: null, box: null, clip: false, bad: false }; break;
        case 'q': stack.push({ ...gs }); break;
        case 'Q': if (stack.length) gs = stack.pop(); break;
        case 'cm': if ((v = nums(ops, 6))) gs.ctm = mul(gs.ctm, v); break;
        case 'BT': Tm = Tlm = IDENT; break;
        case 'Tc': if ((v = nums(ops, 1))) gs.Tc = v[0]; break;
        case 'Tw': if ((v = nums(ops, 1))) gs.Tw = v[0]; break;
        case 'Tz': if ((v = nums(ops, 1))) gs.Th = v[0] / 100; break;
        case 'TL': if ((v = nums(ops, 1))) gs.Tl = v[0]; break;
        case 'Ts': if ((v = nums(ops, 1))) gs.rise = v[0]; break;
        case 'Tf':
          if (ops.length >= 2 && last.type === 'num' && ops[ops.length - 2].type === 'name') {
            gs.Tfs = last.value;
            const key = N(ops[ops.length - 2].value);
            const fd = fontDict instanceof PDFDict ? fontDict.lookup(key) : null;
            gs.font = fd instanceof PDFDict ? fontInfo(fd) : NO_FONT;
            gs.fontDict = fd instanceof PDFDict ? fd : null;
            gs.fontRaw = gs.fontDict ? fontDict.get(key) : null;
          }
          break;
        case 'Td': if ((v = nums(ops, 2))) newline(v[0], v[1]); break;
        case 'TD': if ((v = nums(ops, 2))) { gs.Tl = -v[1]; newline(v[0], v[1]); } break;
        case 'Tm': if ((v = nums(ops, 6))) Tm = Tlm = v; break;
        case 'T*': newline(0, -gs.Tl); break;
        case 'Tj':
          if (last && last.type === 'str') {
            const n = show(last.value);
            if (n !== null) edits.push({ start: last.start, end: tok.end, parts: [`[${n}] TJ`] });
          }
          break;
        case "'":
          if (last && last.type === 'str') {
            newline(0, -gs.Tl);
            const n = show(last.value);
            if (n !== null) edits.push({ start: last.start, end: tok.end, parts: [`T* [${n}] TJ`] });
          }
          break;
        case '"':
          if (ops.length >= 3 && last.type === 'str' && (v = nums(ops.slice(0, -1), 2))) {
            gs.Tw = v[0];
            gs.Tc = v[1];
            newline(0, -gs.Tl);
            const n = show(last.value);
            if (n !== null) {
              edits.push({ start: ops[ops.length - 3].start, end: tok.end, parts: [`${fmt(v[0])} Tw ${fmt(v[1])} Tc T* [${n}] TJ`] });
            }
          }
          break;
        case 'TJ':
          if (last && last.type === 'arr') {
            const parts = ['['];
            let changed = false;
            for (const item of last.items) {
              let n = null;
              if (item.type === 'str') n = show(item.value);
              else if (item.type === 'num') Tm = mul(Tm, [1, 0, 0, 1, (-item.value / 1000) * gs.Tfs * gs.Th, 0]);
              if (n !== null) { parts.push(n, ' '); changed = true; } else parts.push(bytes.subarray(item.start, item.end), ' ');
            }
            parts.push('] TJ');
            if (changed) edits.push({ start: last.start, end: tok.end, parts });
          }
          break;
        case 'Do':
          if (last && last.type === 'name' && xobjDict instanceof PDFDict && depth < 8) {
            const ref = xobjDict.get(N(last.value));
            if (!(ref instanceof PDFRef) || active.has(ref)) break;
            let form = forms.get(ref);
            const xo = form ? null : ctx.lookup(ref);
            if (xo && xo.dict instanceof PDFDict && xo.dict.lookup(N('Subtype')) === N('Image')) {
              if (!erase.length) break;
              const use = imageUses.get(ref) || { uses: 0, gone: 0, entries: [] };
              imageUses.set(ref, use);
              use.uses++;
              use.entries.push({ dict: xobjDict, name: last.value });
              const box = unitBox();
              if (!touchesErase(box)) break;
              if (insideErase(box)) {
                edits.push({ start: last.start, end: tok.end, parts: [' '] });
                use.gone++;
                erased.images++;
              } else if (String(xo.dict.lookup(N('ImageMask'))) === 'true') {
                leftovers++;
              } else {
                // Point this use at a stand-in name; the caller swaps in a copy of the image
                // with the covered pixels blanked (until then it still shows the original).
                let name;
                do { name = 'Wo' + (++seq); } while (xobjDict.has(N(name)));
                xobjDict.set(N(name), ref);
                edits.push({ start: last.start, end: tok.end, parts: [`/${name} Do`] });
                imageJobs.push({ dict: xobjDict, name, ref, stream: xo, ctm: gs.ctm.slice(), use });
              }
              break;
            }
            if (!form) {
              const stream = xo;
              if (!(stream instanceof PDFRawStream) || stream.dict.lookup(N('Subtype')) !== N('Form')) break;
              try {
                form = { bytes: decodePDFRawStream(stream).decode(), dict: stream.dict };
              } catch {
                break;
              }
              forms.set(ref, form);
            }
            const m = form.dict.lookup(N('Matrix'));
            const matrix = m instanceof PDFArray && m.size() === 6 ? [0, 1, 2, 3, 4, 5].map((k) => numOf(m.lookup(k))) : IDENT;
            const res = form.dict.lookup(N('Resources'));
            active.add(ref);
            const result = run(form.bytes, res instanceof PDFDict ? res : resources, mul(gs.ctm, matrix), depth + 1);
            active.delete(ref);
            if (result !== form.bytes) {
              const lit = {};
              for (const [key, value] of form.dict.entries()) {
                const name = key.decodeText();
                if (name !== 'Filter' && name !== 'DecodeParms' && name !== 'Length') lit[name] = value;
              }
              ctx.assign(ref, ctx.flateStream(result, lit));
              form.bytes = result;
            }
          }
          break;
        case 'BI':
          for (let t = lex.next(); t && !(t.type === 'op' && t.value === 'ID'); t = lex.next());
          lex.skipInlineImage();
          if (erase.length) {
            const box = unitBox();
            if (insideErase(box)) {
              edits.push({ start: tok.start, end: lex.i, parts: [' '] });
              erased.images++;
            } else if (touchesErase(box)) {
              leftovers++;
            }
          }
          break;
      }
      ops.length = 0;
    }

    if (!edits.length) return bytes;
    const chunks = [];
    let pos = 0;
    const enc = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
    for (const e of edits) {
      chunks.push(bytes.subarray(pos, e.start));
      for (const part of e.parts) chunks.push(typeof part === 'string' ? enc(part) : part);
      pos = e.end;
    }
    chunks.push(bytes.subarray(pos));
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  };

  try {
    const node = page.node;
    const direct = node.get(N('Contents'));
    const resolved = node.lookup(N('Contents'));
    const refs = [];
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) refs.push(resolved.get(i));
    } else if (direct instanceof PDFRef) {
      refs.push(direct);
    }
    if (!refs.length) return result();
    const pieces = [];
    for (const ref of refs) {
      const stream = ref instanceof PDFRef ? ctx.lookup(ref) : null;
      if (!(stream instanceof PDFRawStream)) throw new Error('Unsupported content stream');
      pieces.push(decodePDFRawStream(stream).decode(), Uint8Array.of(10));
    }
    const all = new Uint8Array(pieces.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of pieces) { all.set(c, off); off += c.length; }

    const rewritten = run(all, node.Resources(), IDENT, 0);
    if (rewritten !== all) {
      ctx.assign(refs[0], ctx.flateStream(rewritten));
      for (const ref of refs.slice(1)) if (ref !== refs[0]) ctx.delete(ref);
      node.set(N('Contents'), refs[0]);
    }
  } catch (err) {
    console.error('Could not read the text of a page.', err);
    return { counts: targets.map(() => 0), fonts: targets.map(() => null) };
  }
  return result();
}

// ---------------------------------------------------------------- font description and reuse

const descriptorOf = (dict) => {
  let d = dict;
  if (dict.lookup(N('Subtype')) === N('Type0')) {
    const desc = dict.lookup(N('DescendantFonts'));
    const d0 = desc instanceof PDFArray ? desc.lookup(0) : null;
    if (d0 instanceof PDFDict) d = d0;
  }
  const fd = d.lookup(N('FontDescriptor'));
  return fd instanceof PDFDict ? fd : null;
};

/** What a font looks like, for choosing on-screen and substitute fonts. */
export function describeFont(dict) {
  const base = dict.lookup(N('BaseFont'));
  const name = (base instanceof PDFName ? base.decodeText() : '').replace(/^[A-Z]{6}\+/, '');
  const fd = descriptorOf(dict);
  const flags = fd ? numOf(fd.lookup(N('Flags'))) : 0;
  const weight = fd ? numOf(fd.lookup(N('FontWeight'))) : 0;
  const angle = fd ? numOf(fd.lookup(N('ItalicAngle'))) : 0;
  const bold = /bold|black|heavy|demi/i.test(name) || weight >= 600 || (flags & 0x40000) !== 0;
  const italic = /italic|oblique/i.test(name) || (flags & 64) !== 0 || angle !== 0;
  const mono = /courier|mono|consolas|typewriter|cmtt/i.test(name) || (flags & 1) !== 0;
  const serifName = /times|georgia|garamond|cambria|palatino|minion|century|bookman|baskerville|didot|bodoni|serif|roman|cmr|cmbx|cmti|charter/i.test(name)
    && !/sans/i.test(name);
  const sansName = /arial|helvetica|calibri|verdana|tahoma|segoe|roboto|sans|lato|inter|gothic|futura|univers|frutiger|myriad/i.test(name);
  const generic = mono ? 'Courier' : serifName || (!sansName && (flags & 2) !== 0) ? 'Times' : 'Helvetica';
  // "TimesNewRomanPS-BoldItalicMT" -> "Times New Roman"
  const family = name
    .split(/[-,]/)[0]
    .replace(/(PSMT|PS|MT)$/, '')
    .replace(/(Bold|Italic|Oblique|Regular)+$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^\w ]/g, '')
    .trim();
  return { name, family, bold, italic, generic };
}

/**
 * Pick the installed font (from the Local Font Access API) that best matches a face
 * described by describeFont. Returns a FontData object or null.
 */
export function findLocalFont(localFonts, face) {
  if (!localFonts || !face) return null;
  const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (face.ps) {
    const exact = localFonts.find((f) => norm(f.postscriptName) === norm(face.ps));
    if (exact) return exact;
  }
  const fam = norm(face.family);
  if (!fam) return null;
  const candidates = localFonts.filter((f) => norm(f.family) === fam);
  if (!candidates.length) return null;
  const score = (f) => {
    const st = (f.style || '').toLowerCase();
    const bold = /bold|black|heavy|demi/.test(st), italic = /italic|oblique/.test(st);
    return (bold === !!face.bold ? 4 : 0) + (italic === !!face.italic ? 4 : 0)
      + (/^(regular|bold|italic|bold italic)$/.test(st) ? 1 : 0)
      - (/light|thin|condensed|narrow|semi|black|heavy/.test(st) ? 1 : 0);
  };
  return candidates.sort((a, b) => score(b) - score(a))[0];
}

const CP1252_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

function hexToCodePoint(h) {
  if (h.length === 2 || h.length === 4) {
    const u = parseInt(h, 16);
    return u >= 0xd800 && u <= 0xdfff ? null : u;
  }
  if (h.length === 8) {
    const hi = parseInt(h.slice(0, 4), 16), lo = parseInt(h.slice(4), 16);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
  }
  return null; // several characters (a ligature); not usable for typing
}

/**
 * Map of Unicode code point -> character code for the glyphs a font in the PDF is known
 * to contain, so new text can be written with that same font. Returns null when the
 * font's encoding cannot be worked out reliably.
 */
export function fontEncoder(dict, info) {
  const subtype = dict.lookup(N('Subtype'));
  const map = new Map();
  const add = (code, cp) => {
    if (cp == null || cp < 32 || map.has(cp)) return;
    // Many PDFs (LaTeX ones especially) position words without a real space glyph: the
    // font then maps "space" to something with no width, which would glue words together.
    if ((cp === 32 || cp === 160) && !(info.w(code) > 0.05)) return;
    map.set(cp, code);
  };

  if (subtype === N('Type0') && dict.lookup(N('Encoding')) !== N('Identity-H')) return null;
  const tu = dict.lookup(N('ToUnicode'));
  if (tu instanceof PDFRawStream) {
    let text;
    try {
      text = Array.from(decodePDFRawStream(tu).decode(), (c) => String.fromCharCode(c)).join('');
    } catch {
      return null;
    }
    const digits = info.bytesPer * 2;
    for (const m of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      const t = [...m[1].matchAll(/<([0-9a-fA-F\s]*)>/g)].map((x) => x[1].replace(/\s/g, ''));
      for (let i = 0; i + 1 < t.length; i += 2) {
        if (t[i].length === digits) add(parseInt(t[i], 16), hexToCodePoint(t[i + 1]));
      }
    }
    for (const m of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const t = [...m[1].matchAll(/<([0-9a-fA-F\s]*)>|\[|\]/g)].map((x) => (x[1] !== undefined ? x[1].replace(/\s/g, '') : x[0]));
      let i = 0;
      while (i + 2 < t.length) {
        const lo = parseInt(t[i], 16), hi = parseInt(t[i + 1], 16);
        const ok = t[i].length === digits && hi >= lo && hi - lo < 65536;
        if (t[i + 2] === '[') {
          let k = i + 3, c = lo;
          for (; k < t.length && t[k] !== ']'; k++, c++) if (ok) add(c, hexToCodePoint(t[k]));
          i = k + 1;
        } else {
          const first = hexToCodePoint(t[i + 2]);
          if (ok && first != null) for (let c = lo; c <= hi; c++) add(c, first + (c - lo));
          i += 3;
        }
      }
    }
    return map.size ? map : null;
  }

  if (subtype === N('Type0') || subtype === N('Type3')) return null;
  const enc = dict.lookup(N('Encoding'));
  const winAnsi = enc === N('WinAnsiEncoding')
    || (enc instanceof PDFDict && !enc.has(N('Differences')) && enc.lookup(N('BaseEncoding')) === N('WinAnsiEncoding'));
  const plainStandard = !enc && !descriptorOf(dict); // one of the 14 built-in fonts
  if (!winAnsi && !plainStandard) return null;
  for (let code = 32; code < (winAnsi ? 256 : 127); code++) {
    if (!winAnsi && (code === 39 || code === 96)) continue;
    const cp = code >= 128 && code < 160 ? CP1252_HIGH[code - 128] : code;
    if (cp && info.w(code) > 0) add(code, cp);
  }
  return map.size ? map : null;
}
