// The time zones of the dial: what is typed in its settings (an IANA name, as Europe/Warsaw, or
// a city, as Tokyo, each with a name of your own if you like), and what the clock reads in one of
// them. All from Node's built-in Intl, which knows every zone's daylight-saving changes; no
// packages. Pure functions: data in, data out.

"use strict";

const CITIES = require("./cities.js");

/** The most zones a dial takes: more than anyone turns through. */
const MOST = 50;

/** name -> the zone as Intl knows it, or null: not a zone. */
const known = new Map();

function canonical(name) {
  if (!known.has(name)) {
    let found = null;
    try {
      found = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone;
    } catch {
      // no such zone
    }
    if (known.size >= 500) known.clear(); // not a list that grows for ever
    known.set(name, found);
  }
  return known.get(name);
}

/** What the dial calls a zone: its city, "New York" for America/New_York. */
function labelOf(name) {
  return name.slice(name.lastIndexOf("/") + 1).replace(/_/g, " ");
}

/** A city's name as it is looked up: no accents, no letter case, no dots, one space for "_" and "-". */
const keyOf = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\./g, "").replace(/[\s_-]+/g, " ").trim();

/** city -> { name, label }: the cities in Node's own list of zones, then the table's. Made once. */
let cities = null;

function city(typed) {
  if (!cities) {
    cities = new Map();
    for (const name of Intl.supportedValuesOf("timeZone")) {
      if (name.includes("/")) cities.set(keyOf(labelOf(name)), { name, label: labelOf(name) });
    }
    for (const [label, name] of Object.entries(CITIES)) if (canonical(name)) cities.set(keyOf(label), { name, label });
  }
  return cities.get(keyOf(typed)) ?? null;
}

/**
 * The zones typed in the settings, one a line or with commas between them:
 * { zones: [{ name, label }], unknown: [what was typed] }. Each is a zone's IANA name or a city,
 * and after an "=" the name the dial shows for it ("Asia/Tokyo = Office"). A name is taken in any
 * letter case, and written as Intl writes it when that is the same name; a city also with no
 * accents. The same zone under the same name counts once.
 */
function parse(text) {
  const zones = [];
  const unknown = [];
  for (const entry of String(text ?? "").split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const at = entry.indexOf("=");
    const typed = (at < 0 ? entry : entry.slice(0, at)).trim();
    const own = at < 0 ? "" : entry.slice(at + 1).trim();
    let zone = null;
    const found = typed ? canonical(typed) : null;
    // Intl may answer with another name for the same zone (Asia/Calcutta for Asia/Kolkata): the one typed stays
    if (found) zone = { name: found.toLowerCase() === typed.toLowerCase() ? found : typed };
    else if (typed) zone = city(typed);
    if (!zone) {
      const said = typed || entry;
      if (!unknown.includes(said)) unknown.push(said);
      continue;
    }
    const label = own || zone.label || labelOf(zone.name);
    const same = (z) => z.name.toLowerCase() === zone.name.toLowerCase() && z.label === label;
    if (zones.length < MOST && !zones.some(same)) zones.push({ name: zone.name, label });
  }
  return { zones, unknown };
}

/** "zone|kind|hour12" -> an Intl.DateTimeFormat: making one costs far more than using it. */
const formats = new Map();

function format(zone, kind, hour12) {
  const key = `${zone ?? ""}|${kind}|${hour12}`;
  let f = formats.get(key);
  if (!f) {
    const timeZone = zone ?? undefined; // none: the computer's own
    if (kind === "time") f = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit", hour12, timeZone });
    else if (kind === "date") f = new Intl.DateTimeFormat([], { weekday: "long", day: "numeric", month: "short", timeZone });
    else if (kind === "hour") f = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", numberingSystem: "latn", timeZone });
    else if (kind === "offset") f = new Intl.DateTimeFormat("en-US", { timeZoneName: "longOffset", timeZone });
    else f = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric", calendar: "gregory", numberingSystem: "latn", timeZone });
    if (formats.size >= 200) formats.clear();
    formats.set(key, f);
  }
  return f;
}

/** The day it is in a zone at `instant`, as a count of days: only good for telling two apart. */
function dayOf(instant, zone) {
  const parts = Object.fromEntries(format(zone, "day").formatToParts(instant).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86_400_000;
}

/** How many minutes a zone is ahead of UTC at `instant`: "GMT+05:45" is 345, "GMT" 0. */
function offsetOf(instant, zone) {
  const m = format(zone, "offset").formatToParts(instant).find((p) => p.type === "timeZoneName")?.value.match(/([+-])(\d\d):(\d\d)/);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

/**
 * What the clock reads at `instant` (a Date) in `zone` (an IANA name; null: the computer's own
 * zone): { time, date, days, apart, offset, hour }. `days`: how many days the date there is ahead of the
 * computer's own (+1, 0, -1; +2 or -2 between the two ends of the date line). `apart`: how many
 * minutes the clock there is ahead of the computer's own (-300: five hours behind). `offset`: how
 * many minutes it is ahead of UTC. `hour`: the hour there, 0 to 23. `hour12`: true, false, or
 * undefined for as the system has it.
 */
function at(instant, zone = null, { hour12 } = {}) {
  return {
    time: format(zone, "time", hour12).format(instant),
    date: format(zone, "date").format(instant),
    days: zone ? dayOf(instant, zone) - dayOf(instant, null) : 0,
    apart: zone ? offsetOf(instant, zone) - offsetOf(instant, null) : 0,
    offset: offsetOf(instant, zone),
    hour: Number(format(zone, "hour").format(instant)) % 24,
  };
}

/** "+1", "-1", or "" for the same day. */
const ahead = (days) => (days > 0 ? `+${days}` : days < 0 ? `-${-days}` : "");

/** "+8 h", "-5 h", "+4:45 h", "-9:30 h", or "" for the same time as here, from minutes apart. */
function hours(apart) {
  if (!apart) return "";
  const n = Math.abs(apart);
  const m = n % 60;
  return `${apart > 0 ? "+" : "-"}${Math.floor(n / 60)}${m ? `:${String(m).padStart(2, "0")}` : ""} h`;
}

/** "UTC+9", "UTC-3:30", "UTC+5:45", or "UTC", from minutes ahead of UTC. */
const utc = (offset) => (offset ? `UTC${hours(offset).slice(0, -2)}` : "UTC");

/**
 * Whether `hour` (0 to 23) is in the night that starts at the hour `from` and ends at the hour
 * `until`: 22 and 7 is 22:00 to 6:59. A night that starts and ends at the same hour is none.
 */
function night(hour, from, until) {
  if (![hour, from, until].every(Number.isInteger) || from === until) return false;
  return from > until ? hour >= from || hour < until : hour >= from && hour < until;
}

module.exports = { parse, at, ahead, hours, utc, night, labelOf, MOST };
