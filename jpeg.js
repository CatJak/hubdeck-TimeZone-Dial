// JPEG files: reading one into pixels. The usual kinds are read: baseline and progressive, grey
// or colour, 8 bits, with any of the common ways of storing colour at half size. A big photo is
// read straight at a half, a quarter or an eighth of its size when no more is needed, which is
// much less work. Not read: CMYK, 12 bits, arithmetic coding and lossless JPEG; decode() throws
// (for CMYK with the message CMYK, so that it can be told apart).
// Pure functions.

"use strict";

const { orientation } = require("./shrink.js");

/** The order a block's 64 values are stored in: from the coarsest detail to the finest. */
const ZIGZAG = new Uint8Array([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);

/**
 * A progressive JPEG has all its values in memory, two bytes each, until the last of them is
 * read: no more bytes of them than this (a 40 million pixel photo with its colour at half size
 * just fits).
 */
const MAX_PROGRESSIVE = 128 * 1024 * 1024;

/** What decode() throws for a JPEG in a printer's four colours. */
const CMYK = "CMYK colours";

const fail = (why) => {
  throw new Error(why);
};

/** A table of codes, set up so that most are found in one look: the next 9 bits name the value. */
function codes(counts, values) {
  const fast = new Uint16Array(512); // (the code's length << 8) | its value; 0: a longer code
  const [below, shift] = [new Int32Array(17), new Int32Array(17)];
  let [code, k] = [0, 0];
  for (let length = 1; length <= 16; length++) {
    shift[length] = k - code;
    for (let i = 0; i < counts[length - 1]; i++, code++, k++) {
      if (code >= 1 << length) fail("a broken code table");
      if (length <= 9) fast.fill((length << 8) | values[k], code << (9 - length), (code + 1) << (9 - length));
    }
    below[length] = code;
    code <<= 1;
  }
  return { fast, below, shift, values };
}

/** The numbers that turn a block's stored values back into n x n pixels (n: 1, 2, 4 or 8). */
function waves(n) {
  const t = new Float64Array(n * n);
  for (let x = 0; x < n; x++) for (let u = 0; u < n; u++) t[x * n + u] = ((u === 0 ? Math.SQRT1_2 : 1) / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / (2 * n));
  return t;
}

/**
 * Reads a JPEG. `least(width, height)` says how small a picture ({ width, height }) is still
 * enough; the file is read at an eighth, a quarter or a half of its size when that gives at
 * least as much. `open({ width, height, channels: 3, orientation })` is called with the size
 * the rows will have, and gives back the function that takes each row (RGB bytes), top to bottom.
 */
function decode(b, open, least = null) {
  const end = b.length;
  if (end < 4 || b[0] !== 0xff || b[1] !== 0xd8) fail("not a JPEG");
  const quant = [];
  const tables = [[], []]; // [0]: for the first value of a block, [1]: for the rest
  let frame = null;
  let [restartEvery, adobe, jfif, turn, scans] = [0, -1, false, 1, 0];
  let pos = 2;

  // ---- reading bits ----
  let [bits, have] = [0, 0]; // the next bits, from the top of `bits` down; how many are there
  const fill = () => {
    while (have <= 24) {
      let byte = 0;
      if (pos < end) {
        byte = b[pos];
        if (byte !== 0xff) pos++;
        else if (b[pos + 1] === 0) pos += 2; // FF 00 stands for a plain FF
        else byte = 0; // a marker: this part ends here; zeros until the reading stops
      }
      bits |= byte << (24 - have);
      have += 8;
    }
  };
  const value = (table) => {
    if (have < 16) fill();
    const found = table.fast[bits >>> 23];
    if (found) {
      bits <<= found >> 8;
      have -= found >> 8;
      return found & 255;
    }
    const next = bits >>> 16;
    for (let length = 10; length <= 16; length++) {
      const code = next >>> (16 - length);
      if (code < table.below[length]) {
        bits <<= length;
        have -= length;
        return table.values[code + table.shift[length]];
      }
    }
    return fail("a code that is in no table");
  };
  const take = (n) => {
    if (have < n) fill();
    const v = bits >>> (32 - n);
    bits <<= n;
    have -= n;
    return v;
  };
  /** A number of `n` bits; the lower half of what n bits can say stands for the negative ones. */
  const number = (n) => {
    const v = take(n);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  };

  // ---- a block's values into pixels ----
  let [N, T] = [8, null];
  const block = new Int32Array(64);
  const half = new Float64Array(64);
  const pixels = (plane, o, stride) => {
    let flat = true;
    for (let v = 0; v < N && flat; v++) for (let u = v ? 0 : 1; u < N; u++) if (block[v * 8 + u]) { flat = false; break; }
    if (flat) {
      const s = block[0] / 8 + 128.5;
      const g = s < 0 ? 0 : s > 255 ? 255 : s | 0;
      for (let y = 0; y < N; y++) plane.fill(g, o + y * stride, o + y * stride + N);
      return;
    }
    for (let v = 0; v < N; v++) {
      for (let x = 0; x < N; x++) {
        let s = 0;
        for (let u = 0; u < N; u++) s += T[x * N + u] * block[v * 8 + u];
        half[v * N + x] = s;
      }
    }
    for (let x = 0; x < N; x++) {
      for (let y = 0; y < N; y++) {
        let s = 128.5;
        for (let v = 0; v < N; v++) s += T[y * N + v] * half[v * N + x];
        plane[o + y * stride + x] = s < 0 ? 0 : s > 255 ? 255 : s | 0;
      }
    }
  };

  // ---- one block of each kind of scan ----
  let [first, last, high, low, run] = [0, 63, 0, 0, 0];
  /** A whole block at once (not progressive): read, and drawn into the component's plane. */
  const whole = (c, row, col) => {
    block.fill(0);
    const q = c.q;
    const t = value(c.dc);
    c.before += t ? number(t) : 0;
    block[0] = c.before * q[0];
    for (let k = 1; k < 64; ) {
      const rs = value(c.ac);
      const s = rs & 15;
      if (s === 0) {
        if (rs < 0xf0) break;
        k += 16;
        continue;
      }
      k += rs >> 4;
      if (k > 63) fail("a block with too many values");
      const z = ZIGZAG[k++];
      block[z] = number(s) * q[z];
    }
    pixels(c.plane, row * N * c.stride + col * N, c.stride);
  };
  const dcFirst = (c, row, col) => {
    const t = value(c.dc);
    c.before += t ? number(t) : 0;
    c.kept[(row * c.across + col) * 64] = c.before << low;
  };
  const dcMore = (c, row, col) => {
    if (take(1)) c.kept[(row * c.across + col) * 64] |= 1 << low;
  };
  const acFirst = (c, row, col) => {
    if (run > 0) return void run--;
    const at = (row * c.across + col) * 64;
    for (let k = first; k <= last; ) {
      const rs = value(c.ac);
      const [s, r] = [rs & 15, rs >> 4];
      if (s === 0) {
        if (r < 15) {
          run = (1 << r) - 1 + (r ? take(r) : 0);
          break;
        }
        k += 16;
        continue;
      }
      k += r;
      if (k > 63) fail("a block with too many values");
      c.kept[at + ZIGZAG[k++]] = number(s) * (1 << low);
    }
  };
  const acMore = (c, row, col) => {
    const [kept, at] = [c.kept, (row * c.across + col) * 64];
    const [plus, minus] = [1 << low, -1 << low];
    /** One more bit for a value that is already there. */
    const sharpen = (i) => {
      if (take(1) && (kept[i] & plus) === 0) kept[i] += kept[i] >= 0 ? plus : minus;
    };
    let k = first;
    if (run === 0) {
      for (; k <= last; k++) {
        const rs = value(c.ac);
        let [s, r] = [rs & 15, rs >> 4];
        if (s) s = take(1) ? plus : minus;
        else if (r < 15) {
          run = (1 << r) + (r ? take(r) : 0);
          break;
        }
        // past the values that are there, each getting its bit, and `r` that are still nothing
        for (; k <= last; k++) {
          const i = at + ZIGZAG[k];
          if (kept[i]) sharpen(i);
          else if (--r < 0) break;
        }
        if (s && k <= last) kept[at + ZIGZAG[k]] = s;
      }
    }
    if (run > 0) {
      for (; k <= last; k++) {
        const i = at + ZIGZAG[k];
        if (kept[i]) sharpen(i);
      }
      run--;
    }
  };

  /** Reads one scan: the packed data after an SOS marker, for the components it names. */
  const scan = (parts) => {
    const one = parts.length === 1 ? parts[0] : null;
    const kind = !frame.progressive ? whole : first === 0 ? (high === 0 ? dcFirst : dcMore) : high === 0 ? acFirst : acMore;
    [bits, have, run] = [0, 0, 0];
    for (const c of parts) c.before = 0;
    // a scan of one component goes block by block over its real size, not over whole groups
    const wide = one ? Math.ceil(Math.ceil((frame.width * one.h) / frame.hmax) / 8) : frame.across;
    const tall = one ? Math.ceil(Math.ceil((frame.height * one.v) / frame.vmax) / 8) : frame.down;
    for (let i = 0, n = wide * tall; i < n; i++) {
      if (restartEvery && i && i % restartEvery === 0) {
        // each stretch between two restart markers stands alone
        [bits, have, run] = [0, 0, 0];
        for (const c of parts) c.before = 0;
        while (pos + 1 < end && !(b[pos] === 0xff && b[pos + 1] !== 0 && b[pos + 1] !== 0xff)) pos++;
        if (!(b[pos + 1] >= 0xd0 && b[pos + 1] <= 0xd7)) return; // the scan ends early: what is missing stays grey
        pos += 2;
      }
      const [row, col] = [Math.floor(i / wide), i % wide];
      if (one) kind(one, row, col);
      else for (const c of parts) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) kind(c, row * c.v + v, col * c.h + h);
    }
  };

  // ---- the file's parts, one after the other ----
  while (pos + 4 <= end) {
    if (b[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = b[pos + 1];
    if (marker === 0xff || marker === 0) {
      pos++;
      continue;
    }
    pos += 2;
    if (marker === 0xd9) break; // the end
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const length = b.readUInt16BE(pos);
    const [from, to] = [pos + 2, Math.min(end, pos + length)];
    if (length < 2) fail("a broken part");
    pos = to;
    if (marker === 0xdb) {
      for (let p = from; p < to; ) {
        const [wide, id] = [b[p] >> 4, b[p] & 15];
        const q = new Int32Array(64);
        if (p + 1 + 64 * (wide ? 2 : 1) > to) fail("a table cut short");
        for (let i = 0; i < 64; i++) q[ZIGZAG[i]] = wide ? b.readUInt16BE(p + 1 + i * 2) : b[p + 1 + i];
        quant[id] = q;
        p += 1 + 64 * (wide ? 2 : 1);
      }
    } else if (marker === 0xc4) {
      for (let p = from; p + 17 <= to; ) {
        const [kind, id] = [b[p] >> 4, b[p] & 15];
        const counts = b.subarray(p + 1, p + 17);
        const n = counts.reduce((a, c) => a + c, 0);
        if (kind > 1 || p + 17 + n > to) fail("a broken code table");
        tables[kind][id] = codes(counts, b.subarray(p + 17, p + 17 + n));
        p += 17 + n;
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) {
      if (marker > 0xc2) fail(marker === 0xc3 || marker === 0xc7 || marker === 0xcb || marker === 0xcf ? "a lossless JPEG" : marker >= 0xc9 ? "arithmetic coding" : "a JPEG in layers");
      if (frame) fail("two pictures in one");
      if (b[from] !== 8) fail(`${b[from]} bits a value`);
      const [height, width, n] = [b.readUInt16BE(from + 1), b.readUInt16BE(from + 3), b[from + 5]];
      if (!(width >= 1 && height >= 1)) fail("no size");
      if (n !== 1 && n !== 3) fail(n === 4 ? CMYK : "an unknown kind of colours");
      if (from + 6 + n * 3 > to) fail("a header cut short");
      const parts = [];
      for (let i = 0; i < n; i++) {
        const p = from + 6 + i * 3;
        const c = { id: b[p], h: b[p + 1] >> 4, v: b[p + 1] & 15, table: b[p + 2], before: 0 };
        if (!(c.h >= 1 && c.h <= 4 && c.v >= 1 && c.v <= 4)) fail("a broken header");
        parts.push(c);
      }
      if (n === 1) parts[0].h = parts[0].v = 1; // alone, a component is never stored smaller
      const [hmax, vmax] = [Math.max(...parts.map((c) => c.h)), Math.max(...parts.map((c) => c.v))];
      frame = { progressive: marker === 0xc2, width, height, parts, hmax, vmax, across: Math.ceil(width / (8 * hmax)), down: Math.ceil(height / (8 * vmax)) };
      if (frame.progressive && parts.reduce((n, c) => n + frame.across * c.h * frame.down * c.v * 128, 0) > MAX_PROGRESSIVE) fail("progressive, with too many pixels");
      const enough = least?.(width, height) ?? { width, height };
      N = [1, 2, 4].find((n) => Math.ceil((width * n) / 8) >= enough.width && Math.ceil((height * n) / 8) >= enough.height) ?? 8;
      T = waves(N);
      for (const c of parts) {
        c.across = frame.across * c.h;
        c.rows = frame.down * c.v;
        c.stride = c.across * N;
        c.plane = new Uint8Array(c.stride * c.rows * N).fill(128);
        if (frame.progressive) c.kept = new Int16Array(c.across * c.rows * 64);
      }
    } else if (marker === 0xdd) restartEvery = b.readUInt16BE(from);
    else if (marker === 0xe0) jfif ||= b.toString("latin1", from, from + 4) === "JFIF";
    else if (marker === 0xe1 && b.toString("latin1", from, from + 6) === "Exif\0\0") turn = orientation(b.subarray(from + 6, to));
    else if (marker === 0xee && b.toString("latin1", from, from + 5) === "Adobe" && to - from >= 12) adobe = b[from + 11];
    else if (marker === 0xda) {
      if (!frame) fail("pixels before the header");
      const n = b[from];
      if (n < 1 || n > 4 || from + 4 + n * 2 > to) fail("a broken scan");
      const parts = [];
      for (let i = 0; i < n; i++) {
        const c = frame.parts.find((c) => c.id === b[from + 1 + i * 2]);
        if (!c || parts.includes(c)) fail("a broken scan");
        [c.dc, c.ac] = [tables[0][b[from + 2 + i * 2] >> 4], tables[1][b[from + 2 + i * 2] & 15]];
        c.q ??= quant[c.table];
        if (!c.q) fail("a table that is missing");
        parts.push(c);
      }
      [first, last, high, low] = [b[from + 1 + n * 2], b[from + 2 + n * 2], b[from + 3 + n * 2] >> 4, b[from + 3 + n * 2] & 15];
      if (!frame.progressive) [first, last, high, low] = [0, 63, 0, 0];
      if (first > last || last > 63 || low > 13 || (first > 0 && n > 1)) fail("a broken scan");
      for (const c of parts) if ((first === 0 && high === 0 && !c.dc) || ((last > 0 || !frame.progressive) && !c.ac)) fail("a table that is missing");
      scan(parts);
      scans++;
      // on to the next marker; the bits read ahead never went past it
      while (pos + 1 < end && !(b[pos] === 0xff && b[pos + 1] !== 0 && b[pos + 1] !== 0xff && !(b[pos + 1] >= 0xd0 && b[pos + 1] <= 0xd7))) pos++;
    }
  }
  if (!frame || !scans) fail("no pixels");

  // a progressive JPEG has all its values only now: every block into pixels
  if (frame.progressive) {
    for (const c of frame.parts) {
      for (let row = 0; row < c.rows; row++) {
        for (let col = 0; col < c.across; col++) {
          const at = (row * c.across + col) * 64;
          for (let v = 0; v < N; v++) for (let u = 0; u < N; u++) block[v * 8 + u] = c.kept[at + v * 8 + u] * c.q[v * 8 + u];
          pixels(c.plane, row * N * c.stride + col * N, c.stride);
        }
      }
      c.kept = null;
    }
  }

  // ---- the components into rows of RGB ----
  const { parts, hmax, vmax } = frame;
  const [W, H] = [Math.ceil((frame.width * N) / 8), Math.ceil((frame.height * N) / 8)];
  const push = open({ width: W, height: H, channels: 3, orientation: turn });
  // red, green and blue as they are when an Adobe note says so, or the components are named R, G, B
  const rgb = parts.length === 3 && (adobe === 0 || (adobe < 0 && !jfif && parts.map((c) => c.id).join() === "82,71,66"));
  for (const c of parts) {
    c.line = new Uint8Array(W);
    c.full = c.h === hmax && c.v === vmax;
    if (c.full) continue;
    // stored smaller: each pixel is mixed from the nearest stored ones, which sit between the pixels
    c.wide = Math.max(1, Math.min(c.stride, Math.ceil((Math.ceil((frame.width * c.h) / hmax) * N) / 8)));
    c.tall = Math.max(1, Math.min(c.rows * N, Math.ceil((Math.ceil((frame.height * c.v) / vmax) * N) / 8)));
    [c.left, c.right, c.share, c.mix] = [new Int32Array(W), new Int32Array(W), new Float32Array(W), new Float32Array(c.wide)];
    for (let x = 0; x < W; x++) {
      const at = ((x + 0.5) * c.h) / hmax - 0.5;
      const i = Math.floor(at);
      c.share[x] = at - i;
      c.left[x] = Math.min(c.wide - 1, Math.max(0, i));
      c.right[x] = Math.min(c.wide - 1, Math.max(0, i + 1));
    }
  }
  const row = new Uint8Array(W * 3);
  for (let y = 0; y < H; y++) {
    for (const c of parts) {
      if (c.full) {
        c.line = c.plane.subarray(y * c.stride, y * c.stride + W);
        continue;
      }
      const at = ((y + 0.5) * c.v) / vmax - 0.5;
      const i = Math.floor(at);
      const share = at - i;
      const [up, down] = [Math.min(c.tall - 1, Math.max(0, i)) * c.stride, Math.min(c.tall - 1, Math.max(0, i + 1)) * c.stride];
      const { plane, mix, left, right, line } = c;
      for (let x = 0; x < c.wide; x++) mix[x] = plane[up + x] * (1 - share) + plane[down + x] * share;
      for (let x = 0; x < W; x++) line[x] = mix[left[x]] * (1 - c.share[x]) + mix[right[x]] * c.share[x] + 0.5;
    }
    if (parts.length === 1) {
      const g = parts[0].line;
      for (let x = 0, o = 0; x < W; x++, o += 3) row[o] = row[o + 1] = row[o + 2] = g[x];
    } else {
      const [l0, l1, l2] = [parts[0].line, parts[1].line, parts[2].line];
      if (rgb) {
        for (let x = 0, o = 0; x < W; x++, o += 3) {
          row[o] = l0[x];
          row[o + 1] = l1[x];
          row[o + 2] = l2[x];
        }
      } else {
        // brightness and two colour differences into red, green and blue
        for (let x = 0, o = 0; x < W; x++, o += 3) {
          const [Y, cb, cr] = [l0[x] + 0.5, l1[x] - 128, l2[x] - 128];
          const [r, g, bl] = [Y + 1.402 * cr, Y - 0.344136 * cb - 0.714136 * cr, Y + 1.772 * cb];
          row[o] = r < 0 ? 0 : r > 255 ? 255 : r;
          row[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          row[o + 2] = bl < 0 ? 0 : bl > 255 ? 255 : bl;
        }
      }
    }
    push(row, 0);
  }
}

module.exports = { decode, CMYK };
