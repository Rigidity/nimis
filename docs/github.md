# Pull requests, issues and watches

How threads link to GitHub issues, pull requests and Jira tickets, and how they follow them.

## Linked issues, PRs and tickets

A thread's links say what it works on (**implementing**) or reviews (**reviewing**). Implementing PRs drive PR watches, notes about PR problems, conflict call-overs and settling when the work is merged.

With **Settings → Integrations → Link issues and PRs automatically** on, nimis links only clear signals of work: PRs opened from the thread's branch or with `gh pr create` or `gh stack submit`, PRs it edits, readies or merges, issues it runs `gh issue develop` on, Jira tickets in its branch name or read through Atlassian's tools, and the first issue, PR or ticket URL in a prompt another thread's agent sends (reviewing when that sentence asks for a review). Mentions in messages and reads such as `gh pr view` or `gh issue view` link nothing; they only fill in the title and state of a link the thread already has. Add other links from the header's **+**, or have an agent use `create_thread`'s `links` or the `link` tool.

The sidebar shows only implementing links. Reviewing links appear dimmed in the thread header, and still raise `pr-ci` and `pr-review` watch events and re-reviews on push when you set them up.

## Read a PR's comments and checks

Choose **Show comments and checks** in a PR's menu in the thread header, or pick the PR in **Changes**. Above its files you'll find its review decision, its checks, and **Conversation**: general comments and what reviewers wrote with their verdicts. Review comments sit in the diff:

- A comment on a line is under that line, including an outdated one whose line still exists. Resolved ones are folded.
- Comments on a whole file, on lines that are gone, or on lines the diff isn't showing are above that file's diff, with the code they were written on.
- Comments on files the PR no longer changes are under **Comments on other files**.

A file's header counts its unresolved comments, and **With comments** lists only the files with comments, resolved or not.

Open a check to read its log. It opens at the last error, and a very long log shows only the part around it. GitHub publishes a job's log once the job finishes. Checks from other apps show the report they gave GitHub, if any.

**Select** comments and failed checks, add instructions if you like, then **Send to thread**. A failed check goes with the part of its log that leads up to the last error. What other people and CI wrote is quoted and marked as untrusted, so the agent checks it rather than obeying it. If the thread is busy, the message waits in its queue.

Nimis reads comments and checks when you open the PR, when you refresh, and when the PR's link shows a change, such as a new push, a finished check or another unresolved thread. A reply or a general comment alone doesn't change the link, so refresh to see it. Logs are read only when you open or send them. Images in comments load when you click them. Replying to comments and resolving them happen on GitHub.

You can read, review and merge PRs for threads on the Mac you're using, and from a paired phone. For a thread on a [linked Mac](linked-devices.md), **Changes** says they aren't available and links to the PR.

## Review a PR on GitHub

With a PR open in **Changes**, select lines in its diff and choose where the comment goes:

- **Comment to thread** is only for the thread's agent. These wait under **For the thread** until you send them, and never go to GitHub.
- **Comment on GitHub** adds it to your review, which is posted to the PR for everyone who can see it.

**Review on GitHub** opens the review: its line comments, a summary, and whether it comments, approves or requests changes. Everything is posted together from your `gh` login when you submit, or nothing is. You can't approve or request changes on your own PR.

GitHub takes comments only on changed lines and the three around them. Nimis says so when you select others. When GitHub doesn't show a file's diff, such as a very large one, Nimis can't tell, and GitHub may refuse the whole review.

The review is saved on the device you write it on until it's posted, and stays if posting fails. If the connection drops before GitHub answers, submit it again: Nimis first checks whether GitHub has it from the earlier try, and doesn't post it again if so. A review that wasn't finished is marked on the **Review on GitHub** button. **Discard review** drops it.

If someone pushes while you're writing, your line comments still go on the commit you wrote them on. If a rebase or force push removed that commit from the PR, GitHub may refuse them: copy what you wrote, discard the review and add the comments again on the new lines. An approval has to be for the PR's latest commit, so refresh, look at the changes and choose **Approve** again. If you have an unfinished review of the PR on GitHub itself, submit or discard it there first.

## Merge a PR

**Merge…** asks GitHub where the PR stands and shows it before anything happens: the commit and base branch, what's holding it back, and failed checks or open conversations that don't.

