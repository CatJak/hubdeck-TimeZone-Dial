// GIF files: reading one into its pictures, one after another, each as the whole screen looks
// while it shows (a GIF's later pictures are often only the part that changed). Every kind is
// read: 87a and 89a, a palette for the file or for each picture, interlaced or not, see-through
// pixels, and each way a picture is taken away before the next. Nothing is needed but Node.
// A file cut short gives the pictures that are whole. Pure functions: bytes in, pixels out.

"use strict";

/** A delay this short (in ms) or shorter is played as DELAY, as browsers and HubDeck do. */
const SHORTEST = 10;
const DELAY = 100;
/** An interlaced picture's rows come in four rounds: where each starts and how far apart its rows are. */
const ROUNDS = [[0, 8], [4, 8], [2, 4], [1, 2]];

const fail = (why) => {
  throw new Error(why);
};

/** The file's start: the screen's size, the palette all pictures share (or null), where the rest begins. */
function header(b) {
  if (b.length < 13 || !/^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) fail("not a GIF");
  const [width, height, flags] = [b.readUInt16LE(6), b.readUInt16LE(8), b[10]];
  if (!(width >= 1 && height >= 1)) fail("no size");
  const colours = flags & 0x80 ? 2 << (flags & 7) : 0;
  return { width, height, palette: colours ? b.subarray(13, 13 + colours * 3) : null, at: 13 + colours * 3 };
}

/**
 * Goes through the file's pictures. `each` gets one's facts: { x, y, width, height, interlaced,
 * palette, bits, from, to (its packed pixels, still in their blocks), dispose, delay (ms), clear
 * (the see-through colour, or -1), whole (false: the file ends inside it) }; it returns false to stop.
 */
function walk(b, each) {
  const head = header(b);
  let at = head.at;
  let control = { dispose: 0, delay: DELAY, clear: -1 };
  /** Past the blocks that start at `from`; -1 when the file ends first. */
  const past = (from) => {
    for (let p = from; p < b.length; ) {
      const n = b[p++];
      if (!n) return p;
      p += n;
    }
    return -1;
  };
  while (at < b.length) {
    const kind = b[at++];
    if (kind === 0x21) {
      // an extension: only the one that says how the next picture is shown matters
      if (b[at] === 0xf9 && b[at + 1] >= 4 && at + 6 <= b.length) {
        const flags = b[at + 2];
        const ms = b.readUInt16LE(at + 3) * 10;
        control = { dispose: (flags >> 2) & 7, delay: ms <= SHORTEST ? DELAY : ms, clear: flags & 1 ? b[at + 5] : -1 };
      }
      at = past(at + 1);
      if (at < 0) break;
      continue;
    }
    if (kind !== 0x2c || at + 9 > b.length) break; // the end (0x3b), or nothing known
    const flags = b[at + 8];
    const found = { x: b.readUInt16LE(at), y: b.readUInt16LE(at + 2), width: b.readUInt16LE(at + 4), height: b.readUInt16LE(at + 6), interlaced: (flags & 0x40) !== 0, palette: head.palette, ...control };
    at += 9;
    if (flags & 0x80) {
      const colours = 2 << (flags & 7);
      found.palette = b.subarray(at, at + colours * 3);
      at += colours * 3;
    }
    if (at >= b.length) break;
    found.bits = b[at++];
    found.from = at;
    at = past(at);
    found.whole = at >= 0;
    found.to = found.whole ? at : b.length;
    if (each(found) === false || !found.whole) break;
    control = { dispose: 0, delay: DELAY, clear: -1 };
  }
  return head;
}

/** How long each picture of the file shows, in ms. No pixels are read: this is quick. */
function delays(bytes) {
  const all = [];
  walk(bytes, (f) => void (f.whole && all.push(f.delay)));
  return all;
}

/**
 * Unpacks a picture's pixels (LZW): `b` from `from` to `to` holds them in blocks, `bits` is the
 * first code's size less one, `out` takes `wanted` colour numbers. Returns how many were made:
 * fewer than wanted when the data ends early or is broken.
 */
