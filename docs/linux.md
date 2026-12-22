# Run on Linux from a checkout

Nimis runs from a source checkout on Linux, with relaunches and updates through the build slots in `~/.nimis/app`. There's no packaged Linux app yet. The target is Linux Mint (Cinnamon, X11) on x64; other X11 desktops on Ubuntu 24.04-based systems should behave the same. Wayland and Flatpak aren't supported.

## Prerequisites

- **Node.js 24 and npm**, from [nvm](https://github.com/nvm-sh/nvm) or NodeSource. The distribution's Node is usually too old.
- **Git**, and **gh** for pull request features.
- **Claude Code** or **Codex**, signed in from a terminal (`claude`, then `/login`; or `codex login`).
- **zenity**, for the confirmation `npm run relaunch` asks for under the default **Ask** policy: `sudo apt install zenity`.
- **procps** (`ps`), which every desktop install has. **lsof** is optional: without it Nimis reads `/proc` instead (`sudo apt install lsof` to use it).
- Optional: **whisper.cpp** for voice input (`brew install whisper-cpp` with Homebrew on Linux, or build it and put `whisper-server` on your PATH).

## Electron's sandbox

Electron's Chromium sandbox needs unprivileged user namespaces. Ubuntu 23.10 and later can block those with AppArmor, and Electron then exits at startup with a sandbox error. Check:

```sh
sysctl kernel.apparmor_restrict_unprivileged_userns
```

If it prints `= 1`, install the profile in this repository, which allows user namespaces for Electron binaries under `node_modules/electron/dist` in your home folder (the checkout and the relaunch slots):

```sh
sudo cp scripts/linux/nimis-electron.apparmor /etc/apparmor.d/nimis-electron
sudo apparmor_parser -r /etc/apparmor.d/nimis-electron
```

On Debian-style kernels that turn user namespaces off entirely (`sysctl kernel.unprivileged_userns_clone` prints `= 0`), run `sudo sysctl kernel.unprivileged_userns_clone=1` instead. `npm install` warns when either applies and nothing's set up. Making `node_modules/electron/dist/chrome-sandbox` setuid root also works, but only for that one checkout: every relaunch slot installs a fresh copy. Don't run Nimis with `--no-sandbox`.

## Install and run

From a clone of this repository:

```sh
npm install
npm run dev
```

`npm run dev` runs Nimis from the checkout until you close the terminal. To run a build that relaunches and updates itself, run `npm run relaunch -- main` once instead: it builds `main` in a slot under `~/.nimis/app`, asks you to confirm by default, and starts it. **Never** blocks CLI relaunches and **Approve** skips confirmation, including for database mismatches. Later relaunches from Settings or threads build the next slot and hand over. Check `~/.nimis/app/launch.log` if a start fails.

Nimis started outside a terminal (a launcher or desktop entry) takes PATH from your login shell, so `claude`, `codex`, `git` and `gh` in `~/.local/bin`, nvm or Homebrew are found.

Settings and threads live in `~/.config/nimis` (or `$XDG_CONFIG_HOME/nimis`). The window uses the desktop's own title bar and controls. The menu bar appears when you press Alt.

## First run and graphics

The first `npm run dev` pre-bundles the UI's dependencies. It may print `Failed to run dependency scan` and open a blank window. If it does, quit Nimis and run `npm run dev` again; later runs reuse the bundle.

A line like `MESA-LOADER: failed to open dri ... dri_gbm.so ... permission denied` in the terminal is harmless. Chromium's GPU sandbox stops a newer Mesa's GBM loader, and rendering carries on (with NVIDIA's driver too). If the window stays blank on every run, check whether `npm run dev -- -- --disable-gpu` renders and report it.

## Local file links

Links to local text files and images in replies open in Nimis, with **Show in folder** to select the file in your file manager (Nemo on Cinnamon). Links to folders and other files go straight to the file manager. Only text files and images in your home folder or projects preview, and never hidden ones.

## Linking with your Macs

[Linked devices](linked-devices.md) work as between Macs, over LAN or Tailscale. With a firewall on (`ufw`), allow the LAN port and Bonjour from your network:

```sh
sudo ufw allow from 192.168.0.0/16 to any port 4781 proto tcp
sudo ufw allow from 192.168.0.0/16 to any port 5353 proto udp
```

Adjust the range to your network.

## Wake-up alarm

[Wake-up alarms](assistant.md#wake-up-alarms-on-mac) ring here too, with the same window and phone backup. The tones play with the first of these that works:

1. `paplay`, for PulseAudio and PipeWire (`sudo apt install pulseaudio-utils`).
2. `pw-play`, for PipeWire (`pipewire-bin`).
3. `aplay`, for ALSA (`alsa-utils`). It has no volume control, so the alarm starts at full app volume.

If none works, or the only sound output is the dummy one (which takes `pulseaudio-utils` to notice), the alarm window says so and keeps retrying. It can't tell that the output is muted or turned down.

The short spoken reason uses Read aloud's voice. It needs **Read aloud** on and its model, which downloads the first time you use it. Otherwise the tones play alone.

Closing the main window quits Nimis on Linux, or once the alarm stops if one is ringing. Leave it open while you wait for an alarm, and try **Test Alarm** in **Settings → Notifications** first.

## Notifications

Allow, Deny and Open buttons work where the desktop's notification server supports actions, as Cinnamon does. Clicking the notification opens its thread. On a server without action support the notification only informs: open Nimis to answer.

Closing a notification never answers it. Cinnamon also closes all of Nimis's notifications when you focus its window, and Nimis can't tell that from you closing one, so closing one on Linux doesn't clear the alert on paired devices. Opening the thread does.

## Music during read aloud

Read aloud pauses whatever is playing through MPRIS (Spotify, Rhythmbox, VLC, a video in Firefox or Chrome) and afterwards resumes only what it paused. It uses `busctl`, which comes with systemd. Players without MPRIS keep playing, and one that stops instead of pausing (a live stream, say) stays stopped.

## Not on Linux yet

These are macOS-only for now:

- Open in Terminal presets (use a custom command)

Some text still says "Mac".
