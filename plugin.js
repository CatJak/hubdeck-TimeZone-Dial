// HubDeck plugin: a world clock on the dial. The dial shows the time here; turning steps through
// the time zones typed in its settings, a press goes back to the time here. Or it shows the
// first three zones at once, and turning and pressing do a job on the computer (system.js).
//
// The times come from Node's built-in Intl (zones.js). Needs Node 22 or later; no packages.
// See README.md.

"use strict";

const { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { readFile, stat } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { homedir } = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { Worker } = require("node:worker_threads");
const draw = require("./dial.js");
const pictures = require("./picture.js");
const videos = require("./video.js");
const zones = require("./zones.js");
const computer = require("./system.js").on();
const scrolling = require("./scroll.js");

process.on("exit", () => (videos.stop(), scrolling.stop())); // an ffmpeg at work on a video does not outlive the plugin

/** Where the pictures' framing is remembered, and the debug log written. */
const STATE_DIR = process.env.TZD_STATE_DIR || __dirname;

/** context -> { action, settings } of the dials on screen */
const controls = new Map();

const short = (s, n = 40) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ---------- the dial ----------
//
// One zone at a time: the dial shows the time here, as a clock; turning steps through the zones
// typed in the settings, in a circle that comes back to the time here, and a press goes back to
// it at once. In a zone the face names its city (or the name typed for it), shows how many hours
// it is ahead or behind ("+8 h"), and says "+1" or "-1" when the date there is another than here.
// Three at once: the first three zones as a list. There turning sets the computer's volume, or
// moves all three clocks from now to plan a meeting, and a press plays or pauses its player, or
// they do nothing, as the settings say. Moved clocks go back to now at a press, or on their own
// a minute after the last turn.
// A zone where it is night (by default 22:00 to 7:00 there) has a moon. The hours can be shown
// from here ("+8 h") or from UTC ("UTC+9"). The zone each dial was on is remembered in
// dials.json, by its place in the list, and shown again when HubDeck starts the plugin again.
// While the settings say that turning zooms or moves the background picture, it does that.

/** How often the dial is looked at again: the clock's ring counts seconds at this pace. */
const DIAL_EVERY = 200;
/**
 * context -> { at, overlay: { uri, until }, framing: { what, until }, moved, movedAt }; `at`: 0
 * the time here, n the n-th zone; `moved`: minutes the list's clocks are moved from now, and when
 * they last were (Date.now()).
 */
const dials = new Map();
/** context -> the picture last sent */
const dialShown = new Map();
/** context -> the names typed that are no zones, as last said on that dial */
const zonesSaid = new Map();

// The bench's clock: with TZD_NOW (an instant, as 2026-03-29T00:59:40Z) the faces show that
// instant and stay there. Nothing else goes by it: pictures play and notices pass in real time.
const FIXED = Date.parse(process.env.TZD_NOW ?? "");
const faceNow = () => (Number.isFinite(FIXED) ? FIXED : Date.now());

function dialOf(context) {
  if (!dials.has(context)) dials.set(context, { at: 0, overlay: null, framing: null, moved: 0, movedAt: 0 });
  return dials.get(context);
}

const moves = (settings) => (settings?.motion ?? "yes") !== "no";
const hour12Of = (settings) => (settings?.clock === "12" ? true : settings?.clock === "24" ? false : undefined);
/** The settings ask for the first three zones at once. */
const listFace = (settings) => settings?.face === "three";

/** One tick of "Move the clocks", in minutes; the most they go either way; how long they stay moved. */
const MOVE_BY = 30;
const MOVE_MOST = 7 * 24 * 60;
const MOVED_LASTS = Number(process.env.TZD_MOVED_LASTS) || 60_000;
/** The night as the settings have it: [from, until] hours, or null when it is not shown. */
function nightOf(settings) {
  const from = Number(settings?.nightFrom ?? "22");
  const until = Number(settings?.nightUntil ?? "7");
  const hour = (h) => Number.isInteger(h) && h >= 0 && h <= 23;
  return settings?.nightFrom === "off" || !hour(from) || !hour(until) ? null : [from, until];
}
const utcHours = (settings) => settings?.hours === "utc";

/** What was typed -> zones.parse() of it: the dial asks five times a second. */
const parsed = new Map();
function zonesOf(settings) {
  const typed = String(settings?.zones ?? "");
  let found = parsed.get(typed);
  if (!found) {
    found = zones.parse(typed);
    if (parsed.size >= 20) parsed.clear();
    parsed.set(typed, found);
  }
  return found;
}

function dialPicture(context, { settings }) {
  const d = dialOf(context);
  const now = Date.now();
  if (d.overlay && d.overlay.until > now) return d.overlay.uri;
  dress(settings);
  // the picture being zoomed or moved: shown as it sits, for a moment after the last turn
  if (d.framing && d.framing.until > now) return draw.framing(d.framing.what);
  const { zones: list } = zonesOf(settings);
  if (d.moved && now - d.movedAt >= MOVED_LASTS) d.moved = 0; // left alone: back to now
  const moved = listFace(settings) ? d.moved : 0;
  const instant = new Date(faceNow() + moved * 60_000);
  const hour12 = hour12Of(settings);
  const night = nightOf(settings);
  const read = (zone) => {
    const { time, date, days, apart, offset, hour } = zones.at(instant, zone?.name ?? null, { hour12 });
    const hours = utcHours(settings) ? zones.utc(offset) : zones.hours(apart);
    const label = zone?.label ?? String(settings?.here ?? "").trim();
    return { time, date, label, ahead: zones.ahead(days), hours, night: !!zone && !!night && zones.night(hour, ...night) };
  };
  // with no zone typed there is no list to show: the time here, as a clock
  if (listFace(settings) && list.length) return draw.list(list.slice(0, 3).map(read), zones.hours(moved));
  d.at = Math.min(d.at, list.length);
  return draw.clock({ ...read(d.at ? list[d.at - 1] : null), second: moves(settings) ? instant.getUTCSeconds() : undefined });
}

function renderDial(context) {
  const control = controls.get(context);
  if (!control) return;
  const uri = dialPicture(context, control);
  if (dialShown.get(context) === uri) return;
  if (!dialShown.has(context)) send({ event: "setTitle", context, title: "" }); // no label over the picture
  dialShown.set(context, uri);
  send({ event: "setImage", context, image: uri });
}

/**
 * Shows a picture over the dial's face for a moment. `picture` draws it: it is called once the
 * dial's own font and colours are set, which another dial may have changed while this one waited.
 */
function dialOverlay(context, picture, ms = 1500) {
  const d = dials.get(context);
  if (!d) return;
  dress(controls.get(context)?.settings);
  d.overlay = { uri: picture(), until: Date.now() + ms };
  renderDial(context);
}

/**
 * A name typed that is no time zone is said on the dial, once, as a picture that can't be used
 * is: a zone missing from the dial with no word why would be a riddle.
 */
function zonesNoted(context, settings) {
  const { zones: list, unknown } = zonesOf(settings);
  const what = unknown.join("\n");
  if ((zonesSaid.get(context) ?? "") === what) return;
  if (zonesSaid.size >= 50) zonesSaid.clear();
  zonesSaid.set(context, what);
  debug(`dial ${context}: ${list.length} zone(s) to show, ${unknown.length} name(s) that are no zones`);
  if (!unknown.length) return;
  const name = short(draw.clean(unknown[0]));
  logOnce(`no time zone or city is called "${name}": type a city, as Tokyo, or a zone, as Europe/Warsaw`);
  const more = unknown.length > 1 ? `, and ${unknown.length - 1} more` : "";
  // a long name breaks after its strokes
  dialOverlay(context, () => draw.notice(`No time zone or city called ${name.replaceAll("/", "/ ")}${more}`), 5000);
}

const around = (i, n) => ((i % n) + n) % n;

async function dialTurn(context, control, ticks) {
  if (DEBUG) debug(`dial ${context}: turn ${ticks}, before: ${debugDial(context, control.settings)}`);
  try {
    await dialTurned(context, control, ticks);
  } finally {
    if (DEBUG) debug(`dial ${context}: turn done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialTurned(context, { settings }, ticks) {
  const d = dialOf(context);
  dress(settings);
  // the picture is being set up: turning zooms or moves it
  if (ADJUSTS.includes(settings?.adjust)) return adjustPicture(context, d, settings, ticks);
  if (listFace(settings)) {
    const turn = settings?.turn ?? "volume";
    if (turn === "volume") return systemVolume(context, ticks);
    if (turn === "scroll") return scrollWindow(context, settings, ticks);
    if (turn === "move" && zonesOf(settings).zones.length) {
      // each tick counts: a quick turn moves the clocks further
      d.moved = Math.min(MOVE_MOST, Math.max(-MOVE_MOST, d.moved + (Math.trunc(Number(ticks)) || 0) * MOVE_BY));
      d.movedAt = Date.now();
      renderDial(context);
    }
    return;
  }
  const { zones: list } = zonesOf(settings);
  if (!list.length) return; // only the time here to show
  d.at = around(Math.min(d.at, list.length) + Math.sign(ticks), list.length + 1);
  remember(context, settings, d.at);
  renderDial(context);
}

async function dialPress(context, control) {
  if (DEBUG) debug(`dial ${context}: press, before: ${debugDial(context, control.settings)}`);
  try {
    await dialPressed(context, control);
  } finally {
    if (DEBUG) debug(`dial ${context}: press done, after: ${debugDial(context, control.settings)}`);
  }
}

async function dialPressed(context, { settings }) {
  const d = dialOf(context);
  dress(settings);
  if (!listFace(settings)) {
    d.at = 0; // back to the time here
    remember(context, settings, 0);
    return renderDial(context);
  }
  if (d.moved) {
    d.moved = 0; // moved clocks: back to now
    return renderDial(context);
  }
  if ((settings?.press ?? "playpause") !== "playpause") return;
  try {
    if (!(await computer.playPause())) dialOverlay(context, () => draw.notice("Nothing to play"));
  } catch (e) {
    logOnce(`play/pause: ${e.message}`);
    debugFile(`dial ${context}: press failed: ${e?.stack ?? e}`);
    dialOverlay(context, () => draw.notice("Can't play or pause here"));
  }
}

// turns come faster than the system answers: add them up and send one change at a time
let volumeBusy = false;
let volumeTicks = 0;
async function systemVolume(context, ticks) {
  volumeTicks += Math.trunc(Number(ticks)) || 0;
  if (volumeBusy) return;
  volumeBusy = true;
  try {
    while (volumeTicks) {
      const t = volumeTicks;
      volumeTicks = 0;
      await computer.turnVolume(t);
    }
    const now = await computer.volumeNow();
    // where the level is not read (Windows), the system shows its own
    if (now) dialOverlay(context, () => draw.value(now.level, now.muted ? "Muted" : "Volume", { muted: now.muted }));
  } catch (e) {
    volumeTicks = 0;
    logOnce(`volume: ${e.message}`);
    dialOverlay(context, () => draw.notice("Can't change the volume here"));
  } finally {
    volumeBusy = false;
  }
}

/** Scrolls the window under the mouse, on Linux: clockwise is up (or right) as HubDeck's own Scroll, or the other way round if picked. */
async function scrollWindow(context, settings, ticks) {
  if (process.platform !== "linux") return dialOverlay(context, () => draw.notice("Scrolling works on Linux only"));
  const clicks = Math.min(10, Math.max(1, Math.round(Number(settings?.scrollamount) || 1)));
  const way = settings?.scrollway === "down" ? -1 : 1;
  try {
    await scrolling.scroll(way * (Math.trunc(Number(ticks)) || 0) * clicks, settings?.scrollaxis === "horizontal");
  } catch (e) {
    logOnce(`scroll: ${e.message}`);
    dialOverlay(context, () => draw.notice(/python3/.test(e.message) ? "Can't scroll: python3 is missing" : "Can't scroll (see HubDeck's log)"));
  }
}

// ---------- the zone each dial was on ----------
//
// Kept in dials.json: for each dial, the place in its list of the zone it was on, and a
// fingerprint of the zones typed, so a list changed since is not read with an old place. No
// zone names. Read when the plugin starts; a dial's first look after that starts there.

const DIALS_FILE = path.join(STATE_DIR, "dials.json");
const DIALS_KEPT = 50;
/** context -> { at, zones: fingerprint } */
let remembered = {};
try {
  const saved = JSON.parse(readFileSync(DIALS_FILE, "utf8"));
  for (const [context, r] of Object.entries(saved)) if (Number.isInteger(r?.at) && r.at >= 0 && typeof r?.zones === "string") remembered[context] = { at: r.at, zones: r.zones };
} catch {
  // none yet
}
/** Dials that have been on screen since the plugin started: only their first look starts where they were. */
const dialsSeen = new Set();
const fingerprint = (settings) => createHash("sha256").update(String(settings?.zones ?? "")).digest("hex").slice(0, 16);

let dialsTimer = null;
function saveDials() {
  clearTimeout(dialsTimer);
  dialsTimer = null;
  try {
    writeFileSync(DIALS_FILE, JSON.stringify(remembered, null, 2));
  } catch (e) {
    logOnce(`cannot save the zone the dial is on: ${e.message}`);
  }
}

function remember(context, settings, at) {
  const r = { at, zones: fingerprint(settings) };
  if (remembered[context]?.at === r.at && remembered[context]?.zones === r.zones) return;
  delete remembered[context]; // the dial turned last is kept longest
  remembered[context] = r;
  for (const old of Object.keys(remembered).slice(0, -DIALS_KEPT)) delete remembered[old];
  dialsTimer ??= setTimeout(saveDials, 600); // one write for a run of turns
}

/** The dial's first look since the plugin started: at the zone it was on, if its zones are as they were. */
function startWhereLeft(context, settings) {
  if (dialsSeen.has(context)) return;
  if (dialsSeen.size >= 500) dialsSeen.clear();
  dialsSeen.add(context);
  const r = remembered[context];
  if (!r || r.zones !== fingerprint(settings) || r.at > zonesOf(settings).zones.length) return;
  dialOf(context).at = r.at;
  debug(`dial ${context}: starts at zone ${r.at}, where it was left`);
}

// ---------- the dial's background picture ----------
//
// A file named in the dial's settings by its path, behind the dial's faces. (HubDeck
// 0.2.5 gives a plugin no setting that picks a file; its "target" one is made for apps.) It is only ever read:
// looked at again every couple of seconds, read again when it changed, never when it is too big.
// A PNG or JPEG is read into pixels and shrunk on a thread of its own (picture-worker.js), and
// the square the dial shows is cut out of that here, as a small PNG, each time the picture is
// zoomed or moved. A WebP goes to HubDeck as it is. A GIF that moves is read on that thread into
// the dial's squares, each with how long the file shows it; a timer of its own (playMoving) puts
// the next one on the dial when it is due. It is read again once it was zoomed or moved; until
// then its first picture stands still, as any still picture would. A video (video.js) is played
// the same way: ffmpeg is run on it once and ends, and what it made of the video's first seconds
// goes round as a GIF's pictures do.
// How each picture was zoomed and moved with the dial is remembered in pictures.json.

const PICTURES_FILE = path.join(STATE_DIR, "pictures.json");
const PICTURES_KEPT = 50;
const PICTURE_LOOK_EVERY = 2000;
/** A file that takes longer than this to read is given up. */
const PICTURE_READ_AT_MOST = 30_000;
/** A moving picture is cut anew this long after the dial last zoomed or moved it. */
const PICTURE_SETTLES = 1000;
/** How many squares cut out of one picture are kept: the one shown, and the ones just before. */
const CUTS_KEPT = 3;
/** What the "Picture: turning the dial" setting can be, besides off. */
const ADJUSTS = ["zoom", "x", "y"];
const [ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, MOVE_STEP] = [100, 400, 5, 4];
const within = (v, low, high) => Math.min(high, Math.max(low, v));
/** file -> { zoom (per cent), x, y (-100..100) }: how the picture was zoomed and moved. */
let framings = {};
try {
  const saved = JSON.parse(readFileSync(PICTURES_FILE, "utf8"));
  for (const [file, f] of Object.entries(saved)) {
    if ([f?.zoom, f?.x, f?.y].every(Number.isFinite)) framings[file] = { zoom: within(Math.round(f.zoom), ZOOM_MIN, ZOOM_MAX), x: within(Math.round(f.x), -100, 100), y: within(Math.round(f.y), -100, 100) };
  }
} catch {
  // none set up yet
}
/**
 * file -> { at, mtime, size, picture, why, loading, turned }: the files looked at, and why one is
 * not shown; `turned`: when the dial last zoomed or moved it. `picture`: { id, mime, data, width,
 * height } to go as it is, or { pixels, width, height, cuts } for one that was shrunk: its pixels,
 * and the squares cut out of it for the dial. A GIF that moves, or a video, has `moving` too: { key, frames,
 * lasts, at, until }: the framing its squares were cut for, the squares in the order they show
 * ({ id, mime, data }), how long each stays (ms), which one shows now and until when.
 */
const pictureFiles = new Map();
let pictureSerial = 0;

/** How a file's picture is zoomed and moved, as dial.js and picture.js take it. */
function framingOf(file) {
  const f = framings[file];
  return { zoom: (f?.zoom ?? 100) / 100, x: f?.x ?? 0, y: f?.y ?? 0 };
}
const framingKey = (framing) => `${framing.zoom} ${framing.x} ${framing.y}`;

/** A moving picture that was zoomed or moved since its squares were cut, and then left alone a moment. */
function toCutAnew(file, entry) {
  const moving = entry.picture?.moving;
  return !!moving && moving.key !== framingKey(framingOf(file)) && Date.now() - (entry.turned ?? 0) >= PICTURE_SETTLES;
}

/** The file the dial's settings name: a path as typed or pasted (quotes around it or not), a file:// address, or ~/... */
function pictureFile(settings) {
  let file = String(settings?.picture ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (file.startsWith("file://")) {
    try {
      file = fileURLToPath(file);
    } catch {
      // not an address of a file: said below, as any other name that is no full path
    }
  }
  if (file === "~" || file.startsWith("~/")) file = path.join(homedir(), file.slice(1));
  return file;
}

/** The dial's background picture with its framing, or null: none picked, not read yet, or not usable. */
function pictureOf(settings) {
  const file = pictureFile(settings);
  if (!file) return null;
  let entry = pictureFiles.get(file);
  if (!entry) {
    entry = { at: 0, mtime: -1, size: -1, picture: null, why: "", loading: false };
    pictureFiles.set(file, entry);
    if (pictureFiles.size > 8) pictureFiles.delete(pictureFiles.keys().next().value);
  }
  if (!entry.loading && (Date.now() - entry.at >= PICTURE_LOOK_EVERY || toCutAnew(file, entry))) {
    lookAtPicture(file, entry).catch((e) => {
      entry.loading = false;
      logOnce(`the dial's background picture: ${e.message}`);
    });
  }
  if (!entry.picture) return null;
  const framing = framingOf(file);
  const { pixels, width, height, moving } = entry.picture;
  if (moving && moving.key === framingKey(framing)) {
    // with motion off, the first picture stays
    return { ...moving.frames[moves(settings) ? moving.at : 0], width, height, ...framing, fitted: true };
  }
  return pixels ? { ...dialCut(entry.picture, framing), width, height, ...framing, fitted: true } : { ...entry.picture, ...framing };
}

