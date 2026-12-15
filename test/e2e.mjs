// End-to-end test: the plugin against a fake HubDeck (a WebSocket server), with a clock that
// stands still where the bench puts it and stand-ins (test/bin) for the programs the plugin
// runs. No bus, no phone, no network. Run with `npm test`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { deflateSync, inflateSync, crc32 } from "node:zlib";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "tzd-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** `what`: a text, or a function that gives it once the wait is over, to say how things are by then. */
async function until(check, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

// ---- the fake HubDeck ----
const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
await new Promise((r) => wss.once("listening", r));
const port = wss.address().port;
const titles = {};
const images = {};
/** what the plugin put into HubDeck's log */
const logs = [];
/** context -> what is told each picture sent for it, while someone watches */
const watched = {};
let socket = null;
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.event === "register") {
      socket = ws;
      assert.equal(m.plugin, manifest.id);
      assert.equal(m.token, "secret");
    }
    if (m.event === "setTitle") titles[m.context] = m.title;
    if (m.event === "setImage") {
      images[m.context] = Buffer.from(m.image.split(",")[1], "base64").toString();
      watched[m.context]?.(images[m.context]);
    }
    if (m.event === "log") {
      console.log("  plugin log:", m.message);
      logs.push(m.message);
    }
  });
});

// ---- the plugin, and its clock ----
/** The dials on screen: context -> [action, settings]. */
let keys = {};
let plugin = null;
const toHubDeck = (m) => socket.send(JSON.stringify(m));
/** What the stand-ins for wpctl and busctl keep: the volume, the players there are, the presses they got. */
const [volumeFile, playersFile, busLog] = [join(scratch, "volume"), join(scratch, "players"), join(scratch, "busctl.log")];

async function stop() {
  if (!plugin) return;
  const ending = plugin;
  plugin = null;
  const gone = new Promise((r) => ending.once("exit", r));
  ending.kill();
  await gone;
}

/**
 * Starts the plugin (the one running, if any, is stopped first) with its clock standing at
 * `now`, on a computer whose own time zone is `tz` and which writes times and dates as Britain
 * does, with these dials on screen.
 */
async function start(now, tz, dials) {
  await stop();
  for (const shown of [titles, images]) for (const k of Object.keys(shown)) delete shown[k];
  socket = null;
  keys = dials;
  plugin = spawn("node", [join(root, "plugin.js")], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, HOME: scratch, PATH: `${join(here, "bin")}:${process.env.PATH}`, LC_ALL: "en_GB.UTF-8", LANG: "en_GB.UTF-8", TZ: tz, TZD_NOW: now, TZD_STATE_DIR: scratch, FAKE_WPCTL_STATE: volumeFile, FAKE_PLAYERS: playersFile, FAKE_BUSCTL_LOG: busLog, TZD_MEMORY_EVERY: "2000", TZD_VIDEO_AT_MOST: "2500", TZD_MOVED_LASTS: "1500", TZD_SCROLL_DEVICE: join(scratch, "scroll.bin"), HUBDECK_PORT: String(port), HUBDECK_PLUGIN: manifest.id, HUBDECK_TOKEN: "secret" },
  });
  await until(() => socket, "the plugin to register");
  for (const [context, [action, settings]] of Object.entries(keys)) toHubDeck({ event: "willAppear", action, context, settings });
}

const turn = (context, ticks) => toHubDeck({ event: "dialRotate", action: keys[context][0], context, settings: keys[context][1], ticks });
/** The words on a dial, in the order they are drawn. */
const texts = (context) => (images[context] ?? "").match(/>[^<]+</g)?.map((s) => s.slice(1, -1)) ?? [];
/** How many moons a dial shows: night in that many zones. */
const moons = (context) => (images[context] ?? "").split('class="moon"').length - 1;
const reads = (context, want, what) => until(() => JSON.stringify(texts(context)) === JSON.stringify(want), () => `${context} to read ${JSON.stringify(want)} (${what}); it reads ${JSON.stringify(texts(context))}`);
const shows = (context, what, ...words) => until(() => words.every((w) => images[context]?.includes(w)), () => `${context} to show ${words.join(", ")} (${what}); it shows ${JSON.stringify(texts(context))}`);
// A press as HubDeck 0.2.5 sends it to a plugin's action (engine/mod.rs, on_input): keyDown at the
// push and keyUp at the release. On a control that also has a hold or a double press bound, the
// push waits for the gesture and the release sends keyUp alone: the plugin never gets keyDown.
const withGestures = new Set(["h2/dial"]);
const key = (event, context) => toHubDeck({ event, action: keys[context][0], context, settings: keys[context][1] });
const press = (context) => {
  if (!withGestures.has(context)) key("keyDown", context);
  key("keyUp", context);
};

/**
 * What zones.js reads on a computer whose own zone is `tz`: for each [instant, zone (null: the
 * computer's own), hour12], [the time, the date, the days ahead]. Asked of a Node of its own,
 * which is the only way to give Node another zone of its own.
 */
function clockReads(tz, asked) {
  const script = `const z = require(${JSON.stringify(join(root, "zones.js"))}); console.log(JSON.stringify(${JSON.stringify(asked)}.map(([t, zone, hour12]) => { const r = z.at(new Date(t), zone, { hour12: hour12 ?? false }); return [r.time, r.date, r.days]; })));`;
  const ran = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: tz, LC_ALL: "en_GB.UTF-8", LANG: "en_GB.UTF-8" }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
}

/** As clockReads, the hours ahead or behind as the dial shows them ("+8 h"). */
function apartReads(tz, asked) {
  const script = `const z = require(${JSON.stringify(join(root, "zones.js"))}); console.log(JSON.stringify(${JSON.stringify(asked)}.map(([t, zone]) => z.hours(z.at(new Date(t), zone).apart))));`;
  const ran = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
}

// ---- pictures for the dial's background ----
function pngFile(w, h, depth, type, rows) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  [head[8], head[9]] = [depth, type];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
/**
 * A real PNG, w x h, that says where each of its pixels is: red grows from left to right and
 * green from top to bottom, both from 0 to 255 over the whole picture. What the dial shows of it
 * tells which part that is.
 */
function png(w, h) {
  const rows = Buffer.alloc((w * 3 + 1) * h); // each row's filter stays 0: none
  for (let y = 0; y < h; y++) {
    for (let x = 0, o = y * (w * 3 + 1) + 1; x < w; x++, o += 3) [rows[o], rows[o + 1], rows[o + 2]] = [Math.round((255 * (x + 0.5)) / w), Math.round((255 * (y + 0.5)) / h), 128];
  }
  return pngFile(w, h, 8, 2, rows);
}
/** A real PNG, w x h, all white: one bit a pixel, so even an enormous one is a small file. */
function blank(w, h) {
  const rows = Buffer.alloc((Math.ceil(w / 8) + 1) * h, 0xff);
  for (let y = 0; y < h; y++) rows[y * (Math.ceil(w / 8) + 1)] = 0;
  return pngFile(w, h, 1, 0, rows);
}
// made with Pillow. 60 x 40, coloured as png() colours: plain, and stored on its side with a
// camera's note to show it turned a quarter clockwise (EXIF orientation 6)
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
const JPEG_TURNED = "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAoADwDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8idH+Hf3f3H/jtf2nXzPzPjMrzjbU6nR/h30/0f8A8dryK+Z+Z+iZXnG2p1OkfDvp/o//AI7XkV8z8z9EyvONtTqdH+HfT/R//Ha8ivmfmfomV5xtqdRpHw76fuP/AB2vIr5n5n6JlecbanU6R8O/u/uP/Ha8ivmfmfomV5xtqdRo/wAO/u/uP/Ha8ivmfmfomV5xtqdHbfDvEI/cf+O15k8z97c+6w+cfulqfMGkfDz7v7j/AMdr9Zr5n5n/ADs5XnG2p1OkfDv7v7j/AMdryK+Z+Z+iZXnG2p1OkfDvp/o//jteRXzPzP0TK8421Oo0j4d9P9H/APHa8ivmfmfomV5xtqdTpHw7+7+4/wDHa8ivmfmfomV5xtqdTpHw7+7+4/8AHa8ivmfmfomV5xtqdRpHw8+7+4/8drya+Z+Z+iZXnG2p0dr8PMQj9x/47XlzzO8tz7nD5x+6Wp8waR8PPu/uP/Ha/Wq+Z+Z/zsZXnG2p1Oj/AA76fuP/AB2vIr5n5n6JlecbanUaP8O+n+j/APjteRXzPzP0TK8421Op0j4d9P8AR/8Ax2vIr5n5n6JlecbanU6P8O+n+j/+O15FfM/M/RMrzjbU6nR/h30/cf8AjteRXzPzP0TK8421Oo0j4efd/cf+O15FfM/M/RMrzjbU6K1+Hn7kfuP/AB2vMnmfvbn3OHzj90tT5h0j4d/d/cf+O1+s18z8z/nYyvONtTqNI+Hf3f3H/jteRXzPzP0TK8421Op0j4d9P3H/AI7XkV8z8z9EyvONtTqdI+HfT/R//Ha8ivmfmfomV5xtqdTpHw76f6P/AOO15FfM/M/RMrzjbU6jSPh30/cf+O15FfM/M/RMrzjbU6nSPh3939x/47XkV8z8z9EyvONtTorb4d/uR+4/8drzJ5n72591h84/dLU+YdI+Hf3f3H/jtfrNfM/M/wCdjK8421Oo0j4d/d/cf+O15NfM/M/RMrzjbU6nSPh3939x/wCO149fM/M/RMrzjbU6nSPh30/0f/x2vJr5n5n6JlecbanUaR8O+n+j/wDjteRXzPzP0TK8421Op0j4d9P3H/jteRXzPzP0TK8421Op0j4d/d/cf+O15FfM/M/RMrzjbU6K1+Hf7kfuf/Ha8ueZ+9ufdYfN/wB0tT//2Q==";
// 6 x 4, in CMYK colours, which neither the plugin nor HubDeck's renderer reads
const JPEG_CMYK = "/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/8AAFAgABAAGBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwDQ+Hf/ACDj/uit3/hEdF/59v5UV6dX/9k=";
/**
 * A real GIF, w x h, of `n` pictures that each show for `delay` hundredths of a second. Each is
 * coloured as png() colours, in 16 steps each way, with a palette of its own whose blue says
 * which picture it is: 20 for the first, 20 more for each next. `clear`: the top left sixteenth
 * each way is see-through. The pixels are packed the plain way: one code each.
 */
