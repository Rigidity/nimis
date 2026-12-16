---
name: review-loop
description: Take a piece of nimis work (an issue, a feature, a bug fix, a follow-up to an open PR) all the way to a reviewed PR that passes nimis's checks, running rounds of independent code review and fixing what they find, without the user having to ask for each review pass. Use this whenever the user asks to implement something "with reviews", to "drive this to completion", "review until clean", "keep reviewing and fixing", "take this through review", or hands over a task in the nimis repo and expects a finished, reviewed PR rather than a first draft, even if they don't say "review loop". Not for a one-off review of an existing diff with no fix loop; use code-review for that.
---

# Review loop

The user's usual workflow is: an agent implements something, then the user asks for a review pass, the agent fixes the findings, and this repeats until the work is clean. This skill runs that loop for them. In nimis, the things worth catching are the ones that hurt the user's own machine and money: a git command that loses work in one of their repositories, a Claude Code session that runs (and spends) when it shouldn't or never stops, an approval that's left hanging, a thread whose state is wrong after a restart, and UI that shows something other than what happened.

The loop is: **scope and write the brief → implement → review → verify and fix → repeat until a stop condition → final checks → commit, PR and report.**

## MCP parity throughout the loop

Follow [MCP-PARITY.md](../../../MCP-PARITY.md). This rule takes precedence over provisional decisions, automatic fixes, stopping conditions and shipping instructions below. Preserve equivalent MCP exposure and backend authorization for equivalent scope, consent and ownership. Include positive and denied cases for new tools. Have an independent reviewer inspect permissions, including any changed or removed guards.

Before adoption and after each push run the trusted-base comparison documented there. Record the base, head, changed guard paths, coverage and impact in the brief, PR and report. Inspect every flagged edit. Treat missing verification as unresolved. Apply the user decision rules there across revisions and delegation. Never treat an uncovered exception or weaker protection as a provisional choice.

## 1. Scope the work and write the state file

Read the source first: `gh issue view <n> --comments` or `gh pr view <n> --comments`, plus the code it touches. Read `CLAUDE.md` and `README.md`; they describe the layout, the conventions, and the browser sandbox.

**Tracking issues.** If the issue lists several independent items, don't put them all on one branch. Do the items the request points to. If it names only the issue, ask which items: that's the one question worth asking up front, since a wrong guess wastes the whole run. Give each item its own branch, state file and loop, stack the branches with `gh stack`, and link the issue with "Part of #n" rather than "Closes #n".

**Open choices.** The user prefers that you make decisions and bring them up at the end, rather than stopping to ask. When the source leaves open anything on the reviewer brief's "for the user" list (UX and copy, what nimis does in the user's repositories, permission and cost defaults, the database schema, new dependencies, scope), make the call: pick what fits the issue's intent and the neighbouring code, and the more conservative option when it's close. Record it under Decisions as provisional (see the template), and keep going. Ask up front only when no reasonable choice exists, such as an issue whose goals contradict each other.

**Follow-ups to an open PR.** Do what the user asked; if they didn't say, continue on their own `rigidity/` branches and stack on anyone else's. Base is set so that reviewers see only the new work.

- _Continuing on the PR's branch_ (`gh pr checkout <n>`): keep its branch name, set Base to the commit the follow-up starts from, and push to that PR in section 7.
- _Stacking on top_: if the PR is already in a stack, `gh stack checkout <pr-branch>`; otherwise `gh pr checkout <n>` first, so its branch exists locally at the PR's head, then adopt it with `gh stack init <pr-branch>`. Then `gh stack add rigidity/<slug>`. Base is the parent branch, which stays right after a restack. The new branch gets its own PR in section 7, linking the original.

The state file is the memory of the loop. Reviewers start with fresh context, and after a few rounds the implementer's own context is long, so without it later rounds re-raise settled points or undo earlier decisions. Write it to the session scratchpad (not the repo), at `<scratchpad>/review-loop/<branch-slug>.md`. Every review round reads it, and every fix round updates it.

