# Installing on macOS

Build, sign and install Nimis as a Mac app, then update it in place.

Use a dedicated local signing identity for this Mac. macOS can recognize updates by their [designated requirement](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements). nimis binds that requirement to both `com.rigidity.nimis` and the exact leaf certificate. Ad hoc signatures change with the build. A [self-signed code signing certificate](https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/Procedures/Procedures.html) supports local identity continuity, with no guarantee of Gatekeeper acceptance, notarization or any particular privacy grant.

## One-time setup

1. In Keychain Access choose **Certificate Assistant → Create a Certificate**. Use the exact name `nimis Local Code Signing`, **Self Signed Root** and **Code Signing** in your login keychain. Choose an appropriate validity period under **Let me override defaults**. Keep the private key protected. Never use an employer's signing key or allow all applications access.
2. Run `/usr/bin/security find-identity -v -p codesigning`. Confirm the new identity appears as valid and compare its 40-digit fingerprint with the certificate in Keychain Access. If it isn't valid, check expiry, the private key and local policy. If trust is required and permitted, limit it to Code Signing for this certificate in your account. Don't grant system-wide or general root trust.
3. Save just that fingerprint as plain text in `~/.nimis/mac-signing.sha1` (create `~/.nimis` if necessary). The fingerprint selects the certificate. No password or key belongs in this file. Finder, the CLI and all checkouts use the same file. Smoke runs use `mac-signing.sha1` inside `NIMIS_SMOKE_DIR`.

In **Settings → Usage and limits**, **Automatic relaunches** defaults to **Ask**. **Never** blocks thread and CLI requests. **Approve** lets any thread or CLI request stop every session and run the requested code without confirmation, including builds with database warnings. The former assistant-only option migrates to **Approve**. Choose **Ask** to review each request. You can still relaunch manually in **Settings → Storage and maintenance**.

**Only build trusted code.** pnpm and build scripts already run as your user before relaunch approval. Settings and thread builds use a temporary ad hoc signature until relaunch is approved. Approval lets the staged app inherit nimis’s permissions. With **Ask**, CLI relaunches require graphical confirmation (macOS or Linux with Zenity), even with `--force`. Direct packaging commands authorize signing immediately. Approve Keychain prompts only for expected builds. These checks do not isolate hostile code running as your user.

## First install or upgrade

Run `pnpm install --frozen-lockfile` in a trusted clean checkout containing the signing changes.

- **New installation** — Run `pnpm run install:mac`. It creates `/Applications/Nimis.app`, using `~/Applications` if necessary, and refuses to overwrite an existing app. Quit any previous desktop instance normally, then open the installed app in Finder.
- **Existing signed `nimis.app`** — An approved rebuild from this version replaces the app in its current Applications folder as `Nimis.app`. Run `pnpm run relaunch main` from an updated checkout once the change lands for a one-step migration. In-app updates use the running version’s scripts, so the old updater first installs the new code as `nimis.app`. Rebuild and relaunch again with the new updater to change the filename. A same-code restart keeps the current spelling. Rebuilding an older signed branch that lacks filename support returns the app to `nimis.app` so its bundled updater can still restart it. Keep the existing signing identity and profile. Resolve duplicate installs in either Applications folder before updating, especially on case-sensitive volumes where the old updater only checks the lowercase name.
- **Existing ad hoc installation** — Once the changes are on your remote, use `pnpm run relaunch main` (or the trusted remote branch containing them) from the updated checkout. The old app’s updater still signs ad hoc. Keep the existing app and profile in place. Expect to approve Desktop and possibly other permissions again on the first transition.
- **Later updates** — Use a branch containing the signing changes. Missing configuration, an unavailable key or a different installed signer stops replacement. A same-code restart needs no key. Back up the identity securely. Losing, expiring or replacing the certificate requires deliberate migration and may require new grants. Changing the pin alone cannot rotate an installed identity. Avoid older CLI checkouts that lack these checks.

