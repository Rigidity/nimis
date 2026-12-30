# Nimis

Follow [shared project rules](AGENTS.md). See [README](README.md) for setup and features.

Apply the [public documentation check](AGENTS.md#public-documentation) on every change.

## Permission changes require Rigidity’s sign-off

Before adding or tightening any Nimis permission or access restriction, explain who would lose which ability and why. Wait for Rigidity’s explicit sign-off on that specific restriction. This applies across all features, clients, roles and devices. A general feature request, a reviewer’s suggestion or silence does not count as sign-off.

## Checks

Run `pnpm run typecheck`, `pnpm run build` and only the tests for what you touched, e.g. `pnpm test src/main/db.test.ts`. CI runs the full suite on Linux for every PR, and on macOS only the tests that mention the platform until the PR is merged. Run all of `pnpm test` locally only after changing shared test helpers or wide-reaching backend code, as other agents share this computer.

Run servers, sandboxes and other long commands with your tool's background option, never `&` or `nohup`, so they are tracked and cleaned up.

Vitest helpers in src/test use disposable repositories and databases. Keep user data isolated.

## Testing UI changes

For all visual checks and screenshots use a fresh [sandbox](src/sandbox/README.md) per revision.

```sh
review_dir=$(mktemp -d) && NIMIS_FAKE_AGENT=0 pnpm run sandbox --dir "$review_dir"
```

Confirm real Claude Code and the temporary path. Use the printed loopback URL in a clean browser and the disposable demo. Use normal app flows, real data and the actual models under review. Never stage evidence. Keep mocks and sandbox:fake separate for nonvisual checks.

Avoid Electron, personal data, live integrations, remote access and destructive actions. Host credentials remain accessible. Use authorized, budgeted sessions with harmless prompts and tool confirmation. Naming can spend tokens.

Capture from the outer browser because the embedded sandbox browser is simulated. Check images locally for secrets, paths and identifying details. Recapture or omit unsafe shots. Record revision, flow, models, observed states and gaps with reasons in PR and report.

Restart after backend or sandbox edits. Stop only your server, close its tab and clean up your temporary data.

## Screenshots in PRs

For visible changes show each safely reachable state at realistic size with captions. Pair existing UI with origin/main before shots and show both themes for style changes. Disclose nonvisual refactors and coverage gaps.

Before publishing or updating PR screenshots, open the final image files and visually compare them side by side against the user's request.

- Check that the images show the primary change at each applicable desktop and phone width. For a transition, show the same item before and after the action.
- Check that each pair shows a relevant difference under comparable conditions and that each caption describes what you can see. Correct misleading captions and recapture or remove redundant or irrelevant pairs.
- If you can't safely capture a state or transition, say in the PR and report exactly what's missing, at which widths and why.

Publish safe images on the orphan branch `<branch>-screenshots`. Keep it after merge. Refresh changed shots and pin links to the image commit.

```md
![Caption](https://github.com/Rigidity/nimis/blob/<commit>/<file>.png?raw=true)
```

## Linked desktops

Follow [device parity](AGENTS.md#device-parity) for every feature. Check the destination directly, from a linked computer and through Remote access on a paired phone or browser.

- Say in the PR and the feature's docs whether it supports linked desktops.
- If an older version or an explicit sharing choice prevents an action, explain why or omit it. Never act on this computer instead.
- Implement new thread and device MCP tools on linked computers and include paired probes in `mcpParityPaired.test.ts`. Check the probes in review. Keep existing `thisDesktopOnly` reasons in main/mcp.ts and test exemptions documented until support lands. Any new restriction needs the sign-off above. Name any difference in the PR.
- Linked threads use the same thread and new-thread pages, so what you add to those shows for them too. Decide its calls in shared/pairedCalls. A call that names no thread or project is about this computer even there, so pass its value as a prop.
- What already works on linked desktops keeps working, with its tests. Keep [MCP parity](MCP-PARITY.md) between assistants and ordinary threads.

## Conventions

- Add each call to NimisApi, main/api, shared/apiCalls (bindings for both preload and httpBridge) and the separate REMOTE_CALLS policy in main/remote. shared/pairedCalls says whether it goes to a linked thread's computer, which checks its arguments by ARGS in main/pairedCalls. Show a control whose call doesn't go there only if `offered()`. Keep Electron imports out of the backend. Append SQLite migrations.
- Share renderer.vite.ts across hosts. Use Tailwind, styles.css theme tokens and existing shadcn/ui and AI Elements. Move registry additions into src/renderer/src/components, preserve existing UI files and import cn from @/lib/utils.
- Streamdown renders replies. Only completed messages persist.