```markdown
# <short title>

## Brief (shared with reviewers)

- Goal: <what this change must achieve, in the user's terms>
- Serves: <issue/PR link>
- Base: <origin/main, the parent branch in a gh stack, or the commit a PR follow-up starts from>
- Branch: <rigidity/...>
- Decisions: <each decision and why, noting who made it: the issue, the user, or the implementer. Mark choices that are the user's to confirm as "provisional, for the user: X, because Y; the alternative is Z". Include new dependencies and schema migrations, and why.>
- Out of scope: <things deliberately left alone, and why>
- Settled: <points the user or the issue decided; not open for review. Always include the accepted design choices listed under "Settled by default" in references/reviewer-brief.md.>
- Previously rejected: <findings the implementer rejected in earlier rounds: the claim and the evidence>
- How it was verified: <which sandbox flows, scripted backend checks or real-session runs cover the change, including actual visual states, revision, model if used, and gaps with reasons>

## Decisions for the user

- <each provisional decision: the options, what you picked and why, and what switching would take>

## Review log (implementer only)

### Round 1

- [confirmed, major] <finding> -> fixed in <commit>, regression test or check <where>
- [rejected] <finding> -> <evidence>
- [deferred] <finding> -> <why, and where it's recorded>
```

## 2. Implement

Work on a `rigidity/` branch (lowercase; never `Rigidity/`) created from a freshly fetched `origin/main`, unless you're continuing someone else's PR branch. The usual places:

- **The API between UI and backend.** `window.nimis` is the `NimisApi` type in `src/shared/types.ts`, and it's the only way the renderer reaches the backend. A new call touches four files: `NimisApi`, the handler in `src/main/api.ts`, the IPC bridge in `src/preload/index.ts`, and the HTTP bridge in `src/renderer/src/httpBridge.ts`. Missing the preload or HTTP bridge only fails at runtime, in one of the two hosts. Events the backend pushes are the `BackendEvent` union in the same file; transient ones (like `thread-partial`) are never stored.
- **Backend.** `src/main/backend.ts` owns threads, sessions, approvals and worktree setup; `db.ts` is the SQLite store (`node:sqlite`); `git.ts` wraps git; `runner.ts` drives a Claude Code session through the Agent SDK. None of these may import `electron`, or the sandbox can't run them. Schema changes are a new entry appended to `MIGRATIONS` in `db.ts`; never edit one that has shipped, since users' databases have already run it.
- **Agent SDK.** Check field and option names against `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` rather than memory; the SDK moves fast. A new kind of SDK message the UI depends on also needs `src/sandbox/fakeRunner.ts` to emit it for scripted functional coverage.
- **Git.** Call git through `git()` / `execFile` with an argument array, never a shell string. Anything that removes things in the user's repository must refuse to lose work: `git worktree remove` without `--force`, `git branch -d` not `-D`.
- **Electron.** `src/main/index.ts` (window, IPC wiring) and `src/preload/` (sandboxed, built as CommonJS). Keep `contextIsolation` and `sandbox` on, and keep opening external links in the browser.
- **UI.** React in `src/renderer/src`: `App.tsx` (sidebar, thread view, new-thread page, settings), `Timeline.tsx` (turning stored events into messages and tool calls), `state.ts` (live state from backend events). Build with the shadcn/ui components in `components/ui` and the AI Elements in `components/ai-elements`, Tailwind classes, and the theme tokens in `styles.css` (including `success`, `warning` and `info`), rather than new CSS. `CLAUDE.md` says how to add shadcn and AI Elements components and the fix-ups each needs.
- **Sandbox.** `src/sandbox/server.ts` serves the real backend over HTTP; `fakeRunner.ts` is the scripted agent, driven by trigger words in the message (`tool`, `tools`, `agent`, `slow`, `fail`, `apierror`, `crash`, `long`; the README lists what each does). Add triggers for nonvisual regression checks only.

**Tests.** Vitest (`npm test`), with tests next to the file as `*.test.ts`. `src/test/helpers.ts` builds temporary git repositories (including a clone whose local `main` is behind its remote) and a `Backend` driven by `FakeRunner` at a fraction of its delays, on a temporary database. The existing suites show the patterns: `src/main/backend.test.ts` (thread, turn, approval and restart flows), `src/main/git.test.ts` (worktrees and branch removal against real repositories) and `src/renderer/src/timelineItems.test.ts` (how stored events become timeline rows and tool states; keep that logic in `timelineItems.ts`, free of React, so it stays testable). For behaviour only visible in the UI, the regression check is a sandbox flow: write its steps under "How it was verified" in the Brief.

