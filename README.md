<img src="assets/icon-512.png" width="96" height="96" alt="">

# nimis

A desktop orchestrator for Claude Code: projects, threads that each run a Claude Code session, and a git worktree per thread.

## What works today

- **Projects**: add any local git repository. Each project has a worktree setup script.
- **Threads**: each thread runs a long-lived Claude Code session through the Claude Agent SDK. Follow-up messages go to the same session, and after a restart a thread resumes its stored session.
- **Resuming after a restart**: threads that were working when nimis quit carry on by themselves when it starts again, one after another. nimis checks the session's transcript to see what it had received: the session gets a short hidden note to carry on (checking first whether its last step finished), and messages you'd queued that it never saw are sent again. That includes a turn Claude Code started by itself, to report a background sub-agent or command that finished. A worktree thread that was still being set up is set up again in the same pass: if its worktree was created, the setup script runs again in it; if nimis quit while fetching or creating the worktree, whatever it left half made is removed (unless there's work in it) and setup starts over. Either way the first message then goes as usual. If nimis didn't quit cleanly during a resumed turn or setup, that thread isn't resumed a second time. Turn it off in Settings.
- **Worktrees**: a new thread can get its own branch and worktree, created from the freshly fetched remote default branch, and then runs the project's setup script inside it. Setup output streams into the thread.
- **Streaming**: replies stream in as Claude writes them and render as markdown, with highlighted code blocks and tables.
- **Attachments**: paste images or files into the composer, drop them on it, or pick them with the paperclip. They show above your text, where you can take them off before sending (hover one to preview it). Images (PNG, JPEG, GIF and WebP up to 5 MB) go to Claude as images; any other file, or a bigger image, is copied into nimis's own folder and Claude is given its path to read (outside the thread's folder, so in "Ask before tools" mode its Read asks first). Files can be up to 32 MB, 20 to a message, and a message can be only attachments. They show on your message in the chat: click an image to see it full size, or a file to open it. Queued messages keep theirs, and editing one can take them off or add more. They're kept with the thread's images and deleted with the thread.
- **Message queue**: a message sent while Claude is working waits in a queue above the composer instead of going to the session. Queued messages go one at a time, each as a turn of its own once the one before it ends. Drag them (or use the arrows) to reorder, edit them in place, or remove them; one being edited is held, along with the ones behind it, until you save or cancel. To send one early, **Steer** adds it to the running turn (Claude reads it after the step it's on, without stopping), and **Send now** stops the turn and any tool it's running, then sends it at once. The queue pauses, saying why, after you press Stop, when a turn fails or the session crashes, when the thread is settled, and when nimis restarts with messages queued; Resume sends the rest.
- **Approvals**: in "Ask before tools" mode, a tool call waiting for permission shows Allow/Deny on its card. You can switch a thread's permission mode while it runs. Even in "Bypass permissions", Claude Code's safety checks still ask before some risky calls (writes to `.git`, `.claude` or shell config files, a dangerous `rm`); the "Safety checks in bypass mode" setting can approve or reject those for you, so a thread doesn't wait while you're away. Your own `permissions.ask` rules and questions Claude asks you still ask (unless a safety check flags the same call), removals Claude Code recognizes as wiping your home folder or another top-level folder are rejected rather than approved, and each call the setting answered is marked "Auto-approved" or "Auto-rejected" in the thread.
- **Sub-agents**: each sub-agent Claude starts shows in the timeline with its real status (a background one stays running until it actually finishes), what it's doing, its tool calls, time and tokens. Open one to read its whole chat (its prompt, messages and tool calls, including sub-agents it started), live as it works; the Sub-agents button above the timeline lists them all, running ones first. A running sub-agent can be stopped on its own, or moved to the background so Claude carries on, and approvals it asks for say which sub-agent wants them.
- **What's running, and what needs you**: the top bar counts the threads doing anything (setting up, working, or running sub-agents or background commands), their agents working on a turn, and the sub-agents those are running; hover it for each thread. A thread whose turn is over while background work it started (sub-agents, Bash commands run in the background) still runs shows a half-filled circle and isn't done yet: it's done once that work has ended and Claude has reported on it. A thread that finishes, fails or wants an approval while you're elsewhere is highlighted in the sidebar with why (a folded project shows how many), the top bar's "need you" button opens the one that has waited longest, and nimis plays a chime and, while it's in the background, bounces its Dock icon once. Opening the thread clears it. Turn the sound or the bounce off in Settings.
- **Reasoning effort**: each thread has its own effort level (Low to Max), starting from the default in settings (Medium). You can change it at any time, including while a turn runs.
- **Plan usage**: on a claude.ai plan, the top right corner shows the usage limit closest to running out and how long until it resets. A tick in the bar marks where usage would be at an even pace through the window: the headroom up to it shows green when you're in reserve, and usage past it amber when you're over pace. Hover or click it for every limit, how far ahead or behind each one is, and where it's heading by the reset: at your recent pace (measured over up to the past two hours, held for as long as it was measured over, then the window's average) once there's 20 minutes of it to go on, or at the window's average otherwise. Once nimis has learned how your usage rises with cost (after the limit has gone up a few points a couple of times), each turn's summary estimates the turn's own share of it, like `~0.6% of 5-hour limit`; the title model's calls count toward what it learns. With an API key, turns show the session's cost instead.
- **Weekly usage kill switch**: optionally, nimis stops all work once a weekly plan limit (the overall one or a model's) reaches a percentage you pick in Settings. It stops every thread's session, which ends running turns along with their sub-agents and background tasks, and each thread it stopped says why in its timeline. Until the limit resets, or you raise or turn off the setting, nimis refuses new messages and threads (yours and agents'), leaves queues paused and names no threads. Usage is reported as a whole percentage point is crossed, so it can stop up to a point late. It's off by default, and unavailable with an API key, which reports no plan usage.
- **Thread names**: Haiku names each thread from its first message, names it again once the first turn shows what the work is, and checks the name at 3, 6, 12, 24… messages, renaming the thread only if it has moved on. Names are kept short: up to 4 words by default, set by Name length in Settings. Alongside the name, Haiku suggests an even shorter branch name (up to 3 words), which a new worktree's branch and folder take when it arrives within a few seconds; otherwise they're named after the title, or, if Haiku hasn't named the thread yet, after the first few words of the first message that aren't filler ("fix the flaky test" becomes `fix-flaky-test`), never cutting a word in half, with "-2", "-3"… added when a branch, worktree or folder already has that name. Rename a thread yourself (double-click its title, or right-click it in the sidebar) and nimis leaves the name alone; Regenerate, or saving an empty name, hands naming back. Turn automatic naming off in Settings.
- **Browser**: each thread has a browser panel (the globe in its header) beside the chat, with an address bar and a live page you can click and type into. The thread's Claude Code session gets browser tools (navigate, snapshot, screenshot, click, type, press a key, scroll, evaluate, wait, console messages) that act on that same page, so you watch it work and can take over; the panel opens by itself when Claude first uses it. The tools ask for approval like any other. Screenshots it takes, like any image a tool returns (a Read of a picture, another browser tool's screenshot), show under the tool call in the chat; click one to see it full size. Threads in a project share cookies and storage, so a login to your dev server carries over. Pages can't open windows, ask for permissions or download files, and are closed when the thread is settled or deleted (or nimis quits).
- **Opening a thread's folder**: the buttons beside the branch in a thread's header, and its right-click menu in the sidebar, open its worktree (or the project folder, for a thread without one) in Finder, your editor or your terminal. Choose the editor (VS Code, Cursor or Zed) and terminal (Terminal, iTerm or Ghostty) in Settings, or give a command of your own, which runs in your login shell in that folder with the folder's path as its last argument.
- **Changes**: the diff button in a thread's header opens a panel beside the chat with what the thread has changed in its worktree: the commits since its branch started from the remote's default branch (where it forked from it, as last fetched, so merging or rebasing onto newer work doesn't count that work as the thread's), and what isn't committed yet, including untracked files the repository doesn't ignore. Each file shows its `+/−` counts; open one for its highlighted diff. The net total (`+120 −34`) shows on the thread's sidebar row and in its header, counted again after each tool call and turn, and every few seconds while the panel is open. A thread in the project folder shows the folder's uncommitted changes, whoever made them, and no total. nimis only reads here; it never changes anything in the checkout.
- **Stop, rename, delete**: deleting a thread can also remove its worktree and branch. Git refuses if the worktree has uncommitted changes, and branches with unmerged work are kept.
- **Snoozing**: snooze a thread (the alarm clock in its header, or Snooze in its right-click menu) to put it out of the way for a while: it moves to its project's Snoozed group, which shows when each one comes back, and keeps working meanwhile. While snoozed it doesn't call you over when it finishes. When the time is up it returns to the top of its project's threads and needs you the way a finished thread does (highlighted, with the chime and bounce), which opening it clears like any other; there's nothing extra to dismiss. It comes back early when it asks for an approval or you write to it (and one already waiting for an approval can't be snoozed), and Unsnooze brings it back by hand; messages from other threads' agents don't wake it. Snoozes that end while nimis is closed are caught up on at launch. The lengths offered (1 hour, 3 hours, 1 day, 3 days and 1 week to start with) are set in Settings; type one like `45m`, `2h`, `1d` or `1w` to add it (Save adds one you typed but didn't add).
- **Settling**: settle a thread you're done with (the check on its row when you hover it, its right-click menu, or the header) and it moves to its project's Settled group, with its session stopped. Unsettle it from there, or just reply to it. After 3 days settled, nimis deletes it in the background with its worktree and branch, as Delete would: a worktree with work that would be lost is kept, and the thread says why. Change the delay or turn cleanup off in Settings.

- **Links**: nimis links the GitHub issues and PRs and Jira tickets a thread works on, each marked as "implementing" or "reviewing". It finds them in your messages (GitHub URLs, `owner/repo#12`, `#12` after a word like "issue", "PR" or "fixes" (a bare `#2` is usually an item in a list) in the project's GitHub repository (the one `gh` uses, so a fork's upstream), Jira URLs, and Jira keys like `ABC-123` once it knows your Jira site), in the `gh pr` and `gh issue` commands the thread runs on one PR or issue (`view`, `diff` and `review` mean reviewing; `edit`, `ready` and `merge` mean working on it), in the PR `gh pr create` opens, in GitHub and Atlassian MCP calls on one PR, issue or ticket, and in a Jira key in the thread's branch. Subagents' calls don't count, since reviewers and explorers read plenty that isn't the thread's. Making or changing a PR it was reviewing (`gh pr create`, `edit`, `ready`, `merge`) upgrades the link to working on it, never the reverse; mentioning it doesn't. Links you add, change or remove yourself are left alone, and a removed link isn't brought back unless you add it again. Jira tickets open on the Jira site in Settings, which nimis fills in from the first `https://<site>.atlassian.net` link in your messages or the thread's Atlassian tool calls. Turn automatic linking off in Settings.

  nimis asks GitHub, through your own `gh` login, for the state and title of the issues and PRs linked to unsettled threads every few minutes and after each turn, and links the PR opened from a thread's branch as one it's working on. A `#12` linked as an issue becomes a PR if GitHub says it's one. Links already merged or closed aren't asked about again. Without `gh`, or logged out of it, links just keep the state nimis last saw; nimis tries again every 15 minutes. Jira tickets keep the status their Atlassian tool calls showed.

  When every PR linked to a thread has been merged or closed, nimis settles the thread once it isn't working on anything and has no messages queued, and the chat says why ("Settled because #12 was merged"). It only does this when it sees a PR go from open to merged or closed, so linking a PR that's already merged, or unsettling the thread afterwards, doesn't settle it. Turn this off in Settings.

  A thread's links show as chips under its title (`#12` for the project's own repository): click one to open it in your browser, or use its menu to copy the link, mark it as reviewing or implementing, or remove it, and **+** to link one by URL, `owner/repo#12`, `#12` or ticket key. A sidebar row shows the thread's PR (or first link) and how many it has. The chat shows where each was linked, and GitHub issue and PR and Jira ticket URLs in messages show as compact chips that open in the browser.
