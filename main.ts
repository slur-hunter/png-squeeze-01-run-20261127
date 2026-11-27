// png-squeeze-01-run-20261127: lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Approach: decode the stored input PNG, then screen several lossless forms
// (palette when <=256 colours, grey / grey+alpha / RGB / RGBA, with a tRNS key
// when all non-opaque pixels share one transparent value) and several filter
// choices per form (fixed 0-4, min-sum, fewest-pairs, per-row brute force
// weighed by real deflate cost), exactly the screen make.fun's own scale
// compressor runs, plus brute force. The winner is written with zlib level 9
// (best of default / filtered strategy). Everything is deterministic: no clock,
// no environment, no randomness; effort is bounded by work, not by time.
//
// v2 replaces zlib level 9 with a zopfli-style optimal-parsing deflate:
// hash-chain match search (Pareto frontier of per-length best distances),
// optimal-parse dynamic programming, length-limited Huffman codes, and
// block splitting (2 or 4 blocks, the smaller kept). Practice 703,048 -> ~730k.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any PNG the contest's decoder reads, into RGBA bytes. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => ({
        rgba: [(c >>> 24) & 0xff, (c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff],
        word: c,
        count: counts.get(c),
      }));
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form/filter choice at zlib level 6; return the winner. */
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal-parsing deflate
// A zopfli-style deflater (hash-chain match search with a Pareto frontier of
// per-length best distances, optimal-parse dynamic programming, length-limited
// Huffman codes, and block splitting). Replaces zlib level 9: it is the whole
// of the optimisation pass, and the screen still picks the winner by zlib
// level 6 as before.
// Optimal-parsing deflate (zopfli-style), standalone experiment module.
// Produces a full zlib stream (header + raw deflate + adler32) for a Uint8Array.
// Node built-ins only. Deterministic: no clock, no randomness.


// ---------------------------------------------------------------- deflate tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length-code boundaries: the longest length in each length code's range.
const LEN_CODE_ENDS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

