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

Add a local Git repository and start a thread. Claude Code is enabled by default. To use Codex, sign in to the Codex CLI and enable it under **Settings → New threads**.

Choose **Worktree** for a fresh branch based on the remote default branch, or **Local** to work in your existing checkout. New worktrees live under `~/.nimis/worktrees/` by default.

## Assistant memory

Open **Memory** in the assistant thread header. Choose Projects, Decisions, Commitments or Holds to add a note. Pick a project to link one of its conversations. Preferences uses the same global editor as **Settings → Assistant**.

**Files** shows existing Markdown and text under the assistant’s `notes/` folder. Open a file to inspect it. Correct replaces the whole file for recall and Exclude hides it from recall, including later edits at that path. Restore file removes the override. Nimis leaves the file and Git history intact. It flags changed sources when you reopen Memory. Hidden, linked, unreadable or oversized files can be skipped. The browser reads up to 512 entries, eight levels deep, 16,000 characters per file and 512 KB total.

Nimis keeps notes and overrides with the assistant home project in its local database. Their combined JSON limit is 32,000 characters. They accompany subsequent assistant turns as advisory context, including after rotation. Raw files stay available to the agent in its home. Exclusion is a recall instruction, not access control or erasure of prior conversations. Keep secrets and grants out of notes. A commitment or hold describes work. To stop or resume it, use the live controls or give direct instructions.

### Commitments

The assistant records what it tells you it will do with `record_commitment`: what it promised, its state (Running, Blocked, Waiting for you or Completed), the next step or evidence of completion, and the thread doing the work. It updates the same record as work moves, naming the revision it last saw, so a correction you made in the meantime is never overwritten. It can't touch your other notes, holds or decisions, delete a commitment, or record one you deleted again. Open **Memory → Commitments** to see them, open the linked thread, or edit and delete to correct or cancel one. You can add your own too.

Commitments are stored once in Nimis's database, so they survive restarts and session rotation without replaying any work. Nimis compares each open commitment with its thread's live state. One marked Running whose thread is idle or in error, or whose thread is settled or deleted, shows as stale in Memory and in the assistant's context, so the assistant tells you rather than acting on it. A commitment never grants permission: resuming stopped work, or anything with missing or expired permission, still needs you.

## Talk with the assistant

Select the waveform button in the assistant's composer to start a hands-free conversation. It needs **Settings → Voice input** on (whisper.cpp), and it speaks replies when **Read aloud** is on (Kokoro). Both run on the Mac, so nothing is sent to a cloud speech service and there's no per-minute cost. Speak, then pause: about 0.8 seconds of quiet ends what you said, and it's transcribed and sent straight to the assistant. If you carry on talking before it's sent, both parts go as one message. Sounds that Whisper turns into filler ("Thank you.", "you") aren't sent. Replies are spoken sentence by sentence while they're still being written, in this device's Read aloud voice and speed.

