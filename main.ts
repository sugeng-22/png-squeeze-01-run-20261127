// squeeze — a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For every screenshot in /input/<id>/image.png this writes the same pixels to
// /output/<id>/image.png in the smallest PNG it can build from Node's built-ins
// alone. The method, per image:
//
//   1. Decode the stored input PNG to raw RGBA.
//   2. Study the pixels once: how many distinct colours there are, whether the
//      image is really grey (r == g == b everywhere), and how alpha is used
//      (fully opaque, only 0/255, or general), including whether every fully
//      transparent pixel shares one colour — that is what a tRNS chunk needs.
//   3. Build every colour-type encoding that reproduces the pixels exactly:
//      palette (3, with tRNS) when there are at most 256 distinct RGBA
//      colours, grey (0) or grey+alpha (4) for grey images, grey/RGB with a
//      tRNS key colour when alpha is binary and the key is unambiguous,
//      RGB (2) when opaque, and RGBA (6) as the always-valid fallback.
//   4. For each candidate, filter the rows under several whole-image
//      strategies (no filtering, Up everywhere, Paeth everywhere, and an
//      adaptive per-row choice by minimum sum of absolute signed bytes),
//      deflate each with zlib at level 9, retry the winner with the
//      Z_FILTERED deflate strategy, and keep the smallest finished PNG.
//
// Everything is a pure function of the input bytes — no clock, no randomness,
// no environment influence on the output — so two runs write identical files.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ *
 * CRC-32 (the PNG chunk checksum), table driven.                     *
 * ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ *
 * Writing PNGs: signature, then length/type/data/CRC chunks.         *
 * ------------------------------------------------------------------ */
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const EMPTY = Buffer.alloc(0);

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function ihdr(width, height, colourType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression, filter method and interlace stay 0
}

/** Assemble a whole PNG from its parts; plte/trns are null when absent. */
function buildPng(width, height, colourType, plte, trns, idat) {
  const parts = [SIGNATURE, chunk('IHDR', ihdr(width, height, colourType))];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat), chunk('IEND', EMPTY));
  return Buffer.concat(parts);
}

/* ------------------------------------------------------------------ *
 * Reading the input PNG. The contest's inputs are colour type 6      *
 * with unfiltered rows, but the decoder below reverses any filter    *
 * so it does not lean on that promise.                               *
 * ------------------------------------------------------------------ */
function paeth(a, b, c) {
  const p = a + b - c;
  const da = Math.abs(p - a);
  const db = Math.abs(p - b);
  const dc = Math.abs(p - c);
  if (da <= db && da <= dc) return a;
  return db <= dc ? b : c;
}

/** Reverse PNG row filtering in place: raw holds filter byte + row, per row. */
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (type === 0) {
      out.set(raw.subarray(src, src + stride), o);
    } else if (type === 1) {
      for (let i = 0; i < stride; i++) out[o + i] = (raw[src + i] + (i >= bpp ? out[o + i - bpp] : 0)) & 0xff;
    } else if (type === 2) {
      for (let i = 0; i < stride; i++) out[o + i] = (raw[src + i] + (y > 0 ? out[p + i] : 0)) & 0xff;
    } else if (type === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? out[o + i - bpp] : 0;
        const up = y > 0 ? out[p + i] : 0;
        out[o + i] = (raw[src + i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (type === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? out[o + i - bpp] : 0;
        const up = y > 0 ? out[p + i] : 0;
        const upLeft = y > 0 && i >= bpp ? out[p + i - bpp] : 0;
        out[o + i] = (raw[src + i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error(`input row ${y} has unknown filter type ${type}`);
    }
  }
  return out;
}

function decodeInput(bytes) {
  if (bytes.length < 8) throw new Error('input is too short to be a PNG');
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idatParts = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(at);
    const type = bytes.toString('ascii', at + 4, at + 8);
    if (type === 'IHDR') {
      width = bytes.readUInt32BE(at + 8);
      height = bytes.readUInt32BE(at + 12);
      colourType = bytes[at + 8 + 9];
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(at + 8, at + 8 + len));
    }
    at += 12 + len;
    if (type === 'IEND') break;
  }
  if (colourType !== 6) throw new Error(`input colour type is ${colourType}, expected 6`);
  const raw = inflateSync(Buffer.concat(idatParts));
  return { width, height, rgba: unfilter(raw, width, height, 4) };
}

/* ------------------------------------------------------------------ *
 * Row filtering for output. Four whole-image strategies are built    *
 * per candidate and the deflated results compared, because no single *
 * rule wins everywhere: adaptive per-row choice suits photographic   *
 * rows, a fixed Up or Paeth suits smooth ones, and palette indices   *
 * (arbitrary labels, not samples) deflate best left unfiltered.      *
 * The adaptive strategy picks, per row, the filter whose bytes have  *
 * the least sum of absolute signed values; ties go to the lower      *
 * filter type.                                                       *
 * ------------------------------------------------------------------ */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      out[i] = (cur[i] - paeth(left, up, upLeft)) & 0xff;
    }
  }
}

function signedAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The filtered scanlines of a sample plane under one strategy: a fixed
 * filter type (0, 2 or 4) for every row, or 'adaptive' for per-row choice.
 */
function filteredPlane(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = strategy;
    if (strategy === 'adaptive') {
      type = 0;
      let bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        const cost = signedAbsSum(trials[t]);
        if (cost < bestCost) {
          bestCost = cost;
          type = t;
        }
      }
      raw.set(trials[type], y * (stride + 1) + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

/* ------------------------------------------------------------------ *
 * Deflate: zlib at level 9 (its default memory level measured        *
 * smaller than memLevel 9 on these screenshots). Every strategy's    *
 * raw is deflated with the default strategy; the winner is retried   *
 * with Z_FILTERED, which occasionally wins on smooth content, and    *
 * smaller planes get Z_FILTERED on every strategy. The trial set     *
 * depends only on the data, never the clock, so runs reproduce.      *
 * ------------------------------------------------------------------ */
const FILTER_STRATEGIES = [0, 2, 4, 'adaptive'];

function deflateFor(samples, width, height, bpp) {
  let best = null;
  let bestRaw = null;
  for (const strategy of FILTER_STRATEGIES) {
    const raw = filteredPlane(samples, width, height, bpp, strategy);
    const out = deflateSync(raw, { level: 9 });
    if (best === null || out.length < best.length) {
      best = out;
      bestRaw = raw;
    }
    if (raw.length <= 2000000) {
      const alt = deflateSync(raw, { level: 9, strategy: constants.Z_FILTERED });
      if (alt.length < best.length) {
        best = alt;
        bestRaw = raw;
      }
    }
  }
  const alt = deflateSync(bestRaw, { level: 9, strategy: constants.Z_FILTERED });
  if (alt.length < best.length) best = alt;
  return best;
}

/* ------------------------------------------------------------------ *
 * Pixel analysis: one pass gathers everything the candidate choice   *
 * needs, so no encoding is ever built that cannot be exact.          *
 * ------------------------------------------------------------------ */
function analyse(rgba) {
  const info = {
    counts: new Map(), // RGBA key -> pixel count, only while <= 256 distinct
    palettePossible: true,
    allGrey: true,
    allOpaque: true,
    alphaBinary: true, // every alpha is 0 or 255
    keyRgb: -1, // the shared RGB of all fully transparent pixels, -1 = none seen
    keyRgbMixed: false, // transparent pixels disagree on RGB
    keyGrey: -1, // the same, for the grey value of transparent pixels
    keyGreyMixed: false,
  };
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) info.allGrey = false;
    if (a !== 255) {
      info.allOpaque = false;
      if (a !== 0) {
        info.alphaBinary = false;
      } else {
        const rgb = (r << 16) | (g << 8) | b;
        if (info.keyRgb < 0) info.keyRgb = rgb;
        else if (rgb !== info.keyRgb) info.keyRgbMixed = true;
        if (info.keyGrey < 0) info.keyGrey = r;
        else if (r !== info.keyGrey) info.keyGreyMixed = true;
      }
    }
    if (info.palettePossible) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = info.counts.get(key);
      if (seen === undefined) {
        if (info.counts.size >= 256) info.palettePossible = false;
        else info.counts.set(key, 1);
      } else {
        info.counts.set(key, seen + 1);
      }
    }
  }
  return info;
}

/** True when no pixel with alpha > 0 uses the given RGB triple. */
function keyColourUnusedByOpaque(rgba, keyRgb) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    if (((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]) === keyRgb) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Candidate encodings. Each returns a finished PNG Buffer or null    *
 * when the encoding cannot represent the image exactly.              *
 * ------------------------------------------------------------------ */
function encodeCandidate(width, height, colourType, bpp, samples, plte, trns) {
  const idat = deflateFor(samples, width, height, bpp);
  return buildPng(width, height, colourType, plte, trns, idat);
}

