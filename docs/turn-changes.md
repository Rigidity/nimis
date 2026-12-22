# What each turn changed

**Changes** shows everything on a thread's branch. To see one turn's work, pick **Last turn** or an earlier turn in its list, or click the file count beside **Done** under a reply. Viewed marks and comments work as they do for the branch.

## What counts

Nimis records the folder as a turn starts and as it ends, and shows the difference: committed, uncommitted and untracked files, but not ignored ones. **It can't tell who made a change.** Anything you, another thread or a merge changed in that folder while the turn ran is included. What you change between turns isn't.

A turn is counted from the end of the one before when background work was still running, when that turn was cut off, or when the agent got to work before the start was recorded. The panel says so. In a thread's first turn the last case counts from the commit it started on.

Files over 10 MB aren't recorded. The panel names those that changed. A turn isn't recorded at all with more than 200 MB (or 20,000 files) new or changed and neither committed nor ignored. Folders that aren't Git repositories, assistants, Private threads and turns from before this feature have nothing to show.

## Where it's kept

Each turn is a commit under `refs/nimis/checkpoints/<thread>/` in the project's repository. Your branch, commits and staged files are never touched, but `git log --all` lists these commits and `git push --mirror` sends them. Unchanged files take no extra space.

Nimis keeps the last 50 turns of each thread for up to 30 days, and removes them when the thread or its project is deleted. Git frees the space the next time it cleans up.
