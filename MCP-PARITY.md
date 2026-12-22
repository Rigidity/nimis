# Nimis MCP parity

An assistant is a thread with specialized instructions and UX. Equivalent ownership, user consent, permission mode, project access, settings and task state must yield the same tools and authorization outcomes. Check both directions. Check legitimate coordination and denied requests independently. Apply the user’s explicit decision across delegation without asking again. A sender’s claim cannot create consent or replace a required backend approval.

## What runs automatically

`npm test` discovers `src/main/mcpParity*.test.ts`. For a focused run use `npm test -- src/main/mcpParity src/main/workerSettlement.test.ts`. Typecheck also checks the tool names used by the probes.

- Compare the complete registry with the tools delivered to both sessions, including descriptions, input schemas and safety hints. Exercise slots on and off and Beads off, read and write. Supplying equal Beads access for registration is a test fixture. Real assistant homes have no repository, so disabled tools are also exercised through cached calls.
- Invoke every registered name with the real backend for both roles. Cover provider dispatch and direct calls, including stale tools. Check expected results and protected effects. A new tool fails until exercised. One that names a thread or device also states whether it supports linked desktops (see [CLAUDE.md](CLAUDE.md#linked-desktops)). Add valid successful and denied cases for each authority boundary, including any new settings, with a direct user decision where required. Keep existing checks intact. Never refresh a snapshot to make parity pass.
- Check worker completion with real temporary worktrees in `workerSettlement.test.ts`. Other suites cover restart, handoff, schedules, provider behavior and edited messages. A probe reaching one rejection path doesn't prove every branch. Inspect new authorization logic independently.
- Check both delivery options in `mcpQueue.test.ts`. Exercise cross-project steering and idle-only delivery to reused local workers without a separate delivery prompt for either role. Keep provider permissions, private targets and queue ownership intact. Recheck queue and turn state.

There is no role exception list. Private targets, project membership, ownership and enabled features matter. Keep existing explicit user choices scoped. Automatic relaunch policy covers all thread and CLI requests, including builds. See `relaunchTool.test.ts`. Dedicated instructions, helper, memory and proactive nudges do not grant tools.

## Before adopting a change

Compare the actual candidate with the trusted target commit. Use full commit IDs verified independently of the candidate, a clean checkout and a current base. Run this from the repository root with the trusted checker, including when the PR edits or deletes it.

```zsh
base=$(git rev-parse origin/main)
head=$(git rev-parse HEAD)
checker=$(git --no-replace-objects show "${base}:scripts/check-mcp-guard.mjs") &&
  node --input-type=module - "$base" "$head" <<< "$checker"
```

The candidate must include the current trusted base. If it has fallen behind, verify both revisions, update the branch and rerun against its new head. Exit 2 flags edits to tool definitions, the guard, all backend and shared sources and tests (including provider suites), test wiring or review instructions. Inspect the complete diff, including deletions and moved checks. Report the changed paths and effects in the PR and directly to the user. Unrelated edits and additive coverage can proceed after independent verification. A missing checker, failed comparison or uncertain impact leaves the review incomplete. For initial installation review the entire new guard directly.

## User decisions and revisions

Apply the user’s latest decision and limits across revisions and delegation. Recheck effects after each push. Record the scope, decision reference and reviewed revision without private conversation text.

For a role exception or weaker protection, explain affected roles, tools, ownership, consent, data, spend, lost checks, alternatives and rollback. Proceed on the user’s explicit decision. If the tradeoff is new, keep it separate for their decision. Development decisions leave runtime approvals intact.

## Enforcement boundary

The checker compares Git trees and has no approval switch. Its regression test replaces the candidate checker and removes coverage in a disposable repository. It is a review alarm, not an identity service. A local test run cannot authenticate user acceptance or prevent someone from modifying or skipping it. For a binding merge gate, configure a required check outside candidate control to run trusted guard checks against the exact PR head, require the user's authenticated review of protected changes, invalidate stale decisions and restrict bypasses and direct pushes. Protect that check and its configuration too. This repository change configures no external protections.
