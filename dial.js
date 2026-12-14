// Drawing the round dial screen (240 x 240): the clock in one zone, the list of three zones, a
// notice, the picture while it is set up, and a value ring while the volume is turned. Pure
// functions: data in, an SVG data URI out.
// The faces can have a picture behind them: it goes into the SVG as a file (HubDeck's renderer,
// resvg, draws a picture held inside a plugin's SVG), either the square the dial shows, cut out
// by the plugin, or a whole file as it is, which HubDeck then fits.
//
// HubDeck draws a plugin's picture with its own font, IBM Plex Sans SemiBold, unless the picture
// names another the computer has. metrics.js has the letter widths of the fonts the dial offers,
// so text is fitted to the round screen by measuring, not by guessing.

"use strict";

const metrics = require("./metrics.js");

const SIZE = 240;
const C = SIZE / 2;
/**
 * The fonts the dial offers: HubDeck's own and the ones a Linux desktop has from the start (Fedora
 * and most others ship Noto and Liberation). Each is a list: the first one the computer has is
 * drawn, and HubDeck's own, which is always there, ends it. After a Liberation font comes the
 * font with the same letter widths that other systems have in its place.
 */
const FAMILIES = {
  plex: "IBM Plex Sans",
  "noto-sans": "Noto Sans, IBM Plex Sans",
  "liberation-sans": "Liberation Sans, Arimo, IBM Plex Sans",
  "noto-serif": "Noto Serif, IBM Plex Sans",
  "liberation-serif": "Liberation Serif, Tinos, IBM Plex Sans",
  "noto-mono": "Noto Sans Mono, IBM Plex Sans",
  "liberation-mono": "Liberation Mono, Cousine, IBM Plex Sans",
};
let font = "plex";

/** Draw what follows in this font (a key of FAMILIES; HubDeck's own for anything else). */
function use(key) {
  font = Object.hasOwn(FAMILIES, key) ? key : "plex";
}

const width = (s, px) => metrics.width(s, px, font);

/** How strong the dial's colour is, from the lightest to the darkest. */
const INTENSITIES = ["pastel", "light", "vivid", "bold", "deep"];
/** The colours the dial offers for its ring, badge and highlights, each at every intensity. */
const COLORS = {
  purple: ["#c4b5fd", "#a78bfa", "#8b5cf6", "#7c3aed", "#6d28d9"],
  blue: ["#93c5fd", "#60a5fa", "#3b82f6", "#2563eb", "#1d4ed8"],
  teal: ["#5eead4", "#2dd4bf", "#14b8a6", "#0d9488", "#0f766e"],
  green: ["#86efac", "#34d399", "#10b981", "#059669", "#047857"],
  amber: ["#fcd34d", "#fbbf24", "#f59e0b", "#d97706", "#b45309"],
  orange: ["#fdba74", "#fb923c", "#ff6a00", "#ea580c", "#c2410c"],
  red: ["#fca5a5", "#f87171", "#ef4444", "#dc2626", "#b91c1c"],
  pink: ["#f9a8d4", "#f472b6", "#ec4899", "#db2777", "#be185d"],
  white: ["#f2f0f7", "#f2f0f7", "#f2f0f7", "#f2f0f7", "#f2f0f7"],
};
/**
 * The backgrounds the dial offers, all dark so the light text reads on each: the gradient's top
 * and bottom, an empty ring's track and its fainter kind, and the quieter text.
 */