**Live verification** — After migration, exercise a Desktop worktree. Save the output of `codesign -d -r- /Applications/Nimis.app` and `codesign -d -vvv /Applications/Nimis.app` (adjust the path if needed). Relaunch into a different trusted commit and repeat. Expect a different CDHash, the same identifier and leaf fingerprint in the requirement, successful `codesign --verify --deep --strict /Applications/Nimis.app`, and Desktop access without another prompt. Test the real worktree operation because macOS may attribute access to another process. No script edits privacy settings.

Settings, threads and paired devices stay in the existing profile under `~/Library/Application Support/nimis`. Launching from Finder loads the login shell’s PATH. Keep Node, pnpm, Git and your agent CLIs installed for builds and agent work.

Settings, `relaunch_nimis` and `pnpm run relaunch` build in private slots, stage and check the new bundle before quitting, and reopen the same installation through LaunchServices. If startup fails after replacement, the updater restores the previous bundle when it can safely identify both copies and stop the failed instance. A first install has no previous bundle. Database migrations persist across rollback. Check `~/.nimis/app/launch.log` for failures. Builds predating packaged updates may require the CLI from this checkout to switch back.

## Upgrade a version that used npm

Versions from before Nimis moved to pnpm update themselves with `npm ci`. Updating one to `main` from Settings or a thread now fails with an npm error about a missing `package-lock.json`. Nothing changes and Nimis keeps running. Upgrade it once from a new checkout of the repository it was installed from, which needs Node.js 24 and [pnpm](https://pnpm.io/installation) 12:

```sh
git clone https://github.com/Rigidity/nimis.git nimis-upgrade
cd nimis-upgrade
pnpm install --frozen-lockfile
pnpm run relaunch main
```

Leave Nimis open or quit it first. The last command builds `main` and asks you to confirm, unless **Automatic relaunches** is **Approve**. It then quits Nimis, which stops every session, replaces the app and opens it again. Your settings, threads and signing identity stay. From then on Settings and threads update it as before, and you can delete the checkout.

**Going back** — To return to a version from before pnpm, run `pnpm run relaunch <branch>` in that checkout with a branch that has it, or its full commit ID, or enter the branch in Settings. It's built with npm, which comes with Node. Database changes stay, so an older version may not work with your threads. If the command warns about that, it stops unless you add `--force`. To come forward again, repeat the upgrade.

## If an update is cut off

An update can be cut off by a crash, a power cut or a forced logout. The updater swaps the old and new versions in one step, so an app stays installed and opens as usual. It's the new version if the swap had happened, even if that version hadn't started yet.

Some updates still take two moves, with no app installed for a moment in between:

- One started inside an older version of Nimis, or from an older checkout. That includes the update that brings in the swap, unless it's run from an updated checkout.
- One that also changes the filename (`nimis.app` to `Nimis.app` or back).
- One where macOS refuses the swap.

If one of those is cut off at that moment, **nothing on the Mac repairs it by itself**, as there's no app left to open. Run either of these in a checkout with this version of the scripts. After an update that used the older scripts, clear its lock first (see below).

- `pnpm run install:mac` puts the previous version back.
- `pnpm run relaunch main` puts it back, then updates it.

Both build Nimis first, which takes a few minutes. The previous version has to pass the same signature checks as an installed app does before an update. If it doesn't, it stays where it is and the new build is installed instead. Neither command goes back to it while an app is installed, even one that doesn't open. For that, run `pnpm run relaunch <branch>` with a branch that works.

- **What's left behind** — An update that was cut off or failed leaves a hidden `.nimis-` folder beside the app, which can hold the previous version. The first update after Nimis has started again removes it.
- **A damaged app** — A power cut can also leave the installed app damaged, and then neither command replaces it. Move it to the Trash, then run `pnpm run install:mac`, which puts the previous version back if it's still there.
- **The update lock** — `.nimis-update.lock` stops two updates running at once. macOS releases it when the updater ends, however that happens, so a later update carries on. Updates from older versions of Nimis don't do that. If Nimis says an older version left the folder behind, check that no update is running (`pgrep -fl 'install-mac|apply.mjs'`), then delete it.
