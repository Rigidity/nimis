# The dashboard

The dashboard is the page Nimis opens on, on a Mac, on Linux and on a paired phone. It lists what needs you across every project, so you don't have to look through the sidebar or ask the assistant. Nimis works it out from your threads and what GitHub last said about their pull requests. Agents add what Nimis can't know: which pull requests are ready, questions, choices they made for now, results and suggestions.

To get back to it from anywhere, use the **Dashboard** row at the top of the sidebar, ⌘D (Ctrl+D on Linux) or **Dashboard** in the command palette. On a phone, the back button of a thread you opened from the dashboard returns to it. Reloading a window that has a thread open stays on that thread.

## What it lists

| Part | What's in it |
| --- | --- |
| **Waiting for you** | Threads stopped until you act: an agent's question, a permission or safety check, or a failure you haven't seen, a pull request that still conflicts after Nimis tried three times included. The longest wait comes first. Then [questions whose threads carry on](conversations.md#questions-that-dont-stop-the-thread) with other work, those whose thread has nothing else to do first, and answers with no active thread to deliver them to |
| **Decided for now** | Choices agents made so they could carry on. First those that are about to get harder to change, then those that already are, then the newest |
| **Ready to look at** | Pull requests an agent marked ready for you, finished work you haven't read that has none or whose agent said nothing about it, and results agents put there. A pull request's line only says what's unusual, such as "no checks" or "review required", and how long ago it was marked ready |
| **Stuck** | Paused or failed requests, undelivered answers with an active thread and other unfinished work, the longest wait first: a thread that failed, or was stopped before it finished, and an open pull request that needs more work, with why. Say "fix it" or "continue" to set its agent to work |
| **Not ready yet** | Stacks with nothing ready that are waiting or being worked on, in merge order with each reason. Also pull requests left out of a request about the rest of their stack, unless one needs work that nobody is doing, and marked ones held back while their agent waits for your answer |
| **Things to try** | Playtests, demos, audio samples and other hands-on results. Related options in a project appear together, combined sessions first |
| **Saved for later** | Results you set aside. Expand to review or restore them |
| **Suggested next** | Up to five ideas for more work from agents, newest first. Nothing starts until you say so |
| **In progress** | What agents are working on, and single pull requests that only wait for their checks, GitHub or a lower one |
| **Done** | What merged or was settled since you last looked |
| **Answered questions** | What you answered since you last looked, and what an agent closed because you answered in the chat or it no longer matters. You can change an answer or undo that here |

The number on the button and the sidebar row counts **Waiting for you** and choices under **Decided for now** that are about to get harder to change. Under **Questions from** another computer, it counts all open questions and only the choices about to get harder to change. Finished work isn't in it, but keeps its dot in the sidebar until you read it.

Changes you requested stay in In progress while the thread runs, including background commands and resumed work. Once it finishes, any change it hasn’t confirmed moves to Stuck.

Failed dashboard requests go straight to Stuck. Other failures are in Waiting for you until you reply or open the thread, and then in Stuck. One that was stopped, or cut off as Nimis quit, is in Stuck right away. While a thread that coordinates it is working, it's in In progress instead, since that one can still see to it.

For a coordinator, only work on a report about that thread counts. Other work leaves the thread in Stuck.

Agents are told to finish what they're assigned or ask for what they need before they stop, and to keep their last message short.

A finished thread you've read, with nothing left to do, is only in the sidebar.

If the page can't check how threads ended, it says so, and threads that just finished stay in In progress until it can.

A thread that asked you something and then ended its turn isn't finished. It's listed only as its question, until you answer. If its pull request is marked ready, it's still in Ready to look at. One that's held back, or a stack that waits, is in Not ready yet.

A part with nothing in it isn't shown. A long one lists its first ten items, with **Show more** at the end for the rest. **Waiting for you** and **Decided for now** always list everything. **In progress** goes by project.

**A pull request is ready** only once an agent marks it ready, with a note on what it changes, what was tested and what to look at closely. Green on GitHub isn't enough: GitHub calls a pull request mergeable even when it only merges into another open one. Opening the row shows the pull request's own description, and the external link icon opens it on GitHub.

Even then, it's held back until it's open and not a draft, its checks passed, GitHub says it merges cleanly, and nobody is waiting on changes or unresolved comments. While GitHub works out conflicts again, as it does after each merge, its last answer counts. A marked pull request stays listed while its thread works on something else, fails or is stopped. A request you send about that review moves it out of Ready. That thread is then in In progress or Stuck too, or in Waiting for you if it needs you. An agent that goes back to work on one can say it isn't ready. Pull requests with others on top come first, then the oldest. One that's linked to several threads is listed once, for the thread doing the work.

**An agent can record its review before the checks finish.** It has to name the exact commit that was tested and independently reviewed. Nimis lists the pull request once GitHub shows that this commit's checks passed, with no new turn for the agent. After another push, the row says that it changed since its review, until an agent records a new one. Pull requests marked before Nimis asked for the commit stay marked. No checks is no pass: after ten minutes the row moves to Stuck, unless the agent says that it checked that the repository has no CI. Nimis can't see a required check that never reported, so the agent checks again before it merges. A commit with more than 100 check suites always counts as still running. Passing checks never lift what an agent said is missing.

**Stacked pull requests** count as one expandable review, even if different threads own the work. Like any review, opening one closes whatever else was open. The agent that marks them ready names the stack. Until one has, it's called by its size, like "Stack of 3". A pull request whose lower one no thread here works on is listed by itself. Blocked members stay in the group, with reasons. The closed row gives a reason, first one that needs work, and says whose agent is working or has a question. One shared with a linked computer only counts what's blocked until you open it.

When none is ready, the whole stack is in Not ready yet, or in Stuck if it needs work and nobody is on any of it. If an agent failed, that counts as nobody only once you've seen the failure. A stack no agent has marked is in Not ready yet only while all it does is wait, or its agent waits for you. Otherwise it's listed with its thread.

One that's stacked on another is ready only when every pull request below it is ready too. They're listed in merge order, from the bottom up. One names what it merges after only if that isn't the one right above it. If one below isn't ready, or no visible open thread on this computer or a linked computer works on it, those on top wait too, each naming the one directly below it. If the thread of one below is snoozed, that one isn't listed, but still counts. A pull request that merges into some other branch than the repository's default one says so.

When checks finish passing on an implementing PR with no readiness decision (a recorded review counts as one), Nimis asks the agent to check the review and use `mark_ready` or explain what remains. It asks once per commit, using an existing coordinator's CI report when possible. Otherwise it waits at least a minute and checks again. It can reach an agent mid-turn when another PR is linked, or start a paid turn on an idle thread. When a linked coordinator watches both completion and PR events, the request can go straight to that coordinator. A queued paired report never carries an old request. It respects pauses, stops, usage limits and dismissals. A reminder never marks a PR ready. A branch match, a confirmed creation receipt, or a link made by the user or the worker itself can establish ownership. A mention alone cannot.

Open a pull request to read its GitHub description, with everything you can do about the pull request below it. What its agent says it changed, tested and wants looked at closely shows only when there’s no description, or it can’t be loaded. The agent’s last message shows only if it answers what you said here, or its turn failed. Opening a review still marks its thread as read. On phones and in narrow windows, expand a pull request or stack in Ready to look at, Not ready yet or Stuck to see **Open thread** and the thread name at the top. Expand an individual pull request in a stack to open its own thread. **Ship** stays on the closed row when the review is ready. Descriptions load on demand, and reopening one checks it again. Nimis renders Markdown and HTTPS links. Only pinned images in the same GitHub repository and GitHub attachments can load inline, subject to your remote image setting. Nimis never signs in to load them. Private or unavailable images may need GitHub.

**Conflicts between ready pull requests.** When you open **Ship**, the preview names other ready pull requests that would need conflicts fixed if this one merges first. For a stack, it shows conflicts between the bottom pull request and ready pull requests outside the stack. This note never holds up shipping. Reopen the preview to see later results. A conflict with a pull request’s own base branch still blocks it and appears on its row.

Nimis compares pairs of heads with Git’s built-in merge rules in the background, using commits already on this computer. Both must point to the same base branch and revision in the same project. Nimis skips forks, checks at most 24 new pairs at a time and tries failed ones again later. A new head or base invalidates the result. A pull request with no note may not have been checked yet, and even without a conflict the combined code can still break.

These actions cover this computer’s dashboard and its paired phones. They don’t compare work across linked computers.

When a thread row represents a pull request, the pull request title comes first, with the thread name below if it differs. Other pull requests on the same row show their titles beside their numbers. Until the first title loads, the thread name stands in.

**If an agent finishes without saying whether its pull request is ready**, look for the unread reply in Ready to look at, or in Not ready yet if its whole stack only waits. A missing ready note or checks still running won't hide fresh work. Once you close the report, a pull request that only lacks a ready note moves to Stuck.

If nobody is working on a draft, a conflict, failing checks, requested changes or unresolved comments, the reply is in Stuck from the start. Look for “not read yet” and expand the thread or stack to read it. One blocked pull request puts the whole report there. Separately ready pull requests stay available for review. While a coordinator handles a pull request update, only that pull request counts as being worked on. A report about the worker’s whole turn covers all its pull requests.

Other open pull requests are in Stuck, Not ready yet or In progress with the reason, such as "checks failed", "not marked ready" or, when GitHub shows nothing wrong, what the agent says is missing. To take one out of Ready to look at, tell its agent what's missing. A note goes when its pull request merges or closes.

**A thread that another thread coordinates** isn't otherwise in Ready to look at when it finishes, because its coordinator hears about it and reports to you. It's there after all if you wrote to it yourself, or if the coordinator can't hear about it now: it's snoozed, turned off, over the usage stop or has a paused queue.

Snoozed threads aren't listed. An assistant is in In progress only while it's working or needs approval, and in Stuck if it failed, was stopped before it finished or has a pull request of its own that needs more work. Its replies aren't listed, unless it left such a pull request without a word, but the results it shares are. Done leaves out threads that cleanup has deleted. A form from a Codex MCP server isn't in Waiting for you: its thread is in In progress as needing approval.

## Things to try

Pick a session or an individual option. **How to play**, **How to listen** and **Preview** show instructions and next steps. A time appears only when the agent supplies one, such as a clip length or a timed exercise. Select a thumbnail to enlarge a screenshot from the thread. Opening details or an image starts nothing. A message button sends its exact words to that option’s thread, which can start work. The other options stay available.

**Save for later** (**Save** on a phone) moves just that result out of the counts and into **Saved for later**. It stays there across restarts and updates to the same result. **Restore** returns it to its section. Saving sends nothing and leaves separate questions, unread replies and approvals alone.

Older results and ordinary reports shared as results stay in **Ready to look at**. Open one to save it or choose **Move to Things to try**. You can move it back to Ready. Nimis never categorizes a result by its title.

These controls work on this computer and its paired phones. They don’t organize another computer’s dashboard.

## What you can do there

Each row shows the item and a few details. Select the row for the rest. For threads on this computer, **Open** takes you to the thread. On narrow screens, pull requests and stacks have **Open thread** inside the expanded row. A question is its line's title. When an agent asks several at once, the title is its own labels for them, such as "Format and Columns". A permission's title is what the agent says the command is for, or the file or tool it would use. That's the agent's own wording, so check the full request before you allow it.

- **Answer a question.** The first one is open. Answering it opens the next. For threads on this computer, the dashboard and chat share a draft.
- **Keep or change a choice made for now.** One is open at a time.
- **Review a permission or safety check.** Opening it shows the same full request and controls as the thread: a command or an edit as itself, and anything else by name and value, with nothing left out. Allow it or deny it, with a reason where supported. If several wait, open each separately. Only the first answer to that exact request counts. If a command or patch is missing, you can only deny it. Proposals still use their own review forms. A paired phone can cancel a browser profile change, but only the computer running Nimis can approve it.
- **Reply to a report.** Opening it marks it read. Send a follow-up, or say to settle the thread if you're done. The report stays listed until you close it or the thread starts work again.
- **Choose a next step on a result.** The agent supplies one to four short messages. Tap one to send that choice back to the same thread, or write your own reply. Sending puts the result away. Older results still take a written reply. **Put away** drops a result without starting the agent. Agents should keep reports with no next step in chat.
- **Retry or continue.** In Stuck, say what to do, such as "fix it" or "continue". On a failed, stopped or interrupted thread, or a conflict left to you after three attempts, say "retry" or what to do instead. The agent is told which error or conflict you mean. When the AI provider caused the error, the row says what it means, with the error itself below. This starts a follow-up in the same conversation. It keeps explicit PR pauses and retry limits. Like other direct messages, it can [lift a temporary pause after Stop](github.md#automatic-base-conflict-resolution) for this thread and its workers, which can start paid work.
- **Start suggested work.** Open a suggestion to read the message its thread would get. **Start thread** opens a new thread in that project with the project's defaults. If the suggestion changes while open, it closes. Reopen it to review the latest wording before starting. To change it first or ask about it, write a reply, which goes to the thread that suggested it. The suggestion stays until you start it, put it away or the agent changes it. **Put away** drops it, and Nimis refuses the same one again.
- **Reply about a pull request or a stack.** Open it and say anything. See [below](#replying-from-the-dashboard).

### Replying from the dashboard

Each local review has one text field. Ask a question, request a change or say to ship it, and press Enter. There's nothing to confirm. A stack on this computer has one field for all of it, and tells the agent which pull request you have open. For stacks with [linked PRs](#linked-computers), reply to each worker separately.

It's sent to the thread as your own message, with a quote of what it's about: the pull request and its commit, the result, the suggestion or the report. It may start paid work. A reply about a pull request [joins the thread's current turn](conversations.md#writing-while-an-agent-works) when it can. If the thread is busy and it can't join, it waits in the queue, as replies about results and suggestions do. Either way, threads that watch this one hear how it went, as with any message. The agent works out what you want, and keeps the dashboard up to date. Its answer shows under that local pull request or stack. A request about a linked PR takes it out of Ready on the next refresh. Follow its progress on the worker’s computer or its paired phone, and read the answer in its thread. Sending from a result puts the result away, and can reopen a settled or snoozed thread. If it changed since you opened it, such as a new commit, the page says so and asks before it sends. A reply grants no tool permission.

**To ask the agent to merge**, choose **Ship** beside a ready pull request or stack on this computer. Check the titles and commits in the preview. For a stack, it shows how many PRs you’re asking to merge, numbers them in merge order and names the final destination branch. Send “Ship it” or “Ship the stack” to the agent. Cancel or press Escape to leave without sending. A change to the review closes the preview. The shortcut leaves anything you’ve typed in the reply field alone.

Ship is for the whole listed stack. If only some pull requests are blocked, the row says how many and waits for all of them. An open question or a lower PR missing from the list (for example, in a snoozed thread) also holds the shortcut. You can still open the review and write exactly what should happen.

For a GitHub stack, the agent merges the requested PRs with one atomic request. In a direct merge they all land together or none do. The list must start at the lowest unmerged PR and have no gaps. If another PR is required, the agent asks first. Each PR still needs its own tests, review, approvals and passing checks.

Right before merging, the agent checks on GitHub that the stack still holds exactly those PRs at their tested commits, and stops if anything changed or is unclear. GitHub’s [async merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously) can pin only the top requested PR’s commit, so a push to a lower PR in the moment after that check could still be merged. The agent goes ahead with the single request anyway. To rule that out, hold off pushes to the stack while it ships.

The agent merges PRs separately only if GitHub can’t merge them as a stack, such as PRs that depend on each other but aren’t in a GitHub stack, and only if your instructions allow it. It explains why first. It never splits a failed or uncertain attempt. GitHub’s merge queue can land PRs separately, so the agent checks each result and follows the combined checks. If you need all or nothing, say so and it won’t use a queue.

When you send a request, expand **In progress** to follow it. A stack moves as one row. A Ship request stays with the pull requests you listed, even if their commits change. One added to the stack since is listed by itself, as not in your request. It gets **Ship** once that request is over. What you say in its row goes to its own agent, as a separate request. Opening or cancelling the preview leaves the review in place. The status shows whether your message is being sent, queued or being worked on, and for Ship how long ago you asked. “Delivered to the agent” means that its thread has your Ship request, not that it's merging. Approvals and questions still appear in **Waiting for you**. Use **Open** to see the receiving thread, even if another worker takes over the review.

The computer and its paired phones follow the same request through a reload or restart. This also applies to written replies, next steps on results and answers waiting for an agent. When work ends, a review that needs you again returns to Ready. Merged PRs leave the list and appear under Done.

Look in **Stuck** for a paused queue, a failed or stopped request, or a Ship request that finished without a confirmed merge. Open the thread to check the result, resume the queue or ask the agent to try again. An unconfirmed Ship returns to Stuck if the same review comes back after settling, unlinking or switching roles. While the merge is unconfirmed, a new commit, a change to the base or a fresh ready note won’t bring back **Ship**. The row records what you asked for. It doesn’t restart the agent or override a later cancellation or limit. If work stopped, open the original thread and say which PRs to continue with. For an unread request, check any later instructions before choosing **Send again**. If delivery is uncertain, check the thread before asking again.

**You can also type “Ship it” in the reply field.** Nimis doesn't merge anything itself. The agent checks each pull request on GitHub and merges only when you ask. Your request still counts after a rebase, conflict resolution or fix within its scope, once the new commit is reviewed and tested. To allow only the commit you saw, say so. New scope or another pull request needs your go-ahead. It also hears if a pull request is marked not ready or has a question that's still open, and doesn't merge that one unless you address it. If one should wait for a separate pull request, say that too. An agent can't rewrite a reply that waits in a thread's queue, though it can remove or move one if you ask it to. These are instructions to an agent, so use [branch protection on GitHub](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) for what must never be merged unchecked.

**To take something back**, say so. About a pull request, it joins the current turn when it can. If what you said before still waits in the thread's queue, such as "Ship it", the agent gets it together with everything you've said in that thread since, and is told to go by the last. That includes a message you edit in the queue. The agent may already have acted, so if it can't wait, stop the turn in the thread.

**To hold work, reply only "stop" or "do not push".** For stacks with linked PRs, tell each worker separately. On a local stack, Nimis then stops having any of its threads [resolve conflicts](github.md#automatic-base-conflict-resolution), though only the bottom one gets your message. After "stop", telling the stack to go ahead lifts that. After "do not push", resume each pull request yourself.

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

A running thread hears about a change with the next message it gets, unless that's a slash command.

## The morning recap

If you use [phone notifications](github.md#alerts) with quiet hours, one line arrives when they end, such as "3 questions waiting, 1 thread waiting for permission, 2 choices about to get harder to change". It leads the recap of held messages if there are any. Nothing is sent when nothing waits. Nimis skips it if it couldn't be sent within four hours, such as when the computer was asleep or offline.

## Linked computers

When you or an agent start work on another [linked computer](linked-devices.md), its question setting applies. Work you start uses **Threads you start**. Work an agent or schedule starts uses **Assistant, agents and schedules**. Threads already set to stop and ask keep that setting.

On current versions with control access, open dashboard questions and choices made for now appear on both computers and their paired phones. **Questions from** names the computer running the thread. Answer there or on the computer that started it. On the initiating computer, these rows have their own drafts and no **Open** button. The row disappears when the computer running the thread accepts an answer from either dashboard. The computer running the thread accepts the first answer to the current wording. You can also ask something back in the same reply field. To change a previous answer, use the computer running the thread. Only an explicit answer counts.

While disconnected, use the dashboard on the computer running the work. The other list refreshes when the connection returns. If sending fails, check there before trying again.

Hiding a thread removes its questions from the other computer on the next refresh. The computer running the thread rejects replies from there as soon as you hide it. Answer outstanding questions where the thread runs. New questions in that hidden thread use chat until you show it again. Hiding or deleting a thread leaves other threads’ questions available. Text in a visible question can still mention private work. Changing a choice from a linked computer won’t notify hidden threads that depend on it. A question passed from a worker to its lead stays on the computer running the work.

Older links use questions in chat for delegated work.

**Ready to look at** includes ready PRs from online [linked computers](linked-devices.md), each with its computer and full PR number. A review recorded there while checks run counts once they pass. What isn't ready there, and why, stays on that computer's dashboard. Update Nimis on both computers. A paired phone sees the same list as its computer. When a computer is offline, stops sharing threads or runs an older version, the heading says which list is missing. It comes back after a fresh check.

A linked row shows the agent’s note when available. Its external link opens the full description on GitHub. On a computer, **Open** goes to the worker. With control, you can also reply in the row. The **Ship** shortcut is unavailable for linked PRs and stacks containing them because the dashboard cannot verify all their commits and open questions. Stacks with linked PRs still count as one review. Open a member to reply about that PR alone, on its own computer. A paired phone can read the row and open GitHub. Send replies from a computer.

On a linked row with control, **Take off this list** asks you to confirm the PR and computer before dismissing its note. On view-only links, dismiss it on the owning computer. On a local row, you can undo dismissal. If only your computer can see a stack’s base, the row explains why the owner can’t confirm dismissal. If the note changed in the meantime, check the latest version. A merge, close, new blocker, dismissal or agent marking it no longer ready removes the row on the next refresh. There is no copy to maintain. When the computer has hidden threads, the note text stays there. If two computers already have separate marks for the same PR, Nimis prefers the worker over an assistant and breaks ties by thread ID. With one-way sharing, the computer that can see both follows the other computer’s decision. Remove old duplicate links once you see the worker’s mark. A duplicate stays out of view during a disconnect while its local note is unchanged.

Results and suggestions stay on the computer you're using. Under the heading is how many threads on other computers need you, unread ones included. The sidebar lists them.
