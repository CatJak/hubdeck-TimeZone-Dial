// The computer's volume and its player's play/pause, for the three-zone face. HubDeck gives a
// plugin no way to ask for its own volume or media actions, so the plugin runs what the system
// has for it, with no shell and nothing typed in the settings in any command:
//   Linux:   wpctl (PipeWire) for the volume; busctl for the player (MPRIS on the session bus).
//   macOS:   osascript, with the lines HubDeck itself runs there: the output volume, and
//            play/pause for Spotify or Music.
//   Windows: PowerShell pressing the keyboard's volume and play/pause keys; the level is not
//            read back, Windows shows its own.
// `on(platform, run)` gives the three jobs for a system; the bench hands it a pretend `run`.

"use strict";

const { execFile } = require("node:child_process");

function run(program, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

/** A volume step of the dial: 2 % a tick, as the keyboard's volume keys on Windows. */
const STEP = 2;

function linux(run) {
  const SINK = "@DEFAULT_AUDIO_SINK@";
  const bus = (...args) => run("busctl", ["--user", "--json=short", ...args]);
  return {
    turnVolume: (ticks) => run("wpctl", ["set-volume", "-l", "1.0", SINK, `${Math.abs(ticks) * STEP}%${ticks > 0 ? "+" : "-"}`]),
    async volumeNow() {
      const out = await run("wpctl", ["get-volume", SINK]);
      return { level: Number(out.match(/([\d.]+)/)?.[1] ?? 0), muted: /MUTED/.test(out) };
    },
    /** The player that plays, else the first one. */
    async playPause() {
      const list = await bus("call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames").catch(() => "");
      const names = list ? JSON.parse(list).data[0] : [];
      const players = names.filter((n) => n.startsWith("org.mpris.MediaPlayer2."));
      if (!players.length) return false;
      let chosen = players[0];
      for (const name of players) {
        const out = await bus("get-property", name, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlaybackStatus").catch(() => "");
        if (out.includes('"Playing"')) {
          chosen = name;
          break;
        }
      }
      await run("busctl", ["--user", "call", chosen, "/org/mpris/MediaPlayer2", "org.mpris.MediaPlayer2.Player", "PlayPause"]);
      return true;
    },
  };
}

function mac(run) {
  const script = async (line) => (await run("/usr/bin/osascript", ["-e", line])).trim();
  const level = async () => {
    const v = Number(await script("output volume of (get volume settings)"));
    if (!Number.isFinite(v)) throw new Error("this sound output has no volume to set"); // HDMI and the like: "missing value"
    return v;
  };
  /** The players asked, in order, as HubDeck asks them; one that is not running is not started by the question. */
  const PLAYERS = ["Spotify", "Music"];
  return {
    async turnVolume(ticks) {
      const next = Math.min(100, Math.max(0, (await level()) + ticks * STEP));
      await script(`set volume output volume ${Math.round(next)}`);
    },
    volumeNow: async () => ({ level: (await level()) / 100, muted: (await script("output muted of (get volume settings)")) === "true" }),
    async playPause() {
      for (const app of PLAYERS) {
        const running = await run("/usr/bin/pgrep", ["-xq", app]).then(() => true, () => false);
        if (!running) continue;
        const has = await script(`if application "${app}" is running then tell application "${app}" to if player state is not stopped then return "yes"`).catch(() => "");
        if (has !== "yes") continue;
        await script(`tell application "${app}" to playpause`);
        return true;
      }
      return false;
    },
  };
}

function windows(run) {
  // the keyboard's own keys, by their codes: volume down 174, volume up 175, play/pause 179
  const keys = (code, times) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$s = New-Object -ComObject WScript.Shell; 1..${times} | ForEach-Object { $s.SendKeys([char]${code}) }`], 15_000);
  return {
    turnVolume: (ticks) => keys(ticks > 0 ? 175 : 174, Math.min(50, Math.abs(ticks))),
    volumeNow: async () => null,
    async playPause() {
      await keys(179, 1);
      return true;
    },
  };
}

function none(platform) {
  const no = async () => {
    throw new Error(`not done on this system (${platform})`);
  };
  return { turnVolume: no, volumeNow: no, playPause: no };
}

/**
 * The jobs for a system: turnVolume(ticks) changes the volume by so many steps; volumeNow()
 * gives { level (0..1), muted }, or null where it is not read; playPause() gives false when
 * there is nothing to play. Each rejects when it can't be done.
 */
function on(platform = process.platform, runner = run) {
  if (platform === "linux") return linux(runner);
  if (platform === "darwin") return mac(runner);
  if (platform === "win32") return windows(runner);
  return none(platform);
}

module.exports = { on, STEP };