Start with the simplest design that meets the brief. Before extending an abstraction, consider simplifying or removing it. Record the concrete failure that justifies extra machinery under Decisions. Reuse existing helpers where they fit, including `cn` from `@/lib/utils`, the `upsertProject` / `upsertThread` helpers in `state.ts`, `createHandlers` in `api.ts`, and the existing shadcn and AI Elements components. A feature that the desktop app and the sandbox both host needs to work in both.

Commit before the first review round, so each round's fixes are a separate diff.

## 3. Review rounds

Before each launch check existing assignments and results for the same scope, base and head SHAs and focus. Wait for matching work and reuse qualifying coverage without duplicating it. For each required new review, use a **fresh provider-native subagent** with only the brief and assigned instructions. On Codex use `spawn_agent` (set `fork_turns: "none"` when available). On Claude Code use Agent (`general-purpose`, `run_in_background: false`). Pin both SHAs in the prompt and diff commands. Require read-only review without delegation.

Launch in parallel up to available capacity. Collect each result and release finished reviewers where supported (e.g. Codex `close_agent` if available). Reuse slots, never reviewer context across rounds. If capacity is limited, run remaining focuses in parallel batches on the same revisions unless stricter instructions require simultaneous review. Finish the round before editing. Never substitute Nimis `create_thread` or another session for a native reviewer. If native tools, fresh context or capacity remain unavailable, report missing independent coverage by focus, reason and SHAs to the coordinator or user. Leave any fallback to the coordinator within the user's instructions. Self-review cannot count as independent or make an incomplete round clean.

In each regular round assign one reviewer per focus, subject to the small-diff rule below:

1. **Correctness**: lost work in the user's repositories, sessions that run, spend or hang when they shouldn't, approvals or state that go wrong across interrupts and restarts, the two hosts (Electron and sandbox) disagreeing, and UI that shows or does the wrong thing.
2. **Tests and verification**: whether a test or a recorded sandbox check would catch a regression in each behaviour the change adds, and whether visual evidence follows CLAUDE.md.
3. **Simplification and reuse**: independently challenge what the change needs, including assumptions inherited from existing code.
4. **User experience (UX)**. Whenever the change affects what users see, understand or can do, add a separate independent UX reviewer in parallel in the same round, even for a one-line fix. Include backend-generated content, defaults and failure paths. Ask them to challenge assumptions and judge the outcome of the user's task using the UX checklist. For internal changes with no user-facing effect, skip this reviewer.

For a small diff (roughly under 100 changed lines), combine focuses 1–3 in one reviewer. Keep UX separate when applicable. Decide from the full diff each round. Record the workflows exercised, evidence and coverage gaps in the Brief even when UX has no findings. Carry gaps and their reasons into the PR and report. Use the same verification, severity and stopping rules for UX. The final correctness-only check in section 5 stays correctness-only.

Build each prompt from [references/reviewer-brief.md](references/reviewer-brief.md), which holds the template, the nimis checklist for each focus, the severities, which choices are for the user, and the accepted design choices. Give reviewers the Brief section, the pinned base and head SHAs, and the focus, and nothing else: not your summary of the change, your reasoning about why it's correct, or the review log. They read the diff (`git diff <base-sha>...<head-sha>`) and form their own view, and that independence is what makes a round worth running. From round 2 they still review the whole diff against the base, since fixes break things elsewhere; name the areas that changed since the last round so they look closely there.

Use the same native routing for every round, including the final correctness-only check.

## 4. Verify, then fix

Reviewers are sometimes confidently wrong. Before acting on a finding, check it, cheapest way first:

- **A claim about types or wiring**: `npm run typecheck` often settles it.
- **A claimed bug in logic**: write the failing test first (section 2); for a quick look before that, a scratch script in `<scratchpad>/review-loop/scratch/` run from the repo root with `npx tsx <script>.mts`, which can build a `Store` and a `Backend` with `FakeRunner` against a temporary database and a temporary git repository. Give it the `.mts` extension (outside the repo, a `.ts` file is treated as CommonJS and top-level `await` fails) and import the repo's modules by absolute path. Never point one at the user's real nimis database (`~/Library/Application Support/nimis`) or a real project.
- **A claimed UI bug**: for visual review, follow "Testing UI changes" in `CLAUDE.md` throughout the loop. Use `npm run sandbox` in a fresh directory with real data and models via normal app flows. Reserve the fake sandbox for separate nonvisual checks. Never launch Electron. If a state can't be checked safely, record the gap and reason, even if code inspection settles the finding.
- **A claim that depends on the real Agent SDK** (message shapes, streaming, permissions, resume): check `sdk.d.ts` first. Run a real session only if that can't settle it, using `claude-haiku-5-5`, a throwaway repository in the scratchpad and a prompt that finishes in one or two turns, and report what it cost.
- **A claimed missing test**: check whether an existing test or recorded sandbox check already covers it.
- **A simplification**: verify that reuse, deletion or a documented limitation still meets the brief and preserves existing commitments, permissions, checks and reviews. Leave scope changes to the user.
- **A finding marked "for the user"**: it's confirmed if the choice really is open: neither the source nor Settled answers it. Handle it as in section 5.

