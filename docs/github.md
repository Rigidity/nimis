# Pull requests, issues and watches

How threads link to GitHub issues, pull requests and Jira tickets, and how they follow them.

## Linked issues, PRs and tickets

A thread's links say what it works on (**implementing**) or reviews (**reviewing**). Implementing PRs drive PR watches, notes about PR problems, conflict call-overs and settling when the work is merged.

With **Settings → GitHub and Jira → Link issues and PRs automatically** on, nimis links only clear signals of work: PRs opened from the thread's branch or with `gh pr create` or `gh stack submit`, PRs it edits, readies or merges, issues it runs `gh issue develop` on, Jira tickets in its branch name or read through Atlassian's tools, and the first issue, PR or ticket URL in a prompt another thread's agent sends (reviewing when that sentence asks for a review). Mentions in messages and reads such as `gh pr view` or `gh issue view` link nothing; they only fill in the title and state of a link the thread already has. Add other links from the header's **+**, or have an agent use `create_thread`'s `links` or the `link` tool.

The sidebar shows only implementing links. Reviewing links appear dimmed in the thread header, and still raise `pr-ci` and `pr-review` watch events and re-reviews on push when you set them up.

## Start a thread from an issue

Open **Project tasks** beside the project's name to browse the issues in its GitHub repository, the one `gh` uses. Search by text or GitHub's own qualifiers such as `label:bug`, or give a `#number` to find that issue, open or closed and whoever it's assigned to. You can also narrow the list to closed issues, ones assigned to you, or ones with no thread yet. An issue shows the threads on this computer linked to it, settled ones included.

Open an issue and choose **New thread** for a draft with its title and text. Edit it, add your own instructions, or use a template instead, then send it. Nothing starts until you do. The thread is linked to the issue as implementing. Nimis doesn't comment on, assign or close the issue.

Other people can write in an issue, so its text is quoted in the message and sent as plain text: @-mentions, commands and skill names in it do nothing, and the agent is told it isn't your instruction or permission. Comments aren't included, nor text past 20,000 characters, and the draft says so. A draft you've saved for an issue opens again as you left it, with **Start over** to replace it with the issue's current text.

Nimis asks GitHub only when you open, search, filter, page through or refresh the list, or open an issue. Each uses one point of your `gh` account's hourly GraphQL limit, and listing a repository that was renamed since its remote was set uses two. Lists are kept for a minute, or ten while little of the limit is left.

The button shows for projects with a GitHub remote. For a remote you add while Nimis is open, it appears once a thread starts in the project or Nimis restarts.

This works from the desktop app and paired phones, for projects on this computer. Projects on a linked desktop don't offer it: open Nimis there. Jira tickets aren't listed.

## Commit & PR

The thread header's **Commit & PR** button commits what's uncommitted in the thread's checkout, pushes its branch and opens a PR, without spending a turn of the thread. The utility model writes the commit message, PR title and description from the thread's conversation, the diff and the repository's PR template, following **Settings → GitHub and Jira → Commit and PR writing**. You edit them before anything is committed or pushed. Edits you leave are kept for the thread on this device until they're used: opening the dialog again shows them as you left them, says if the files have changed since, and offers **Write again**. PRs open ready for review unless you tick **Open as a draft**, and are linked to the thread as implementing. When the branch already has an open PR, it only commits and pushes. Git hooks run as usual and their output is shown when a step fails. Pushes are never forced. It refuses a detached HEAD, the default branch, a branch with nothing to commit or push, or files with unresolved conflicts, until they're resolved and staged.

## Re-review linked pull requests

In the thread header, open a PR’s menu, choose **Mark as reviewing**, then turn on **Re-review on push** for each PR you want followed. This is off by default and independent of notifications about PRs the thread implements.

Nimis checks GitHub when you turn this on and uses the first head it sees as the starting point. When the regular GitHub refresh finds new heads, including force pushes, it asks the idle thread to review them together. This uses the thread’s normal agent and permissions and can spend plan usage. The message requests a read-only review with findings and fixes reported in the thread. To have reviews also post their findings on the PR, turn on **Settings → GitHub and Jira → Let re-reviews post on the PR**. They then post with your gh login and are told to only comment or request changes (just comment on PRs your gh account opened), never approve, merge or push. That's an instruction, not an enforced limit: the thread's permission mode decides whether its `gh` commands ask first. A thread in plan mode only reports. Threads watching for **finished** receive the opening summary.

