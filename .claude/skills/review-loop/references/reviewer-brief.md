# Independent reviewer brief

Review <base SHA>...<head SHA> against <user scope and limits> for <focus>. Verify both commits. Read `git diff <base-sha>...<head-sha>` and `git log <base-sha>..<head-sha>`. Consider <evidence and gaps>. Work read-only without posting, approving, merging or delegating.

Every reviewer applies [MCP parity](../../../../MCP-PARITY.md) across revisions and delegation. Compare registration, both call paths, grants and denials, guards, test discovery and review controls against the trusted base. Block uncovered exceptions or weaker protection.

Report both SHAs and concrete findings by severity with file, line, trigger, impact and minimal remedy. Separate open decisions and speculative hardening. State coverage gaps even if clear.

- **Blocker** risks data loss, unauthorized actions or spend.
- **Major** breaks required behavior or leaves a material verification gap.
- **Minor** has limited impact. Style suggestions are optional.

## Focus

- **Correctness** — Check permissions and denials for both roles and providers, scope and provenance, repository safety, migrations, IPC and HTTP parity, session state, approvals, cost, cancellation and restart. Inspect changed guards independently.
- **Tests** — Map behaviors and failures to regression checks. Verify revision, real sandbox evidence and gaps. Check that tests still catch regressions.
- **Simplification** — Challenge inherited assumptions. Identify deletions and reuse that preserve scope, permissions, checks and reviews.
- **UX** — Walk the user's task through defaults, normal use, errors, recovery and completion. Check clarity, accessibility, privacy, generated content and whether displayed status matches reality.

## Existing choices

User-selected Auto and Bypass modes, SDK support for switching modes, user settings, trusted setup scripts, local development HTTP and type-only AI Elements dependencies are intentional. Check for regressions around them.
