# The dashboard

The dashboard is the page Nimis opens on, on a Mac, on Linux and on a paired phone. It lists what needs you across every project, so you don't have to look through the sidebar or ask the assistant. Nimis works it out from your threads and what GitHub last said about their pull requests. Agents add what Nimis can't know: which pull requests are ready, questions, choices they made for now, results and suggestions.

To get back to it from anywhere, use the **Dashboard** row at the top of the sidebar, ⌘D (Ctrl+D on Linux) or **Dashboard** in the command palette. On a phone, the back button of a thread you opened from the dashboard returns to it. Reloading a window that has a thread open stays on that thread.

## What it lists

| Part | What's in it |
| --- | --- |
| **Waiting for you** | Threads stopped until you act: an agent's question, a permission or safety check, or a failure you haven't seen, a pull request that still conflicts after Nimis tried three times included. The longest wait comes first. Then [questions whose threads carry on](conversations.md#questions-that-dont-stop-the-thread) with other work, those whose thread has nothing else to do first, and answers a thread didn't get |
| **Decided for now** | Choices agents made so they could carry on. First those that are about to get harder to change, then those that already are, then the newest |
| **Ready to look at** | Pull requests an agent marked ready for you, finished work you haven't read that has none or whose agent said nothing about it, and results agents put there |
| **Suggested next** | Up to five ideas for more work from agents, newest first. Nothing starts until you say so |
| **In progress** | Everything else that's open, with why each pull request isn't ready |
| **Done** | What merged or was settled since you last looked |
| **With the agent** | Questions you asked something back about, choices being changed, and answers that go once you resume their thread |
| **On hold** | Questions you put aside |
| **Questions closed since you last looked** | What you answered, and what an agent closed because you answered in the chat or it no longer matters. You can change an answer or undo that here |

The number on the button and the sidebar row counts **Waiting for you**, and choices under **Decided for now** that are about to get harder to change. Finished work isn't in it, but keeps its dot in the sidebar until you read it.

A thread that was stopped, or cut off as Nimis quit, is in Ready to look at as "stopped before it finished" until you've read it, and then in In progress. If an agent said whether its pull request is ready, it's in In progress from the start.

If the page can't check how threads ended, it says so, and threads that just finished stay in In progress until it can.

A thread that asked you something and then ended its turn isn't finished, so it's in In progress as "Waiting for your answer" until you answer. If its pull request is marked ready, that's still in Ready to look at.

A part with nothing in it isn't shown. Apart from Done, With the agent, On hold and the closed questions, one with more than five items groups them by project, except results and suggestions. **Waiting for you** and **Decided for now** keep their first five above the groups.

**A pull request is ready** only once an agent marks it ready, with a note on what it changes, what was tested and what to look at closely. Green on GitHub isn't enough: GitHub calls a pull request mergeable even when it only merges into another open one. The row shows what to look at closely, and opening it shows the rest.

Even then, it's held back until it's open and not a draft, its checks passed or it has none, GitHub says it merges cleanly, and nobody is waiting on changes or unresolved comments. While GitHub works out conflicts again, as it does after each merge, its last answer counts. Apart from the rule for stacks below, nothing else holds it back: a marked pull request stays listed while its thread works on something else, fails or is stopped. That thread is then in In progress too, or in Waiting for you if it needs you. An agent that goes back to work on one can say it isn't ready. Pull requests with others on top come first, then the oldest. One that's linked to several threads is listed once, for the thread doing the work.

**Stacked pull requests** are listed together, so you can review the whole stack at once. One that's stacked on another is ready only when every pull request below it is ready too. They're listed from the bottom up, and each says which one merges first. If one below isn't ready, or no open thread on this computer works on it, those on top wait in In progress, each naming the one directly below it. If the thread of one below is snoozed, that one isn't listed, but still counts. A pull request that merges into some other branch than the repository's default one says so.

**If an agent finishes without saying whether its pull request is ready**, the finished thread is in Ready to look at as a report you haven't read, with why the pull request isn't listed, such as "not marked ready" or "checks failed". That goes for a thread that another one coordinates too, unless the coordinator is still working. Once you've read and closed it, it's in In progress.

Other open pull requests are in In progress with the reason, such as "checks failed", "not marked ready" or, when GitHub shows nothing wrong, what the agent says is missing. To remove one from Ready to look at yourself, open it and choose **Take off this list**. It then counts as not marked, and returns if an agent marks it again. A note goes when its pull request merges or closes.

**A thread that another thread coordinates** isn't otherwise in Ready to look at when it finishes, because its coordinator hears about it and reports to you. It's in In progress as "Finished, coordinated by" that thread. It's in Ready to look at after all if you wrote to it yourself, or if the coordinator can't hear about it now: it's snoozed, turned off, over the usage stop or has a paused queue.

Snoozed threads aren't listed. An assistant is in In progress only while it's working or needs approval, after it failed, for a pull request of its own that isn't ready, or if it was interrupted. Its replies aren't listed, unless it was stopped before it finished or left such a pull request without a word, but the results it shares are. Done leaves out threads that cleanup has deleted. A form from a Codex MCP server isn't in Waiting for you: its thread is in In progress as needing approval.

## What you can do there

- **Answer a question.** The first one is open. Answering it opens the next. Your draft is the same one you'd see in the thread.
- **Keep or change a choice made for now.** One is open at a time, and the others have a **Keep** button. **Keep the cheap ones** keeps every choice listed above the groups that's still cheap to change, except ones you've started changing, that changed since you read them, or that may be out of date.
- **Review a permission or safety check.** Review opens the same full request and controls as the thread. Allow it or deny it, with a reason where supported. If several wait, open each separately. Only the first answer to that exact request counts. If a command or patch is missing, you can only deny it. Proposals still use their own review forms. A paired phone can cancel a browser profile change, but only the computer running Nimis can approve it.
- **Reply to a report.** Opening it marks it read. Send a follow-up, or settle the thread if you're done. The report stays listed until you close it or the thread starts work again.
- **Choose a next step on a result.** The agent supplies one to four short messages. Tap one to send that choice back to the same thread, or write your own reply. Sending puts the result away. Older results still take a written reply. If the thread is gone or can't receive a reply, you can copy the result. Agents should keep reports with no next step in chat.
- **Retry or continue.** On a failed, stopped or interrupted thread, or a conflict left to you after three attempts, send the suggested request or write new instructions. This starts a follow-up in the same conversation. It keeps explicit PR pauses and retry limits. Like other direct messages, it can [lift a temporary pause after Stop](github.md#automatic-base-conflict-resolution) for this thread and its workers, which can start paid work.
- **Ask for help on a blocked PR.** In progress offers to fix checks or conflicts, address review feedback or check readiness when the implementing thread is idle. It leaves running checks and waits on a lower PR alone.
- **Start suggested work.** Open a suggestion to read the message its thread would get. **Start** opens a new thread in that project with the project's defaults. ✕ puts the suggestion away, and Nimis refuses the same one again.
- **See a pull request's own changes** in Nimis with **See changes**, or on GitHub with **Review**.

Follow-ups are ordinary thread messages. They may start paid work or join the queue, and the thread's reply can reach its watchers. Sending from a result can reopen a settled or snoozed thread. A next step grants no tool permission. If the result or thread has changed, check it again before sending. You can still open the thread for the full conversation.

"Since you last looked" is shared by your computer and your phone. Looks less than half an hour apart count as one visit, so Done doesn't empty while you're using it.

## How agents ask you things

Choose in **Settings → General → Questions**, separately for the assistant and threads agents start, and for threads you start:

| Choice | What the agent does |
| --- | --- |
| **Stop and ask** | Stops the thread until you answer. The default for threads you start |
| **Ask on the dashboard** | Puts the question on the dashboard and carries on with what doesn't depend on it |
| **Decide cheap ones for now** | Also makes choices that are cheap to change, carries on, and lists them for you to keep or change. The default for the assistant and threads agents start |

To choose for one thread, use **When it has a question** in its menu. Scheduled threads count as started by agents. You can also ask an agent to change any of these for you.

With the last two, agents are still told to wait for your answer on anything destructive, public or hard to reverse, on spending, accounts, credentials, security and privacy, and on anything you told them to ask about. In Plan mode a thread always stops and asks. Permissions and safety checks don't change.

A running thread hears about a change with the next message it gets, unless that's a slash command. A thread led from a linked computer always stops and asks, because dashboard questions don't reach the thread leading it.

## The morning recap

If you use [phone notifications](github.md#alerts) with quiet hours, one line arrives when they end, such as "3 questions waiting, 1 thread waiting for permission, 2 choices about to get harder to change". It leads the recap of held messages if there are any. Nothing is sent when nothing waits. Nimis skips it if it couldn't be sent within four hours, such as when the computer was asleep or offline.

## Linked computers

Agents' questions, notes, results and suggestions stay on the computer their thread runs on. How agents ask is set separately on each computer.

The dashboard lists only the computer you're using, or the one your phone is paired with. Under the title is how many threads on [linked computers](linked-devices.md) need you, unread ones included. The sidebar lists them.
