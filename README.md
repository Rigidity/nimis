<img src="assets/icon-512.png" width="96" height="96" alt="">

# nimis

Nimis is a Mac and Linux app for running several coding agents at once. Each task gets a thread: one agent conversation, running Claude Code or Codex, with its own Git worktree if you like. Threads run side by side. It's for developers who hand real work to agents and want to keep track of all of it in one place.

| See completed and stopped turns | Answer questions in a thread |
| --- | --- |
| ![A dark-mode thread with the duration and time of each turn](assets/review.png) | ![A light-mode thread asking which date library and checks to use](assets/approval.png) |

## Why use it

- **Several tasks in one repository.** Running two agents in the same checkout means they trip over each other. Nimis gives each thread its own worktree and branch, so they don't.
- **One place to see what's happening.** Instead of a terminal tab per agent, every thread is in one sidebar. You can see which ones are working, which are waiting on you and which are finished.
- **Pull requests that don't need babysitting.** Threads link to the issues and pull requests they work on. Nimis notices CI failures, reviews and merge conflicts and tells the thread or you.
- **Work away from your desk.** Pair your phone over [Tailscale](https://tailscale.com) to read threads, reply and approve requests while the agents keep running on your computer.

## Features

In **Settings → Appearance → Timeline**, use the **Tool calls** dropdown to choose how calls appear on this computer, on its paired phone and in paired threads. **Don’t collapse** shows each call expanded. **Collapse routine calls** (the default) groups even a single ordinary call, leaving failures, denials, stopped or interrupted calls, automatic decisions, calls answered by another thread and subagents visible. **Collapse everything** groups those too and shows a failure count. Pending approvals and questions always stay visible until answered. Expand a group to see its calls, then select a call for details.

**Intermediate text** controls provider reasoning and progress messages separately. **Always show** is the default. **Hide after the turn** keeps live updates visible until the turn ends. **Always hide** keeps a one-line status while work is in progress. Expand the adjacent tool group or select **Show messages** to read hidden text in order. Final replies, questions and pending decisions stay visible.

- **Claude Code and Codex threads**, each in a fresh worktree or your existing checkout, with its own model, effort and permission mode. Continue an idle thread on the other provider, or roll its files and conversation back to an earlier turn. [Import a session](docs/conversations.md#importing-a-claude-code-session) you started in a terminal. Ask about a running thread in a side chat that never adds to it.
- **[A dashboard](docs/dashboard.md)** that Nimis opens on: questions to answer, pull requests that are ready, and finished work you can follow up on across every project.
- **A Changes panel and a built-in browser** in every thread, for reviewing the diff (the whole branch's, or [one turn's](docs/turn-changes.md)) and trying out a local web app.
- **GitHub and Jira links.** Start threads from a project's GitHub issues. Threads track their pull requests and tickets, can watch CI and reviews, and can resolve base conflicts automatically.
- **An assistant** that hands work to other threads, follows it until the PR is merged and remembers notes and preferences.
- **Schedules** for one-off and recurring prompts.
- **Phone access and voice.** Use Nimis from a paired phone, get notifications through [ntfy](https://ntfy.sh), and talk to the assistant hands-free. Speech-to-text and text-to-speech run on the computer (whisper.cpp and Kokoro) once you turn them on in **Settings → Voice**.
- **Linked computers.** Link the computers you own to see and continue each other's threads.

## Get started

You need a Mac or a Linux computer with Git, Node.js 24 and [pnpm](https://pnpm.io/installation) 12, and [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or [Codex](https://github.com/openai/codex) signed in with your plan or an API key. From a clone of this repository, run:

```sh
pnpm install
pnpm run dev
```

`pnpm run dev` opens the Nimis window. To install Nimis as a regular Mac app instead, follow [Installing on macOS](docs/install-macos.md).

On Linux, follow [Nimis on Linux](docs/linux.md) to install it as an app or run it from a checkout.

If your Nimis is from before it moved to pnpm, it can't update itself. [Upgrade it once by hand](docs/upgrade-from-npm.md).

### Your first thread

1. Choose **Add project** and pick a local Git repository.
2. Select **+** next to the project in the sidebar to start a new thread. Choose **Worktree** to work on a fresh branch from the remote default branch (worktrees go under `~/.nimis/worktrees/`), or **Local** to work in your existing checkout. Pick a model and choose **Plan**, **Auto** (the default) or **Bypass**, then describe the task. Auto uses Claude Code’s classifier or gives Codex workspace writes and network access with approval for escalations. Existing Ask before tools and Accept edits selections migrate to Auto.
3. Let the agent work. When it asks a question or wants permission to run a tool, answer in the thread or on the [dashboard](docs/dashboard.md), where Nimis lists what needs you.
4. Check the agent's changes in the **Changes** tab, and use the **Browser** tab to try a local app.
5. Ask the agent to open a pull request. The thread links to it and shows its CI and review status. Nimis doesn't merge pull requests on its own.
6. When the work is done, choose **Settle** on the thread to move it into the sidebar's **Settled** group. By default, threads settle on their own once their PR is merged.

Claude Code is on by default. To use Codex, sign in to the Codex CLI and turn it on in **Settings → General → Providers**.

### Next steps

- **Find a setting** by typing everyday words, such as “dark mode” or “microphone”, in the search box in Settings or in the command palette (⌘K, Ctrl+K on Linux). Choosing one opens its page and marks it. This covers the computer you have open, not settings on [linked computers](docs/linked-devices.md).
- **Set up the assistant** in **Settings → Assistant**. It can split a large request across several threads and report back when they're done.
- **Pair your phone** in **Settings → Devices**. Turn it on and make it reachable over Tailscale, either with **Tailnet** or with **This computer only** behind `tailscale serve` (which gives the HTTPS address that voice needs). Open that address on your phone, choose **Pair a device** on the computer and enter the code on the phone. All paired devices can read shared threads and run commands here and on linked computers that allow control. Pair only devices you trust. For notifications, set a **Phone notification address (ntfy)** in **Settings → Notifications**.
- **Start a thread without a project** from **No project → +** in the sidebar, for tasks that don't need a repository.

## Learn more

Start with the [public guides](site/pages/start.md), [parallel work walkthrough](site/pages/parallel.md) or [agent reference](site/pages/agents.md). See [Privacy](site/pages/privacy.md) and [Terms](site/pages/terms.md).

The [documentation index](docs/README.md) lists every page:

- [The dashboard](docs/dashboard.md): what waits for you and what's ready to look at
- [Several accounts](docs/accounts.md): adding a second Claude Code or Codex subscription and choosing what runs on it
- [Conversations](docs/conversations.md): importing terminal sessions, switching providers, rolling back, side chats and threads without a project
- [The assistant](docs/assistant.md): memory, preferences, handoffs and wake-up alarms
- [Voice](docs/voice.md): hands-free conversations, read aloud and Even G2 glasses
- [Pull requests, issues and watches](docs/github.md): links, starting threads from issues, Commit & PR, re-reviews, conflict resolution, alerts and snoozing
- [Linked computers](docs/linked-devices.md)
- [Installing on macOS](docs/install-macos.md): signing, installing, updating and rollback
- [Nimis on Linux](docs/linux.md): installing, updating, Electron's sandbox and running from a checkout
- [Nimis tools for agents](docs/agent-tools.md): what agents can do, who can approve what, and every tool by task
- [Development](docs/development.md): commands, the browser sandbox, prompts and usage measurement

Contributing? Start with [AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md).

## License

[Apache License 2.0](LICENSE)
