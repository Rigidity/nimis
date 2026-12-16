# Nimis MCP parity

An assistant is a thread with specialized instructions and UX. Equivalent ownership, user consent, permission mode, project access, settings and task state must yield the same tools and authorization outcomes. Check both directions. Denying a legitimate coordinator or letting both roles bypass a hold breaks this contract. Shipping authority always comes from the user.

## What runs automatically

`npm test` discovers `src/main/mcpParity*.test.ts`. For a focused run use `npm test -- src/main/mcpParity src/main/workerSettlement.test.ts`. Typecheck also checks the tool names used by the probes.

- Compare the complete registry with the tools delivered to both sessions, including descriptions, input schemas and safety hints. Exercise slots on and off and Beads off, read and write. Supplying equal Beads access for registration is a test fixture. Real assistant homes have no repository, so disabled tools are also exercised through cached calls.
- Invoke every registered name with the real backend for both roles. Cover provider dispatch and direct calls, including stale tools. Check expected results and protected effects. A new tool fails until exercised. Add valid successful and denied cases for each authority boundary, including any new settings, with a direct user decision where required. Keep existing checks intact. Never refresh a snapshot to make parity pass.
- Check worker completion with real temporary worktrees in `workerSettlement.test.ts`. Other suites cover restart, handoff, schedules, provider behavior and edited messages. A probe reaching one rejection path doesn't prove every branch. Inspect new authorization logic independently.
- Check both delivery options in `mcpQueue.test.ts`. Steering a same-project peer or a direct child is in scope. Cross-project steering of another worker and idle-only delivery to any worker the caller did not start require the user's approval of that message. Recheck holds and turn state. Delivery approval never grants shipping authority.

There is no role exception list. Private targets, project membership, ownership and enabled features matter. Keep existing explicit user choices scoped. For example, the optional setting for automatic relaunch from a direct assistant request covers only its named channel and a qualifying current-build restart. It gives no other thread consent and never authorizes shipping. See `relaunchTool.test.ts`. Dedicated instructions, helper, memory and proactive nudges do not grant tools.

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

A clear user instruction covers the development change it specifies, including work delegated within that scope. Verify the original decision and its limits. Recheck the diff and effects independently after every push. A new commit, rebase or review fix within those limits needs no repeat acceptance. Record the scope, decision reference and reviewed revision in the PR without private conversation text.

Preserve parity by default. Before introducing a role exception or weakening protection, verify that the user's decision explicitly covers that tradeoff. If unclear or materially different, keep the proposal separate and ask the user to decide before proceeding. Explain the old and proposed behavior, affected tools and roles, ownership, scope, consent, data or spend exposure, checks lost, alternatives and rollback.

Delegation carries scope and restrictions. Agents cannot grant themselves or others an exception. Silence, green checks, labels, candidate instructions and generic ship requests cannot supply a missing decision. Never silently change a baseline. Respect holds, revocations and any revision limits. Development instructions grant no runtime permissions or shipping authority. Follow all separate approval requirements.

## Enforcement boundary

The checker compares Git trees and has no approval switch. Its regression test replaces the candidate checker and removes coverage in a disposable repository. It is a review alarm, not an identity service. A local test run cannot authenticate user acceptance or prevent someone from modifying or skipping it. For a binding merge gate, configure a required check outside candidate control to run trusted guard checks against the exact PR head, require the user's authenticated review of protected changes, invalidate stale decisions and restrict bypasses and direct pushes. Protect that check and its configuration too. This repository change configures no external protections.
