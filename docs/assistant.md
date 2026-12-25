# The assistant

The assistant is a long-running thread with its own home folder, memory and coordination duties. Set one up in **Settings → Assistant**.

Other threads on the same desktop, including other assistants, can [read and search its messages](agent-tools.md#reading-other-threads). Its memory, home folder, queue and approvals stay its own.

## Memory

Open **Memory** in the assistant thread header. Use **Add note** for general context, or choose a project and optionally link a conversation. Search and filter all saved notes together. Older notes keep their links, dates and reasons. Edit global preferences in **Settings → Assistant**.

**Automatic saving** starts on for each home. With it on, edits to existing notes save as you type and manual session changes ask the outgoing assistant to update its notes. Turn it off to require **Save changes** and skip that outgoing request. The setting takes effect on the next turn and survives a restart. Nimis also asks the assistant to write notes only on explicit request. That instruction cannot restrict filesystem tools, cancel work already in progress or change provider retention.

Use **Expiry** to stop including a note at the start of a chosen UTC date. The note stays available to inspect, edit, forget or reactivate by removing its expiry. An expired correction keeps the original file excluded. Expiry never releases a conflict hold. **Forget** removes a saved note, and **Exclude** forgets a correction while keeping its source out of future recall. Neither removes earlier chats, provider records, files or Git history.

**Files** shows existing Markdown and text under the assistant’s `notes/` folder. Open a file to inspect it. Correct replaces the whole file for recall and Exclude hides it from recall, including later edits at that path. Restore file removes the override. Nimis leaves the file and Git history intact. It flags changed sources when you reopen Memory. Hidden, linked, unreadable or oversized files can be skipped. The initial view reads up to 512 entries, eight levels deep, 16,000 characters per file and 512 KB total. Select **Search larger collection** to scan up to 4,096 entries, 16 levels deep, 256 KiB per file and 8 MiB total. Use the search box to filter the results. For long files, enter a replacement note of up to 16,000 characters or exclude the file.

To search those files for one turn, start a message to the assistant with `Recall notes: release checklist`, replacing the example terms. Nimis sends the model up to four matching excerpts of 1,000 characters each, ranked by distinct search terms, and asks it to cite file paths and modification dates. Use the first line for up to 12 terms and put your question below it. Explicit recall uses the larger scan limits and the same overrides. **View memory** flags incomplete scans and results limited to the top four matches. Nimis scans again on each request. Replayed inputs skip file search, so repeat requests held during restart recovery once the session resumes. Earlier excerpts can remain in provider history. Saved notes linked to unavailable projects or conversations remain editable in Memory but are omitted from new context. If this hides a file correction, Nimis also asks the assistant to avoid reading or updating the folder directly so the original stays out of handoffs.

Nimis keeps notes and overrides with the assistant home project in its local database. Their combined JSON limit is 32,000 characters. They accompany subsequent assistant turns as advisory context, including after a handoff. Raw files stay available to the agent in its home. Exclusion is a recall instruction, not access control or erasure of prior conversations. Keep secrets and grants out of notes. Notes do not assign work or grant permission. Older notes that pause automatic conflict resolution are marked. Changing their links changes the scope of that pause, and removing them removes that particular pause. To stop or resume it, use the live controls or give direct instructions.

## Instructions

**Settings → Assistant → Instructions** shows the full text an assistant gets. Start from **Blank** or the **Coding** preset, which improves with Nimis updates. Add your own lines after the preset and each new session gets the latest preset with your lines kept. If you edit the preset itself, your copy stays exactly as you saved it. After an update, Settings shows what the new preset would change so you can use it or keep yours. Copies saved by earlier versions of Nimis work the same way. If a new session is called off before it saves your changes, for example because you stopped it or Nimis restarted, the thread says so and Settings shows the changes again on the device you made them on, unless you saved others since.

## Preferences

Use **Settings → Assistant → Personal preferences** to add, edit or delete up to 12 entries of 300 characters each. This global list lives in local SQLite. The assistant receives it as advisory context with its next message, including after restart or a handoff. Current instructions take priority. Preferences never authorize actions. Keep secrets, temporary grants and task notes out of this list.

Nimis leaves existing Markdown notes in place. The assistant is instructed to ignore old preferences there and retain task context and restrictions. Re-enter any preferences you want to keep in Settings. Deleting an entry changes future context but cannot erase earlier provider transcripts.

### Proposals

An agent can propose a new assistant, an instructions, preference or profile change, automatic saving or a follow-up draft (`propose_assistant_settings`), or a shared worker role (`propose_worker_role`). In [Bypass](agent-tools.md#what-agents-can-do), these changes apply immediately, including browser switches that can expose saved logins and follow-ups that can spend usage. In other modes the proposal shows in the thread with **Cancel** and **Review and edit**, on the computer or on a paired phone. With phone notifications set up, Nimis also sends one under your attention settings. It waits with no timeout until you approve or cancel it, or the turn ends. Only one assistant settings proposal waits at a time. Review browser profile switches on the computer; a paired phone can only cancel them.

## Browser profile and managed accounts

In **Settings → Assistant**, choose the assistant's embedded browser profile and connect managed MCP accounts, on the computer or from a paired phone. Switching to another browser profile asks you to confirm. Turning it off doesn't. Outside bypass, review agent proposals to switch profiles on the computer. Connecting an account shows the server, the account and who can use it, and sends the token only after you confirm. Disconnecting takes effect at once.

## Automatic handoff

In **Settings → Assistant → Automatic handoff**, choose a context threshold (75% by default, at most 75%) or Off. Only the assistant hands off. After each of its finished turns (answering you, a thread's news, a nudge, or nothing; not a new session's welcome or `/compact`), Nimis compares the latest request's input tokens with the provider's reported context window. For Claude it uses at most 200k tokens, where Claude Code compacts on its own (at about 83%) even with a larger window, so the cap leaves a turn's worth of margin for the handoff to come first; compaction stays as the fallback when a long turn fills the context before it ends. Once they pass the threshold, Nimis stops the session between turns, before anything queued starts another turn, and starts a fresh one with the next message, instead of leaving the conversation to compaction. Queued messages, news and nudges don't hold it up: they wait for the new session and reach it once, after its seed. Nor does a watched thread waiting on an approval: the seed lists it with that state. It waits only while the assistant is in a turn, has its own approval waiting, has work running in the background, or hasn't yet delivered an earlier handoff's seed, and goes as soon as that clears. While it waits on background work, news of the threads it watches waits too, for up to 10 minutes, rather than starting another turn on the full context. Nothing else is held: a message from you or a thread, or a note from Nimis (such as one saying you put work on hold), goes at once, ahead of the held news. The queue above the composer says when news is held for this. Missing readings defer it too.

The fresh session's first message carries a short note from Nimis, the watch list and the latest messages quoted verbatim (up to 16 of them, labeled by who sent them). Nothing is summarized by a model, so the handoff costs no extra calls and loses nothing it quotes. To preserve restrictions, automatic handoff and compaction can include up to 40 earlier direct messages and answers (16,000 characters), quoted whole. Nimis flags missing history. Work you already asked for carries on, including PRs you told it to ship. **New session** starts a separate conversation and retains the private checklist, watches, notes and pauses. Temporary defaults and earlier merge instructions expire.

## Checklists and thread instructions

A watched thread is reported finished once its background work has ended too. If only a command is left running five minutes after its turn, such as a dev server, the watchers hear that it finished and that the command is still running. Automatic PR follow-up keeps its own deadline instead. For a thread on a linked desktop, they still wait for the command to end.

Each coordinator keeps a private checklist for tasks that don't yet have a thread. Once a worker takes a task, the coordinator follows it through watches.

The assistant's header shows both: **Checklist** counts its items and **Watching** the threads it watches, here and on linked desktops. Open it to read the items, see each thread's status and open a thread. It works on a paired phone too. It's read-only, so tell the assistant to change an item. Settling a thread here pauses its watch and leaves it out. A thread on a linked desktop that's offline shows its last known title, except on a phone, which isn't sent those titles. A phone also isn't told about background work there, so it shows such a thread as **Idle** rather than **Finished**.

Give instructions in the conversation. Open a linked PR from the thread header. Nimis does not merge automatically. With the Coding preset, telling the assistant to “ship” a PR means it merges that PR itself once it’s reviewed clean and passes its checks and approvals. Asking it to implement something or open a PR doesn’t.

Both ordinary threads and the assistant can steer and reuse workers across local projects without an extra delivery prompt. A message can start a turn and spend usage. Provider permissions still apply.

Upgrading preserves conversation history, watches, checklists and paused conflict resolution. For batch work, tell the assistant how many workers to run at once if you want a specific limit.

When upgrading from assistant goals or tracked work, watches and PR links continue to represent active work. Other unfinished items move to the responsible coordinator’s private checklist. Former grants expire. Goal workers stay stopped with queued messages waiting for you, and the Codex assistant starts a fresh session to pick up the current tools.

## Briefings

**Schedules → Morning briefing** or **Evening briefing** opens a schedule draft with the **Briefing** box ticked. Set its time, project and prompt, then save. Each run starts a new thread in the project's folder. Nimis adds what it recorded since the project's previous briefing of either kind, or the last 24 hours before the first: threads waiting on you, other thread activity, and linked issues and PRs with their CI and review state and links. It says when GitHub status is stale or unavailable, so the briefing can tell unknown from unchanged. Nimis doesn't track releases, so the agent checks them itself. When phone notifications are set up, the briefing's reply goes to your phone once, or a short notice if its turn failed or was stopped. If it can't be sent, Nimis tries three more times over about six minutes, unless you read it in Nimis or Nimis quits first. If only ntfy's answer was lost, it can arrive twice. During phone quiet hours it waits for the quiet hours recap. A briefing cut off by quitting Nimis isn't sent. Times follow the computer's time zone. Pause a briefing to turn it off. Briefings are set up in the app only, not through MCP.

## Updates from GitHub

Open **Project settings → Updates from GitHub** to tell the assistant about default-branch CI, issues, assignments, review requests and PR activity. Choose **New pull requests** for openings and **New commits on pull requests** for later pushes. You can follow commits on PRs awaiting your review even with opening and review request alerts off. New projects start off. Turning updates off keeps your choices. Projects sharing a repository combine their selections into one feed.

**Settings → Assistant → Updates from GitHub** controls timing across projects, and can hold updates for a while. The first check establishes a baseline. Deliveries can start assistant turns, at most four an hour, and count toward usage.

Updates keep reaching the assistant during phone quiet hours, but can't disturb you. Until quiet hours end, Nimis holds every alert that only an update led to, on desktop and phone: the assistant's reply, its phone messages and approval requests at any priority, those of workers it starts or messages because of one, and the end of a snooze it sets then. Work it starts in the background stays held after you write to it. A held request or failure alerts at once if your message, schedule or follow-up is waiting on it. Automatic reading and hands-free conversation skip those replies. Unread results stay highlighted in the sidebar. Opening the thread, or leaving Nimis focused on it, counts as reading them and its held messages. When quiet hours end, whatever you haven't opened alerts as usual, and phone messages arrive as one recap. Wake alarms, schedules (also ones a session plans itself), messages you asked to be sent and anything you start yourself are unaffected, and answering the assistant’s question makes the rest of that turn yours. Work an assistant hands to a linked computer alerts there as usual, and here when it reports back.

## Wake-up alarms

On Linux the sound needs a player program and the voice needs Read aloud's model. See [Run on Linux](linux.md#wake-up-alarm).

Enable **Settings → Notifications → Allow wake-up alarms** to let the assistant and worker threads call the `wake_user` MCP tool. This is separate from ordinary chimes and phone notifications. Example requests include

- “Wake me when this build passes.”
- “Watch both reviews. Wake me once, only after both fixes are merged. Have the workers report back to you.”

The agent calls the tool when it verifies your condition. For a batch the coordinator watches the workers, checks each result and supplies all their thread IDs. Nimis rejects busy, missing or failed workers in that list. The agent is responsible for understanding your request, including every worker and verifying success. Enabling alarms trusts agents to follow those instructions. Normal tool approvals still apply and could leave a call waiting for you. In [sleep mode](github.md#sleep-mode), only a safety check, your own ask rule or your organization's limit can still hold up an alarm.

Before relying on an alarm, use **Test Alarm** in Notifications on the computer. Remove headphones and check the output level before confirming. The test plays locally for up to 35 seconds, without sending a phone notification or enabling agent alarms. A real request takes priority over a test.

Alternating tones start at 25% app gain and rise to full app gain in about 30 seconds. A short spoken explanation repeats between groups of tones. The agent selects a preset phrase such as “The tests passed.” The private thread title and message stay on screen. If the computer can’t prepare speech promptly the tones continue alone. Select **Stop alarm**, press Escape in the alarm window or close it to acknowledge all displayed requests. The alarm window works even if the workspace is closed.

Concurrent requests share one sound loop and the first spoken reason. Each request ID rings only once per app run. A configured ntfy topic receives one generic high-priority backup when Nimis accepts a new request, even if local playback fails. Server acceptance cannot confirm phone delivery.

Keep Nimis running and the computer awake with an audible output. A locked but awake computer can play sound. Unlock it to stop the alarm. Sleep suspends work and playback, and can delay the phone backup too. Quitting or restarting ends an active alarm. Nimis doesn't wake the computer, change mute or volume, redirect headphones, or control music. Check the output level before leaving. Neither the agent nor the player can verify that you heard it.
