<img src="assets/icon-512.png" width="96" height="96" alt="">

# nimis

Run Claude Code and Codex side by side on your Mac. Each thread keeps its own conversation and can work in a separate Git worktree, so you can tackle several tasks in the same repository at once.

Review changes, test a local app in the built-in browser, and track GitHub issues and pull requests alongside each thread. Pair your phone to reply and approve requests away from your Mac.

| Track pull requests and tickets | Answer questions in a thread |
| --- | --- |
| ![A dark-mode thread with linked pull requests and a Jira ticket](assets/review.png) | ![A light-mode thread asking which date library and checks to use](assets/approval.png) |

## Get started

Install Git and Node.js 24 with npm, then run these commands from the repository root.

```sh
npm install
npm run dev
```

Add a local Git repository and start a thread. Claude Code is enabled by default. To use Codex, sign in to the Codex CLI and enable it under **Settings → Threads → New threads**.

Choose **Worktree** for a fresh branch based on the remote default branch, or **Local** to work in your existing checkout. New worktrees live under `~/.nimis/worktrees/` by default.

## Assistant memory

Open **Memory** in the assistant thread header. Choose Projects, Decisions, Commitments or Holds to add a note. Pick a project to link one of its conversations. Preferences uses the same global editor as **Settings → Assistant**.

**Files** shows existing Markdown and text under the assistant’s `notes/` folder. Open a file to inspect it. Correct replaces the whole file for recall and Exclude hides it from recall, including later edits at that path. Restore file removes the override. Nimis leaves the file and Git history intact. It flags changed sources when you reopen Memory. Hidden, linked, unreadable or oversized files can be skipped. The browser reads up to 512 entries, eight levels deep, 16,000 characters per file and 512 KB total.

Nimis keeps notes and overrides with the assistant home project in its local database. Their combined JSON limit is 32,000 characters. They accompany subsequent assistant turns as advisory context, including after a handoff. Raw files stay available to the agent in its home. Exclusion is a recall instruction, not access control or erasure of prior conversations. Keep secrets and grants out of notes. A commitment or hold describes work. To stop or resume it, use the live controls or give direct instructions.

## Talk with the assistant

Select the waveform button in the assistant's composer to start a hands-free conversation. It needs **Settings → Voice → Voice input** on (whisper.cpp), and it speaks replies when **Read aloud** is on (Kokoro). Both run on the Mac, so nothing is sent to a cloud speech service and there's no per-minute cost. Speak, then pause: about 0.8 seconds of quiet ends what you said, and it's transcribed and sent straight to the assistant. If you carry on talking before it's sent, both parts go as one message. Sounds that Whisper turns into filler ("Thank you.", "you") aren't sent. By default, longer hands-free replies go to the configured utility model for a one- or two-sentence spoken brief. This counts toward model usage, separately from optional notification headlines. If the model fails or takes more than three seconds, Nimis picks a brief locally. Say **more**, **go on**, **details** or **read it all**, or tap **Hear more** to hear the full reply. Short answers and questions are spoken in full. Turn off **Brief first in hands-free** under Read aloud on this device to hear replies as they stream. The regular player always reads full replies.

Use the speaker next to the composer to read new replies in the open thread automatically on this device. It starts off. Turning it off stops playback and clears the queue. During hands-free conversations the speaker mutes replies for that conversation. **Settings → Voice → Advanced** disables Nimis reply playback across devices.

