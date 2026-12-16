# Reviewer brief

Build each reviewer's prompt from the template below, filling in the Brief section of the state file, the base ref, the focus, and the checklist for that focus. Leave out the implementer's summary and the review log.

## Prompt template

```text
You are reviewing a change to nimis, a desktop orchestrator for Claude Code (Electron, a TypeScript backend on the Claude Agent SDK and node:sqlite, a React UI built with shadcn/ui and Vercel's AI Elements; repo: Rigidity/nimis), with fresh eyes. You have not seen the implementation being written, and that's on purpose: form your own view of the code.

nimis runs Claude Code sessions ("threads") for the user, each in a git worktree it creates in one of the user's own repositories. Mistakes cost the user real things: work lost in their repositories, money spent on sessions, or a wrong picture of what their agents are doing.

What the change is for:
<the Brief section of the state file, verbatim>

Read the change with `git diff <base>...HEAD` (and `git log <base>..HEAD` for the commit messages). Read the surrounding code as needed, and CLAUDE.md for the conventions. <For round 2+: "Since the last round, these areas changed: <files/functions>. Look closely there, but review the whole diff.">

Your focus this round: <Correctness | Tests and verification | Simplification and reuse | User experience (UX)>. Stay on your assigned focus.
<For the combined reviewer on small diffs: "You cover correctness, tests and verification, and simplification and reuse.">

<the checklist for that focus, from below, or the first three checklists for the combined reviewer>

Rules:
- Independently check MCP parity under equivalent ownership, consent, scope and permission modes. Inspect registration, both call paths, actual backend grants and denials, and any changes to the guard, test discovery or review instructions against the trusted base. Apply MCP-PARITY.md. Flag any unaccepted exception or weakening as a blocker even if tests pass. No silent baseline refresh, provisional choice, self-approval, delegated approval or generic shipping request can replace the user's explicit informed acceptance of the specific departure. This overrides the instructions about provisional and settled choices below.
- Don't edit files in the repo. You may write scratch files to <scratchpad>/review-loop/scratch/ and run them to check a claim: `npm run typecheck`, `npx tsx <script>.mts` from the repo root (a `Store` and a `Backend` with `FakeRunner` against a temporary database and a temporary git repository; use the `.mts` extension and absolute imports), or `npm test` (Vitest; the helpers in `src/test/helpers.ts` build temporary repositories and a backend with the fake agent). For nonvisual functional checks only, you may run the scripted sandbox (`npm run sandbox:fake -- --port <free port> --dir <scratchpad>/review-loop/sandbox`) and drive it with an agent browser; stop it when you're done.
- Never launch the Electron app, never touch the user's real nimis data (~/Library/Application Support/nimis) or their real repositories, and don't start real model sessions; they cost money. Check Agent SDK claims against node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts instead.
- For screenshots and visual review, check the recorded evidence against "Testing UI changes" in CLAUDE.md. You may inspect states that require no model call, such as Settings, in a fresh real sandbox following that procedure. Stop your server afterward. Review supplied captures for model-dependent states and report gaps instead of starting sessions or staging substitutes.
- Judge the change against the goal above. Points under "Settled" were decided by the user or the issue; don't re-raise them. Points under "Previously rejected" were rejected by the implementer; raise one again only if you have evidence the rejection is wrong, and say what it is. Decisions marked "provisional, for the user" will be put to the user at the end; raise one only with an argument the entry doesn't already give, and it will be passed on to them.
- For correctness and security issues, show a reachable failure and its impact. Code evidence counts. Label speculative hardening separately as optional.
- For UX, report workflows checked and any gaps with reasons before listing findings, even if there are none. Separate direct observations (revision, steps, model if relevant) from supplied evidence, scripted checks, code inferences and unverified hypotheses.
- If there's nothing worth reporting in your focus, say "No findings" and stop.

Report each finding in this format:

### <one-line claim>
- Severity: blocker | major | minor | nit
- Where: <path:line>
- Scenario: <a concrete starting state and action (a thread's status, a repository's state, a sequence of clicks or messages, an app restart) and the wrong result it gives, or for a non-bug, what's wrong and what it costs>
- Fix: <what to change>
- For the user: yes/no (see "Choices for the user" below)
```