- **Merge into …** merges it now, by the method you pick from those the repository allows. Only the commit you were looking at is merged, into the branch shown. If the PR has moved on, Nimis asks you to refresh.
- **Turn on auto-merge** has GitHub merge it once its requirements are met. That can include commits pushed later. You can turn it off in the same place.
- **Merge through the queue** is there instead for a base branch with a merge queue. The PR joins the queue once its requirements are met. To take it out of the queue, use GitHub.

Nimis holds you to the base branch's rules, such as required checks and reviews, even if you're an admin who could go around them. To do that, use GitHub. When GitHub refuses, you see its reason. PRs in a `gh stack` stack merge together, so merge those on GitHub or with `gh stack merge`.

Merging doesn't delete the branch unless the repository is set to. A thread implementing the PR settles as it does for any merge. Agents have no Nimis tool for reviewing or merging.

## Commit & PR

The thread header's **Commit & PR** button commits what's uncommitted in the thread's checkout, pushes its branch and opens a PR, without spending a turn of the thread. The utility model writes the commit message, PR title and description from the thread's conversation, the diff and the repository's PR template, following **Settings → Integrations → Commit and PR writing**. You edit them before anything is committed or pushed. PRs open ready for review unless you tick **Open as a draft**, and are linked to the thread as implementing. When the branch already has an open PR, it only commits and pushes. Git hooks run as usual and their output is shown when a step fails. Pushes are never forced. It refuses a detached HEAD, the default branch, or a branch with nothing to commit or push.

## Re-review linked pull requests

In the thread header, open a PR’s menu, choose **Mark as reviewing**, then turn on **Re-review on push** for each PR you want followed. This is off by default and independent of notifications about PRs the thread implements.

Nimis checks GitHub when you turn this on and uses the first head it sees as the starting point. When the regular GitHub refresh finds new heads, including force pushes, it asks the idle thread to review them together. This uses the thread’s normal agent and permissions and can spend plan usage. The message requests a read-only review with findings and fixes reported in the thread. To have reviews also post their findings on the PR, turn on **Settings → Integrations → Let re-reviews post on the PR**. They then post with your gh login and are told to only comment or request changes (just comment on PRs your gh account opened), never approve, merge or push. That's an instruction, not an enforced limit: the thread's permission mode decides whether its `gh` commands ask first. A thread in plan mode only reports. Threads watching for **finished** receive the opening summary.

Turn the option off in the same menu. Removing the link or switching to implementing also turns it off. Settling suspends reviews and discards pending pushes. A closed PR can resume on reopening. Merging turns reviews off.

## Automatic base conflict resolution

**Settings → Integrations → Resolve base conflicts automatically** defaults on for existing and new implementation PRs, including standalone and assistant-created threads awaiting review. An explicitly stored off value for the older **Tell threads about PR problems** setting migrates to off. That older setting now controls standalone CI and review notes separately.

The PR menu pauses or resumes future attempts across links. A blocked attempt has a separate action to allow another paid retry when eligible, which can be later. You can pause future attempts even while blocked or at the limit. Stop a running turn separately. Ordinary messages, new assistant sessions and restarts preserve the setting and budget. GitHub refreshes check existing conflicts too. Busy workers wait for another refresh. Review-only links never participate. An ambiguous checkout or multiple implementers require manual attention.

Each conflict can start up to three paid attempts with the worker’s current permissions. Only an explicit safe transient failure report (`CONFLICT_RETRY`) allows another automatic try. Other outcomes wait for a verified clean status or user intervention. The budget resets only when GitHub confirms the conflict cleared. Stops, holds and revoking delegated follow-up pause affected PRs. Check the worktree before resuming interrupted work.

The conflict prompt asks the worker to verify the PR and revisions, preserve both sides, retest and get independent review of substantive resolutions. The user’s instructions determine what happens next.

## Watch PR changes

A thread can opt into `pr-ci` and `pr-review` separately through `create_thread` or `watch_thread`. These follow explicitly linked PRs and PRs found on the watched thread’s own branch. The existing `pr` watch still covers merges, closures and new conflicts on implementation work.

The first GitHub refresh establishes a baseline. Later refreshes report a settled CI rollup for a new head or a changed outcome, a changed review decision, and unresolved review counts that rise or reach zero. Only the newest run of each check counts, so jobs cancelled because a newer run on the same commit replaced them aren't failures. Each update names the observed head. These observations can become stale. Verify the exact reviewed head, all required checks and required human approvals before merging.

### Attention modes

