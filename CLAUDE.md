# nimis

An Electron + React desktop orchestrator for Claude Code. README.md covers the features, the commands and the source layout.

## Testing UI changes

Don't launch the Electron app (`npm run dev`, `npm start` or `electron` directly) to check your work: it opens windows on the user's desktop. Use the browser sandbox instead:

1. Start `npm run sandbox:fake` in the background. Use `npm run sandbox` only when the change depends on real Claude Code behavior, because it spends tokens.
2. Drive http://127.0.0.1:4791 with an agent browser. The fake agent's trigger words (`tool`, `tools`, `agent`, `slow`, `fail`, `apierror`, `crash`, `long`) are listed in the README.
3. Restart the sandbox after changing anything under `src/main` or `src/sandbox`. Renderer changes hot-reload.
4. Stop the sandbox and close your browser tab when you're done.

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
