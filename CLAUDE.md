# nimis

An Electron + React desktop orchestrator for Claude Code. README.md covers the features, the commands and the source layout.

## Testing UI changes

Don't launch the Electron app (`npm run dev`, `npm start` or `electron` directly) to check your work: it opens windows on the user's desktop. Use the browser sandbox instead:

1. Start `npm run sandbox:fake` in the background. Use `npm run sandbox` only when the change depends on real Claude Code behavior, because it spends tokens.
2. Drive the URL it prints (`http://127.0.0.1:4791`, or the next free port when another sandbox holds that one) with an agent browser. If it says the data folder is in use, another sandbox from this checkout is running: use its URL, or start one with its own folder: `npm run sandbox:fake -- --dir .sandbox-<name>`. The fake agent's trigger words (`tool`, `tools`, `question`, `agent`, `background`, `slow`, `fail`, `apierror`, `crash`, `long`, `essay`, `codeonly`, `silent`) are listed in the [browser sandbox guide](src/sandbox/README.md).
3. Restart the sandbox after changing anything under `src/main` or `src/sandbox`. Renderer changes hot-reload.
4. Stop the sandbox and close your browser tab when you're done. Stop it by the port it printed (`lsof -ti tcp:<port> -sTCP:LISTEN | xargs kill`; with several sandboxes running, 4791 may be another checkout's) or by the PID you started; never with `pkill -f` or `killall` on a word like `sandbox`, `electron` or `vite`. `pkill -f` matches the whole command line, and every Chromium-based app the user has open (VS Code, Chrome, 1Password, Docker Desktop...) runs helpers with `--enable-sandbox` on theirs, so `pkill -f sandbox` kills them all.

## Screenshots in PRs

A PR that changes what the UI looks like or how it behaves (anything under `src/renderer` that shows up on screen) must have screenshots in its description, so the reviewer can see the change without checking out the branch. Refactors with no visible effect don't need them; say so in the description instead.

- Take them in the browser sandbox while you test, with the fake agent, at a realistic window size. Show each changed screen or state (an open menu, an error, an empty state), not only the default view. For changes to existing UI, add a before shot from `origin/main` next to the after shot. For styling changes, show both light and dark (toggle the `dark` class on `<html>`).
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

## Reviewed work

To take a change all the way to a reviewed PR, use the `review-loop` skill in `.claude/skills/review-loop`. It holds the reviewer checklists, the ways to verify a claim here, and the final checks.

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
