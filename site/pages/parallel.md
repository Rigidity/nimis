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

Open a question to see its images. On phones, previews span the card below the question or choice. Select an image to enlarge it without choosing an answer. Images show on the computer running the thread, its paired phones and [linked computers it shares its dashboard with](devices.md). An image an agent adds by its path from a hidden thread’s files isn’t shown on linked computers, unless the thread asking already had a saved copy of its own. A path typed into a question’s text stays plain text.

An agent can show any PNG, JPEG, GIF or WebP file up to 8 MB that [it may read itself](https://github.com/Rigidity/nimis/blob/main/docs/agent-tools.md#which-files-an-agent-can-use), including after you resume or fork a session. Nimis keeps a copy with the thread, even when automatic gallery saving is off.

Open each thread’s **Changes** to inspect the diff. If the agent started a local server, use **Browser** to try it. Ask for the tests it ran and what it skipped. Then [review the pull requests](review.md). To hand both tasks to one coordinator next time, [set up an assistant](assistant.md).

## Manage build slots

In **Settings → Limits and approvals**, turn on **Take turns at heavy builds and tests**. When slots are enabled on this computer or a connected computer, open **Build slots** in the sidebar or select the slot count at the top on desktop or phone. The count shows occupied slots, capacity, queued requests and the oldest wait across connected computers. Thread rows show each request’s position on its computer.

Expand a row for the full task, wait reason, command and any recent output. Open its **…** menu to visit the thread or manage the request. **Stop command** asks the provider to stop that task when supported. **Release slot** frees capacity and any exclusive resource while the command can keep running.

- Drag the grip or choose **Move up** or **Move down** in the menu to set the order through the last row moved. **Run next** puts a request first. **Pause** keeps its place in line. **Withdraw** removes it.
- **Drain** lets current runs finish and holds new grants until you resume. Changing capacity applies immediately without stopping work. Memory limits and busy resources still apply. A paused or blocked request, or one whose thread needs to ask again, lets other eligible requests through.
- Manual order comes first. After ten minutes, the oldest eligible request goes before all automatic boosts. Next come projects you boost for 15 minutes, one-time returns within ten minutes of a previous run, interactive threads and then other requests in arrival order. Restarting clears the queue, boosts and drain state.

Linked computers show shared threads and follow the owner’s view or control setting. Update both computers if the queue is unavailable. Paired phones and browsers can use these controls through Remote access.