- **nimis tools for agents**: every thread's session has a `nimis` MCP server, so its agent can see and steer your other threads: list projects and threads, read a thread's status, links and last few messages, start a thread (in a new worktree by default, at a permission mode no more permissive than its own: your default, lowered to its own if needed, unless it picks a lower one), send a thread a message (noting which thread sent it), stop its turn, settle or unsettle it, rename it, link, unlink or re-role an issue, PR or ticket, and check plan usage. It can't delete threads, or send a message to or stop its own thread. Settling its own thread happens once its turn ends, unless the turn fails or is stopped, or a message arrives first. The calls need approval like any other tool's in "Ask before tools" mode.

Planned next: snoozing, and other cleanup tools.

## Running it

```sh
npm install          # also downloads the Electron binary
npm run dev          # the desktop app, with hot reload
npm run build        # production build into out/
npm run typecheck
npm test             # Vitest: backend flows with the fake agent, git against temporary repos, timeline logic
```

### Running nimis from a branch

When you build nimis with nimis, run it from its own copy rather than from your checkout, so edits and thread worktrees never change the app you're using:

```sh
npm run relaunch               # build main as it is on origin, quit nimis, start the new build
npm run relaunch -- my-branch  # the same for another branch
npm run relaunch -- old --force  # relaunch even if that code is older than nimis's database
```

