# Time Zones for HubDeck

A [HubDeck](https://github.com/Przemotar/hubdeck) plugin that makes the round dial a world clock.
The dial shows the time here; turn it to step through the time zones you typed, press it to come
back. Or it shows your first three zones at once.

Made for HubDeck 0.2.5.

## Install

Clone this repository into HubDeck's plugins folder and restart HubDeck. On Linux:

```bash
git clone https://github.com/CatJak/hubdeck-TimeZone-Dial ~/.local/share/dev.hubdeck.app/plugins/timezones
```

On Windows the plugins folder is `%APPDATA%\dev.hubdeck.app\plugins\`, on macOS
`~/Library/Application Support/dev.hubdeck.app/plugins/`.

Then bind the dial to **World clock**, in the group **Time Zones**.

## What you need

- **Node 22 or later.** No npm packages are needed to run the plugin.
- **ffmpeg**, only for a video as the background picture. Without it everything else works, and
  the dial says that a video needs it.
- For the volume and play/pause of the three-zone face, what your system has for it; see below.
- **Python 3 and access to `/dev/uinput`**, only for scrolling with the dial, on Linux. Most
  distributions have Python 3; HubDeck's udev rule (`70-masterhub.rules`, the one its own hotkeys
  and scrolling need) gives the access. Without them the dial says it can't scroll.

## The dial

**Time zones.** Type a city, one a line: `Tokyo`, `New York`, `Mumbai`. Or a zone by its name,
as the [tz database](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones) has it:
`Europe/Warsaw`, `America/New_York`. The cities are those the tz database names its zones after,
and about a hundred more big ones (`cities.js`). To give a zone a name of your own, add it after
`=`: `Asia/Tokyo = Office`, `Mumbai = Team`; the name can't hold a comma. Daylight saving is
followed in each zone. A city or zone not found is said on the dial for a few seconds, and left
out.

**One zone at a time.** The dial shows the time here. Turning steps through your zones, in a
circle that comes back to the time here; a press goes back to it at once. In a zone the dial
names its city (or your name for it), shows how many hours it is ahead of or behind the time here
under the date (`+8 h`, `-5 h`, `+5:30 h`), and `+1` or `-1` when the date there is another than
here. The time here can have a name of your own over it ("Name for the time here", e.g. `Home`).
After HubDeck restarts, the dial opens on the zone it was left on, if your zones are as they were.

**Night there.** A zone where it is night shows a small moon: by default from 22:00 to 7:00
there. Pick the hours, or no moon, in the settings.

**Hours shown.** Ahead or behind the time here (`+8 h`), or from UTC (`UTC+9`), as you pick.

**The first three zones at once.** A list of three times, each with its city, the hours it is ahead or behind, and the day. Here turning sets
the computer's volume, moves all three clocks to plan a meeting, or scrolls the window under the
mouse (Linux only), and a press plays or pauses
its player, or they do nothing, as you pick. Moving the clocks goes by half an hour a step, with
how far they are moved at the top (`+2:30 h`); a press, or a minute without turning, brings them
back to now. The volume and play/pause go through:

| System | Volume | Play / pause |
|---|---|---|
| Linux | `wpctl` (PipeWire) | `busctl`, to the player that plays (MPRIS) |
| macOS | `osascript` | `osascript`, to Spotify or Music; macOS asks once to allow it |
| Windows | PowerShell presses the volume keys | PowerShell presses the play/pause key |

On Windows the dial shows no volume ring: Windows shows its own.

Scrolling works as HubDeck's own Scroll does: up and down or left and right, one to ten wheel
clicks per detent, clockwise up (or right), or the other way round if you prefer, as people pick
natural scrolling on a touchpad or not. It sends real mouse-wheel clicks through a virtual mouse
named "TimeZone dial scroll", made by `scroll.py` (which `scroll.js` starts on the first turn that
scrolls), which is there while the plugin runs and never moves the pointer or clicks. On macOS
and Windows the dial says scrolling works on Linux only.

**The look.** A 12-hour or 24-hour clock, or as the system has it; the font, the colour and its
intensity, the background. A background picture by its full path: a PNG, JPEG, GIF or WebP, or a
video (MP4, MOV, WebM, MKV) through ffmpeg; it can be darkened. With "Picture: turning the dial"
set to zoom or move, turning does that instead, and it is remembered for that picture. With
motion on, the clock's ring counts seconds and a GIF or video plays.

## Tested, and not

The bench runs on Linux, against a fake HubDeck. The macOS and Windows commands for the volume
and play/pause have not been run on those systems: the bench only checks which commands are
sent. If one does not work for you, please open an issue with HubDeck's log.

## If something doesn't work

Make an empty file named `debug` (or `debug.txt`) in the plugin's folder. The plugin then writes
what HubDeck sends it and what it does to `debug.log` there, and to HubDeck's log, with a line
on its memory every ten minutes. It holds no zone names and no file names. Delete the file to
stop.

## Privacy

The plugin uses no network. It reads the picture you name, and writes `pictures.json` (how each
picture was zoomed and moved), `dials.json` (which place in its list each dial was on, and a
fingerprint of the zones typed, never their names) and the debug log in its own folder.

## Development

```bash
npm install
```

```bash
npm test
```

The bench needs Linux, Node 22 and, for its video steps, ffmpeg. It starts the plugin against a
fake HubDeck with a clock that stands still, so daylight-saving changes and the date line are
checked to the minute.

## License

GPL-3.0-only. See `LICENSE`.
