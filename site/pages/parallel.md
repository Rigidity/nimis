# Run two tasks side by side

Suppose your shop needs a fix for duplicate orders and a clearer empty cart. You can review each change separately, even while the other is still running.

## Give each task a branch

Select **+** beside the same project twice, choosing **Worktree** each time. Nimis makes a separate working directory and branch for each task from the remote default branch. Your uncommitted changes stay in your original checkout. Choose **Local** only when you want the agent working there.

- **Claude Code** — “Prevent a second order when someone clicks Pay twice. Add a regression test. Leave the cart page alone.”
- **Codex** — “Improve the empty cart page. Ask where its link should go, then test keyboard navigation. Leave checkout alone.”

You can also run both with one provider. Give each development server a different port. Worktrees still share resources such as databases and credentials.

While a thread runs, **Steer** adds a correction to its current turn. **Queue** saves separate work for later. If the turn can’t take input, only **Queue** is available.

In **Settings → General → Message box**, choose the default for running assistants and running workers separately. Both start on **Steer**. Enter uses the highlighted action and Option-Return or Alt+Enter uses the other one. On a phone, tap either button. Linked threads use the defaults of the computer you’re viewing them from. Idle threads still show **Send**.

## Pick the permission mode

- **Plan** is for investigation. It can still use the network, message or stop other threads, settle work and schedule more planning. These actions can spend usage.
- **Auto** is the default. Claude Code uses its classifier. Codex can write in the workspace and use the network, asking for approval to go beyond its sandbox.
- **Bypass** allows much broader access. Depending on settings, another thread in Bypass can even approve safety checks while watching yours. Review [who can approve what](https://github.com/Rigidity/nimis/blob/main/docs/agent-tools.md#who-can-approve-what) first. Worktrees don’t isolate commands from your computer.

In **Plan**, Claude Code and Codex can post dashboard results and suggestions without asking permission for each card. Pick a result button to reply to its thread or start a suggestion to open a new thread. Posting alone starts no work.

The agent can also check visible thread status, including on linked computers, set its own title, update its checklist and manage its own dashboard questions and choices. New questions still wait for your answer in the thread. Watching a branch or commit’s CI needs no separate approval and can wake the thread when checks finish. Your explicit ask rules and safety checks still apply.

## Keep a thread at the top

Select the pin beside an active thread’s title or choose **Pin thread** from its menu. Pinned threads appear first in their project or in **Recent**. A pinned child appears at the top level, even when its parent is folded. Select **Unpin thread** to restore the usual order and nesting. Snoozed and settled threads keep their pins for when they return.

Pins for local and linked threads stay on the computer or browser where you set them. On a linked computer with a basic thread list, pins go to the top of that list.

## Check the result

Press ⌘D on Mac or Ctrl+D on Linux for **Dashboard**. Open **Waiting for you** to answer local questions. For work started on a [linked computer](devices.md), check **Questions from** that computer. Expand permission requests and check the actual command, files and project. Deny anything unexpected. A reply can start another agent turn.

Open a question to see its images. On phones, previews span the card below the question or choice. Select an image to enlarge it without choosing an answer. Previews stay on the computer running the thread and its paired phones. Linked computers show the question text only. A dashboard question uses image attachments, so a path typed into its text stays plain text.

Codex can attach images its tools return in a new session. Nimis holds those previews in memory for the turn and saves selected ones with the thread, even when automatic gallery saving is off. A resumed or forked session may have only a file path. In that case, attach the image to the message that starts a new turn.

Open each thread’s **Changes** to inspect the diff. If the agent started a local server, use **Browser** to try it. Ask for the tests it ran and what it skipped. Then [review the pull requests](review.md). To hand both tasks to one coordinator next time, [set up an assistant](assistant.md).
