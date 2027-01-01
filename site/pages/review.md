# Review and finish work

For GitHub features, install [GitHub CLI](https://cli.github.com/) and run `gh auth status` in your terminal. Sign in with `gh auth login` if needed. Confirm you have access to the repository.

## Open a pull request

Ask the thread to push its branch and open a pull request when you’re ready to share the work. Nimis can pick up the link from the agent’s GitHub activity. If it’s missing, ask the agent to link the PR as the one it’s implementing.

Automatic conflict fixes are on by default and can use your plan or incur charges. Review **Settings → Pull requests → PR problems** or pause future attempts in the PR menu.

## Find what’s ready

- **In progress** shows ongoing work, including PRs waiting for checks.
- **Waiting for you** includes questions, approvals and new failures. If a fix stalls, check **Stuck** and reply with what to do next.
- **Not ready yet** shows stacks that are being worked on or wait for checks, an answer or a lower PR, with the reason for each PR in merge order. PRs left out of a Ship request are there too, or in Stuck if one needs work that nobody is doing.
- **Ready to look at** includes finished reports as well as pull requests. A green check alone won’t list a PR. The agent needs to mark it ready after independent review, with a summary and test results. It can do that while checks run. The PR is then listed once the checks pass on the commit it reviewed, and not after another push. Conflicts and unresolved reviews can hold it back.

If checks pass before anyone records a decision, Nimis can prompt the agent once per commit. This can start a paid turn on an idle thread.

Update both [linked computers](devices.md). With control, the dashboard combines visible work from each computer, including blocked reviews, on desktop and paired phones. Expand a PR for its description or open its worker. Use **Take off this list** to dismiss a note and **Undo** to restore it. A stack has one reply field. **Ship** shows each computer, repository, PR number and commit in merge order. Check the destination before sending. The bottom worker receives one request. Follow it in **In progress** or **Stuck**. If a computer goes offline, check there before retrying.

Open the PR row and check the diff, review feedback and checks on GitHub. To request a change, reply on the dashboard. For example, “Cover a failed payment followed by a retry.” Review the new commit before merging.

On a phone, tap a GitHub PR link to open it in the GitHub app if your device allows it. If it opens on the web, use Back or close the browser sheet to return to Nimis. Nimis requests a separate tab while you have unsaved work, such as a review comment, a dashboard reply, an attachment or a pending send. This works for PRs from linked computers too.

## Choose something to try

On the dashboard, open **Things to try** to compare demos, playtests and samples. Choose a combined session or an individual option. A time appears when the duration is known. Opening a preview shows instructions without starting work. Choosing a message or sending a reply puts that result away and can start a thread turn.

Open a local HTML link in a dashboard result or chat to preview a static page. Select an image to enlarge it, or choose **Show source** to read the code. Nimis shows PNG, JPEG, GIF and WebP images up to 8 MB each from relative paths in the same folder or its subfolders. Scripts, external resources and links to other pages are disabled. Files over 64 KiB open as source only. In a linked computer's thread, the page and its images come from that computer.

Use **Save for later** (**Save** on a phone) to remove one result from the count. Expand **Saved for later** and choose **Restore** to bring it back. Older results stay in **Ready to look at** until you save them or choose **Move to Things to try**.

## Finish the thread

Merge on GitHub or explicitly ask the agent to merge. **Ship** previews what you’ll ask the agent to merge. Check every PR listed before sending, especially for a stack. Your request still covers rebases and fixes within its scope, after fresh checks and any needed review. To allow only the commit shown, reply with that limit instead.

For a GitHub stack, the agent merges the requested PRs together in one operation. Include every PR from the bottom through the last one you want. The agent checks each one right before merging and stops if the stack changed. GitHub can pin only the last PR’s commit during the merge, so avoid pushing to the stack while it ships. PRs merge separately only if GitHub can’t merge them as a stack and your instructions allow it. GitHub’s merge queue can still land PRs separately. The agent checks each result before reporting the stack merged.

If the agent ends a turn to wait for checks, look in **Stuck** for **Merge unconfirmed**. You don’t need to send **Ship** again after a rebase or a new ready note. Open the original thread to check progress, cancel or ask the agent to continue if it stopped. PRs added to the stack later need a separate request.

When checks fail, watch updates report the failures and leave out cancelled jobs. If a newer push replaces a cancelled run on a watched PR, routine check watches follow the new commit without waking the agent. On the same commit, a later successful workflow can replace a cancelled matrix job even if GitHub cancelled it before naming each variant. You still hear about remaining cancellations on the current commit, when the replacement is uncertain, or when you ask to track a specific commit. This also works on linked desktops. Open the run in GitHub for the full job history.

Choose **Settle** to move a thread out of the active list. Nimis normally settles a thread after its PR merges. If the thread is watching checks, it can settle after the checks pass and it finishes reporting back.

An assistant can also confirm that a delegated investigation, local task or one-time review is complete. The reviewed PR can stay open. This works on linked computers too. To keep a thread active, turn off **Settle when PRs are done** in its menu, even for tasks without a PR. You can reopen a settled thread before cleanup.

By default, cleanup can delete eligible settled threads, their branches and worktrees after 72 hours, including ignored files. Save anything important first or change **Clean up settled threads** in Settings.