/** The square of a shrunk picture that the dial shows when it is zoomed and moved so: { id, mime, data }. */
function dialCut(picture, framing) {
  const key = framingKey(framing);
  let cut = picture.cuts.get(key);
  if (!cut) {
    cut = { id: ++pictureSerial, mime: "image/png", data: pictures.dialCut(picture.pixels, pictures.seen(picture.width, picture.height, framing)).toString("base64") };
    if (picture.cuts.size >= CUTS_KEPT) picture.cuts.delete(picture.cuts.keys().next().value);
    picture.cuts.set(key, cut);
  }
  return cut;
}

/** The timer that waits for the next picture of a moving one to be due; null when none is waited for. */
let movingTimer = null;

/**
 * Moves a moving picture on to what shows at `now`; true when that is another one than before.
 * Pictures that were due while the plugin was busy are left out, so a round keeps its length;
 * after a long halt (the computer slept) it goes on from where it stood.
 */
function moveOn(moving, now) {
  if (!moving.until) {
    moving.until = now + moving.lasts[moving.at]; // just read: its first picture's time starts
    return false;
  }
  if (now < moving.until) return false;
  for (let i = 0; i < moving.frames.length && now >= moving.until; i++) {
    moving.at = (moving.at + 1) % moving.frames.length;
    moving.until += moving.lasts[moving.at];
  }
  if (now >= moving.until) moving.until = now + moving.lasts[moving.at];
  return true;
}

