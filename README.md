<p align="center">
  <img src="app/src-tauri/icons/128x128@2x.png" width="96" alt="TallyBot app icon">
</p>

<h1 align="center">TallyBot</h1>
<h3 align="center">Wireless camera tally lights for Blackmagic ATEM switchers</h3>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial-blue.svg?style=for-the-badge&labelColor=2b2d2f&color=c8681a" alt="License: PolyForm Noncommercial 1.0.0"></a>
  <a href="https://github.com/bluescorpian/tallybot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/bluescorpian/tallybot/ci.yml?branch=main&style=for-the-badge&label=CI&labelColor=2b2d2f" alt="CI status"></a>
  <img src="https://img.shields.io/badge/Platforms-Linux_|_Windows-blue.svg?style=for-the-badge&labelColor=2b2d2f&color=c8681a" alt="Platforms: Linux and Windows">
</p>
<br/>

<p align="center">
  <img src="assets/screenshot.png" width="760" alt="The TallyBot app: an ATEM with input 1 live and input 2 on preview, and one tally light assigned beneath each input">
</p>
<br/>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#hardware">Hardware</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#development">Development</a> ·
  <a href="#roadmap">Roadmap</a>
</p>

TallyBot turns a tiny ESP32-C3 board into a camera tally light. A desktop app on the
streaming PC watches your **ATEM Mini** and tells every light what to show: **red** when
its camera is live, **green** on preview, **dim white** when idle. Camera operators know
where they stand at a glance, and nobody has to touch anything during the show.

It was built for a church video team and is meant for any small live production: no
soldering, no hardcoded IP addresses, no per-device configuration files.

> [!NOTE]
> TallyBot supports **Linux and Windows**. macOS isn't supported yet, only because there's
> no Mac to test on. If you have one and can help test, please open an issue.

## Features

- **Instant tally** from the ATEM's program and preview buses, with input names mirrored
  straight from the switcher.
- **Zero network setup.** Lights and the app find each other automatically.
- **Three ways to connect** each light: over WiFi, over ESP-NOW (no router needed), or
  over a USB-C cable.
- **Set lights up from the app.** Plug a bare board in by USB-C and the app installs the
  firmware, then lets you choose how it talks once unplugged. It offers firmware updates the
  same way.
- **Flash to identify.** Click a light in the app and the physical LED strobes, so you
  always know which one is which.
- **More than one mix effect.** On a larger ATEM, choose which MEs each light follows.
- **Several lights per camera**, for example one facing the operator and one facing the
  presenter.
- **Honest failure states.** A light never pretends to be idle when it has lost the
  switcher: it flashes blue instead, so a dropped connection is never mistaken for "safe
  to move".

<p align="center">
  <img src="assets/screenshot-light-menu.png" width="420" alt="A light's menu: flash it, set its brightness, and choose the camera it belongs to">
  <img src="assets/screenshot-installer.png" width="420" alt="Setting up a new light: choosing how it connects once it is unplugged">
</p>

| | WiFi | ESP-NOW | USB-C |
| :-- | :--: | :--: | :--: |
| Needs a WiFi network | Yes | No | No |
| Needs a cable to the PC | No | One bridge dongle | Yes |
| Automatic discovery | Yes | Yes | Yes |
| Best for | Venues with reliable WiFi | Venues without it | Bench testing, fixed positions |

## How it works

```
ATEM Mini ──UDP 9910──▶ TallyBot app ──WiFi / ESP-NOW / USB──▶ ESP32-C3 ──▶ RGB LED
```

The desktop app (Tauri + SvelteKit, with a Node.js backend) connects to the ATEM,
translates its state into a colour per light, and streams those colours out. Lights are
deliberately simple: they render what they are told, so behaviour lives in the app where
it is easy to change.

On WiFi, lights discover the app by UDP broadcast, which means the PC and the lights must
share a subnet. On ESP-NOW, one USB-connected board acts as a bridge and relays tally to
the rest over the radio, with no router involved.

## Hardware

