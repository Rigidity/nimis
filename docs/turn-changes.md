# What each turn changed

**Changes** shows everything on a thread's branch. To see one turn's work, pick **Last turn** or an earlier turn in its list, or click the file count beside **Done** under a reply. Viewed marks and comments work as they do for the branch.

On the thread’s computer or a paired phone, expand a PNG, JPEG, GIF or WebP file to compare **Before** and **After**. Select either image to enlarge it. Choose **Zoom 2×** to inspect details and **Fit** to see the whole image again. Added and deleted images show just the version that exists. If only the name changed, you’ll see one image. Each image can be up to 5 MiB. SVG stays a text diff, and **Viewed** is available for text only. Linked desktops keep the text patch view.

For **Uncommitted**, the comparison runs from the last commit to the working copy, including staged edits. A selected turn compares its saved versions even if the file changed again.

## What counts

Nimis records the folder as a turn starts and as it ends, and shows the difference: committed, uncommitted and untracked files, but not ignored ones. **It can't tell who made a change.** Anything you, another thread or a merge changed in that folder while the turn ran is included. What you change between turns isn't.

Sometimes a turn has to be counted from an earlier point. The panel says so when that happens.

- **From the end of the turn before**, when that one left background work running, or when this one's start couldn't be recorded (in a thread's first turn, from the commit it started on).
- **From the start of the turn before**, when that one couldn't be recorded. If several in a row couldn't, from the start of the first.
- **From before Nimis closed**, when it closed during the turn and then resumed it.

If Nimis closes during a turn that isn't resumed, the turn's changes run up to when Nimis opened again.

Files over 10 MB aren't recorded. The panel names those that changed. A turn isn't recorded if the folder has more than 200 MB, or 20,000 files, of uncommitted work (ignored files don't count), if Git takes too long to read it, or if it's gone by the end. The turn's entry in the list says why. Folders that aren't Git repositories, assistants and turns from before this feature have nothing to show.

These recordings are also what [rolling back](conversations.md#rolling-back-to-an-earlier-turn) restores. A rollback has an entry of its own in the list, showing what it changed.

## Where it's kept

Each turn is a commit under `refs/nimis/checkpoints/<thread>/` in the project's repository. Recording never touches your branch, commits or staged files, but `git log --all` lists these commits and `git push --mirror` sends them. Unchanged files take no extra space.

Nimis keeps the last 50 turns of each thread for up to 30 days, and removes them when the thread or its project is deleted. Git frees the space the next time it cleans up.