/**
 * The moving pictures' own clock: puts the picture that is due on each dial that shows one and
 * has motion on, and waits for the next. With no such dial it stops; the dial's regular look
 * starts it again.
 */
function playMoving() {
  clearTimeout(movingTimer);
  movingTimer = null;
  const now = Date.now();
  const moved = new Map(); // a moving picture -> did it change (two dials may show the same file)
  let next = Infinity;
  for (const [context, control] of controls) {
    if (control.action !== "dial" || !moves(control.settings)) continue;
    const moving = pictureFiles.get(pictureFile(control.settings))?.picture?.moving;
    if (!moving) continue;
    if (!moved.has(moving)) moved.set(moving, moveOn(moving, now));
    if (moved.get(moving)) renderDial(context);
    next = Math.min(next, moving.until);
  }
  if (next < Infinity) movingTimer = setTimeout(playMoving, Math.max(1, next - Date.now()));
}

/** One file is read at a time: the next waits for this. */
let pictureQueue = Promise.resolve();

/**
 * Reads a picture file on a thread of its own: { pixels } (shrunk; with { moving } for a GIF that
 * moves, cut for `framing`), { picture } (as it is) or { why }, as picture.js's load() gives
 * them. Rejects when the file can't be read (the error then has `file` set) or when there is no
 * thread to read it on.
 */
