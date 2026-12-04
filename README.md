# AIO LCD

A replacement for Phanteks NexLinq, driving the **LCD6-HD** screen on a Glacier
One AIO cooler — themes, images, video, Wallpaper Engine wallpapers and live
hardware readouts, plus motherboard RGB on MSI Mystic Light boards.

Built because the vendor app is heavy, starts itself at boot and holds the panel
open whether or not you are using it.

## What it does

- **Themes** — seven built in, each a plain HTML page rendered offscreen and
  streamed to the panel as JPEG frames.
- **Images and video** — video and GIFs are handed to the panel's own decoder,
  which plays them at full frame rate with no per-frame USB cost.
- **Wallpaper Engine** — scans your Steam workshop folder. Video wallpapers
  play natively; web ones render like a theme. Scene wallpapers cannot work,
  and the app says so rather than failing quietly.
- **Widgets over media** — 24 readouts in 6 groups (clock, CPU, GPU, memory,
  network, weather), drag to reorder, six placement presets, three dial styles.
- **Rest mode** — the panel switches off when the monitors do, following
  Windows' own display timeout.
- **Motherboard RGB** — MSI Mystic Light boards, over plain USB HID. No kernel
  driver, no elevation.

## Hardware

| | |
|---|---|
| Panel | Phanteks LCD6-HD, `1F3A:6502`, firmware V1.0.0.8 |
| Interfaces | MI_00 WinUSB bulk (image/video), MI_01 HID (commands) |
| Resolution | 1480 × 720 landscape (720 × 1480 native portrait) |
| RGB | MSI Mystic Light, `0DB0:0076`, USB HID |

WinUSB binding comes from the device's own `USB\MS_COMP_WINUSB` compatible ID,
so no driver package is needed.

## Screen flag and brightness

In the config packet (command 42), flags bit 2 means screen **off**: NexLinq
1.5.1.2 sends 0 for ON and 1 for OFF. Brightness follows its 10-100 range.
Earlier builds had the bit inverted, which blanked the panel (seen on
firmware V1.0.0.13).

## Safety

The panel accepts commands that can brick it. Four are refused outright by
`assertCommandAllowed()` in `src/protocol.js` and must never be sent:

    LcdUpgradeStart   LcdUpgrade   SnSet   LcdReset

`LcdReset` is a factory reset carrying an mkfs payload. `SnSet` rewrites the
serial number. The two upgrade commands write firmware.

RGB writes go to volatile controller state: a reboot restores whatever the
firmware holds, and nothing is written to flash.

## Running it

    npm install
    npm start          # run from source
    npm run dist       # build the installer into dist/

Requires Node 18+ and Windows. `npm run dist` produces an NSIS installer; the
app installs per-user into `%LOCALAPPDATA%\Programs`.

Settings and the log live in `%APPDATA%\aio-lcd\`.

## Optional: CPU temperature

CPU temperature needs ring-0 access, so it comes from
[LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor)
over localhost rather than from this app, which loads no driver and never runs
elevated. It is entirely optional; every other readout works without it.

## Diagnostic scripts

`scripts/` holds the tools used to work the hardware out. The useful ones:

| Script | What it does |
|---|---|
| `panel-check.js` | Confirm the panel is present and answering |
| `panel-rest-test.js` | Whether the screen-off bit darkens the panel and clearing it restores it |
| `panel-text-widget.js` | Whether the panel renders text itself |
| `rgb-diff.js` | Watch which bytes another program changes. Read-only |
| `rgb-modes.js` | Probe and walk the lighting modes the board accepts |
| `rgb-bisect.js` | Stop services one at a time to find what blocks RGB writes |
| `shot-all-tabs.js` | Screenshot every tab of the control window |
| `test-widget-order.js` | Drive the real control page and assert on it |

## Notes

Protocol details were worked out by probing the hardware and reading the
vendor app. Where something is assumed rather than established, the comments
say so — several long debugging sessions came from a guess written down as a
fact, and `src/rgb.js` carries the worst of them as a warning.

MIT licensed.
