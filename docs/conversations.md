# Conversations

Ways to start or continue a conversation beyond an ordinary project thread.

## Importing a Claude Code session

To carry on in Nimis with a session you started in a terminal, open **+** next to its project and choose **Import a Claude Code session…** under the message box. The list has the sessions `claude --resume` offers for the project's folder and for each of the repository's worktrees, whoever made them. Search by title or branch and pick one. It becomes a thread with the session's messages and tool calls in its timeline, and your next message continues from there. Listing and importing start no turn, so they cost nothing.

**The original stays as it is.** The thread continues in a copy that Nimis makes among Claude Code's own sessions, named with “(Nimis)” at the end. Nimis never writes to, moves or deletes the original. A session that's still open in a terminal is marked and can be imported too. The terminal and the thread then go separate ways, and neither sees what the other adds. They do work in the same folder, so finish in one before you start in the other.

**It works where the session did.** The thread runs in the project's folder or the worktree the session was started in, without a worktree of its own, so deleting the thread never deletes that folder. While it's there, Nimis won't remove a worktree of its own that the thread works in. If a worktree's folder is gone but Git still lists it, its sessions are shown but can't be imported until the folder is back. Once Git forgets the worktree, they aren't listed.

Each session can be imported once. Delete its thread to import it again. Sessions that Nimis started aren't listed, including side chats, forks and earlier imports, and neither are ones from scripts and other apps that use the Agent SDK.

**What the thread gets:**

- The project's default permission mode and effort, never the session's. It keeps the model that wrote the last reply if Nimis offers it, or else gets your default.
- The latest 5,000 messages, up to 4 million characters, with very long ones cut. The timeline says when earlier ones were left out. Claude Code still has the whole session, or its summary if it was compacted.
- No images or subagent chats in the timeline. An image shows as “[image]” and a subagent as its report.