function lenCodeOf(len) {
  // binary search over LEN_BASE ends
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (LEN_BASE[mid] + (mid === 28 ? 0 : (LEN_BASE[mid + 1] - LEN_BASE[mid] - 1)) < len) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
// Simpler exact table: length -> code, for 3..258.
const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const end = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = LEN_BASE[c]; l <= end; l++) LEN_CODE[l] = c;
}
const DIST_CODE = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const end = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= end; d++) DIST_CODE[d] = c;
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---------------------------------------------------------------- adler32
function adler32(data) {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- match finder
// Hash chains over 3-byte sequences, returning the Pareto frontier of matches
// per position: for each position, the (length, distance) pairs where a longer
// match was first found while walking the chain nearest-first. For a target
// length L, the best distance is the distance of the first Pareto point whose
// length reaches L (nearest candidate achieving >= L). This is zopfli's sublen.
function findMatches(data, maxChain, niceLen) {
  const n = data.length;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const maxLen = 258;
  const GOOD_LEN = 32;
  const paretoStart = new Int32Array(n + 1);
  let poolLen = new Uint16Array(1 << 20);
  let poolDist = new Int32Array(1 << 20);
  let poolSize = 0;
  const poolPush = (len, dist) => {
    if (poolSize === poolLen.length) {
      const nl = new Uint16Array(poolLen.length * 2);
      nl.set(poolLen);
      poolLen = nl;
      const nd = new Int32Array(poolDist.length * 2);
      nd.set(poolDist);
      poolDist = nd;
    }
    poolLen[poolSize] = len;
    poolDist[poolSize] = dist;
    poolSize++;
  };
  for (let i = 0; i + 2 < n; i++) {
    paretoStart[i] = poolSize;
    const h = (Math.imul((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2], 2654435761) >>> 17) & HASH_MASK;
    const cur = head[h];
    prev[i] = cur;
    head[h] = i;
    if (cur < 0) continue;
    const limit = Math.min(maxLen, n - i);
    let bestLen = 2;
    let cand = cur;
    let chain = 0;
    let chainMax = maxChain;
    const minDist = i - 32768;
    while (cand >= 0 && chain < chainMax) {
      if (cand < minDist) break;
      const d = i - cand;
      if (data[cand + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < limit && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          poolPush(len, d);
          if (len >= GOOD_LEN) chainMax = maxChain >> 2;
          if (len >= niceLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
  }
  paretoStart[n] = poolSize;
  // Positions n-2 and n-1 cannot start a 3-byte match; their starts equal poolSize.
  paretoStart[n - 1] = poolSize;
  if (n >= 2) paretoStart[n - 2] = poolSize;
  return { paretoStart, poolLen: poolLen.subarray(0, poolSize), poolDist: poolDist.subarray(0, poolSize), poolSize };
}

// ---------------------------------------------------------------- Huffman lengths
// Heap-based Huffman tree + zlib-style overflow fix. Returns Uint8Array lengths (0 = unused).
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) lengths[i] = 1;
    return lengths;
  }
  // Heap of [freq, symbol-or-node]. Nodes as negative indices into a tree array.
  const treeFreq = [];
  const treeLeft = [];
  const treeRight = [];
  // Simple binary heap (min-heap) of node ids; tie-break by id for determinism.
  const heap = [];
  const heapLess = (a, b) => {
    const fa = a < 0 ? freqs[-a - 1] : treeFreq[a];
    const fb = b < 0 ? freqs[-b - 1] : treeFreq[b];
    if (fa !== fb) return fa < fb;
    return a < b;
  };
  const heapPush = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!heapLess(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heapLess(heap[l], heap[m])) m = l;
        if (r < heap.length && heapLess(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freqs[i] > 0) heapPush(-i - 1);
  // Ensure at least two nodes (used >= 2 already).
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    const fa = a < 0 ? freqs[-a - 1] : treeFreq[a];
    const fb = b < 0 ? freqs[-b - 1] : treeFreq[b];
    const id = treeFreq.length;
    treeFreq.push(fa + fb);
    treeLeft.push(a);
    treeRight.push(b);
    heapPush(id);
  }
  const root = heapPop();
  // Depths via stack.
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node < 0) {
      lengths[-node - 1] = depth;
    } else {
      stack.push([treeLeft[node], depth + 1]);
      stack.push([treeRight[node], depth + 1]);
    }
  }
  // Overflow fix: capping lengths at maxBits makes the Kraft sum exceed 1.
  // Each zlib-style move (one leaf at depth m -> two leaves at m+1, deleting one
  // leaf at maxBits) reduces the Kraft sum by exactly 2^-maxBits, so the number
  // of moves needed is the Kraft excess in units of 2^-maxBits.
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > maxBits) {
      lengths[i] = maxBits;
      overflow++;
    }
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  if (overflow > 0) {
    let kraft = 0;
    for (let l = 1; l <= maxBits; l++) kraft += blCount[l] / (1 << l);
    let moves = Math.round((kraft - 1) * (1 << maxBits));
    while (moves > 0) {
      let m = maxBits - 1;
      while (m > 0 && blCount[m] === 0) m--;
      if (m === 0 || blCount[maxBits] === 0) break; // cannot fix; caller validates
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      moves--;
    }
    // Reassign lengths from blCount deterministically: symbols sorted by freq desc get shortest lengths.
    const order = [];
    for (let i = 0; i < n; i++) if (freqs[i] > 0) order.push(i);
    order.sort((a, b) => freqs[b] - freqs[a] || a - b);
    const remaining = [...blCount];
    let idx = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let k = 0; k < remaining[len]; k++) {
        if (idx < order.length) lengths[order[idx++]] = len;
      }
    }
  }
  return lengths;
}

// Validate a length set: Kraft sum == 1 (or single symbol length 1), all <= maxBits.
function lengthsValid(lengths, maxBits) {
  let used = 0;
  let sum = 0;
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    if (l > maxBits) return false;
    used++;
    sum += 1 / (1 << l);
  }
  if (used === 0) return false;
  if (used === 1) return sum === 0.5; // single code of length 1
  return Math.abs(sum - 1) < 1e-9;
}

// Canonical Huffman codes from lengths.
function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

