# Nimis on Linux

Install Nimis as an app from a source checkout, or run it straight from the checkout. The target is Linux Mint (Cinnamon, X11) on x64; other X11 desktops on Ubuntu 24.04-based systems should behave the same. Wayland and Flatpak aren't supported.

## Prerequisites

- **Node.js 24**, from [nvm](https://github.com/nvm-sh/nvm) or NodeSource. The distribution's Node is usually too old.
- **pnpm 12**, from [pnpm.io](https://pnpm.io/installation).
- **Git**, and **gh** for pull request features.
- **Claude Code** or **Codex**, signed in from a terminal (`claude`, then `/login`; or `codex login`).
- **zenity**, for the confirmation `pnpm run relaunch` asks for under the default **Ask** policy: `sudo apt install zenity`.
- **procps** (`ps`), which every desktop install has. **lsof** is optional: without it Nimis reads `/proc` instead (`sudo apt install lsof` to use it).
- Optional: **whisper.cpp** for voice input (`brew install whisper-cpp` with Homebrew on Linux, or build it and put `whisper-server` on your PATH).

## Install as an app

From a clean checkout of `main`:

```sh
pnpm install --frozen-lockfile
pnpm run install:linux
```

This builds an [AppImage](https://appimage.org) and installs it for your user, without root, in `~/.local/opt/nimis`, with a Nimis entry in the app menu. If your system needs a setup step, it prints the commands. Nimis checks again each time you open it, and shows them instead of starting:

- **Sandbox** — Mint 22 and Ubuntu 23.10 or later can restrict the user namespaces Chromium's sandbox uses. The commands install an AppArmor profile for this one app (and for Electron in your checkouts). Nimis never runs without the sandbox.
- **FUSE** — An AppImage needs `fuse3`, which Mint includes. It doesn't need `libfuse2`.

Building needs `file` and `desktop-file-utils`, which Mint also includes. Keep Node, pnpm, Git and your agent CLIs installed for updates and agent work.

**Coming from a checkout** — Quit the running Nimis, install, then open Nimis from the menu. Both use the same settings and threads in `~/.config/nimis`, so nothing is copied or lost. Install from the branch you were running or a newer one: older code may not work with a newer database. Once Nimis is installed, Settings, `relaunch_nimis` and `pnpm run relaunch` all update the installed app, including from a checkout.

**Updates** — As [on a Mac](install-macos.md), Nimis builds the branch from the Git remote it was installed from, on this computer. It checks a copy of the finished package against the checksum you approved, quits, checks it again and swaps it in. If the new version doesn't start, the previous one comes back. If an update is cut off, by a power cut say, the next start from the menu goes back to the version before it. Database changes persist either way. `~/.nimis/app/launch.log` has the details. Unlike a Mac, Linux has no signing identity for the app, so the checksum shows that the package is the one you approved, not who built it. Only build trusted code.

**Uninstall** — Quit Nimis and delete `~/.local/opt/nimis` and `~/.local/share/applications/nimis.desktop`. Settings and threads stay in `~/.config/nimis`. Remove the sandbox profile with `sudo apparmor_parser -R /etc/apparmor.d/nimis-electron && sudo rm /etc/apparmor.d/nimis-electron` unless you still run Nimis from a checkout. `~/.cache/nimis-packaging` holds the downloaded AppImage tools.

## Upgrade a version that used npm

Versions from before Nimis moved to pnpm update themselves with `npm ci`. Updating one to `main` from Settings or a thread now fails with an npm error about a missing `package-lock.json`. Nothing changes and Nimis keeps running. Upgrade it once from a new checkout of the repository it was installed from, which needs [pnpm 12](#prerequisites):

```sh
git clone https://github.com/Rigidity/nimis.git nimis-upgrade
cd nimis-upgrade
pnpm install --frozen-lockfile
pnpm run relaunch main
```

Leave Nimis open or quit it first. The last command builds `main` and asks you to confirm, unless **Automatic relaunches** is **Approve**. It then quits Nimis, which stops every session, replaces the app and opens it again. Your settings, threads and sandbox profile stay. A Nimis that runs from a slot, not installed, upgrades the same way. From then on Settings and threads update it as before, and you can delete the checkout.

**Going back** — To return to a version from before pnpm, run `pnpm run relaunch <branch>` in that checkout with a branch that has it, or its full commit ID, or enter the branch in Settings. It's built with npm, which comes with Node. Database changes stay, so an older version may not work with your threads. If the command warns about that, it stops unless you add `--force`. To come forward again, repeat the upgrade.

## Electron's sandbox in a checkout

Electron's Chromium sandbox needs unprivileged user namespaces. Ubuntu 23.10 and later can block those with AppArmor, and Electron then exits at startup with a sandbox error. Check:

```sh
sysctl kernel.apparmor_restrict_unprivileged_userns
```

If it prints `= 1`, install the profile in this repository, which allows user namespaces for the installed app and for Electron binaries under `node_modules/electron/dist` in your home folder (the checkout and the relaunch slots):

```sh
sudo cp scripts/linux/nimis-electron.apparmor /etc/apparmor.d/nimis-electron
sudo apparmor_parser -r /etc/apparmor.d/nimis-electron
```

On Debian-style kernels that turn user namespaces off entirely (`sysctl kernel.unprivileged_userns_clone` prints `= 0`), run `sudo sysctl kernel.unprivileged_userns_clone=1` instead. `pnpm install` warns when either applies and nothing's set up. Making `node_modules/electron/dist/chrome-sandbox` setuid root also works, but only for that one checkout: every relaunch slot installs a fresh copy. Don't run Nimis with `--no-sandbox`.

## Run from a checkout

From a clone of this repository:

```sh
pnpm install
pnpm run dev
```

`pnpm run dev` runs Nimis from the checkout until you close the terminal. To run a build that relaunches and updates itself without installing it, run `pnpm run relaunch main` once instead: it builds `main` in a slot under `~/.nimis/app`, asks you to confirm by default, and starts it. **Never** blocks CLI relaunches and **Approve** skips confirmation, including for database mismatches. Later relaunches from Settings or threads build the next slot and hand over. Check `~/.nimis/app/launch.log` if a start fails.

Nimis started outside a terminal (a launcher or desktop entry) takes PATH from your login shell, so `claude`, `codex`, `git` and `gh` in `~/.local/bin`, nvm or Homebrew are found.

Settings and threads live in `~/.config/nimis` (or `$XDG_CONFIG_HOME/nimis`). The window uses the desktop's own title bar and controls. The menu bar appears when you press Alt.

## Open in Terminal

**Terminal** in Settings opens the desktop's default: the one chosen in Cinnamon's Preferred Applications, else `x-terminal-emulator`. GNOME Terminal, Konsole and Ghostty are offered when they're installed. They open with their default profile. For any other terminal, make it the default or use a custom command.

## First run and graphics

The first `pnpm run dev` pre-bundles the UI's dependencies. It may print `Failed to run dependency scan` and open a blank window. If it does, quit Nimis and run `pnpm run dev` again; later runs reuse the bundle.

A line like `MESA-LOADER: failed to open dri ... dri_gbm.so ... permission denied` in the terminal is harmless. Chromium's GPU sandbox stops a newer Mesa's GBM loader, and rendering carries on (with NVIDIA's driver too). If the window stays blank on every run, check whether `pnpm run dev -- --disable-gpu` renders and report it.

## Local file links

Links to local text files and images in replies open in Nimis, with **Show in folder** to select the file in your file manager (Nemo on Cinnamon). Links to folders and other files go straight to the file manager. Text files preview from your home folder and projects, never hidden ones. PNG, JPEG, GIF and WebP images up to 8 MB preview from any path, as [images in replies](conversations.md#images-in-replies) do.

## Linking with your other computers

[Linked devices](linked-devices.md) work as they do between Macs, over LAN or Tailscale. With a firewall on (`ufw`), allow the LAN port and Bonjour from your network:

```sh
sudo ufw allow from 192.168.0.0/16 to any port 4781 proto tcp
sudo ufw allow from 192.168.0.0/16 to any port 5353 proto udp
```

Adjust the range to your network.

## Wake-up alarm

[Wake-up alarms](assistant.md#wake-up-alarms) ring here too, with the same window and phone backup. The tones play with the first of these that works:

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
