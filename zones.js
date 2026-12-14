// The time zones of the dial: the names typed in its settings (IANA names, as Europe/Warsaw or
// Asia/Tokyo), and what the clock reads in one of them. All from Node's built-in Intl, which
// knows every zone's daylight-saving changes; no packages. Pure functions: data in, data out.

"use strict";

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

/**
 * The zones typed in the settings, one a line or with commas between them:
 * { zones: [{ name, label }], unknown: [what was typed] }. A zone typed twice counts once. A
 * name is taken in any letter case, and written as Intl writes it when that is the same name.
 */
function parse(text) {
  const zones = [];
  const unknown = [];
  for (const typed of String(text ?? "").split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const found = canonical(typed);
    if (!found) {
      if (!unknown.includes(typed)) unknown.push(typed);
      continue;
    }
    // Intl may answer with another name for the same zone (Asia/Calcutta for Asia/Kolkata): the one typed stays
    const name = found.toLowerCase() === typed.toLowerCase() ? found : typed;
    if (zones.length < MOST && !zones.some((z) => z.name.toLowerCase() === name.toLowerCase())) zones.push({ name, label: labelOf(name) });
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

/**
 * What the clock reads at `instant` (a Date) in `zone` (an IANA name; null: the computer's own
 * zone): { time, date, days }. `days`: how many days the date there is ahead of the computer's
 * own (+1, 0, -1; +2 or -2 between the two ends of the date line). `hour12`: true, false, or
 * undefined for as the system has it.
 */
function at(instant, zone = null, { hour12 } = {}) {
  return {
    time: format(zone, "time", hour12).format(instant),
    date: format(zone, "date").format(instant),
    days: zone ? dayOf(instant, zone) - dayOf(instant, null) : 0,
  };
}

/** "+1", "-1", or "" for the same day. */
const ahead = (days) => (days > 0 ? `+${days}` : days < 0 ? `-${-days}` : "");

module.exports = { parse, at, ahead, labelOf, MOST };
