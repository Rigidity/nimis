# Get started

Run Nimis from source on macOS or Linux. You’ll need Git, Node.js 24, [pnpm 12](https://pnpm.io/installation) and a trusted repository to work on. The Linux target is Mint on x64 with X11. Wayland and Flatpak aren’t supported.

## Sign in to an agent

Set up [Claude Code](https://code.claude.com/docs/en/quickstart) or the [Codex CLI](https://github.com/openai/codex) in your terminal. Sign in with your plan or configure API access. One provider is enough. Agent work, including automatic thread titles, can use your plan or incur API charges.

## Open the app

Review the source before installing. The install runs code on your computer.

```sh
git clone \
  https://github.com/Rigidity/nimis.git
cd nimis
pnpm install --frozen-lockfile
pnpm run dev
```

Keep the terminal open. When the Nimis dashboard appears, check **Settings → General → Providers**. Claude Code is on by default. Enable Codex there to use it.

For a regular desktop installation, follow the [Mac signing and install steps](https://github.com/Rigidity/nimis/blob/main/docs/install-macos.md) or the [Linux AppImage guide](https://github.com/Rigidity/nimis/blob/main/docs/linux.md). Linux sandbox error? [Check the setup fixes](help.md).

## Start your first thread

1. Choose **Add project** and pick a Git repository with a remote default branch.
2. Select **+** beside the project. Choose **Worktree** to keep your current checkout free. Pick a model and **Plan** for a first look.
3. Try “Find where this project handles sign-in. Explain how I’d test it. Don’t edit anything or start other threads.”
4. Read the reply in the thread. **Dashboard** collects pending questions and unread results across projects. Review any permission request in full before allowing it.

Ready to make changes? [Run two tasks side by side](parallel.md).
