# Independent reviewer brief

Review <base SHA>...<head SHA> against <user scope and limits> for <focus>. Verify both commits. Read `git diff <base-sha>...<head-sha>` and `git log <base-sha>..<head-sha>`. Consider <evidence and gaps>. Review independently in read-only mode.

Every reviewer applies [MCP parity](../../../../MCP-PARITY.md) across revisions and delegation. Compare registration, both call paths, grants and denials, guards, test discovery and review controls against the trusted base. Report concrete regressions and missing coverage by severity. A permission relaxation or role exception alone is no reason to block. Check [Rigidity’s sign-off](../../../../AGENTS.md#permission-changes) for each new or tighter permission or access restriction. A review suggestion cannot authorize one.

Report both SHAs and concrete findings by severity with file, line, trigger, impact and minimal remedy. Separate open decisions and speculative hardening. State coverage gaps even if clear.

- **Blocker** risks data loss, unauthorized actions or spend.
- **Major** breaks required behavior or leaves a material verification gap.
- **Minor** has limited impact. Style suggestions are optional.

## Focus

- **Correctness** — Check permissions for both roles and providers, repository safety, migrations, host parity, session state, cost and restart. For user-facing work walk the task through defaults, errors, recovery and completion. Check clarity, accessibility, privacy, generated content and whether status matches reality.
- **Tests** — Map behaviors and failures to regression checks. Verify sandbox evidence for user-facing outcomes. Distinguish observed states from code inferences and report missing coverage.
- **Simplification** — Challenge inherited assumptions. Identify deletions and reuse that preserve scope, permissions, checks and reviews.
- **Security** — When required, look for ways around consent, permission modes, project access and private targets from either role, provider or a paired device. Check what private data and secrets are stored, logged, sent or shown, and to whom. Exposing them without permission is a blocker.
- **Usability** — When required, follow each affected flow in the evidence as a first-time user on desktop and phone. Check that people can find it, know what will happen, see what did and recover from mistakes. A flow that strands or misleads them is at least major.

## Existing choices

User-selected Auto and Bypass modes, SDK support for switching modes, user settings, trusted setup scripts, local development HTTP and type-only AI Elements dependencies are intentional. Check for regressions around them.
