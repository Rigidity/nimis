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

## Tasks without a project

On desktop or phone, use **No project → +** in the sidebar, or **New thread without a project** on the welcome screen. No repositories need to be registered. Each thread has its own folder under the app data directory (`general/<thread id>`) and its own browser partition. Reopening or resuming uses that same folder. Deleting the thread removes an empty folder and leaves saved files in place. Normal provider permissions still apply. The working directory alone does not restrict filesystem access.

In **Schedules → New schedule**, choose **No project**, then a new thread per run or an existing projectless thread. One-off and recurring runs use the usual local clock, usage limits and approval rules. Repository briefings, Git setup, forks, change tracking and PR links require a repository.

For MCP, pass `project: "@no-project"` to `create_thread` or `list_threads`, and `projectId: "@no-project"` to schedule tools. Use `workspace: "local"`. Projectless destinations always run locally. The selector is reserved. Use the repository ID for any project named `@no-project`. Omitting the project on creation inherits the caller’s project, including a projectless caller. The assistant has its own separate home and must specify a destination. Omitting the filter on listing returns all threads. Tools list only the caller’s own projectless schedules.

## Assistant memory

Open **Memory** in the assistant thread header. Use **Add note** for general context, or choose a project and optionally link a conversation. Search and filter all saved notes together. Older notes keep their links, dates and reasons. Edit global preferences in **Settings → Assistant**.

**Automatic saving** starts on for each home. With it on, edits to existing notes save as you type and manual session changes ask the outgoing assistant to update its notes. Turn it off to require **Save changes** and skip that outgoing request. The setting takes effect on the next turn and survives a restart. Nimis also asks the assistant to write notes only on explicit request. That instruction cannot restrict filesystem tools, cancel work already in progress or change provider retention.

Use **Expiry** to stop including a note at the start of a chosen UTC date. The note stays available to inspect, edit, forget or reactivate by removing its expiry. An expired correction keeps the original file excluded. Expiry never releases a conflict hold. **Forget** removes a saved note, and **Exclude** forgets a correction while keeping its source out of future recall. Neither removes earlier chats, provider records, files or Git history.

**Files** shows existing Markdown and text under the assistant’s `notes/` folder. Open a file to inspect it. Correct replaces the whole file for recall and Exclude hides it from recall, including later edits at that path. Restore file removes the override. Nimis leaves the file and Git history intact. It flags changed sources when you reopen Memory. Hidden, linked, unreadable or oversized files can be skipped. The initial view reads up to 512 entries, eight levels deep, 16,000 characters per file and 512 KB total. Select **Search larger collection** to scan up to 4,096 entries, 16 levels deep, 256 KiB per file and 8 MiB total. Use the search box to filter the results. For long files, enter a replacement note of up to 16,000 characters or exclude the file.

To search those files for one turn, start a message to the assistant with `Recall notes: release checklist`, replacing the example terms. Nimis sends the model up to four matching excerpts of 1,000 characters each, ranked by distinct search terms, and asks it to cite file paths and modification dates. Use the first line for up to 12 terms and put your question below it. Explicit recall uses the larger scan limits and the same overrides. **View memory** flags incomplete scans and results limited to the top four matches. Nimis scans again on each request. Replayed inputs skip file search, so repeat requests held during restart recovery once the session resumes. Earlier excerpts can remain in provider history. Saved notes linked to unavailable projects or conversations remain editable in Memory but are omitted from new context. If this hides a file correction, Nimis also asks the assistant to avoid reading or updating the folder directly so the original stays out of handoffs.

Nimis keeps notes and overrides with the assistant home project in its local database. Their combined JSON limit is 32,000 characters. They accompany subsequent assistant turns as advisory context, including after a handoff. Raw files stay available to the agent in its home. Exclusion is a recall instruction, not access control or erasure of prior conversations. Keep secrets and grants out of notes. Notes do not assign work or grant permission. Older notes that pause automatic conflict resolution are marked. Changing their links changes the scope of that pause, and removing them removes that particular pause. To stop or resume it, use the live controls or give direct instructions.

## Private conversations

In the packaged desktop app or local preview, choose **Private thread** or **Private assistant** when creating a conversation. Ordinary creation stays the default. Use the lock button to reopen saved Private history on the same device. Other threads and paired devices cannot access it through Nimis.

Private supports text only with a supported default Claude model. Each send includes previous exchanges and, for an assistant, its manual memory. Closing discards drafts but does not cancel a pending send. Check history before retrying a lost reply. Your provider may retain data and apply plan limits or API charges. Unrestricted tools in other sessions can still read local files.