After you stop a thread that's working, re-reviews wait until its next message, even if Nimis restarts. The same goes for a turn that was cut off, or background work that ended when Nimis quit, unless Nimis resumes the thread by itself. They also wait while a permission change is being confirmed. Pushes made meanwhile are then reviewed once, at the latest head.

Turn the option off in the same menu. Removing the link or switching to implementing also turns it off. Settling suspends reviews and discards pending pushes. A closed PR can resume on reopening. Merging turns reviews off.

## Automatic base conflict resolution

**Settings → GitHub and Jira → Resolve base conflicts automatically** defaults on for existing and new implementation PRs, including standalone and assistant-created threads awaiting review. An explicitly stored off value for the older **Tell threads about PR problems** setting migrates to off. That older setting now controls standalone CI and review notes separately.

The PR menu pauses or resumes future attempts across links. A blocked attempt has a separate action to allow another paid retry when eligible, which can be later. You can pause future attempts even while blocked or at the limit. Stop a running turn separately. New assistant sessions, restarts and messages preserve the setting and budget, though after a stop a message can lift its pause. GitHub refreshes check existing conflicts too. Busy workers wait for another refresh. Review-only links never participate. An ambiguous checkout or multiple implementers require manual attention. So does a thread or coordinator that failed, was stopped or cut off, or has a paused queue. Nimis then alerts you and tells the thread’s coordinator, once per conflict.

Each conflict can start up to three paid attempts with the worker’s current permissions. Only an explicit safe transient failure report (`CONFLICT_RETRY`) allows another automatic try. Other outcomes wait for a verified clean status or user intervention. The budget resets only when GitHub confirms the conflict cleared.

