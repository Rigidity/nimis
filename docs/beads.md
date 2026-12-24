# Beads tasks

Use [Beads](https://github.com/steveyegge/beads) task tracking from Nimis.

In a trusted project's main checkout, open **Project settings → Beads tasks**. Install [Beads](https://github.com/steveyegge/beads) on the computer if needed (`brew install beads`). In-app setup targets bd 1.4.0. Choose **Set up Beads**, review the checkout and confirm local setup. Existing databases need no setup.

Local setup runs `bd init --stealth --role=maintainer --non-interactive --skip-hooks --skip-agents` with a project prefix. It creates a local database, sets the local Beads role to maintainer and adds Git excludes including `.beads/`, `.dolt/`, `*.db`, `*.gate.lock*` and `.claude/settings.local.json`. It leaves staged files and commits alone. Inspect partial setup failures manually.

**Set up for a team** runs ordinary init in a temporary repository so bd cannot commit your index. Review the resulting unstaged .beads files (including non-executable hook scripts) and any newly generated AGENTS.md and CLAUDE.md. Existing instructions and editor settings stay untouched. A local Git exclude hides .beads.gate.lock. Auto-export can write private task details to issues.jsonl after writes, with a delay. Review what you share. Publish the database with manual sync and commit the shareable files separately. For optional native integration review `bd hooks install --help` and `bd setup --help` first.

In a fresh clone with tracked embedded metadata and config, choose **Restore Beads** and verify the Git origin. This downloads the database from refs/dolt/data without pushing. Check that origin is the team's intended source, especially in forks. Nimis uses this destination even if sync.remote names another repository. Missing remote history stops restore. JSONL is a passive export, never used to determine readiness or ownership. For older projects use bd 1.4.0 with the existing files. Review older hook scripts separately.

On an open, unassigned task with write access, **New thread** opens a separate editable draft. Sending asks the agent to check readiness, claim with `change_bead` (which links the thread), respect repository guidance, validate and close only when allowed. Nimis uses a guarded status update for closure to avoid closing related issues. These are instructions to the agent. Starting or stopping a thread alone never changes issue status.

Access defaults to **Off**. Choose an access level and save changes separately. Start a fresh project thread to pick up newly enabled tools. Disabling access blocks subsequent calls from existing sessions too.

- **Read only** offers `list_beads` (ready, blocked or linked) and `show_bead` (full ID). Use **Beads** in the thread header to browse up to 50 tasks per list, refresh status and link one primary task. Linking via the UI or `link_bead` changes only Nimis. Unlinking or deleting a thread leaves the task alone.
- **Read and write** adds `change_bead`. Ask an agent to create a task, claim it, close it or add/remove a blocking dependency. The task named by `id` waits for `dependsOn`. Claims use a per-thread actor and replace the primary link. Closing work is independent of settling threads.

All worktrees use the registered project folder. Register the main checkout with its own `.beads/metadata.json`. Use a standalone embedded database. Shared servers, custom data directories, redirects, local routes and `.beads/.env` are unsupported. Nimis uses the [v1.4.0 CLI contract](https://github.com/steveyegge/beads/blob/v1.4.0/docs/CLI_REFERENCE.md), never installs Beads, and uses `--readonly` for queries. Trust the CLI and repository configuration, including its database and hooks. These controls apply to Nimis tools. Separate shell access still follows the provider’s permissions.

Open **Project tasks** beside the project name. If the project also has [GitHub issues](github.md#start-a-thread-from-an-issue), choose **Beads tasks** there. You can filter recent, ready or blocked tasks and link unlinked threads. With write access, create tasks, change titles and priorities, or confirm closure. Refresh to see external changes.

### Optional manual sync

With Read and write saved, select **Turn on sync** in Project settings. Confirm the destination and check for private data first. This shares the full task history with the repository. Nimis registers the Git origin as a local Beads remote named `nimis` to avoid committing configuration files. It also recognizes an existing matching Beads origin using the default data ref. Use HTTPS, an explicit SSH URL, GitHub’s `git@github.com:owner/repo.git` format or a local Git path. Other relative SSH paths and custom data branches are unsupported. It publishes the first history with `bd dolt push`. Subsequent **Sync now** actions pull and publish changes with `bd sync`. Each requires confirmation. There is no background schedule. Nimis disables automatic pushes for its ordinary task calls.

Beads uses `refs/dolt/data` and can create a helper branch named `__dolt_remote_info__`. Normal Git pushes do not synchronize tasks. Sync one checkout at a time to avoid concurrent uploads damaging shared history. Beads can resolve competing edits to the same field by keeping the latest value. Resolve remaining conflicts with bd before retrying. If an unconnected checkout already has a shared history on its remote, reconcile it with [the Beads CLI](https://github.com/steveyegge/beads/blob/v1.4.0/docs/getting-started/sync-setup.md) first. Check `bd dolt remote list` and verify both sides after a failed transfer. Sync was tested against disposable local Git remotes. GitHub transport is unverified.

To test against an installed bd 1.4.0, run `NIMIS_TEST_BD=1 npm test -- src/main/beads.test.ts`. This uses a disposable clone and an isolated HOME.
