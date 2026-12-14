// Making a picture smaller, or cutting a part out of it: each new pixel is the weighted mean of
// the old ones around it, more of them the more the picture shrinks, so nothing flickers or
// goes jagged. Pictures are { width, height, channels (3: RGB, 4: RGBA), data (one byte each) }.
// Pure functions: pixels in, pixels out.

"use strict";

/**
 * Which old pixels make each new one along one side, and how much each counts. `from`..`to` is
 * the part of the old side that is kept (in pixels, fractions allowed).
 */
function taps(size, into, from = 0, to = size) {
  const step = (to - from) / into;
  const reach = Math.max(1, step);
  const most = Math.ceil(reach) * 2 + 1;
  const [first, count, weights] = [new Int32Array(into), new Int32Array(into), new Float32Array(into * most)];
  for (let i = 0; i < into; i++) {
    const middle = from + (i + 0.5) * step;
    let lo = Math.max(0, Math.floor(middle - reach));
    let hi = Math.min(size, Math.ceil(middle + reach));
    let sum = 0;
    for (let k = lo; k < hi; k++) {
      const w = Math.max(0, 1 - Math.abs((k + 0.5 - middle) / reach));
      weights[i * most + k - lo] = w;
      sum += w;
    }
    if (!(sum > 0)) {
      // off the picture's edge: the nearest pixel alone
      lo = Math.min(size - 1, Math.max(0, Math.floor(middle)));
      hi = lo + 1;
      weights.fill(0, i * most, (i + 1) * most);
      weights[i * most] = sum = 1;
    }
    // the ends that count for nothing are left out
    while (hi - lo > 1 && weights[i * most + hi - lo - 1] === 0) hi--;
    let skip = 0;
    while (hi - lo - skip > 1 && weights[i * most + skip] === 0) skip++;
    for (let k = 0; k < hi - lo - skip; k++) weights[i * most + k] = weights[i * most + k + skip] / sum;
    first[i] = lo + skip;
    count[i] = hi - lo - skip;
  }
  return { first, count, weights, most };
}

/**
 * Takes a picture row by row, top to bottom, and keeps only its smaller self: a big picture
 * never has to be whole in memory. `part`: the square or oblong of the old picture that is kept
 * ({ x, y, width, height }), all of it when left out.
 */
class Shrinker {
  constructor(width, height, channels, toWidth, toHeight, part = null) {
    Object.assign(this, { width, height, channels, toWidth, toHeight });
    this.same = !part && width === toWidth && height === toHeight;
    this.data = new Uint8Array(toWidth * toHeight * channels);
    this.y = 0; // the old row that comes next
    this.row = 0; // the new row that is made next
    if (this.same) return;
    this.across = part ? taps(width, toWidth, part.x, part.x + part.width) : taps(width, toWidth);
    this.down = part ? taps(height, toHeight, part.y, part.y + part.height) : taps(height, toHeight);
    this.lines = new Map(); // old row -> that row, already as narrow as the new picture
    this.spare = [];
    this.y = this.down.first[0];
  }

  /** The old row this still waits for, or -1 when the new picture is whole. */
  get wants() {
    return this.row < this.toHeight ? this.y : -1;
  }