In the app, Settings → **Run from a branch** does the same in two steps: Build, then Relaunch now. nimis builds into one of two copies in `~/.nimis/app` (`NIMIS_RUN_DIR` to change it), never the one it's running from or the last one it launched, and only quits once the build has succeeded; threads that were working carry on in the new one. Every branch shares your database, so nimis asks before running code that's older than it or changes it differently from the code that last ran it. Only one nimis runs at a time.

`npm run relaunch` refuses while a nimis it can't ask to quit has the database open, such as one from before relaunching existed: quit that one yourself, then run it again.

The app keeps its database at `~/Library/Application Support/nimis/nimis.db`, and the images tool calls return and the files you attach in `images/` beside it, a folder per thread that's deleted with the thread. New worktrees go to `~/.nimis/worktrees/<project>/<thread>` by default; you can change the folder and the branch prefix in Settings.

## Browser sandbox

The sandbox runs the real backend in plain Node and serves the UI to any browser, so it can be tested with agent browsers (or by hand) without opening the desktop app.

```sh
npm run sandbox:fake   # scripted fake agent: no tokens, deterministic
npm run sandbox        # real Claude Code sessions; new threads default to Haiku 5.5
# → prints its URL: http://127.0.0.1:4791, or the next free port   (--port to insist on one, --dir to use another data folder)
```