function unpack(b, from, to, bits, out, wanted, tables) {
  if (!(bits >= 1 && bits <= 8)) return 0;
  const { prefix, suffix, stack } = tables;
  const clear = 1 << bits;
  const end = clear + 1;
  let [size, next, last, first] = [bits + 1, end + 1, -1, 0];
  let mask = (1 << size) - 1;
  let [held, count, made] = [0, 0, 0];
  let [at, left] = [from, 0]; // `left`: the bytes still to come in this block
  while (made < wanted) {
    while (count < size) {
      if (left === 0) {
        if (at >= to || !(left = b[at++])) return made;
      }
      if (at >= to) return made;
      held |= b[at++] << count;
      count += 8;
      left--;
    }
    const code = held & mask;
    held >>>= size;
    count -= size;
    if (code === clear) {
      [size, next, last] = [bits + 1, end + 1, -1];
      mask = (1 << size) - 1;
      continue;
    }
    if (code === end) break;
    if (last < 0) {
      if (code >= clear) break; // broken
      out[made++] = first = last = code;
      continue;
    }
    let [c, top] = [code, 0];
    if (code >= next) {
      if (code > next) break; // broken
      // the code that is only now being made: the last run, and its first colour again
      stack[top++] = first;
      c = last;
    }
    while (c >= clear) {
      stack[top++] = suffix[c];
      c = prefix[c];
    }
    stack[top++] = first = c;
    if (next < 4096) {
      prefix[next] = last;
      suffix[next] = first;
      if (++next > mask && size < 12) mask = (1 << ++size) - 1;
    }
    last = code;
    while (top > 0 && made < wanted) out[made++] = stack[--top];
  }
  return made;
}

/**
 * Plays the file: `show(screen, index, delay)` is called for each picture with the whole screen
 * as it then looks ({ width, height, channels: 4, data }: RGBA, used again for the next picture,
 * so keep a copy of what is needed) and how long it shows, in ms; it returns false to stop.
 * Returns { width, height, frames }: how many pictures were shown. Throws when there is none.
 */
function play(bytes, show) {
  const { width, height } = header(bytes);
  const screen = { width, height, channels: 4, data: new Uint8Array(width * height * 4) };
  const canvas = screen.data;
  const tables = { prefix: new Uint16Array(4096), suffix: new Uint8Array(4096), stack: new Uint8Array(4097) };
  let before = null; // the picture shown last: how it is taken away, and where it was
  let under = null; // what was under it, when it is to be put back
  let colours = new Uint8Array(0);
  let frames = 0;
  walk(bytes, (f) => {
    // only what is on the screen is drawn
    const [w, h] = [Math.max(0, Math.min(f.width, width - f.x)), Math.max(0, Math.min(f.height, height - f.y))];
    const wanted = f.width * f.height;
    if (colours.length < wanted) colours = new Uint8Array(wanted);
    const made = f.palette ? unpack(bytes, f.from, f.to, f.bits, colours, wanted, tables) : 0;
    // a picture cut short is left out, unless there is no other to show and it has something
    if (made < wanted && (frames > 0 || made === 0)) return false;
    if (before) {
      for (let r = 0; r < before.h; r++) {
        const o = ((before.y + r) * width + before.x) * 4;
        if (before.dispose === 2) canvas.fill(0, o, o + before.w * 4);
        else if (before.dispose >= 3) canvas.set(under.subarray(o, o + before.w * 4), o);
      }
    }
    if (f.dispose >= 3) {
      under ??= new Uint8Array(canvas.length);
      for (let r = 0; r < h; r++) {
        const o = ((f.y + r) * width + f.x) * 4;
        under.set(canvas.subarray(o, o + w * 4), o);
      }
    }
    const { palette, clear } = f;
    const most = Math.floor(palette ? palette.length / 3 : 0);
    const row = (from, r) => {
      if (r >= h) return;
      const n = Math.min(w, made - from);
      for (let i = 0, o = ((f.y + r) * width + f.x) * 4; i < n; i++, o += 4) {
        const c = colours[from + i];
        if (c === clear || c >= most) continue;
        canvas[o] = palette[c * 3];
        canvas[o + 1] = palette[c * 3 + 1];
        canvas[o + 2] = palette[c * 3 + 2];
        canvas[o + 3] = 255;
      }
    };
    if (f.interlaced) {
      let from = 0;
      for (const [start, step] of ROUNDS) for (let r = start; r < f.height; r += step, from += f.width) row(from, r);
    } else for (let r = 0; r < f.height; r++) row(r * f.width, r);
    before = { dispose: f.dispose, x: f.x, y: f.y, w, h };
    return show(screen, frames++, f.delay);
  });
  if (!frames) fail("no picture in it");
  return { width, height, frames };
}

module.exports = { play, delays, header };
