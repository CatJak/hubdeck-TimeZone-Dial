# Scrolling for the dial: a virtual mouse made through /dev/uinput, the way HubDeck's own Scroll
# action does it (engine/uinput.rs), so it reaches Wayland windows as a real mouse wheel does.
# Node can't set up a uinput device, so scroll.js starts this once and keeps it running.
#
# It reads lines from its input: "v N" scrolls N wheel clicks up/down, "h N" left/right
# (positive: up or right, as the kernel counts a wheel). It says "ready" once the device is made
# and ends when its input closes, when the plugin ends; the device goes with it. The device
# never moves the pointer or clicks: it has a button and pointer motion only so the desktop takes
# it for a mouse. Standard library only.
#
# TZD_SCROLL_DEVICE (the tests): write the events to that file instead; no device is made.

import fcntl
import os
import struct
import sys
import time

EV_SYN, EV_KEY, EV_REL = 0, 1, 2
SYN_REPORT = 0
BTN_LEFT = 0x110
REL_X, REL_Y, REL_HWHEEL, REL_WHEEL = 0, 1, 6, 8
BUS_VIRTUAL = 0x06

# /usr/include/linux/uinput.h
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_DEV_SETUP = 0x405C5503
UI_DEV_CREATE = 0x5501

NAME = b"TimeZone dial scroll"
MOST = 100  # the most wheel clicks one line may ask for


def event(kind, code, value):
    # struct input_event: a timeval (two longs), type, code, value
    return struct.pack("llHHi", 0, 0, kind, code, value)


def make_device():
    try:
        fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError as e:
        sys.stderr.write(f"cannot open /dev/uinput: {e.strerror} (HubDeck's udev rule 70-masterhub.rules grants it to the user at the desk)\n")
        sys.exit(1)
    try:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(fd, UI_SET_KEYBIT, BTN_LEFT)
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_REL)
        for code in (REL_X, REL_Y, REL_WHEEL, REL_HWHEEL):
            fcntl.ioctl(fd, UI_SET_RELBIT, code)
        # struct uinput_setup: bustype, vendor, product, version, name[80], ff_effects_max
        fcntl.ioctl(fd, UI_DEV_SETUP, struct.pack("HHHH80sI", BUS_VIRTUAL, 0x766D, 2, 1, NAME, 0))
        fcntl.ioctl(fd, UI_DEV_CREATE)
    except OSError as e:
        sys.stderr.write(f"uinput setup failed: {e.strerror}\n")
        sys.exit(1)
    time.sleep(0.3)  # the desktop needs a moment to take the new device in
    return fd


def main():
    test_file = os.environ.get("TZD_SCROLL_DEVICE")
    if test_file:
        fd = os.open(test_file, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    else:
        fd = make_device()
    print("ready", flush=True)
    for line in sys.stdin:
        parts = line.split()
        if len(parts) != 2 or parts[0] not in ("v", "h"):
            continue
        try:
            n = max(-MOST, min(MOST, int(parts[1])))
        except ValueError:
            continue
        if n == 0:
            continue
        code = REL_WHEEL if parts[0] == "v" else REL_HWHEEL
        try:
            os.write(fd, event(EV_REL, code, n) + event(EV_SYN, SYN_REPORT, 0))
        except OSError:
            pass  # a lost scroll, like a lost key
    # input closed: the plugin has ended; closing the device removes it


if __name__ == "__main__":
    main()
