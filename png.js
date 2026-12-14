// PNG files: reading one into pixels, row by row, and writing pixels as one. Node's own zlib does
// the packing; nothing else is needed. Every kind of PNG is read: grey, colour or a palette, 1 to
// 16 bits, with or without see-through parts, interlaced or not. Pure functions.

"use strict";

const zlib = require("node:zlib");
const { orientation } = require("./shrink.js");

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** How many values a pixel has, by colour type: grey, -, RGB, palette, grey + alpha, -, RGBA. */
const VALUES = [1, 0, 3, 1, 2, 0, 4];
/** The bit depths each colour type may have. */
const DEPTHS = [[1, 2, 4, 8, 16], [], [8, 16], [1, 2, 4, 8], [8, 16], [], [8, 16]];
/** An interlaced PNG is whole in memory while it is read: no more pixels than this. */
const MAX_INTERLACED = 8_000_000;
/** The seven passes of an interlaced PNG: where each starts and how far apart its pixels are. */
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

const fail = (why) => {
  throw new Error(why);
};

/** The file's parts: its header, palette, what is see-through, the packed pixels, how to turn it. */
function parts(b) {
  if (b.length < 33 || !b.subarray(0, 8).equals(SIGNATURE)) fail("not a PNG");
  const found = { packed: [], palette: null, clear: null, orientation: 1 };
  for (let at = 8; at + 12 <= b.length; ) {
    const [length, type] = [b.readUInt32BE(at), b.toString("latin1", at + 4, at + 8)];
    const body = b.subarray(at + 8, at + 8 + length);
    if (body.length < length) {
      if (type === "IDAT") found.packed.push(body); // cut short: zlib says so below
      break;
    }
    if (type === "IHDR") {
      if (length < 13) fail("a broken header");
      Object.assign(found, { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], type: body[9], interlaced: body[12] === 1 });
      if (body[10] !== 0 || body[11] !== 0 || body[12] > 1) fail("an unknown way of packing");
    } else if (type === "PLTE") found.palette = body;
    else if (type === "tRNS") found.clear = body;
    else if (type === "IDAT") found.packed.push(body);
    else if (type === "eXIf") found.orientation = orientation(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  const { width, height, depth, type } = found;
  if (!(width >= 1 && height >= 1)) fail("no size");
  if (!DEPTHS[type]?.includes(depth)) fail("an unknown kind of pixels");
  if (type === 3 && !found.palette) fail("no palette");
  if (!found.packed.length) fail("no pixels");
  return found;
}

/** Undoes a row's filter in place. `line`: the row after its filter byte; `above`: the row before, undone. */
function unfilter(filter, line, above, bpp) {
  const n = line.length;
  switch (filter) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) line[i] += line[i - bpp];
      return;
    case 2:
      for (let i = 0; i < n; i++) line[i] += above[i];
      return;
    case 3:
      for (let i = 0; i < bpp; i++) line[i] += above[i] >> 1;
      for (let i = bpp; i < n; i++) line[i] += (line[i - bpp] + above[i]) >> 1;
      return;
    case 4:
      for (let i = 0; i < bpp; i++) line[i] += above[i];
      for (let i = bpp; i < n; i++) {
        const a = line[i - bpp];
        const b = above[i];
        const c = above[i - bpp];
        const pa = b > c ? b - c : c - b;
        const pb = a > c ? a - c : c - a;
        const pc = a + b > c + c ? a + b - c - c : c + c - a - b;
        line[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      return;
    default:
      fail("an unknown row filter");
  }
}

/** Makes the function that turns a row as the file has it into RGB or RGBA bytes. */
function reader({ depth, type, palette, clear }, channels) {
  const alpha = channels === 4;
  // the commonest kinds are already as they are wanted
  if (depth === 8 && ((type === 2 && !alpha) || type === 6)) return (line, n, out) => void out.set(line.subarray(0, n * channels));
  const sample = (line, i) => (depth === 16 ? (line[i * 2] << 8) | line[i * 2 + 1] : depth === 8 ? line[i] : (line[(i * depth) >> 3] >> (8 - depth - ((i * depth) & 7))) & ((1 << depth) - 1));
  /** A value of the file's depth as a byte. */
  const byte = depth === 16 ? (v) => v >> 8 : depth === 8 ? (v) => v : (v) => Math.round((v * 255) / ((1 << depth) - 1));
  if (type === 3) {
    const colours = Math.floor(palette.length / 3);
    return (line, n, out) => {
      for (let i = 0, o = 0; i < n; i++, o += channels) {
        const p = sample(line, i);
        if (p >= colours) fail("a colour that is not in the palette");
        out[o] = palette[p * 3];
        out[o + 1] = palette[p * 3 + 1];
        out[o + 2] = palette[p * 3 + 2];
        if (alpha) out[o + 3] = clear && p < clear.length ? clear[p] : 255;
      }
    };
  }
  if (type === 0 || type === 4) {
    // one grey that is see-through, when the file names one
    const key = type === 0 && clear?.length >= 2 ? clear.readUInt16BE(0) : -1;
    const step = type === 4 ? 2 : 1;
    return (line, n, out) => {
      for (let i = 0, o = 0; i < n; i++, o += channels) {
        const v = sample(line, i * step);
        out[o] = out[o + 1] = out[o + 2] = byte(v);
        if (alpha) out[o + 3] = type === 4 ? byte(sample(line, i * 2 + 1)) : v === key ? 0 : 255;
      }
    };
  }
  const step = type === 6 ? 4 : 3;
  const key = type === 2 && clear?.length >= 6 ? [clear.readUInt16BE(0), clear.readUInt16BE(2), clear.readUInt16BE(4)] : null;
  return (line, n, out) => {
    for (let i = 0, o = 0; i < n; i++, o += channels) {
      const [r, g, b] = [sample(line, i * step), sample(line, i * step + 1), sample(line, i * step + 2)];
      out[o] = byte(r);
      out[o + 1] = byte(g);
      out[o + 2] = byte(b);
      if (alpha) out[o + 3] = type === 6 ? byte(sample(line, i * 4 + 3)) : key && r === key[0] && g === key[1] && b === key[2] ? 0 : 255;
    }
  };
}

/**
 * Reads a PNG. `open({ width, height, channels, orientation })` is called once its size is
 * known, and gives back the function that takes each row (RGB or RGBA bytes), top to bottom.
 */
async function decode(bytes, open) {
  const found = parts(bytes);
  const { width, height, depth, type, interlaced } = found;
  const channels = type === 4 || type === 6 || found.clear ? 4 : 3;
  const bits = VALUES[type] * depth;
  const bpp = Math.max(1, bits >> 3);
  const convert = reader(found, channels);
  const plain = depth === 8 && ((type === 2 && channels === 3) || type === 6); // rows go on as they are
  if (interlaced && width * height > MAX_INTERLACED) fail("interlaced, with too many pixels");
  const push = open({ width, height, channels, orientation: found.orientation });
  const out = new Uint8Array(width * channels);

  if (interlaced) {
    const all = new Uint8Array(width * height * channels);
    const raw = zlib.inflateSync(Buffer.concat(found.packed), { maxOutputLength: (Math.ceil((width * bits) / 8) + 8) * height + 64 });
    let at = 0;
    for (const [x0, y0, dx, dy] of PASSES) {
      const [w, h] = [Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy)];
      if (w < 1 || h < 1) continue;
      const n = Math.ceil((w * bits) / 8);
      let above = new Uint8Array(n);
      for (let j = 0; j < h; j++) {
        if (at + 1 + n > raw.length) fail("cut short");
        const line = raw.subarray(at + 1, at + 1 + n);
        unfilter(raw[at], line, above, bpp);
        at += 1 + n;
        above = line;
        convert(line, w, out);
        for (let i = 0, o = ((y0 + j * dy) * width + x0) * channels; i < w; i++, o += dx * channels) for (let c = 0; c < channels; c++) all[o + c] = out[i * channels + c];
      }
    }
    for (let y = 0; y < height; y++) push(all, y * width * channels);
    return;
  }

  // unpacked as it comes, a row at a time: a big picture is never whole in memory
  const n = Math.ceil((width * bits) / 8);
  let [line, above] = [new Uint8Array(n + 1), new Uint8Array(n + 1)];
  let [have, rows] = [0, 0];
  const take = (chunk) => {
    for (let at = 0; at < chunk.length && rows < height; ) {
      const some = Math.min(chunk.length - at, n + 1 - have);
      line.set(chunk.subarray(at, at + some), have);
      have += some;
      at += some;
      if (have < n + 1) break;
      const pixels = line.subarray(1);
      unfilter(line[0], pixels, above.subarray(1), bpp);
      if (plain) push(pixels, 0);
      else {
        convert(pixels, width, out);
        push(out, 0);
      }
      [line, above, have] = [above, line, 0];
      rows++;
    }
  };
  await new Promise((resolve, reject) => {
    const unpack = zlib.createInflate({ chunkSize: 256 * 1024 });
    unpack.on("data", (chunk) => {
      try {
        take(chunk);
      } catch (e) {
        unpack.destroy();
        reject(e);
      }
    });
    unpack.on("end", resolve);
    unpack.on("error", (e) => (rows >= height ? resolve() : reject(e))); // all rows are here: what is wrong comes after them
    for (const part of found.packed) unpack.write(part);
    unpack.end();
  });
  if (rows < height) fail("cut short");
}