function loadPicture(file, framing) {
  const job = pictureQueue.then(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, "picture-worker.js"), { workerData: { file, framing } });
        const timer = setTimeout(() => {
          worker.terminate();
          resolve({ why: "took too long to read" });
        }, PICTURE_READ_AT_MOST);
        const end = (settle, with_) => {
          clearTimeout(timer);
          settle(with_);
        };
        worker.once("message", (m) => (m?.failed ? end(reject, Object.assign(new Error(m.failed.message), { code: m.failed.code, file: true })) : end(resolve, m)));
        worker.once("error", (e) => end(reject, e));
        worker.once("exit", () => end(reject, new Error("the picture's reader stopped"))); // after an answer this changes nothing
      }),
  );
  pictureQueue = job.catch(() => {});
  return job;
}

/** The same for a video, which ffmpeg reads: one at a time too, in its turn among the pictures. */
function loadVideo(file, reader, framing, shown) {
  const job = pictureQueue.then(() => videos.load(file, reader, framing, shown));
  pictureQueue = job.catch(() => {});
  return job;
}

/** Draw what follows as this dial's settings ask, its background picture included. */
function dress(settings) {
  draw.look(settings, pictureOf(settings));
}

/** Reads the file if it is new or has changed. The plugin goes on meanwhile: a slow disk holds nothing up. */
async function lookAtPicture(file, entry) {
  entry.loading = true;
  let [picture, why, changed, note, video, remark] = [null, "", true, "", null, ""];
  // a video's first picture shows while ffmpeg cuts its squares, which takes some seconds
  const meanwhile = (pixels) => {
    if (entry.picture) return; // what was there stays until the new one is whole
    [entry.picture, entry.why] = [{ pixels, width: pixels.width, height: pixels.height, cuts: new Map(), id: ++pictureSerial }, ""];
    for (const [context, control] of controls) if (control.action === "dial" && pictureFile(control.settings) === file) renderDial(context);
  };
  const began = Date.now();
  try {
    if (!path.isAbsolute(file)) why = "needs its full path";
    else {
      const s = await stat(file);
      if (s.mtimeMs === entry.mtime && s.size === entry.size && !toCutAnew(file, entry)) changed = false;
      else {
        // a video may be any size: only its first seconds are read, and by ffmpeg
        video = s.isFile() ? await videos.formatOf(file) : null;
        if (!s.isFile()) why = "is not a file";
        else if (!video && s.size > pictures.MAX_FILE) why = pictures.tooBig(s.size);
        else {
          let found;
          const framing = framingOf(file);
          try {
            found = video ? await loadVideo(file, video, framing, meanwhile) : await loadPicture(file, framing);
          } catch (e) {
            if (e?.file) throw e; // the file can't be read: said below
            // no thread to be had: as the file is, when it is small enough for that
            logOnce(`the dial's background picture can't be shrunk here: ${e.message}`);
            found = s.size > pictures.MAX_BYTES ? { why: pictures.tooBig(s.size, pictures.MAX_BYTES) } : pictures.read(await readFile(file));
          }
          ({ picture = null, why = "", note = "", remark = "" } = found);
          if (found.pixels) picture = { pixels: found.pixels, width: found.pixels.width, height: found.pixels.height, cuts: new Map() };
          if (found.pixels && found.moving) {
            const { frames, lasts, cut, mime = "image/png" } = found.moving;
            picture.moving = { key: framingKey(framing), lasts, at: 0, until: 0, frames: frames.map((data) => ({ id: ++pictureSerial, mime, data })) };
            note = `${video ? "a video, " : ""}moving: ${frames.length} pictures for ${lasts.reduce((sum, ms) => sum + ms, 0) / 1000} s${cut ? `, the file's first ${pictures.PLAYED / 1000} s` : ""}`;
          } else if (found.pixels && video) {
            note = `a video${note ? `; ${note}` : ""}`;
          }
        }
        [entry.mtime, entry.size] = [s.mtimeMs, s.size];
      }
    }
  } catch (e) {
    why = e?.code === "ENOENT" ? "was not found" : `cannot be read (${String(e?.code ?? "error").slice(0, 20)})`;
    [entry.mtime, entry.size] = [-1, -1];
  }
  entry.at = Date.now();
  entry.loading = false;
  if (!changed || (!picture && !entry.picture && why === entry.why)) return;
  if (picture) picture.id = ++pictureSerial;
  const said = entry.why || entry.remark;
  [entry.picture, entry.why, entry.remark] = [picture, why, remark];
  why ||= remark; // said as a file that can't be used is, though the picture shows
  // what became of it, for the debug log: now, and again when the log is switched on later
  entry.said = picture ? (picture.pixels ? `kept at ${picture.width}x${picture.height}${picture.moving || video ? `, ${note}` : ""}` : `${picture.mime} ${picture.width}x${picture.height}, as it is${note ? ` (${note})` : ""}`) : `not shown: it ${why}`;
  debug(`background picture: ${picture ? `read in ${Date.now() - began} ms, ${Math.ceil(entry.size / 1024)} KB, ` : ""}${entry.said}`);
  // pictures no dial names any more are let go: a shrunk one is a few megabytes
  for (const other of pictureFiles.keys()) {
    if (other !== file && ![...controls.values()].some((c) => c.action === "dial" && pictureFile(c.settings) === other)) pictureFiles.delete(other);
  }
  if (why && why !== said) logOnce(`the dial's background picture ${why}`);
  for (const [context, control] of controls) {
    if (control.action !== "dial" || pictureFile(control.settings) !== file) continue;
    // said on the dial too, once: a plain background with no word why would be a riddle
    if (why && why !== said) dialOverlay(context, () => draw.notice(`The picture ${why}`), 5000);
    else renderDial(context);
  }
}

