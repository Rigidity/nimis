# Linked computers

Link the computers you own, Macs and Linux PCs alike, to see each one's threads in the others' sidebars and carry on with them from there. A thread stays on the computer it was started on: its files, sign-ins, [accounts](accounts.md) and usage are that computer's.

- **Only link computers you own.** Each one gets full access to all the others: read threads and assistant conversations, open images and text files on them, answer approvals, run paid work and setup scripts, update Nimis, and add or remove computers.
- **There's no main computer.** Any of them can add or remove others.
- **[Hidden threads](#hide-threads-from-other-computers) aren't shown** on the others.

This page covers:

- [Linking two computers](#linking-two-computers)
- [Removing a computer](#removing-a-computer)
- [Using threads on another computer](#using-threads-on-another-computer)
- [The sidebar](#the-sidebar)
- [Updating a linked computer](#updating-a-linked-computer)
- [Agents and paired threads](#agents-and-paired-threads)
- [Hide threads from other computers](#hide-threads-from-other-computers)
- [How links are secured](#how-links-are-secured)

To use Nimis from a phone, pair it under **Settings → Devices** instead.

## Linking two computers

Use the same recent version of Nimis on both. Everything here is in **Settings → Devices**, mostly under **Linked computers**, in the desktop app.

1. **Give them a way to connect.** Use either or both:
   - **Your own network:** turn on **Allow encrypted LAN connections on port 4781** on both. If a computer has several addresses, choose the one the other can reach under **This computer's LAN address**.
   - **Tailscale:** turn on **Remote access** on both, behind [Tailscale Serve](https://tailscale.com/kb/1312/serve). Then enter both addresses, such as `https://name.tailnet.ts.net`, on the computer that makes the code. Leave both empty to use only your own network.
2. **Make a code.** On a computer that's already linked, or either one if none is, choose **Create one-time code**. It works for ten minutes, or until Nimis restarts there.
3. **Use it on the new computer.** Move the code over privately, paste it and choose **Request full mutual access**. The paste field shows only on a computer with no links yet.
4. **Confirm on the first computer.** Check that both show the same fingerprint, then choose **Confirm and grant full access**. Choose **Cancel link** if you didn't expect the request.

**If they can't connect:**

- **On a Mac**, allow Nimis under **System Settings → Privacy & Security → Local Network**.
- **On Linux**, a firewall needs to let the connection in. See [the `ufw` commands](linux.md#linking-with-your-other-computers).
- **If its address on your network changed**, enter the new one with its port in the computer's row, such as `192.168.1.20:4781`, and choose **Save and reconnect**. **Advertise and discover desktops with Bonjour** finds changed addresses for you. It announces the computer's name and addresses, a device ID and the port on your network, which gives nobody access.

Computers reconnect by themselves after sleep or a restart.

## Removing a computer

**Remove** cuts the computer off here at once. The others follow when they next connect to a computer that knows.

It doesn't stop work already running there, delete anything it copied, or change passwords and keys it has seen. If a computer is lost or stolen, change those yourself. Assignments you gave it with `manage_desktop_work` close here, but their threads keep running there.

- **Check the other computers afterwards.** If one still lists it, remove it there too.
- **Computers it had added can lose access too**, if the computer you removed it from hadn't heard of them. Link those again.
- **To link it again**, use a new code. If both sides removed each other, remove any links left over first.
- **Restoring an old backup** of Nimis's data can bring a removed computer back until the next sync.

## Using threads on another computer

With control and both computers updated, use the [dashboard](dashboard.md#linked-computers) on either computer or its paired phone to review visible threads, approvals, questions and results, including work started on the other computer.

Click a linked computer's thread to open it. It looks and works like a thread on this computer, with the same header, message box, queue, shortcuts and panels. The computer's name is in the header, and everything you do there happens on that computer.

- **Start one** with the **+** beside a project in that computer's section, or choose the computer under **Run on**. Check **Run on** first: the new-thread page can open on the computer you last used for that repository. The page offers that computer's models, templates and defaults. You can also fork one of its threads there. Links can be added once the thread has started.
- **While it works,** the message box has a button each for **Steer**, which adds your message to the current turn, and **Queue**, which keeps it for after the turn, or until you resume a paused queue. Return uses the [default for assistants or workers](conversations.md#writing-while-an-agent-works) on the computer showing the thread. Option-Return (Alt+Enter on Windows and Linux) uses the other action when available. Unlike a message on this computer, one you steer goes in even while the queue is paused, something you said earlier for this turn still waits, or the thread works for one here. Comments on changes and hands-free conversations follow [the usual rules](conversations.md#writing-while-an-agent-works). If the turn can't take messages at that moment, only **Queue** is shown.
- **Permission mode, model and effort** are that computer's, and changing them there works as it does here. Its sign-ins and usage pay for the work.
- **Files you attach** are copied to that computer. One from a message is saved here when you open it, up to 12 MB.
- **Commit & PR** uses that computer's Git and GitHub sign-ins.
- **How it looks** follows this computer's settings, such as **Tool calls** and themes. Dictation and read aloud use this computer's microphone, speakers and speech models.
- **Unsent text** is kept on this computer, even if you restart Nimis, until you send it, delete the thread from here or remove the link. Files you attached but didn't send aren't kept.

**Nothing you do there runs here instead.** If the computer is offline, you can't send, approve or stop anything on it, and Nimis doesn't save it for later. The exceptions are **Cancel work** under **Desktop work** and dismissed notifications, which are passed on when it's back.

**If the connection drops while you do something,** Nimis finds out how it went once it can. If it can't tell whether a message arrived or a thread started, look for it in the conversation, queue or sidebar once the computer is back, clear your unsent copy if it's there, then choose **I've checked**. Until then, Nimis doesn't send another. A hands-free conversation with an assistant there ends when the connection drops.

**Both computers need a version of Nimis with this.** If the other one is older, its threads open on a simpler page that says so, and unsent text there is lost when you close Nimis. Update it to get the rest.

You can review, edit, approve or cancel proposed assistant settings and worker roles from the linked dashboard. For a browser profile switch or a follow-up watching a thread hidden from this computer, you can cancel here and review on the owning computer.

Some things still differ:

- **On the other computer's screen:** **Open in…** says which computer it opens the folder on. A web page the thread has open is drawn there. Here you can see its address, go to another and close it. A development server's port opens there too, and a link to `localhost` in a reply doesn't open here.
- **Only on the thread's own computer:** answering a form from one of Codex's MCP servers, the cards in a chat for [dashboard questions](dashboard.md#linked-computers), an assistant's memory and tracking, choosing what a thread does **When it has a question**, [importing a session](conversations.md#importing-a-claude-code-session), managing templates, clearing build output, and [hiding a thread](#hide-threads-from-other-computers).
- **[Accounts](accounts.md):** which ones the other computer has isn't shown here. A new thread there goes to the account its Automatic picks, and a thread's usage limit is that of the account it's on. When that account is turned off or its sign-in needs checking, you see why once you send a message.
- **After you reload Nimis,** it opens on the dashboard instead of the linked thread you had open.

If a computer shares its threads only to view, as some linked with old versions of Nimis do, you can read the conversation, its attachments, its changes and the files of PRs linked to it, and nothing else. That computer gets those files with its own GitHub sign-in.

### Notifications

Alerts from linked computers use this computer's sound and notification settings, and can be a few seconds late. The other computer's Routine updates can hold them back too, and either computer can hide previews. Dismissing an alert clears it on the others without answering the request. Closing the system's own notification does the same on a Mac, but not on Linux.

### On a phone

Open **Threads** and choose a thread or assistant under the computer running it. Scroll back through the conversation, follow new replies and open changes. With control you can also send messages, manage the queue and start work. View-only links stay read-only. Threads hidden from the computer you connected to stay hidden.

This applies to every phone and browser already paired with that computer, and to new pairings. Review **Settings → Devices** and revoke devices you no longer trust. To get the full view, update the computer serving Remote access and reload the page. If a linked computer only supports recent messages and approvals, update it too. Manage computer links in the desktop app.

## The sidebar

Each linked computer has its own section with its assistants, projects and threads. A line under its name says why threads are missing, such as when it's offline. They return when it reconnects.

- **Arrange:** drag computers, projects and threads, or pin a project to keep it above **More projects**. Each device keeps its own layout, and dragging never moves work. You can arrange only this computer's assistants.
- **Right-click a thread** to rename, snooze or settle it. What's offered depends on the thread's state. **Regenerate name** can spend that computer's usage. Settling can stop work and lets that computer clean up the worktree later.
- **Search** covers this computer's messages, but only the titles of threads on linked computers that are online.
- **Only on the thread's own computer:** changing project settings and tasks, and renaming threads in bulk. To open a thread's folder, editor or terminal on its computer, use the menu in the thread.

## Updating a linked computer

Each computer's row has **Versions and updates**, with the version it runs. Computers never update each other by themselves.

1. Enter a branch or a full commit from the repository that Nimis was installed from, and build it. Build scripts run as you on that computer, so only build code you trust.
2. When it's ready, choose **Approve relaunch**. Every session on that computer stops, as with any relaunch. **Automatic relaunches** covers only agents and the command line, so this works even when it's set to **Never**.

If the build fails, the running version isn't touched. If the new version doesn't start, that computer goes back to the old one. To go back after an update you made here, choose **Rebuild previous version**, then **Approve relaunch**. A warning about the database has to be reviewed on that computer.

**To update several,** turn on **Rolling update · remote computers first** and start with a remote one. Once it runs the new version, build the same commit on the next, or finish with this one. Offline computers can wait. **End rolling update** stops at any point.

If Nimis won't start on a computer, fix it there, following the steps for [macOS](install-macos.md) or [Linux](linux.md#install-as-an-app).

## Agents and paired threads

An agent can use a linked computer's threads much like local ones. `list_threads` includes them, with the computer's name. The other computer applies the same [limits and approvals](agent-tools.md#who-can-approve-what) as for its own threads, and shows which thread a message came from.

| Task | How it works on a linked computer |
| --- | --- |
| Read a thread, its queue, tasks or changes | As here, but not an assistant's. `get_events` can't page forward with `afterSeq` |
| Message, stop, rename, snooze or settle a thread, or stop one of its tasks | As here. `send_message` can't take `pr` |
| Change a queue | As here, but a message meant to steer the current turn that ended up queued can't be edited, only withdrawn and sent again. Control of queued messages ends when either computer restarts, but an agent can still resume a queue it paused with Stop and pause, unless the thread's computer has since unlinked another one. On an older version, it can only do that before a restart, with the thread idle and only its own messages queued |
| Answer approvals and questions | As here |
| `manage_thread` | Can't fork. Changing a worker's model follows that computer's [worker rules](agent-tools.md#choosing-workers-models), which `get_usage` here doesn't show |
| `watch_thread` | News can take a few seconds. `finished` also reports a stop. A turn started by other watch news isn't reported, so two computers can't keep waking each other, but one started by news of [checks it asked about](github.md#watch-a-branch-or-commit) is |
| Follow up on a PR (`followPr`) | Both computers have to be online, and the worker idle |
| `create_thread` with `device` | Uses that computer's projects, roles, worker rules and usage. Without `project`, it needs a project there with the same name, and the same GitHub repository if both have one |
| `complete_worker` | For workers started with `create_thread`. If Nimis restarts on the worker's computer first, settle it yourself or ask an agent to |
| `add_project` with `device` | When you ask. It adds a folder that's already there, or clones with that computer's Git or `gh` sign-in |
| [Schedules](#schedules) | With `device`, or the thread's ID |

Apart from `list_threads`, tools that aren't in this table or in the next section, such as `link`, `change_settings` and `wake_user`, work only on this computer.

- **Nothing falls back to this computer.** If the other one is offline or on a version without the feature, the call fails and says so. The exception is [an assignment](#handing-over-work), which waits for that computer.
- **If the connection drops during a change** that may have arrived, Nimis doesn't try again. It tells the agent the outcome is unknown and what to check first.
- **Text is limited** to 32,000 characters per message, prompt or answer.

### Handing over work

An agent can start work on another computer in two ways:

- **`create_thread` with `device`** starts an ordinary thread there. The agent watches it, and every tool in the table works on it.
- **`manage_desktop_work`** starts a tracked assignment in a new worktree, listed here under **Linked computers → Desktop work** with **View worker** and **Cancel work**. The agent checks on it with `desktop_work`, which gives open assignments and the 10 latest results in full. For older ones it gives the status and thread, and the rest when asked for by ID. The worker can't start threads or hand the work on.

Before you leave assignments running:

- **An assignment for a computer that's offline waits.** It normally starts, and can spend usage, when that computer is back. It doesn't if you've since sent a message to the agent that made it, or stopped, snoozed or settled that agent's thread. Choose **Cancel work** if you no longer want it.
- **The same work can be started twice.** Nimis catches only an assignment that's still open, made on this computer with the same prompt for the same repository. It doesn't compare differently worded ones, or those made on other computers.
- **If Nimis can't tell whether an assignment arrived,** it asks the agent to check there and doesn't start it elsewhere.

### Schedules

A schedule lives on the computer that runs it, and uses that computer's clock, time zone, projects and roles. An assistant follow-up has to be on the same computer as the thread it follows.

Before each run of a schedule that an agent on another computer made, Nimis checks with that agent's computer that it may still run. While that computer is offline the run waits, and several missed runs become one. Unlinking the computers ends those runs for good, even if you link them again. A follow-up you asked for that waits until a thread is idle counts as yours, so it runs without that check.

## Ready PRs

With both computers updated, view access shows linked ready PRs. With control, review the description and checks, reply to a whole stack, request **Ship** or dismiss and undo a note. The dashboard names unavailable computers until they reconnect.

Hidden threads contribute no rows or counts. While any threads are hidden, including deleted hidden threads, free text in PR notes stays on that computer because a coordinator can have written about other work. Visible threads can share questions, choices, results and suggestions with controlling computers, even if the text mentions private work.

## Hide threads from other computers

Right-click a thread and check **Hide from other computers**, or use the command palette. To hide every thread that has no choice of its own, existing ones included, turn on **Settings → Devices → Hide threads from other computers**. It's off by default. You can also ask an agent to hide or show a thread, or to start one hidden.

| Where | What changes |
| --- | --- |
| Linked computers | The thread isn't listed, and requests from them to open, search or change it are refused |
| A phone, or a browser paired as one, connected to the thread's own computer | Nothing. It can also hide and show the thread |
| The thread's own computer | Nothing. Its agents, assistant and search still use the thread |

- **Threads it starts are hidden too**, as are its forks and the threads it schedules. Show each one separately.
- **Threads started from another computer stay visible there**, even when the default is on.
- **Assistants can't be hidden.** You can open them from linked computers, and what they say may mention hidden threads.
- **Going back to an old version of Nimis** that doesn't have this setting shows hidden threads on linked computers again.

Hiding takes effect within seconds. A computer that's offline can show the thread's last title until it reconnects, and its conversation if it was open there. A queued message left half edited there stays saved on it until the link is removed. The thread keeps working, but this happens to what other computers set up for it:

- Its open dashboard questions disappear from the other computer. You can still answer them on the computer running the thread. Questions from other visible threads stay shared.
- Watches end with a note that the thread can't be reached.
- Assignments end as unavailable. Once the agent has been told, showing the thread again doesn't bring them back.
- Runs scheduled from there are skipped while it's hidden, including one-time ones. A follow-up you asked for that waits until the thread is idle still runs.

### What others can still see

Nimis leaves a hidden thread out of what it writes itself in visible threads, such as links between threads, watch updates, sender notes and its own tools' calls and results. While you have hidden threads, it also leaves out counts and names that would give them away, such as how many threads are working and what [merged PRs took](github.md#what-merged-prs-took).

When another thread puts an image from the hidden thread's own folder on the dashboard by its path, other computers don't get it, even if they ask for the saved copy by its file name. If a tool returns that same image in the other thread's chat afterwards, they don't get it there either. It's back once you show the hidden thread again, or the other thread's agent uses the same image from a file that isn't the hidden thread's, such as one you attach.

It can't do that for everything:

- What you or an agent wrote isn't changed. A shared dashboard question, reply, title, branch, commit or PR can still mention the thread.
- An approval about something else shows its call in full.
- An image from the hidden thread's own folder still shows if another thread had a saved copy of its own before putting it on the dashboard, such as from a tool result. What a computer already has on screen or in memory isn't taken back.
- A fork you show keeps its own copies of files attached before it was forked, and other computers can open those.
- A file its agent wrote outside the thread's own folder, such as in the project's, can still be opened. So can one in a worktree kept after its hidden thread was deleted, if you've changed where Nimis keeps worktrees since.
- **Versions and updates** shows the branch and commit of a Nimis build, even one a hidden thread made.
- When a hidden thread's agent messages, watches, starts or schedules a thread on another computer, its ID shows there.

## How links are secured

- **Keys:** each computer has its own, in its Nimis data folder (`~/Library/Application Support/nimis` on a Mac, `~/.config/nimis` on Linux). Keep that folder private, and don't copy it to another computer.
- **Connections** go straight from one computer to the other. Each pair has its own key and encrypts what it sends with AES-GCM, inside TLS. On your own network, each computer also checks the other's certificate.
- **Joining:** the code names the computer that made it. Your confirmation there is what lets the new computer in.
- **Membership** is a signed list of who added and removed whom, which every computer keeps. It holds names, addresses, certificates and public keys, not repositories or threads.
- **While computers can't reach each other,** each goes by the list it has. When they reconnect, the lists are combined: additions from both sides count, and so do removals, even if two computers removed each other. Until a removal reaches a computer, that computer still accepts the removed one.
