// Second half of "whiteout really removes content": the parts that cannot be done by
// editing the page's drawing commands. Images that are only partly under a whiteout box
// get a new copy with the covered pixels painted over, and annotations (links, notes,
// form fields) under a box are deleted.

import * as pdfjsLib from './vendor/pdfjs/build/pdf.min.mjs';

const { PDFName, PDFArray, PDFDict, PDFNumber, PDFRef } = window.PDFLib;

const N = (s) => PDFName.of(s);
const IDENT = [1, 0, 0, 1, 0, 0];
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
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const numOf = (o) => (o instanceof PDFNumber ? o.asNumber() : 0);
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 0.01 + 1e-4 * Math.abs(v));

/**
 * Find, in pdf.js's drawing list for the page, the image drawn with the given transform,
 * and return its id so the decoded pixels can be fetched.
 */
function locateImage(opList, ctm, width, height) {
  const { OPS } = pdfjsLib;
  const stack = [];
  let m = IDENT, loose = null;
  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i], args = opList.argsArray[i];
    if (fn === OPS.save) stack.push(m);
    else if (fn === OPS.restore) m = stack.pop() || m;
    else if (fn === OPS.transform) m = mul(m, Array.from(args));
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(m);
      if (args && args[0]) m = mul(m, Array.from(args[0]));
    } else if (fn === OPS.paintFormXObjectEnd) m = stack.pop() || m;
    else if (fn === OPS.paintImageXObject) {
      if (near(m, ctm)) {
        if (args[1] === width && args[2] === height) return args[0];
        loose ??= args[0];
      }
    } else if (fn === OPS.paintImageXObjectRepeat) {
      const [id, sx, sy, pos] = args;
      for (let k = 0; pos && k + 1 < pos.length; k += 2) {
        if (near(mul(m, [sx, 0, 0, sy, pos[k], pos[k + 1]]), ctm)) return id;
      }
    }
  }
  return loose;
}

function fetchObject(page, id) {
  const store = id.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out decoding image')), 15000);
    store.get(id, (obj) => { clearTimeout(timer); resolve(obj); });
  });
}

function toCanvas(img) {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (img.bitmap) {
    g.drawImage(img.bitmap, 0, 0, img.width, img.height);
  } else if (img.data) {
    const out = g.createImageData(img.width, img.height);
    const src = img.data, dst = out.data, px = img.width * img.height;
    if (img.kind === pdfjsLib.ImageKind.RGBA_32BPP) {
      dst.set(src.subarray(0, px * 4));
    } else if (img.kind === pdfjsLib.ImageKind.RGB_24BPP) {
      for (let i = 0, j = 0; i < px; i++, j += 3) {
        dst[i * 4] = src[j]; dst[i * 4 + 1] = src[j + 1]; dst[i * 4 + 2] = src[j + 2]; dst[i * 4 + 3] = 255;
      }
    } else { // 1 bit per pixel, rows padded to whole bytes
      const rowBytes = (img.width + 7) >> 3;
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          const on = src[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
          const k = (y * img.width + x) * 4;
          dst[k] = dst[k + 1] = dst[k + 2] = on;
          dst[k + 3] = 255;
        }
      }
    }
    g.putImageData(out, 0, 0);
  } else {
    throw new Error('Image has no pixel data');
  }
  return { canvas, g };
}

/** Store the canvas as a new image object in the document and return its reference. */
async function embedCanvas(ctx, canvas, g, asJpeg) {
  const W = canvas.width, H = canvas.height;
  const data = g.getImageData(0, 0, W, H).data;
  let alpha = false, gray = true;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 255) alpha = true;
    if (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2]) gray = false;
    if (alpha && !gray) break;
  }
  const dict = { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, BitsPerComponent: 8 };
  if (asJpeg && !alpha) {
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return ctx.register(ctx.stream(bytes, { ...dict, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' }));
  }
  const n = gray ? 1 : 3;
  const pixels = new Uint8Array(W * H * n);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    pixels[j++] = data[i];
    if (!gray) { pixels[j++] = data[i + 1]; pixels[j++] = data[i + 2]; }
  }
  dict.ColorSpace = gray ? 'DeviceGray' : 'DeviceRGB';
  if (alpha) {
    const mask = new Uint8Array(W * H);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3];
    dict.SMask = ctx.register(ctx.flateStream(mask, {
      Type: 'XObject', Subtype: 'Image', Width: W, Height: H, BitsPerComponent: 8, ColorSpace: 'DeviceGray',
    }));
  }
  return ctx.register(ctx.flateStream(pixels, dict));
}