Finish any performance recording before opening Private. After opening Private, restart Nimis to record again. Paired devices can view live performance statistics but cannot start recordings.

## Incognito

Press **Command-Shift-N** in the main desktop window to open a temporary conversation. This requires the built desktop interface (the packaged app or local preview). The development server and paired clients do not offer this shortcut. The selected default model must be on the bundled list. Claude uses `ANTHROPIC_API_KEY` and Codex uses `OPENAI_API_KEY`. API charges may apply. Text and pasted images go to the provider, which may retain them. You can optionally include an ordinary assistant’s instructions on the first send. Assistant history and memory stay off.

Only this device can access the session through Nimis. Closing ends it permanently and starts temporary file cleanup. Nimis retries interrupted cleanup at startup. Unrestricted tools in other sessions can still access local files. Finish performance recording before opening Incognito. Paired devices can view live performance statistics but cannot start recordings.

## Quick capture

With Nimis running, press **Command+Shift+J** on Mac or **Ctrl+Shift+J** elsewhere, or select the pencil in the top bar. If another app owns the shortcut, use the pencil. On a paired phone, use the pencil to paste text or pick a screenshot. One PNG, JPEG, GIF or WebP image up to 3.75 MiB fits in a capture.

Choose an ordinary assistant under **Send to**. Use **Make default** to remember it on this device for the shortcut, mobile capture or voice notes. Choosing another assistant for one message leaves the default alone. An unavailable destination requires a new selection.

With voice input enabled, select **Voice note** before entering text. Record, then stop to transcribe on the host. Check the text and destination before pressing **Send**. The message goes into ordinary assistant history. The separate voice shortcut for a locked phone still uses its original default assistant.

### Optional iPhone or iPad Share Sheet shortcut

Pair the browser that opens links on this device with Nimis over HTTPS first. This shortcut replaces your clipboard and opens Quick capture. You still paste and send by hand. Skip it for anything you don’t want on the clipboard.