const BACKGROUNDS = {
  purple: { top: "#1d1a2b", bottom: "#0d0b13", track: "#3a3646", faint: "#2a2735", muted: "#a8a4b5" },
  black: { top: "#0a0a0a", bottom: "#000000", track: "#333333", faint: "#222222", muted: "#a3a3a3" },
  graphite: { top: "#26272b", bottom: "#121316", track: "#43454c", faint: "#303238", muted: "#a9abb3" },
  navy: { top: "#14213d", bottom: "#0a1020", track: "#2f3d5c", faint: "#212c47", muted: "#a3aec4" },
  forest: { top: "#12291f", bottom: "#08130e", track: "#2f4a3d", faint: "#20352b", muted: "#a3b8ad" },
  wine: { top: "#2b1420", bottom: "#140a10", track: "#4a2f3b", faint: "#36202b", muted: "#bba6b0" },
};
const INK = "#14121a";
// the dial's colour, the letters on a badge of that colour, and the colour for small words
let [ACCENT, ACCENT_ON, ACCENT_WORDS] = [COLORS.purple[0], INK, COLORS.purple[0]];
let { top: BG_TOP, bottom: BG_BOTTOM, track: TRACK, faint: TRACK_FAINT, muted: MUTED } = BACKGROUNDS.purple;
/** How much the background picture is darkened (0 to 1), so the face's words read on it. */
const DARKEN = { none: 0, light: 0.3, medium: 0.5, strong: 0.7 };
// the picture behind the faces, if any ({ id, mime, data, width, height, fitted, zoom,
// x, y }), and how much it is darkened
let PICTURE = null;
let DARK = DARKEN.medium;

