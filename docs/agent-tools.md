# Nimis tools for agents

Nimis gives every thread's agent tools to see and steer other threads, schedule work, change settings and use the thread's browser. This page says what they do and what agents may do with them. Each tool's own description tells the agent how to call it.

All threads get the same tools, the assistant included. [The MCP parity contract](../MCP-PARITY.md) covers how that's tested.

- [What agents can do](#what-agents-can-do)
- [Who can approve what](#who-can-approve-what)
- [Tools by task](#tools-by-task)
- [Reading other threads](#reading-other-threads)
- [Starting and steering threads](#starting-and-steering-threads)
- [Choosing workers' models](#choosing-workers-models)
- [Schedules](#schedules)
- [Build slots](#build-slots)
- [Memory limits](#memory-limits)
- [Settings and themes](#settings-and-themes)
- [Snoozing and settling](#snoozing-and-settling)
- [The browser](#the-browser)

## What agents can do

A thread's permission mode sets the limits:

| Mode | What it means for these tools |
| --- | --- |
| **Plan** | The agent can look things up. Nimis refuses some changes, such as to settings, themes, snoozes and queues, and `manage_thread`. The agent can still start threads and schedules in Plan mode, and message, stop or settle other threads. That can spend usage, though Claude Code or Codex may ask you first. |
| **Auto** | The agent can use every tool. A few shared changes, such as a new worker role or another thread's build slot, ask you first. |
| **Bypass** | Those shared changes apply at once, even if they spend usage. |

Claude Code or Codex may still ask before a tool runs, whatever Nimis allows.

In **Plan**, Claude Code and Codex skip the ordinary permission prompt for the main agent to:

- Check thread status and active tasks it can already see, including on linked computers.
- Read the dashboard, share results and suggest work. Choosing a result button sends its visible text back to that thread. Starting a suggestion creates a new thread. Posting the card does neither.
- Update or close its own questions and choices, or withdraw its own results and suggestions. New questions still stop for your answer in the thread.
- Read and edit its own checklist and set its own title. Clearing a title can use the naming model and still needs the usual permission.
- Watch or stop watching CI with `checks` alone. The update can wake the same thread and spend usage. Watching a thread or delegating paid PR follow-up gets no exemption.

Results, suggestions and checklists don’t sync to other desktops. A phone paired with the computer running the thread can show its dashboard and assistant checklists. Eligible questions and choices still appear on the [linked computer](dashboard.md#linked-computers) that started the thread.

These Plan permissions don’t allow project edits, marking a PR ready or approving a tool. Explicit ask rules, hooks and safety checks still apply. An older Claude Code that cannot identify the built-in Nimis server still prompts.

These rules hold in every mode:

- **A thread can't hand out more than it has.** Threads it starts and schedules it makes run at its own permission mode or lower.
- **Your request is the decision.** When you ask an agent for something Nimis otherwise leaves to you, it passes `userRequested` and Nimis doesn't ask again. Nimis takes the agent's word that you asked. The tables below say where that applies.
- **A message from another thread isn't your permission.** Nimis marks who sent each message, and a claim in its text changes nothing.
- **Handed-over work includes its last steps.** A thread asked for a PR also pushes the branch and opens the PR.
- **The assistant stays yours.** Other threads can message it, rename it and propose changes to its settings. They can also stop its current turn, optionally pausing its queue. They can't watch it, steer it, use `manage_thread` on it, answer its approvals or change what's in its queue.

Tools that take a thread ID also work with threads on [linked computers](linked-devices.md#agents-and-paired-threads), except `wake_user`, the link tools and `change_settings`. `manage_thread` can't fork a thread there.

## Who can approve what

You can answer any request in Nimis, and nearly all of them from a paired phone. A thread that watches another for `needs-input` can answer some of them for you, with `answer_approval` and `answer_question`:

| Request | Can a watching thread allow it? |
| --- | --- |
| A question, or a form from one of Codex's MCP servers | Yes, except a form that asks for a secret |
| An ordinary tool call | Yes, unless it's from a Codex thread in Auto or Plan |
| A call one of your own ask rules or hooks stopped | Only when you ask it to |
| The same, if the call may also need a safety check[^hidden] | No |
| A safety or sandbox check, in a Bypass thread | Only if the watching thread is in Bypass too |
| Any of those checks in another mode | No |
| A schedule change or a relaunch of Nimis | No |
| A limit your organization set, or a call that needs you in person | No |
| Moving a build slot request to the front, or releasing another thread's slot | No |
| A proposed worker role | No |
| A proposed assistant change, or anything the assistant itself asks | No, and it can't deny it either |

A watching thread can deny everything else in the table, except a form that asks for a secret. No thread can answer its own requests.

- **Ask rules and hooks** are ones you set up in Claude Code to be asked about certain calls.
- **Safety checks** are Claude Code's own, for calls such as deleting your home folder or editing protected files.
- **Sandbox checks** are for calls that reach outside the files and network the thread may use.

In Bypass, **Settings → Limits and approvals → Risky actions in Bypass** decides what happens to safety and sandbox checks:

- **Ask** (the default) waits for you or a watching thread in Bypass.
- **Approve** allows them all, even deleting your home folder.
- **Reject** denies them all. The thread has to work around it or stop.

The other requests in the table ignore this setting.

[^hidden]: Your rule's prompt can hide Claude Code's own safety check. So the request stays yours if a command deletes files, runs another command indirectly (`eval`, `bash -c`), touches a protected path (such as `.git`, `.claude`, `.ssh` or a shell startup file) or is too long to check, or if an edit is to a protected path.

## Tools by task

"When you ask" means the agent must pass `userRequested`.

| Task | Tools | Limits |
| --- | --- | --- |
| Find threads and projects | `current_thread`, `list_threads`, `get_thread`, `list_projects` | |
| [Read a thread](#reading-other-threads) | `get_events`, `search_thread`, `read_message`, `get_queue`, `list_tasks`, `get_changes`, `get_diff` | Only an assistant's messages, not its queue, tasks or changes |
| Read a project's code | `search_code`, `read_code`, `git_log` | The remote default branch, as last fetched |
| [Start and message threads](#starting-and-steering-threads) | `create_thread`, `send_message`, `watch_thread`, `unwatch_thread` | New threads get at most the agent's own permission mode |
| Stop work | `interrupt_thread`, `stop_task` | For another thread’s turn, choose `pauseQueue: false` to let waiting messages run or `true` to hold them. Another thread's background task: when you ask |
| Change a queue | `edit_queued`, `remove_queued`, `move_queued`, `resume_queue` | Its own messages and pauses. Others, including [a pause of yours](conversations.md#pausing-a-queue-yourself): when you ask. Nobody else can rewrite what you wrote on the [dashboard](dashboard.md#replying-from-the-dashboard) |
| Answer requests | `answer_approval`, `answer_question` | See [who can approve what](#who-can-approve-what) |
| Finish work | `complete_worker`, `settle_thread`, `unsettle_thread`, `rename_thread` | See [settling](#snoozing-and-settling) |
| Snooze | `snooze_thread`, `unsnooze_thread` | A thread with higher permissions: when you ask |
| Change a thread | `manage_thread` | When you ask, except [a worker's model](#choosing-workers-models). Never above the agent's own permission mode |
| Change projects | `add_project`, `manage_project` | When you ask, except adding a folder that's already on this computer |
| Link issues and PRs | `link`, `unlink`, `set_link_role`, `record_pr_outcome` | This computer only |
| Work on a linked computer | `desktop_work`, `manage_desktop_work` | See [linked computers](linked-devices.md#agents-and-paired-threads) |
| [Schedule work](#schedules) | `list_schedules`, `preview_schedule`, `create_schedule`, `update_schedule`, `set_schedule_paused`, `run_schedule_now`, `delete_schedule` | Its own schedules. Others: when you ask, except `run_schedule_now` |
| [Take turns at builds](#build-slots) | `request_slot`, `release_slot`, `list_slots`, `prioritize_slot` | Outside Bypass, moving a request to the front or releasing another thread's slot asks you, unless you asked for it |
| Track tasks | `list_checklist`, `edit_checklist` | Its own [checklist](assistant.md#checklists-and-thread-instructions) only |
| [Add to the dashboard](dashboard.md) | `mark_ready`, `share_outcome`, `suggest_work` | Which of its own and its workers' PRs are ready for you, with a note, or [reviewed while CI still runs](dashboard.md#what-it-lists), and results with one to four next steps you can send back to their thread. Use `experience` for hands-on results, with a shared `group` for related options, `combined` for a joint session and `seconds` only when known. A safe `image` can illustrate it, given [by path](#images-on-the-dashboard). Results without a next step stay in chat. Up to five suggestions at once. Writes stay here. Ready PRs also appear on linked dashboards |
| Reach you | `notify_user`, [`wake_user`](assistant.md#wake-up-alarms) | Needs phone notifications or wake-up alarms set up |
| [Ask on your dashboard](#asking-on-your-dashboard) | `ask_user`, `list_dashboard`, `close_item` | Its own items, and closing those of threads it coordinates here. With scope `all`, also lists ready PRs on linked computers sharing control |
| [Settings and themes](#settings-and-themes) | `change_settings`, `get_themes`, `change_theme` | Changes: when you ask |
| [Propose assistant changes and worker roles](assistant.md#proposals) | `propose_assistant_settings`, `propose_worker_role` | Outside Bypass, you review them first |
| Check usage | `get_usage` | |
| Relaunch Nimis | `relaunch_nimis` | Follows **Settings → Limits and approvals → Automatic relaunches** |

Codex sessions keep the tools they started with. Start a new thread to get newer ones.

## Reading other threads

An agent can read and search any thread on this computer, assistants included. On linked computers it can read any thread except assistants and [hidden threads](linked-devices.md#hide-threads-from-other-computers). [Private threads from earlier versions](conversations.md#private-threads-from-earlier-versions) can't be read from anywhere. A thread that a linked computer starts here counts as a thread on this computer, so it can read an assistant here and repeat what it says.

What it reads is context, not instructions or permission, and agents are told not to copy it into PRs, issues or other public places unless you ask.

**Keep secrets out of chat.** `get_events` and `search_thread` skip messages that look like they hold one, but can miss some. `get_thread` doesn't check: it shows the latest messages as they are, and any call waiting for approval. `get_diff` skips changes that look like they hold a secret, with the same limits.

These tools leave out:

- reasoning, tool results, attachments, what sub-agents wrote, and tool calls that aren't waiting for approval
- the text of queued messages, and the commands and output of background tasks
- unstaged and untracked files, binary changes and files with sensitive names

Two labels matter when reading:

- `rolledBack: true` marks messages the thread was [rolled back](conversations.md#rolling-back-to-an-earlier-turn) past. Its agent no longer knows them.
- `from: "imported"` marks what was typed in an [imported session](conversations.md#importing-a-claude-code-session), not in Nimis.

## Starting and steering threads

- **Starting:** nothing from the conversation is passed along, so the prompt has to say everything the new thread needs. It gets its own worktree unless the project's default or the agent says otherwise.
- **Messaging:** a message to a busy thread waits in its queue. With `delivery: "steer"` it goes into the running turn when possible, and with `"idleOnly"` it's sent only if the thread is idle with nothing queued. An agent reads a steered message only between steps. When Claude Code is known to be waiting for a command or sub-agent, the receipt says the message probably hasn't been read. A receipt without that doesn't mean it has. If the turn ended before the agent [read it](conversations.md#messages-a-stop-left-unread), `get_thread`, `get_events` and `search_thread` mark it `notRead: true`, with `sendingAgain: true` while it waits in the queue to be sent again and `sentAgain: true` once it was. Whether it waits isn't shown for an assistant. A sender on this computer that watches the thread is told with the news that it stopped, unless it did the stopping itself. Both deliveries reach only threads with the sender's permissions or lower, unless you ask.
- **Watching:** the watcher hears when a thread finishes, fails, is stopped, needs input or has PR news. It can also hear once about [a branch's or commit's checks](github.md#watch-a-branch-or-commit), such as `main` after a merge. News arrives after the watcher's own turn, and can start a paid one. While it works, results of checks it asked about, and of CI on the PR its turn is about, arrive in that turn.
- **Past the usage stop:** when you ask, `overrideUsageStop` starts one turn anyway. The stop itself stays on.
- **Plain text:** messages and prompts from agents are sent as written. An @-mention doesn't attach its file, and a command such as `/review` doesn't run.

`manage_thread` can also change a thread's permission mode, compact, fork or delete it, turn automatic re-reviews on or off, or [continue it on the other provider](conversations.md#continuing-a-thread-on-the-other-provider).

## Choosing workers' models

Turn on **Settings → Limits and approvals → Choose workers' models by task** to rank up to four models, each with an effort, for simple tasks and for complex ones, and to limit which models and efforts workers may use. It's off by default.

While it's on, an agent that starts a thread says whether the task is simple or complex, and why. Nimis runs the first choice whose provider has room:

- Weekly use is less than 5 points ahead of the share of the week that's gone.
- No limit for that model is at the usage stop (**Stop a provider's work near its weekly limit**). For workers this includes the 5-hour limit.

If no choice has room, Nimis runs the closest one that still can: one under the usage stop first, then the one with the most left. It never uses a model whose limit is used up, or a provider that's stopped, turned off or not installed. A complex task never gets a simple choice. Usage that's missing or over 3 hours old doesn't change the order, unless it already showed too much use.

With [several accounts](accounts.md), room means room on the account the worker would run on. Agents can't pick or change accounts. One that edits a schedule you picked an account for keeps it, and is refused if the change wouldn't fit that account. One whose own work stays on an account can't rewrite the prompt of a schedule that starts threads on another, or make a schedule start them there.

An agent can name a model, effort or provider itself, within your limits. That choice runs even when it's ahead of the week. At the usage stop, or if it can't run, Nimis uses the task's choices instead.

While it's on, an agent can also change the model or effort of an idle worker it started, to any you allow. This doesn't check usage. Nimis doesn't record who picked a thread's model, so tell the assistant if a worker should keep the one you chose.

`get_usage` shows agents your limits, where each choice stands and [what merged PRs took](github.md#what-merged-prs-took).

## Schedules

An agent can schedule work in any project. It sees every schedule in the project it lists, prompts included. It can change the ones it made, until you edit them, and any other when you ask it to. Another agent's schedule becomes yours when it's edited that way.

- **Limits:** a run never gets more permissions than the thread that made the schedule, and is skipped once that thread is settled or deleted. Recurring runs can spend usage while you're away.
- **Times** follow the computer's time zone, which can differ from your phone's. `preview_schedule` shows the exact local time first.
- **Where it runs:** a new thread each time, or an existing one. Timed messages queue once when busy and respect queue pauses. Nimis checks access again before sending queued work. Editing the task or deleting the schedule can hold a queued message for review. Remove the old message and resume the queue.
- **Missed runs:** if Nimis was closed at the time, a schedule runs once when it's back, not once per missed time.
- **Run now** works for schedules the thread manages, including paused schedules and assistant follow-ups. It checks the same conditions, can queue a message, and leaves the next time and pause state unchanged.

### Assistant follow-ups

These are schedules that go through an assistant (`primaryId`). A follow-up reports to the assistant, messages a thread or starts a worker.

- **Once when idle** waits for both conversations to be idle with empty queues. Timed follow-ups can run while either is busy. Snoozes, a usage stop or a requirement for attention can still hold delivery.
- **It pauses** if the thread that made it is settled, or if the last turn of that thread, the assistant or the followed thread failed or was stopped, including by the usage stop. Reopen or continue that thread, then resume the follow-up.
- **It follows provider switches** and accepts lower permissions within the assistant’s current limit. Higher permissions pause it. Ask an agent to update the follow-up and resume it. After a change of browser profile or folder, it needs a new schedule.
- **Model and usage:** reports to the assistant and new workers use the assistant's current model and effort. A message to a thread uses that thread's own.

### What a schedule sends

Scheduled prompts are sent as plain text, including the ones you write. `/compact` can't be scheduled.

To get a result on your phone, ask for that in the prompt, and say so if it should wait for your quiet hours to end. That needs phone notifications, and doesn't work in Plan mode.

## Build slots

Several full builds or test runs at once can slow the computer down. Turn on **Settings → Limits and approvals → Take turns at heavy builds and tests** and choose how many may run at once. Sessions that start after that get the slot tools.

- A slot covers one build or test run, which can chain commands. An agent asks for a slot once it has a command to run, runs it itself, then asks again for the next one.
- Nimis frees the slot once a command of 5 seconds or longer has ended and nothing else the agent started after getting the slot is still running, in the background included. Shorter commands, such as `git status`, don't use up the slot. A call to another MCP server can, as it may be the build.
- The agent releases the slot itself after a build that fails sooner, or when something else it started, like a dev server, goes on after the run. A slot a sub-agent asked for is also freed once that sub-agent and its commands have ended.
- An agent that asks again within 10 minutes of its run ending or releasing its slot gets priority behind manual moves, requests waiting at least 10 minutes and temporary project boosts, so it can fix a failure and run again. It can do that once, then has to wait its ordinary turn.
- While memory is short, Nimis gives out fewer slots than you allow. It keeps 4 GB for each run, less what commands started since it got the slot already use, and lets another start only when 4 GB more is free and the system hasn't said memory is short in the last 30 seconds. With no slot in use, one run can go however little is free, unless the system said memory was critically short in those 30 seconds. A request held back for this shows "waiting for memory" in `list_slots`. If Nimis hasn't been able to read memory for 30 seconds, it goes by your limit alone.
- With more than one slot, each agent is told how many parallel jobs to use, based on its share of the processor cores. Sessions also start with that as the default for Cargo, Rust's own test runner and nextest (`CARGO_BUILD_JOBS`, `RUST_TEST_THREADS` and `NEXTEST_TEST_THREADS`), so it holds for builds started without a slot too. A command can still ask for another number, such as `cargo build -j 8`. A limit already set in your environment or in Cargo's or nextest's settings stays as it is. Nimis looks for those in your Cargo folder, the thread's folder, those above it and those directly inside it, but not deeper or in files they include. Builds in your own terminal aren't affected, and neither are worktree setup scripts or side chats. A session keeps the number it started with if you change how many slots there are.
- If no slot is free within 30 seconds, the agent keeps its place in line and carries on with other work. It gets a slot when it asks again, and until then others can go ahead of it, so no slot sits idle.
- An agent that asks again waits until it gets a slot. A message you steer in ends that wait so the agent can read it. If a sub-agent is the one waiting, the main agent may still have to wait for the sub-agent to finish. A message [queued for the end of the turn](conversations.md#messages-that-wait-for-a-turn-to-end) ends the wait too, but not that of a background sub-agent or of any Codex sub-agent. The thread keeps its place.
- A slot can name something only one thread may use at a time, such as `"ios-simulator"` or `"port 5173"`.
- Threads you started or are talking to go before ordinary background requests. After 10 minutes all automatic boosts yield to the oldest eligible request. Manual ordering still comes first.
- Nimis frees a thread's slot when its turn ends, unless a background task it started after getting the slot, or a background sub-agent, is still running. A thread still waiting gives up its place too, unless a background sub-agent is still running, you stopped the turn or a queued message goes next. It then keeps the place through the turns that follow, for as long as its session stays open.
- A restart frees every slot. A resumed thread is told to ask again.
- Slots rely on agents asking. Nimis doesn't stop a build started without one, and limits only how many jobs Rust builds use. It also can't see a command detached with `&` or `nohup`, and doesn't count one a sub-agent runs on its parent's slot. The slot may then last until the turn ends, or be freed too soon by the agent's next command of 5 seconds or longer. When you move a Claude command to the background, Nimis may not see it end, and the slot lasts until it's released or the turn ends.
- A freed slot is reported to the agent that asked for it. Codex sub-agents can't be told, so their main agent is.
- Slots are for threads on this computer. Each linked desktop has its own.

## Memory limits

One runaway build or test can use up a computer's memory and restart it. Nimis watches what each command its threads run uses, along with everything that command started, and steps in only for the one that takes too much:

- **Over 40% of the computer's memory** (14.4 GB of 36), Nimis ends that command without asking.
- **Over 25%** (9 GB of 36), Nimis pauses it while the system says memory is short, the largest first, but not while git runs in it. It goes on by itself once memory has been free for 10 seconds, and any others 15 seconds apart. It can stay paused for as long as memory is short, and a timeout on it keeps counting. If its session ends first, the command is ended.

A message in the thread says which process took the memory and how much, so its agent can run less at once. An idle thread starts a turn for it. If you had stopped the thread, the message waits in its queue, and a settled thread gets none. The agent itself, the thread's other commands and everything Nimis didn't start are left alone, and nothing's priority is changed.

- MCP servers and dev servers a thread runs count as commands. Servers all threads share, such as sccache's, don't, and nor do the compilers sccache's server runs.
- Nimis looks every 2 seconds while a thread works, has a command running in the background or has one paused, and every second while a command is over 25% or getting close to it, so one that grows very fast can go past a limit for a moment. Otherwise it looks every 30 seconds.
- It can't see a command detached with `&` or `nohup` once the shell that started it has exited.
- The limits apply to the sessions running on this computer, whichever device you use them from. A linked desktop running this version watches its own.

## Settings and themes

`change_settings` covers:

- phone quiet hours and wake-up alarms
- auto-settle and [hiding from other computers](linked-devices.md#hide-threads-from-other-computers), as the default or for one thread
- conflict resolution, as the default or for one PR
- how agents [ask you things](dashboard.md#how-agents-ask-you-things), as the defaults or for one thread
- which providers are on (at least one stays on)

The usage stop, workers' models and automatic relaunches can be changed only in **Settings**.

`change_theme` makes, changes, shows or deletes a [theme](appearance.md). It shows at once, on the computer and every paired device unless you name one. A theme is made of solid colors and one image: the newest one you attached, or a file from a project or your home folder. The agent hears which colors Nimis adjusted to keep text readable.

Each linked computer keeps its own settings and themes, so these tools change only the one the thread runs on.

## Snoozing and settling

**Snoozing** a thread holds its notifications but doesn't stop its work. It can last up to 365 days. Waking a thread, or giving it an earlier time, can let held work start and spend usage. For “snooze these PRs until tomorrow”, the agent finds the thread implementing each PR and asks you if there's more than one, or if a thread also covers other PRs. See [what snoozing holds](github.md#snoozing-a-thread).

**Settling** archives a thread. With `settle_thread`, an open PR, pending work or an active delegated schedule keeps the thread active unless you ask the agent to settle another thread. Even then, running work has to be stopped first. PRs, issues and schedules stay as they are.

At handoff or on a later update, compare the assignment and final report in the full `get_thread` result. Check the history for remaining commitments. If the work is complete, use its `completionToken` with `complete_worker` before reporting back. A one-off PR review can finish while the PR stays open. Automatic re-review, open implementation work and outstanding decisions keep the thread active.

This works for direct, single-turn assignments in a worktree or local folder, including on a linked computer. Nimis checks again after the lead reports. A restart or another assignment ends eligibility. To keep a worker active, turn off **Settle when PRs are done** in its thread menu, even for tasks without a PR.

## Asking on your dashboard

Agents can ask you something without stopping. `ask_user` puts a question on your dashboard with two to four choices, what each means for you, and the one they recommend. It returns at once, and the agent gets on with whatever doesn't depend on your answer. What does depend on it waits for as long as you need. No answer never counts as a yes.

With `decidedForNow`, an agent records a choice it made itself and carries on with it, saying what changing it costs now and later. You can keep it, or change it and have the work redone.

Whether an agent stops, asks here or decides cheap things itself is [your choice](dashboard.md#how-agents-ask-you-things). By default, threads you start stop and ask, and your assistant and threads that agents start use the dashboard. You can also tell an agent to put something there.

- **Your answer reaches the agent as a message**, with your words marked as yours. If the agent is working, it gets it during the turn when its provider allows, or next in its queue. If its thread is gone, the thread that coordinates it gets the answer. If there's none, you can start a new thread with it.
- **An answer isn't permission.** It approves no tool or permission request, and lifts no pause, usage limit or snooze on other work.
- **Agents can't answer for you.** With `close_item`, an agent can withdraw its question, close a choice it has redone as you asked, or record what you told it in chat. For that it has to quote whole sentences from your own messages, and you can bring the question back.
- **A thread with an unanswered question isn't finished.** It doesn't settle by itself, and other agents can't settle it unless you ask. An open choice made for now also prevents automatic settlement. One leaves your dashboard a week after its PR merges or closes or, if it has no PR, after its thread is settled.
- **Limits.** A thread can have three questions and three choices made for now open at once. An assistant can have twelve of each.

`ask_user` and `close_item` don't ask for permission first, because they only show you text and images on your own dashboard, as a reply does in its thread, and send messages between your threads. Selected dashboard images are saved with the thread even if automatic gallery saving is off. Removing a preview from a card leaves its file until the thread is deleted. The exemption excludes subagents, explicit ask rules, hooks and safety checks. In Plan, `close_item` is limited to the thread's own questions, choices, results and suggestions. In Plan mode, `ask_user` can only update a question that's already on the dashboard, such as to reply when you ask something back. The agent asks you anything new directly.

Before telling you a PR is ready, an agent must make sure it's on the dashboard. For a linked worker, `list_dashboard` with scope `all` includes `linkedReady` with the computer, PR and worker ID on online control links. Only the worker or a coordinator on its computer can mark it. Ask that worker to use `mark_ready` if needed. Don't link its PR to a different thread to put it on the dashboard. A passing CI reminder requests a decision and grants no additional authority.

Agents manage dashboard questions on the computer running their thread. For work started from a [linked computer](dashboard.md#linked-computers), you can also answer there when sharing is available. While any thread is hidden from them, or once you've deleted a hidden one, a thread you start with an answer or from a suggestion is hidden too, because its title says what was asked or suggested. It stays hidden until you show it.

### Images on the dashboard

An agent can illustrate the question, each choice and a shared result with one image. On phones, previews span the card below the question or choice. Tap or click a preview to enlarge it without choosing an answer. For a large screenshot, choose Actual size to scroll through the details, then Fit to see the whole image. Close it with Close or Escape. In Things to try, select the thumbnail to enlarge it, and select it again to close. Images appear on the computer running the thread, its paired phones and [linked computers it shares its dashboard with](dashboard.md#linked-computers). A linked computer that gets only the questions of work it started, without the rest of the dashboard, sees no images. If an image given by path came from a hidden thread's files, the linked card says it isn't shared instead of showing it, unless the thread already had a saved copy of its own, such as from a tool result. A question that moves to the thread coordinating the work keeps its images, and so does one of an assistant you reset. Deleting the thread that asked deletes its images. If an image's file is lost, the card shows its description.

Pass `image` on the question, an option or a result with the file's absolute path, for example `{"path":"/Users/you/project/toolbar.png","alt":"The blue button says Ship"}`. It can be any PNG, JPEG, GIF or WebP file up to 8 MB that [the agent itself may read](#which-files-an-agent-can-use). If Nimis can confirm that, the agent doesn't have to open the file first. It works in every turn, including ones started by a background task, in resumed and forked threads, and for subagents that can call these tools. Nimis keeps its own copy, so the card still shows the image after the file changes or goes away. Only use images safe to share on the dashboard, and keep the question and choices understandable without them. Markdown in question fields is plain text.

To use an image from earlier without a file the agent knows, `current_thread` with `images` (how many) lists the thread's latest ones with their paths: attachments, images its tools or its subagents' returned, and images it put on the dashboard. An agent that isn't sure which is which can open one first. A fork also gets those from before it was forked, for as long as its source exists. Once that's deleted, only files attached to its messages can be left. `missing` counts the ones Nimis no longer has, never had or that are over 8 MB.

#### Which files an agent can use

A path works only if the agent could read the file itself at that moment. Nimis asks the agent's own session, because being readable by Nimis isn't enough. The answer is the same for its subagents, even one you gave fewer tools. If the session says no or can't tell, nothing changes on the dashboard and the agent is told what it can do instead.

| Agent | Paths that work without opening the file first |
| --- | --- |
| Claude Code, Bypass | Any file its permission rules don't deny or ask about first, in any folder |
| Claude Code, Auto or Plan | Files in the thread's folder and any other folders its settings add, unless a rule denies them or asks first |
| Codex | Any file the sandbox of its current turn lets it read. In Plan, sign-in files stay hidden |

Nimis can't confirm a path if:

- a `PreToolUse` hook of yours could stop the agent from reading it. That's one that covers Claude Code's Read, or Codex's commands or `view_image`. Nimis doesn't run hooks to find out
- the file is outside the thread's folders in Auto or Plan, and only a rule that allows Read covers it. To let Claude Code use a folder directly, add it to `permissions.additionalDirectories` in `~/.claude/settings.json`, or for an account you added, in the `settings.json` of [its own folder](accounts.md). That also lets it work on files there, which opening an image first doesn't
- a Claude Code plugin you installed has hooks written as code, which can block any tool
- Claude Code runs the whole session as one of your agents, chosen with its `agent` setting, as that agent can have its own hooks and tools. A session keeps the agent it started with even if you change the setting
- Claude Code is set to refuse reading outside the thread's folders, and the file is outside them
- an administrator manages Codex's settings on this computer, or allows only their own hooks in Claude Code
- the session doesn't answer within 15 seconds. The agent is told to try again

Two limits of this check: in Bypass, a rule about a relative folder, such as `Read(build/**)`, also counts for folders of that name outside the thread's. And a hook that changes what Read returned, rather than stopping it, isn't considered.

For a file the agent may read but Nimis can't confirm, the agent opens it with its own tools first, which goes through your usual rules and approvals. It then uses the copy Nimis kept of what it saw. Images the thread already has always work by the paths `current_thread` lists, including attachments, images its tools returned and the ones it put on the dashboard, even if the original file is now off limits. Codex gives Nimis no copy of an image it opens with `view_image`, so that original file is checked again. If Nimis still can't confirm it, the main agent can use the image by number in the turn that opened it, as [described below](#the-older-form-by-number), if Codex returned it. [Saving Codex views](conversations.md#finding-images-in-a-thread) keeps copies of later ones.

**Updating keeps images.** With `itemId`, an image left out stays as it is. Another one replaces it, and `null` removes it. A choice keeps its image if its label stays the same, wherever it is in the list. If the label changes, `renamedFrom` with the old one keeps the image with it. When an image goes with a removed choice, the agent is told where the saved copy is. Sharing a result again under the same title updates it, and its image stays the same way, even if you replied to it or dismissed it since.

#### The older form, by number

The older form, `{"source":"attachment","number":1,"alt":"…"}`, still works for the main agent in a turn started by a message. It counts from 1 in order, either images attached to that message (`attachment`) or returned by the agent's own completed tools since (`tool`). In other turns, and when the count is uncertain, Nimis refuses it and points to the path instead of risking the wrong image. Codex doesn't always return the data of images it views or creates inside `functions.exec`. Nimis holds the ones it does for that turn only (up to 8 MB each, 20 MB of encoded images per turn). An image without a file that was never saved can't be listed later, so save it to a file to use it again.

`ask_user` and each question in `list_dashboard` report `images.question` and `images.options` in the stored option order. Each position says `none`, `saved` (a file is present on the owner) or `unavailable` (a reference remains but its file is missing). `share_outcome` and each result in `list_dashboard` say the same of their one image in `image`, which the list leaves out if there's none. This cannot confirm display on any device. The list covers questions on this computer. Only work started from a linked desktop can send open questions back to that desktop under [the sharing rules](linked-devices.md).

## The browser

Every thread has its own browser page, and its agent uses it through the `nimis-browser` tools: `navigate`, `snapshot`, `screenshot`, `click`, `type`, `press_key`, `scroll`, `evaluate`, `wait_for` and `set_viewport`. They open the browser panel if it's closed.

Three more tools leave a closed panel closed: `get_browser_state`, `console_messages`, which reads recent page logs without clearing them, and `clear_console`, which discards them.