let framingsTimer = null;
function saveFramings() {
  clearTimeout(framingsTimer);
  framingsTimer = null;
  try {
    writeFileSync(PICTURES_FILE, JSON.stringify(framings, null, 2));
  } catch (e) {
    logOnce(`cannot save the picture's place: ${e.message}`);
  }
}

/**
 * The dial turned while its settings say turning zooms or moves the picture. The new framing is
 * drawn at the dial's next look (DIAL_EVERY), not at every tick: each new framing is a new
 * picture to cut and to send.
 */
function adjustPicture(context, d, settings, ticks) {
  const file = pictureFile(settings);
  const entry = pictureFiles.get(file);
  if (!entry?.picture) return dialOverlay(context, () => draw.notice(file ? "No picture to adjust" : "Name a picture in the settings first"));
  entry.turned = Date.now();
  const what = settings.adjust;
  const by = Math.trunc(Number(ticks)) || 0;
  const f = { zoom: 100, x: 0, y: 0, ...framings[file] };
  if (what === "zoom") f.zoom = within(f.zoom + by * ZOOM_STEP, ZOOM_MIN, ZOOM_MAX);
  else f[what] = within(f[what] + by * MOVE_STEP, -100, 100);
  delete framings[file]; // the one set up last is kept longest
  framings[file] = f;
  for (const old of Object.keys(framings).slice(0, -PICTURES_KEPT)) delete framings[old];
  framingsTimer ??= setTimeout(saveFramings, 600); // one write for a run of turns
  d.framing = { what, until: Date.now() + 1500 };
  debug(`dial ${context}: picture ${what} -> ${f[what]}`);
}