1. In Shortcuts, create a shortcut called **Capture in Nimis**. In Details, turn on [Show in Share Sheet](https://support.apple.com/guide/shortcuts/apd163eb9f95/ios). Tap **Any** in the new input action and [limit the input](https://support.apple.com/guide/shortcuts/apd8195f96d6/ios) to **Text**, **URLs** and **Images**.
2. Use [Adjust Date](https://support.apple.com/guide/shortcuts/apdfb33b0e17/ios) to add two minutes to [Current Date](https://support.apple.com/guide/shortcuts/apdd2b316022/ios). This sets a fresh deadline each time you run the shortcut.
3. Add **Copy to Clipboard**. Select **Shortcut Input** as the content, replacing any automatically inserted date. Expand the action, enable [Local Only and set Expire At](https://support.apple.com/guide/shortcuts/apd081d9d61f/ios) to the **Adjusted Date** output from step 2. If either setting is missing, stop here.
4. Add a **URL** action containing only `https://nimis.example/#capture`. Replace the example origin with your paired Nimis HTTPS origin, including its port if needed. Keep `/#capture` exactly as shown. Never include variables, shared content, pairing codes, tokens or other secrets in this address.
5. Add [Open URLs](https://support.apple.com/guide/shortcuts/apdaf74d75a5/ios) with the output of that fixed **URL** action. Check that **Shortcut Input** goes only to **Copy to Clipboard**. Save the shortcut.

Test with one harmless line of text. Choose **Share → Capture in Nimis**. Check the host and confirm Quick capture opens without inserting the text. If another draft is already open, finish or discard it first. In Quick capture, tap the text box and choose **Paste** before the clipboard expires. Review the draft and any attachment, confirm or change **Send to**, then tap **Send**. If the destination is unavailable, choose an eligible assistant explicitly or cancel.

**Local Only** prevents Handoff clipboard sharing. Expiration clears the clipboard item, leaving any pasted draft or sent message intact. Closing the editor does not clear the clipboard early. If the browser asks for pairing, pair separately and run the shortcut again. If capture doesn’t open, tap the pencil. If an image won’t paste, use the screenshot picker. This is a manual handoff into ordinary history. It does not add a native share extension or automatically submit the shared item.

## Talk with the assistant

Select the waveform button in the assistant's composer to start a hands-free conversation. It needs **Settings → Voice → Voice input** on (whisper.cpp), and it speaks replies when **Read aloud** is on (Kokoro). Both run on the Mac, so nothing is sent to a cloud speech service and there's no per-minute cost. Speak, then pause: about 0.8 seconds of quiet ends what you said, and it's transcribed and sent straight to the assistant. If you carry on talking before it's sent, both parts go as one message. Sounds that Whisper turns into filler ("Thank you.", "you") aren't sent. By default, longer hands-free replies go to the configured utility model for a one- or two-sentence spoken brief. This counts toward model usage, separately from optional notification headlines. If the model fails or takes more than three seconds, Nimis picks a brief locally. Say **more**, **go on**, **details** or **read it all**, or tap **Hear more** to hear the full reply. Short answers and questions are spoken in full. Turn off **Brief first in hands-free** under Read aloud on this device to hear replies as they stream. The regular player always reads full replies.

Use the speaker next to the composer to read new replies in the open thread automatically on this device. It starts off. Turning it off stops playback and clears the queue. During hands-free conversations the speaker mutes replies for that conversation. **Settings → Voice → Advanced** disables Nimis reply playback across devices.

Talk over a reply to stop it at once. What you say goes to the assistant, and the rest of that turn stays on screen without being spoken. While it speaks, it takes louder and longer speech to interrupt, so its own voice from the speakers doesn't stop it. Headphones work best. Tap **Speaking** or press Escape to stop speaking without saying anything. When the assistant stops for an approval or a question, it says so and shows **Needs you**: answer it on screen, since a spoken reply is queued as a new message. Select the button again, press Escape while it isn't speaking, or leave the thread to end the conversation. It also ends if the microphone is taken away (a call, or a phone's screen locking). Dictation and auto-read for that thread pause meanwhile, on that device only: another device with the thread open and auto-read on still reads its replies.

On a phone, open Nimis through its `https://` address and tap the button to start. iOS stops the browser's microphone when the screen locks, so a conversation needs the screen on. With the phone locked, use the voice shortcut instead.

### Even G2 glasses

Even Realities G2 glasses can ask the default assistant through the Even app's Custom agent, with the phone locked. Turn on remote access and reach it from the phone through Tailscale (`tailscale serve` gives an `https://` address). In **Settings → Voice → Even G2 glasses**, choose **Make a token** and copy it. In the Even app, open Even AI's settings, choose **Custom agent** under agent configuration, enter `https://<your Mac's tailscale serve address>/even` as the URL and the token, save, then tap the agent to select it. Ask with "Hey Even".

The token only reaches `/even`, an OpenAI-style chat completions endpoint. A POST to `/even`, `/even/v1` or either with `/chat/completions` asks; a GET to any of them but the completions path lists one model, for clients that check. Nimis sends the last user message to the assistant with a visible note to answer in under 300 characters, ignores the model, system message and history, and cuts replies to 400 characters so the glasses show them. Fields naming a destination (`assistantId`, `threadId`, `projectId`, `privacy`, `incognito`) and query strings are refused rather than sent to the default assistant. It answers as JSON in `choices[0].message.content`, or as one server-sent event when a client asks to stream; errors keep their status and also carry their message there. Like the voice shortcut, it waits up to 50 seconds; a slower reply goes to the phone through ntfy when phone notifications are set up. **Turn off** or **New token** refuses the old token's new requests at once; a question already being answered still gets its reply.

The glasses have no speaker. To hear replies on AirPods, set up phone notifications (Settings → Notifications), tick **Also send replies as phone notifications** under Even G2 glasses (off by default), and on the iPhone turn on **Settings → Notifications → Announce Notifications** for ntfy. Each reply the glasses get in time then also goes to the ntfy topic, as the same short text titled "Nimis", so Siri can read it with the phone locked; slower replies still go once, as above. It's sent only when alert previews are on and the assistant's alert rules send decisions immediately; phone quiet hours don't hold it, since you just asked. A failed turn's notice is sent like a reply, but the endpoint's refusals and errors aren't. Sending happens in the background, so ntfy being slow or down never delays the glasses.

Even's own documentation wasn't available to check against. The app version, menu names and request format follow community reports (the app posts `{"model": "openclaw", "messages": [{"role": "user", "content": "..."}]}` with a bearer token to exactly the configured URL, doesn't stream, and shows about 400–500 characters), so the endpoint accepts several URL forms and parses requests tolerantly.

## Thread permissions

[The MCP parity contract](MCP-PARITY.md) describes the tests, trusted-base comparison and when a change needs a new user decision.

Workers can finish an assigned outcome without access to the assistant’s private conversation. Asking for a PR includes pushing the branch and opening or updating the PR. The user’s latest instructions apply across handoffs. Nimis still enforces tool approvals. The assistant has its own guidance, home, memory, lookup helper and handoff. All threads get the same coordination tools. A thread can search code and history on registered repositories’ remote default branches, send phone notifications through your configured topic and review its own delegated worktree assignments for completion. A change to global GitHub quiet time needs your direct approval. Provider approvals still apply. Existing Codex sessions keep their original tools on resume. Start a fresh thread for the new tools.

## Checklists and thread instructions

[Review Nimis prompts](PROMPTS.md) in one place. Edit the linked source and run `npm run prompts` to refresh it. For new prompts, add a rendering with synthetic inputs in [the generator](scripts/prompts.ts) or surround inline source with standalone `// @prompt Short title` and `// @endprompt` comments outside the string. The test suite checks the generated file.

Each coordinator keeps a private checklist for tasks that don't yet have a thread. Once a worker takes a task, the coordinator follows it through watches.

Give instructions in the conversation. Open a linked PR from the thread header. Nimis does not merge automatically.

Both ordinary threads and the assistant can steer and reuse workers across local projects without an extra delivery prompt. A message can start a turn and spend usage. Provider permissions still apply.

Upgrading preserves conversation history, watches, checklists and paused conflict resolution. For batch work, tell the assistant how many workers to run at once if you want a specific limit.

When upgrading from assistant goals or tracked work, watches and PR links continue to represent active work. Other unfinished items move to the responsible coordinator’s private checklist. Former grants expire. Goal workers stay stopped with queued messages waiting for you, and the Codex assistant starts a fresh session to pick up the current tools.

## Briefings

**Schedules → Morning briefing** or **Evening briefing** opens a schedule draft with the **Briefing** box ticked. Set its time, project and prompt, then save. Each run starts a new thread in the project's folder. Nimis adds what it recorded since the project's previous briefing of either kind, or the last 24 hours before the first: threads waiting on you, other thread activity, and linked issues and PRs with their CI and review state and links. It says when GitHub status is stale or unavailable, so the briefing can tell unknown from unchanged. Nimis doesn't track releases, so the agent checks them itself. When phone notifications are set up, the briefing's reply goes to your phone once, or a short notice if its turn failed or was stopped. During phone quiet hours it waits for the quiet hours recap. A briefing cut off by quitting Nimis isn't sent. Times follow the Mac's time zone. Pause a briefing to turn it off. Briefings are set up in the app only, not through MCP.

## Native schedules through nimis MCP

Use `list_schedules({projectId})` for timing and status in the calling thread's repository. Outside its repository, a thread sees only its own schedules. Your request or the thread's assignment is the decision, so Nimis creates or replaces a schedule in any repository or `@no-project` without a second prompt. Your provider's permission mode may still ask before the tool runs. Only you can allow that prompt, not a watching thread, because schedules commit future usage. Before calling, check the project, destination and timing, and for a replacement the schedule's name and ID from `list_schedules`. A thread can't change schedules while a turn you stopped is ending. Only the creating thread can change a `managed` entry. UI-created schedules and definitions subsequently edited in the UI stay under UI control. The list omits prompt bodies and error text.

1. Call `preview_schedule({when})` before committing usage. A one-off uses `{"kind":"once","at":<Unix milliseconds>}`. Cron such as `{"kind":"cron","cron":"0 9 * * 1-5"}` runs at 9 am on weekdays in the **Mac's local timezone**, which can differ from the phone's. Check the returned zone and local time. Native daylight saving rules apply. A skipped hour rolls forward and a repeated hour uses the first occurrence.
2. For requested work, including any recurrence, call `create_schedule({requestId,input})`. Supply a stable unique request ID per creation. Replays are rejected even after deletion. The regular input has `projectId`, `name`, `prompt`, `when`, `threadId`, `workspace`, `model`, `permissionMode` and `effort`. Use the current thread ID to continue here, another active thread ID in the destination project to use that thread, or `null` to start a new thread each run. Existing threads keep their settings. Matching pending or paused prompts to the same destination are rejected.
3. For each change supply `id` and the last observed `updatedAt` as `expectedUpdatedAt`. Older sessions may still send `confirm:true`, which is ignored. Use `update_schedule` with a complete replacement input, `set_schedule_paused` with a boolean `paused`, or `delete_schedule`. Resume skips missed times. For regular schedules, `run_schedule_now` dispatches even while paused and leaves the next time unchanged. Retry with the same revision. On conflict inspect the list before deciding whether another action is warranted.

For a requested assistant follow-up, use the same create and update tools. Replace `model`, `permissionMode` and `effort` with the exact ordinary assistant thread ID from `list_threads` as `primaryId`, a `delivery` of `assistant`, `thread` or `worker`, and a `condition` of `ready` or `attention`. For worker delivery include the shared `roleId` from `current_thread` with `roleProject` set to the destination. Each worker uses the latest role instructions and the assistant’s model, effort and permissions. The assistant must fit the creator’s original and current permissions and any role limit. The creator keeps management rights. Changing assistants or replacing the project folder requires a new schedule.

Use a watched ordinary `threadId` for thread delivery, attention checks or a one-time `{"kind":"idle"}` trigger. Otherwise use null, optionally with `briefing: true` for project context without phone delivery. Follow-ups wait for readiness, including on recurring runs. They cannot be forced with Run now. Edit an expired time or restore the original access before resuming. For an editable local draft, use `propose_assistant_settings` with `action: "followUp"`.

Runs can spend usage, including unattended recurring runs. Missed runs coalesce at startup. Dispatch success says nothing about completion. The creator must remain unsettled and both its original and current permissions must cover the schedule. Existing recipients must also fit its permission mode and be idle with an empty queue. Schedules reports skipped runs for busy delegated targets, settled owners and missed times on resume. For regular schedules, use Run now to catch up. Agents cannot settle a thread with pending work, an open PR or an active delegated schedule as creator or destination. You can settle it directly. Editing the definition in the UI disables further MCP changes and retains execution limits. To replace the delegation entirely, delete it and create a schedule in the UI.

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

Both the assistant and ordinary threads can use `snooze_thread` and `unsnooze_thread` on explicit request. The target is one active thread by ID. Use the main agent during an awake turn outside plan mode, with at least the target’s permission level. Another thread’s private assistant conversation is off limits. Your request is the decision, so Nimis applies the change without a second prompt, across projects or for a child. Your provider’s permission mode may still ask before the tool runs, and for ordinary threads a watching coordinator can answer that like any other tool prompt. Snoozing or waking the thread leaves its waiting approvals unanswered.

For “snooze these PRs until tomorrow”, first resolve the requested repository and PR numbers. Check `list_threads` and `get_thread` for an unambiguous **implementing** link per PR. Never infer a match from a title, a review link or a mention. Before making any changes, clarify missing or competing matches, multiple affected threads beyond those requested, or a thread that also covers other PRs. Show the mapping and ask which threads to include. Snoozing affects the entire thread. It leaves GitHub unchanged.

Resolve tomorrow as the next calendar day in the user’s timezone. Ask for the local time or zone if unclear, including ambiguous daylight-saving times. Use the same exact `until` (Unix milliseconds) once per distinct confirmed thread, in sequence. For a duration use `minutes` instead, from 1 to 525600 whole minutes starting when Nimis applies the snooze. Both forms allow up to 365 days. Report each result and the returned wake time in the user’s timezone, including any skips or failures. Recheck before retrying.

A snoozed thread keeps running. A direct user message can bring it back early. The assistant stays pinned even when snoozed. Snoozing it again replaces its deadline. `unsnooze_thread` wakes it immediately without sending a message. The owning Mac moves it to the top of the project. A viewer’s saved Grouped order takes precedence when waking or restoring threads. An already awake thread stays awake. On wake, existing automatic work and held updates can resume and spend usage. An earlier deadline can resume them sooner, and the tool result notes both.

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

The conflict prompt asks the worker to verify the PR and revisions, preserve both sides, retest and get independent review of substantive resolutions. The user’s instructions determine what happens next.

## Watch PR changes

A thread can opt into `pr-ci` and `pr-review` separately through `create_thread` or `watch_thread`. These follow explicitly linked PRs and PRs found on the watched thread’s own branch. The existing `pr` watch still covers merges, closures and new conflicts on implementation work.

The first GitHub refresh establishes a baseline. Later refreshes report a settled CI rollup for a new head or a changed outcome, a changed review decision, and unresolved review counts that rise or reach zero. Each update names the observed head. These observations can become stale. Verify the exact reviewed head, all required checks and required human approvals before merging.

### Attention modes

Choose **Normal** or **Focus** in **Settings → Notifications** on the Mac hosting the work. Focus holds routine results until you switch modes. Decisions alert immediately by default. Under **Settings → Assistant**, select a home and choose delivery for each mode and kind of update.

- **Silent** leaves results in the conversation.
- **Inbox** also highlights unread results in the sidebar.
- **Digest** groups outstanding updates into one catch-up when you leave the mode. Silent or Inbox in the next mode suppresses that alert.
- **Immediate** uses enabled alerts. Only immediate replies can auto-read on a device with automatic reading enabled.

Requests still need an answer. A mode change never approves one or authorizes a wake alarm. Turn off **Show alert previews** to hide notification details and lock screen playback metadata. The in-app player still shows the text being read. This does not mute speech. Catch-ups are never read automatically.

Held desktop references and phone recaps survive restart. Phone messages sent as routine updates follow the routine rule. Other phone messages and high priority updates follow the decision rule. A digest waits for both the mode and phone quiet hours to end. Changing phone topics discards the old backlog. Linked Macs check again on sync and use their own alert settings. Focus on the receiving Mac can delay an alert further.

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

Only an automatic turn replying exactly `PR_FOLLOWING` skips routine completion news to its parent. Report blockers, decisions, changed permissions, tested revisions, required reviews and verified completion normally. To get details for one PR, include `verbosePr` with its full ref and choose `pr-ci` and/or `pr-review`.

Replace the watch without `followPr` or unwatch to cancel future turns. Interrupt running work and communicate holds immediately. Instructions to either thread, a stop, or a permission change also end delegation. Requesting private changes cancels the owner’s automatic follow-up for that PR. Explicit watches and eligible follow-up assignments survive restart with their remaining budget. At the limit, the coordinator can take over or renew the assignment.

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
| `npm run test:all` | Run the macOS packaging tests and, if they pass, the Vitest suite. Exits non-zero if either fails. On other platforms the macOS-only cases are skipped. Extra arguments go to Vitest, e.g. `-- --maxWorkers=4`. |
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

In **Settings → Assistant → Advanced → Automatic handoff**, choose a context threshold (75% by default, at most 75%) or Off. Only the assistant hands off. After each of its finished turns (answering you, a thread's news, a nudge, or nothing; not a new session's welcome or `/compact`), Nimis compares the latest request's input tokens with the provider's reported context window. For Claude it uses at most 200k tokens, where Claude Code compacts on its own (at about 83%) even with a larger window, so the cap leaves a turn's worth of margin for the handoff to come first; compaction stays as the fallback when a long turn fills the context before it ends. Once they pass the threshold, Nimis stops the session between turns, before anything queued starts another turn, and starts a fresh one with the next message, instead of leaving the conversation to compaction. Queued messages, news and nudges don't hold it up: they wait for the new session and reach it once, after its seed. Nor does a watched thread waiting on an approval: the seed lists it with that state. It waits only while the assistant is in a turn, has its own approval waiting, has work running in the background, or hasn't yet delivered an earlier handoff's seed, and goes as soon as that clears. While it waits on background work, news of the threads it watches waits too, for up to 10 minutes, rather than starting another turn on the full context. Nothing else is held: a message from you or a thread, or a note from Nimis (such as one saying you put work on hold), goes at once, ahead of the held news. Missing readings defer it too.

The fresh session's first message carries a short note from Nimis, the watch list and the latest messages quoted verbatim (up to 16 of them, labeled by who sent them). Nothing is summarized by a model, so the handoff costs no extra calls and loses nothing it quotes. To preserve restrictions, automatic handoff and compaction can include up to 40 earlier direct messages and answers (16,000 characters), quoted whole. Nimis flags missing history. Quoted history cannot authorize a merge. **New session** starts a separate conversation and retains the private checklist, watches, notes and pauses. Temporary defaults and worker merge instructions expire.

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
- **Read and write** adds `change_bead`. Ask an agent to create a task, claim it, close it or add/remove a blocking dependency. The task named by `id` waits for `dependsOn`. Claims use a per-thread actor and replace the primary link. Closing work is independent of settling threads.

All worktrees use the registered project folder. Register the main checkout with its own `.beads/metadata.json`. Use a standalone embedded database. Shared servers, custom data directories, redirects, local routes and `.beads/.env` are unsupported. Nimis uses the [v1.4.0 CLI contract](https://github.com/steveyegge/beads/blob/v1.4.0/docs/CLI_REFERENCE.md), never installs Beads, and uses `--readonly` for queries. Trust the CLI and repository configuration, including its database and hooks. These controls apply to Nimis tools. Separate shell access still follows the provider’s permissions.

Open **Project tasks** beside the project name to filter recent, ready or blocked tasks and link unlinked threads. With write access, create tasks, change titles and priorities, or confirm closure. Refresh to see external changes.

### Optional manual sync

With Read and write saved, select **Turn on sync** in Project settings. Confirm the destination and check for private data first. This shares the full task history with the repository. Nimis registers the Git origin as a local Beads remote named `nimis` to avoid committing configuration files. It also recognizes an existing matching Beads origin using the default data ref. Use HTTPS, an explicit SSH URL, GitHub’s `git@github.com:owner/repo.git` format or a local Git path. Other relative SSH paths and custom data branches are unsupported. It publishes the first history with `bd dolt push`. Subsequent **Sync now** actions pull and publish changes with `bd sync`. Each requires confirmation. There is no background schedule. Nimis disables automatic pushes for its ordinary task calls.

Beads uses `refs/dolt/data` and can create a helper branch named `__dolt_remote_info__`. Normal Git pushes do not synchronize tasks. Sync one checkout at a time to avoid concurrent uploads damaging shared history. Beads can resolve competing edits to the same field by keeping the latest value. Resolve remaining conflicts with bd before retrying. If an unconnected checkout already has a shared history on its remote, reconcile it with [the Beads CLI](https://github.com/steveyegge/beads/blob/v1.4.0/docs/getting-started/sync-setup.md) first. Check `bd dolt remote list` and verify both sides after a failed transfer. Sync was tested against disposable local Git remotes. GitHub transport is unverified.

To test against an installed bd 1.4.0, run `NIMIS_TEST_BD=1 npm test -- src/main/beads.test.ts`. This uses a disposable clone and an isolated HOME.

## License

[Apache License 2.0](LICENSE)

## Linked devices

**Only link Macs you own.** All linked Macs have full mutual access, including private assistant conversations, tools, files shown in diffs, approvals, paid work, setup scripts, app updates and membership changes. There is no primary Mac. **Existing valid pairs automatically gain full mutual access when both update**, even if thread access was previously off or view only. Revoke an unwanted pairing before updating. While one Mac is older, the previous pairing and restrictions still apply. Unpaired installations stay separate.

1. Open **Settings → Remote access → Linked devices**. On a trusted network enable encrypted LAN on each Mac and select a private IPv4 address. Allow Local Network access if macOS asks. Enable Bonjour to find changed addresses. It advertises a device ID and port 4781. Discovery alone grants no access.
2. For Tailscale alone or as fallback, enable Remote access behind Tailscale Serve on both Macs and enter their HTTPS origins on the inviter. Leave both blank for LAN only. Each pair needs a mutually reachable route.
3. On **any** member choose **Create one-time code**. Transfer the code privately and paste it on the new Mac within ten minutes. Choose **Request full mutual access**. Compare the fingerprints on both screens and confirm the new Mac on the inviter. Cancel an unexpected request. A cancelled or expired request needs a fresh code.
4. Check names, IDs and transport under **Linked devices**. Macs reconnect independently after sleep and restart. To repair a stale route use **Reconnect** or enter a private IP and port. Offline threads disappear until their Mac reconnects, and its sidebar section says why. Device management stays here, and **Desktop work** at the bottom lists assignments to other Macs with their lead, worker and **Cancel work**.

### Trust and removal

If a legacy pair is disconnected or its upgrade handshake is interrupted, one Mac may still show an offline pairing after the other removes it. Access remains blocked. Remove the stale pairing on that Mac before linking again.

**Remove** cuts off the selected identity locally and propagates a signed removal to other members, including offline peers when they reconnect. Removing a Mac does not stop running work, erase copies, rotate credentials it has seen or immediately reach a disconnected network. Isolate a lost device and review work and secrets separately. Rejoining requires fresh keys and human approval. If all routes are lost, restore connectivity to a member with the removal record.

Each Mac keeps its own Ed25519 signing and X25519 exchange keys in its local profile. Keep that profile private and do not clone it to another machine. The one-time invitation pins the inviter. Existing installations authenticate the upgrade with their old pair secret. Members exchange a signed log of introductions and removals over direct TLS connections. LAN pins the certificate. Each pair derives a separate key with HKDF and authenticates encrypted requests and responses with AES-GCM. No repository or execution service is replicated. Group metadata includes names, addresses, certificates and public keys.

Concurrent additions by different members merge. Removal survives older snapshots. If a removed member independently introduced another Mac that the remover had not seen, that introduction and its descendants lose access too. Re-enroll those Macs explicitly. A removed carrier can still pass along removals signed by known active members. An isolated Mac cannot prove that it made a change before its own removal. It keeps a reminder of the devices it removed. Check the remaining members and repeat any missing removal there. A removal made by an excluded introduction cannot newly take effect, and previously accepted removals stay in force. If two sides cut off each other, remove any stale links and use a fresh code. When every peer has been removed, entering a fresh code replaces the empty group and stops serving its removal records. Members can keep working together during a partition and may make conflicting decisions until they learn about removals. There is no global lock or instantaneous revocation. Membership assumes trusted members and intact local databases. Restoring a backup can restore stale knowledge until the next successful sync.

### Continue threads from any Mac

The sidebar has a section for each linked Mac, by name, with a short device ID for duplicate names. A line under its name explains when its threads are limited or missing: offline, not sharing, connecting, or sharing only the basic level. A Mac that shares only the basic level, or runs an older version, lists its open threads and those awaiting an answer; opening one shows its latest 20 messages and lets you answer its pending requests. Update both Macs or enable thread sharing there for everything below. Matching repositories have separate headings on each Mac. Use **Run on** or the + by a remote project. Check the machine, project, workspace and host defaults before starting. A project’s + targets that Mac. Other entry points can use related work or the last checkout used for the repository. Existing threads stay with their owner. New remote threads use the host’s provider, model, effort and permission mode. Sessions, credentials, worktrees and execution stay there.

Open a paired row to read its timeline. History loads in pages, then the open conversation checks for new events and partial text several times a second while active. **Changes** reads the owner’s checkout on demand. Refresh to check again. File previews, attachment transfers and individual task controls remain on the owner. **Queue** waits behind current work, **Steer** targets a supported live turn, and **Stop** pauses queued work. Codex can start another turn on the same Mac if it declines steering. Paired drafts stay in memory only while the current access grant lasts. Human actions never fall back to this Mac or queue for later network delivery. After an uncertain result check the host, including its queue, before sending again.

Sidebar and notification updates follow the pairing poll and can lag several seconds. Paired alerts use this Mac’s sound, Dock and notification preferences. Open them to review requests on the correct thread. Reading clears the owner's unread state. Dismissing a notification clears that alert on connected Macs after sync without answering a pending approval. System notification dismissal depends on the OS delivering the close event. Sidebar organization and drafts stay local. Paired phones list each Mac's threads at the basic level, with the latest messages and pending requests. Linking and full conversation access require a desktop.

Human sharing gives agents no additional approval rights. Use `desktop_work` to check ownership, routing and your assignments. Use `manage_desktop_work` to assign, steer or stop within the existing authority limits. Inbound workers cannot delegate onward. A request ID stays bound to the original destination. Duplicate active assignments from this Mac are checked across known checkouts. Different leads in a partition can still start overlapping work. Inspect the owning Mac after an uncertain delivery. No automatic reroute or repeat launch occurs.

**Versions and updates** shows each running commit. Choose a trusted remote branch or full commit already available from the repository. Build scripts run as you. Review each build before approving relaunch. For a rolling update, start on one remote Mac. After it restarts on the approved commit, build that same commit on the next Mac or finish here. Each step verifies the preceding restart. Leave offline Macs for a later rollout. Versions never align automatically. A build failure leaves the running app alone. The launcher retains its startup fallback where supported. After a bad update, rebuild the previous revision and check compatibility before approving. A database warning needs local review. If the app cannot start or the management protocol is unavailable, recover on that Mac using the installation instructions above.

### Sidebar on linked Macs

Each online Mac has its own assistant, Grouped projects or Recent list, and Snoozed and Settled folds. Drag Macs in either view. In Grouped, drag project headings and active top-level rows to arrange them. Pin a project, including **No project**, to keep it above **More projects** when inactive. Your browser remembers the layout. Dragging never transfers work. An offline Mac keeps its section with a status line, and its threads return on reconnect. Search checks local messages and linked thread titles and lists project destinations by Mac.

On compatible Macs with control access, right-click a linked thread to rename it, regenerate its name, snooze or wake it, settle or restore it, or change automatic settlement. Naming can use the owner's model budget. Settling can stop work and make the thread eligible for cleanup on its Mac. Snooze durations come from this viewer's preferences. Layout changes remain available with view access. Older hosts without sidebar controls still support navigation and their existing conversation actions.

Opening Finder, editors or terminals, changing project settings, managing project tasks and bulk renaming remain local. These actions affect the desktop, project configuration or multiple threads outside the selected row. Decisions stay in the existing conversation approval flow.
