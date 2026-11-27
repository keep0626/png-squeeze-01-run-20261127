// png-squeeze: lossless PNG re-encoder for 1280x720 screenshots.
//
// Strategy (all implemented here from the PNG spec, no external code):
//  1. Decode the input PNG (zlib inflate + unfilter) to raw RGBA pixels.
//  2. Analyse the pixels: count distinct colours, test for grey and opacity.
//  3. Pick the cheapest colour representation:
//       - <= 256 distinct colours -> palette (colour type 3) + tRNS if needed
//       - grey pixels           -> grey (type 0) or grey+alpha (type 4)
//       - otherwise             -> RGB (type 2) if opaque, RGBA (type 6)
//     When both palette and grey apply, both are tried and the smaller wins.
//  4. Filter every scanline adaptively: try all five PNG filters per row and
//     keep the one with the smallest sum of absolute signed-byte values.
//  5. Compress the filtered stream with zlib level 9 (memLevel 9) and emit a
//     minimal PNG (IHDR, PLTE/tRNS when needed, one IDAT, IEND), bit depth 8.
//
// Deterministic: fixed work per image, no clock, no randomness, no I/O
// outside /input, /output and /bot. One run answers all 8 instances.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants as zc } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- decode
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface Decoded {
  w: number;
  h: number;
  rgba: Buffer;
}

function decodePng(buf: Buffer): Decoded {
  let pos = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error('expected 8-bit RGBA input');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const rgba = Buffer.alloc(w * h * 4);
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? out[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      const v = row[i];
      let r: number;
      if (ft === 0) r = v;
      else if (ft === 1) r = v + a;
      else if (ft === 2) r = v + b;
      else if (ft === 3) r = v + ((a + b) >> 1);
      else r = v + paeth(a, b, c);
      out[i] = r & 0xff;
    }
    out.copy(prev);
  }
  return { w, h, rgba };
}

// ------------------------------------------------------- adaptive filter
// Try all five filters per row, keep the one minimising the sum of the
// absolute values of the filtered bytes read as signed int8.
function filterRowsMinAbs(data: Buffer, w: number, h: number, bpp: number): Buffer {
  const rowBytes = w * bpp;
  const out = Buffer.alloc(h * (rowBytes + 1));
  const prev = Buffer.alloc(rowBytes);
  const cand = Buffer.alloc(rowBytes);
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    let bestType = 0;
    let bestScore = Infinity;
    for (let ft = 0; ft < 5; ft++) {
      let score = 0;
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let pred: number;
        if (ft === 0) pred = 0;
        else if (ft === 1) pred = a;
        else if (ft === 2) pred = b;
        else if (ft === 3) pred = (a + b) >> 1;
        else pred = paeth(a, b, c);
        const f = (row[i] - pred) & 0xff;
        cand[i] = f;
        score += f < 128 ? f : 256 - f;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = ft;
        out[y * (rowBytes + 1)] = ft;
        cand.copy(out, y * (rowBytes + 1) + 1);
      }
    }
    row.copy(prev);
  }
  return out;
}

// Same per-row search, but the criterion is the Shannon entropy of the
// filtered row's byte histogram: a different view of "how compressible is
// this row", which wins on smooth/photo-like rows where min-abs misjudges.
function filterRowsEntropy(data: Buffer, w: number, h: number, bpp: number): Buffer {
  const rowBytes = w * bpp;
  const out = Buffer.alloc(h * (rowBytes + 1));
  const prev = Buffer.alloc(rowBytes);
  const cand = Buffer.alloc(rowBytes);
  const hist = new Uint32Array(256);
  const logN = Math.log2(rowBytes);
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    let bestType = 0;
    let bestScore = Infinity;
    for (let ft = 0; ft < 5; ft++) {
      hist.fill(0);
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let pred: number;
        if (ft === 0) pred = 0;
        else if (ft === 1) pred = a;
        else if (ft === 2) pred = b;
        else if (ft === 3) pred = (a + b) >> 1;
        else pred = paeth(a, b, c);
        const f = (row[i] - pred) & 0xff;
        cand[i] = f;
        hist[f]++;
      }
      // entropy in bits per byte: sum over symbols of -p*log2(p)
      let score = 0;
      for (let s = 0; s < 256; s++) {
        const cnt = hist[s];
        if (cnt) score -= cnt * (Math.log2(cnt) - logN);
      }
      score /= rowBytes;
      if (score < bestScore) {
        bestScore = score;
        bestType = ft;
        out[y * (rowBytes + 1)] = ft;
        cand.copy(out, y * (rowBytes + 1) + 1);
      }
    }
    row.copy(prev);
  }
  return out;
}

// One fixed filter for every row.
function filterRowsFixed(data: Buffer, w: number, h: number, bpp: number, ft: number): Buffer {
  const rowBytes = w * bpp;
  const out = Buffer.alloc(h * (rowBytes + 1));
  const prev = Buffer.alloc(rowBytes);
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    const dst = out.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    out[y * (rowBytes + 1)] = ft;
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let pred: number;
      if (ft === 0) pred = 0;
      else if (ft === 1) pred = a;
      else if (ft === 2) pred = b;
      else if (ft === 3) pred = (a + b) >> 1;
      else pred = paeth(a, b, c);
      dst[i] = (row[i] - pred) & 0xff;
    }
    row.copy(prev);
  }
  return out;
}

