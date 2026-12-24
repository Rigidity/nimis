# The dashboard

The dashboard is the page Nimis opens on, on a Mac, on Linux and on a paired phone. It lists what needs you across every project, so you don't have to look through the sidebar or ask the assistant. It's worked out from your threads and what GitHub last said about their pull requests. No agent writes it.

To get back to it from anywhere, use the **Dashboard** button in the top bar, the first row of the sidebar, ⌘D (Ctrl+D on Linux) or **Dashboard** in the command palette. On a phone, the back button of a thread you opened from the dashboard returns to it. Reloading a window that has a thread open stays on that thread.

## What it lists

| Part | What's in it |
| --- | --- |
| **Waiting for you** | Threads stopped until you act: an agent's question, a permission or safety check, or a failure you haven't seen, a pull request that still conflicts after Nimis tried three times included. The longest wait comes first |
| **Ready to look at** | Pull requests you can review or merge, and finished work without one that you haven't read |
| **In progress** | Everything else that's open, with why each pull request isn't ready |
| **Done** | What merged or was settled since you last looked |

The number on the button and the sidebar row counts only **Waiting for you**. Finished work isn't in it, but keeps its dot in the sidebar until you read it.

A thread that was stopped, or cut off as Nimis quit, is in Ready to look at as "stopped before it finished" until you've read it, and then in In progress.

If the page can't check how threads ended, it says so, and threads that just finished stay in In progress until it can.

A part with nothing in it isn't shown. One with more than five items groups them by project. **Waiting for you** keeps the five longest waits above its groups.

**A pull request is ready** when it's open and not a draft, its checks passed or it has none, GitHub says it merges cleanly, nobody is waiting on changes or unresolved comments, and every thread working on it has stopped. Until GitHub has answered all of that once, it stays in In progress. While GitHub works out conflicts again, as it does after each merge, its last answer counts. If its thread failed or was stopped, the pull request stays there too. Pull requests that others are based on come first, then the oldest. One that's linked to several threads is listed once, for the thread doing the work.

**A thread that another thread coordinates** isn't in Ready to look at when it finishes, because its coordinator hears about it and reports to you. It's in In progress as "Finished, coordinated by" that thread. It's in Ready to look at after all if you wrote to it yourself, or if the coordinator can't hear about it now: it's snoozed, turned off, over the usage stop or has a paused queue.

Snoozed threads aren't listed. An assistant is in In progress only while it's working or after it failed. Done leaves out threads that cleanup has deleted. A form from a Codex MCP server isn't in Waiting for you: its thread is in In progress as needing approval.

## What you can do there

- **Answer a question.** The one that has waited longest is open. Answering it opens the next. Your draft is the same one you'd see in the thread.
- **Read a finished thread's report** without opening the thread. Seeing the report marks the thread as read, and it stays listed until you close it. You can also settle the thread from there.
- **Open the thread** for anything else. Permissions and safety checks can't be answered on the dashboard. It shows what the thread wants and opens it.

"Since you last looked" is shared by your computer and your phone. Looks less than half an hour apart count as one visit, so Done doesn't empty while you're using it.

## Linked computers

The dashboard lists only the computer you're using, or the one your phone is paired with. Under the title is how many threads on [linked computers](linked-devices.md) need you, unread ones included. The sidebar lists them.
