// A video as the dial's background picture: an MP4 or MOV, a WebM or Matroska file. The plugin
// reads no video itself: ffmpeg, which the computer must have, is run twice on the file and
// ends. First for the video's first picture, shrunk as a still picture is; then for the dial's
// squares of its first seconds, as JPEG files, cut for how the picture is zoomed and moved. They
// play as a GIF's pictures do. ffmpeg is started with no shell, reads that one file and nothing
// the file may point to, unpacks the video on one thread at low priority, and is stopped when it
// takes too long.

"use strict";

const { execFile } = require("node:child_process");
const { open } = require("node:fs/promises");
const os = require("node:os");
const { seen, DIAL, PACE, PLAYED, KEPT_SIDE, KEPT_PIXELS } = require("./picture.js");

const FFMPEG = "ffmpeg";
/** The longest ffmpeg may take for the first picture, and for the squares (ms). */
const limits = { first: 15_000, squares: Number(process.env.TZD_VIDEO_AT_MOST) || 30_000 };
/** The most the squares come to: PLAYED at PACE. */
const MOST = PLAYED / PACE;
/** The most ffmpeg may write: a first picture of KEPT_PIXELS in RGB is 8.4 MB. */
const MOST_BYTES = 48 * 1024 * 1024;

/** Photos that start as an MP4 does (HEIC from a phone, AVIF): they are no videos, and are said to be no picture the dial takes. */
const PHOTOS = ["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1", "avif", "avis"];

/** ffmpeg's reader for a file that starts with these bytes ("mov": MP4 and MOV; "matroska": WebM and Matroska), or null: no video. */
function format(head) {
  if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp") return PHOTOS.includes(head.toString("latin1", 8, 12)) ? null : "mov";
  if (head.length >= 12 && ["moov", "mdat", "wide", "free", "skip"].includes(head.toString("latin1", 4, 8))) return "mov";
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return "matroska";
  return null;
}

/** The same, of a file by its path. Rejects when the file can't be opened. */
async function formatOf(file) {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    return format(head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * What ffmpeg is told before what it is to make: read this one file with the reader named,
 * PLAYED of it, its first video and nothing else of it, unpacked on one thread, saying only errors.
 * "file:" before the path: whatever the file is called, it is taken as a file.
 */
const reading = (file, reader) => ["-hide_banner", "-nostdin", "-loglevel", "error", "-threads", "1", "-protocol_whitelist", "file,pipe", "-f", reader, "-t", String(PLAYED / 1000), "-i", `file:${file}`, "-map", "0:v:0", "-an", "-sn", "-dn", "-filter_threads", "1"];

// how much smaller the first picture is kept: as picture.js's keptSize(); `iw*sar` is how wide
// the video shows (its pixels need not be square)
const BY = `min(1,min(${KEPT_SIDE}/min(iw*sar,ih),sqrt(${KEPT_PIXELS}/(iw*sar*ih))))`;

/** ffmpeg's arguments for a video's first picture: a PPM file (plain RGB) on its output. */
function firstArgs(file, reader) {
  return [...reading(file, reader), "-vf", `scale=w='max(1,round(iw*sar*${BY}))':h='max(1,round(ih*${BY}))',setsar=1,format=rgb24`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "ppm", "pipe:1"];
}

/**
 * ffmpeg's arguments for the dial's squares: one each PACE, the part `part` of the video
 * ({ x, y, width, height }: shares of its width and height, 0..1), DIAL each way, JPEG files one
 * after the other on its output. They go by RGB so that the colours are right whichever way the
 * video stores them.
 */
function squaresArgs(file, reader, part) {
  const share = (v) => Math.min(1, Math.max(0, v)).toFixed(6);
  const crop = `crop=w='iw*${share(part.width)}':h='ih*${share(part.height)}':x='iw*${share(part.x)}':y='ih*${share(part.y)}'`;
  return [...reading(file, reader), "-vf", `fps=${1000 / PACE},${crop},scale=${DIAL}:${DIAL}:flags=bicubic,setsar=1,format=rgb24`, "-frames:v", String(MOST), "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"];
}

/** A PPM file's pixels ({ width, height, channels: 3, data }), or null when it is not a whole one. */
function ppm(bytes) {
  const m = /^P6\s+(\d{1,5})\s+(\d{1,5})\s+255\s/.exec(bytes.toString("latin1", 0, 32));
  if (!m) return null;
  const [width, height] = [Number(m[1]), Number(m[2])];
  const size = width * height * 3;
  if (width < 1 || height < 1 || bytes.length < m[0].length + size) return null;
  return { width, height, channels: 3, data: new Uint8Array(bytes.subarray(m[0].length, m[0].length + size)) };
}

/** Where the JPEG file that starts at `at` ends, or -1 when it is not whole. */
function jpegEnd(b, at) {
  let p = at + 2;
  while (p + 2 <= b.length) {
    if (b[p] !== 0xff) return -1;
    const marker = b[p + 1];
    if (marker === 0xff) {
      p++; // a fill byte
      continue;
    }
    if (marker === 0xd9) return p + 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      p += 2; // these stand alone
      continue;
    }
    if (p + 4 > b.length) return -1;
    const length = b.readUInt16BE(p + 2);
    if (length < 2) return -1;
    p += 2 + length;
    if (marker !== 0xda) continue;
    // the picture's data: to the next FF that is no stuffed zero, restart mark or fill byte
    for (;;) {
      p = b.indexOf(0xff, p);
      if (p < 0 || p + 2 > b.length) return -1;
      const next = b[p + 1];
      if (next === 0xff) p++;
      else if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) p += 2;
      else break;
    }
  }
  return -1;
}