// the clock, a notice passing, the volume ring going; a moving picture has a clock of its
// own, which is started here when there is one to play
setInterval(() => {
  if (!movingTimer) playMoving();
  for (const [context, { action }] of controls) if (action === "dial") renderDial(context);
}, DIAL_EVERY);

// ---------- HubDeck ----------

const { HUBDECK_PORT: port, HUBDECK_PLUGIN: pluginId, HUBDECK_TOKEN: token } = process.env;
const ws = new WebSocket(`ws://127.0.0.1:${port}`);

/** The pictures sent to HubDeck since the debug log last noted the memory, and their size. */
const sent = { pictures: 0, bytes: 0 };

function send(message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (message.event === "setImage") [sent.pictures, sent.bytes] = [sent.pictures + 1, sent.bytes + message.image.length];
  ws.send(JSON.stringify(message));
}

function log(message) {
  send({ event: "log", message: `timezones: ${message}` });
}

// ---------- debug log: what HubDeck sends and what the dial does with it ----------
// On while a file named `debug` or `debug.txt` is in the plugin's folder (or with TZD_DEBUG=1):
// the folder is looked at every few seconds, so making or deleting the file switches the log
// while the plugin runs, and each switch is said in HubDeck's log. Every line goes to HubDeck's
// log and to debug.log next to the pictures' framing. No texts from the settings, no names:
// only events, contexts, choices and counts.

