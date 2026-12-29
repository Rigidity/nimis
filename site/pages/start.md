# Get started

Run Nimis from source on macOS or Linux. You’ll need Git, Node.js 24, [pnpm 12](https://pnpm.io/installation) and a trusted repository to work on. The Linux target is Mint on x64 with X11. Wayland and Flatpak aren’t supported.

## Sign in to an agent

Set up [Claude Code](https://code.claude.com/docs/en/quickstart) or the [Codex CLI](https://github.com/openai/codex) in your terminal. Sign in with your plan or configure API access. One provider is enough. Agent work, including automatic thread titles, can use your plan or incur API charges.

Have two subscriptions with one provider? [Add the second account](https://github.com/Rigidity/nimis/blob/main/docs/accounts.md) later in **Settings → General → Providers**.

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

## Find an earlier message

Scroll up to load earlier messages. After jumping to an old message, scroll in either direction or choose **Jump to bottom** to return to the latest reply. In a long thread on this computer, opening an older tool call may take a moment while Nimis loads its output.

In a thread or the Assistant, open **Turns** above the chat. Choose a message to jump to the turn it started. The list starts with your own messages, newest first. Check **Include messages from other threads** to see their requests too. Scheduled messages, automatic updates and messages without a recorded sender stay out of the list.

Press **⌘F** on Mac or **Ctrl+F** elsewhere to focus **Search chat**. It searches saved messages and replies across the conversation, including earlier sessions and messages from other threads, regardless of the Turns filter. Press **Enter** for the next match, **Shift+Enter** for the previous one or **Esc** to clear. Tool output and sub-agent chats are separate.

Both controls are available for threads on this computer, including from a paired phone. They work the same for threads on linked desktops, unless the other desktop has an older version or you’re on a paired phone.
