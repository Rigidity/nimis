# Screenshots and visual review

Follow [Testing UI changes](CLAUDE.md#testing-ui-changes) and [Screenshots in PRs](CLAUDE.md#screenshots-in-prs) for every screenshot and visual check. Use real app data and models through normal app paths in an isolated sandbox. Report missing coverage explicitly. Unit tests, mocks, fixtures and nonvisual regression checks keep their existing workflows.

# Reviewed work

In the [review loop](.claude/skills/review-loop/SKILL.md), include a separate UX reviewer in each regular round for user-facing changes, including small diffs and backend-generated content. Judge actual outcomes against the user’s task and report coverage gaps.

# MCP permission parity

Follow [MCP-PARITY.md](MCP-PARITY.md) for MCP tools, backend authorization, tests and review controls. Check equivalent grants and denials for both roles. Run the trusted-base guard comparison before adoption and report changes. Stop before making a role exception or weakening coverage or enforcement. Present the exact change, impacts, risks and alternatives to the user and obtain their direct, explicit acceptance. No silent baseline updates, self-approval, delegated approval or implied consent from a generic ship request.