/** The files that switch the log on: a file manager or an editor may add ".txt" to a new file's name. */
const DEBUG_NAMES = ["debug", "debug.txt"];
const DEBUG_LOOK_EVERY = 3000;
const debugAsked = () => process.env.TZD_DEBUG === "1" || DEBUG_NAMES.some((name) => existsSync(path.join(STATE_DIR, name)));
let DEBUG = debugAsked();
const DEBUG_FILE = path.join(STATE_DIR, "debug.log");
const DEBUG_FILE_MAX = 1_000_000;

function debugFile(line) {
  if (!DEBUG) return;
  try {
    let size = 0;
    try {
      size = statSync(DEBUG_FILE).size;
    } catch {
      // no file yet
    }
    if (size > DEBUG_FILE_MAX) writeFileSync(DEBUG_FILE, "");
    appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // the folder cannot be written: HubDeck's log still has the line
  }
}

function debug(message) {
  if (!DEBUG) return;
  debugFile(message);
  log(`debug: ${message}`);
}

/** The dial's settings that are choices, not texts; of the texts only whether they are filled in. */
const CHOICES = ["face", "turn", "press", "clock", "hours", "nightFrom", "nightUntil", "motion", "font", "color", "intensity", "background", "darken", "adjust", "scrollaxis", "scrollway", "scrollamount"];
const TEXTS = ["zones", "here", "picture"];
function debugSettings(settings) {
  const s = settings ?? {};
  const choices = CHOICES.filter((k) => s[k] !== undefined).map((k) => `${k}=${String(s[k]).slice(0, 20)}`);
  const texts = TEXTS.filter((k) => String(s[k] ?? "").trim()).map((k) => `${k}:set`);
  const others = Object.keys(s).filter((k) => !CHOICES.includes(k) && !TEXTS.includes(k));
  return [...choices, ...texts, ...(others.length ? [`other keys: ${others.join(",").slice(0, 80)}`] : [])].join(" ") || "none";
}

/** What a dial is doing, in one line. */
function debugDial(context, settings) {
  const d = dials.get(context);
  if (!d) return "no state yet";
  const { zones: list, unknown } = zonesOf(settings);
  return `face=${listFace(settings) ? "three" : "one"} at=${d.at} zones=${list.length} unknown=${unknown.length} moved=${d.moved} overlay=${d.overlay && d.overlay.until > Date.now() ? "yes" : "no"}`;
}

/** While the log is on, what ends the plugin is put on record. */
const crashes = ["uncaughtException", "unhandledRejection"].map((what) => [
  what,
  (e) => {
    // the plugin ends as it would without this, and HubDeck starts it again; the reason is on record
    debugFile(`${what}: ${e?.stack ?? e}`);
    console.error(e);
    process.exit(1);
  },
]);
const debugStarted = () => `version ${require("./manifest.json").version}, node ${process.version}, pid ${process.pid}`;

// How much memory and processor the plugin and HubDeck take: noted when the log starts and
// every ten minutes while it is on, so that a long run can be judged from the log alone. Only
// read: the plugin's own figures from Node, HubDeck's from /proc (it started the plugin, so it
// is the plugin's parent; where there is no /proc, only the plugin's are noted). The processor
// and the pictures sent are counted from the note before, whether the log was on all that time
// or not.
const MEMORY_EVERY = Number(process.env.TZD_MEMORY_EVERY) || 600_000;
const MB = (bytes) => `${Math.round(bytes / 1048576)} MB`;
const share = (seconds, of) => `${((100 * seconds) / Math.max(of, 0.001)).toFixed(1)}% of a core`;
const lasted = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`);
/** When the memory was last noted, and the processor time the plugin (µs) and HubDeck (s) had used by then. */
let measured = null;

/** A program by its pid, from /proc: { parent, name, now, most (bytes of memory), cpu (seconds so far) }, or null. */
function programNow(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // what follows the name, which may hold spaces
    const kb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0) * 1024;
    return { parent: Number(fields[1]), name: (/^Name:\s+(.*)$/m.exec(status)?.[1] ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 30), now: kb("VmRSS"), most: kb("VmHWM"), cpu: (Number(fields[11]) + Number(fields[12])) / 100 };
  } catch {
    return null; // it has ended, or there is no /proc here
  }
}

/** The programs HubDeck started, and those they started, but for the plugin and its own: [how many, their memory (bytes)]. */
function othersNow(hubdeck) {
  try {
    const programs = new Map();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const p = programNow(Number(name));
      if (p) programs.set(Number(name), p);
    }
    // up from a program to the one that started it, and on: is HubDeck there, and not by way of the plugin?
    const under = (pid) => {
      for (let at = pid, steps = 0; steps < 64; steps++) {
        if (at === process.pid) return false;
        const up = programs.get(at)?.parent;
        if (up === hubdeck) return true;
        if (up === undefined || up <= 1) return false;
        at = up;
      }
      return false;
    };
    let [count, bytes] = [0, 0];
    for (const [pid, p] of programs) if (pid !== hubdeck && under(pid)) [count, bytes] = [count + 1, bytes + p.now];
    return [count, bytes];
  } catch {
    return [0, 0];
  }
}

/** One line for the debug log: see above. The next is due MEMORY_EVERY after it, whenever it was made. */
let memoryTimer = null;
function memoryNote() {
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(memoryNote, MEMORY_EVERY);
  if (!DEBUG) return;
  const now = Date.now();
  const mine = process.memoryUsage();
  const cpu = process.cpuUsage();
  const used = cpu.user + cpu.system;
  const since = measured ? (now - measured.at) / 1000 : process.uptime();
  const parts = [`plugin ${MB(mine.rss)} (most ${MB(process.resourceUsage().maxRSS * 1024)}; heap ${MB(mine.heapUsed)}), ${share((used - (measured?.cpu ?? 0)) / 1e6, since)}`];
  const hubdeck = programNow(process.ppid);
  if (hubdeck) {
    parts.push(`HubDeck (${hubdeck.name}, pid ${process.ppid}) ${MB(hubdeck.now)} (most ${MB(hubdeck.most)})${measured?.hubdeck === undefined ? "" : `, ${share(hubdeck.cpu - measured.hubdeck, since)}`}`);
    const [count, bytes] = othersNow(process.ppid);
    parts.push(`other programs it started: ${count}, ${MB(bytes)}`);
  }
  const playing = [...controls.values()].some((c) => c.action === "dial" && moves(c.settings) && pictureFiles.get(pictureFile(c.settings))?.picture?.moving);
  parts.push(`${measured ? `in the last ${lasted(since)}` : "since the plugin started"}: ${sent.pictures} pictures sent (${MB(sent.bytes)})`, `a moving picture ${playing ? "is" : "is not"} playing`, `the plugin has run for ${lasted(process.uptime())}`);
  measured = { at: now, cpu: used, hubdeck: hubdeck?.cpu };
  [sent.pictures, sent.bytes] = [0, 0];
  debug(`memory: ${parts.join("; ")}`);
}
if (DEBUG) for (const [what, record] of crashes) process.on(what, record);
// the debug file made or deleted while the plugin runs
setInterval(() => {
  const asked = debugAsked();
  if (asked === DEBUG) return;
  if (asked) {
    DEBUG = true;
    for (const [what, record] of crashes) process.on(what, record);
    debug(`debug log switched on: ${debugStarted()}; it is written to debug.log in the plugin's folder`);
    // what was read before the log was on
    for (const entry of pictureFiles.values()) if (entry.said) debug(`background picture, read earlier: ${entry.said}`);
    memoryNote();
  } else {
    debug("debug log switched off");
    DEBUG = false;
    for (const [what, record] of crashes) process.off(what, record);
  }
}, DEBUG_LOOK_EVERY);