/** How bright a colour ("#rrggbb") is, 0 to 1, and how far apart two are, 1 to 21 (as WCAG counts). */
function brightness(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [light, dark] = [brightness(a), brightness(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * Draw what follows as this dial's settings ask: its font, colour, intensity and background.
 * Anything unknown is the dial's own look. `picture`: the file picked as the background, as
 * picture.js read it, with how it was zoomed and moved.
 */
function look(settings, picture = null) {
  use(settings?.font);
  PICTURE = picture;
  DARK = Object.hasOwn(DARKEN, settings?.darken) ? DARKEN[settings.darken] : DARKEN.medium;
  const tones = Object.hasOwn(COLORS, settings?.color) ? COLORS[settings.color] : COLORS.purple;
  const level = Math.max(0, INTENSITIES.indexOf(settings?.intensity));
  ({ top: BG_TOP, bottom: BG_BOTTOM, track: TRACK, faint: TRACK_FAINT, muted: MUTED } = Object.hasOwn(BACKGROUNDS, settings?.background) ? BACKGROUNDS[settings.background] : BACKGROUNDS.purple);
  ACCENT = tones[level];
  // white letters on a badge too dark for the dark ones
  ACCENT_ON = contrast(ACCENT, "#ffffff") > contrast(ACCENT, INK) ? "#ffffff" : INK;
  // small words in a colour too dim to read on this background take the nearest lighter one
  ACCENT_WORDS = tones.slice(0, level + 1).findLast((tone) => contrast(tone, BG_TOP) >= 4.5) ?? tones[0];
}
const FG = "#f2f0f7";

// ---------- text ----------

/** Text as XML can carry it: whole characters only, no control characters, single spaces. */
function clean(s) {
  return String(s ?? "")
    .toWellFormed()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f￾￿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const esc = (s) => clean(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/** Width of the round screen for a line with its baseline at y, less a margin on each side. */
function room(y, px, margin = 12) {
  const half = (at) => Math.sqrt(Math.max(0, C * C - (at - C) ** 2));
  // the narrower of the line's top and bottom edge
  return Math.max(0, 2 * Math.min(half(y - px * 0.74), half(y + px * 0.22)) - 2 * margin);
}

/** s cut with "…" to at most max wide at size px. */
function cut(s, px, max) {
  s = clean(s);
  if (width(s, px) <= max) return s;
  const letters = [...s];
  while (letters.length > 1 && width(letters.join("").trimEnd() + "…", px) > max) letters.pop();
  return letters.join("").trimEnd() + "…";
}

function text(x, y, px, color, s, { anchor = "middle", opacity } = {}) {
  const more = opacity === undefined ? "" : ` opacity="${opacity}"`;
  return `<text x="${x}" y="${y}" font-family="${FAMILIES[font]}" font-weight="600" font-size="${px}" fill="${color}" text-anchor="${anchor}"${more}>${esc(s)}</text>`;
}

/** One centred line: made smaller down to min to fit the screen at its height, then cut. */
function line(y, px, color, s, { min = px, margin = 12, max } = {}) {
  s = clean(s);
  if (!s) return "";
  const wide = (size) => Math.min(max ?? Infinity, room(y, size, margin));
  let size = px;
  const w = width(s, px);
  if (w > wide(px)) size = Math.max(min, Math.floor((px * wide(px)) / w));
  return text(C, y, size, color, cut(s, size, wide(size)));
}

/** s broken into at most `rows` lines from y down, each as wide as the screen is there. */
function wrap(s, y, px, rows, step = Math.round(px * 1.25), margin = 14) {
  const words = clean(s).split(" ").filter(Boolean);
  const out = [];
  for (let r = 0; r < rows && words.length; r++) {
    const ly = y + r * step;
    const max = room(ly, px, margin);
    let row = "";
    while (words.length && width(row ? `${row} ${words[0]}` : words[0], px) <= max) row += (row ? " " : "") + words.shift();
    if (!row) row = words.shift(); // one word wider than the line: cut below
    if (r === rows - 1 && words.length) row += " " + words.splice(0).join(" ");
    out.push({ y: ly, text: cut(row, px, max) });
  }
  return out;
}

function paragraph(s, y, px, color, rows, step, margin) {
  return wrap(s, y, px, rows, step, margin).map((l) => text(C, l.y, px, color, l.text)).join("");
}

// ---------- shapes ----------

const dataUri = (doc) => "data:image/svg+xml;base64," + Buffer.from(doc).toString("base64");
/** The last few faces drawn over a picture: the same face again is not put together again. */
const DRAWN = new Map();

/** `behind`: the background picture ([its markup, a short stand-in for it]), over the background. */
function svg(body, background, behind = null) {
  const bg = background ?? `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BG_TOP}"/><stop offset="1" stop-color="${BG_BOTTOM}"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>`;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${bg}`;
  if (!behind) return dataUri(`${open}${body}</svg>`);
  // the picture is most of the document: the face is told apart without it
  const key = `${open}${behind[1]}${body}`;
  let uri = DRAWN.get(key);
  if (!uri) {
    uri = dataUri(`${open}${behind[0]}${body}</svg>`);
    if (DRAWN.size >= 4) DRAWN.delete(DRAWN.keys().next().value);
    DRAWN.set(key, uri);
  }
  return uri;
}

/**
 * Where a picture sits to fill the round screen: `zoom` 1 just fills it (the longer side is cut),
 * up to 4; `x` and `y` (-100..100) move it within the room it has, 0 is the middle, 100 as far
 * right or down as it goes. roomX and roomY: how far it can move in all, in pixels.
 */
function frame({ width, height, zoom = 1, x = 0, y = 0 }) {
  const scale = Math.max(SIZE / width, SIZE / height) * Math.min(4, Math.max(1, zoom));
  const [w, h] = [width * scale, height * scale];
  const [roomX, roomY] = [w - SIZE, h - SIZE];
  const share = (v) => Math.min(100, Math.max(-100, v)) / 100;
  return { x: (-roomX / 2) * (1 - share(x)), y: (-roomY / 2) * (1 - share(y)), width: w, height: h, roomX, roomY };
}

/** The background picture for svg(), darkened by `dark` (0..1); null when the dial has none. */
function backdrop(dark = DARK) {
  if (!PICTURE) return null;
  const f = frame(PICTURE);
  // `fitted`: the file is already the square the dial shows, cut out of a picture of that width and height
  const at = PICTURE.fitted ? `x="0" y="0" width="${SIZE}" height="${SIZE}"` : `x="${f.x.toFixed(2)}" y="${f.y.toFixed(2)}" width="${f.width.toFixed(2)}" height="${f.height.toFixed(2)}"`;
  const tint = dark > 0 ? `<rect width="${SIZE}" height="${SIZE}" fill="#000000" opacity="${dark}"/>` : "";
  return [`<image href="data:${PICTURE.mime};base64,${PICTURE.data}" ${at} preserveAspectRatio="none"/>${tint}`, `<image data-picture="${PICTURE.id}" ${at}/>${tint}`];
}

/** The quieter words: lighter over a picture, which is never as dark as the plain backgrounds. */
const quiet = () => (PICTURE ? "#dcd8e6" : MUTED);

/** "+1" at the top of the clock when the date in its zone is another than here. */
function badge(label) {
  if (!label) return "";
  const w = Math.round(width(label, 14)) + 22;
  return `<rect x="${C - w / 2}" y="16" width="${w}" height="24" rx="12" fill="${ACCENT}"/>` + text(C, 33, 14, ACCENT_ON, label);
}

/** A ring around the edge, filled to v (0..1). */
function ring(v, { color = ACCENT, r = 104, wide = 10, track = TRACK } = {}) {
  v = Math.min(1, Math.max(0, v));
  let out = track ? `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${track}" stroke-width="${wide}"/>` : "";
  if (v >= 0.999) return out + `<circle cx="${C}" cy="${C}" r="${r}" fill="none" stroke="${color}" stroke-width="${wide}"/>`;
  if (v > 0.001) {
    const a = (v * 360 - 90) * (Math.PI / 180);
    const [ex, ey] = [C + r * Math.cos(a), C + r * Math.sin(a)];
    out += `<path d="M${C} ${C - r} A${r} ${r} 0 ${v > 0.5 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}" fill="none" stroke="${color}" stroke-width="${wide}" stroke-linecap="round"/>`;
  }
  return out;
}

/** A crescent moon, `r` high from its middle, opening to the right: night in a zone. */
function moon(cx, cy, r, color) {
  const [top, bottom, R] = [(cy - r).toFixed(2), (cy + r).toFixed(2), (r * 1.8).toFixed(2)];
  return `<path class="moon" d="M${cx.toFixed(2)} ${top} A${r} ${r} 0 0 0 ${cx.toFixed(2)} ${bottom} A${R} ${R} 0 0 1 ${cx.toFixed(2)} ${top} Z" fill="${color}"/>`;
}

/** One centred line, as line() draws it, with a moon before it when `night`. */
function nightLine(y, px, color, s, night, { min = px, margin = 12 } = {}) {
  if (!night) return line(y, px, color, s, { min, margin });
  s = clean(s);
  const r = Math.round(px * 0.5);
  const gap = Math.round(px * 0.35);
  const w = s ? width(s, px) : 0;
  const all = 2 * r + (s ? gap + w : 0);
  // too long with a moon: the words alone, as without one
  if (all > room(y, px, margin)) return line(y, px, color, s, { min, margin });
  const left = C - all / 2;
  return moon(left + r, y - px * 0.36, r, color) + (s ? text(left + 2 * r + gap, y, px, color, s, { anchor: "start" }) : "");
}

// ---------- the clock ----------

/**
 * The clock: `time` and `date` as they read (zones.js), `second` of the minute for the thin ring
 * (left out: no ring, and the picture changes once a minute). In a zone: `label`, its city or
 * the name typed for it, over the time, `ahead` ("+1", "-1") when the date there is another than
 * here, and `hours` ("+8 h", or "UTC+9") under the date, with a moon before it when it is
 * `night` there. The time here can have a `label` too.
 */
function clock({ time, date, second, label = "", ahead = "", hours = "", night = false }) {
  const edge = second === undefined ? "" : ring(second / 60, { r: 113, wide: 4, track: TRACK_FAINT });
  const where = label ? line(78, 17, PICTURE ? FG : ACCENT_WORDS, label, { min: 12, margin: 20 }) : "";
  return svg(edge + badge(ahead) + where + line(140, 66, FG, time, { min: 40, margin: 22 }) + line(174, 17, quiet(), date, { min: 13, margin: 24 }) + nightLine(198, 15, quiet(), hours, night, { min: 12, margin: 24 }), undefined, backdrop());
}

/**
 * Up to three zones at once, a quiet list as HubDeck's weather lists its three days:
 * rows of { time, label, hours, ahead }, each the time with its city, the hours and the day under
 * it ("Tokyo · +8 h · +1 day"), with a moon before it when it is `night` there. `moved`: how far
 * the clocks were moved from now ("+2:30 h"), in a badge at the top.
 */
function list(rows, moved = "") {
  rows = rows.slice(0, 3);
  const top = 126 - (rows.length - 1) * 26;
  let body = badge(moved);
  rows.forEach(({ time, label, hours, ahead, night }, i) => {
    const y = top + i * 52;
    body += line(y, 28, FG, time, { min: 18, margin: 14 });
    body += nightLine(y + 18, 13, quiet(), [label, hours, ahead && `${ahead} ${Math.abs(Number(ahead)) === 1 ? "day" : "days"}`].filter(Boolean).join(" · "), night, { min: 11, margin: 14 });
  });
  return svg(body, undefined, backdrop());
}

// ---------- the picture being set up, the volume, a notice ----------

/**
 * While the background picture is zoomed or moved with the dial: the picture as it sits now,
 * not darkened, and what was changed (`what`: "zoom", "x" or "y").
 */
function framing(what) {
  if (!PICTURE) return notice("No picture");
  const f = frame(PICTURE);
  let caption = `Zoom ${Math.round(PICTURE.zoom * 100)}%`;
  if (what !== "zoom") {
    const [room, at, less, more] = what === "x" ? [f.roomX, PICTURE.x, "Left", "Right"] : [f.roomY, PICTURE.y, "Up", "Down"];
    // a picture that just fills the screen that way has nowhere to go
    caption = room < 1 ? "Zoom in to move" : at === 0 ? "Middle" : `${at < 0 ? less : more} ${Math.abs(at)}`;
  }
  const w = Math.round(width(caption, 15)) + 28;
  return svg(`<rect x="${C - w / 2}" y="177" width="${w}" height="28" rx="14" fill="#000000" opacity="0.7"/>` + text(C, 196, 15, FG, caption), undefined, backdrop(0));
}

/** While something is turned: a ring with the value and what it is. `muted`: a crossed speaker. */
function value(v, caption, { muted = false } = {}) {
  const n = Math.round(Math.min(1, Math.max(0, v)) * 100);
  const middle = muted
    ? `<g transform="translate(${C - 30} ${C - 44}) scale(2.5)" fill="none" stroke="${FG}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M22 9l-6 6"/><path d="M16 9l6 6"/></g>`
    : text(C, C + 22, 64, FG, String(n));
  return svg(ring(muted ? 0 : v, { wide: 12 }) + middle + line(C + 62, 18, MUTED, caption, { min: 13, margin: 20 }));
}

/** A short message in the middle, e.g. "Nothing to play"; `title` over it in bigger letters. */
function notice(s, title = "") {
  if (title) return svg(line(108, 17, MUTED, title) + line(142, 26, FG, s, { min: 16, margin: 16 }));
  const rows = wrap(s, C - 18, 19, 3, 25, 22); // about where it will be, to count the lines
  const y = C + 7 - ((rows.length - 1) * 25) / 2;
  return svg(paragraph(s, y, 19, FG, 3, 25, 22));
}

module.exports = { use, look, FAMILIES, COLORS, INTENSITIES, BACKGROUNDS, DARKEN, frame, framing, clock, list, value, notice, clean, cut, room };
