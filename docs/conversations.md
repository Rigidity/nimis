# Conversations

Ways to start or continue a conversation beyond an ordinary project thread.

## Continuing a thread on the other provider

**More actions → Continue in Codex…** (or **Continue in Claude Code…**), also in the command palette, moves an idle thread to the other provider when both are on in **Settings → Threads → Providers**. It keeps the same folder, branch and timeline, along with its links, watches, schedules, queue and draft. It works on this Mac and on a paired phone.

The dialog shows the model, effort and permissions the thread will get. You can change the model and effort. The model starts as the one this thread last used on that provider, or your default. The permission mode never changes in a switch, but what it allows differs by provider, so the dialog describes it.

Neither provider can open the other's sessions. Your next message starts a new one with a handoff: earlier instructions, recent messages, and the branch's commits and uncommitted files. Nimis writes it without a model, so you can switch while the old provider is out of usage. Tool output and attachments stay in the timeline but aren't handed over, and replies from before the switch can't be forked.

A thread can't switch while a turn, approval, question or background task is open, or while it's settled. A paused queue stays paused. If the new session fails before doing any work, the thread returns to its old provider and session, and your message waits in the queue. Switching back restores the old session too, unless the new one has done something or you stopped it. Then it gets a handoff. Each turn's usage counts for the provider that ran it. Assistants switch in **Settings → Assistant**.

## Tasks without a project

On desktop or phone, use **No project → +** in the sidebar, or **New thread without a project** on the welcome screen. No repositories need to be registered. Each thread has its own folder under the app data directory (`general/<thread id>`) and its own browser partition. Reopening or resuming uses that same folder. Deleting the thread removes an empty folder and leaves saved files in place. Normal provider permissions still apply. The working directory alone does not restrict filesystem access.

In **Schedules → New schedule**, choose **No project**, then a new thread per run or an existing projectless thread. One-off and recurring runs use the usual local clock, usage limits and approval rules. Repository briefings, Git setup, forks, change tracking and PR links require a repository.

For MCP, pass `project: "@no-project"` to `create_thread` or `list_threads`, and `projectId: "@no-project"` to schedule tools. Use `workspace: "local"`. Projectless destinations always run locally. The selector is reserved. Use the repository ID for any project named `@no-project`. Omitting the project on creation inherits the caller’s project, including a projectless caller. The assistant has its own separate home and must specify a destination. Omitting the filter on listing returns all threads. Tools list only the caller’s own projectless schedules.

## Private threads from earlier versions

Nimis used to have private threads and Incognito conversations. Both are gone. To keep a thread off your other computers, [hide it from them](linked-devices.md#hide-threads-from-other-computers).

If an earlier version left private threads, Nimis asks about them on the computer that has them, at launch and from the sidebar until you've answered for each one:

- **Keep** makes it an ordinary thread with its title, history, queued messages, worktree and uncommitted work. Agents and search on that computer can see it, and so can your connected phone. It starts hidden from your other computers. Queued messages wait until you resume them.
- **Delete** removes the thread, its history and its worktree. A worktree with uncommitted work or commits only it has stays on disk, as does one Git won't remove, and so does a branch with unmerged commits. If the worktree's folder is already gone, its branch stays too.

Until you answer, private threads are withheld from the sidebar, search, agents, your phone and other computers, and they don't run. They aren't cleaned up automatically either. A project that has some can't be removed.

Conversations from the even older private window are included, in No project. A former private assistant's manual memory is sent as standing instructions with the next message.

**Copies of the database.** Nimis copies its database before some updates, for example as `nimis.db.before-private-fold`. Such a copy can still hold private conversations, including ones you delete now. Nimis lists these files when it asks, and never deletes them. Delete them yourself if you don't want them.

Going back to a version that had private threads shows the unanswered ones there again. Kept ones stay ordinary, and a version from before **Hide from other computers** shows them on linked computers. Incognito never saved conversations, so one that's open when Nimis restarts for the update ends there and can't be brought back. Finish or copy it first. Nimis deletes any temporary files it left at the next start.

## Performance recordings

Open the performance monitor from the command palette and select **Trace 10 s** to record what Nimis is doing, in the desktop app or on a paired phone. One recording runs at a time. The files stay on the computer that made them, and a phone only gets the path. A trace covers everything Nimis does meanwhile, so check it before sharing.