// ---------------------------------------------------------------- bit writer
class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  writeBits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>= 8;
      this.bitCnt -= 8;
    }
  }
  writeBit(b) {
    this.writeBits(b, 1);
  }
  writeHuff(code, len) {
    // Huffman codes are emitted most-significant bit first.
    for (let i = len - 1; i >= 0; i--) this.writeBit((code >> i) & 1);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return new Uint8Array(this.bytes);
  }
}

// ---------------------------------------------------------------- optimal parse
// DP over positions [start, end) using the Pareto frontier: at position i, the
// frontier's points (len_k, dist_k) cover lengths (prevLen, len_k] at distance
// dist_k. Within a segment, only code-end lengths (and the segment end) are tried.
function optimalParse(data, pareto, litLen, distLen, start = 0, end = data.length) {
  const { paretoStart, poolLen, poolDist } = pareto;
  const n = end - start;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 256; s++) litCost[s] = litLen[s];
  for (let c = 0; c < 29; c++) {
    const sym = 257 + c;
    litCost[sym] = litLen[sym] + LEN_EXTRA[c];
  }
  litCost[256] = litLen[256];
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = distLen[c] + DIST_EXTRA[c];

  const costs = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  costs[0] = 0;
  for (let i = start; i < end; i++) {
    const rel = i - start;
    const c = costs[rel];
    if (c === Infinity) continue;
    const lc = c + litCost[data[i]];
    if (lc < costs[rel + 1]) {
      costs[rel + 1] = lc;
      choiceLen[rel + 1] = 1;
    }
    const p0 = paretoStart[i];
    const p1 = paretoStart[i + 1];
    if (p0 === p1) continue;
    let prevLen = 2;
    for (let p = p0; p < p1; p++) {
      const segLen = Math.min(poolLen[p], end - i);
      const d = poolDist[p];
      if (segLen < 3) {
        prevLen = Math.max(prevLen, segLen);
        continue;
      }
      const dc = distCost[DIST_CODE[d]];
      // Code-end lengths within (prevLen, segLen], plus segLen itself.
      let prev = prevLen;
      for (let k = 0; k < LEN_CODE_ENDS.length; k++) {
        const L = LEN_CODE_ENDS[k];
        if (L <= prev) continue;
        if (L > segLen) break;
        prev = L;
        const mc = c + litCost[257 + LEN_CODE[L]] + dc;
        if (mc < costs[rel + L]) {
          costs[rel + L] = mc;
          choiceLen[rel + L] = L;
          choiceDist[rel + L] = d;
        }
      }
      if (segLen > prev && segLen !== LEN_CODE_ENDS[LEN_CODE_ENDS.length - 1]) {
        const mc = c + litCost[257 + LEN_CODE[segLen]] + dc;
        if (mc < costs[rel + segLen]) {
          costs[rel + segLen] = mc;
          choiceLen[rel + segLen] = segLen;
          choiceDist[rel + segLen] = d;
        }
      }
      prevLen = Math.max(prevLen, segLen);
    }
  }
  return { costs, choiceLen, choiceDist };
}

// Backtrack the parse of [start, end) into token lists and frequencies.
function backtrack(data, choiceLen, choiceDist, start = 0, end = data.length) {
  const n = end - start;
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const tokens = []; // { lit } or { len, dist }
  let i = n;
  while (i > 0) {
    const L = choiceLen[i];
    if (L === 1) {
      const b = data[start + i - 1];
      tokens.push(b);
      litFreq[b]++;
      i -= 1;
    } else {
      const d = choiceDist[i];
      tokens.push({ len: L, dist: d });
      litFreq[257 + LEN_CODE[L]]++;
      distFreq[DIST_CODE[d]]++;
      i -= L;
    }
  }
  tokens.reverse();
  litFreq[256]++; // end of block
  return { tokens, litFreq, distFreq };
}

