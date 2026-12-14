// Reads the dial's background picture on a thread of its own, so that a big photo, which takes a
// second or so to shrink, or a GIF that moves, never holds the plugin up. Started by plugin.js
// for one file and how it is zoomed and moved; answers once with what picture.js made of it,
// and ends.

"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { readFile } = require("node:fs/promises");
const pictures = require("./picture.js");

readFile(workerData.file)
  .then((bytes) => pictures.load(bytes, workerData.framing))
  .then(
    (found) => parentPort.postMessage(found, found.pixels ? [found.pixels.data.buffer] : []),
    (e) => parentPort.postMessage({ failed: { code: e?.code, message: String(e?.message ?? e) } }),
  );