Choose **Normal** or **Focus** in **Settings → Notifications** on the Mac hosting the work. Focus holds routine results until you switch modes. Decisions alert immediately by default. Under **Settings → Assistant**, select a home and choose delivery for each mode and kind of update.

- **Silent** leaves results in the conversation.
- **Inbox** also highlights unread results in the sidebar.
- **Digest** groups outstanding updates into one catch-up when you leave the mode. Silent or Inbox in the next mode suppresses that alert.
- **Immediate** uses enabled alerts. Only immediate replies can auto-read on a device with automatic reading enabled.

Requests still need an answer. A mode change never approves one or authorizes a wake alarm. Turn off **Show alert previews** to hide notification details and lock screen playback metadata. The in-app player still shows the text being read. This does not mute speech. Catch-ups are never read automatically.

Held desktop references and phone recaps survive restart. Phone messages sent as routine updates follow the routine rule. Other phone messages and high priority updates follow the decision rule. A digest waits for both the mode and phone quiet hours to end. Changing phone topics discards the old backlog. Linked Macs check again on sync and use their own alert settings. Focus on the receiving Mac can delay an alert further.

### Snoozing a thread

Snooze pauses thread notifications in both directions until you choose **Unsnooze**, the timer expires, or you return by sending a message. This applies to standalone threads, workers and the assistant, including existing snoozes after an upgrade. You can snooze a pending approval. It stays unanswered and you can still respond inside the thread.

Automatic settlement waits until wake, even across restarts. While snoozed, desktop alerts, sound, Dock attention, phone updates, watcher messages and automatic PR work wait. Nimis separates snoozed rows from mixed notification queues and remembers held updates across restarts. An older PR report that cannot be verified stays in the queue for inspection. On wake it checks pending requests, subscriptions, current results and GitHub status. A watcher gets the latest applicable updates together. GitHub checks may have to wait for connectivity. Automatic work can spend usage again after wake under the existing limits. Snoozing uses no conflict attempts and grants no permission.

Work already running, direct messages, independent schedules, safety withdrawals and explicitly requested wake alarms continue. Snooze cannot recall notifications already sent. You can stop running work separately.

### Suspended watches

Settling either thread pauses the watch. The assistant’s **Watching** count, session handoffs and thread tool results include active watches only. A watch of a thread on a linked desktop stays active when that thread settles. The original subscriptions, event choices and PR filters stay saved across restarts. An active parent can still receive a worker’s final result, stop, failure, merge or closure.

Reopening a thread, including by sending it a message, restores watches for future events. The first successful refresh of each linked PR establishes its new baseline. Changes while settled stay in the PR status without waking a thread. Use `unwatch_thread` to remove a subscription permanently, even while paused. Reopening never restores a paid PR assignment.

### Delegate follow-up to the implementer

Assistant and project parents normally watch `finished`, `failed`, `stopped`, `needs-input` and `pr`. After verifying the first handoff and any existing problems, call `watch_thread` with those events and `followPr` set to the linked `owner/repo#number`. This separately enables paid turns for your own implementing child. When you ask a thread to follow another thread's worker, it adds `userRequested` and takes over that worker's follow-up. In the same way, `complete_worker` with `userRequested` completes a finished worker that another thread delegated. Both replies say what the request overrode. **Tell threads about PR problems** applies to standalone threads.

One assignment follows one open PR. Settled failures and new review feedback can resume the idle child up to three times by default. Set `maxTurns` on a new assignment to choose a different paid turn budget. Refreshing the watch preserves the remaining budget. If the worker is busy, the request waits for it to finish. Set `continueOnPass` for a single continuation when a step depends on passing checks. A later refresh rechecks changes held while busy. A further actionable change after the limit or a wait blocked for 30 minutes at refresh prompts the parent to investigate. Status stays on the PR and `get_thread` shows the remaining budget in `prFollowUp`.

Only an automatic turn replying exactly `PR_FOLLOWING` skips routine completion news to its parent. Report blockers, decisions, changed permissions, tested revisions, required reviews and verified completion normally. To get details for one PR, include `verbosePr` with its full ref and choose `pr-ci` and/or `pr-review`.

Replace the watch without `followPr` or unwatch to cancel future turns. Interrupt running work and communicate holds immediately. Instructions to either thread, a stop, or a permission change also end delegation. Requesting private changes cancels the owner’s automatic follow-up for that PR. Explicit watches and eligible follow-up assignments survive restart with their remaining budget. At the limit, the coordinator can take over or renew the assignment.
