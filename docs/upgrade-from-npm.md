# Upgrading from a version that used npm

Versions from before Nimis moved to pnpm update themselves with `npm ci`. Updating one to `main` from Settings or a thread now fails with an npm error about a missing `package-lock.json`. Nothing changes and Nimis keeps running.

Upgrade it once, on a Mac or Linux, from a new checkout of the repository it was installed from. You need Node.js 24 and [pnpm](https://pnpm.io/installation) 12. On Linux you also need `zenity`, which shows the confirmation (`sudo apt install zenity`). Run this in a terminal on that computer's desktop, not over SSH:

```sh
git clone https://github.com/Rigidity/nimis.git nimis-upgrade
cd nimis-upgrade
pnpm install --frozen-lockfile
pnpm run relaunch main
```

Leave Nimis open or quit it first. The last command builds `main` and asks you to confirm, unless **Settings → Limits and approvals → Automatic relaunches** is **Approve**. If that's **Never**, choose **Ask** first. It then quits Nimis, which stops every session, replaces the app and opens it again. If the new version doesn't start, the installed old one comes back. Your settings and threads stay, as does the signing identity on a Mac or the sandbox profile on Linux.

A Nimis on Linux that runs from a relaunch slot instead of being installed upgrades the same way, but the old one doesn't come back by itself. Check `~/.nimis/app/launch.log` if the new one doesn't start.

From then on Settings and threads update Nimis as before. Keep the checkout until you've seen the new version work.

## Going back

To return to a version from before pnpm, run this in the checkout, with a branch that has that version or its full commit ID:

```sh
pnpm run relaunch <branch or commit>
```

Entering the branch in Settings works too. That version is built with npm, which comes with Node.

Database changes stay, so an older version may not work with your threads. The command stops with a warning in that case, unless you add `--force` or **Automatic relaunches** is **Approve**.

The old version again can't update itself past the move. To come forward, repeat the upgrade.