A finding you can't reproduce is rejected unless you can see from the code that it's right.

Mark each finding in the review log as **confirmed**, **rejected** (with the evidence), or **deferred** (real but out of scope, with where it's recorded), and add rejected ones to the Brief's Previously rejected list and deferred ones to Out of scope, so later rounds don't raise them again. Fix every confirmed blocker and major finding, and minor ones when they're cheap. Each confirmed correctness finding gets a regression test, or a sandbox check written into "How it was verified" when it's only visible in the UI. Nits are optional.

Then run `npm run typecheck` and `npm test`, rerun the sandbox flows for what you touched, update the Brief, and commit (section 7). Restart the sandbox after changing anything under `src/main` or `src/sandbox`; renderer changes hot-reload.

## 5. When to stop

- **Incomplete**: if a required review fails or remains unavailable, verify and address any findings received. Critically self-review the full diff against scope and base for regressions, edge cases and test gaps, fixing and retesting until clear. Report the independent gaps and respect all outstanding review gates.
- **Clean**: a round with independent coverage of every required focus and no confirmed findings at major or above. Stop there; never start a round just for minor findings or nits.
- **No progress**: the rounds are going in circles. Stop after fixing a round's findings if any of these holds:

  - a confirmed finding is the same defect, in the same code, as one that an earlier round fixed, and that round's fix was a real attempt at it (not one the round knowingly left partial). A different bug in the same area doesn't count;
  - the fixes are trading bugs back and forth: for three rounds in a row, every confirmed major-or-above finding is a regression that the previous round's fixes caused (it broke something that worked before the fix), and the fixes keep circling the same tension (fixing A breaks B, fixing B breaks A). New code having bugs of its own is normal and doesn't count: a finding that a fix is incomplete, misses an edge case or lacks a test is progress, so fix it and keep going;
  - from round 5 on, the count of confirmed major-or-above findings went up in each of the last three rounds (for example 1, 2, 3, 4). A count that holds steady or wobbles doesn't count: rounds that each find and fix different real issues are making progress.

  Don't stop on a hunch that the loop is circling: check the signal against the review log, and when it's borderline, run another round. Say in the report which signal held and the findings that tripped it. A loop that circles usually has a design problem that another round won't fix, and the user should look.

- **Out of rounds**: stop after round 10 (or the limit the user gave) even if findings remain, and list them in the report.

Before stopping for no progress or out of rounds, if the last round's fixes were more than trivial, run one more round with only the correctness reviewer, to check the fixes; fix what it confirms and report it, without another round.

Whatever the stop, still run the final checks and open or update the PR, so the user has the work in hand.

**Decisions during the loop.** These don't end the loop or interrupt the user. When a confirmed finding raises a choice that's the user's to confirm (the list is in the reviewer brief), make it as in section 1: keep the current choice or switch, whichever the evidence favours, record it under Decisions as provisional so later reviewers don't raise it again, and add it to Decisions for the user. A reviewer's new argument against a provisional decision goes into that entry, so the user sees both sides. The PR and the report carry every provisional decision, and the user picks at the end.

## 6. Final checks

nimis has no CI yet, so these are the whole gate. Fix anything they report:

```bash
npm ci            # only if package.json or package-lock.json changed
npm run typecheck
npm run build
npm test
```

- **Functional pass.** If anything under `src/renderer`, `src/main` or `src/sandbox` changed, restart `npm run sandbox:fake` in its own disposable folder and rerun scripted nonvisual flows plus the core path in the demo project (create a worktree thread, approve a tool call, send a follow-up, stop a turn and delete the thread with its worktree).
- **Visual pass.** Separately rerun the visual flows against the final revision using the real sandbox procedure in `CLAUDE.md`, including both themes for styling changes. Follow "Screenshots in PRs" for visible changes. Check image privacy before publication and list uncovered states and reasons in both PR and report. Stop any servers you started as described in `CLAUDE.md`.
- **Dependencies.** For a new dependency, check it's pinned to an exact version like the rest of `package.json`, and that it's needed at runtime (`dependencies`) or only for building and types (`devDependencies`).
- **Not checkable here.** Electron-only behaviour, a packaged build (there is no packaging step yet), and anything platform-specific beyond macOS. Say in the report which of these the change touches.
- If these checks led to changes beyond formatting, say so in the report, since no reviewer saw them.
- Report any check that failed for reasons unrelated to the change rather than calling the run clean.

## 7. Commits, PR and report

**Commits.** One focused commit per logical change. Messages follow the git log: a plain sentence as the subject that says what changed ("Show unfinished tool calls as interrupted when the session has ended"), with a body when the why isn't obvious, or "Address review findings in <area>" with a `-` bulleted body when one round fixes several small things. No prefix like `feat:`. No AI attribution of any kind: no `Co-Authored-By`, no "Generated with" line.

**PR.** Push and open a PR, ready for review rather than a draft, with `gh pr create --base <branch>`, where the branch is Base without the `origin/` prefix (`main`, not `origin/main`), or push to the existing PR when continuing on its branch. The title follows the same style. The body says what changed and why, links the issue ("Closes #n", or "Part of #n" for a tracking issue) or the PR it follows up, says how it was tested (the checks, the sandbox flows, and any real-session runs with their cost), shows verified screenshots and discloses any gaps for visible UI changes (see "Screenshots in PRs" in `CLAUDE.md`), and lists the provisional decisions for the user. The repo has no BugBot, so end the body with a risk assessment in a `> [!NOTE]` callout: a bolded **Low Risk**, **Medium Risk** or **High Risk**, one or two sentences on what could break (the user's repositories, their Claude spend, their nimis data) and what limits it, and a short overview of the changes grouped by area. For stacked work, use `gh stack` rather than setting PR bases by hand: `gh stack submit --auto --open` creates the PRs with generated titles (without `--open` they're drafts), so set each title and body afterwards with `gh pr edit <n> --title ... --body ...`.

**Conflicts with the base.** Nimis can start up to three paid attempts per unresolved conflict on linked implementation PRs when automatic resolution is enabled. Snooze, pauses, holds, stops, revocations and permissions still apply. Check the live PR, ownership, assignment, local changes and both revisions before editing or pushing. Resolve only within the authorized scope. Ask immediately if unsafe or ambiguous. A notification grants no push or merge permission.

- `git fetch`, then bring the base in the way the branch already does: merge `origin/main` (or the parent branch) into it if it has merge commits from the base, else rebase onto it. In a `gh stack`, use `gh stack rebase` rather than rebasing branches by hand, then `gh stack push`.
- Resolve each conflict by reading both sides: keep the base's change and re-apply this branch's intent on top of it, rather than picking one side wholesale. A migration appended to `MIGRATIONS` on both sides keeps both, the base's first, renumbering nothing that has shipped.
- Rerun `npm run typecheck`, `npm test` and `npm run build`; for a resolution that changed behaviour (not just text next to text), rerun the sandbox flows it touches, and, if the resolution was more than mechanical, one correctness review round against the new base.
- Push (a rebase with `git push --force-with-lease`), and say in a PR comment what the resolution changed, if anything beyond taking both sides.
- If you can't resolve a conflict without guessing at what someone else's change meant, stop and say so: that's the user's call.

**Report.** End with this, in the reply to the user:

```markdown
## <title> — <PR link>

<two or three sentences: what was done, and what the user should look at first>

### Review rounds

- Round 1: <n> findings, <n> confirmed. Caught: <the substantive ones, one line each>
- Round 2: ...
- Stopped because: <clean / incomplete (missing focuses, reasons and SHAs) / no progress (which signal) / out of rounds>

### Rejected findings

- <finding> — <why it was rejected>

### Left for you

- <each provisional decision: what you picked and why, the alternatives, and what switching would take>
- <confirmed findings left unfixed, if the loop stopped for no progress or ran out of rounds>

### Checks

<each final check and whether it passed; the sandbox flows that were run; real-session runs and their cost; what couldn't be checked outside Electron>
```

Keep the state file until the user has seen the report; it's the place to look if they ask why something was decided.
