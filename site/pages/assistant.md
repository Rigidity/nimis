# Delegate and schedule work

Set up an assistant in **Settings → Assistant** when you want one conversation to follow several tasks. Give it a home folder you trust. Check its model and permissions before handing it work.

## Hand off a pair of tasks

Try “In the shop project, start separate worktree threads for the duplicate order bug and empty cart page. Have each run its tests. Tell me what needs review. Don’t push or merge.”

The assistant can start other threads and follow their progress. Each can use your provider allowance. Check the sidebar for the new threads and **Dashboard** for decisions. To limit simultaneous heavy commands, search Settings for **Take turns at heavy builds and tests**.

When checks pass or a queued watch update is about to start an assistant turn, Nimis can include routine reports still gathering for that assistant. Each report stays in the conversation.

By default, assistants are asked to handle routine updates quietly and group related results. They still receive progress reports and should flag blockers, decisions and meaningful outcomes. For more detail, ask for a status update or say “Tell me when each pull request passes its checks.”

When you ask an assistant to implement a change or start an implementation suggestion from **Dashboard**, expect tests, independent review and a pull request open for review. Say “local only” to keep changes on your computer. Requests for a plan or review stay within that scope. Merging requires a separate, explicit instruction to ship.

## Keep a preference

Open **Memory → Preferences** and add a short instruction, such as “When reporting a fix, include how to reproduce it.” Future assistant turns receive your preferences. Keep passwords and tokens out. Removing a preference won’t erase it from past conversations.

## Schedule a check

Open **Schedules → New schedule**. Choose a project and a thread or start a fresh one each run. Try a one-time request first, such as “List open pull requests with failing checks in this repository. Don’t edit or post anything.”

Verify the next run in the computer’s time zone. A busy thread may queue the message. If Nimis was closed, it can catch up once when it reopens. Recurring work can spend usage while you’re away. **Pause** stops future runs. Check running threads and queues separately.