// ---------------------------------------------------------------- dynamic block emission
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicBlock(w, tokens, litLen, distLen, isFinal = true) {
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  // Code-length code frequencies.
  const clFreq = new Float64Array(19);
  const seq = []; // litlen+dist lengths in order, with RLE applied at write time
  const allLens = [];
  // Trim trailing zeros from lit (min 257) and dist (min 1).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  for (let i = 0; i < hlit; i++) allLens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) allLens.push(distLen[i]);
  // RLE encode the length sequence, counting cl frequencies.
  const rle = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rle.push({ sym: 18, extra: take - 11, extraBits: 7 });
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        rle.push({ sym: 17, extra: left - 3, extraBits: 3 });
        clFreq[17]++;
        left = 0;
      }
      while (left > 0) {
        rle.push({ sym: 0 });
        clFreq[0]++;
        left--;
      }
    } else {
      rle.push({ sym: v });
      clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rle.push({ sym: 16, extra: take - 3, extraBits: 2 });
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) {
        rle.push({ sym: v });
        clFreq[v]++;
        left--;
      }
    }
    i += run;
  }
  // Code-length code lengths (max 7 bits). Ensure >= 2 symbols used.
  let clLen = huffmanLengths(clFreq, 7);
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
  if (clUsed === 1) {
    // Add a dummy symbol so the code is complete.
    const only = clFreq.findIndex((f) => f > 0);
    const dummy = only === 0 ? 1 : 0;
    clFreq[dummy] = 1;
    clLen = huffmanLengths(clFreq, 7);
  }
  if (!lengthsValid(clLen, 7)) throw new Error('invalid cl lengths');
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  w.writeBits(isFinal ? 1 : 0, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const item of rle) {
    w.writeHuff(clCodes[item.sym], clLen[item.sym]);
    if (item.sym === 16) w.writeBits(item.extra, 2);
    else if (item.sym === 17) w.writeBits(item.extra, 3);
    else if (item.sym === 18) w.writeBits(item.extra, 7);
  }
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeHuff(litCodes[t], litLen[t]);
    } else {
      const lc = LEN_CODE[t.len];
      w.writeHuff(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.writeBits(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[t.dist];
      w.writeHuff(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.writeBits(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeHuff(litCodes[256], litLen[256]);
}

function emitFixedBlock(w, tokens, isFinal = true) {
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(1, 2); // BTYPE fixed
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeHuff(litCodes[t], FIXED_LIT_LEN[t]);
    } else {
      const lc = LEN_CODE[t.len];
      w.writeHuff(litCodes[257 + lc], FIXED_LIT_LEN[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.writeBits(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[t.dist];
      w.writeHuff(distCodes[dc], FIXED_DIST_LEN[dc]);
      if (DIST_EXTRA[dc] > 0) w.writeBits(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeHuff(litCodes[256], FIXED_LIT_LEN[256]);
}

// Lengths from a parse's frequencies, with a dummy symbol added when a side
// uses fewer than two symbols (a single-symbol code is not a complete prefix
// code). Returns { litLen, distLen, ok }.
function lengthsFromFreqs(litFreq, distFreq) {
  const lf = Float64Array.from(litFreq);
  const df = Float64Array.from(distFreq);
  let litUsed = 0;
  for (let s = 0; s < 288; s++) if (lf[s] > 0) litUsed++;
  if (litUsed < 2) {
    for (let s = 0; s < 288; s++) {
      if (lf[s] === 0) {
        lf[s] = 1;
        break;
      }
    }
  }
  let distUsed = 0;
  for (let s = 0; s < 30; s++) if (df[s] > 0) distUsed++;
  if (distUsed < 2) {
    for (let s = 0; s < 30; s++) {
      if (df[s] === 0) {
        df[s] = 1;
        break;
      }
    }
  }
  const litLen = huffmanLengths(lf, 15);
  const distLen = huffmanLengths(df, 15);
  const ok = lengthsValid(litLen, 15) && lengthsValid(distLen, 15);
  return { litLen, distLen, ok };
}

// ---------------------------------------------------------------- main entry
// opts: { maxChain=512, niceLen=64, dynIters=2, tryFixed=true }
// Returns { zlib: Uint8Array, rawLen, dynLen, fixedLen }
// Compress one deflate block over [start, end): optimal-parse iterations, then
// emit both a dynamic and a fixed block and return the smaller raw bytes.
function compressBlock(data, pareto, start, end, dynIters) {
  let parse = optimalParse(data, pareto, FIXED_LIT_LEN, FIXED_DIST_LEN, start, end);
  let bt = backtrack(data, parse.choiceLen, parse.choiceDist, start, end);
  const fixedTokens = bt.tokens;
  let litLen = FIXED_LIT_LEN;
  let distLen = FIXED_DIST_LEN;
  let dynTokens = fixedTokens;
  for (let it = 0; it < dynIters; it++) {
    const r = lengthsFromFreqs(bt.litFreq, bt.distFreq);
    if (!r.ok) break;
    litLen = r.litLen;
    distLen = r.distLen;
    parse = optimalParse(data, pareto, litLen, distLen, start, end);
    bt = backtrack(data, parse.choiceLen, parse.choiceDist, start, end);
    dynTokens = bt.tokens;
  }
  // The emitted lengths MUST come from the final parse's own frequencies.
  const fin = lengthsFromFreqs(bt.litFreq, bt.distFreq);
  if (fin.ok) {
    litLen = fin.litLen;
    distLen = fin.distLen;
  } else {
    litLen = FIXED_LIT_LEN;
    distLen = FIXED_DIST_LEN;
  }
  return { dynTokens, fixedTokens, litLen, distLen };
}

function deflateOptimal(data, opts = {}) {
  const maxChain = opts.maxChain ?? 512;
  const niceLen = opts.niceLen ?? 64;
  const dynIters = opts.dynIters ?? 2;
  const blockCounts = opts.blocks ?? [1];
  const t0 = Date.now();
  const pareto = findMatches(data, maxChain, niceLen);
  const tMatch = Date.now() - t0;

  let best = null;
  for (const nb of blockCounts) {
    const bounds = [];
    for (let b = 0; b < nb; b++) {
      bounds.push([Math.floor((data.length * b) / nb), Math.floor((data.length * (b + 1)) / nb)]);
    }
    // One continuous bit stream: blocks are NOT byte-aligned between each other,
    // only the final block pads to a byte. So trial-emit each block into fresh
    // writers to compare sizes, then emit the winner into the shared writer.
    const w = new BitWriter();
    for (let b = 0; b < nb; b++) {
      const [s, e] = bounds[b];
      const last = b === nb - 1;
      const blk = compressBlock(data, pareto, s, e, dynIters);
      const wD = new BitWriter();
      emitDynamicBlock(wD, blk.dynTokens, blk.litLen, blk.distLen, last);
      const dynLen = wD.finish().length;
      const wF = new BitWriter();
      emitFixedBlock(wF, blk.fixedTokens, last);
      const fixedLen = wF.finish().length;
      if (dynLen <= fixedLen) emitDynamicBlock(w, blk.dynTokens, blk.litLen, blk.distLen, last);
      else emitFixedBlock(w, blk.fixedTokens, last);
    }
    const raw = w.finish();
    if (best === null || raw.length < best.rawLen) best = { rawLen: raw.length, bytes: raw, nb };
  }

  const raw = best.bytes;
  const adler = adler32(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  out[2 + raw.length] = (adler >>> 24) & 0xff;
  out[2 + raw.length + 1] = (adler >>> 16) & 0xff;
  out[2 + raw.length + 2] = (adler >>> 8) & 0xff;
  out[2 + raw.length + 3] = adler & 0xff;
  return {
    zlib: out,
    rawLen: raw.length,
    blocks: best.nb,
    poolSize: pareto.poolSize,
    matchMs: tMatch,
    totalMs: Date.now() - t0,
  };
}

/** Final deflate of the winner's filtered data: the optimal-parsing deflater. */
function finalDeflate(data) {
  // One block count only (2): the [2,4] adaptive trial cost ~8 s more for
  // ~1,750 practice points, and the 60 s wall leaves no room to gamble on it.
  return deflateOptimal(data, { maxChain: 512, dynIters: 2, blocks: [2] }).zlib;
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const idat = finalDeflate(best.data);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, new Uint8Array(idat)));
}