// ---------------------------------------------------------------- encode
interface Candidate {
  colorType: number;
  data: Buffer; // unfiltered target-format pixels, h rows of w*bpp
  bpp: number;
  plte: Buffer | null;
  trns: Buffer | null;
}

function buildPng(w: number, h: number, c: Candidate): Buffer {
  // Try several filter strategies; keep the smallest result. Fixed work
  // per image, so the run stays deterministic. Note filter 0 (none) is
  // essential: on flat screenshots the raw bytes hold long exact repeats
  // that LZ77 matches well, and filtering can break those runs apart.
  const filteredVariants: Buffer[] = [
    filterRowsMinAbs(c.data, w, h, c.bpp),
    filterRowsEntropy(c.data, w, h, c.bpp),
    filterRowsFixed(c.data, w, h, c.bpp, 0),
    filterRowsFixed(c.data, w, h, c.bpp, 4),
  ];
  let bestComp: Buffer | null = null;
  let bestFiltered: Buffer | null = null;
  for (const filtered of filteredVariants) {
    for (const memLevel of [9, 8]) {
      const comp = deflateSync(filtered, { level: 9, memLevel });
      if (bestComp === null || comp.length < bestComp.length) {
        bestComp = comp;
        bestFiltered = filtered;
      }
    }
  }
  for (const memLevel of [9, 8]) {
    const alt = deflateSync(bestFiltered as Buffer, {
      level: 9,
      memLevel,
      strategy: zc.Z_FILTERED,
    });
    if (alt.length < (bestComp as Buffer).length) bestComp = alt;
  }
  const comp = bestComp as Buffer;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = c.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (c.plte) parts.push(chunk('PLTE', c.plte));
  if (c.trns) parts.push(chunk('tRNS', c.trns));
  parts.push(chunk('IDAT', comp));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function encodeBest(rgba: Buffer, w: number, h: number): Buffer {
  const n = w * h;
  // ---- analyse
  const palette = new Map<number, number>();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (palette.size <= 256) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      if (!palette.has(key)) palette.set(key, palette.size);
    }
  }
  const candidates: Candidate[] = [];
  // ---- palette candidate
  if (palette.size <= 256) {
    const count = palette.size;
    const index = new Uint8Array(n);
    const plte = Buffer.alloc(count * 3);
    const alphas = new Uint8Array(count);
    for (const [key, idx] of palette) {
      plte[idx * 3] = (key / 16777216) & 0xff;
      plte[idx * 3 + 1] = (key / 65536) & 0xff;
      plte[idx * 3 + 2] = (key / 256) & 0xff;
      alphas[idx] = key & 0xff;
    }
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const key = rgba[o] * 16777216 + rgba[o + 1] * 65536 + rgba[o + 2] * 256 + rgba[o + 3];
      index[i] = palette.get(key) as number;
    }
    let trns: Buffer | null = null;
    if (!opaque) {
      let last = count;
      while (last > 0 && alphas[last - 1] === 255) last--;
      trns = Buffer.from(alphas.subarray(0, last));
    }
    candidates.push({
      colorType: 3,
      data: Buffer.from(index.buffer, index.byteOffset, index.byteLength),
      bpp: 1,
      plte,
      trns,
    });
  }
  // ---- grey candidate
  if (grey) {
    if (opaque) {
      const data = Buffer.alloc(n);
      for (let i = 0; i < n; i++) data[i] = rgba[i * 4];
      candidates.push({ colorType: 0, data, bpp: 1, plte: null, trns: null });
    } else {
      const data = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) {
        data[i * 2] = rgba[i * 4];
        data[i * 2 + 1] = rgba[i * 4 + 3];
      }
      candidates.push({ colorType: 4, data, bpp: 2, plte: null, trns: null });
    }
  }
  // ---- direct colour candidate (only when palette does not apply, or as
  // a fallback; palette/grey already cover the cheap cases)
  if (palette.size > 256 && !grey) {
    if (opaque) {
      const data = Buffer.alloc(n * 3);
      for (let i = 0; i < n; i++) {
        data[i * 3] = rgba[i * 4];
        data[i * 3 + 1] = rgba[i * 4 + 1];
        data[i * 3 + 2] = rgba[i * 4 + 2];
      }
      candidates.push({ colorType: 2, data, bpp: 3, plte: null, trns: null });
    } else {
      candidates.push({ colorType: 6, data: Buffer.from(rgba), bpp: 4, plte: null, trns: null });
    }
  }
  // ---- pick the smallest encoded PNG
  let best: Buffer | null = null;
  for (const c of candidates) {
    const png = buildPng(w, h, c);
    if (best === null || png.length < best.length) best = png;
  }
  return best as Buffer;
}

// ------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { w, h, rgba } = decodePng(readFileSync(join(I, id, 'image.png')));
  const png = encodeBest(rgba, w, h);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