/** JPEG files written one after the other -> each of them, `most` at most; one cut short ends the list. */
function jpegs(bytes, most = Infinity) {
  const files = [];
  for (let at = 0; files.length < most && at + 2 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] === 0xd8; ) {
    const end = jpegEnd(bytes, at);
    if (end < 0) break;
    files.push(bytes.subarray(at, end));
    at = end;
  }
  return files;
}

/** The ffmpeg that runs now, if one does: stop() ends it. */
let running = null;

/**
 * Runs ffmpeg: resolves with { out, failed }: what it wrote, and why it did not end well
 * ("missing": there is no ffmpeg; "slow": stopped after `timeout`; "stopped"; "error": it gave
 * up on the file) or "". `said`: what it said last, the file's path left out.
 */
function ffmpeg(args, timeout, file) {
  return new Promise((resolve) => {
    const child = execFile(FFMPEG, args, { timeout, killSignal: "SIGKILL", maxBuffer: MOST_BYTES, encoding: "buffer", windowsHide: true }, (err, stdout, stderr) => {
      if (running === child) running = null;
      const out = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
      if (!err) return resolve({ out, failed: "", said: "" });
      const failed = err.code === "ENOENT" ? "missing" : err.killed && err.signal === "SIGKILL" && !child.stoppedHere ? "slow" : child.stoppedHere ? "stopped" : "error";
      // its last words, for the log, unless they may name a file or a folder
      const last = String(stderr ?? "").split(file).join("the file").trim().split("\n").at(-1) ?? "";
      resolve({ out, failed, said: /[\/\\]/.test(last) ? "" : last.replace(/[^\x20-\x7e]/g, "?").slice(0, 80) });
    });
    running = child;
    child.once("error", () => {}); // no ffmpeg: said through the callback above
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); // the computer's other work goes first
    } catch {
      // it has ended already, or its priority is not ours to set
    }
  });
}

/** Ends the ffmpeg that runs now, if one does: the plugin is going. */
function stop() {
  if (!running) return;
  running.stoppedHere = true;
  running.kill("SIGKILL");
}

const WHY = { missing: "is a video; ffmpeg is needed to play it", slow: "took too long to read", stopped: "was not read", error: "is a video ffmpeg can't read" };

/**
 * A video file -> what the dial can show, as picture.js's load() gives it: { pixels } (its first
 * picture, shrunk) with { moving: { mime, frames, lasts, cut } } when it moves: the dial's
 * squares as JPEG files (base64), cut for `framing`, and how long each stays (ms); or { why }.
 * `note`: what went wrong, for the log; `remark`: why a video stands still, to be said on the
 * dial as `why` is. `reader`: what formatOf() said of the file. `shown(pixels)` is called with
 * the first picture as soon as there is one: the squares take a few seconds more. Never rejects.
 */
async function load(file, reader, framing = { zoom: 1, x: 0, y: 0 }, shown = null) {
  const first = await ffmpeg(firstArgs(file, reader), limits.first, file);
  const pixels = ppm(first.out);
  if (!pixels) return { why: WHY[first.failed || "error"], note: first.said || first.failed || "no picture came out of it" };
  shown?.(pixels);
  const part = seen(pixels.width, pixels.height, framing);
  const squares = await ffmpeg(squaresArgs(file, reader, { x: part.x / pixels.width, y: part.y / pixels.height, width: part.size / pixels.width, height: part.size / pixels.height }), limits.squares, file);
  // a file that breaks off part way: the round is the pictures that are whole; one that took too
  // long stands still
  const frames = squares.failed && squares.failed !== "error" ? [] : jpegs(squares.out, MOST);
  if (frames.length < 2) {
    if (!squares.failed) return { pixels }; // a video of one picture
    return { pixels, note: `it stands still: ${squares.said || squares.failed}`, remark: squares.failed === "slow" ? "is a video that took too long to read: it stands still" : "is a video ffmpeg can't read past its start: it stands still" };
  }
  return { pixels, moving: { mime: "image/jpeg", frames: frames.map((f) => f.toString("base64")), lasts: frames.map(() => PACE), cut: frames.length >= MOST } };
}

module.exports = { format, formatOf, load, stop, firstArgs, squaresArgs, ppm, jpegs, limits, FFMPEG, MOST };
