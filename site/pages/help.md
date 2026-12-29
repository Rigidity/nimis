# Troubleshooting

## The app won’t start

Check `node --version` and `pnpm --version` in the terminal you used to start Nimis. Use Node.js 24 and pnpm 12. Run the [install commands](start.md) from the repository root after cloning.

On Linux, if the first launch reports a dependency scan error and shows a blank window, quit and try again. A sandbox error needs the [Linux setup steps](https://github.com/Rigidity/nimis/blob/main/docs/linux.md#electrons-sandbox-in-a-checkout). Keep the sandbox enabled.

## I can’t choose Codex

Run `codex login` from your terminal. Open **Settings → General → Providers** and enable Codex. Check that the app can find the CLI on your login shell’s PATH. Start a new thread to pick up newly available tools.

## A thread is waiting to resume

After a restart, each desktop resumes one thread every 3 seconds, even if the CPU is busy. If memory runs low, Nimis pauses and continues automatically when memory pressure returns to normal.

After an unexpected stop with sessions open, allow at least 2 minutes between the first two threads. If this happens twice within an hour, check the affected threads. Send a message to continue a turn or choose **Resume** for a paused queue.

## A worktree won’t open

Check `git remote -v` locally and make sure you can fetch the default branch. A new worktree won’t have ignored files or dependencies from your checkout. Install dependencies there. Review any project setup script first, since it can run on every new worktree.

## A pull request is missing

Check GitHub access with `gh auth status`. Open the thread and check its link and role. Ask the agent which checks or reviews are outstanding. [See how readiness works](review.md).

## Report a problem

Search [GitHub issues](https://github.com/Rigidity/nimis/issues) first. Include the operating system, Nimis commit, provider, steps to reproduce and what happened. Issues are public. Strip out prompts, paths, personal data and credentials. For private data concerns, use the [privacy contact](privacy.md).