| Part | Notes |
| :-- | :-- |
| **ESP32-C3 SuperMini V2** | Has an onboard WS2812 RGB LED on GPIO8, so the bare board is a complete tally light. |
| **USB-C power bank** | The firmware never sleeps, so the bank's low-current auto-off won't cut power mid-show. |
| **Blackmagic ATEM Mini** | Any model the [`atem-connection`](https://github.com/nrkno/sofie-atem-connection) library supports. |

## Getting started

### 1. Install the app

Download the latest build from [**Releases**](https://github.com/bluescorpian/tallybot/releases/latest):

| System | Download |
| :-- | :-- |
| Windows | `TallyBot-…-windows-x64-setup.exe` (installs for your user, no admin needed). No install rights? Use the `portable.zip` and run `TallyBot.exe` from it. |
| Linux | `.AppImage` (any distro), `.deb` (Debian, Ubuntu) or `.rpm` (Fedora) |

The Windows build isn't code-signed yet, so the first launch may show "Windows protected your
PC". Click **More info**, then **Run anyway**.

### 2. Connect your ATEM

Open TallyBot, click **Set up your ATEM**, and enter its IP address (or click **Scan** to find
it).

### 3. Set up your lights

1. Plug a board in by USB-C and click **Set up as a light**. The app installs the firmware.
2. Choose how the light should connect once unplugged: WiFi, ESP-NOW or USB only.
3. Unplug it, power it from a battery, and click it in the app to assign it to an ATEM input.
   Until it is assigned it breathes white, so you can see it is alive and waiting.

You can also install the firmware from a browser, without the app: open the
[**TallyBot Flasher**](https://tally.hrry.sh/) in Chrome or Edge. When it's done the light
glows magenta, meaning it's ready to set up.

In the field, without a PC to hand, a light can also switch WiFi networks on its own: hold
its BOOT button and it raises a `TallyLight-XXXXXX` hotspot with a setup page at
`192.168.4.1`.

> [!TIP]
> **Linux:** if the app can't open a light's USB port, add yourself to the `dialout`
> group (`uucp` on Arch) and log back in.

### No hardware?

[`tools/`](tools/README.md) has simulators for the ATEM and for tally lights, so you can
run the whole system on one machine.

## Light colours

| Colour | Meaning |
| :-- | :-- |
| 🔴 Red | Live (on program) |
| 🟢 Green | On preview |
| ⚪ Dim white | Idle |
| ⚪ White, breathing | Connected but not assigned to an input |
| 🔵 Blue, steady | Lost the app (check the PC) |
| 🔵 Blue, flashing | Connected, but the app has lost the switcher |

## Development

To build the app from source: on NixOS, `flake.nix` provides the whole toolchain
(`direnv allow`, or `nix develop`). Elsewhere, install the
[Tauri prerequisites](https://tauri.app/start/prerequisites/), Node.js and pnpm.

```bash
cd app
pnpm install
cargo tauri dev        # builds and runs the desktop app
```

To flash firmware from source, use [PlatformIO](https://platformio.org/):
`cd firmware && pio run -t upload` (the release build, the default env).

Pushing a `vX.Y.Z` tag drafts a release with the installers and firmware; publishing it
updates the web flasher.

| Guide | What it covers |
| :-- | :-- |
| [`app/sidecar/README.md`](app/sidecar/README.md) | Running and testing the Node.js backend on its own |
| [`app/sidecar/SIDECAR.md`](app/sidecar/SIDECAR.md) | How the backend runs alongside the Tauri shell |
| [`firmware/README.md`](firmware/README.md) | Building and flashing the ESP32-C3 firmware |
| [`tools/README.md`](tools/README.md) | ATEM and tally-light simulators for hardware-free testing |

## Roadmap

**Next up**

- **Over-the-air firmware updates**, so a light can be updated without a cable.

**Further out**

- A web UI for phones and tablets
- In-app device diagnostics
- Per-device colours
- Several switchers at once
- OBS integration, starting with muting tally when OBS isn't showing the ATEM
- Switchers other than the ATEM

**On the list, not yet scheduled**

- More reliable WiFi joining on managed venue networks
- A PC hotspot mode for venues with no usable WiFi
- A reference enclosure and a recommended power bank

## License

TallyBot is released under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). You're
free to use, modify and share it for any noncommercial purpose, including churches,
schools and other nonprofits.