function gif(w, h, n, delay, { clear = false } = {}) {
  const le16 = (v) => Buffer.from([v & 255, v >> 8]);
  const parts = [Buffer.from("GIF89a"), le16(w), le16(h), Buffer.from([0, 0, 0]), Buffer.from([0x21, 0xff, 11]), Buffer.from("NETSCAPE2.0"), Buffer.from([3, 1, 0, 0, 0])];
  for (let i = 0; i < n; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 4, clear ? 0x05 : 0x04]), le16(delay), Buffer.from([0, 0, 0x2c]), le16(0), le16(0), le16(w), le16(h), Buffer.from([0x87]));
    parts.push(Buffer.from([...Array(256)].flatMap((_, c) => [Math.round((255 * ((c >> 4) + 0.5)) / 16), Math.round((255 * ((c & 15) + 0.5)) / 16), 20 + 20 * i])));
    // codes of nine bits: "forget all" (256) often enough that they never grow, and "the end" (257)
    const bytes = [];
    let [held, count, since] = [0, 0, 254];
    const put = (code) => {
      held |= code << count;
      for (count += 9; count >= 8; count -= 8, held >>= 8) bytes.push(held & 255);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (since === 254) {
          put(256);
          since = 0;
        }
        put((Math.floor((x * 16) / w) << 4) | Math.floor((y * 16) / h));
        since++;
      }
    }
    put(257);
    if (count) bytes.push(held & 255);
    parts.push(Buffer.from([8]));
    for (let at = 0; at < bytes.length; at += 255) parts.push(Buffer.from([Math.min(255, bytes.length - at), ...bytes.slice(at, at + 255)]));
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat([...parts, Buffer.from([0x3b])]);
}
/** Is there an ffmpeg here? The plugin plays a video with it, and the videos tried here are made with it. */
const FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
/** How ffmpeg is told to store a video: H.264 in an MP4 as HD video is (BT.709 colours), VP8 and VP9 in a WebM. */
const H264 = ["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-crf", "8", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const VP8 = ["-c:v", "libvpx", "-crf", "4", "-b:v", "4M"];
const VP9 = ["-c:v", "libvpx-vp9", "-crf", "12", "-b:v", "0"];
/**
 * A real video, w x h, of `n` pictures, `rate` of them a second, made with ffmpeg. Each is
 * coloured as gif()'s are: in 16 steps each way, whose edges say where a pixel is even when the
 * video's packing shifts the colours a little, with a blue that says which picture it is: 20
 * for the first, 20 more for each next (`blue(i)` for another one). `stored`: see above; anything else ffmpeg
 * is to be told comes before the file's name.
 */
const stepped = (at, of) => Math.round((255 * (Math.floor((at * 16) / of) + 0.5)) / 16);
function video(name, w, h, n, rate, stored, { blue = (i) => 20 + 20 * i } = {}) {
  const raw = Buffer.alloc(w * h * 3 * n);
  for (let i = 0, o = 0; i < n; i++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++, o += 3) [raw[o], raw[o + 1], raw[o + 2]] = [stepped(x, w), stepped(y, h), blue(i)];
  }
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", String(rate), "-i", "pipe:0", ...stored, join(scratch, name)], { input: raw, maxBuffer: 1 << 28 });
  assert.equal(made.status, 0, `ffmpeg made ${name}: ${made.stderr}`);
  return join(scratch, name);
}
/** The pixels of a JPEG as the plugin has ffmpeg write it (240 x 240): [r, g, b] at (x, y). Read by the plugin's own jpeg.js. */
function jpegPixelsOf(bytes) {
  let [rows, size] = [null, null];
  require("../jpeg.js").decode(bytes, ({ width, height }) => {
    [rows, size] = [Buffer.alloc(width * height * 3), [width, height]];
    let y = 0;
    return (row, at = 0) => row.copy ? row.copy(rows, y++ * width * 3, at, at + width * 3) : rows.set(row.subarray(at, at + width * 3), y++ * width * 3);
  });
  assert.deepEqual(size, [240, 240], "the dial's square is 240 x 240");
  return (x, y) => [...rows.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)];
}
// 6 x 4, made with Pillow
const WEBP = "UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoGAAQAAsBMJaACdLoAA5gA/ug4v8W0joVOr/5Z/75PfJwgAAA=";
const file = (name, bytes) => {
  writeFileSync(join(scratch, name), bytes);
  return join(scratch, name);
};
/** New settings for a control, as HubDeck sends them when they are changed in its window. */
const settle = (context, settings) => {
  keys[context] = [keys[context][0], { ...keys[context][1], ...settings }];
  toHubDeck({ event: "willAppear", action: keys[context][0], context, settings: keys[context][1] });
};
/** The pixels of a PNG as the plugin writes it (240 x 240, RGB or RGBA, 8 bits): [r, g, b] at (x, y). */
function pixelsOf(bytes) {
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[24]], [240, 240, 8], "the dial's cut is 240 x 240, 8 bits");
  const n = bytes[25] === 6 ? 4 : 3;
  const packed = [];
  for (let at = 8; at < bytes.length; at += 12 + bytes.readUInt32BE(at)) if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") packed.push(bytes.subarray(at + 8, at + 8 + bytes.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(packed));
  const [w, stride] = [240 * n, 240 * n + 1];
  for (let y = 0; y < 240; y++) {
    const [filter, line] = [raw[y * stride], raw.subarray(y * stride + 1, (y + 1) * stride)];
    const above = y ? raw.subarray((y - 1) * stride + 1, y * stride) : Buffer.alloc(w);
    for (let i = 0; i < w; i++) {
      const [a, b, c] = [i >= n ? line[i - n] : 0, above[i], i >= n ? above[i - n] : 0];
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
    }
  }
  return (x, y) => [...raw.subarray(y * stride + 1 + x * n, y * stride + 4 + x * n)];
}
/** The straight line through points [at, value]: [slope, value at 0]. */
function line(points) {
  const n = points.length;
  const [mx, my] = [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
  const slope = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return [slope, my - slope * mx];
}
/**
 * The same for gif()'s colours, which come in 16 steps: [how many pixels the whole picture takes,
 * where it starts], from where each step to the next is crossed. `value(i)`: the colour at pixel i.
 */
function steps(value) {
  const edges = [];
  for (let k = 1; k < 16; k++) {
    const middle = (255 * k) / 16;
    for (let i = 0; i < 239; i++) {
      const [a, b] = [value(i), value(i + 1)];
      if (a < middle && b >= middle) edges.push([k / 16, i + 0.5 + (middle - a) / (b - a)]);
    }
  }
  return edges.length >= 2 ? line(edges) : [NaN, NaN];
}
const looked = { image: "", found: null };
/**
 * The background picture in what the dial shows, or null: its kind, how much it is darkened and
 * where the whole picture sits. `fitted`: the plugin cut the dial's square out of it; where the
 * whole of it would sit is then worked out from the colours, which png() made say where they are.
 * `at(x, y)`: the colour of a pixel of that square.
 */
const behind = (context) => {
  if (looked.image === images[context]) return looked.found;
  const m = images[context]?.match(/<image href="data:image\/(\w+);base64,([A-Za-z0-9+\/=]+)" x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)" preserveAspectRatio="none"\/>(<rect width="240" height="240" fill="#000000" opacity="([\d.]+)"\/>)?/);
  let found = m ? { kind: m[1], fitted: false, x: +m[3], y: +m[4], width: +m[5], height: +m[6], dark: m[8] === undefined ? 0 : +m[8] } : null;
  if (found?.kind === "png" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240) {
    const at = pixelsOf(Buffer.from(m[2], "base64"));
    if (at(120, 120)[2] === 128) {
      // red / 255 is how far across the whole picture a pixel is: (x + 0.5 - where it starts) / its width
      const [across, left] = line([...Array(240)].map((_, x) => [x + 0.5, at(x, 120)[0] / 255]));
      const [down, top] = line([...Array(240)].map((_, y) => [y + 0.5, at(120, y)[1] / 255]));
      found = { ...found, fitted: true, at, x: -left / across, y: -top / down, width: 1 / across, height: 1 / down };
    } else {
      // one of gif()'s pictures: its blue says which
      const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
      found = { ...found, fitted: true, at, x, y, width, height };
    }
  }
  if (found?.kind === "jpeg" && found.x === 0 && found.y === 0 && found.width === 240 && found.height === 240 && m[2].length > 2000) {
    // one of video()'s pictures, cut by ffmpeg for the plugin: coloured as gif()'s are, and its blue says which
    const at = jpegPixelsOf(Buffer.from(m[2], "base64"));
    const [[width, x], [height, y]] = [steps((i) => at(i, 120)[0]), steps((i) => at(120, i)[1])];
    found = { ...found, fitted: true, at, x, y, width, height };
  }
  [looked.image, looked.found] = [images[context], found];
  return found;
};
/** Is the picture as wanted? Where it sits may be a pixel and a half off: it is worked out from colours. */
const sitsNow = (context, want) => Object.entries(want).every(([k, v]) => (typeof v === "number" && k !== "dark" ? Math.abs(behind(context)?.[k] - v) <= 1.5 : behind(context)?.[k] === v));
const sits = (context, want, what) =>
  until(() => sitsNow(context, want), `${context}'s picture to be ${JSON.stringify(want)} (${what})`, 5000).catch((e) => {
    throw new Error(`${e.message}; it is ${JSON.stringify(behind(context))}`);
  });

/** Which of gif()'s pictures the dial shows now (0 is the first), or -1: none. */
const shownOf = (context) => {
  const at = behind(context)?.at;
  return at ? Math.round((at(120, 120)[2] - 20) / 20) + 0 : -1; // + 0: a video's first picture, a shade under 20, is 0 and not -0
};
/** Each change of gif()'s picture on the dial for `ms`: [[when (ms from the start), which picture]]. */
async function watch(context, ms) {
  const [began, changes] = [Date.now(), []];
  watched[context] = () => {
    const shown = shownOf(context);
    if (shown !== changes.at(-1)?.[1]) changes.push([Date.now() - began, shown]);
  };
  await sleep(ms);
  delete watched[context];
  return changes;
}

let passed = 0;
async function step(name, body) {
  await body();
  passed++;
  console.log(`ok - ${name}`);
}


/** Five zones: east of here, west of here, both ends of the date line, and one a quarter of an hour off. */
const ZONES = "Asia/Tokyo\nAmerica/New_York, Pacific/Kiritimati\nPacific/Pago_Pago\nAsia/Kathmandu";
/** The time here on the bench's computer, in Warsaw, on its clock: 11:30:40 on Monday 14 December 2026. */
const NOW = "2026-12-14T10:30:40Z";
const HERE = ["11:30", "Monday 14 Dec"];

try {
  // ---- the zones' times, exactly ----
  await step("daylight saving: the minute before and the minute of each change, read exactly", () => {
    // on a computer in UTC, so each zone's own date is told from the days ahead
    const changes = [
      // Warsaw: at 01:00 UTC on the last Sunday of March 02:00 becomes 03:00; of October 03:00 becomes 02:00
      ["2026-03-29T00:59:40Z", "Europe/Warsaw", "1:59", "Sunday 29 Mar", 0],
      ["2026-03-29T01:00:00Z", "Europe/Warsaw", "3:00", "Sunday 29 Mar", 0],
      ["2026-10-25T00:59:59Z", "Europe/Warsaw", "2:59", "Sunday 25 Oct", 0],
      ["2026-10-25T01:00:00Z", "Europe/Warsaw", "2:00", "Sunday 25 Oct", 0],
      // New York: on the second Sunday of March 02:00 becomes 03:00; on the first of November 02:00 becomes 01:00
      ["2026-03-08T06:59:59Z", "America/New_York", "1:59", "Sunday 8 Mar", 0],
      ["2026-03-08T07:00:00Z", "America/New_York", "3:00", "Sunday 8 Mar", 0],
      ["2026-11-01T05:59:59Z", "America/New_York", "1:59", "Sunday 1 Nov", 0],
      ["2026-11-01T06:00:00Z", "America/New_York", "1:00", "Sunday 1 Nov", 0],
      // between the two springs New York is five hours behind Warsaw, not six
      ["2026-03-20T12:00:00Z", "America/New_York", "8:00", "Friday 20 Mar", 0],
      ["2026-03-20T12:00:00Z", "Europe/Warsaw", "13:00", "Friday 20 Mar", 0],
      // south of the equator the year runs the other way: Sydney's summer time ends in April
      ["2026-04-04T15:59:59Z", "Australia/Sydney", "2:59", "Sunday 5 Apr", 1],
      ["2026-04-04T16:00:00Z", "Australia/Sydney", "2:00", "Sunday 5 Apr", 1],
      // Lord Howe Island changes by half an hour: 02:00 becomes 01:30, and in October 02:00 becomes 02:30
      ["2026-04-04T14:59:59Z", "Australia/Lord_Howe", "1:59", "Sunday 5 Apr", 1],
      ["2026-04-04T15:00:00Z", "Australia/Lord_Howe", "1:30", "Sunday 5 Apr", 1],
      ["2026-10-03T15:29:59Z", "Australia/Lord_Howe", "1:59", "Sunday 4 Oct", 1],
      ["2026-10-03T15:30:00Z", "Australia/Lord_Howe", "2:30", "Sunday 4 Oct", 1],
      // zones with no daylight saving, half an hour and a quarter of an hour off
      ["2026-07-01T00:00:00Z", "Asia/Tokyo", "9:00", "Wednesday 1 Jul", 0],
      ["2026-07-01T00:00:00Z", "Asia/Kolkata", "5:30", "Wednesday 1 Jul", 0],
      ["2026-07-01T00:00:00Z", "Asia/Kathmandu", "5:45", "Wednesday 1 Jul", 0],
      ["2026-07-01T00:00:00Z", "UTC", "0:00", "Wednesday 1 Jul", 0],
    ];
    const got = clockReads("UTC", changes.map(([t, zone]) => [t, zone]));
    changes.forEach(([t, zone, ...want], i) => assert.deepEqual(got[i], want, `${zone} at ${t}`));
    // the computer's own zone changes too: the time here in Warsaw, and Tokyo's from there
    assert.deepEqual(clockReads("Europe/Warsaw", [["2026-03-29T00:59:59Z", null], ["2026-03-29T01:00:00Z", null], ["2026-03-29T01:00:00Z", "Asia/Tokyo"], ["2026-03-28T22:59:59Z", "Asia/Tokyo"], ["2026-03-28T23:00:00Z", "Asia/Tokyo"]]), [
      ["1:59", "Sunday 29 Mar", 0],
      ["3:00", "Sunday 29 Mar", 0],
      ["10:00", "Sunday 29 Mar", 0],
      ["7:59", "Sunday 29 Mar", 1], // 23:59 on Saturday here
      ["8:00", "Sunday 29 Mar", 0], // midnight here: the same day again
    ]);
  });
  await step("the date line: a day ahead, a day behind, and two days between its ends, to the second", () => {
    const [kiritimati, pagoPago] = ["Pacific/Kiritimati", "Pacific/Pago_Pago"]; // 14 hours ahead of UTC, 11 behind
    // from UTC: Kiritimati is a day ahead from 10:00, Pago Pago a day behind until 11:00
    assert.deepEqual(clockReads("UTC", [["2026-12-14T09:59:59Z", kiritimati], ["2026-12-14T10:00:00Z", kiritimati], ["2026-12-14T10:59:59Z", pagoPago], ["2026-12-14T11:00:00Z", pagoPago], ["2026-12-14T10:30:00Z", kiritimati, true], ["2026-12-14T10:30:00Z", pagoPago, true]]), [
      ["23:59", "Monday 14 Dec", 0],
      ["0:00", "Tuesday 15 Dec", 1],
      ["23:59", "Sunday 13 Dec", -1],
      ["0:00", "Monday 14 Dec", 0],
      ["12:30 am", "Tuesday 15 Dec", 1],
      ["11:30 pm", "Sunday 13 Dec", -1],
    ]);
    // from one end of the line to the other: 25 hours apart, so for an hour a day two dates ahead
    assert.deepEqual(clockReads(pagoPago, [["2026-12-14T09:59:59Z", kiritimati], ["2026-12-14T10:00:00Z", kiritimati], ["2026-12-14T10:59:59Z", kiritimati], ["2026-12-14T11:00:00Z", kiritimati], ["2026-12-14T10:30:00Z", null]]), [
      ["23:59", "Monday 14 Dec", 1],
      ["0:00", "Tuesday 15 Dec", 2],
      ["0:59", "Tuesday 15 Dec", 2],
      ["1:00", "Tuesday 15 Dec", 1],
      ["23:30", "Sunday 13 Dec", 0],
    ]);
    assert.deepEqual(clockReads(kiritimati, [["2026-12-14T10:30:00Z", pagoPago], ["2026-12-14T11:00:00Z", pagoPago], ["2026-12-31T10:30:00Z", pagoPago]]), [
      ["23:30", "Sunday 13 Dec", -2],
      ["0:00", "Monday 14 Dec", -1],
      ["23:30", "Wednesday 30 Dec", -2], // the year has turned in Kiritimati: Friday 1 January there
    ]);
  });
  await step("the zones typed: one a line or with commas, in any letter case, each once; what is no zone is told apart", () => {
    const zones = require("../zones.js");
    assert.deepEqual(zones.parse(" europe/warsaw ,Asia/Tokyo\n\nAMERICA/NEW_YORK; asia/tokyo\nMars/Olympus, Europe/Warsw,Mars/Olympus\nUTC\nAmerica/Argentina/Buenos_Aires"), {
      zones: [
        { name: "Europe/Warsaw", label: "Warsaw" },
        { name: "Asia/Tokyo", label: "Tokyo" },
        { name: "America/New_York", label: "New York" },
        { name: "UTC", label: "UTC" },
        { name: "America/Argentina/Buenos_Aires", label: "Buenos Aires" },
      ],
      unknown: ["Mars/Olympus", "Europe/Warsw"],
    });
    assert.deepEqual([zones.parse(""), zones.parse(undefined), zones.parse(" \n , ")], Array(3).fill({ zones: [], unknown: [] }));
    assert.equal(zones.parse([...Array(80)].map((_, i) => `Etc/GMT+${i % 12}, Etc/GMT-${i % 14}`).join("\n")).zones.length, 26, "the same zones over and over count once");
    assert.deepEqual([zones.ahead(1), zones.ahead(-1), zones.ahead(2), zones.ahead(0)], ["+1", "-1", "+2", ""]);
  });
  await step("a city instead of a zone's name, and a name of your own after =", () => {
    const zones = require("../zones.js");
    const cities = require("../cities.js");
    assert.deepEqual(zones.parse("tokyo\nNEW YORK, new-york\nBeijing = Office\nSão Paulo; st. petersburg\nMumbai = Team, Asia/Tokyo = Office\nKyiv\nWashington DC\nPortland\n= Lonely\nTokyo =\nAsia/Tokyo"), {
      zones: [
        { name: "Asia/Tokyo", label: "Tokyo" },
        { name: "America/New_York", label: "New York" },
        { name: "Asia/Shanghai", label: "Office" },
        { name: "America/Sao_Paulo", label: "Sao Paulo" },
        { name: "Europe/Moscow", label: "St Petersburg" },
        { name: "Asia/Kolkata", label: "Team" },
        { name: "Asia/Tokyo", label: "Office" }, // the same zone under another name is another line
        { name: "Europe/Kyiv", label: "Kyiv" },
        { name: "America/New_York", label: "Washington DC" },
      ],
      unknown: ["Portland", "= Lonely"],
    });
    // every city of the table is found, in the zone it is written with, which Intl knows
    for (const [city, zone] of Object.entries(cities)) assert.deepEqual(zones.parse(city.toUpperCase()).zones, [{ name: zone, label: city }], city);
    assert.ok(Object.keys(cities).length >= 90, "about a hundred big cities");
    assert.deepEqual([60, -300, 345, -570, 0, 1500, -1500].map(zones.hours), ["+1 h", "-5 h", "+5:45 h", "-9:30 h", "", "+25 h", "-25 h"]);
    // how far apart two clocks are follows daylight saving in both: New York from Warsaw, round
    // the three weeks in March when one has changed and the other not; Sydney, whose year runs the other way
    assert.deepEqual(apartReads("Europe/Warsaw", [["2026-03-08T06:59:59Z", "America/New_York"], ["2026-03-08T07:00:00Z", "America/New_York"], ["2026-03-29T00:59:59Z", "America/New_York"], ["2026-03-29T01:00:00Z", "America/New_York"], ["2026-01-15T12:00:00Z", "Australia/Sydney"], ["2026-07-15T12:00:00Z", "Australia/Sydney"], ["2026-07-15T12:00:00Z", "Asia/Kathmandu"], ["2026-07-15T12:00:00Z", "Europe/Berlin"]]), ["-6 h", "-5 h", "-5 h", "-6 h", "+10 h", "+8 h", "+3:45 h", ""]);
  });
  await step("the hours from UTC, the hour there and the night", () => {
    const zones = require("../zones.js");
    assert.deepEqual([540, -210, 345, 0, -600, 840].map(zones.utc), ["UTC+9", "UTC-3:30", "UTC+5:45", "UTC", "UTC-10", "UTC+14"]);
    const t = new Date("2026-07-01T00:00:00Z");
    assert.deepEqual(["Asia/Tokyo", "Asia/Kathmandu", "America/New_York", "UTC"].map((z) => [zones.at(t, z).hour, zones.at(t, z).offset]), [[9, 540], [5, 345], [20, -240], [0, 0]], "New York on summer time");
    const night = (from, until) => [...Array(24).keys()].filter((h) => zones.night(h, from, until));
    assert.deepEqual(night(22, 7), [0, 1, 2, 3, 4, 5, 6, 22, 23], "over midnight, from 22:00 to 6:59");
    assert.deepEqual(night(0, 5), [0, 1, 2, 3, 4]);
    assert.deepEqual([night(7, 7), zones.night(Number.NaN, 22, 7)], [[], false]);
  });
  await step("the dial at a daylight-saving change and across the date line, as HubDeck is sent it", async () => {
    // a minute before Warsaw's clocks go forward, on a computer in UTC
    await start("2026-03-29T00:59:40Z", "UTC", { dial: ["dial", { zones: "Europe/Warsaw\nAmerica/New_York" }] });
    await reads("dial", ["0:59", "Sunday 29 Mar"], "the time here");
    turn("dial", 1);
    await reads("dial", ["Warsaw", "1:59", "Sunday 29 Mar", "+1 h"], "Warsaw, still on winter time");
    turn("dial", 1);
    await reads("dial", ["-1", "New York", "20:59", "Saturday 28 Mar", "-4 h"], "New York, on summer time for three weeks already");
    // and the minute they do
    await start("2026-03-29T01:00:00Z", "UTC", { dial: ["dial", { zones: "Europe/Warsaw", face: "three" }] });
    await reads("dial", ["3:00", "Warsaw · +2 h"], "Warsaw, on summer time");
    // at one end of the date line, looking at the other
    await start(NOW, "Pacific/Pago_Pago", { dial: ["dial", { zones: "Pacific/Kiritimati", clock: "12" }] });
    await reads("dial", ["11:30 pm", "Sunday 13 Dec"], "the time here, in Pago Pago");
    turn("dial", 1);
    await reads("dial", ["+2", "Kiritimati", "12:30 am", "Tuesday 15 Dec", "+25 h"], "two days ahead");
    await start(NOW, "Pacific/Kiritimati", { dial: ["dial", { zones: "Pacific/Pago_Pago", face: "three" }] });
    await reads("dial", ["23:30", "Pago Pago · -25 h · -2 days"], "two days behind, in the list");
  });

  await step("left to itself the plugin goes by the computer's clock: the ring moves on every second", async () => {
    await start(undefined, "Europe/Warsaw", { dial: ["dial", { zones: "Asia/Tokyo" }] });
    await until(() => images.dial, "the clock");
    const seen = new Set([images.dial]);
    watched.dial = (image) => seen.add(image);
    await sleep(2400);
    delete watched.dial;
    assert.ok(seen.size >= 3 && seen.size <= 4, `a new picture each second, and no more: ${seen.size} in 2.4 s`);
    assert.match(texts("dial")[0], /^\d{1,2}:\d\d$/);
    // the hour here is Warsaw's, whatever the day: seven or eight behind Tokyo's
    turn("dial", 1);
    await until(() => texts("dial").includes("Tokyo"), "Tokyo");
    const hour = Number(texts("dial").find((t) => /^\d{1,2}:\d\d$/.test(t)).split(":")[0]);
    const here = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/Warsaw" }).format(new Date()));
    assert.ok([7, 8].includes((hour - here + 24) % 24), `Tokyo reads ${hour} h when it is ${here} h in Warsaw`);
  });

  await step("a dial starts again on the zone it was left on, when its zones are as they were", async () => {
    const saved = join(scratch, "dials.json");
    await start(NOW, "Europe/Warsaw", { "keep/dial": ["dial", { zones: ZONES }], "keep/other": ["dial", { zones: "Asia/Tokyo" }] });
    turn("keep/dial", 1);
    turn("keep/dial", 1);
    await reads("keep/dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "the second zone");
    await until(() => existsSync(saved) && JSON.parse(readFileSync(saved, "utf8"))["keep/dial"]?.at === 2, "dials.json to be written");
    assert.ok(!/Tokyo|York|Kiritimati/.test(readFileSync(saved, "utf8")), "no zone names in dials.json");
    await start(NOW, "Europe/Warsaw", { "keep/dial": ["dial", { zones: ZONES }], "keep/other": ["dial", { zones: "Asia/Tokyo" }] });
    await reads("keep/dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "after a restart: where it was left");
    await reads("keep/other", HERE, "the other dial was never turned: the time here");
    // new settings while the plugin runs start from the time here, as before
    settle("keep/dial", { clock: "12" });
    await reads("keep/dial", ["11:30 am", "Monday 14 Dec"], "new settings");
    // a press back to the time here is remembered too
    settle("keep/dial", { clock: "24" });
    turn("keep/dial", 1);
    await reads("keep/dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "Tokyo");
    press("keep/dial");
    await until(() => JSON.parse(readFileSync(saved, "utf8"))["keep/dial"]?.at === 0, "the press to be saved");
    turn("keep/dial", 1);
    await until(() => JSON.parse(readFileSync(saved, "utf8"))["keep/dial"]?.at === 1, "Tokyo to be saved");
    // the zones changed while the plugin was not running: the time here
    await start(NOW, "Europe/Warsaw", { "keep/dial": ["dial", { zones: "America/New_York\nAsia/Tokyo" }] });
    await reads("keep/dial", HERE, "another list: the time here");
    // a dials.json that is no JSON is no trouble
    writeFileSync(saved, "{ not json");
    await start(NOW, "Europe/Warsaw", { "keep/dial": ["dial", { zones: ZONES }] });
    await reads("keep/dial", HERE, "a broken dials.json");
  });

  // ---- one zone at a time ----
  await start(NOW, "Europe/Warsaw", { dial: ["dial", { zones: ZONES }], "h2/dial": ["dial", { zones: "Asia/Tokyo", clock: "12" }] });
  await step("the dial shows the time here as a clock, with no label over it; its ring counts the seconds", async () => {
    await reads("dial", HERE, "the time here");
    assert.equal(titles.dial, "");
    // 40 seconds of the minute: two thirds of the way round, which ends at eight o'clock
    assert.match(images.dial, /<path d="M120 7 A113 113 0 1 1 22\.14 176\.50"/);
    assert.match(images.dial, /font-family="IBM Plex Sans"/, "in HubDeck's own font");
  });
  await step("turning steps through the zones, in a circle that comes back to the time here", async () => {
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "the first zone");
    turn("dial", 1);
    await reads("dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "the second");
    turn("dial", 1);
    await reads("dial", ["+1", "Kiritimati", "0:30", "Tuesday 15 Dec", "+13 h"], "tomorrow there");
    turn("dial", 1);
    await reads("dial", ["-1", "Pago Pago", "23:30", "Sunday 13 Dec", "-12 h"], "yesterday there");
    turn("dial", 3); // a quick turn of three ticks in one message is one step
    await reads("dial", ["Kathmandu", "16:15", "Monday 14 Dec", "+4:45 h"], "the last");
    turn("dial", 1);
    await reads("dial", HERE, "round to the time here");
    turn("dial", -1);
    await reads("dial", ["Kathmandu", "16:15", "Monday 14 Dec", "+4:45 h"], "and back the other way");
    turn("dial", -1);
    await reads("dial", ["-1", "Pago Pago", "23:30", "Sunday 13 Dec", "-12 h"], "one more back");
  });
  await step("cities and names of your own on the dial; a zone whose clock is the same as here shows no hours", async () => {
    settle("dial", { zones: "Beijing = Office\nmumbai\nSão Paulo\nBerlin" });
    turn("dial", 1);
    await reads("dial", ["Office", "18:30", "Monday 14 Dec", "+7 h"], "Beijing, by the name typed for it");
    turn("dial", 1);
    await reads("dial", ["Mumbai", "16:00", "Monday 14 Dec", "+4:30 h"], "a city typed in small letters");
    turn("dial", 1);
    await reads("dial", ["Sao Paulo", "7:30", "Monday 14 Dec", "-4 h"], "a city typed with its accent");
    turn("dial", 1);
    await reads("dial", ["Berlin", "11:30", "Monday 14 Dec"], "the same clock as here: no hours");
    settle("dial", { face: "three" });
    await reads("dial", ["18:30", "Office · +7 h", "16:00", "Mumbai · +4:30 h", "7:30", "Sao Paulo · -4 h"], "the list");
    settle("dial", { face: "one", zones: ZONES });
    await reads("dial", HERE, "the five zones again");
  });
  await step("a name for the time here, the hours from UTC, and a moon where it is night", async () => {
    settle("dial", { here: "  Home " });
    await reads("dial", ["Home", ...HERE], "the name for here");
    assert.equal(moons("dial"), 0, "no moon for the time here");
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "Tokyo: 19:30 is not night");
    assert.equal(moons("dial"), 0);
    turn("dial", 1);
    await reads("dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "New York at 5:30");
    assert.equal(moons("dial"), 1, "night in New York");
    settle("dial", { here: "", hours: "utc" });
    await reads("dial", [...HERE, "UTC+1"], "the time here, from UTC");
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "UTC+9"], "Tokyo, from UTC");
    turn("dial", -1);
    await reads("dial", [...HERE, "UTC+1"], "back to here");
    turn("dial", -1);
    await reads("dial", ["Kathmandu", "16:15", "Monday 14 Dec", "UTC+5:45"], "a quarter of an hour off");
    settle("dial", { hours: "here", nightFrom: "16" });
    await reads("dial", HERE, "new settings");
    turn("dial", -1);
    await reads("dial", ["Kathmandu", "16:15", "Monday 14 Dec", "+4:45 h"], "Kathmandu");
    assert.equal(moons("dial"), 1, "night from 16:00");
    settle("dial", { nightFrom: "off" });
    turn("dial", 1);
    turn("dial", 1);
    await reads("dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "New York");
    assert.equal(moons("dial"), 0, "no moon when it is off");
    settle("dial", { nightFrom: "22", nightUntil: "5" });
    turn("dial", 1);
    turn("dial", 1);
    await reads("dial", ["New York", "5:30", "Monday 14 Dec", "-6 h"], "New York");
    assert.equal(moons("dial"), 0, "night over at 5:00");
    settle("dial", { nightUntil: "7" });
    await reads("dial", HERE, "the time here");
  });
  await step("a press goes back to the time here; on a dial with gestures too, where it comes as a keyUp alone", async () => {
    press("dial");
    await reads("dial", HERE, "after a press");
    press("dial"); // already there: it stays
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "one step on from the time here, not two");
    press("dial");
    await reads("dial", HERE, "after a press");
    await reads("h2/dial", ["11:30 am", "Monday 14 Dec"], "the other dial, on a 12-hour clock");
    turn("h2/dial", 1);
    await reads("h2/dial", ["Tokyo", "7:30 pm", "Monday 14 Dec", "+8 h"], "its zone");
    press("h2/dial");
    await reads("h2/dial", ["11:30 am", "Monday 14 Dec"], "after a keyUp alone");
    await reads("dial", HERE, "the first dial is left alone");
  });
  await step("the clock is 12-hour, 24-hour or as the system, in a zone as here", async () => {
    settle("dial", { clock: "12" });
    await reads("dial", ["11:30 am", "Monday 14 Dec"], "12-hour");
    turn("dial", 3);
    turn("dial", 1);
    turn("dial", 1);
    await reads("dial", ["+1", "Kiritimati", "12:30 am", "Tuesday 15 Dec", "+13 h"], "half past midnight, 12-hour");
    settle("dial", { clock: "24" });
    await reads("dial", HERE, "24-hour; new settings start from the time here");
    turn("dial", -1);
    turn("dial", -1);
    await reads("dial", ["-1", "Pago Pago", "23:30", "Sunday 13 Dec", "-12 h"], "24-hour in a zone");
    settle("dial", { clock: "auto" });
    await reads("dial", HERE, "as the system: Britain's 24 hours");
  });
  await step("with motion off the clock has no ring", async () => {
    assert.match(images.dial, /r="113"/);
    settle("dial", { motion: "no" });
    await until(() => !/r="113"/.test(images.dial), "the ring to go");
    assert.deepEqual(texts("dial"), HERE);
    settle("dial", { motion: "yes" });
    await until(() => /r="113"/.test(images.dial), "the ring to come back");
  });
  await step("a name that is no zone is said on the dial and in HubDeck's log, once, and left out of the turning", async () => {
    const said = () => logs.filter((l) => l.includes("no time zone or city is called")).length;
    settle("dial", { zones: "Asia/Tokyo\nEurope/Warsw\nMars/Olympus" });
    await shows("dial", "a name that is no zone", "No time zone or city", "Europe/", "Warsw", "1 more");
    assert.ok(logs.some((l) => l.includes('no time zone or city is called "Europe/Warsw"')), "said in HubDeck's log");
    await until(() => JSON.stringify(texts("dial")) === JSON.stringify(HERE), "the clock to come back", 7000);
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "the zone that is one");
    turn("dial", 1);
    await reads("dial", HERE, "round already: the two others are left out");
    // the dial comes on screen again with the same settings: not said again
    settle("dial", {});
    await sleep(500);
    assert.deepEqual([texts("dial"), said()], [HERE, 1], "said once");
    // put right but for one, which is another than before: said
    settle("dial", { zones: "Asia/Tokyo, Mars/Olympus" });
    await shows("dial", "another name that is no zone", "No time zone or city", "Mars/", "Olympus");
    assert.ok(!images.dial.includes("more"), "one name only");
    assert.equal(said(), 2);
    // a name too long for the screen is cut, not drawn over its edge
    settle("dial", { zones: `Nowhere/${"x".repeat(300)}` });
    await shows("dial", "a very long name", "No time zone or city", "Nowhere/", "…");
    assert.ok(texts("dial").every((t) => t.length < 40), `cut to the screen: ${JSON.stringify(texts("dial"))}`);
    settle("dial", { zones: ZONES });
    await reads("dial", HERE, "all zones again: nothing to say");
  });
  await step("the font, colour, intensity and background picked are drawn", async () => {
    const draw = require("../dial.js");
    const metrics = require("../metrics.js");
    const param = (k) => manifest.actions[0].params.find((p) => p.key === k);
    for (const [font] of param("font").options) {
      assert.ok(Object.hasOwn(draw.FAMILIES, font), `the dial draws ${font}`);
      assert.ok(metrics.width("11:30 Tokyo", 20, font) > 40, `${font} can be measured`);
    }
    for (const [color] of param("color").options) assert.ok(Object.hasOwn(draw.COLORS, color), color);
    assert.deepEqual(param("intensity").options.map(([i]) => i), draw.INTENSITIES);
    for (const [background] of param("background").options) assert.ok(Object.hasOwn(draw.BACKGROUNDS, background), background);
    settle("dial", { font: "noto-serif", color: "teal", intensity: "vivid", background: "navy" });
    turn("dial", 1);
    await reads("dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "a zone, in the new look");
    assert.match(images.dial, /font-family="Noto Serif, IBM Plex Sans"/);
    assert.ok(!images.dial.includes('font-family="IBM Plex Sans"'), "every word in the font picked");
    assert.match(images.dial, /stroke="#14b8a6"/, "the ring in vivid teal");
    assert.match(images.dial, /fill="#14b8a6"[^>]*>Tokyo</, "the zone's name too");
    assert.match(images.dial, /stop-color="#14213d"/, "on navy");
    turn("dial", 2);
    turn("dial", 1);
    await reads("dial", ["+1", "Kiritimati", "0:30", "Tuesday 15 Dec", "+13 h"], "a zone a day ahead");
    assert.match(images.dial, /<rect x="\d+" y="16" width="\d+" height="24" rx="12" fill="#14b8a6"\/>/, "the badge in the dial's colour");
    settle("dial", { font: "plex", color: "purple", intensity: "pastel", background: "purple" });
    await reads("dial", HERE, "the dial's own look again");
  });

  // ---- three zones at once ----
  const LIST = ["19:30", "Tokyo · +8 h", "5:30", "New York · -6 h", "0:30", "Kiritimati · +13 h · +1 day"];
  await step("the first three zones at once, each with its city and the day it is there", async () => {
    settle("dial", { face: "three" });
    await reads("dial", LIST, "the first three of five");
    assert.ok(!/r="113"/.test(images.dial), "no seconds ring round the list");
    settle("dial", { clock: "12", zones: "Pacific/Pago_Pago, Asia/Kathmandu" });
    await reads("dial", ["11:30 pm", "Pago Pago · -12 h · -1 day", "4:15 pm", "Kathmandu · +4:45 h"], "two zones, 12-hour");
    settle("dial", { clock: "24", zones: "" });
    await reads("dial", HERE, "no zone typed: the time here, as a clock");
    settle("dial", { zones: ZONES });
    await reads("dial", LIST, "the list again");
  });
  await step("on the list, turning sets the computer's volume, or does nothing, as picked", async () => {
    const volume = () => (existsSync(volumeFile) ? readFileSync(volumeFile, "utf8").trim() : "");
    turn("dial", 3); // the stand-in's volume starts at 40 %; a tick is 2 %
    await reads("dial", ["46", "Volume"], "three ticks up");
    assert.equal(volume(), "0.46");
    await reads("dial", LIST, "the list comes back");
    // quick turns are added up, none is lost
    for (let i = 0; i < 8; i++) turn("dial", -2);
    await reads("dial", ["14", "Volume"], "sixteen ticks down");
    assert.equal(volume(), "0.14");
    turn("dial", -50);
    await reads("dial", ["0", "Volume"], "all the way down");
    turn("dial", 20);
    await reads("dial", ["40", "Volume"], "up again");
    // the system can't: said, not left unanswered
    writeFileSync(`${volumeFile}.broken`, "");
    turn("dial", 1);
    await shows("dial", "no volume to set", "Can", "change the", "volume");
    unlinkSync(`${volumeFile}.broken`);
    assert.ok(logs.some((l) => l.includes("volume: no sound here")), "why is in HubDeck's log");
    await reads("dial", LIST, "the list comes back");
    settle("dial", { turn: "none" });
    turn("dial", 5);
    await sleep(500);
    assert.deepEqual([volume(), texts("dial")], ["0.40", LIST], "turning does nothing");
    settle("dial", { turn: "volume" });
  });
  await step("on the list, turning can scroll, up/down or left/right, either way round, as many wheel clicks as picked", async () => {
    // scroll.py writes the events it would send a uinput device to a file (TZD_SCROLL_DEVICE)
    const file = join(scratch, "scroll.bin");
    const events = () => {
      const b = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
      const out = [];
      for (let at = 0; at + 24 <= b.length; at += 24) out.push([b.readUInt16LE(at + 16), b.readUInt16LE(at + 18), b.readInt32LE(at + 20)]);
      return out;
    };
    settle("dial", { turn: "scroll", scrollamount: 3 });
    turn("dial", 2);
    await until(() => events().length >= 2, "the first scroll");
    turn("dial", -1);
    await until(() => events().length >= 4, "the second scroll");
    settle("dial", { scrollaxis: "horizontal", scrollamount: 1 });
    turn("dial", -2);
    await until(() => events().length >= 6, "the sideways scroll");
    settle("dial", { scrollaxis: "vertical", scrollway: "down", scrollamount: 2 });
    turn("dial", 1);
    await until(() => events().length >= 8, "the reversed scroll");
    // EV_REL (2) REL_WHEEL (8) or REL_HWHEEL (6), then EV_SYN SYN_REPORT
    assert.deepEqual(events(), [[2, 8, 6], [0, 0, 0], [2, 8, -3], [0, 0, 0], [2, 6, -2], [0, 0, 0], [2, 8, -2], [0, 0, 0]]);
    assert.deepEqual(texts("dial"), LIST, "the list stays, with no notice that it can't scroll");
    settle("dial", { turn: "volume", scrollaxis: "vertical", scrollway: "up", scrollamount: 1 });
  });
  await step("on the list, a press plays or pauses the computer's player, or does nothing, as picked", async () => {
    const pressed = () => (existsSync(busLog) ? readFileSync(busLog, "utf8").trim().split("\n").filter(Boolean) : []);
    writeFileSync(playersFile, "vlc=Paused spotify=Playing");
    press("dial");
    await until(() => pressed().length === 1, "the player to be told");
    assert.deepEqual(pressed(), ["org.mpris.MediaPlayer2.spotify"], "the one that plays");
    writeFileSync(playersFile, "vlc=Paused spotify=Paused");
    press("dial");
    await until(() => pressed().length === 2, "the player to be told");
    assert.equal(pressed()[1], "org.mpris.MediaPlayer2.vlc", "none plays: the first");
    assert.deepEqual(texts("dial"), LIST, "the list stays");
    writeFileSync(playersFile, "");
    press("dial");
    await shows("dial", "no player", "Nothing to play");
    settle("dial", { press: "none" });
    writeFileSync(playersFile, "vlc=Playing");
    press("dial");
    await sleep(500);
    assert.deepEqual([pressed().length, texts("dial")], [2, LIST], "a press does nothing");
    // one zone at a time, a press never reaches the player
    settle("dial", { press: "playpause", face: "one" });
    turn("dial", 1);
    press("dial");
    await reads("dial", HERE, "one zone at a time: back to the time here");
    turn("dial", 4);
    await sleep(400);
    assert.deepEqual([pressed().length, readFileSync(volumeFile, "utf8").trim()], [2, "0.40"], "neither the player nor the volume is touched");
    press("dial");
    await reads("dial", HERE, "the time here");
  });
  await step("on the list, turning can move the clocks from now; a press, or a moment left alone, brings them back", async () => {
    const pressed = () => (existsSync(busLog) ? readFileSync(busLog, "utf8").trim().split("\n").filter(Boolean) : []);
    settle("dial", { face: "three", turn: "move" });
    await reads("dial", LIST, "the list");
    assert.equal(moons("dial"), 1, "night in Kiritimati");
    turn("dial", 3);
    await reads("dial", ["+1:30 h", "21:00", "Tokyo · +8 h", "7:00", "New York · -6 h", "2:00", "Kiritimati · +13 h · +1 day"], "an hour and a half on");
    assert.equal(readFileSync(volumeFile, "utf8").trim(), "0.40", "the volume is left alone");
    const before = pressed().length;
    press("dial");
    await reads("dial", LIST, "a press: back to now");
    assert.equal(pressed().length, before, "and the player is not told");
    // back to yesterday evening here: the days are counted from the moved time here
    turn("dial", -24);
    await reads("dial", ["-12 h", "7:30", "Tokyo · +8 h · +1 day", "17:30", "New York · -6 h", "12:30", "Kiritimati · +13 h · +1 day"], "twelve hours back");
    await reads("dial", LIST, "left alone: back to now");
    // not moved: a press does what is picked for it
    writeFileSync(playersFile, "vlc=Playing");
    press("dial");
    await until(() => pressed().length === before + 1, "the player to be told");
    // with no zone there is nothing to move
    settle("dial", { zones: "" });
    turn("dial", 2);
    await reads("dial", HERE, "no zones: the time here, not moved");
    settle("dial", { face: "one", turn: "volume", zones: ZONES });
    await reads("dial", HERE, "one zone at a time again");
  });
  await step("on a Mac and on Windows the volume and play/pause run what those systems have (the commands only: nothing here can run them)", async () => {
    const system = require("../system.js");
    let ran = [];
    const pretend = (answer) => async (program, args) => {
      ran.push([program, ...args].join(" "));
      const out = answer([program, ...args].join(" "));
      if (out === undefined) throw new Error("exit 1");
      return out;
    };
    // macOS: osascript, with the lines HubDeck itself runs there
    let level = "40\n";
    const mac = system.on("darwin", pretend((line) => (line.includes("output volume of") ? level : line.includes("output muted") ? "false\n" : line.includes("pgrep -xq Spotify") ? undefined : line.includes("not stopped") ? "yes\n" : "")));
    await mac.turnVolume(3);
    assert.deepEqual(ran, ["/usr/bin/osascript -e output volume of (get volume settings)", "/usr/bin/osascript -e set volume output volume 46"]);
    ran = [];
    await mac.turnVolume(-50);
    assert.equal(ran[1], "/usr/bin/osascript -e set volume output volume 0", "not below nothing");
    assert.deepEqual(await mac.volumeNow(), { level: 0.4, muted: false });
    ran = [];
    assert.equal(await mac.playPause(), true);
    assert.deepEqual(ran, ["/usr/bin/pgrep -xq Spotify", "/usr/bin/pgrep -xq Music", '/usr/bin/osascript -e if application "Music" is running then tell application "Music" to if player state is not stopped then return "yes"', '/usr/bin/osascript -e tell application "Music" to playpause'], "Spotify is not running and is not started; Music is told");
    assert.equal(await system.on("darwin", pretend((line) => (line.includes("pgrep") ? undefined : ""))).playPause(), false, "neither runs: nothing to play");
    level = "missing value\n"; // a screen's loudspeakers over HDMI
    await assert.rejects(mac.turnVolume(1), /no volume to set/);
    // Windows: the keyboard's volume and play/pause keys, pressed by PowerShell
    ran = [];
    const windows = system.on("win32", pretend(() => ""));
    await windows.turnVolume(-3);
    await windows.turnVolume(2);
    assert.equal(await windows.playPause(), true);
    const sent = (code, times) => `powershell.exe -NoProfile -NonInteractive -Command $s = New-Object -ComObject WScript.Shell; 1..${times} | ForEach-Object { $s.SendKeys([char]${code}) }`;
    assert.deepEqual(ran, [sent(174, 3), sent(175, 2), sent(179, 1)]);
    assert.equal(await windows.volumeNow(), null, "the level is not read: Windows shows its own");
    // anywhere else: said
    await assert.rejects(system.on("freebsd").turnVolume(1), /not done on this system/);
    await assert.rejects(system.on("freebsd").playPause(), /not done on this system/);
  });

  // ---- the dial's background picture ----
  await step("a picture is behind the clock face, filling the round screen", async () => {
    keys["p3/dial"] = ["dial", { clock: "24", zones: "Asia/Tokyo", motion: "no" }];
    settle("p3/dial", { picture: file("wide.png", png(300, 200)) });
    // 300 x 200 fills 240 x 240 at 360 x 240: 60 cut off each side; darkened by half
    await sits("p3/dial", { kind: "png", fitted: true, x: -60, y: 0, width: 360, height: 240, dark: 0.5 }, "a wide picture");
    assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
  });
  await step("the picture is behind a zone's clock and behind the list too; set to, turning there zooms it and leaves the volume alone", async () => {
    turn("p3/dial", 1);
    await reads("p3/dial", ["Tokyo", "19:30", "Monday 14 Dec", "+8 h"], "a zone");
    await sits("p3/dial", { kind: "png", width: 360, dark: 0.5 }, "behind a zone");
    assert.match(images["p3/dial"], /fill="#f2f0f7"[^>]*>Tokyo</, "the zone's name in white over a picture");
    settle("p3/dial", { face: "three" });
    await reads("p3/dial", ["19:30", "Tokyo · +8 h"], "the list");
    await sits("p3/dial", { kind: "png", width: 360, dark: 0.5 }, "behind the list");
    settle("p3/dial", { adjust: "zoom" });
    turn("p3/dial", 1);
    await shows("p3/dial", "zoomed", "Zoom 105%");
    turn("p3/dial", -1);
    await shows("p3/dial", "zoomed back", "Zoom 100%");
    assert.equal(readFileSync(volumeFile, "utf8").trim(), "0.40", "the volume is left alone");
    settle("p3/dial", { face: "one", adjust: "off" });
    await sits("p3/dial", { width: 360, dark: 0.5 }, "the clock again");
  });
  await step("a JPEG and a WebP are taken too, as tall as they are wide", async () => {
    settle("p3/dial", { picture: file("small.jpg", Buffer.from(JPEG, "base64")) });
    await sits("p3/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "60 x 40 JPEG");
    // a WebP goes to HubDeck as it is, and HubDeck fits it
    settle("p3/dial", { picture: `file://${file("small.webp", Buffer.from(WEBP, "base64"))}` });
    await sits("p3/dial", { kind: "webp", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "6 x 4 WebP, named as a file:// address");
    settle("p3/dial", { picture: file("tall.png", png(100, 400)) });
    await sits("p3/dial", { fitted: true, x: 0, y: -360, width: 240, height: 960 }, "a tall picture");
  });
  await step("a big photo is shrunk: the dial is sent only the square it shows", async () => {
    // 6 million pixels: more than goes to HubDeck as it is
    settle("p3/dial", { picture: file("photo.png", png(3000, 2000)) });
    await sits("p3/dial", { fitted: true, x: -60, y: 0, width: 360, height: 240 }, "a 3000 x 2000 picture");
    assert.ok(images["p3/dial"].length < 300_000, `what the dial is sent stays small (${images["p3/dial"].length} characters)`);
  });
  await step("a photo stored on its side is shown upright", async () => {
    settle("p3/dial", { picture: file("turned.jpg", Buffer.from(JPEG_TURNED, "base64")) });
    // stored 60 x 40, shown 40 x 60: what was left to right (red) now goes top to bottom, and
    // what was top to bottom (green) goes right to left
    const turned = () => {
      const at = behind("p3/dial")?.at;
      return at && at(120, 20)[0] < 90 && at(120, 220)[0] > 165 && at(20, 120)[1] > 200 && at(220, 120)[1] < 55;
    };
    await until(turned, `the turned JPEG to stand upright; the dial has ${JSON.stringify(behind("p3/dial"))}`, 5000);
  });
  await step("a JPEG of a kind the plugin can't read goes as it is, when it is small", async () => {
    // the same JPEG, its header saying it is packed with arithmetic coding
    const odd = Buffer.from(JPEG, "base64");
    odd[odd.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc9;
    settle("p3/dial", { picture: file("odd.jpg", odd) });
    await sits("p3/dial", { kind: "jpeg", fitted: false, x: -60, y: 0, width: 360, height: 240 }, "an arithmetic-coded JPEG");
  });
  await step("a JPEG in CMYK colours is not shown: the dial says to save it as RGB", async () => {
    settle("p3/dial", { picture: file("cmyk.jpg", Buffer.from(JPEG_CMYK, "base64")) });
    await shows("p3/dial", "CMYK", "CMYK", "RGB");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 7000);
    assert.equal(behind("p3/dial"), null);
  });
  await step("the picture is darkened as much as asked", async () => {
    settle("p3/dial", { picture: join(scratch, "wide.png"), darken: "none" });
    await sits("p3/dial", { width: 360, dark: 0 }, "not darkened");
    settle("p3/dial", { darken: "strong" });
    await sits("p3/dial", { dark: 0.7 }, "darkened a lot");
    settle("p3/dial", { darken: "medium" });
    await sits("p3/dial", { dark: 0.5 }, "back to medium");
  });
  await step("a file too big is not read: the dial says why and shows the plain face", async () => {
    settle("p3/dial", { picture: file("huge.png", Buffer.concat([png(300, 200), Buffer.alloc(26 * 1024 * 1024)])) });
    await shows("p3/dial", "too big", "picture", "MB;", "25");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 7000);
    assert.equal(behind("p3/dial"), null);
  });
  await step("a WebP is not shrunk, so a big one is not taken", async () => {
    settle("p3/dial", { picture: file("big.webp", Buffer.concat([Buffer.from(WEBP, "base64"), Buffer.alloc(600 * 1024)])) });
    await shows("p3/dial", "too big for a WebP", "KB;", "WebP", "500");
    assert.equal(behind("p3/dial"), null);
  });
  await step("a file that is no picture, too many pixels, or no file at all: said, and not shown", async () => {
    settle("p3/dial", { picture: file("notes.png", Buffer.from("just some words, named like a picture")) });
    await shows("p3/dial", "not a picture", "not", "PNG,", "JPEG");
    settle("p3/dial", { picture: file("poster.png", blank(8000, 6000)) });
    await shows("p3/dial", "too many pixels", "many", "pixels", "8000");
    settle("p3/dial", { picture: join(scratch, "gone.png") });
    await shows("p3/dial", "no such file", "was", "found");
    settle("p3/dial", { picture: "wide.png" });
    await shows("p3/dial", "not a full path", "needs", "full", "path");
    assert.equal(behind("p3/dial"), null);
  });
  await step("the picture's path is a plain text setting, taken with quotes around it or from the home folder", async () => {
    const setting = manifest.actions.find((a) => a.id === "dial").params.find((p) => p.key === "picture");
    assert.equal(setting.type, "text", "not HubDeck's app picker");
    assert.match(setting.help, /full path|\/home\//);
    settle("p3/dial", { picture: `  '${join(scratch, "tall.png")}' ` });
    await sits("p3/dial", { kind: "png", width: 240, height: 960 }, "a path in single quotes");
    settle("p3/dial", { picture: `"${join(scratch, "wide.png")}"` });
    await sits("p3/dial", { kind: "png", width: 360 }, "a path in double quotes");
    // the plugin's home folder is the test's scratch folder
    settle("p3/dial", { picture: "~/tall.png" });
    await sits("p3/dial", { kind: "png", width: 240, height: 960 }, "a path from the home folder");
  });
  await step("turning zooms the picture when the settings say so, and it is remembered", async () => {
    settle("p3/dial", { picture: join(scratch, "wide.png"), adjust: "zoom" });
    await sits("p3/dial", { width: 360 }, "the picture again");
    turn("p3/dial", 4);
    await shows("p3/dial", "zoomed", "Zoom 120%");
    // not darkened while it is set up; 360 x 240 at 120 %
    await sits("p3/dial", { x: -96, y: -24, width: 432, height: 288, dark: 0 }, "zoomed by four ticks");
    await until(() => /\d\d:\d\d/.test(images["p3/dial"]), "the clock to come back", 3000);
    await sits("p3/dial", { width: 432, dark: 0.5 }, "the clock over the zoomed picture");
    turn("p3/dial", -100);
    await shows("p3/dial", "zoomed all the way out", "Zoom 100%");
    turn("p3/dial", 100);
    await shows("p3/dial", "zoomed all the way in", "Zoom 400%");
    turn("p3/dial", -56);
    await shows("p3/dial", "zoomed back", "Zoom 120%");
    await until(() => existsSync(join(scratch, "pictures.json")) && JSON.parse(readFileSync(join(scratch, "pictures.json"), "utf8"))[join(scratch, "wide.png")]?.zoom === 120, "the zoom to be saved");
  });
  await step("turning moves the picture, as far as it has room", async () => {
    settle("p3/dial", { adjust: "x" });
    turn("p3/dial", 5);
    await shows("p3/dial", "moved right", "Right 20");
    // 192 to spare across: the middle is -96, a fifth of the way right of it is -76.8
    await sits("p3/dial", { x: -76.8, y: -24, width: 432 }, "moved right by five ticks");
    turn("p3/dial", -100);
    await shows("p3/dial", "moved all the way left", "Left 100");
    await sits("p3/dial", { x: -192 }, "its right edge at the screen's");
    turn("p3/dial", 25);
    await shows("p3/dial", "back in the middle", "Middle");
    settle("p3/dial", { adjust: "y" });
    turn("p3/dial", -5);
    await shows("p3/dial", "moved up", "Up 20");
    await sits("p3/dial", { x: -96, y: -28.8 }, "moved up by five ticks");
    // the JPEG is as wide as the screen takes: no room up or down until it is zoomed
    settle("p3/dial", { picture: join(scratch, "small.jpg") });
    await sits("p3/dial", { fitted: true, width: 360 }, "the JPEG, not zoomed");
    turn("p3/dial", 3);
    await shows("p3/dial", "nowhere to go", "Zoom in to move");
  });
  await step("with no picture there is nothing to set up, and turning does its job again once set back", async () => {
    settle("p3/dial", { picture: "", adjust: "zoom" });
    turn("p3/dial", 1);
    await shows("p3/dial", "nothing named", "Name a picture in", "settings first");
    settle("p3/dial", { picture: join(scratch, "wide.png"), adjust: "off" });
    await sits("p3/dial", { x: -96, y: -28.8, width: 432 }, "the picture as it was set up");
    turn("p3/dial", 1);
    await shows("p3/dial", "the next zone", "Tokyo");
  });
  await step("a picture that changed on the disk is read again", async () => {
    turn("p3/dial", -1);
    await reads("p3/dial", HERE, "the time here again");
    await sits("p3/dial", { width: 432 }, "the picture behind it");
    await sleep(30); // a later date on the file
    file("wide.png", png(200, 200));
    // square now: 240 x 240 at 120 %
    await sits("p3/dial", { x: -24, y: -28.8, width: 288, height: 288 }, "the new picture, still a fifth of the way up");
  });
  // ---- a moving picture ----
  await step("a GIF that moves plays behind the clock, as fast as its file says", async () => {
    // five pictures, each for 0.4 s: a round takes two seconds
    settle("p3/dial", { picture: file("moves.gif", gif(160, 120, 5, 40)), motion: "yes", adjust: "off" });
    // 160 x 120 fills 240 x 240 at 320 x 240: 40 cut off each side
    await sits("p3/dial", { kind: "png", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a GIF");
    assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
    const changes = (await watch("p3/dial", 3300)).slice(1); // the first is what was already there
    assert.ok(changes.length >= 6, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 5, `each picture in its turn: ${JSON.stringify(changes)}`);
    const round = changes[5][0] - changes[0][0];
    assert.ok(Math.abs(round - 2000) <= 120, `a round takes two seconds (${round} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF of six pictures in 0.72 s shows all six in that time", async () => {
    // each for 0.12 s: off the dial's own 0.2 s look, so it has a clock of its own
    settle("p3/dial", { picture: file("six.gif", gif(120, 120, 6, 12)) });
    await sits("p3/dial", { fitted: true, x: 0, y: 0, width: 240, height: 240 }, "a short GIF");
    const changes = (await watch("p3/dial", 2600)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 6, `each picture in its turn: ${JSON.stringify(changes)}`);
    // two rounds, to tell 0.72 s from 0.8
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1440) <= 70, `two rounds take 1.44 s (${rounds} ms): ${JSON.stringify(changes)}`);
  });
  await step("a GIF faster than ten pictures a second keeps its pace: pictures are left out", async () => {
    // twelve pictures in 0.6 s; the dial shows six in that time: every second one
    settle("p3/dial", { picture: file("fast.gif", gif(120, 120, 12, 5)) });
    await until(() => shownOf("p3/dial") % 2 === 0 && shownOf("p3/dial") > 5, "the quick GIF", 3000);
    const changes = (await watch("p3/dial", 2100)).slice(1);
    assert.ok(changes.length >= 13, `the picture changes: ${JSON.stringify(changes)}`);
    for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 2) % 12, `every second picture: ${JSON.stringify(changes)}`);
    const rounds = changes[12][0] - changes[0][0];
    assert.ok(Math.abs(rounds - 1200) <= 70, `two rounds take 1.2 s (${rounds} ms): ${JSON.stringify(changes)}`);
  });
  await step("with motion off a GIF stands still at its first picture", async () => {
    settle("p3/dial", { picture: join(scratch, "moves.gif"), motion: "no" });
    await until(() => shownOf("p3/dial") === 0 && sitsNow("p3/dial", { width: 320 }), "the first picture", 3000);
    assert.deepEqual((await watch("p3/dial", 900)).slice(1), [], "nothing moves");
  });
  await step("a moving picture stands still while it is zoomed, then moves on where it was put", async () => {
    settle("p3/dial", { motion: "yes", adjust: "zoom" });
    await until(() => shownOf("p3/dial") > 0, "the GIF to move again", 3000);
    turn("p3/dial", 4);
    await shows("p3/dial", "zoomed", "Zoom 120%");
    // 320 x 240 at 120 %, not darkened, and the first picture
    await sits("p3/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
    assert.equal(shownOf("p3/dial"), 0, "the first picture while it is set up");
    await until(() => shownOf("p3/dial") > 0 && sitsNow("p3/dial", { x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), `the zoomed GIF to move behind the clock; the dial has ${JSON.stringify(behind("p3/dial"))}`, 6000);
    const changes = (await watch("p3/dial", 1300)).slice(1);
    assert.ok(changes.length >= 2 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 5), `each picture in its turn: ${JSON.stringify(changes)}`);
    assert.ok(sitsNow("p3/dial", { width: 384 }), "still zoomed");
    settle("p3/dial", { adjust: "off", motion: "no" });
  });
  if (!FFMPEG) console.log("SKIPPED: the steps that play a video (there is no ffmpeg here)");
  else {
    await step("an MP4 video plays behind the clock: ten pictures a second, round and round", async () => {
      // eight pictures, ten a second: a round takes 0.8 s
      const mp4 = video("moves.mp4", 160, 120, 8, 10, H264);
      // what is behind the clock from now on: [its kind, how wide the whole picture sits]
      const kinds = [];
      watched["p3/dial"] = () => {
        const now = behind("p3/dial");
        if (now && (now.kind !== kinds.at(-1)?.[0] || Math.round(now.width) !== kinds.at(-1)?.[1])) kinds.push([now.kind, Math.round(now.width)]);
      };
      settle("p3/dial", { picture: mp4, motion: "yes", adjust: "off" });
      // 160 x 120 fills 240 x 240 at 320 x 240, as a picture of that shape does; ffmpeg cut the squares, as JPEG files
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "a video");
      delete watched["p3/dial"];
      // its first picture came first, cut here as a still picture is, while ffmpeg was cutting the squares
      assert.deepEqual(kinds.slice(-2), [["png", 320], ["jpeg", 320]], `what the dial showed on the way: ${JSON.stringify(kinds)}`);
      assert.match(images["p3/dial"], />\d\d:\d\d</, "the clock is drawn over it");
      const changes = (await watch("p3/dial", 2300)).slice(1); // the first is what was already there
      assert.ok(changes.length >= 17, `the picture changes: ${JSON.stringify(changes)}`);
      for (let i = 1; i < changes.length; i++) assert.equal(changes[i][1], (changes[i - 1][1] + 1) % 8, `each picture in its turn: ${JSON.stringify(changes)}`);
      const rounds = changes[16][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 1600) <= 70, `two rounds take 1.6 s (${rounds} ms): ${JSON.stringify(changes)}`);
    });
    await step("a WebM plays too; of a video with thirty pictures a second every third is shown; a video may be a big file", async () => {
      settle("p3/dial", { picture: video("moves.webm", 160, 120, 6, 10, VP8) });
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240 }, "a WebM");
      let changes = (await watch("p3/dial", 1500)).slice(1);
      assert.ok(changes.length >= 10 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 6), `each picture in its turn: ${JSON.stringify(changes)}`);
      // twelve pictures in 0.4 s: the dial shows four in that time
      settle("p3/dial", { picture: video("fast.webm", 120, 120, 12, 30, VP9) });
      await until(() => sitsNow("p3/dial", { kind: "jpeg", width: 240 }) && shownOf("p3/dial") > 2, "the quick video", 5000);
      changes = (await watch("p3/dial", 1500)).slice(1);
      assert.ok(changes.length >= 9 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 3) % 12), `every third picture: ${JSON.stringify(changes)}`);
      const rounds = changes[8][0] - changes[0][0];
      assert.ok(Math.abs(rounds - 800) <= 70, `two rounds take 0.8 s (${rounds} ms): ${JSON.stringify(changes)}`);
      // 26 MB, more than a picture may be: the same video with nothing after it (an MP4 "free" part)
      const padding = Buffer.alloc(26 * 1024 * 1024);
      padding.writeUInt32BE(padding.length, 0);
      padding.write("free", 4, "latin1");
      settle("p3/dial", { picture: file("big.mp4", Buffer.concat([readFileSync(join(scratch, "moves.mp4")), padding])) });
      await sits("p3/dial", { kind: "jpeg", fitted: true, x: -40, y: 0, width: 320, height: 240 }, "a big video");
      await until(() => shownOf("p3/dial") > 0, "the big video to move", 3000);
    });
    await step("with motion off a video stands still at its first picture; zoomed, it moves on where it was put", async () => {
      settle("p3/dial", { picture: join(scratch, "moves.mp4"), motion: "no" });
      await until(() => shownOf("p3/dial") === 0 && sitsNow("p3/dial", { kind: "jpeg", width: 320 }), "the first picture", 3000);
      assert.deepEqual((await watch("p3/dial", 900)).slice(1), [], "nothing moves");
      settle("p3/dial", { motion: "yes", adjust: "zoom" });
      await until(() => shownOf("p3/dial") > 0, "the video to move again", 3000);
      turn("p3/dial", 4);
      await shows("p3/dial", "zoomed", "Zoom 120%");
      // 320 x 240 at 120 %, not darkened, and the first picture: cut here, out of what ffmpeg gave of it
      await sits("p3/dial", { kind: "png", x: -72, y: -24, width: 384, height: 288, dark: 0 }, "zoomed by four ticks");
      assert.equal(shownOf("p3/dial"), 0, "the first picture while it is set up");
      await until(() => shownOf("p3/dial") > 0 && sitsNow("p3/dial", { kind: "jpeg", x: -72, y: -24, width: 384, height: 288, dark: 0.5 }), () => `the zoomed video to move behind the clock; the dial has ${JSON.stringify(behind("p3/dial"))}`, 6000);
      const changes = (await watch("p3/dial", 1300)).slice(1);
      assert.ok(changes.length >= 8 && changes.every((c, i) => !i || c[1] === (changes[i - 1][1] + 1) % 8), `each picture in its turn: ${JSON.stringify(changes)}`);
      assert.ok(sitsNow("p3/dial", { width: 384 }), "still zoomed");
      settle("p3/dial", { adjust: "off", motion: "no" });
    });
    await step("a video: its colours are right, a long one is cut at 20 s, one picture is a still, one on its side stands upright", async () => {
      const videos = require("../video.js");
      const load = async (path, framing) => videos.load(path, await videos.formatOf(path), framing);
      const ffmpeg = (args, input) => {
        const ran = spawnSync("ffmpeg", ["-v", "error", ...args], { input, maxBuffer: 1 << 28 });
        assert.equal(ran.status, 0, `ffmpeg ${args.join(" ")}: ${ran.stderr}`);
        return ran.stdout;
      };
      const near = (got, want, by, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= by), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
      // what kind of file it is, by its first bytes
      assert.deepEqual([await videos.formatOf(join(scratch, "moves.mp4")), await videos.formatOf(join(scratch, "moves.webm")), await videos.formatOf(join(scratch, "moves.gif"))], ["mov", "matroska", null]);
      // a phone's HEIC photo starts as an MP4 does: it is no video
      const starts = (kind) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(kind), Buffer.alloc(16)]);
      assert.deepEqual([videos.format(starts("ftypheic")), videos.format(starts("ftypavif")), videos.format(starts("ftypmp42")), videos.format(starts("ftypqt  ")), videos.format(Buffer.alloc(3))], [null, null, "mov", "mov", null]);

      // strong colours, stored as HD video stores them (BT.709): read as SD video (BT.601), red and green would be up to 30 off
      const bright = await load(video("bright.mp4", 160, 120, 3, 10, H264, { blue: (i) => 30 + 90 * i }));
      assert.deepEqual([bright.pixels.width, bright.pixels.height, bright.pixels.channels, bright.moving.frames.length, bright.moving.lasts, bright.moving.mime, bright.moving.cut], [160, 120, 3, 3, [100, 100, 100], "image/jpeg", false]);
      const first = (x, y) => [...bright.pixels.data.subarray((y * 160 + x) * 3, (y * 160 + x) * 3 + 3)];
      for (const [x, y] of [[5, 4], [154, 4], [5, 116], [154, 116], [84, 64]]) near(first(x, y), [stepped(x, 160), stepped(y, 120), 30], 5, `the first picture's colour at ${x}, ${y}`);
      bright.moving.frames.forEach((frame, i) => {
        // the dial's square is the middle 120 of the 160 across, at twice the size
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [10, 232], [229, 232], [129, 128]]) near(at(x, y), [stepped(20 + x / 2, 160), stepped(y / 2, 120), 30 + 90 * i], 7, `the colour of square ${i} at ${x}, ${y}`);
      });
      // the squares as ffmpeg itself reads them back, not only as the plugin's own reader does
      const all = Buffer.concat(bright.moving.frames.map((f) => Buffer.from(f, "base64")));
      const back = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], all);
      assert.equal(back.length, 3 * 240 * 240 * 3, "three whole squares of 240 x 240");
      bright.moving.frames.forEach((frame, i) => {
        const one = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], Buffer.from(frame, "base64"));
        assert.ok(one.equals(back.subarray(i * 172800, (i + 1) * 172800)), `square ${i} is a whole JPEG file of its own`);
        const at = jpegPixelsOf(Buffer.from(frame, "base64"));
        for (const [x, y] of [[10, 8], [229, 8], [129, 128], [10, 232], [229, 232]]) near(at(x, y), [...one.subarray((y * 240 + x) * 3, (y * 240 + x) * 3 + 3)], 4, `square ${i} at ${x}, ${y}, read by both`);
      });
      assert.deepEqual(videos.jpegs(all).length, 3);
      assert.deepEqual([videos.jpegs(all.subarray(0, all.length - 5)).length, videos.jpegs(all, 2).length, videos.jpegs(Buffer.from("no pictures")).length], [2, 2, 0], "a file cut short, more than wanted, none");

      // 22 seconds: the first 20, in 200 pictures
      const long = await load(video("long.mp4", 32, 32, 220, 10, H264, { blue: (i) => i }));
      assert.deepEqual([long.moving.frames.length, long.moving.cut, long.moving.lasts.every((ms) => ms === 100)], [200, true, true], "the first 20 s of it");
      near([jpegPixelsOf(Buffer.from(long.moving.frames[199], "base64"))(120, 120)[2]], [199], 6, "the last of them is the video's 200th picture");
      // one picture: a still
      const one = await load(video("one.mp4", 160, 120, 1, 10, H264));
      assert.deepEqual([one.pixels?.width, one.pixels?.height, one.moving, one.why], [160, 120, undefined, undefined], "one picture: a still");
      // a big one is kept no bigger than a picture is: its shorter side 960
      const big = await load(video("big.webm", 2560, 1440, 2, 10, VP8));
      assert.deepEqual([big.pixels.width, big.pixels.height, big.moving.frames.length], [1707, 960, 2], "2560 x 1440 is kept at 1707 x 960");
      // filmed with the phone upright: stored on its side with a note to show it turned; ffmpeg turns it
      ffmpeg(["-y", "-display_rotation", "90", "-i", join(scratch, "moves.mp4"), "-c", "copy", join(scratch, "turned.mp4")]);
      const turned = await load(join(scratch, "turned.mp4"));
      assert.deepEqual([turned.pixels.width, turned.pixels.height, turned.moving.frames.length], [120, 160, 8], "160 x 120 turned a quarter is 120 x 160");
      const side = (x, y) => [...turned.pixels.data.subarray((y * 120 + x) * 3, (y * 120 + x) * 3 + 2)];
      // red grew from left to right and green from top to bottom: now one of them runs down the picture and the other across
      assert.ok(Math.abs(side(60, 155)[0] - side(60, 5)[0]) > 180 && Math.abs(side(115, 80)[1] - side(5, 80)[1]) > 180, `turned: ${JSON.stringify([side(60, 10), side(60, 150), side(10, 80), side(110, 80)])}`);
      // pixels twice as wide as high: 80 x 120 of them show as 160 x 120
      const wide = await load(video("wide.mp4", 80, 120, 2, 10, [...H264.slice(0, 1), `${H264[1]},setsar=2`, ...H264.slice(2)]));
      assert.deepEqual([wide.pixels.width, wide.pixels.height], [160, 120], "pixels that are not square");
      const across = jpegPixelsOf(Buffer.from(wide.moving.frames[0], "base64"));
      // each of its pixels is two of the dial's across (as a 160 x 120 picture's are) and two down
      near([across(9, 128)[0], across(229, 128)[0], across(129, 8)[1], across(129, 232)[1]], [stepped(20 + 9 / 2, 160), stepped(20 + 229 / 2, 160), stepped(4, 120), stepped(116, 120)], 7, "the dial shows the middle three quarters of it, as of any picture of that shape");
      // a name ffmpeg could take for something else than a file
      const odd = await load(file("-i odd %03d: 'name' \"x\".mp4", readFileSync(join(scratch, "moves.mp4"))));
      assert.equal(odd.moving?.frames.length, 8, `a file with an odd name: ${JSON.stringify([odd.why, odd.note])}`);
      // zoomed in all the way and moved as far right as it goes, which shows its left end: 30 of
      // its pixels each way, at eight times the size, from 0 across and 45 down; and as far left
      for (const [x, from] of [[100, 0], [-100, 130]]) {
        const zoomed = jpegPixelsOf(Buffer.from((await load(join(scratch, "bright.mp4"), { zoom: 4, x, y: 0 })).moving.frames[0], "base64"));
        near([zoomed(20, 124)[0], zoomed(220, 124)[0], zoomed(124, 20)[1], zoomed(124, 220)[1]], [stepped(from + 20 / 8, 160), stepped(from + 220 / 8, 160), stepped(45 + 20 / 8, 120), stepped(45 + 220 / 8, 120)], 7, `zoomed and moved to ${x}`);
      }

      // a WebM that breaks off: the pictures that are whole play; an MP4 that does is not read at all (what says how to read it is at its end)
      const whole = readFileSync(join(scratch, "moves.webm"));
      const short = await load(file("short.webm", whole.subarray(0, Math.round(whole.length * 0.6))));
      assert.ok(short.moving?.frames.length >= 2 && short.moving.frames.length < 6, `a WebM cut short: ${JSON.stringify([short.why, short.note, short.moving?.frames.length])}`);
      const mp4 = readFileSync(join(scratch, "moves.mp4"));
      const broken = await load(file("short.mp4", mp4.subarray(0, Math.round(mp4.length * 0.6))));
      assert.deepEqual([broken.why, broken.pixels, typeof broken.note], ["is a video ffmpeg can't read", undefined, "string"], "an MP4 cut short");
      assert.ok(!broken.note.includes(scratch), `the note names no file: ${broken.note}`);

      // on a computer without ffmpeg, and with one that never ends: said, and nothing is left running
      const elsewhere = (path, limits) => {
        const script = `const v = require(${JSON.stringify(join(root, "video.js"))}); Object.assign(v.limits, ${JSON.stringify(limits)}); v.load(${JSON.stringify(join(scratch, "moves.mp4"))}, "mov").then((got) => console.log(JSON.stringify({ ...got, pixels: got.pixels && [got.pixels.width, got.pixels.height] })));`;
        const ran = spawnSync(process.execPath, ["-e", script], { env: { PATH: path }, encoding: "utf8" });
        assert.equal(ran.status, 0, ran.stderr);
        return JSON.parse(ran.stdout);
      };
      const empty = mkdtempSync(join(tmpdir(), "tzd-none-"));
      assert.deepEqual(elsewhere(empty, {}), { why: "is a video; ffmpeg is needed to play it", note: "missing" });
      writeFileSync(join(empty, "ffmpeg"), `#!/bin/sh\necho $$ > ${JSON.stringify(join(empty, "pid"))}\nexec sleep 60\n`, { mode: 0o755 });
      const began = Date.now();
      assert.deepEqual(elsewhere(`${empty}:/usr/bin:/bin`, { first: 400, squares: 400 }), { why: "took too long to read", note: "slow" });
      assert.ok(Date.now() - began < 3000, "it was not waited for");
      assert.ok(!existsSync(`/proc/${readFileSync(join(empty, "pid"), "utf8").trim()}`), "the ffmpeg that took too long was stopped");
      // one that gives the first picture and then never ends: the video stands still, and why is said
      writeFileSync(join(empty, "ffmpeg"), `#!/bin/sh\ncase "$*" in *mjpeg*) echo $$ > ${JSON.stringify(join(empty, "pid"))}; exec sleep 60;; esac\nPATH=/usr/bin:/bin exec ffmpeg "$@"\n`, { mode: 0o755 });
      assert.deepEqual(elsewhere(`${empty}:/usr/bin:/bin`, { squares: 400 }), { pixels: [160, 120], note: "it stands still: slow", remark: "is a video that took too long to read: it stands still" });
      assert.ok(!existsSync(`/proc/${readFileSync(join(empty, "pid"), "utf8").trim()}`), "that ffmpeg was stopped too");
    });
    await step("a video too heavy to read in time stands still at its first picture, and the dial says why", async () => {
      // the bench's ffmpeg (test/bin) never ends cutting the squares of a video of this name; the bench has the plugin wait 2.5 s
      settle("p3/dial", { picture: file("slow.mp4", readFileSync(join(scratch, "moves.mp4"))), motion: "yes" });
      await sits("p3/dial", { kind: "png", x: -40, y: 0, width: 320, height: 240, dark: 0.5 }, "the first picture, meanwhile");
      await shows("p3/dial", "a slow video", "The picture is a video", "took too long", "stands still");
      // the notice goes; the first picture stays, and nothing moves
      await until(() => sitsNow("p3/dial", { kind: "png", width: 320 }) && shownOf("p3/dial") === 0 && />\d\d:\d\d</.test(images["p3/dial"]), "the clock over the first picture again", 8000);
      // what is on the dial now, and whatever is sent from now on (the bench's clock stands still: nothing need be)
      const kinds = new Set([`${behind("p3/dial")?.kind} ${shownOf("p3/dial")}`]);
      watched["p3/dial"] = () => kinds.add(`${behind("p3/dial")?.kind} ${shownOf("p3/dial")}`);
      await sleep(4500); // long enough for the file to be looked at again: it is not read again
      delete watched["p3/dial"];
      assert.deepEqual([...kinds], ["png 0"], "it stands still, and is not said again");
      assert.equal(spawnSync("pgrep", ["-f", "sleep 60"]).stdout.toString().trim(), "", "the ffmpeg that took too long was stopped");
    });
    await step("a file that only starts like a video is said, and not shown", async () => {
      settle("p3/dial", { picture: file("not.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(4000, 7)])), motion: "yes" });
      await shows("p3/dial", "no video", "The picture is a video", "ffmpeg can", "read");
      await until(() => behind("p3/dial") === null, "no picture behind the clock");
    });
  }
  await step("a GIF: one picture is a still, see-through parts stay, a long one is cut at 20 s, a broken one is said", async () => {
    const pictures = require("../picture.js");
    const kind = (data) => Buffer.from(data, "base64")[25]; // a PNG's kind of pixels: 2 is RGB, 6 is RGBA
    const one = await pictures.load(gif(160, 120, 1, 10));
    assert.deepEqual([one.pixels?.width, one.pixels?.height, one.pixels?.channels, one.moving], [160, 120, 3, undefined], "one picture: a still");
    const two = await pictures.load(gif(160, 120, 2, 50));
    assert.deepEqual([two.moving.frames.length, two.moving.lasts, kind(two.moving.frames[0])], [2, [500, 500], 2], "two pictures, half a second each");
    const clear = await pictures.load(gif(120, 120, 2, 50, { clear: true }));
    assert.deepEqual([clear.pixels.channels, kind(clear.moving.frames[0])], [4, 6], "see-through parts are kept");
    // zoomed in all the way, the dial shows the middle of the picture: nothing see-through there
    assert.equal(kind((await pictures.load(gif(120, 120, 2, 50, { clear: true }), { zoom: 4, x: 0, y: 0 })).moving.frames[0]), 2);
    const long = pictures.paced(Array(300).fill(100)); // half a minute
    assert.deepEqual([long.shown.length, long.shown.at(-1), long.lasts.at(-1), long.cut], [200, 199, 100, true], "the first 20 s of it");
    assert.deepEqual(pictures.paced(Array(6).fill(120)), { shown: [0, 1, 2, 3, 4, 5], lasts: Array(6).fill(120), cut: false }, "0.12 s each: all of them, as long as the file says");
    // 25 a second: every third, 0.12 s each; the last stays until the round's end, which keeps its second
    assert.deepEqual(pictures.paced(Array(25).fill(40)), { shown: [0, 3, 6, 9, 12, 15, 18, 21], lasts: [120, 120, 120, 120, 120, 120, 120, 160], cut: false });
    // a picture that stays long is not left out for one that flashes by just before it
    assert.deepEqual(pictures.paced([500, 20, 20, 20, 500, 30]), { shown: [0, 1, 4], lasts: [500, 100, 490], cut: false });
    assert.deepEqual(pictures.paced([20, 20]), { shown: [0, 1], lasts: [100, 100], cut: false }, "two pictures quicker than the dial still take turns");
    // the file ends inside its third picture: the two that are whole play
    const whole = gif(160, 120, 3, 50);
    const short = await pictures.load(whole.subarray(0, whole.length - 2000));
    assert.equal(short.moving?.frames.length, 2, "a GIF cut short plays the pictures that are whole");
    // inside its first picture: what there is of it, as a still; before any pixels: nothing to show
    const part = await pictures.load(whole.subarray(0, 900));
    assert.deepEqual([part.why, part.pixels?.width, part.moving], [undefined, 160, undefined], "a GIF cut short inside its first picture");
    assert.match((await pictures.load(whole.subarray(0, 400))).why, /can't be read \(no picture in it\)/);
    assert.match((await pictures.load(Buffer.concat([Buffer.from("GIF89a"), Buffer.from([0xa0, 0x0f, 0xb8, 0x0b, 0, 0, 0])]))).why, /too many pixels \(4000 x 3000\)/);
    // on the dial: said, and not shown
    settle("p3/dial", { picture: file("broken.gif", whole.subarray(0, 400)) });
    await shows("p3/dial", "a broken GIF", "The picture can", "read (no picture in it)");
    toHubDeck({ event: "willDisappear", action: "dial", context: "p3/dial" });
  });
  // ---- the debug log ----
  await step("the debug log is written only when it is switched on", () => {
    assert.equal(existsSync(join(scratch, "debug.log")), process.env.TZD_DEBUG === "1");
  });
  if (process.env.TZD_DEBUG !== "1") {
    await step("a file named debug.txt switches the debug log on while the plugin runs, and deleting it switches it off", async () => {
      const log = () => (existsSync(join(scratch, "debug.log")) ? readFileSync(join(scratch, "debug.log"), "utf8") : "");
      file("debug.txt", "");
      await until(() => log().includes(`debug log switched on: version ${manifest.version}`), "the debug log to start", 5000);
      assert.ok(logs.some((l) => l.includes("debug log switched on")), "said in HubDeck's log too");
      // what became of a picture read before the log was on is said now
      assert.match(log(), /background picture, read earlier: not shown: it can't be read \(no picture in it\)/);
      settle("dial", { zones: `${ZONES}\nEurope/Warsw`, picture: join(scratch, "wide.png") });
      turn("dial", 1);
      press("dial");
      await until(() => log().includes("received keyUp") && log().includes("turn done"), "what HubDeck sends to be written down");
      assert.match(log(), /received willAppear action=dial context=dial settings: .*zones:set picture:set/);
      assert.match(log(), /dial dial: 5 zone\(s\) to show, 1 name\(s\) that are no zones/);
      assert.match(log(), /dial dial: turn 1, before: face=one at=0 zones=5 unknown=1 moved=0 overlay=yes/);
      // no texts from the settings: no zone, no file
      for (const typed of ["Tokyo", "Kiritimati", "Warsw", "wide.png", scratch]) assert.ok(!log().includes(typed), `the debug log does not hold ${typed}`);
      unlinkSync(join(scratch, "debug.txt"));
      await until(() => log().includes("debug log switched off"), "the debug log to stop", 5000);
      const written = log();
      press("dial");
      await sleep(400);
      assert.equal(log(), written, "nothing more is written");
      // a file named just "debug" does the same
      file("debug", "");
      await until(() => log().split("debug log switched on").length === 3, "the debug log to start again", 5000);
    });
    await step("the debug log notes the plugin's memory and HubDeck's when it starts, and again every while", async () => {
      const log = () => readFileSync(join(scratch, "debug.log"), "utf8").split("debug log switched on").at(-1);
      const notes = () => [...log().matchAll(/ memory: (.*)/g)].map((m) => m[1]);
      // the fake HubDeck started the plugin, so it is what the plugin takes for HubDeck; it starts one more program here
      const other = spawn("node", ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      try {
        await until(() => notes().length >= 3, () => `three notes of the memory; the log has ${JSON.stringify(notes())}`, 9000);
        const kb = (pid, key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]);
        const near = (said, kbNow, what) => assert.ok(Math.abs(said - kbNow / 1024) <= Math.max(3, 0.2 * said), `${what}: the log says ${said} MB, /proc says ${Math.round(kbNow / 1024)} MB`);
        const note = /^plugin (\d+) MB \(most (\d+) MB; heap (\d+) MB\), ([\d.]+)% of a core; HubDeck \(node, pid (\d+)\) (\d+) MB \(most (\d+) MB\), ([\d.]+)% of a core; other programs it started: (\d+), (\d+) MB; in the last (\d+) s: (\d+) pictures sent \((\d+) MB\); a moving picture is not playing; the plugin has run for \d+ (s|min)$/;
        for (const n of notes()) assert.match(n, note);
        // the first of them counts from the note before, made when the log was last on, a few seconds ago
        const since = Number(note.exec(notes()[0])[11]);
        assert.ok(since >= 2 && since <= 8, `what the first note counts from: ${notes()[0]}`);
        const times = [...log().matchAll(/^(\S+) memory: /gm)].map((m) => Date.parse(m[1]));
        assert.ok(times.every((t, i) => !i || t - times[i - 1] >= 1500), `no two notes right after each other: ${JSON.stringify(times.map((t) => t - times[0]))}`);
        const [, mine, most, heap, , pid, hub, hubMost, , others, othersMb, every, pictures] = note.exec(notes().at(-1)).map(Number);
        near(mine, kb(plugin.pid, "VmRSS"), "the plugin's memory");
        near(most, kb(plugin.pid, "VmHWM"), "the most the plugin held");
        assert.ok(heap > 0 && heap < mine && most >= mine, `the plugin's figures fit each other: ${notes().at(-1)}`);
        assert.equal(pid, process.pid, "HubDeck is the program that started the plugin");
        near(hub, kb(process.pid, "VmRSS"), "HubDeck's memory");
        near(hubMost, kb(process.pid, "VmHWM"), "the most HubDeck held");
        assert.equal(others, 1, `the other programs: ${notes().at(-1)}`);
        near(othersMb, kb(other.pid, "VmRSS"), "the other program's memory");
        assert.equal(every, 2, "the time between two notes, as the bench set it");
        // the bench's clock stands still: next to nothing is sent in two seconds, not hundreds
        assert.ok(pictures <= 60, `pictures sent between two notes: ${notes().at(-1)}`);
      } finally {
        other.kill();
      }
    });
  }
  await step("when HubDeck closes the connection the plugin ends, and leaves no program of its own running", async () => {
    const ending = plugin;
    const code = new Promise((r) => ending.once("exit", r));
    socket.close();
    assert.equal(await Promise.race([code, sleep(3000).then(() => "still running")]), 0);
    plugin = null;
    assert.equal(spawnSync("pgrep", ["-f", scratch]).stdout.toString().trim(), "", "nothing of the bench's is left running");
  });
  console.log(`\nall ${passed} passed`);
} catch (e) {
  console.error(`\nnot ok - after ${passed} passed: ${e.message}`);
  process.exitCode = 1;
} finally {
  await stop();
  wss.close();
  setTimeout(() => process.exit(), 200);
}