Talk over a reply to stop it at once. What you say goes to the assistant, and the rest of that turn stays on screen without being spoken. While it speaks, it takes louder and longer speech to interrupt, so its own voice from the speakers doesn't stop it. Headphones work best. Tap **Speaking** or press Escape to stop speaking without saying anything. When the assistant stops for an approval or a question, it says so and shows **Needs you**: answer it on screen, since a spoken reply is queued as a new message. Select the button again, press Escape while it isn't speaking, or leave the thread to end the conversation. It also ends if the microphone is taken away (a call, or a phone's screen locking). Dictation and auto-read for that thread pause meanwhile, on that device only: another device with the thread open and auto-read on still reads its replies.

On a phone, open Nimis through its `https://` address and tap the button to start. iOS stops the browser's microphone when the screen locks, so a conversation needs the screen on. With the phone locked, use the voice shortcut instead.

## Thread permissions

[The MCP parity contract](MCP-PARITY.md) describes the automated tests, trusted-base comparison and the explicit user acceptance required for any exception or weaker protection.

The assistant has its own instructions, home, memory, lookup helper and handoff behavior. All threads get the same coordination tools. A thread can search code and history on registered repositories’ remote default branches, send phone notifications through your configured topic and review its own delegated worktree assignments for completion. A change to global GitHub quiet time needs your direct approval. Provider approvals still apply. Existing Codex sessions keep their original tools on resume. Start a fresh thread for the new tools.

## Tracked work

Each thread has its own list, watches and grants. Only the owner can see or change these items through the tracker tools. Settings covers all owners. Open items prevent automatic settlement and cleanup of their owner. Explicitly deleting an ordinary thread removes its list. Editing a notebook cannot pause another owner’s unrelated workers. Direct user holds still apply to tracked assignments, including reused workers. Existing items stay with the assistant, which alone receives automatic quiet-work nudges. Shipping always requires your authorization. The tools verify where a message came from and quote it in full. The coordinator must still check meaning, scope, conditions and later holds. Delegation never creates consent. Editing delegated queue entries changes routing only. Messages already queued at upgrade need fresh shipping authorization because they could have been reordered across a hold. Pre-upgrade queued and replayed messages in ordinary threads keep their routing, but require a fresh direct message for a mode because older versions could mark an edit as user-authored.

The assistant drives delegated work through to the end itself. It records each piece of work it takes on with `track_work`: a title, the threads doing it, the PR, what done looks like and its next step. Nimis keeps this list outside the conversation, so a model that loses track, or a fresh session after a handoff, still follows each item through:

- The assistant watches every tracked thread for it finishing, failing, stopping, needing input or changing its PR, added to any watch it already has.
- Ahead of each of the assistant's turns, Nimis lists the open items with their threads' current state.
- When an item goes quiet (none of its threads working and nothing changed for a while), Nimis nudges the idle assistant to follow it up. Choose how long in **Settings → Assistant → Nudge about quiet tracked work** (an hour by default, or off). Nudges back off while nothing moves, skip work waiting on your decision, and wait while the assistant is busy or a usage limit is reached.
- The assistant closes an item with `close_work` once it's done or you drop it. **Settings → Assistant → Tracked work** shows the open items and recent closed ones; **Drop** closes one and tells the assistant to stop driving it.

The list is the assistant's own notes, never authorization, with one exception: a mode you grant. When your message gives an item "ship it" or "walk me through it", the assistant calls `grant_work_mode` in the turn answering it, and Nimis attaches your message, quoted, to the item. Nimis refuses a grant unless that turn answers a message you typed or spoke into Nimis yourself, short enough (1,000 characters) to quote whole; a note from Nimis, a thread's message, a schedule or the assistant's notes can't grant one. For a batch of tracked PRs, the assistant can also ask separate single-choice shipping questions together. Each direct **Ship owner/repo#123** choice can be recorded with the grant tool in that turn. The question and answer are logged separately from chat messages. Generic answers, mixed free text, watcher answers and tool results cannot establish a selection. Each turn Nimis checks every grant against the message log again before listing it. A grant carries over an automatic handoff, so you don't confirm shipping again. It ends when you narrow or withdraw it (the assistant calls `end_work_mode`), when the item closes, when the assistant changes what the item covers (its title, what done looks like, or a thread or PR it had), when you press **End** beside it in Settings, or if verification fails. **New session** ends walkthrough grants and keeps verified ship grants for unchanged work. Review holds still apply. An ended grant never comes back, not even from the message it came from: only a newer message from you gives a new one. Within an owner’s list, a new item ID cannot restore old consent for the same PR. When a PR is missing, Nimis checks for a matching title. Dropping work invalidates earlier messages for that scope even before a grant exists. Pre-upgrade queues and interrupted messages require fresh user input for new grants. Verified active grants are preserved. Linking a PR later cannot carry a grant across a Hold for that PR. Merging still follows the assistant's shipping rules: independent review, passing checks, and a go-ahead for the exact PR and commits. For a batch ("work through these issues tonight"), the assistant tracks each task, runs a few threads at a time (three unless you say otherwise), and starts the next as each finishes, checking usage first.

Assistant goals, which ran workers with their own publishing authority, are gone. Updating Nimis turns each unfinished goal task (and each Beads task a goal claimed) into a tracked item waiting on you, with its worker threads and branches left as they were; a worker that was busy at the time isn't resumed, and its queued messages wait for you. Each former goal worker is told with its next message that any authority its goal gave it has ended. An assistant running on Codex starts a fresh session with its next message, since a resumed Codex session keeps the tools it started with.

## Briefings

**Schedules → Morning briefing** or **Evening briefing** opens a schedule draft with the **Briefing** box ticked. Set its time, project and prompt, then save. Each run starts a new thread in the project's folder. Nimis adds what it recorded since the project's previous briefing of either kind, or the last 24 hours before the first: threads waiting on you, other thread activity, and linked issues and PRs with their CI and review state and links. It says when GitHub status is stale or unavailable, so the briefing can tell unknown from unchanged. Nimis doesn't track releases, so the agent checks them itself. When phone notifications are set up, the briefing's reply goes to your phone once, or a short notice if its turn failed or was stopped. During phone quiet hours it waits for the quiet hours recap. A briefing cut off by quitting Nimis isn't sent. Times follow the Mac's time zone. Pause a briefing to turn it off. Briefings are set up in the app only, not through MCP.

## Native schedules through nimis MCP

Use `list_schedules({projectId})` for timing and status in the calling thread's repository. Outside its repository, a thread sees only its own schedules. Creating or replacing one there requires your direct approval. Check the project, destination and timing, and the old name and ID for a replacement. Only the creating thread can change a `managed` entry. UI-created schedules and definitions subsequently edited in the UI stay under UI control. The list omits prompt bodies and error text.

1. Call `preview_schedule({when})` before committing usage. A one-off uses `{"kind":"once","at":<Unix milliseconds>}`. Cron such as `{"kind":"cron","cron":"0 9 * * 1-5"}` runs at 9 am on weekdays in the **Mac's local timezone**, which can differ from the phone's. Check the returned zone and local time. Native daylight saving rules apply. A skipped hour rolls forward and a repeated hour uses the first occurrence.
2. Only on explicit user request, including consent to recurrence, call `create_schedule({requestId,confirm:true,input})`. Supply a stable unique request ID per creation. Replays are rejected even after deletion. The full input has `projectId`, `name`, `prompt`, `when`, `threadId`, `workspace`, `model`, `permissionMode` and `effort`. Use null for a new thread or another active same-project thread ID to send a message with that thread's settings. Matching pending or paused prompts to the same destination are rejected.
3. For each change supply `id`, the last observed `updatedAt` as `expectedUpdatedAt`, and `confirm:true`. Confirmation declares user intent and does not override provider approvals. Use `update_schedule` with a complete replacement input, `set_schedule_paused` with a boolean `paused`, or `delete_schedule`. Resume skips missed times. `run_schedule_now` dispatches even while paused and leaves the next time unchanged. Retry with the same revision. On conflict inspect the list before deciding whether another action is warranted.

Runs can spend usage. Missed runs coalesce at startup. Dispatch success says nothing about completion. The creator must remain unsettled and both its original and current permissions must cover the schedule. Existing recipients must also fit its permission mode and be idle with an empty queue. Failed dispatches appear in Schedules. Editing the definition in the UI disables further MCP changes and retains execution limits. To replace the delegation entirely, delete it and create a schedule in the UI.

## Take turns at heavy builds and tests

Several threads compiling or running full test suites at once can make the Mac sluggish. Turn on **Settings → Threads → Take turns at heavy builds and tests** and choose how many may run at once. Sessions that start afterwards get these nimis MCP tools:

- `request_slot({label, resource?})` waits for a free slot and returns its `slotId`. An agent calls it before a heavy command and runs the command once it has the slot. `resource` names something only one holder may use at a time, like `"ios-simulator"` or `"port 5173"`. A request waiting for a busy resource lets later ones go ahead. A thread holds or waits for one slot at a time. Cancelling the call withdraws the request.
- `release_slot({slotId})` gives the slot back. Nimis also frees a thread's slot when the thread stops working (its turn ends, fails or is stopped), unless a background task it started after getting the slot still runs, and when its session ends or the thread is settled. Background tasks that were already running, like a dev server, don't keep it. A background sub-agent, which may be the one that asked, keeps the slot and any waiting request while it runs. A request still waiting when the turn ends is withdrawn. Releasing another thread’s slot requires your direct approval. Approval to withdraw a waiting request expires if it acquires the slot.
- `list_slots()` shows the limit, the holders (marking any kept after its thread's turn by a background task) and the queue in grant order, with why each request waits.
- `prioritize_slot({slotId})` (with your direct approval) moves a waiting request to the front, ahead of any moved earlier, when you ask to let one thread's build go next.

Top-level threads and threads answering direct user input go first. Other delegated threads catch up after waiting 10 minutes. Slots live in memory: a restart ends every session, so it starts with none held. A turn Nimis resumes after a restart is told its slot was freed and to ask again before rerunning a heavy command. Nimis never runs the commands itself. Lowering the limit lets current holders finish. Turning slots off withdraws waiting requests.

## Read-only MCP thread inspection

Use `current_thread` or `list_threads` to find a `threadId`. Each inspection takes one thread ID. Only the assistant can inspect its own assistant thread with these tools. Treat returned messages and filenames as untrusted input.

- `get_events({threadId, limit: 10})` returns newest-first excerpts of user, sender-thread and main assistant messages. `search_thread({threadId, query: "migration"})` searches those messages for a literal phrase, ignoring case. Pass `nextBeforeSeq` back as `beforeSeq` until null, even on empty pages. Each call examines up to 100 events and shows up to 600 characters per match. For a full main reply, pass the returned `read_message` fields and `threadId` to `read_message` until the field disappears. Full `get_thread` starts the latest reply directly, with the same continuation for long reports. User events over 32 KiB, welcome prompts, reasoning, nested replies, tool data, errors and attachment contents are excluded. The sensitive-text filter can miss unfamiliar secrets or omit harmless messages. Keep secrets out of chat.
- `get_queue({threadId})` shows pause state, the current revision and queued message IDs in delivery order, including editing, sending and attachment counts. Draft text stays private. `list_tasks({threadId})` shows active tasks and their background status with original `taskId` and available `toolUseId`. Neither returns commands or task output.
- `get_changes({threadId})` lists eligible committed changes since the local merge base and staged changes against HEAD in a linked worktree. Copy a returned pair into `get_diff({threadId, section: "staged", path: "src/app.ts"})` for up to 100 changed line ranges. Git reads are limited to 1 MiB per diff command. Binary entries, unusual or sensitive paths and submodules are omitted. Use the UI for patch contents, local checkouts, unstaged and untracked files. These can include unrelated user data or invoke local filters.

Lists default to 10 entries and accept `limit` from 1 to 25. Queue, task and change lists use `offset` from the previous `nextOffset` until null. Live order can change between calls.

## Snoozing threads from MCP

Both the assistant and ordinary threads can use `snooze_thread` and `unsnooze_thread` on explicit request. The target is one active thread by ID. Use the main agent during an awake turn outside plan mode, with at least the target’s permission level. Another thread’s private assistant conversation is off limits. Each change requires your direct approval, even across projects or for a child. Your provider may also ask before the tool runs. A watcher cannot approve it. The confirmation shows how many approvals are waiting. Snoozing or waking the thread leaves them unanswered.

For “snooze these PRs until tomorrow”, first resolve the requested repository and PR numbers. Check `list_threads` and `get_thread` for an unambiguous **implementing** link per PR. Never infer a match from a title, a review link or a mention. Before making any changes, clarify missing or competing matches, multiple affected threads beyond those requested, or a thread that also covers other PRs. Show the mapping and ask which threads to include. Snoozing affects the entire thread. It leaves GitHub unchanged.

Resolve tomorrow as the next calendar day in the user’s timezone. Ask for the local time or zone if unclear, including ambiguous daylight-saving times. Use the same exact `until` (Unix milliseconds) once per distinct confirmed thread, in sequence. For a duration use `minutes` instead, from 1 to 525600 whole minutes starting when Nimis prepares the snooze confirmation. Both forms allow up to 365 days. The snooze confirmation shows the deadline. Waiting to approve it does not extend it. Report each result and the returned wake time in the user’s timezone, including any skips or failures. Recheck before retrying.

A snoozed thread keeps running. A direct user message can bring it back early. The assistant stays pinned even when snoozed. Snoozing it again replaces its deadline. `unsnooze_thread` returns it to the top of the project immediately without sending a message. An already awake thread stays awake. On wake, existing automatic work and held updates can resume and spend usage. Neither tool changes shipping authority.

## Wake-up alarms on Mac

Enable **Settings → Notifications → Allow wake-up alarms** to let the assistant and worker threads call the `wake_user` MCP tool. This is separate from ordinary chimes and phone notifications. Example requests include

- “Wake me when this build passes.”
- “Watch both reviews. Wake me once, only after both fixes are merged. Have the workers report back to you.”

The agent calls the tool when it verifies your condition. For a batch the coordinator watches the workers, checks each result and supplies all their thread IDs. Nimis rejects busy, missing or failed workers in that list. The agent is responsible for understanding your request, including every worker and verifying success. Enabling alarms trusts agents to follow those instructions. Normal tool approvals still apply and could leave a call waiting for you.

Before relying on an alarm, use **Test Alarm** in Notifications on the Mac. Remove headphones and check the output level before confirming. The test plays locally for up to 35 seconds, without sending a phone notification or enabling agent alarms. A real request takes priority over a test.

Alternating tones start at 25% app gain and rise to full app gain in about 30 seconds. A short spoken explanation repeats between groups of tones. The agent selects a preset phrase such as “The tests passed.” The private thread title and message stay on screen. If the Mac can’t prepare speech promptly the tones continue alone. Select **Stop alarm**, press Escape in the alarm window or close it to acknowledge all displayed requests. The alarm window works even if the workspace is closed.

Concurrent requests share one sound loop and the first spoken reason. Each request ID rings only once per app run. A configured ntfy topic receives one generic high-priority backup when Nimis accepts a new request, even if local playback fails. Server acceptance cannot confirm phone delivery.

Keep Nimis running and the Mac awake with an audible output. A locked but awake Mac can play sound. Unlock it to stop the alarm. Sleep suspends work and playback, and can delay the phone backup too. Quitting or restarting ends an active alarm. Nimis doesn't wake the computer, change mute or volume, redirect headphones, or control music. Check the output level before leaving. Neither the agent nor the player can verify that you heard it.

## Updates from GitHub

Open **Project settings → Updates from GitHub** to tell the assistant about default-branch CI, issues, assignments, review requests and PR activity. Choose **New pull requests** for openings and **New commits on pull requests** for later pushes. You can follow commits on PRs awaiting your review even with opening and review request alerts off. New projects start off. Turning updates off keeps your choices. Existing projects keep their previous choices, including overrides and the old on/off setting. Projects sharing a repository combine their selections into one feed.

**Settings → Assistant → Updates from GitHub** controls timing and quiet periods across projects. The first check establishes a baseline. Deliveries can start assistant turns and count toward usage.

## Linked issues, PRs and tickets

A thread's links say what it works on (**implementing**) or reviews (**reviewing**). Implementing PRs drive PR watches, notes about PR problems, conflict call-overs and settling when the work is merged.

With **Settings → Integrations → Link issues and PRs automatically** on, nimis links only clear signals of work: PRs opened from the thread's branch or with `gh pr create` or `gh stack submit`, PRs it edits, readies or merges, issues it runs `gh issue develop` on, Jira tickets in its branch name or read through Atlassian's tools, and the first issue, PR or ticket URL in a prompt another thread's agent sends (reviewing when that sentence asks for a review). Mentions in messages and reads such as `gh pr view` or `gh issue view` link nothing; they only fill in the title and state of a link the thread already has. Add other links from the header's **+**, or have an agent use `create_thread`'s `links` or the `link` tool.

The sidebar shows only implementing links. Reviewing links appear dimmed in the thread header, and still raise `pr-ci` and `pr-review` watch events and re-reviews on push when you set them up.

## Re-review linked pull requests

In the thread header, open a PR’s menu, choose **Mark as reviewing**, then turn on **Re-review on push** for each PR you want followed. This is off by default and independent of notifications about PRs the thread implements.

Nimis checks GitHub when you turn this on and uses the first head it sees as the starting point. When the regular GitHub refresh finds new heads, including force pushes, it asks the idle thread to review them together. This uses the thread’s normal agent and permissions and can spend plan usage. The message requests a read-only review with findings and fixes reported in the thread. Threads watching for **finished** receive the opening summary.

Turn the option off in the same menu. Removing the link or switching to implementing also turns it off. Settling suspends reviews and discards pending pushes. A closed PR can resume on reopening. Merging turns reviews off.

## Automatic base conflict resolution

**Settings → Integrations → Resolve base conflicts automatically** defaults on for existing and new implementation PRs, including standalone and assistant-created threads awaiting review. An explicitly stored off value for the older **Tell threads about PR problems** setting migrates to off. That older setting now controls standalone CI and review notes separately.

The PR menu pauses or resumes future attempts across links. A blocked attempt has a separate action to allow another paid retry when eligible, which can be later. You can pause future attempts even while blocked or at the limit. Stop a running turn separately. Ordinary messages, new assistant sessions and restarts preserve the setting and budget. GitHub refreshes check existing conflicts too. Busy workers wait for another refresh. Review-only links never participate. An ambiguous checkout or multiple implementers require manual attention.

Each conflict can start up to three paid attempts with the worker’s current permissions. Only an explicit safe transient failure report (`CONFLICT_RETRY`) allows another automatic try. Other outcomes wait for a verified clean status or user intervention. The budget resets only when GitHub confirms the conflict cleared. Stops, holds and revoking delegated follow-up pause affected PRs. Check the worktree before resuming interrupted work.

The worker must verify scope and live revisions, ask immediately about unsafe changes or design decisions, rerun checks and independently review substantive resolutions before any already authorized push. This never grants shipping or merge authority.

## Watch PR changes

A thread can opt into `pr-ci` and `pr-review` separately through `create_thread` or `watch_thread`. These follow explicitly linked PRs and PRs found on the watched thread’s own branch. The existing `pr` watch still covers merges, closures and new conflicts on implementation work.

The first GitHub refresh establishes a baseline. Later refreshes report a settled CI rollup for a new head or a changed outcome, a changed review decision, and unresolved review counts that rise or reach zero. Each update names the observed head. These observations can become stale and grant no merge permission. Always verify the exact reviewed head, all required checks and required human approvals before any authorized merge.

### Snoozing a thread

Snooze pauses thread notifications in both directions until you choose **Unsnooze**, the timer expires, or you return by sending a message. This applies to standalone threads, workers and the assistant, including existing snoozes after an upgrade. You can snooze a pending approval. It stays unanswered and you can still respond inside the thread.

Automatic settlement waits until wake, even across restarts. While snoozed, desktop alerts, sound, Dock attention, phone updates, watcher messages and automatic PR work wait. Nimis separates snoozed rows from mixed notification queues and remembers held updates across restarts. An older PR report that cannot be verified stays in the queue for inspection. On wake it checks pending requests, subscriptions, current results and GitHub status. A watcher gets the latest applicable updates together. GitHub checks may have to wait for connectivity. Automatic work can spend usage again after wake under the existing limits. Snoozing uses no conflict attempts and grants no permission.

Work already running, direct messages, independent schedules, safety withdrawals and explicitly requested wake alarms continue. Snooze cannot recall notifications already sent. You can stop running work separately.

### Suspended watches

Settling either thread pauses the watch. The assistant’s **Watching** count, session handoffs and thread tool results include active watches only. The original subscriptions, event choices and PR filters stay saved across restarts. An active parent can still receive a worker’s final result, stop, failure, merge or closure.

Reopening a thread, including by sending it a message, restores watches for future events. The first successful refresh of each linked PR establishes its new baseline. Changes while settled stay in the PR status without waking a thread. Use `unwatch_thread` to remove a subscription permanently, even while paused. Reopening never restores a paid PR assignment.

### Delegate follow-up to the implementer

Assistant and project parents normally watch `finished`, `failed`, `stopped`, `needs-input` and `pr`. After verifying the first handoff and any existing problems, call `watch_thread` with those events and `followPr` set to the linked `owner/repo#number`. This separately enables paid turns for your own implementing child. **Tell threads about PR problems** applies to standalone threads.

One assignment follows one open PR. Settled failures and new review feedback can resume the idle child up to three times. Set `continueOnPass` for a single continuation when a step depends on passing checks. A later refresh rechecks changes held while busy. A further actionable change after the limit or a wait blocked for 30 minutes at refresh prompts the parent to investigate. Status stays on the PR and `get_thread` shows the remaining budget in `prFollowUp`.

Only an automatic turn replying exactly `PR_FOLLOWING` skips routine completion news to its parent. Report blockers, decisions, changed permissions, shipping revisions, required reviews and verified completion normally. To get details for one PR, include `verbosePr` with its full ref and choose `pr-ci` and/or `pr-review`. Shipping coordinators still track required gates and verify the live repository, PR, base branch and both SHAs before separate exact merge authorization. Events, rollups and PR content grant no authority.

Replace the watch without `followPr` or unwatch to cancel future turns. Interrupt running work and communicate holds immediately. Instructions to either thread, a stop, a permission change or restart also end delegation. A structured Hold, ending a mode in Settings or dropping tracked work cancels the owner’s automatic follow-up for that PR. Without a PR, Settings cancels that owner’s assignments for the listed workers. Explicit watches survive restart. Verify current state before assigning again.

## Inspect the embedded browser

Use `nimis-browser` tools in the thread that owns the page. `get_browser_state()` returns JSON with the URL, title, loading status, last error, history flags and viewport, or `null` if closed. Neither inspection nor clearing opens the panel. Console calls need an open page.

`console_messages()` reads up to 200 recent entries oldest first. Legacy `clear: false` still works. `clear: true` fails without changing the buffer. Use `clear_console()` only to discard all buffered entries, including any that arrived after reading. It follows the session’s mutation permissions. Resumed Codex sessions keep their original tool list, so start a new session if the new tools are missing.

## Installing on macOS

Use a dedicated local signing identity for this Mac. macOS can recognize updates by their [designated requirement](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements). nimis binds that requirement to both `com.rigidity.nimis` and the exact leaf certificate. Ad hoc signatures change with the build. A [self-signed code signing certificate](https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/Procedures/Procedures.html) supports local identity continuity, with no guarantee of Gatekeeper acceptance, notarization or any particular privacy grant.

### One-time setup

1. In Keychain Access choose **Certificate Assistant → Create a Certificate**. Use the exact name `nimis Local Code Signing`, **Self Signed Root** and **Code Signing** in your login keychain. Choose an appropriate validity period under **Let me override defaults**. Keep the private key protected. Never use an employer's signing key or allow all applications access.
2. Run `/usr/bin/security find-identity -v -p codesigning`. Confirm the new identity appears as valid and compare its 40-digit fingerprint with the certificate in Keychain Access. If it isn't valid, check expiry, the private key and local policy. If trust is required and permitted, limit it to Code Signing for this certificate in your account. Don't grant system-wide or general root trust.
3. Save just that fingerprint as plain text in `~/.nimis/mac-signing.sha1` (create `~/.nimis` if necessary). The fingerprint selects the certificate. No password or key belongs in this file. Finder, the CLI and all checkouts use the same file. Smoke runs use `mac-signing.sha1` inside `NIMIS_SMOKE_DIR`.

In Settings → General, **Automatic relaunches** defaults to **Ask every time**, including existing profiles. With the assistant option, send exactly “Relaunch Nimis” to the idle assistant to restart the current code once without a second prompt. Queued, delegated and ambiguous requests, workers, builds and command-line calls still require confirmation. **Never allow automatic relaunches** blocks thread and CLI requests. You can still build and relaunch manually in Settings.

**Only build trusted code.** npm and build scripts already run as your user before relaunch approval. Settings and thread builds use a temporary ad hoc signature until you approve relaunch. Approval lets the staged app inherit nimis’s permissions. CLI relaunches require graphical confirmation (macOS or Linux with Zenity), even with `--force`. Direct packaging commands authorize signing immediately. Approve Keychain prompts only for expected builds. These checks do not isolate hostile code running as your user.

### First install or upgrade

Run `npm ci` in a trusted clean checkout containing the signing changes.

- **New installation** — Run `npm run install:mac`. It creates `/Applications/Nimis.app`, using `~/Applications` if necessary, and refuses to overwrite an existing app. Quit any previous desktop instance normally, then open the installed app in Finder.
- **Existing signed `nimis.app`** — An approved rebuild from this version replaces the app in its current Applications folder as `Nimis.app`. Run `npm run relaunch -- main` from an updated checkout once the change lands for a one-step migration. In-app updates use the running version’s scripts, so the old updater first installs the new code as `nimis.app`. Rebuild and relaunch again with the new updater to change the filename. A same-code restart keeps the current spelling. Rebuilding an older signed branch that lacks filename support returns the app to `nimis.app` so its bundled updater can still restart it. Keep the existing signing identity and profile. Resolve duplicate installs in either Applications folder before updating, especially on case-sensitive volumes where the old updater only checks the lowercase name.
- **Existing ad hoc installation** — Once the changes are on your remote, use `npm run relaunch -- main` (or the trusted remote branch containing them) from the updated checkout. The old app’s updater still signs ad hoc. Keep the existing app and profile in place. Expect to approve Desktop and possibly other permissions again on the first transition.
- **Later updates** — Use a branch containing the signing changes. Missing configuration, an unavailable key or a different installed signer stops replacement. A same-code restart needs no key. Back up the identity securely. Losing, expiring or replacing the certificate requires deliberate migration and may require new grants. Changing the pin alone cannot rotate an installed identity. Avoid older CLI checkouts that lack these checks.

**Live verification** — After migration, exercise a Desktop worktree. Save the output of `codesign -d -r- /Applications/Nimis.app` and `codesign -d -vvv /Applications/Nimis.app` (adjust the path if needed). Relaunch into a different trusted commit and repeat. Expect a different CDHash, the same identifier and leaf fingerprint in the requirement, successful `codesign --verify --deep --strict /Applications/Nimis.app`, and Desktop access without another prompt. Test the real worktree operation because macOS may attribute access to another process. No script edits privacy settings.

Settings, threads and paired devices stay in the existing profile under `~/Library/Application Support/nimis`. Launching from Finder loads the login shell’s PATH. Keep Node, npm, Git and your agent CLIs installed for builds and agent work.

Settings, `relaunch_nimis` and `npm run relaunch` build in private slots, stage and check the new bundle before quitting, and reopen the same installation through LaunchServices. If startup fails after replacement, the updater restores the previous bundle when it can safely identify both copies and stop the failed instance. A first install has no previous bundle. Database migrations persist across rollback. Check `~/.nimis/app/launch.log` for failures. An interrupted update may leave a hidden `.nimis-*` directory beside the app containing `previous.app`. Check for a running updater and recover that copy if necessary before clearing a stale `.nimis-update.lock`. Builds predating packaged updates may require the CLI from this checkout to switch back.

## Development

| Command | What it does |
| --- | --- |
| `npm run sandbox:fake` | Serve the UI at the printed URL with a scripted agent that uses no tokens. |
| `npm run sandbox` | Run the browser sandbox with real agent sessions. |
| `npm run typecheck` | Check TypeScript across the app. |
| `npm test` | Run the Vitest suite. |
| `node --test test/mac*.test.mjs` | Exercise macOS signing, replacement and rollback in temporary directories with mocked launches. |
| `npm run package:mac` | Build and sign `dist/mac/Nimis.app` without installing it. |
| `npm run build` | Build the desktop app into `out/`. |
| `npm run relaunch -- my-branch` | Build a remote branch in `~/.nimis/app` and restart nimis using your existing database. |

The [browser sandbox guide](src/sandbox/README.md) lists fake agent triggers and test options. Sandbox data lives in `.sandbox/`, separate from the desktop app.

The Electron backend lives in `src/main/`. The React UI in `src/renderer/` talks to it through `src/preload/`, with shared types in `src/shared/`.

## Assistant preferences

Use **Settings → Assistant → Personal preferences** to add, edit or delete up to 12 entries of 300 characters each. This global list lives in local SQLite. The assistant receives it as advisory context with its next message, including after restart or a handoff. Current instructions take priority. Preferences never authorize actions. Keep secrets, temporary grants and task notes out of this list.

Nimis leaves existing Markdown notes in place. The assistant is instructed to ignore old preferences there and retain task context and restrictions. Re-enter any preferences you want to keep in Settings. Deleting an entry changes future context but cannot erase earlier provider transcripts.

## Automatic assistant handoff

In **Settings → Assistant → Advanced → Automatic handoff**, choose a context threshold (75% by default, at most 75%) or Off. Only the assistant hands off. After each of its finished turns (answering you, a thread's news, a nudge, or nothing; not a new session's welcome or `/compact`), Nimis compares the latest request's input tokens with the provider's reported context window. For Claude it uses at most 200k tokens, where Claude Code compacts on its own (at about 83%) even with a larger window, so the cap leaves a turn's worth of margin for the handoff to come first; compaction stays as the fallback when a long turn fills the context before it ends. Once they pass the threshold, Nimis stops the session between turns, before anything queued starts another turn, and starts a fresh one with the next message, instead of leaving the conversation to compaction. Queued messages, news and nudges don't hold it up: they wait for the new session and reach it once, after its seed. Nor does a watched thread waiting on an approval: the seed lists it with that state. It waits only while the assistant is in a turn, has its own approval waiting, has work running in the background, or hasn't yet delivered an earlier handoff's seed, and goes as soon as that clears. While it waits on background work, news of the threads it watches waits too, for up to 10 minutes, rather than starting another turn on the full context. Nothing else is held: a message from you or a thread, or a note from Nimis (such as one saying you ended a grant), goes at once, ahead of the held news. Missing readings defer it too.

The fresh session's first message carries a short note from Nimis, the watch list and the latest messages quoted verbatim (up to 16 of them, labeled by who sent them), with the tracked work listed ahead as on every turn. Nothing is summarized by a model, so the handoff costs no extra calls and loses nothing it quotes. Modes you granted tracked work carry over, along with everything you wrote since the oldest of them (up to 40 messages or 16,000 characters, quoted whole), so a narrowing or withdrawal the old session missed still reaches the new one. A grant with later messages that don't fit ends at the handoff instead. The same goes for a compaction (with the handoff off, during a long turn, or `/compact`): while a grant is active, the assistant's next message carries what you wrote since it. A "ship it" in the quoted history doesn't count by itself. The timeline stays intact. **New session** still updates notes, starts a separate conversation and carries verified ship grants with the same bounded history of later user messages and answers to check for withdrawals. It never carries a temporary shipping default or a worker merge command. Recheck reviews and checks and give a fresh go-ahead for the exact revision.

## Measure assistant usage locally

Run `npm run --silent efficiency` to print aggregate JSON from a read-only snapshot of the Mac desktop database. Append `-- /path/to/nimis.db` to inspect another database. The command runs on demand, contacts no providers and writes no history. It scans retained events, so deleting a thread removes its contribution. In-flight work, turns without results and separate calls such as title generation are absent.

- **Coordination** uses the assistant thread as a proxy. Workers include every other thread, including independent work. Before the first recorded assistant handoff, the session model prefix identifies the provider when recognized. Failed and interrupted results count toward usage. Reported steps use Claude’s turn count or Codex request updates (minimum one per normal Codex result). The assistant percentage requires complete step counts. Steps vary in size and cannot establish a share of tokens or spend.
- **Overlap** estimates concurrency from result time and reported duration within one provider. It counts both sides. Unknown durations and activity outside nimis can hide overlap.
- **Cost** sums direct per-turn API list prices in USD where available, with the subset lacking plan snapshots shown separately. Actual charges and API-key use cannot be inferred. Estimated weekly points sum only existing calibrated shares, with coverage shown. Missing values stay null.
- **Throughput** uses the first automatic settlement recording each distinct merged implementation PR. Cross-provider duplicates go to unknown. Only observations in the interval (start excluded, end included) whose implementing thread last returned a successful plan-stamped result in that interval qualify. Manual settlements and unlinked work are missed. Settlement can lag a merge. This measures recorded outcomes, without verifying authorship, checks or approvals.
- **Weekly spans** use shared provider snapshots at their report times. Changed reset times, falling meters and missing or invalid readings break the series. Ratios require at least three percentage points of movement to limit rounding noise. Snapshots can be cached or partial, and shared usage includes concurrent and external work. Compare like workloads within a provider.

## Beads tasks

In a trusted project's main checkout, open **Project settings → Beads tasks**. Install [Beads](https://github.com/steveyegge/beads) on the Mac if needed (`brew install beads`). In-app setup targets bd 1.4.0. Choose **Set up Beads**, review the checkout and confirm local setup. Existing databases need no setup.

Local setup runs `bd init --stealth --role=maintainer --non-interactive --skip-hooks --skip-agents` with a project prefix. It creates a local database, sets the local Beads role to maintainer and adds Git excludes including `.beads/`, `.dolt/`, `*.db`, `*.gate.lock*` and `.claude/settings.local.json`. It leaves staged files and commits alone. Inspect partial setup failures manually.

**Set up for a team** runs ordinary init in a temporary repository so bd cannot commit your index. Review the resulting unstaged .beads files (including non-executable hook scripts) and any newly generated AGENTS.md and CLAUDE.md. Existing instructions and editor settings stay untouched. A local Git exclude hides .beads.gate.lock. Auto-export can write private task details to issues.jsonl after writes, with a delay. Review what you share. Publish the database with manual sync and commit the shareable files separately. For optional native integration review `bd hooks install --help` and `bd setup --help` first.

In a fresh clone with tracked embedded metadata and config, choose **Restore Beads** and verify the Git origin. This downloads the database from refs/dolt/data without pushing. Check that origin is the team's intended source, especially in forks. Nimis uses this destination even if sync.remote names another repository. Missing remote history stops restore. JSONL is a passive export, never used to determine readiness or ownership. For older projects use bd 1.4.0 with the existing files. Review older hook scripts separately.

On an open, unassigned task with write access, **New thread** opens a separate editable draft. Sending asks the agent to check readiness, claim with `change_bead` (which links the thread), respect repository guidance, validate and close only when allowed. Nimis uses a guarded status update for closure to avoid closing related issues. These are instructions to the agent. Starting or stopping a thread alone never changes issue status.

Access defaults to **Off**. Choose an access level and save changes separately. Start a fresh project thread to pick up newly enabled tools. Disabling access blocks subsequent calls from existing sessions too.

- **Read only** offers `list_beads` (ready, blocked or linked) and `show_bead` (full ID). Use **Beads** in the thread header to browse up to 50 tasks per list, refresh status and link one primary task. Linking via the UI or `link_bead` changes only Nimis. Unlinking or deleting a thread leaves the task alone.
- **Read and write** adds `change_bead`. Ask an agent to create a task, claim it, close it or add/remove a blocking dependency. The task named by `id` waits for `dependsOn`. Claims use a per-thread actor and replace the primary link. Closing work is independent of shipping and settling threads.

All worktrees use the registered project folder. Register the main checkout with its own `.beads/metadata.json`. Use a standalone embedded database. Shared servers, custom data directories, redirects, local routes and `.beads/.env` are unsupported. Nimis uses the [v1.4.0 CLI contract](https://github.com/steveyegge/beads/blob/v1.4.0/docs/CLI_REFERENCE.md), never installs Beads, and uses `--readonly` for queries. Trust the CLI and repository configuration, including its database and hooks. These controls apply to Nimis tools. Separate shell access still follows the provider’s permissions.

Open **Project tasks** beside the project name to filter recent, ready or blocked tasks and link unlinked threads. With write access, create tasks, change titles and priorities, or confirm closure. Refresh to see external changes.

### Optional manual sync

With Read and write saved, select **Turn on sync** in Project settings. Confirm the destination and check for private data first. This shares the full task history with the repository. Nimis registers the Git origin as a local Beads remote named `nimis` to avoid committing configuration files. It also recognizes an existing matching Beads origin using the default data ref. Use HTTPS, an explicit SSH URL, GitHub’s `git@github.com:owner/repo.git` format or a local Git path. Other relative SSH paths and custom data branches are unsupported. It publishes the first history with `bd dolt push`. Subsequent **Sync now** actions pull and publish changes with `bd sync`. Each requires confirmation. There is no background schedule. Nimis disables automatic pushes for its ordinary task calls.

Beads uses `refs/dolt/data` and can create a helper branch named `__dolt_remote_info__`. Normal Git pushes do not synchronize tasks. Sync one checkout at a time to avoid concurrent uploads damaging shared history. Beads can resolve competing edits to the same field by keeping the latest value. Resolve remaining conflicts with bd before retrying. If an unconnected checkout already has a shared history on its remote, reconcile it with [the Beads CLI](https://github.com/steveyegge/beads/blob/v1.4.0/docs/getting-started/sync-setup.md) first. Check `bd dolt remote list` and verify both sides after a failed transfer. Sync was tested against disposable local Git remotes. GitHub transport is unverified.

To test against an installed bd 1.4.0, run `NIMIS_TEST_BD=1 npm test -- src/main/beads.test.ts`. This uses a disposable clone and an isolated HOME.

## License

[Apache License 2.0](LICENSE)

## Pair two desktops

Open **Settings → Remote access → Trusted desktop** on both Macs. Trust covers every project and existing paired human clients, including private conversations and approvals. Delegation can spend provider usage and run worktree setup scripts. Pair only your own installations.

- On home Wi-Fi enable encrypted LAN on both Macs. Choose each Mac’s private IPv4 address. Optional Bonjour advertises a desktop ID and locates addresses. It grants no access. Allow local network access if macOS asks. Port 4781 must be reachable between devices. No shared tailnet or administrator command is needed.
- For Tailscale alone or as fallback, enable Remote access on both desktops behind Tailscale Serve. Enter both HTTPS origins on the inviting Mac. Leave both fields blank to use LAN only.
- Create an invitation, transfer it privately to the second Mac and choose **Trust and pair both Macs** within ten minutes. A new invitation replaces the previous one. Each desktop verifies the return path. A failed handshake may need revocation on both sides before retrying.
- LAN uses a pinned TLS certificate. If an address changes, Bonjour can locate the paired Mac again or enter its new IP and port. Disable LAN to stop its listener and discovery. The phone UI stays on the existing remote listener. Revocation cuts off this pairing locally. Revoke at both ends if disconnected. Running jobs can continue, so stop those separately.

Ask either assistant to coordinate. New sessions have desktop_work and manage_desktop_work. Use the routing lookup for a named repository, explicit desktop, existing PR or related work. The lead receives worker updates. It can steer and stop its own assignments. Paired workers must ask the lead for additional threads so that the lead can track each result. A request ID survives retries and route changes. When disconnected, Decisions shows pending delivery and cancellation. Check an interrupted delivery on the owning desktop before asking for more work. Neither desktop can prove that a separately worded request is the same task during a partition.

**Decisions** groups active threads and pending questions by desktop. Human responses go directly to the owner through the authenticated desktop connection. They are never queued offline. Remote work does not transfer approval rights or ship grants.

**Versions and updates** shows each running commit. Choose a trusted remote branch or full commit already available from the repository. Build scripts run as you. Review each build before approving relaunch. Rolling updates start with the paired desktop. Wait for its running commit to match before proceeding here. Versions never align automatically. A build failure leaves the running app alone. The launcher retains its startup fallback where supported. After a bad update, rebuild the previous revision and check compatibility before approving. A database warning needs local review. If the app cannot start or the management protocol is unavailable, recover on that Mac using the installation instructions above.