  /** The next row of the old picture: `width * channels` bytes of `row`, from `at` on. */
  push(row, at = 0) {
    const { channels: ch, toWidth } = this;
    if (this.row >= this.toHeight) return;
    if (this.same) {
      this.data.set(row.subarray(at, at + toWidth * ch), this.y * toWidth * ch);
      this.y++;
      this.row = this.y;
      return;
    }
    const { first, count, weights, most } = this.across;
    const line = this.spare.pop() ?? new Float32Array(toWidth * ch);
    if (ch === 3) {
      for (let x = 0, o = 0; x < toWidth; x++, o += 3) {
        let [r, g, b] = [0, 0, 0];
        let p = at + first[x] * 3;
        for (let k = x * most, end = k + count[x]; k < end; k++, p += 3) {
          const w = weights[k];
          r += w * row[p];
          g += w * row[p + 1];
          b += w * row[p + 2];
        }
        line[o] = r;
        line[o + 1] = g;
        line[o + 2] = b;
      }
    } else {
      // see-through pixels count for as much colour as they show
      for (let x = 0, o = 0; x < toWidth; x++, o += 4) {
        let [r, g, b, a] = [0, 0, 0, 0];
        let p = at + first[x] * 4;
        for (let k = x * most, end = k + count[x]; k < end; k++, p += 4) {
          const w = weights[k] * row[p + 3];
          r += w * row[p];
          g += w * row[p + 1];
          b += w * row[p + 2];
          a += w;
        }
        line[o] = r;
        line[o + 1] = g;
        line[o + 2] = b;
        line[o + 3] = a;
      }
    }
    this.lines.set(this.y++, line);
    // every new row whose old rows are all here
    const down = this.down;
    while (this.row < this.toHeight && down.first[this.row] + down.count[this.row] <= this.y) {
      const [j, out] = [this.row, this.data];
      const sum = (this.sum ??= new Float32Array(toWidth * ch)).fill(0);
      for (let k = 0; k < down.count[j]; k++) {
        const [w, l] = [down.weights[j * down.most + k], this.lines.get(down.first[j] + k)];
        for (let i = 0; i < sum.length; i++) sum[i] += w * l[i];
      }
      let o = j * toWidth * ch;
      if (ch === 3) for (let i = 0; i < sum.length; i++) out[o++] = sum[i] + 0.5; // a byte array cuts the fraction off, and keeps 0..255
      else {
        for (let i = 0; i < sum.length; i += 4, o += 4) {
          const a = sum[i + 3];
          if (a > 0) {
            out[o] = Math.min(255, sum[i] / a + 0.5);
            out[o + 1] = Math.min(255, sum[i + 1] / a + 0.5);
            out[o + 2] = Math.min(255, sum[i + 2] / a + 0.5);
            out[o + 3] = Math.min(255, a + 0.5);
          }
        }
      }
      this.row++;
      const keep = this.row < this.toHeight ? down.first[this.row] : Infinity;
      for (const [y, l] of this.lines) {
        if (y >= keep) break;
        this.lines.delete(y);
        this.spare.push(l);
      }
    }
    // rows between two new ones that neither needs
    if (this.row < this.toHeight && this.y < down.first[this.row]) this.y = down.first[this.row];
  }

  /** The new picture. Rows that never came stay black (see-through, with 4 channels). */
  get picture() {
    return { width: this.toWidth, height: this.toHeight, channels: this.channels, data: this.data };
  }
}

/**
 * The part of a picture ({ x, y, width, height }, in its pixels, fractions allowed) as a new
 * picture of `toWidth` x `toHeight`.
 */
function cut(picture, part, toWidth, toHeight) {
  const { width, height, channels, data } = picture;
  const s = new Shrinker(width, height, channels, toWidth, toHeight, part);
  for (let y = s.wants; y >= 0 && y < height; y = s.wants) {
    s.y = y;
    s.push(data, y * width * channels);
  }
  return s.picture;
}

/**
 * A picture turned or mirrored as a camera's note says it should be shown (EXIF orientation,
 * 1 to 8; 1 and anything unknown: as it is).
 */
function upright(picture, orientation) {
  const { width: w, height: h, channels: ch, data } = picture;
  if (!(orientation >= 2 && orientation <= 8)) return picture;
  const turned = orientation >= 5; // on its side: width and height change places
  const [W, H] = turned ? [h, w] : [w, h];
  const out = new Uint8Array(W * H * ch);
  for (let Y = 0, o = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++, o += ch) {
      let x, y;
      switch (orientation) {
        case 2: [x, y] = [w - 1 - X, Y]; break; // mirrored
        case 3: [x, y] = [w - 1 - X, h - 1 - Y]; break; // upside down
        case 4: [x, y] = [X, h - 1 - Y]; break; // mirrored top to bottom
        case 5: [x, y] = [Y, X]; break; // mirrored and on its side
        case 6: [x, y] = [Y, h - 1 - X]; break; // on its side: turned a quarter clockwise to show
        case 7: [x, y] = [w - 1 - Y, h - 1 - X]; break;
        default: [x, y] = [w - 1 - Y, X]; // 8: turned a quarter the other way
      }
      const p = (y * w + x) * ch;
      for (let c = 0; c < ch; c++) out[o + c] = data[p + c];
    }
  }
  return { width: W, height: H, channels: ch, data: out };
}

/**
 * How a camera's note (EXIF, as a TIFF directory) says the picture is to be turned: 1 to 8, 1
 * when it says nothing.
 */
function orientation(tiff) {
  try {
    const little = tiff.toString("latin1", 0, 2) === "II";
    if (!little && tiff.toString("latin1", 0, 2) !== "MM") return 1;
    const u16 = (at) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
    const u32 = (at) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
    if (u16(2) !== 42) return 1;
    const dir = u32(4);
    for (let i = 0, n = u16(dir); i < n; i++) {
      const entry = dir + 2 + i * 12;
      if (u16(entry) === 0x0112) {
        const v = u16(entry + 2) === 3 ? u16(entry + 8) : u32(entry + 8);
        return v >= 1 && v <= 8 ? v : 1;
      }
    }
  } catch {
    // cut short: no note
  }
  return 1;
}

module.exports = { Shrinker, cut, upright, orientation };