const logged = new Set();
/** Logs a problem the first time it happens, not on every refresh. */
function logOnce(message) {
  if (logged.has(message)) return;
  if (logged.size >= 200) logged.clear(); // not a list that grows for ever
  logged.add(message);
  log(message);
}

ws.onopen = () => {
  send({ event: "register", plugin: pluginId, token });
  debug(`started: ${debugStarted()}; the debug log is on, written to debug.log in the plugin's folder`);
  memoryNote();
};

/** Dials whose press came as a keyDown and whose keyUp is still to come. */
const dialDown = new Set();

ws.onmessage = ({ data }) => {
  let m;
  try {
    m = JSON.parse(data);
  } catch {
    return; // not a message
  }
  if (DEBUG && m?.event !== "state") {
    const extra = [m?.ticks !== undefined ? `ticks=${m.ticks}` : "", m?.event === "error" ? `message=${String(m.message).slice(0, 200)}` : "", m?.action === "dial" ? `settings: ${debugSettings(m.settings)}` : ""].filter(Boolean).join(" ");
    debug(`received ${m?.event} action=${m?.action} context=${m?.context}${extra ? ` ${extra}` : ""}`);
  }
  if (m?.action !== undefined && m.action !== "dial") return; // the dial is all this plugin has
  switch (m?.event) {
    case "willAppear":
      controls.set(m.context, { action: m.action, settings: m.settings ?? {} });
      dialShown.delete(m.context);
      if (DEBUG && dials.has(m.context)) debug(`dial ${m.context}: willAppear forgets its state (was: ${debugDial(m.context, m.settings)})`);
      dials.delete(m.context); // settings changed: start from the time here
      startWhereLeft(m.context, m.settings); // but where it was left, when the plugin has just started
      renderDial(m.context);
      zonesNoted(m.context, m.settings);
      break;
    case "willDisappear":
      controls.delete(m.context);
      dialDown.delete(m.context);
      dialShown.delete(m.context);
      break;
    case "keyDown": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      dialDown.add(m.context);
      dialPress(m.context, control);
      break;
    }
    case "keyUp": {
      // the release of a press that was done at its keyDown
      if (dialDown.delete(m.context)) break;
      // A keyUp with no keyDown before it: HubDeck (0.2.5) sends a press this way when the control
      // also has a hold or a double press bound. It is the press, every time: quick presses in
      // a row all count (leaving out a close second one made them count now and then).
      debug(`dial ${m.context}: keyUp without keyDown: taken as the press`);
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      dialPress(m.context, control);
      break;
    }
    case "dialRotate": {
      const control = { action: m.action, settings: m.settings ?? {} };
      controls.set(m.context, control);
      dialTurn(m.context, control, m.ticks);
      break;
    }
    case "error":
      console.error(m.message);
      break;
  }
};

// HubDeck closed the connection: quit, it starts the plugin again next time
ws.onclose = () => {
  if (framingsTimer) saveFramings();
  if (dialsTimer) saveDials();
  process.exit(0);
};
