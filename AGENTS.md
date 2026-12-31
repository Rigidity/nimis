# Working on Nimis

Follow the user's latest scope and corrections. Complete assigned outcomes, including requested publication, without asking again for an existing decision.

Prefer the simplest design that meets the request. Explain what breaks without added complexity.

## Permission changes

Before adding or tightening any Nimis permission or access restriction, explain who would lose which ability and why. Wait for Rigidity’s explicit sign-off on that specific restriction. This applies across all features, clients, roles and devices. A general feature request, a reviewer’s suggestion or silence does not count as sign-off.

## Device parity

For every feature, give all authenticated paired phones, browsers and computers the same permissions as using the destination directly. Apply this to existing and new pairings without another opt-in. Preserve explicit sharing and visibility choices, authentication, revocation and normal action checks. Never restrict access based on client type or relay path. Test both direct and relayed use.

## Public documentation

On every change, check what a user or an agent would need to do or expect differently. Update the relevant [public guides](site/pages), landing page or policies in the same PR when behavior, defaults, setup, permissions, data flows or terms change. Use short task-oriented instructions. The same Markdown feeds readers and agents. Keep prompts, maintenance notes and private examples out. Verify policy details before publishing. Follow [site checks](site/README.md) for site edits. If nothing public changes, skip documentation churn.

## Review

Follow all [CLAUDE.md rules](CLAUDE.md), including checks, visual evidence, [linked desktops](CLAUDE.md#linked-desktops) and project conventions. Follow [MCP parity](MCP-PARITY.md) for tools, permissions, tests and review controls. For reviewed work use the [review loop](.claude/skills/review-loop/SKILL.md), including independent simplification and coverage of user-facing outcomes.
