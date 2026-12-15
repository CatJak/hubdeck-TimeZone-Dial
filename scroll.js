// Scrolling the window under the mouse when the dial turns, on Linux. Node can't make a uinput device, so
// scroll.py (Python 3, standard library only) does it: started on the first turn that scrolls,
// kept running, sent one line per turn, and ended with the plugin (its input closes, and it is
// stopped on exit too). Started with no shell, in Python's isolated mode.

"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");

const PYTHON = "python3";
/** How long the helper may take to say it is ready (ms). */
const READY_WITHIN = 5_000;
/** After it failed, turns within this long say so without starting it again (ms). */
const RETRY_AFTER = 10_000;

let helper = null; // { child, ready: Promise }
let failed = null; // { at, reason }

function start() {
  const child = spawn(PYTHON, ["-I", path.join(__dirname, "scroll.py")], { stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  child.stderr.on("data", (b) => (said = (said + b).slice(-400)));
  child.stdin.on("error", () => {}); // a helper that died: handled by its exit
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("scroll.py did not start in time")), READY_WITHIN);
    child.stdout.on("data", (b) => {
      if (String(b).includes("ready")) clearTimeout(timer), resolve();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === "ENOENT" ? "python3 is not installed" : e.message));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (helper?.child === child) helper = null;
      reject(new Error(said.trim() || `scroll.py ended (${code})`));
    });
  });
  ready.catch(() => {});
  return { child, ready };
}

/**
 * Scrolls `clicks` wheel clicks: positive is up (vertical) or right (horizontal), as HubDeck's
 * own Scroll turns clockwise. Rejects with why it can't.
 */
async function scroll(clicks, horizontal) {
  if (!clicks) return;
  if (failed && Date.now() - failed.at < RETRY_AFTER) throw new Error(failed.reason);
  helper ??= start();
  const { child, ready } = helper;
  try {
    await ready;
  } catch (e) {
    if (helper?.child === child) helper = null;
    child.kill();
    failed = { at: Date.now(), reason: e.message };
    throw e;
  }
  failed = null;
  child.stdin.write(`${horizontal ? "h" : "v"} ${Math.round(clicks)}\n`);
}

function stop() {
  helper?.child.kill();
  helper = null;
}

module.exports = { scroll, stop, PYTHON };