Imported messages are history. Nimis never treats them as instructions or permission from you. It can use them to name the thread, and quotes them, marked as imported, when the thread moves to a new session. [Other threads' agents](agent-tools.md#reading-other-threads) see the ones you wrote marked `imported`. You can't fork from or roll back to a reply from before the import. Sessions over 256 MB can't be imported.

A session from the folder of a thread you [hid from your other computers](linked-devices.md#hide-threads-from-other-computers) starts hidden too.

You can do this on this computer and from a paired phone. It isn't offered for projects on a [linked desktop](linked-devices.md): import the session there. Agents can't import sessions. Codex sessions can't be imported yet, because a resumed Codex session keeps the tools it was started with and would lack Nimis's.

## Continuing a thread on the other provider

**More actions → Continue in Codex…** (or **Continue in Claude Code…**), also in the command palette, moves an idle thread to the other provider when both are on in **Settings → General → Providers**. It keeps the same folder, branch and timeline, along with its links, watches, schedules, queue and draft. It works on this computer, on a paired phone and in threads on [linked computers](linked-devices.md#using-threads-on-another-computer).

The dialog shows the model, effort and permissions the thread will get. You can change the model and effort. The model starts as the one this thread last used on that provider, or your default. The permission mode never changes in a switch, but what it allows differs by provider, so the dialog describes it.

Neither provider can open the other's sessions. Your next message starts a new one with a handoff: earlier instructions, recent messages, and the branch's commits and uncommitted files. Nimis writes it without a model, so you can switch while the old provider is out of usage. Tool output and attachments stay in the timeline but aren't handed over, and replies from before the switch can't be forked.

A thread can't switch while a turn, approval, question or background task is open, or while it's settled. A paused queue stays paused. If the new session fails before doing any work, the thread returns to its old provider and session, and your message waits in the queue. Switching back restores the old session too, unless the new one has done something or you stopped it. Then it gets a handoff. Each turn's usage counts for the provider that ran it. Assistants switch in **Settings → Assistant**.

## Coming back to an old thread

Claude Code deletes sessions that have gone unused for a while, 30 days by default. When you send a message to a thread whose session is gone, Nimis starts a new one with a handoff of recent messages, as when [switching provider](#continuing-a-thread-on-the-other-provider). The timeline shows **Continued in a new session**, and your message goes along with it. Threads opened from a linked computer do the same on the computer they belong to.

## Old tool output on a phone

A phone or browser opens a long thread without the longer output of its older tool calls, which is most of what there is to download. All messages are there, and so is the output of roughly the last 150 tool calls. Opening an older card fetches its output, which needs a connection to the computer, and keeps it while the thread stays open. The desktop app always has all of it, and so does a phone with **Settings → Appearance → Tool calls** set to **Don't collapse**. Threads on [linked desktops](linked-devices.md) load another way, so this doesn't apply to them.

## Rolling back to an earlier turn

**Roll back to here** under an earlier reply puts the thread's files and conversation back to how they were after it. The later turns stay in the timeline, marked by a line beside them, and the agent no longer knows about them. Your next message continues from that reply. Nimis puts a note about the rollback ahead of it, so a Claude Code command such as `/review` doesn't run if you send it first (`/compact` does). Send something else before it. It works with Claude Code and Codex, on this computer and from a paired phone.

The confirmation lists every file that would change. It marks those that also changed outside this thread's turns, which are probably your own edits, because they are undone too.

**Undo** beside the rollback puts back the files, the conversation and what was staged (unless you've committed since). You can use it until the thread's next turn or rollback, and it also takes back a provider switch made since. After that you can still roll back to any recorded turn, including one that was undone.

**What stays as it is:**

- **The branch and its commits.** Files changed by later commits show as uncommitted changes. Pushes, PRs and anything else outside the folder aren't undone.
- **Ignored files, and other repositories inside the folder.** Nimis doesn't record them, so it can't tell you if they changed.
- **Files that couldn't be given back exactly:** submodules, and files that are over 10 MB, unreadable, altered by a Git filter (a notebook's output, say), or marked assume-unchanged or skip-worktree. An ignored file that's now where a recorded one was stays too. The confirmation names those that changed. Files that are brought back have ordinary permissions and lack anything a filter removed.
- **A `.gitignore` that still hides files.** If going back to the earlier one would stop ignoring something new, such as a `.env`, every changed `.gitignore` stays, and the confirmation names it.
- **The queue.** Its messages are kept, and wait until you resume it.

Staged changes are unstaged. A turn from before a provider switch takes the thread back to the provider that ran it, if that's still available.

**When you can't roll back:**

- The thread is working, has background work running, is waiting for an answer or is settled.
- Another thread is working in the same folder, or has worked there since that turn. Nimis can't tell if a thread that has since been deleted did.
- Commit & PR is running in the folder.
- The branch was switched, rebased or reset since, has merged other work, or its commits are already on the remote's default branch. A merge or rebase that's unfinished has to be finished first.
- So much was committed since that undoing the rollback wouldn't be possible.
- The provider can't restore the conversation. Nimis checks that before it touches any file.

**Fork from here** still works for most of these, since a fork gets its own worktree. Only turns that finished with a reply and whose files were recorded can be gone back to (see [What each turn changed](turn-changes.md)). You can't go back to before the first turn.

If something fails partway, Nimis puts the files back. If it can't, or it closed partway, the timeline says so, the conversation stays where it was, and **Undo** restores the files. Until then the thread can't be rolled back again, switch provider or use Commit & PR, and every message waits in the queue, including those from Nimis and other agents. Resume the queue to carry on without undoing. If it was an Undo that stopped, you can undo the original rollback again afterwards.

Agents can't roll threads back. You can roll back a [linked computer's](linked-devices.md#using-threads-on-another-computer) thread from here, which changes the files on that computer.

## Replying to a message and referencing one

Hover over a message (on a phone the buttons always show) and choose **Reply**, or right-click it or hold it for the same menu, which **⋯** also opens. The quote goes above the text box, where **×** or Escape removes it and a click goes back to the message. It stays with the thread's draft until it's sent, across thread switches, failed sends and reloads, and with the message in the queue, where editing keeps or removes it. A thread's draft replies to one message at a time. [Speaking with the assistant](voice.md#talk-with-the-assistant) hands-free sends what you say without it, and leaves it in the draft.

**Copy reference** in the same menu copies a line you can paste into any thread, or anywhere else. Once sent, Nimis shows it as a chip with the thread's name and the start of the message, which opens the thread there.

Select part of a message first to quote only that part. On a phone, **Select text** in the menu starts a selection. Links and images keep their own right-click menu. For selected text, this menu replaces the browser's and has **Copy**.

The agent gets who wrote the message, when, the quoted text (up to 2,000 characters for a reply and 500 for a reference), and the thread and event IDs, so it can [read the rest and what's around it](agent-tools.md#reading-other-threads). Quoted text is sent as plain text, as context rather than instructions: an `@` that starts a word and a `$` before a name get a space after them, and "ultrathink" is split in two. If the source was deleted or isn't on this computer, the quote says so and keeps its text, and Nimis asks before sending a message with it.

This works in threads on this computer, from a paired phone and in [linked computers'](linked-devices.md) threads. A reference works in threads on the computer its message is on. Pasted into another computer's thread it's sent as text, and one to a [hidden thread](linked-devices.md#hide-threads-from-other-computers) in a visible thread is left out of what linked desktops see. A quoted assistant message is part of the message quoting it, so linked desktops see it there.

## Suggested replies

After a turn, Claude Code can suggest what you might say next, such as an answer to its question. It shows dimmed in the empty message box. Press Tab or → to put it there, or tap **Use suggestion**, then edit and send it as usual. Nothing is sent until you do. Press Escape to dismiss a suggestion and use Tab to move focus. Typing something else replaces it, and it goes away once the conversation moves on or Nimis restarts.

Choose **Settings → General → Suggest replies**. Each suggestion is an extra request that counts toward plan usage or API credits, even if you never accept it.

- **Off** (default) starts sessions without requesting suggestions.
- **Interactive threads** enables suggestions in Claude Code threads you start. It excludes threads started by agents and skips scheduled work, even when a schedule uses your thread. Sessions started by automatic recovery notes also skip suggestions because they can include scheduled work. Older threads without a recorded user start are excluded.
- **All threads** also enables suggestions for Claude Code workers started by agents and for scheduled work.

New sessions use your choice. Turning suggestions off hides them immediately and leaves your drafts alone. Nimis keeps live sessions running so it won’t interrupt your work. A session that already has suggestions enabled may keep generating them and using credits until it ends, including when a schedule reuses it. Nimis hides those scheduled suggestions in Interactive threads mode.

Claude Code can skip turns, including the first turn of a session, Plan mode and failed turns. Its own suggestion settings and usage limits also apply.

This works in Claude Code threads on this computer, from a paired phone and in [linked computers'](linked-devices.md) threads, following the setting on the thread's computer. The assistant and Codex threads don't have it.

## Side chats

**Show side chat** in a thread's header opens a panel for questions about the thread. You can ask while its turn is running: the answer comes from the conversation so far, and the thread never sees it. **Send to thread** puts an answer in the thread's message box, as plain text, for you to edit and send.

Each question goes to a new copy of the session as it is by then, so later questions see what the thread has done since. The copy uses the thread's model and effort. It's kept only in memory and ends with its answer.

A side chat can read the thread's folder but change nothing, whatever the thread's permission mode. It can't reach the network or use Nimis's tools, your MCP servers or your hooks. With Claude Code it can read and search files. With Codex it can also run commands, such as `git log`, in a sandbox that only reads: the folder, the repository's history, your Git settings and the system files commands need. This needs Codex 0.177 or later, and the panel says so if yours is older.

Closing the panel discards the chat, on every device. So does quitting Nimis, rolling the thread back or undoing that, starting an assistant's new session, deleting the thread, or removing its folder or project. Opening another panel over it, or switching threads, keeps it. Settling the thread stops an answer being written.

Usage includes what each answer cost, except one you stop in Claude Code, which ends before its cost is known. In Claude Code, the first question can't use the thread's prompt cache, so on a long thread it costs more than the ones right after it. Side chats stop with the provider's threads at your usage limit.

They work on a paired phone and in [linked computers'](linked-devices.md) threads too, where they use that computer's sign-in and usage. Agents can't use them.

## What a thread is waiting on

While an agent runs a command or another tool for more than a couple of seconds, the end of the chat names it and says how long it has been running, on the computer it runs on, a linked one or a phone. If replies hide the agent's progress messages, its latest one shows there instead.

Messages steered in meanwhile appear right away, but Claude only reads them once that finishes or moves to the background, as Claude Code does with a command that passes its time limit. The chat says so. Codex can stop waiting for a long command, so for Codex the chat doesn't say when it will read them.

**Stop** ends the turn, and discards steered messages the agent hasn't read. **Send now** on a queued message stops the turn too, but keeps them.

### Messages a stop left unread

A message the agent never read because the turn was stopped, crashed or reached the usage stop says **Not read** under it. What happens next depends on whose it was:

- **Yours:** nothing sends it again by itself. If something was already waiting, the queue pauses so that it doesn't start without your message. Use **Send again**, then **Resume** the queue. If the thread is busy, your message goes ahead of what waits.
- **Yours, but only another thread's agent stopped the turn:** it goes back to the front of the queue by itself, along with what you said after it.
- **A next step you chose on the dashboard:** the same as yours, and it still counts as your choice.
- **Your answers from [the dashboard](dashboard.md):** send them again or change them there, on the computer the thread is on. The dashboard has them as you gave them there, without edits you made in the queue. The queue pauses for them too.
- **Another thread's:** **Send again** sends it at the end of the queue if the thread is busy. It still counts as that thread's message, not yours.
- **An update on checks or a pull request that had [joined the turn](#writing-while-an-agent-works):** it comes again, unless Nimis closed before the agent read it. After **Stop**, one on checks can start a new turn at once, unless a message of yours went unread too. **Stop and pause** always holds it.
- **Other updates from Nimis and scheduled messages:** they're labeled, but can't be sent again.

**Send again** sends a message as it was, with its files.

When Nimis quotes the conversation to the agent, for example after a compaction or a switch to another provider, it leaves an unread message out and only says that one was discarded, and when it was sent.

The label shows on phones and [linked desktops](linked-devices.md) too, if the computer the thread is on has a version of Nimis with it, and stays when you reopen the chat. You can send a message again from there too, if you can control that computer's threads. While that computer has [threads hidden from yours](linked-devices.md), a next step chosen on its dashboard can only be sent again there. Messages from before Nimis had it aren't labeled.

A message is only labeled when Nimis knows it wasn't read:

- **Claude Code** reports which messages a turn took in. After a crash or usage stop, Nimis labels those sent since the agent's last tool call finished. Stopping at the very moment it takes one in can label a message it had read.
- **Codex** takes a steered message in almost at once, even while a command runs, and still knows it after a stop. Few are labeled as a result. If the turn finishes just as you press Stop, Nimis can't tell whether a message Codex had accepted was read, and doesn't label it. After a crash, a failed turn or a usage stop it can't tell either, so nothing is labeled or sent again.

## Writing while an agent works

Choose **Settings → General → Message box** to set the default for running assistants and running workers separately. Workers include ordinary threads you start yourself. Both defaults start on **Steer**. These settings apply only to your message box, including dictated drafts.

**Enter** uses the highlighted action. **Option-Return** on Mac or **Alt+Enter** on Windows and Linux uses the other action when available. On touch screens, tap either button or use Command/Ctrl+Enter for the default. Return alone adds a line. When the thread is idle, the button goes back to **Send**.

**Steer** adds your message to the current turn when possible. The agent reads it after its current step and carries on, so corrections and follow-ups don't wait for the turn to end. Hands-free conversations and comments on changes still try to join the turn regardless of your setting. Messages from the [voice shortcut](voice.md) or glasses wait for a turn of their own. If Claude is only watching CI, with `gh pr checks --watch` say, that moves to the background so it can read your message, unless it's [resolving a conflict](github.md#automatic-base-conflict-resolution) by itself. Once sent, a message can't be edited or withdrawn. If you stop the turn before the agent reads it, it's marked [Not read](#messages-a-stop-left-unread) and you can send it again.

**Queue** saves your message for a turn of its own. Later messages you steer can still go to the current turn ahead of it, so if you change your mind, edit or remove it in the queue. To add it to the current turn after all, choose **Send** on it, then **Steer**.

If steering is unavailable, the message box shows only **Queue** and both shortcuts queue your message. Even a message sent with **Steer** can end up in the queue when:

- the queue is paused, or an approval or question in the chat waits for you
- the turn is stopping, or its permissions are changing
- it's a command, such as `/compact`
- something you said earlier for this turn is still waiting because the turn couldn't take it, so the agent hears you in order
- the provider can't take a message at that moment
- the thread works for one on a [linked computer](linked-devices.md), which can only stop or steer the turn while nobody else has written into it

**[Dashboard](dashboard.md) replies about a pull request, including Ship,** and answers to dashboard questions join the turn too. Replies to results and suggested work wait, since they can start something else.

**Some updates from Nimis join as well:** checks the thread asked to watch, CI on a pull request the turn is already about, and, if you have [threads told about PR problems](github.md#automatic-base-conflict-resolution), news on a pull request the thread itself is working on. Other updates and other agents' new assignments wait. None of them join while a message of yours, or another agent's hold or correction, waits in the queue. A routine update waiting at the end of the queue, such as that a thread finished, isn't repeated if exactly the same one arrives again. Failures, requests and results of checks the thread asked to watch are all kept.

If you write into a turn an assistant started, the assistant hears that it finished, failed or was stopped, but not what was said. If work it left running goes on in the background, the assistant hears once that's over, or after five minutes if only a command still runs, unless you write again before then.

On a [linked computer's thread](linked-devices.md#using-threads-on-another-computer), **Steer** can go ahead of a paused queue. Comments on changes and hands-free conversations there follow the rules above.

## Pausing a queue yourself

To read a reply before the next queued message goes, choose **Pause** on the queue while the agent works. The turn carries on and finishes as usual, and the queue then waits until you choose **Resume**. If a turn is running when you resume, the queue continues after it. With nothing queued yet, use **Stop options → Pause queue** beside the Stop button, or **Pause queue** in the command palette, and messages added later wait too.

- **It lasts until you switch it off**, across turns, stops, failures, snoozes and restarts, and with nothing left in the queue. An agent can lift it only if you ask. If a restart can’t confirm that the earlier session stopped, that warning takes its place, and **Resume** then lifts both.
- **Messages you send yourself** to the idle thread still go straight away. So do messages you [send again](#messages-a-stop-left-unread), steering, **Send** on a queued message and answers to the [dashboard](dashboard.md)’s questions, given there or in chat, when the thread is idle or can take them mid-turn.
- **Everything else waits**: other agents' messages, scheduled prompts, and updates about watched threads and PRs. Automatic conflict resolution doesn’t start either, and Nimis [tells you about the conflict](github.md#automatic-base-conflict-resolution) instead. Timed and manual runs leave one copy of each scheduled prompt in the queue. An idle trigger waits for the queue to resume. If a scheduled prompt requires unread attention in its recipient, use **Send queued prompt** in **Schedules** while the thread is idle. This keeps the queue paused. Opening the thread can clear the attention the prompt needs.
- **If the turn ends just as you pause**, the next message may already have gone. Nimis then says so and holds the ones behind it.

It works from phones and [linked desktops](linked-devices.md) too, if the computer the thread is on has a version of Nimis with it.

## Messages that wait for a turn to end

An agent can keep a turn open just to wait, for CI or a [build slot](agent-tools.md#build-slots) say, which holds up everything in the queue. So when a message arrives during a turn and would go by itself, Nimis asks the agent to do what the turn's own message asked, as far as it can without waiting, and then end its turn. This works the same for messages you queue, other agents' messages, and anything that couldn't [join the turn](#writing-while-an-agent-works), such as "Ship it" from the [dashboard](dashboard.md#replying-from-the-dashboard) or news of CI.

- **The message stays queued.** You can still edit, move or remove it, and messages go in order. The agent is told only that one is waiting, not what it says or who sent it. Nothing is said while the queue is paused, or its first message is being edited or waits for a snooze to end. An [automatic PR follow-up](github.md#delegate-follow-up-to-the-implementer) or [conflict resolution](github.md#automatic-base-conflict-resolution) finishes first, as before.
- **Only waiting is cut short.** This applies even to messages queued before the turn began, which the agent otherwise isn't asked to stop for. A wait for a build slot ends at once when a message arrives, or within 30 seconds if one was waiting already, and the thread keeps its place in line. A command with which Claude's main agent only watches CI, such as `gh pr checks --watch`, moves to the background and carries on. Other commands, builds and background sub-agents aren't touched.
- **The agent is reminded once.** The last message that waits comes with a reminder to go on with what the turn left. There's none if you or an agent stop the thread, a message opens with only a request to stop or wait, like "Stop." or "Never mind", you withdraw that last message or it's a slash command, the turn fails or is cut off by **Send now**, or Nimis restarts. The work then stays where it is until you ask the agent to continue. A request to ship that was cut short can show as unconfirmed on the [dashboard](dashboard.md) meanwhile.
- **It can still take a while.** Claude reads the notice after its current step, and Codex when it next checks on its command. It's a request, so an agent can take longer to reach a safe point. To get in right away, choose **Send now** or **Steer** on the message.

The computer that runs the thread does this, so it works the same for threads on [linked desktops](linked-devices.md) and from paired phones.

## When a queue pauses

Messages that don't [join the current turn](#writing-while-an-agent-works) wait in the queue and go one at a time. A paused queue says why, and new messages to the idle thread still go straight away, unless a rollback stopped partway or Nimis couldn’t verify that an earlier session stopped. Under [your own pause](#pausing-a-queue-yourself), only your messages and ones you send again do.

Choose **Stop** to end the current turn. You can also choose **Stop current turn** in the command palette, except for a thread on a linked computer with an older version or one that only lets you view. Waiting messages can start the next turn immediately, using the thread’s current settings and usage. If the agent [hadn't read something you sent](#messages-a-stop-left-unread), they wait for **Resume** instead. An existing pause stays in place. Escape can dismiss a reply quote without stopping the turn.

For **Stop and pause**, open Stop options beside the Stop button or use the command palette. This ends the turn and holds waiting messages and watch updates for **Resume**. Messages that arrive while the turn is stopping wait too. If nothing is waiting when the turn ends, future messages go through as usual. Neither choice cancels every background task. Both pause [conflict resolution](github.md#automatic-base-conflict-resolution) in the thread, those it started and on PRs it follows. Your next message there, even a question, resumes it, which can start paid turns. There are [exceptions](github.md#automatic-base-conflict-resolution), like a message that’s a stop and PRs you paused yourself.

When an agent stops a worker or queues a message there, the result tells it if the queue is paused and whether a successful turn will release the messages. It can check again with `get_queue`. Restarting Nimis ends the sender's control over individual messages, even if it still owns the pause.

- **A failed turn or a crashed session** pauses it until a later turn succeeds. It then continues in order. To hold it past that, choose **Keep paused**.
- **Any other pause**, including one that comes after a failure, lasts until it's resumed, by you or by an agent allowed to. Examples are Stop and pause, the weekly usage limit, settling the thread, switching provider, [rolling back](#rolling-back-to-an-earlier-turn) or a message that couldn't be sent. An agent can resume a queue it paused itself with Stop and pause, even after a restart, unless you've pressed Stop or something else has paused it since. It can resume any other when you ask.

News of the threads a thread watches also waits there while its provider is stopped at the weekly usage limit. It goes when the queue is resumed, not by itself once usage resets.

Removing the last queued message ends a pause unless you [paused the queue yourself](#pausing-a-queue-yourself), watch updates are waiting or an earlier session may still be running. Pauses survive a restart. Failure pauses saved by versions whose queues didn't continue by themselves wait for **Resume**, since their messages may be out of date. Linked desktops work the same, following the owning computer's version.

At startup, messages to an idle thread wait in its queue while Nimis checks whether the earlier session stopped. A successful check lets an unpaused queue continue. If Nimis warns about an earlier session, check that it stopped, then choose **Resume** even if the queue is empty. Until then, watch updates and dashboard answers wait, and new direct sends are refused.

While you edit a queued message, it's held. If you leave the thread or close Nimis before saving, it can go as it was. The text you were typing is kept on that device until the message goes or is changed some other way: **Continue editing** on the message brings it back. Files you added or removed aren't kept.

On a [linked computer](linked-devices.md) with a slow connection, the editor says when it's still waiting to hold or save the message. **Cancel** takes back a save that hasn't been sent yet, and tells you if it was already on its way. What you type after **Save** stays in the editor for another save. If the message goes before your change reaches the other computer, your text moves to the message box. If Nimis closes before the other computer has let the message go, it asks again the next time it's open and connected.

## Picking up after a restart

Threads that were working when Nimis closed carry on by themselves once it's open again, unless you turn off **Settings → General → Resume interrupted threads**. So do worktree setups. Queues that were waiting to send go on either way.

Nimis resumes one thread every 3 seconds, even when the CPU is busy. The assistant goes first, then threads you started, then threads other threads started. If memory pressure rises, Nimis pauses automatic resumes and continues when pressure returns to normal. A thread still waiting says why. Stop works on one that was working, and a message from you resumes it right away. The exception is a Codex thread that was working: it stops instead, and its messages go back in its queue for you to check.

If Nimis stopped unexpectedly (it crashed, say, or the computer went down) while threads had sessions open, the second thread waits at least 2 minutes after the first and needs 2 minutes of normal memory pressure. If that happens twice within an hour, nothing resumes by itself. Nimis notifies you once. Each thread waits for a message from you, or **Resume** for its queue, and one that was still being set up has to be deleted and started again.

A linked desktop does the same for its own threads, and says so when you open one from here. You can stop it or write to it from here too, unless that desktop runs an older Nimis.

## Questions that don't stop the thread

An agent can ask you something and carry on with work that doesn't depend on the answer. The question shows on [the dashboard](dashboard.md), and as a card under the call that asked it. If that's further up than the chat has loaded, the card is at the end instead, until it's dealt with and you open the chat again. It says why it came up, what each choice means, what the agent recommends and what's held until you answer.

When a thread asks on the dashboard, optional Codex questions go there too. They can have just a question and choices, with no recommendation. Questions stay in chat with an explanation if the thread has reached its [question limit](agent-tools.md), choices are indistinguishable, or the text looks like it includes a credential, identifier or commit hash. For work started from a [linked computer](dashboard.md#linked-computers), you can also answer on the computer that started it or its paired phone when both computers support dashboard questions.

Pick a choice, write anything in the field under it, or both, then press Enter or the arrow. Select a choice again to clear it. It goes to the thread that asked, even if it's busy or snoozed. The agent works out what your words mean. If you ask something back, it answers on the card and asks again. If you say you'd rather not decide, or not yet, it takes that into account.

Settling the thread puts away its unanswered questions, and **Bring back** on the card returns one.

An agent can also go ahead with a choice it made for now. Its card says what changing it costs, and when that gets harder. Picking the same choice keeps it, which starts no turn unless you add a note or changing it is about to get harder. Picking something else tells the thread to redo that part, and the card says **Being changed** until the agent says it's done. If the thread finishes without saying so, the card warns you, and **Put away** closes it.

You can change an answer later with **Change**. If the agent rewords a question after you've read it, nothing is sent until you select **I've read it** or pick one of the new choices. If you answer on two devices, the first answer counts. The dashboard on the computer running the thread shows the answer. A shared question closes on the other computer, and any unfinished draft there stays unsent.

If the thread's queue is paused, the card says the answer will be sent when you resume. When an answer can't be sent, the card says why and offers **Send** or **Start a thread for this**. **Put away** gives up on it instead. If the agent closed a question because you answered it in the chat, the card quotes you, and **Undo** opens it again.

A question that stops the thread looks the same, and takes a choice, your own words or both. With several questions at once, what you write answers those you didn't pick a choice for. The agent gets it straight away and carries on, so to put a question off or skip it, say so.

[Asking on your dashboard](agent-tools.md#asking-on-your-dashboard) says how agents use this.

The cards in chat appear on the computer running the thread and its paired phones. If you started the thread from a [linked computer](linked-devices.md), look under **Questions from** on that computer’s [dashboard](dashboard.md#linked-computers) for shared questions.

## Tasks without a project

On desktop or phone, use **No project → +** in the sidebar, or **New thread without a project** on the welcome screen. No repositories need to be registered. Each thread has its own folder under the app data directory (`general/<thread id>`) and its own browser partition. Reopening or resuming uses that same folder. Deleting the thread removes an empty folder and leaves saved files in place. Normal provider permissions still apply. The working directory alone does not restrict filesystem access.

In **Schedules → New schedule**, choose **No project**, then a new thread per run or an existing projectless thread. One-off and recurring runs use the usual local clock, usage limits and approval rules. Git setup, forks, change tracking and PR links require a repository.

For MCP, pass `project: "@no-project"` to `create_thread` or `list_threads`, and `projectId: "@no-project"` to schedule tools. Use `workspace: "local"`. Projectless destinations always run locally. The selector is reserved. Use the repository ID for any project named `@no-project`. Omitting the project on creation inherits the caller’s project, including a projectless caller. The assistant has its own separate home and must specify a destination. Omitting the filter on listing returns all threads. Tools list only the caller’s own projectless schedules.

## Templates and worker roles

A **template** is a prompt to start a thread from, with the settings it should run with. A **worker role** is shared instructions that you, an assistant or a [schedule](agent-tools.md) can start a worker with. Both can be offered in every project or only in one.

On the new thread page, on desktop or phone, the page button beside the paperclip lists the ones for that project. Pick one to use it, or **Manage templates and roles** to add, edit or delete them. Changes to existing ones save as you type. The command palette starts a thread from a template too. Write `{{pr}}` in a template for something to fill in each time.

Each computer has its own. A new thread on a [linked computer](linked-devices.md) offers that computer's. To manage them, open Nimis there.

## Clearing build output

Worktrees of Rust projects can each hold many GB of build output while their PRs wait for review. **Settings → Storage and updates → Disk usage → Build output** lists how much each thread has, settled or not, and clears it for one thread or for all that aren't in use. The worktree, branch, changes and history stay. The next build starts from scratch. Below it, **Worktrees** lists each one with its size and whether it holds work, and removes the ones you no longer need without losing any. **Largest threads** and **By project** show where the space goes.

Only what Cargo made is deleted: what it put in the `deps`, `build`, `incremental` and `.fingerprint` folders of each profile, in a real folder called `target` with the `CACHEDIR.TAG` Cargo writes. It's recognized by the names Cargo and rustc give things, with a hash in them. Everything else stays, ignored by Git or not:

- Finished programs and libraries, such as `target/debug/app` and `target/release/libapp.a`, so you can still launch a build you kept a thread for. Test programs, which Cargo leaves only in `deps`, do go. On a Mac, crash reports from debug builds then lack line numbers, which are in the compiled files.
- What those may load while they run: every dynamic library Cargo built, such as Bevy's, and everything build scripts wrote. Nimis doesn't work out which ones a program needs, so older versions stay too. Only the libraries of procedural macros go, since just the compiler loads them.
- `target/doc`, `target/package`, `target/tmp` and `examples` folders, and any screenshots, logs or reports in `target`, even next to what Cargo put in `deps`, where tests save files by default.
- `node_modules` and other tools' output. Installing dependencies again can need the network or credentials, and people edit files in there.
- `target` folders that are symlinks, on another disk, or have files Git tracks.

A thread is skipped while it's working or has queued messages, a pending approval, background tasks or a running server, and while any process other than its own waiting session, such as a terminal or editor, is working in its folder. Nimis checks again right before deleting. If a turn starts in the meantime, it finds a clean `target` rather than a half-deleted one.

**Clear idle build output** does this automatically once neither the thread nor its build has been touched for 3 days, or the delay you choose. **Never** turns it off, and the two limits below with it.

Two limits keep threads you're still using from filling the disk. Only what Nimis can clear counts towards them, not the programs, libraries and other files it keeps:

- **25 GB for one worktree.** Over that, Nimis deletes older builds between turns, the oldest first, until 20 GB is left. Cargo keeps a separate build of a crate for every version, set of features and compiler it has seen, and data for compiling faster the next time, and never deletes any. The three of each made last stay, with every build they were made from and everything listed above. Checking, Clippy and building count as the same thing, and tests as another, but the data for compiling faster goes by the crate's name alone. The next build only has to make again what it still needed of the older ones. A worktree where what stays takes more than 25 GB stays over the limit, and may have to make some of it again after each time.
- **150 GB for all of them together.** Over that, Nimis clears all the build output of one idle worktree after another, the longest idle first, until the rest is within the limit. It leaves alone any used or built in within the last hour, so the total can stay over the limit while many are in use.

Worktrees that several threads or projects use are neither cleared nor counted, and each computer goes by its own. Nimis measures a worktree every half hour while its thread is in use and every 6 hours otherwise, or more often while the total is over its limit, so one can be over its limit for a while. It tries the same worktree at most once an hour.

Nimis warns once when the disk your worktrees are on has less than 60 GB free, or less than 10% on disks under 600 GB. It warns again only after space has recovered to a quarter more than that.

This works for threads on the computer whose Settings you have open, including from a paired phone. Threads on linked desktops aren't listed. Clear them in Settings there.

## Private threads from earlier versions

Nimis used to have private threads and Incognito conversations. Both are gone. To keep a thread off your other computers, [hide it from them](linked-devices.md#hide-threads-from-other-computers).

If an earlier version left private threads, Nimis asks about them on the computer that has them, at launch and from the sidebar until you've answered for each one:

- **Keep** makes it an ordinary thread with its title, history, queued messages, worktree and uncommitted work. Agents and search on that computer can see it, and so can your connected phone. It starts hidden from your other computers. Queued messages wait until you resume them.
- **Delete** removes the thread, its history and its worktree. A worktree with uncommitted work or commits only it has stays on disk, as does one Git won't remove, and so does a branch with unmerged commits. Uncommitted work includes what Git doesn't show, such as work in another repository in an ignored folder, and a worktree Nimis can't check stays too. If the worktree's folder is already gone, its branch stays too.

Until you answer, private threads are withheld from the sidebar, search, agents, your phone and other computers, and they don't run. They aren't cleaned up automatically either. A project that has some can't be removed.

Conversations from the even older private window are included, in No project. A former private assistant's manual memory is sent as standing instructions with the next message.

**Copies of the database.** Nimis copies its database before some updates, for example as `nimis.db.before-private-fold`. Such a copy can still hold private conversations, including ones you delete now. Nimis lists these files when it asks, and never deletes them. Delete them yourself if you don't want them.

Going back to a version that had private threads shows the unanswered ones there again. Kept ones stay ordinary, and a version from before **Hide from other computers** shows them on linked computers. Incognito never saved conversations, so one that's open when Nimis restarts for the update ends there and can't be brought back. Finish or copy it first. Nimis deletes any temporary files it left at the next start.

## Hiding the sidebar

The desktop top bar shows the percentages in use on the computer running Nimis, even when viewing a linked thread. On a paired phone, look at the top of the dashboard or the thread list for the same computer's readings. SSD measures the drive holding your worktrees, CPU covers all cores and RAM excludes available cache. A dash means a reading is unavailable. CPU needs two readings each time the display opens or reconnects.

Select the sidebar button at the top left (by the window controls on a Mac, beside the sidebar elsewhere), or press ⌘B (Ctrl+B on Linux), to hide the sidebar and give its space to the conversation. The same button and shortcut bring it back at the width it had. Each window's device remembers this for itself. While the sidebar is hidden, a dot on the sidebar button means something is waiting on a linked device. Press ⌘D (Ctrl+D on Linux) to open the [dashboard](dashboard.md). On a phone the sidebar already has a screen of its own, so there's no button.

## Callouts and code in replies

Replies show GitHub's five callouts, `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` and `[!CAUTION]`, as colored boxes. As on GitHub, the marker starts a quote and has the line to itself. Read aloud and headlines say the callout's name instead of the marker.

Code blocks are highlighted by the language named after the opening fence, in your theme's code colors. A block with no language or one Nimis doesn't know stays plain, as does one over 50,000 characters.

Both look the same on your phone, in threads on [linked desktops](linked-devices.md) and in previewed Markdown files. Math isn't rendered.

## Diagrams in replies

When a reply has a [Mermaid](https://mermaid.js.org) code block, such as a flowchart or a sequence diagram, Nimis draws the diagram in colors that suit your light or dark theme. The buttons above it download it as an image or as its source, copy the source, and open it full screen, where you can zoom and move it. A diagram Nimis can't draw shows its source instead.

Diagrams never load anything from the web, their links don't work, and a theme set in a diagram is ignored. This works the same in conversations from linked computers.

## Finding images in a thread

Choose **Images** under the thread title on the computer running the thread or on your phone. The newest turn comes first. Within a turn, scan from left to right in chat order. Repeated names are numbered by position within the turn. Tap an open image to zoom in or fit it again. Use the arrows or the left and right arrow keys to step through. **Images** or Escape returns to the grid. **Show in chat** opens the source, including folded steps and subagent chats. If the same image appears several times in one turn, the count on its thumbnail tells you how many sources you can choose from.

The gallery includes attachments, images in completed messages (including updates during a live turn) and tool images Nimis received. It uses this thread’s history, including older turns. It can't retrieve omitted provider output, separate threads or unrecorded streams. It works for threads on [linked computers](linked-devices.md) too.

- **Saved** images include attachments and image data returned by tools, such as a Claude Read or a browser screenshot.
- **Current file** shows the file at the referenced path now. It may have changed since the message or Codex view. This includes PNG, JPEG, GIF and WebP attachments sent as files because they exceeded the inline budget. The same 8 MB preview limit applies. Missing images still link to their source.
- **Website** images only load in the gallery when you choose to load from the named site. Chat has its own setting for remote images.

In **Project settings**, **Automatically save Codex views to the gallery** is off by default. Turn it on to keep copies of future local images viewed by the main Codex agent in this project's threads. This can include temporary files and files outside the project. It uses the same formats and 8 MB limit as local reply images. Copies marked **Saved at view time** come from the file when Codex reports the view. They can differ from what the model received. If the file disappears, the read is slow, or another tool needs the result immediately, you may get only a current-file preview. Nimis allows four simultaneous reads and waits up to two seconds for a copy. Subagent views, past views and images linked in replies alone don’t trigger saving. Agents can still put [images on the dashboard](agent-tools.md#images-on-the-dashboard) with this setting off. These previews stay with the thread until deletion even if removed from the card.

Copies use the same local storage as tool images. Turning saving off leaves existing copies in place. Deleting the thread removes them.

## Images in replies

A reply shows an image file from this computer when the agent writes it as Markdown with its path, such as `![Before and after](/tmp/compare.png)`. Any path your account can read works, including hidden folders, `~/Library`, temporary folders and external drives. A relative path starts in the thread's own folder. In the path, write a space as `%20`, `#` as `%23` and `?` as `%3F`. One with `..` doesn't work.

The file must be a PNG, JPEG, GIF or WebP image, whatever its name, up to 8 MB. When such an image can't be shown, the reply says why.

The agent picks the path, so a reply can show any image your account can read, on this computer and on your phone. Only you see it there: showing it doesn't send it to the agent.

Nimis reads the file each time it shows the reply and keeps no copy, so an older reply loses its picture once the file is deleted, as the system does with temporary files. For a picture that should last, ask the agent to save it in a project or your home folder.

Your phone shows the same images, read on the computer it's connected to. A thread on a [linked computer](linked-devices.md) shows the images on that computer.

## Performance recordings

Open the performance monitor from the command palette and select **Trace 10 s** to record what Nimis is doing, in the desktop app or on a paired phone. One recording runs at a time. The files stay on the computer that made them, and a phone only gets the path. A trace covers everything Nimis does meanwhile, so check it before sharing.