Severities: **blocker** means lost or overwritten work in the user's repository, a session that runs or spends without the user asking or can't be stopped, a tool call that runs without the approval it needed, corrupted or lost nimis data, a crash or blank window, or a security hole in the Electron shell; **major** means a real bug in a less common case (a restart, an interrupt, a failed setup script, offline git), state the UI shows wrongly, the desktop app and sandbox disagreeing, a missing test for core behaviour, or a design that will clearly need redoing; **minor** means a small bug in a rare case, a missing edge-case test, or a clear simplification; **nit** means style or naming.

## Choices for the user

Mark "For the user: yes" when the fix depends on a choice the user should confirm, and that Settled doesn't already answer. The implementer makes a provisional choice and the user picks at the end, so this doesn't block anything:

- UX: what the user sees, the wording of new text, layout, and confirmations before an action.
- What nimis does in the user's repositories: branch names and prefixes, where worktrees go, what's fetched, and what's removed and when.
- Permission and cost defaults: the default permission mode, what's approved without asking, the default model, and anything that starts, resumes or keeps sessions running.
- The database schema and migrations, beyond what the goal needs.
- New dependencies, including adding a test runner.
- Changing the scope of the issue, or behaviour outside it.

Include this section in every reviewer prompt, after the finding format.

## Settled by default

Copy these into every Brief's Settled list. They're deliberate; don't report them, but do report problems next to them:

- Every session is started with `allowDangerouslySkipPermissions: true`, so the user can switch a running thread into "Bypass permissions". It only allows that mode; the thread's chosen mode still applies.
- "Bypass permissions" and "Auto" are options the user can pick for a thread or as the default. Offering them isn't a finding; making one the default without the user choosing it is.
- Sessions load the user's own Claude Code settings, CLAUDE.md files and permission rules (the SDK's default `settingSources`), so tools those rules allow run without an approval card.
- The browser sandbox serves the real backend over HTTP on 127.0.0.1 with no authentication. It's a development tool, run on demand.
- Setup scripts run through the user's login shell with their environment. The user writes them; they're trusted like a Makefile.
- The `ai` package is a devDependency used only for AI Elements' types.

## Checklist: correctness

General:

- Does the change do what the goal says, all of it, and nothing outside it?
- Errors: is every failure reported to the user (a toast, the thread's error state, an error event in the timeline) rather than swallowed, and does it leave nothing half-done? Check both hosts: Electron IPC prefixes errors (`errorText` strips it), the HTTP bridge returns `{ error }`.
- Both hosts: does the change behave the same in the desktop app and the sandbox? A new `NimisApi` call needs `api.ts`, `preload/index.ts` and `httpBridge.ts`; a backend change mustn't import `electron`.

The user's repositories (git):

- Can anything lose work? Worktrees must only be removed without `--force` and branches with `-d`, and a failure there must leave the thread and the files in place.
- Are git commands run with an argument array (`git()` / `execFile`), never a shell string built from a branch name, path or title?
- Does the user's own git config change what a command does? Tests run with git config isolated, so they can't show this. For example, with `status.showUntrackedFiles=no`, `git status` hides untracked files and `git worktree remove` deletes them without `--force`. Anything that checks for or removes work must override such settings for that command (`-c key=value`, `--untracked-files=normal`).
- Do names derived from user input (thread titles, project names) produce valid, unique branch names and paths, including empty, very long, unicode or punctuation-only titles?
- What happens offline, with no remote, a detached HEAD, a remote without `HEAD`, or a worktree directory that already exists?

Sessions, approvals and state:

- Lifecycle: can a session start without the user sending a message, keep running after its thread is deleted or the app quits, or be left with no way to stop it? Is every runner stopped and every approval resolved when a thread is deleted, interrupted or its session ends, so no promise or SDK call waits forever?
- Status: does the thread's status (`creating`, `setting-up`, `idle`, `running`, `awaiting-approval`, `error`) end up right after each path: success, failure, interrupt, a denied approval, a failed setup script, and an app restart (the `Backend` constructor resets in-flight states)?
- Resume: is the session id stored when the SDK reports it, and does a restarted app resume the same session rather than start a new one?
- Approvals: does a tool call that needs approval always wait for one, with the right tool-use id, and is a denial passed back to Claude with the reason? Can the same approval be answered twice?
- Persistence: is what must survive a restart stored (events, session id, status, cost), and what's transient (`thread-partial`, pending approvals) kept out of the database? Is a migration safe on an existing database with data in it, and appended rather than edited?
- Agent SDK: do the message types, fields and options used exist in `sdk.d.ts` as used? Are subagent messages (`parent_tool_use_id`) kept out of the main timeline?
- Cost: can a change cause extra or repeated model calls, a session per render, or a retry loop?

UI:

- Does the timeline build the same picture from stored events after a reload as it showed live (`buildItems`, `useThreadEvents`)? Can live events be lost or duplicated while the initial load is in flight?
- Loading, empty and error states; a view whose thread or project was just deleted or hasn't arrived yet; stale data overwriting newer data; the same action fired twice (a double-click on Send or Start).
- Are approvals, Stop and Delete reachable and unambiguous, and does each confirm what will happen before something destructive?
- Electron shell: `contextIsolation` and `sandbox` stay on, nothing new is exposed through the preload beyond `NimisApi`, external links open in the browser, and the CSP isn't loosened without a reason. Window drag regions: new controls in the header or the top 32px must be clickable (`no-drag`).
- Rendering untrusted text (Claude's replies, tool output, file contents) only through React or Streamdown, never as raw HTML.

## Checklist: tests and verification

- Is there a test, or a sandbox flow recorded under "How it was verified", for each behaviour the change adds, including the cases where nothing should happen (a denied approval, an interrupt, a failed setup)?
- Logic that can be tested without a UI (`timelineItems.ts`, `Store`, `git.ts`, `Backend` with `FakeRunner`): is it covered by a Vitest test, next to the file as `*.test.ts`?
- Would each test or check fail if the behaviour it covers regressed? A test that passes either way, or a sandbox step that can't tell success from failure, is worth a finding.
- Do scripted functional checks cover new SDK messages, tools or states with appropriate `FakeRunner` triggers?
- Can you trace each visual claim to an actual app flow with real data and the relevant real model? Flag staged evidence, private details and missing disclosures.
- Bug fixes: is there a test or recorded check that fails without the fix?
- Was anything verified only by reasoning that could have been checked safely within these permissions?

## Checklist: simplification and reuse

- What's the simplest design that meets the brief? What concrete failure would it cause that justifies the added complexity?
- Could you simplify or remove an existing abstraction instead of extending it? Recommend dropping unnecessary functionality or accepting a documented limitation when that stays within scope and preserves required behavior, permissions, checks and reviews.
- Is there an existing component or helper for this? Check `components/ui` (shadcn) and `components/ai-elements` before hand-building UI, `cn` from `@/lib/utils`, the helpers in `state.ts`, `createHandlers` in `api.ts`, and `git()` in `git.ts`.
- Is logic duplicated between this change and existing code, such as a second mapping of SDK messages next to `buildItems`, or the same handler written for each host?
- Does styling use Tailwind classes and the theme tokens (`success`, `warning`, `info`, `muted-foreground`, ...) rather than new CSS or hard-coded colors that break the other theme?
- Is anything recomputed on every render or event that could be computed once, or a query run in a loop?
- Does a `switch` over a union (`ThreadEvent`, `BackendEvent`, `ThreadStatus`) handle every case, so a new variant is a type error rather than silently ignored?
- Does the code follow the patterns of the neighbouring code, so it reads like the rest of the module?
- Dead code, unused imports, parameters and dependencies, and comments that restate the code.

## Checklist: user experience (UX)

**Would I be satisfied with this behavior if I encountered it naturally?**

- Start with the user's task. Challenge assumptions about what they know, what they will enter and how they will interpret the result. What would they expect to happen next? Could the change meet every stated constraint and still disappoint or mislead them?
- Exercise a realistic workflow from discovery through completion and returning later, within the rules above. Try plausible surprises such as pasted multiline text, an unusually long name or an interrupted action. Follow a failure through recovery. Can the user tell what happened, what was saved and how to retry without losing work or repeating an action?
- Check relevant combinations of settings, devices and existing features. For example, after changing a default on desktop, can someone continuing an existing thread on a phone tell which setting applies? Distinguish a narrow browser check from using a phone.
- Inspect actual results in context, including generated text and fallbacks. For example, “Fix the crash when opening the” fits a six-word limit but leaves out what crashes. Can someone scanning similar titles identify the right thread later? Use supplied real captures for model output. A passing length test alone cannot answer that question.
- For each problem, give the expected and actual outcome, evidence and concrete cost to the user. Apply the existing severities by impact. Keep matters of taste separate from defects and flag open choices for the user.