function paletteCandidate(width, height, rgba, info) {
  // Most frequent colours first (ties broken by colour value) so the common
  // indices are small and alike indices sit near each other for the filters.
  const entries = [...info.counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
  const plte = Buffer.alloc(entries.length * 3);
  const indexOf = new Map();
  entries.forEach(([key], idx) => {
    indexOf.set(key, idx);
    plte[idx * 3] = key >>> 24;
    plte[idx * 3 + 1] = (key >>> 16) & 0xff;
    plte[idx * 3 + 2] = (key >>> 8) & 0xff;
  });
  // tRNS only needs to reach the last entry whose alpha is not 255.
  let trnsLen = 0;
  entries.forEach(([key], idx) => {
    if ((key & 0xff) !== 255) trnsLen = idx + 1;
  });
  let trns = null;
  if (trnsLen > 0) {
    trns = Buffer.alloc(trnsLen);
    entries.forEach(([key], idx) => {
      if (idx < trnsLen) trns[idx] = key & 0xff;
    });
  }
  const indices = new Uint8Array(width * height);
  for (let px = 0, i = 0; px < indices.length; px++, i += 4) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    indices[px] = indexOf.get(key);
  }
  return encodeCandidate(width, height, 3, 1, indices, plte, trns);
}

function greyPlane(rgba, n) {
  const grey = new Uint8Array(n);
  for (let px = 0, i = 0; px < n; px++, i += 4) grey[px] = rgba[i];
  return grey;
}

function greyAlphaPlane(rgba, n) {
  const ga = new Uint8Array(n * 2);
  for (let px = 0, i = 0, j = 0; px < n; px++, i += 4, j += 2) {
    ga[j] = rgba[i];
    ga[j + 1] = rgba[i + 3];
  }
  return ga;
}

function rgbPlane(rgba, n) {
  const rgb = new Uint8Array(n * 3);
  for (let px = 0, i = 0, j = 0; px < n; px++, i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return rgb;
}

function trnsForGrey(grey) {
  const d = Buffer.alloc(2);
  d[1] = grey;
  return d;
}

function trnsForRgb(rgb) {
  const d = Buffer.alloc(6);
  d[1] = (rgb >>> 16) & 0xff;
  d[3] = (rgb >>> 8) & 0xff;
  d[5] = rgb & 0xff;
  return d;
}

/** The smallest exact PNG of one screenshot. */
function squeeze(width, height, rgba) {
  const n = width * height;
  const info = analyse(rgba);
  let best = null;
  const offer = (png) => {
    if (png !== null && (best === null || png.length < best.length)) best = png;
  };

  if (info.palettePossible) offer(paletteCandidate(width, height, rgba, info));

  if (info.allGrey) {
    const grey = greyPlane(rgba, n);
    if (info.allOpaque) {
      offer(encodeCandidate(width, height, 0, 1, grey, null, null));
    } else {
      offer(encodeCandidate(width, height, 4, 2, greyAlphaPlane(rgba, n), null, null));
      if (info.alphaBinary && !info.keyGreyMixed && info.keyGrey >= 0 && keyColourUnusedByOpaque(rgba, (info.keyGrey << 16) | (info.keyGrey << 8) | info.keyGrey)) {
        offer(encodeCandidate(width, height, 0, 1, grey, null, trnsForGrey(info.keyGrey)));
      }
    }
  } else if (info.allOpaque) {
    offer(encodeCandidate(width, height, 2, 3, rgbPlane(rgba, n), null, null));
  } else if (info.alphaBinary && !info.keyRgbMixed && info.keyRgb >= 0 && keyColourUnusedByOpaque(rgba, info.keyRgb)) {
    offer(encodeCandidate(width, height, 2, 3, rgbPlane(rgba, n), null, trnsForRgb(info.keyRgb)));
  }

  // RGBA is always exact; skip it only when a palette encoding exists, whose
  // one-byte samples cannot lose to four-byte samples on the same pixels.
  if (!info.palettePossible) offer(encodeCandidate(width, height, 6, 4, rgba, null, null));

  if (best === null) throw new Error('no encoding produced an answer');
  return best;
}

/* ------------------------------------------------------------------ *
 * The set: every instance directory of /input, in sorted order.      *
 * ------------------------------------------------------------------ */
const ids = readdirSync(INPUT_DIR)
  .filter((name) => {
    try {
      return statSync(join(INPUT_DIR, name)).isDirectory();
    } catch {
      return false;
    }
  })
  .sort();

for (const id of ids) {
  const { width, height, rgba } = decodeInput(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = squeeze(width, height, rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