**After a restart.** A thread that was resolving a conflict when Nimis closed [carries on](conversations.md#picking-up-after-a-restart) like any other, as the same attempt. It's told to check the worktree for an unfinished rebase or merge, and the live PR and its base, before going on. It isn't resumed if you stopped it, paused its PR or turned the setting off meanwhile, or if something else keeps threads from resuming, like Nimis crashing during the turn it had just resumed. The thread then says why, and its queue is paused. Check the worktree, then allow a retry from the PR menu if any attempts are left.

**After a stop.** Stopping a thread, or sending it just “stop”, “hold” or “pause”, pauses conflict resolution at once for its own PRs, those of every thread it started and those it follows for other threads. Your next message to it that isn’t a stop, even a question, turns it back on for its PRs and those of threads it started. That can start paid turns, up to what's left of each conflict's three, on several threads.

- **What doesn't turn it back on:** a message that starts by asking to stop, wait or leave it alone, even if it goes on to other work, one that says not to push or resolve conflicts, commands like `/compact`, **Resume** on a paused queue, and anything that isn't your own new message, such as dashboard answers, watch updates, schedules, other agents' messages and messages queued before the stop. Nimis recognizes common wording, not every phrasing, so check the PR menu to be sure.
- **Threads stopped on their own** stay paused until you message them. You can also message a thread that was only paused along with the one that started it. If you stopped a thread that only follows a PR, message the thread implementing it, not the one following it. If you also stopped the thread that started the implementing one, a message there works too. If the stop ended a turn of the thread that started it, conflicts wait for that one's next message too.
- **To keep it paused,** pause the PR from its menu before stopping, or send “pause conflict resolution” afterwards. Any message that rules out pushing or resolving conflicts does the same after a stop, for the thread and those it started: their PRs, and ones they take on later, stay paused until you resume each from the PR menu. Sent on its own, “don't push” or “pause conflict resolution” does that at any time.
- **Other pauses** stay until you resume the PR from its menu: a failed checkout check, a withdrawn follow-up, a deleted coordinator, or any pause from before Nimis recorded why. Threads held back before then also have PRs they take on later paused.
- **If the stop interrupted an attempt,** check the worktree, then allow a paid retry from the PR menu.
- **If several open threads implement a PR,** it stays paused while one of them is stopped. Reopening a settled thread that's still stopped pauses its PRs again.
- **On linked computers** this works the same for the thread you stop or message and threads it started on that computer. Pressing Stop doesn't reach threads it started on another one. Sending it “stop” pauses the PRs it follows there until you resume them from the PR menu on that computer.

The conflict prompt asks the worker to verify the PR and revisions, preserve both sides, retest and get independent review of substantive resolutions. The user’s instructions determine what happens next.

## What merged PRs took

**Usage history → Merged PRs** shows each PR Nimis saw merge in the last 7, 30 or 90 days: what each model used on it, how many review rounds it took and which later PRs fixed a bug it introduced. **By model** averages those over the PRs each model implemented, with the number of PRs behind every figure. Harder tasks go to stronger models, so a difference between two models can come from the tasks.

**How usage is split.** A turn counts toward the PRs its thread had linked and open while it ran, evenly. Work done with none open counts toward the thread's next PR. Work after its last PR merges counts toward nothing, and a PR closed without merging, or whose link you remove, is as if the thread never had it. A thread without PRs of its own counts as the thread that started it, so link reviewers to the PR as **reviewing** to keep their usage apart. Turns you [rolled the thread back](conversations.md#rolling-back-to-an-earlier-turn) past still count, since they used it, and so do the PRs linked in them. A [side chat's](conversations.md#side-chats) answers count as turns of its thread, under the model they were asked on. The assistant's own turns aren't counted.

**What isn't known** says so. Claude usage is in dollars at API prices and Codex usage is in tokens, never added together. A Claude turn, with its sub-agents, counts under the model its thread has when it ends. Codex's sub-agents and turns that ended without reporting a cost aren't included. History starts with the version that added this: a PR with usage from before then says so and stays out of the usage averages.

**Review rounds and fixes come from agents**, through [`record_pr_outcome`](agent-tools.md#tools-by-task). A fix counts once its own PR merges, and a bug nobody reported doesn't show.

Nimis sees a PR merge or close through a thread that links it and isn't settled. Dates are when it saw the merge. Linked computers aren't supported: work done on one shows in that computer's own history.

## Watch PR changes

A thread can opt into `pr-ci` and `pr-review` separately through `create_thread` or `watch_thread`. These follow explicitly linked PRs and PRs found on the watched thread’s own branch. The existing `pr` watch still covers merges, closures and new conflicts on implementation work.

The first GitHub refresh establishes a baseline. Later refreshes report a settled CI rollup for a new head or a changed outcome, a changed review decision, and unresolved review counts that rise or reach zero. Only the newest run of each check counts, so jobs cancelled because a newer run on the same commit replaced them aren't failures. Each update names the observed head. These observations can become stale. Verify the exact reviewed head, all required checks and required human approvals before merging.

### Watch a branch or commit

An agent can also call `watch_thread` with `checks` to hear once when the checks on a branch or commit settle, such as `main` after a merge. It gives a branch, a commit SHA or `owner/repo@` either, and defaults to the project's repository. The update names the full SHA and any failed checks.

- **The branch moves on:** Nimis follows it to the new head and says so. A run cancelled by a newer push is reported as cancelled, not failed.
- **Nothing to report:** it stops and tells the agent if no checks appear within 15 minutes, they haven't finished, as far as it could see, after 3 hours, or the branch is deleted.
- **While it waits:** it isn't background work, so it doesn't hold up an assistant's handoff, and it survives restarts. If Nimis quits just as the update comes in, a Codex thread is only told that updates were interrupted. It pauses, with its time limits, while the thread is snoozed or settled. Settling drops an update that already came but was still waiting for the thread. A thread that's waiting when its PRs merge won't settle by itself, even after the update. `unwatch_thread` with the same `checks` cancels it, but not an update already on its way.

Nimis reads these together with linked PRs, about once a minute, and reports once two looks in a row agree. A thread can watch 10 at a time. They cover every check, not just required ones. Names come from the first 100 GitHub lists, and an update about failed or unfinished checks says when there are more. The watch runs on the computer hosting the thread. Agents see theirs in `current_thread`, but the assistant's **Watching** count doesn't include them.

### Alerts

Each computer alerts you by its own **Settings → Notifications**. Requests for your input and urgent phone messages always alert, except during quiet hours when [only a GitHub update led to them](assistant.md#updates-from-github). Under **Settings → Assistant → Routine updates**, choose what each assistant's finished work does.

- **Alert** uses enabled alerts. Only these replies can auto-read on a device with automatic reading enabled.
- **Highlight only** marks unread results in the sidebar.
- **Silent** leaves results in the conversation.

Other threads use **Alert**.

Turn off **Show alert previews** to hide notification details and lock screen playback metadata. The in-app player still shows the text being read. This does not mute speech.

**Phone quiet hours**, in the same settings, save routine phone messages for one recap when they end. One is dropped if its thread has moved on since. Desktop alerts still come, except those only a GitHub update led to. To stop all desktop alerts, turn off **Show desktop notifications** and **Play a sound**. Automatic reading, hands-free conversations and wake-up alarms have their own switches. To silence the phone completely, turn off the ntfy app's notifications on it. That also silences the phone backup of wake-up alarms. To quiet one thread, [snooze it](#snoozing-a-thread).

Held alerts and phone messages survive restart. Phone messages sent as routine updates follow **Routine updates**. Others, and high priority ones, always alert like requests. Changing phone topics discards the old backlog.

### Snoozing a thread

Snooze pauses thread notifications in both directions until you choose **Unsnooze**, the timer expires, or you return by sending a message. This applies to standalone threads, workers and the assistant, including existing snoozes after an upgrade. You can snooze a pending approval. It stays unanswered and you can still respond inside the thread.

Automatic settlement waits until wake, even across restarts. While snoozed, desktop alerts, sound, Dock attention, phone updates, watcher messages and automatic PR work wait. Nimis separates snoozed rows from mixed notification queues and remembers held updates across restarts. An older PR report that cannot be verified stays in the queue for inspection. On wake it checks pending requests, subscriptions, current results and GitHub status. A watcher gets the latest applicable updates together. GitHub checks may have to wait for connectivity. Automatic work can spend usage again after wake under the existing limits. Snoozing uses no conflict attempts and grants no permission.

Work already running, direct messages, independent schedules, safety withdrawals and explicitly requested wake alarms continue. Snooze cannot recall notifications already sent. You can stop running work separately.

### Suspended watches

Settling either thread pauses the watch. The assistant’s **Watching** count, session handoffs and thread tool results include active watches only. A watch of a thread on a linked desktop stays active when that thread settles. The original subscriptions, event choices and PR filters stay saved across restarts. An active parent can still receive a worker’s final result, stop, failure, merge or closure.

Reopening a thread, including by sending it a message, restores watches for future events. The first successful refresh of each linked PR establishes its new baseline. Changes while settled stay in the PR status without waking a thread. Use `unwatch_thread` to remove a subscription permanently, even while paused. Reopening never restores a paid PR assignment.

### Delegate follow-up to the implementer

Assistant and project parents normally watch `finished`, `failed`, `stopped`, `needs-input` and `pr`. After verifying the first handoff and any existing problems, call `watch_thread` with those events and `followPr` set to the linked `owner/repo#number`. This separately enables paid turns for your own implementing child. When you ask a thread to follow another thread's worker, it adds `userRequested` and takes over that worker's follow-up. In the same way, `complete_worker` with `userRequested` completes a finished worker that another thread delegated. Both replies say what the request overrode. **Tell threads about PR problems** applies to standalone threads.

One assignment follows one open PR. Settled failures and new review feedback can resume the idle child up to three times by default. Set `maxTurns` on a new assignment to choose a different paid turn budget. Refreshing the watch preserves the remaining budget. If the worker is busy, the request waits for it to finish. Set `continueOnPass` for a single continuation when a step depends on passing checks. A later refresh rechecks changes held while busy. A further actionable change after the limit or a wait blocked for 30 minutes at refresh prompts the parent to investigate. The wait stops while GitHub can’t be reached. Status stays on the PR and `get_thread` shows the remaining budget in `prFollowUp`.

Only an automatic turn replying exactly `PR_FOLLOWING` skips routine completion news to its parent. Report blockers, decisions, changed permissions, tested revisions, required reviews and verified completion normally. To get details for one PR, include `verbosePr` with its full ref and choose `pr-ci` and/or `pr-review`.

Replace the watch without `followPr` or unwatch to cancel future turns. Interrupt running work and communicate holds immediately. Instructions to either thread, a stop, or a permission change also end delegation. Requesting private changes cancels the owner’s automatic follow-up for that PR. Explicit watches and eligible follow-up assignments survive restart with their remaining budget. At the limit, the coordinator can take over or renew the assignment.