/**
 * Replace images that are partly under a whiteout box with copies whose covered pixels
 * are painted in the box's colour, then delete the originals that are no longer drawn.
 *
 * @param doc        pdf-lib document being built
 * @param pdfjsPage  pdf.js page proxy for the same (original) page, used to decode images
 * @param work       the `erase` result of stripText: { jobs, uses }
 * @param rects      whiteout boxes in view space: { x0, y0, x1, y1, color }
 * @param vt         matrix mapping PDF user space to view space
 * @returns number of images that could not be processed (they stay merely covered)
 */
export async function blankImages(doc, pdfjsPage, work, rects, vt) {
  const ctx = doc.context;
  let failed = 0;
  let opList = null;
  if (work.jobs.length) {
    try {
      opList = await pdfjsPage.getOperatorList();
    } catch (err) {
      console.error(err);
    }
  }
  for (const job of work.jobs) {
    try {
      if (!opList) throw new Error('No drawing list for the page');
      const sd = job.stream.dict;
      const id = locateImage(opList, job.ctm, numOf(sd.lookup(N('Width'))), numOf(sd.lookup(N('Height'))));
      if (!id) throw new Error('Image not found on the rendered page');
      const { canvas, g } = toCanvas(await fetchObject(pdfjsPage, id));
      // Whiteout boxes, mapped into the image's own pixel grid (row 0 is the top of the image).
      const toImage = inv(mul(vt, job.ctm));
      const W = canvas.width, H = canvas.height;
      g.lineWidth = 2; // also wipes the pixels the box edge only partly covers
      g.lineJoin = 'miter';
      for (const r of rects) {
        g.fillStyle = g.strokeStyle = r.color || '#ffffff';
        g.beginPath();
        [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]].forEach(([x, y], k) => {
          const [u, v] = apply(toImage, x, y);
          if (k) g.lineTo(u * W, (1 - v) * H); else g.moveTo(u * W, (1 - v) * H);
        });
        g.closePath();
        g.fill();
        g.stroke();
      }
      const filter = sd.lookup(N('Filter'));
      const isJpeg = filter === N('DCTDecode')
        || (filter instanceof PDFArray && filter.size() === 1 && filter.lookup(0) === N('DCTDecode'));
      job.dict.set(N(job.name), await embedCanvas(ctx, canvas, g, isJpeg));
      job.use.gone++;
    } catch (err) {
      console.error('Could not blank part of an image; it stays covered only.', err);
      failed++;
    }
  }

  // Originals whose every use was removed or replaced must not stay in the file.
  for (const [ref, use] of work.uses) {
    if (!use.uses || use.gone !== use.uses) continue;
    const stream = ctx.lookup(ref);
    for (const key of ['SMask', 'Mask']) {
      const extra = stream && stream.dict ? stream.dict.get(N(key)) : null;
      if (extra instanceof PDFRef) ctx.delete(extra);
    }
    ctx.delete(ref);
    for (const e of use.entries) if (e.dict.get(N(e.name)) === ref) e.dict.delete(N(e.name));
  }
  return failed;
}

/** Delete annotations (links, comments, form fields) whose centre is under a whiteout box. */
export function removeAnnotations(doc, page, rects, vt) {
  const ctx = doc.context;
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return 0;
  let removed = 0;
  for (let i = annots.size() - 1; i >= 0; i--) {
    const d = annots.lookup(i);
    const rect = d instanceof PDFDict ? d.lookup(N('Rect')) : null;
    if (!(rect instanceof PDFArray) || rect.size() !== 4) continue;
    const [a, b, c, e] = [0, 1, 2, 3].map((k) => numOf(rect.lookup(k)));
    const [cx, cy] = apply(vt, (a + c) / 2, (b + e) / 2);
    if (!rects.some((r) => cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1)) continue;
    // Its appearance streams hold what it displays; remove those too.
    const ap = d.lookup(N('AP'));
    if (ap instanceof PDFDict) {
      for (const [, value] of ap.entries()) {
        if (value instanceof PDFRef) {
          const target = ctx.lookup(value);
          if (target instanceof PDFDict) {
            for (const [, state] of target.entries()) if (state instanceof PDFRef) ctx.delete(state);
          }
          ctx.delete(value);
        }
      }
    }
    const ref = annots.get(i);
    annots.remove(i);
    if (ref instanceof PDFRef) ctx.delete(ref);
    removed++;
  }
  return removed;
}