- All sandbox state lives in `.sandbox/`, which is gitignored: the database, a seeded `demo` repository and the worktrees. Delete the folder to start over.
- Several sandboxes can run at once, such as one per worktree. Without `--port` each takes the first port from 4791 up that nothing is listening on, on IPv4 or IPv6, and prints its URL. With `--port` it refuses to start if that port is taken.
- Each data folder is locked to one running sandbox (`.sandbox/sandbox.lock`). A second sandbox in the same checkout refuses to start and names the first one's URL (or says it's still starting); give it its own folder with `npm run sandbox:fake -- --dir .sandbox-<name>`. The lock is an OS file lock, so it's released when the sandbox exits, even if it's killed.
- "Add project" asks for a path with a prompt dialog instead of a folder picker. Opening a folder in Finder, an editor or a terminal only logs what it would run.
- The browser panel shows pages in an iframe, and a stand-in (`src/sandbox/fakeBrowser.ts`) answers the browser tools from the page's HTML: snapshots and link clicks work, screenshots are a placeholder, and it can't run JavaScript. The sandbox serves a demo shop at `/browser-demo/` to browse. Sites that refuse to be framed show blank.
- The alert sound is turned off each time a sandbox starts: agents drive sandboxes in nimis's own browser, where the chime for every fake turn would play while you're working elsewhere. Turn it back on in Settings to test it.
- Vite hot reload works for UI changes. Restart the sandbox after changing backend code (`src/main`, `src/sandbox`).

With `--fake`, threads are also named by a fake title model (`src/sandbox/fakeTitler.ts`), which takes about a second and uses the first few words of the latest message (as many as Name length allows), and the first three for the branch. The fake agent (`src/sandbox/fakeRunner.ts`) acts like a claude.ai plan login, reporting usage limits as turns run. Start it with `npm run sandbox:fake -- --api-key` to act like an API key login instead, which reports no plan usage. It reacts to words in each message:

| Word in the message | What the fake agent does |
| --- | --- |
| `tools` | Calls Bash and Edit in one message, each needing approval in "Ask before tools" mode. In a worktree thread the Edit really adds a line to the worktree's `README.md`, so the Changes panel has something to show. |
| `tool` | Calls Bash. In "Ask before tools" mode this raises an approval card. |
| `safety` | Runs two commands that trip Claude Code's safety checks in every mode: a write to a git hook and `rm -rf ~/`. In "Bypass permissions", the "Safety checks in bypass mode" setting answers them (Approve still rejects the second). |
| `agent` | Runs two sub-agents at once: one in the foreground that starts a nested one, and one in the background whose Bash call needs approval in "Ask before tools" mode. The turn ends when the foreground one is done; the background one reports back in a turn of its own. Add `slow` to give yourself time to stop one or move it to the background, or `broken` to make the background one fail. |
| `background` | Runs a Bash command in the background and ends the turn while it runs. About 6 seconds later (30 with `slow`) the command finishes and the session reports it in a turn of its own. |
| `slow` | Takes about 8 seconds, so you can test Stop, the queue and steering (and, with `agent`, stopping a sub-agent or moving it to the background). A message steered into the turn is answered at its end with "Noted while working: …". |
| `fail` | Ends the turn with an error result. |
| `apierror` | Ends the turn with an API error, the way a rate limit or overload does. |
| `crash` | Ends the whole session with an error, like a Claude Code process that dies. |
| `long` | Streams a long markdown reply, for testing streaming and scrolling. |
| `essay` | Streams a reply five times as long, with a code block and a table in each part, for measuring how the window keeps up with a long stream. |
| `link` | Reviews PR octo/demo#12 with `gh pr view`, has a subagent read octo/other#99 (not linked: subagents' reads aren't the thread's), opens PR octo/demo#13 with `gh pr create`, and reads Jira ticket DEMO-7 through the Atlassian MCP, which also teaches nimis the Jira site. Each call needs approval in "Ask before tools" mode. |
| `mcp` | Calls nimis's own MCP tools through the same code a real session's `nimis` server runs: links octo/demo#21 as "reviewing" (`mcp__nimis__link`), then lists the threads (`mcp__nimis__list_threads`). Each call needs approval in "Ask before tools" mode. |
| `openpr` | Opens a PR from the thread's branch with `gh pr create`, in a fake GitHub. With `--fake`, the demo repository's `origin` is a local bare repository that nimis takes for octo/demo, where octo/demo#12 and #21 are open PRs, and nimis checks linked PRs every 10 seconds. |
| `mergepr` | Merges the thread's open PR with `gh pr merge`, in the fake GitHub, then reads it back with `gh pr view`. Each call needs approval in "Ask before tools" mode. Once the turn ends, nimis settles the thread if all its PRs are done. |
| `closepr` | Closes the thread's open PR with `gh pr close`, the same way. |
| `browse` | Drives the thread's browser with the real browser tools: opens the sandbox's demo shop, reads it, follows its About link and takes a screenshot, each needing approval in "Ask before tools" mode. |
| `notitle` | Makes the fake title model fail when it names the thread. |
| `quiet` | Moves no usage limit by a whole point, so Claude Code sends no usage report for the turn. Every other completed turn adds 4 points to the 5-hour limit and 1 to the weekly one. |
| `burn` | Adds 30 points to the weekly limit instead of 1, to reach the weekly usage at which nimis stops all work (see Settings). The weekly limit starts at 15% and starts over once a turn would take it past 100%, so a third `burn` wraps it round: set the threshold below where two land (75%), or follow them with ordinary turns. |
| anything else | Echoes the message back, with `[image]` for each attached image and the paths of attached files. |

The fake sandbox also shows Settings → Run from a branch, with a build that only pretends (`src/sandbox/fakeRelaunch.ts`): a branch name containing `fail` fails to build, one containing `old` builds code older than the database, and Relaunch only logs.

## Layout

```
src/shared/types.ts       types shared by every layer, including the NimisApi contract
src/main/                 backend: SQLite store, git and worktrees, Agent SDK runner, Electron entry
  api.ts                  transport-independent handlers behind window.nimis
  backend.ts              threads, sessions, approvals, worktree setup
  relaunch.ts             building a branch into ~/.nimis/app and relaunching into it
  mcp.ts                  the nimis MCP server's tools, given to every thread's session
  github.ts               asks GitHub (through gh) about linked issues and PRs and the PRs from threads' branches
  browser.ts              BrowserHost, what the backend and the browser tools need from a host's embedded browser
  browserTools.ts         the browser tools, an in-process MCP server each session gets
  electronBrowser.ts      the desktop app's BrowserHost: a WebContentsView per thread, driven over the DevTools protocol
src/preload/              Electron bridge: window.nimis over IPC
src/renderer/             React UI (shadcn/ui + Tailwind CSS); httpBridge.ts provides window.nimis over HTTP in the sandbox
  src/components/ui/      shadcn/ui components, added with `npx shadcn@latest add <name>`
  src/components/ai-elements/  Vercel AI Elements (conversation, message, tool, prompt input), adapted for nimis
src/sandbox/              browser sandbox server, fake agent, title model and GitHub
scripts/relaunch.ts       `npm run relaunch`
```
