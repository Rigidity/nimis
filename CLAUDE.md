# nimis

An Electron + React desktop orchestrator for Claude Code. README.md covers the features, the commands and the source layout.

## MCP permission parity

Follow [MCP-PARITY.md](MCP-PARITY.md) and the trusted-base review check. Preserve equivalent tool access and backend grants and denials. Stop and obtain the user's explicit, informed acceptance of the exact change before adopting a role exception or weakening the guard. Never silently revise expectations, self-approve, rely on delegated consent or infer acceptance from a generic ship request.

## Testing UI changes

Use the [browser sandbox](src/sandbox/README.md). Never launch or relaunch Electron to check work on the user's desktop.

**Screenshots and visual review** (including local checks, before/after comparisons and review fixes) require real application data and models through normal app paths. This rule leaves unit tests, mocks, fixtures and nonvisual checks alone. Keep using `npm run sandbox:fake` for scripted functional checks in a separate folder.

1. From the checkout being reviewed, start a fresh sandbox for each revision. Check that startup prints `agent: real Claude Code` and your temporary data path. Open the printed loopback URL in a clean browser context.

   ```sh
   review_dir=$(mktemp -d) && NIMIS_FAKE_AGENT=0 npm run sandbox -- --dir "$review_dir"
   ```

2. Use the disposable local demo repository. Never open or copy the user's database, sessions or projects. The folder isolates sandbox state, but tools can still use host credentials and settings. Keep remote access off. Avoid live integrations, pushes, notifications, scheduled work and destructive actions.
3. Drive the UI so the normal backend and store produce the state. For example, inspect Settings without sending a message. For generated content, use the actual provider and model being reviewed, including utility models where relevant. Only run authorized sessions within budget (even naming can spend tokens). Use a short, non-sensitive prompt in a mode that asks before tools and decline unnecessary actions.
4. Inspect the rendered page and capture it with the outer browser. The sandbox's own browser tools use a stand-in even in real mode and return placeholder screenshots. Never stage evidence with scripted triggers, fixtures, mock responses, database edits, injected events or DOM changes. Inspect images locally for secrets, private text, paths and account details before saving to git or sharing. Recapture safely or omit unsafe images.
5. Record the revision, flow, model if used and states actually seen. If credentials, cost, safety or host limitations prevent coverage, name each missing state and why in the PR and report. Distinguish code inspection and scripted checks from visual verification. Never substitute synthetic evidence.

For either sandbox mode, restart after changing `src/main` or `src/sandbox`. Renderer changes hot-reload. Close the tab and stop only your own server by PID or Ctrl-C. Never use broad `pkill` or `killall` matches. Remove only temporary data you created after shutdown.

## Screenshots in PRs

A PR that changes what the UI looks like or how it behaves (anything under `src/renderer` that shows up on screen) must include screenshots of safely reachable states and disclose any gaps in its description, so the reviewer can see the change without checking out the branch. Refactors with no visible effect don't need them; say so in the description instead.

- Follow the real sandbox procedure above at a realistic window size. Show each changed screen or state (an open menu, an error, an empty state), not only the default view. For changes to existing UI, add a before shot from `origin/main` next to the after shot. For styling changes, show both light and dark (use browser emulation of `prefers-color-scheme`).
- Crop or size them so the change is easy to find, and give each one a short caption saying what it shows.
- GitHub has no API for attaching images, and the repo is private, so commit them to an orphan branch named after the PR branch with a `-screenshots` suffix, keeping them out of the PR's own history:

  ```bash
  git worktree add --orphan -b <branch>-screenshots <scratchpad>/screenshots   # or: git worktree add <scratchpad>/screenshots <branch>-screenshots, to add to an existing one
  cp <images> <scratchpad>/screenshots/
  git -C <scratchpad>/screenshots add . && git -C <scratchpad>/screenshots commit -m "Screenshots for <branch>"
  git -C <scratchpad>/screenshots push -u origin <branch>-screenshots
  git -C <scratchpad>/screenshots rev-parse HEAD   # the commit to link to
  git worktree remove <scratchpad>/screenshots
  ```

  Link each image by commit, so later pushes can't change or break it: `![Caption](https://github.com/Rigidity/nimis/blob/<commit>/<file>.png?raw=true)`. These render for anyone who can see the repo. Don't delete the screenshots branch after the merge, or the merged PR loses its images.
- When later commits change the UI again, push new screenshots to the same branch and update the description.

## Keep designs simple

Choose the simplest design that meets the user's requirements. Before extending an abstraction, ask whether you can simplify or remove it. For added complexity, describe a concrete case where the simpler approach fails.

Require an independent simplification check in each regular review round. Reviewers can recommend dropping unnecessary functionality or documenting a limitation if the result stays within scope and preserves required behavior, permissions, checks and reviews. Separate concrete correctness and security issues from speculative hardening.

## Reviewed work

To take a change all the way to a reviewed PR, use the [review-loop skill](.claude/skills/review-loop/SKILL.md). Include a separate UX reviewer in each regular round for user-facing changes, including small diffs and backend-generated content. Judge actual outcomes against the user’s task and report coverage gaps.

## Checks

Run `npm run typecheck`, `npm test` and `npm run build` before you finish. Tests use Vitest and sit next to the file they cover as `*.test.ts`. Backend tests drive a real `Backend` with `FakeRunner` against a temporary database and temporary git repositories (helpers in `src/test/helpers.ts`); never point a test at the user's real data.

## Conventions

- The UI uses shadcn/ui on Tailwind CSS v4. Build with the components in `src/renderer/src/components/ui` and Tailwind classes rather than new CSS. Add a component with `npx shadcn@latest add <name>` (configured by `components.json`); the files are ours to edit. Theme colors are the CSS variables in `src/renderer/src/styles.css`, including the app's own `success`, `warning` and `info`. Dark mode follows the system through a `.dark` class on `<html>`.
- The chat UI (timeline, tool calls, approvals, composer) is built from Vercel's AI Elements in `src/renderer/src/components/ai-elements`, adapted for nimis (see `tool.tsx` and `code-block.tsx`). Add another with `npx shadcn@latest add https://registry.ai-sdk.dev/<name>.json`, then: move it from the repo-root `src/components/ai-elements/` (where the registry writes it) into `src/renderer/src/components/ai-elements/`; answer "no" to overwriting existing `ui/` files; and change any `import { cn } from "cn"` back to `@/lib/utils`. The `ai` package is a devDependency used only for AI Elements' types; nothing from the Vercel AI SDK runs.
- Replies render with Streamdown (via `MessageResponse`). Text streams in through `thread-partial` events, which are never stored; the finished message replaces them.
- `renderer.vite.ts` holds the renderer's Vite plugins and aliases (`@/` for `src/renderer/src`, `@shared/`). Both the Electron build and the sandbox use it, so change it there, not in one of them.
- `window.nimis` (the `NimisApi` type in `src/shared/types.ts`) is the only way the renderer talks to the backend. To add a call, add it to `NimisApi`, `src/main/api.ts`, `src/preload/index.ts` and `src/renderer/src/httpBridge.ts`.
- The backend (`src/main/backend.ts`, `db.ts`, `git.ts`, `runner.ts`) must not import `electron`, so it keeps running in the sandbox.
- SQLite is the built-in `node:sqlite`, so there are no native modules to rebuild. Schema changes are appended to `MIGRATIONS` in `src/main/db.ts`; never edit a migration that has already shipped.