const CRC = new Int32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

/** RGB or RGBA pixels -> a PNG file. Each row gets the filter that leaves it the least to pack. */
function encode({ width, height, channels, data }, level = 6) {
  const n = width * channels;
  const raw = Buffer.alloc((n + 1) * height);
  const tries = [0, 1, 2, 3, 4].map(() => new Uint8Array(n));
  const none = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const line = data.subarray(y * n, (y + 1) * n);
    const above = y ? data.subarray((y - 1) * n, y * n) : none;
    const sums = [0, 0, 0, 0, 0];
    const [t0, t1, t2, t3, t4] = tries;
    for (let i = 0; i < n; i++) {
      const v = line[i];
      const a = i >= channels ? line[i - channels] : 0;
      const b = above[i];
      const c = i >= channels ? above[i - channels] : 0;
      const pa = Math.abs(b - c);
      const pb = Math.abs(a - c);
      const pc = Math.abs(a + b - c - c);
      let d;
      sums[0] += (d = t0[i] = v) < 128 ? d : 256 - d;
      sums[1] += (d = t1[i] = (v - a) & 255) < 128 ? d : 256 - d;
      sums[2] += (d = t2[i] = (v - b) & 255) < 128 ? d : 256 - d;
      sums[3] += (d = t3[i] = (v - ((a + b) >> 1)) & 255) < 128 ? d : 256 - d;
      sums[4] += (d = t4[i] = (v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255) < 128 ? d : 256 - d;
    }
    const best = sums.indexOf(Math.min(...sums));
    raw[y * (n + 1)] = best;
    raw.set(tries[best], y * (n + 1) + 1);
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw, { level })), chunk("IEND", Buffer.alloc(0))]);
}

module.exports = { decode, encode };