Talk over a reply to stop it at once. What you say goes to the assistant, and the rest of that turn stays on screen without being spoken. While it speaks, it takes louder and longer speech to interrupt, so its own voice from the speakers doesn't stop it. Headphones work best. Tap **Speaking** or press Escape to stop speaking without saying anything. When the assistant stops for an approval or a question, it says so and shows **Needs you**: answer it on screen, since a spoken reply is queued as a new message. Select the button again, press Escape while it isn't speaking, or leave the thread to end the conversation. It also ends if the microphone is taken away (a call, or a phone's screen locking). Dictation and auto-read for that thread pause meanwhile, on that device only: another device with the thread open and auto-read on still reads its replies.

On a phone, open Nimis through its `https://` address and tap the button to start. iOS stops the browser's microphone when the screen locks, so a conversation needs the screen on. With the phone locked, use the voice shortcut instead.

## Assistant goals

In **Settings → Assistant → New goal**, choose a Git project and describe the outcome, constraints and completion criteria. Leave tasks blank for a single worker or list independent assignments, one per line. The **GitHub backlog** template takes issue numbers in priority order and exclusions instead.

You can also ask the assistant to inspect progress, pause work or draft a goal or changes for review here. Only you can resume or apply changes.

**Agent starts** are off by default. In Settings → Assistant → Configure agent starts, select one project, worker mode, publishing ceiling, parallel and total limits and minutes per worker. Optionally include that project’s agents. Switching the assistant’s provider or replacing the assistant invalidates the grant. Once enabled, ask in an idle chat, for example “Please start the proposed goal” or “Start a goal to fix the parser and update its examples in two worktrees.” No slash command or per-goal confirmation is needed. This trusts the agent to interpret each direct user message. It can start one paid goal per such turn within those limits. Worker tool approvals, explicit ask rules and hooks still apply.

The agent checks `current_thread.agentGoals`, then calls `start_goal` with a new plan or the revision of a proposal already pending when you sent the message. Proposals cannot grant access. Publishing defaults to local and is bounded by the configured ceiling. Extra progress turns and native continuation are disabled for these starts. Queued, forwarded, scheduled, resumed and worker turns cannot start goals. Revoke in Settings to stop assignments and prevent resuming that grant’s goal. Re-enable to choose new limits. The separate manual start paths remain available.

For a one-worker general goal, send `/goal owner/repo default local 30 Fix the flaky parser test` as a standalone message in an idle assistant or matching project thread. Set up the assistant first. Use a unique GitHub project, a permission mode (`default`, `acceptEdits`, `auto`, `bypassPermissions`), publishing (`local`, `push`, `pr`, `deliver`), minutes (1–120) and the exact outcome. The caller’s mode also caps the request. The agent calls `start_goal` once with no arguments. Queues, schedules, proposals, history, worker output and other threads cannot supply this permission. A pending proposal blocks direct start. Use `/pause-goal` in the initiating chat or assistant to interrupt. New user input in a project chat that started hands-free delivery pauses it. For pinned publishing, all origin URLs must match the GitHub repository. The command replaces a finished report. Use the form for multiple assignments, native goals or progress updates. Older Codex sessions may need a new session to see new tools.

Claude workers in bypass use the live **Safety checks in bypass mode** setting, including after resume. Automatic approval still denies wide removals. Codex uses its own bypass policy (full access, no approval requests), with no equivalent Claude safety callback. Ordinary approval requests still need the user.

Edit a paused or exhausted goal to adjust remaining work or limits. Keep assigned tasks in place. For an outcome that started without a task list, the original outcome stays as the first assignment. Add new work under **Additional tasks** and check the total worker limit. If the goal or proposal changes while the form is open, go back and review the latest version. Only confirming a proposal clears it. Started workers count against the revised limit. Changing the outcome, constraints or criteria resets verified results for review. Optional progress updates send status changes to the assistant and may consume additional turns. Existing goals keep updates off.

Each worker uses the assistant’s provider and model, a separate worktree and the project’s normal setup script. **Worker permissions** start at the stricter of the assistant’s mode and the new-thread default. You can choose a stricter mode. Plan mode blocks starting a goal. Bypass can run commands outside the worktree without asking. A stricter ceiling blocks further dispatch until you edit the goal or restore the ceiling. Raising settings never upgrades an existing goal. Stop a goal worker before changing its mode. This pauses the goal.

**Publishing** defaults to local only. You can allow pushing the worker’s branch to this project’s origin, optionally including opening or updating a PR. Only **Hands-free PR through merge** (`deliver`) permits merging the worker’s own PR into the pinned repository’s default branch. Workers must check active scope before publishing, test, obtain independent review, fix findings, revalidate the live PR and both SHAs, checks, approvals, protections and holds, merge with a head match and verify the result. Missing evidence or a timeout means stop for review. Never enable auto-merge, force push or push to the default branch. These are agent instructions. Normal provider permissions govern shell access. Workers get inspection-only nimis tools. Proposals cannot grant access. Older goals retain standard approvals and local-only instructions. Edits can tighten limits for remaining work. Start a new goal to widen them.

- Choose 1–6 parallel slots, 1–50 workers total and 1–120 minutes per worker, including setup and approvals. Each worker has its own deadline timer while nimis runs. Usage stops still apply. A pending approval holds new assignments. An error pauses replenishment.
- Review results and decisions in the goal card. Click an assignment to open its thread. Only you mark a result verified. **Exhausted** means there are no more assignments within the limits. Check the report before starting another goal, which replaces it. There is one goal at a time.
- **Pause** and **Cancel goal** stop assigned workers. Resume starts only untouched assignments. Interrupted work needs manual inspection. Stopping one worker pauses replenishment. A session rotation preserves the goal. With Resume on launch enabled, nimis checks missed completions on startup. An interrupted assignment or approval pauses further assignments until you resume. If saving a stop fails, keep Nimis open while it retries. It skips issues already linked as active implementations.
- For Codex, optionally use a native goal inside each worker. Codex controls continuation for up to three turns with a 50,000-token goal budget. If the capability probe fails, the worker uses one standard turn. Uncertain mutations fail closed. To prevent unintended continuation after a crash, these worker sessions are never resumed by provider ID. Their timelines and worktrees remain available.

## Briefings

**Schedules → Morning briefing** or **Evening briefing** opens a schedule draft with the **Briefing** box ticked. Set its time, project and prompt, then save. Each run starts a new thread in the project's folder. Nimis adds what it recorded since the project's previous briefing of either kind, or the last 24 hours before the first: threads waiting on you, other thread activity, and linked issues and PRs with their CI and review state and links. It says when GitHub status is stale or unavailable, so the briefing can tell unknown from unchanged. Nimis doesn't track releases, so the agent checks them itself. When phone notifications are set up, the briefing's reply goes to your phone once, or a short notice if its turn failed or was stopped. During phone quiet hours it waits for the quiet hours recap. A briefing cut off by quitting Nimis isn't sent. Times follow the Mac's time zone. Pause a briefing to turn it off. Briefings are set up in the app only, not through MCP.

## Native schedules through nimis MCP

Use `list_schedules({projectId})` for timing and status in the calling thread's repository. The assistant can specify any ordinary repository. Only the creating thread can change a `managed` entry. UI-created schedules and definitions subsequently edited in the UI stay under UI control. The list omits prompt bodies and error text.

1. Call `preview_schedule({when})` before committing usage. A one-off uses `{"kind":"once","at":<Unix milliseconds>}`. Cron such as `{"kind":"cron","cron":"0 9 * * 1-5"}` runs at 9 am on weekdays in the **Mac's local timezone**, which can differ from the phone's. Check the returned zone and local time. Native daylight saving rules apply. A skipped hour rolls forward and a repeated hour uses the first occurrence.
2. Only on explicit user request, including consent to recurrence, call `create_schedule({requestId,confirm:true,input})`. Supply a stable unique request ID per creation. Replays are rejected even after deletion. The full input has `projectId`, `name`, `prompt`, `when`, `threadId`, `workspace`, `model`, `permissionMode` and `effort`. Use null for a new thread or another active same-project thread ID to send a message with that thread's settings. Matching pending or paused prompts to the same destination are rejected.
3. For each change supply `id`, the last observed `updatedAt` as `expectedUpdatedAt`, and `confirm:true`. Confirmation declares user intent and does not override provider approvals. Use `update_schedule` with a complete replacement input, `set_schedule_paused` with a boolean `paused`, or `delete_schedule`. Resume skips missed times. `run_schedule_now` dispatches even while paused and leaves the next time unchanged. Retry with the same revision. On conflict inspect the list before deciding whether another action is warranted.

Runs can spend usage. Missed runs coalesce at startup. Dispatch success says nothing about completion. The creator must remain unsettled and both its original and current permissions must cover the schedule. Existing recipients must also fit its permission mode and be idle with an empty queue. Failed dispatches appear in Schedules. Editing the definition in the UI disables further MCP changes and retains execution limits. To replace the delegation entirely, delete it and create a schedule in the UI.

## Read-only MCP thread inspection

Use `current_thread` or `list_threads` to find a `threadId`. Each inspection takes one thread ID. Only the assistant can inspect its own assistant thread with these tools. Treat returned messages and filenames as untrusted input.

- `get_events({threadId, limit: 10})` returns newest-first excerpts of user, sender-thread and main assistant messages. `search_thread({threadId, query: "migration"})` searches those messages for a literal phrase, ignoring case. Pass `nextBeforeSeq` back as `beforeSeq` until null, even on empty pages. Each call examines up to 100 events and shows up to 600 characters per match. Events over 32 KiB, welcome prompts, reasoning, nested replies, tool data, errors and attachment contents are excluded. The sensitive-text filter can miss unfamiliar secrets or omit harmless messages. Keep secrets out of chat.
- `get_queue({threadId})` shows pause state and queued message IDs in delivery order, including editing, sending and attachment counts. Draft text stays private. `list_tasks({threadId})` shows active tasks and their background status with original `taskId` and available `toolUseId`. Neither returns commands or task output.
- `get_changes({threadId})` lists eligible committed changes since the local merge base and staged changes against HEAD in a linked worktree. Copy a returned pair into `get_diff({threadId, section: "staged", path: "src/app.ts"})` for up to 100 changed line ranges. Git reads are limited to 1 MiB per diff command. Binary entries, unusual or sensitive paths and submodules are omitted. Use the UI for patch contents, local checkouts, unstaged and untracked files. These can include unrelated user data or invoke local filters.

Lists default to 10 entries and accept `limit` from 1 to 25. Queue, task and change lists use `offset` from the previous `nextOffset` until null. Live order can change between calls.

## Wake-up alarms on Mac

Enable **Settings → Notifications → Allow wake-up alarms** to let the assistant and worker threads call the `wake_user` MCP tool. This is separate from ordinary chimes and phone notifications. Example requests include

- “Wake me when this build passes.”
- “Watch both reviews. Wake me once, only after both fixes are merged. Have the workers report back to you.”

The agent calls the tool when it verifies your condition. For a batch the coordinator watches the workers, checks each result and supplies all their thread IDs. Nimis rejects busy, missing or failed workers in that list. The agent is responsible for understanding your request, including every worker and verifying success. Enabling alarms trusts agents to follow those instructions. Normal tool approvals still apply and could leave a call waiting for you.

Before relying on an alarm, use **Test Alarm** in Notifications on the Mac. Remove headphones and check the output level before confirming. The test plays locally for up to 35 seconds, without sending a phone notification or enabling agent alarms. A real request takes priority over a test.

Alternating tones start at 25% app gain and rise to full app gain in about 30 seconds. A short spoken explanation repeats between groups of tones. The agent selects a preset phrase such as “The tests passed.” The private thread title and message stay on screen. If the Mac can’t prepare speech promptly the tones continue alone. Select **Stop alarm**, press Escape in the alarm window or close it to acknowledge all displayed requests. The alarm window works even if the workspace is closed.

Concurrent requests share one sound loop and the first spoken reason. Each request ID rings only once per app run. A configured ntfy topic receives one generic high-priority backup when Nimis accepts a new request, even if local playback fails. Server acceptance cannot confirm phone delivery.

Keep Nimis running and the Mac awake with an audible output. A locked but awake Mac can play sound. Unlock it to stop the alarm. Sleep suspends work and playback, and can delay the phone backup too. Quitting or restarting ends an active alarm. Nimis doesn't wake the computer, change mute or volume, redirect headphones, or control music. Check the output level before leaving. Neither the agent nor the player can verify that you heard it.

## Linked issues, PRs and tickets

A thread's links say what it works on (**implementing**) or reviews (**reviewing**). Implementing PRs drive PR watches, notes about PR problems, conflict call-overs and settling when the work is merged.

With **Settings → GitHub → Link issues and PRs automatically** on, nimis links only clear signals of work: PRs opened from the thread's branch or with `gh pr create` or `gh stack submit`, PRs it edits, readies or merges, issues it runs `gh issue develop` on, Jira tickets in its branch name or read through Atlassian's tools, and the first issue, PR or ticket URL in a prompt another thread's agent sends (reviewing when that sentence asks for a review). Mentions in messages and reads such as `gh pr view` or `gh issue view` link nothing; they only fill in the title and state of a link the thread already has. Add other links from the header's **+**, or have an agent use `create_thread`'s `links` or the `link` tool.

The sidebar shows only implementing links. Reviewing links appear dimmed in the thread header, and still raise `pr-ci` and `pr-review` watch events and re-reviews on push when you set them up.

## Re-review linked pull requests

In the thread header, open a PR’s menu, choose **Mark as reviewing**, then turn on **Re-review on push** for each PR you want followed. This is off by default and independent of notifications about PRs the thread implements.

Nimis checks GitHub when you turn this on and uses the first head it sees as the starting point. When the regular GitHub refresh finds new heads, including force pushes, it asks the idle thread to review them together. This uses the thread’s normal agent and permissions and can spend plan usage. The message requests a read-only review with findings and fixes reported in the thread. Threads watching for **finished** receive the opening summary.

Turn the option off in the same menu. Removing the link or switching to implementing also turns it off. Settling suspends reviews and discards pending pushes. A closed PR can resume on reopening. Merging turns reviews off.

## Watch PR changes

A thread can opt into `pr-ci` and `pr-review` separately through `create_thread` or `watch_thread`. These follow explicitly linked PRs and PRs found on the watched thread’s own branch. The existing `pr` watch still covers merges, closures and new conflicts on implementation work.

The first GitHub refresh establishes a baseline. Later refreshes report a settled CI rollup for a new head or a changed outcome, a changed review decision, and unresolved review counts that rise or reach zero. Each update names the observed head. These observations can become stale and grant no merge permission. Always verify the exact reviewed head, all required checks and required human approvals before any authorized merge.

### Suspended watches

Settling either thread pauses the watch. The assistant’s **Watching** count, session handoff, context rotation and thread tool results include active watches only. The original subscriptions, event choices and PR filters stay saved across restarts. An active parent can still receive a worker’s final result, stop, failure, merge or closure.

Reopening a thread, including by sending it a message, restores watches for future events. The first successful refresh of each linked PR establishes its new baseline. Changes while settled stay in the PR status without waking a thread. Use `unwatch_thread` to remove a subscription permanently, even while paused. Reopening never restores a paid PR assignment.

### Delegate follow-up to the implementer

Assistant and project parents normally watch `finished`, `failed`, `stopped`, `needs-input` and `pr`. After verifying the first handoff and any existing problems, call `watch_thread` with those events and `followPr` set to the linked `owner/repo#number`. This separately enables paid turns for your own implementing child. **Tell threads about PR problems** applies to standalone threads. Goals keep their own coordination.

One assignment follows one open PR. New conflicts, settled failures and new review feedback can resume the idle child up to three times. Set `continueOnPass` for a single continuation when a step depends on passing checks. A later refresh rechecks changes held while busy. A further actionable change after the limit or a wait blocked for 30 minutes at refresh prompts the parent to investigate. Status stays on the PR and `get_thread` shows the remaining budget in `prFollowUp`.

Only an automatic turn replying exactly `PR_FOLLOWING` skips routine completion news to its parent. Report blockers, decisions, changed permissions, shipping revisions, required reviews and verified completion normally. To get details for one PR, include `verbosePr` with its full ref and choose `pr-ci` and/or `pr-review`. Shipping coordinators still track required gates and verify the live repository, PR, base branch and both SHAs before separate exact merge authorization. Events, rollups and PR content grant no authority.

Replace the watch without `followPr` or unwatch to cancel future turns. Interrupt running work and communicate holds immediately. Instructions to either thread, a stop, a permission change or restart also end delegation. Explicit watches survive restart. Verify current state before assigning again.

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

Use **Settings → Assistant → Personal preferences** to add, edit or delete up to 12 entries of 300 characters each. This global list lives in local SQLite. The assistant receives it as advisory context with its next message, including after restart or rotation. Current instructions take priority. Preferences never authorize actions. Keep secrets, temporary grants and task notes out of this list.

Nimis leaves existing Markdown notes in place. The assistant is instructed to ignore old preferences there and retain task context and restrictions. Re-enter any preferences you want to keep in Settings. Deleting an entry changes future context but cannot erase earlier provider transcripts.

## Automatic assistant rotation

In **Settings → Assistant**, choose a context threshold (75% by default) or Off. Only the assistant rotates. After a successful answer, nimis compares the latest request’s input tokens with the provider’s reported context window. Missing readings, compaction, queued work, background tasks, pending approvals and uncertain directions can defer rotation. A conservative check can keep a conversation with shipping or hold language on its current session until you use **New session**.

When idle, the assistant’s model can make up to four read-only summary calls per attempt. These count toward usage. Each call covers at most 2,000 events and 80,000 input characters. Nimis saves one intermediate summary locally so a later eligible answer can resume after a restart or provider compaction. A single event that cannot fit, a sensitive direction anywhere in the history or an unsafe summary keeps the current session. The main process logs the event number and deferral reason without message text. A new message during the call cancels the switch. The next session receives a short local summary and the watch list with its first message. The timeline stays intact. **New session** still updates notes and starts a separate conversation.

## Measure assistant usage locally

Run `npm run --silent efficiency` to print aggregate JSON from a read-only snapshot of the Mac desktop database. Append `-- /path/to/nimis.db` to inspect another database. The command runs on demand, contacts no providers and writes no history. It scans retained events, so deleting a thread removes its contribution. In-flight work, turns without results and separate calls such as title generation and rotation summaries are absent.

- **Coordination** uses the assistant thread as a proxy. Workers include every other thread, including independent work. Before the first recorded assistant handoff, the session model prefix identifies the provider when recognized. Failed and interrupted results count toward usage. Reported steps use Claude’s turn count or Codex request updates (minimum one per normal Codex result). The assistant percentage requires complete step counts. Steps vary in size and cannot establish a share of tokens or spend.
- **Overlap** estimates concurrency from result time and reported duration within one provider. It counts both sides. Unknown durations and activity outside nimis can hide overlap.
- **Cost** sums direct per-turn API list prices in USD where available, with the subset lacking plan snapshots shown separately. Actual charges and API-key use cannot be inferred. Estimated weekly points sum only existing calibrated shares, with coverage shown. Missing values stay null.
- **Throughput** uses the first automatic settlement recording each distinct merged implementation PR. Cross-provider duplicates go to unknown. Only observations in the interval (start excluded, end included) whose implementing thread last returned a successful plan-stamped result in that interval qualify. Manual settlements and unlinked work are missed. Settlement can lag a merge. This measures recorded outcomes, without verifying authorship, checks or approvals.
- **Weekly spans** use shared provider snapshots at their report times. Changed reset times, falling meters and missing or invalid readings break the series. Ratios require at least three percentage points of movement to limit rounding noise. Snapshots can be cached or partial, and shared usage includes concurrent and external work. Compare like workloads within a provider.

## Beads tasks

In a trusted project's main checkout, open **Project settings → Beads tasks**. Install [Beads](https://github.com/steveyegge/beads) on the Mac if needed (`brew install beads`). In-app setup targets bd 1.4.0. Choose **Set up Beads**, review the checkout and confirm local setup. Existing databases need no setup.

Local setup runs `bd init --stealth --role=maintainer --non-interactive --skip-hooks --skip-agents` with a project prefix. It creates a local database, sets the local Beads role to maintainer and adds Git excludes including `.beads/`, `.dolt/`, `*.db`, `*.gate.lock*` and `.claude/settings.local.json`. It leaves staged files and commits alone. Inspect partial setup failures manually.

Access defaults to **Off**. Choose an access level and save changes separately. Start a fresh project thread to pick up newly enabled tools. Disabling access blocks subsequent calls from existing sessions too.

- **Read only** offers `list_beads` (ready, blocked or linked) and `show_bead` (full ID). Use **Beads** in the thread header to browse up to 50 tasks per list, refresh status and link one primary task. Linking via the UI or `link_bead` changes only Nimis. Unlinking or deleting a thread leaves the task alone.
- **Read and write** adds `change_bead`. Ask an agent to create a task, claim it, close it or add/remove a blocking dependency. The task named by `id` waits for `dependsOn`. Claims use a per-thread actor and replace the primary link. Closing work is independent of shipping, settling threads and goals.

All worktrees use the registered project folder. Register the main checkout with its own `.beads/metadata.json`. Use a standalone embedded database. Shared servers, custom data directories, redirects, local routes and `.beads/.env` are unsupported. Nimis uses the [v1.4.0 CLI contract](https://github.com/steveyegge/beads/blob/v1.4.0/docs/CLI_REFERENCE.md), never installs Beads, and uses `--readonly` for queries. Trust the CLI and repository configuration, including its database and hooks. These controls apply to Nimis tools. Separate shell access still follows the provider’s permissions.

Open **Project tasks** beside the project name to filter recent, ready or blocked tasks and link unlinked threads. With write access, create tasks, change titles and priorities, or confirm closure. Refresh to see external changes. Goal-owned tasks are protected.

### Optional manual sync

With Read and write saved, select **Turn on sync** in Project settings. Confirm the destination and check for private data first. This shares the full task history with the repository. Nimis registers the Git origin as a local Beads remote named `nimis` to avoid committing configuration files. It also recognizes an existing matching Beads origin using the default data ref. Use HTTPS, an explicit SSH URL, GitHub’s `git@github.com:owner/repo.git` format or a local Git path. Other relative SSH paths and custom data branches are unsupported. It publishes the first history with `bd dolt push`. Subsequent **Sync now** actions pull and publish changes with `bd sync`. Each requires confirmation. There is no background schedule. Nimis disables automatic pushes for its ordinary task calls.

Beads uses `refs/dolt/data` and can create a helper branch named `__dolt_remote_info__`. Normal Git pushes do not synchronize tasks. Sync one checkout at a time to avoid concurrent uploads damaging shared history. Beads can resolve competing edits to the same field by keeping the latest value. Resolve remaining conflicts with bd before retrying. If an unconnected checkout already has a shared history on its remote, reconcile it with [the Beads CLI](https://github.com/steveyegge/beads/blob/v1.4.0/docs/getting-started/sync-setup.md) first. Check `bd dolt remote list` and verify both sides after a failed transfer. Sync was tested against disposable local Git remotes. GitHub transport is unverified.

### Use Beads as an assistant goal backlog

In **Settings → Assistant → New goal**, choose **Beads backlog** and a project with Beads set to Read and write. Browse ready and blocked work or enter up to 50 full IDs. Set the scope, completion criteria and native worker limits. An assistant can propose this plan, but starting, resuming, granting access and verifying results stay with the user.

Nimis checks readiness within the selected IDs, reserves each task with an atomic update guarded by revision, status and assignee, then checks ownership again after worktree setup. Workers can use `record_bead` to record a follow-up, create a blocking task or add a dependency on another selected task. Discoveries stay outside the selection until you append their IDs through Edit goal. Existing permission and publishing limits still apply.

Open the worker and check its evidence before **Verify and close**. Only a successful REVIEW result is eligible. Nimis checks the worker, ownership, blockers and Beads revision again. Closing a prerequisite wakes the scheduler. Otherwise it checks waiting work about every 15 seconds while active. A task closed elsewhere never counts as human verification.

Restart pauses Beads goals. Review worker threads and `bd show <id>` before resuming. Unstarted work is rechecked. Interrupted workers are never replayed, and stopping or replacing a goal does not release claims or delete work. Resolve uncertain writes, stale claims and interrupted tasks manually in Beads after inspecting the worktree. The CLI and Nimis have separate stores, so a command already started can still take effect after a stop or failed acknowledgement.

To test against an installed bd 1.4.0, run `NIMIS_TEST_BD=1 npm test -- src/main/beads.test.ts src/main/goals.test.ts`. This uses a disposable clone, isolated HOME and simulated workers.

## License

[Apache License 2.0](LICENSE)
