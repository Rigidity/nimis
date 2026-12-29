import { describe, expect, it } from "vitest";
import {
  findJiraSite,
  githubDetails,
  type LinkContext,
  type LinkRecord,
  linksInBranch,
  linksInToolCall,
  linksInPrompt,
  callsOffWork,
  givesWork,
  refusesFixes,
  holdsPrWork,
  scopedConflictPause,
  mayLink,
  mergeLink,
  normalizeJiraSite,
  parseGitHubRemote,
  parseLinkTarget,
  pickGitHubRepo,
  shellCommands,
} from "./links";
import { referenceText, replyBlock } from "@shared/messageRefs";
import { withSenderNote } from "@shared/threadRefs";

const ctx: LinkContext = { repo: "acme/app", jiraSite: "" };
const withJira: LinkContext = { ...ctx, jiraSite: "https://acme.atlassian.net" };

const refs = (text: string) => linksInPrompt(text).links.map((l) => `${l.kind} ${l.ref} ${l.role}`);
const bash = (command: string, result = "", c = ctx) => linksInToolCall({ name: "Bash", input: { command } }, result, c).links;

it("reads what a message that quotes another asks for from its own words", () => {
  const quote = (text: string) => ({ threadId: "t", seq: 1, title: "Work", author: "Claude", sent: "Tue, Dec 22, 2026, 3:14 PM EST", text });
  expect(holdsPrWork(`${replyBlock(quote("Pushing now."))}\n\nStop`)).toBe(true);
  expect(holdsPrWork(replyBlock(quote("stop")))).toBe(false);
  expect(holdsPrWork(`${replyBlock(quote("stop"))}\n\nWhy?`)).toBe(false);
  expect(scopedConflictPause(`${replyBlock(quote("Resolving."))}\n\nPause conflict resolution on acme/app#4`)).toEqual({ pr: "acme/app#4" });
  const pr = "https://github.com/acme/app/pull/12";
  expect(refs(withSenderNote(`Look into ${referenceText(quote(`Opened ${pr}`))}`, "id"))).toEqual([]);
  expect(refs(withSenderNote(`Finish ${pr}`, "id"))).toHaveLength(1);
});

it("tells messages that give work from ones that stop it, erring towards a stop", () => {
  for (const text of ["stop", "Hold.", "please stop", "Stop it now!", "ok, hold on a sec", "wait", "Wait, stop!", "hang on", "not yet", "quit", "never mind", "thanks", "Thank you!",
    "stop, please", "stop, thanks", "Stop. Wait.", "Stop and wait for me", "Stop what you're doing", "Hold on, I need to think", "Stop. Don't do anything else until I'm back.", "Stop, I'll do it myself", "could you stop please",
    "Let's stop here", "You can stop now", "I need you to stop", "yes, stop", "No, stop, don’t touch it", "don't start anything", "no more changes please", "Stop. Fix the build first.",
    "Don’t push yet", "dont push", "don't commit or push", "Fix the tests, but do not push", "Fix the tests without pushing", "pause conflict resolution", "Stop resolving conflicts on acme/app#4",
    "Please stop resolving conflicts", "stop fixing the merge conflicts", "Fix the tests but don't resolve any conflicts", "Leave the conflicts alone", "Turn off conflict resolution", "no conflict resolution please", "skip the conflicts", "no pushing",
    "Don't make any more changes", "don't proceed", "you need to stop", "Claude, stop", "hmm, wait", "do nothing for now", "that's all for now", "Is conflict resolution paused?", "I'll resolve the conflicts myself",
    "don't resume conflict resolution", "Keep conflict resolution paused", "/compact", "/compact keep the plan", "/context",
    "no", "Nope.", "pls stop", "No - stop", "ok… stop", "Claude: stop", "**stop**", "“stop”", "yeah stop", "whoa, stop", "great, stop there", "will you stop", "Perfect, stop", "Everyone stop", "that is all", "forget it", "I don't want you to push", "Fix it, but you shouldn't push", "Avoid pushing", "Fix the tests and avoid resolving conflicts", "Don't auto-resolve conflicts", "leave it for now", "Keep it local, no push", "Fix it, but no push yet", "Fix it but don't push until I say so", "Don't push until the tests pass", "don't", "please don't", "not now", "We should stop", "I think you should stop", "I want to stop here for today", "Can we stop?", "no need to resolve conflicts, just fix the tests", "no merge conflict resolution", "no fixing conflicts", "don't push to the feature branch", "Don’t ship it", "do not land this yet", "Do the docs, I'll handle the merge conflicts"])
    expect([text, givesWork(text)]).toEqual([text, false]);
  for (const text of ["", "continue", "yes", "ok, go ahead", "please push", "don't stop", "Rerun the tests, then stop the server", "No, use the other file", "Thanks, now fix the tests", "Don't use mocks", "Don't change the API, just fix the tests", "Never push to main, but fix the tests", "Leave it as a draft and fix the lint", "no, fix the conflicts", "/review-loop",
    "Resolve the conflicts", "Why did the build stop?", "Push it and fix the conflicts", "I need you to fix the build", "Fix the tests and never push directly to the main branch", "Fix it, but don't push to `main`", "Fix it and don't push to origin main", "Fix it but don't push it to main", "Fix it, never push --force", "Fix it and don't push until CI passes", "Fix it, but don't push until the unit tests are green", "Fix it and never push without running the tests", "Fix the bug where no push notifications arrive", "Fix the crash when users don't push the button", "Great, now fix the tests", "**Fix the tests**", "Fix it, but don't push the .env file",
    "Rebase and make sure there are no conflicts", "Merge main in so there are no conflicts, then push", "Check there are no merge conflicts and finish the tests", "Fix it and leave no conflicts", "There are no merge conflicts, ship it", "Fix the bug where we don't handle conflicts", "Make sure the branches don't conflict", "Don't leave any conflicts behind", "Don't ignore the conflicts"])
    expect([text, givesWork(text)]).toEqual([text, true]);
  // Refusals last, unlike a stop.
  expect(["stop", "Hold!", "pause", "Is conflict resolution paused?", "don't stop resolving conflicts", "Make sure there are no conflicts", "Don't push until the tests pass"].filter(refusesFixes)).toEqual([]);
  expect(["do not push", "Don't push.", "stop resolving conflicts", "pause conflict resolution"].every(refusesFixes)).toBe(true);
});

it("takes a message as calling off the work only if it asks to stop or wait", () => {
  for (const text of ["stop", "Stop. Don't do anything else.", "hmm, wait", "Hold off on that", "Hold off. Main is red.", "Actually, stop now please", "never mind, thanks", "never mind", "that's enough", "please don't continue", "/clear"])
    expect([text, callsOffWork(text)]).toEqual([text, true]);
  for (const text of ["Thanks!", "That's all, thanks!", "Great, thank you.", "Perfect, thanks", "No", "nope", "ok", "/compact", "/status", "Don't push until the tests pass", "Don't merge yet", "don't", "What's left?", "Cancel button should be red", "Wait for CI to pass, then ship it", "Pause the animation on hover too", "Actually, wait, also fix the typo", "Stop the dev server when you're done", "Hold the toast for 5 seconds", "No more than three lines please", "Rerun the tests, then stop the server"])
    expect([text, callsOffWork(text)]).toEqual([text, false]);
});

describe("parseGitHubRemote", () => {
  it("reads https and ssh remotes", () => {
    expect(parseGitHubRemote("https://github.com/acme/app.git")).toBe("acme/app");
    expect(parseGitHubRemote("https://github.com/acme/app")).toBe("acme/app");
    expect(parseGitHubRemote("https://token@github.com/acme/app.git")).toBe("acme/app");
    expect(parseGitHubRemote("git@github.com:acme/my.app.git")).toBe("acme/my.app");
    expect(parseGitHubRemote("ssh://git@github.com/acme/app.git\n")).toBe("acme/app");
  });

  it("ignores other hosts and local paths", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/app.git")).toBeNull();
    expect(parseGitHubRemote("/Users/me/origin.git")).toBeNull();
  });
});

describe("pickGitHubRepo", () => {
  const origin = { name: "origin", url: "git@github.com:me/app.git" };
  const upstream = { name: "upstream", url: "https://github.com/acme/app.git" };

  it("uses the repository gh would: set-default, then upstream, github, origin", () => {
    expect(pickGitHubRepo([origin])).toBe("me/app");
    expect(pickGitHubRepo([origin, upstream])).toBe("acme/app");
    expect(pickGitHubRepo([{ ...origin, ghResolved: "base" }, upstream])).toBe("me/app");
    expect(pickGitHubRepo([origin, { ...upstream, ghResolved: "other/app" }])).toBe("other/app");
    expect(pickGitHubRepo([{ name: "upstream", url: "https://gitlab.com/x/y" }, origin])).toBe("me/app");
    expect(pickGitHubRepo([])).toBeNull();
  });
});

describe("linksInPrompt", () => {
  const fromAgent = (text: string) => withSenderNote(text, "16ba5570");

  it("links nothing the user typed: a mention says nothing about what the thread does", () => {
    for (const text of [
      "Fix https://github.com/acme/app/issues/3 and update https://github.com/acme/app/pull/4/files",
      "Please review https://github.com/acme/app/pull/4",
      "Work on issue #12 and other/lib#7",
      "This fixes #5, closes #6 and resolves #7",
      "Can you review PR #12?",
      "Do https://acme.atlassian.net/browse/CLD-12 then https://jira.example.com/browse/OPS-3",
      "Implement CLD-1234 please",
    ]) {
      expect(refs(text), text).toEqual([]);
    }
  });

  it("still learns an Atlassian site from what the user typed", () => {
    expect(linksInPrompt("Do https://acme.atlassian.net/browse/CLD-12").jiraSite).toBe("https://acme.atlassian.net");
    expect(linksInPrompt(fromAgent("Do https://acme.atlassian.net/browse/CLD-1")).jiraSite).toBe("https://acme.atlassian.net");
  });

  describe("in a prompt another thread's agent wrote", () => {
    it("links only the first GitHub or Jira URL, leaving background mentions alone", () => {
      const prompt = fromAgent(
        [
          'Implement Jira ticket CLD-2626 (https://acme.atlassian.net/browse/CLD-2626), "Fill the clear signing test gaps". Open a ready-for-review PR.',
          "- Regression test adapted from the SEC-367 PoC. Coordinate with CLD-2441. Out of scope: CLD-2291.",
          "- Open PR xch-dev/chia-wallet-sdk#596 (CLD-2622) also touches clear signing; avoid conflicts with PR #596.",
          "- Take a fresh critical look and budget review rounds. See https://github.com/xch-dev/chia-wallet-sdk/pull/596.",
        ].join("\n"),
      );
      expect(refs(prompt)).toEqual(["jira CLD-2626 implementing"]);
    });

    it("takes no #n, owner/repo#n or bare key, only URLs", () => {
      const quoted = fromAgent('Its prompt said "avoid conflicts with PR #596" and "finding #11 / SC-7". Links: CLD-2625; xch-dev/chia-wallet-sdk#596 as issue.');
      expect(refs(quoted)).toEqual([]);
    });

    it("takes the first URL by position, a PR with its own sentence's role", () => {
      expect(refs(fromAgent("Implement https://acme.atlassian.net/browse/CLD-1. Its PR https://github.com/acme/app/pull/9 needs review."))).toEqual([
        "jira CLD-1 implementing",
      ]);
      expect(refs(fromAgent("Review https://github.com/acme/app/pull/9. It's for https://acme.atlassian.net/browse/CLD-1."))).toEqual([
        "github-pr acme/app#9 reviewing",
      ]);
      expect(refs(fromAgent("Fix https://github.com/acme/app/pull/9. Budget two review rounds."))).toEqual(["github-pr acme/app#9 implementing"]);
      expect(refs(fromAgent("Can you review?\nhttps://github.com/acme/app/pull/5"))).toEqual(["github-pr acme/app#5 implementing"]);
      // Only a PR is reviewed; an issue is worked on whatever the sentence says.
      expect(refs(fromAgent("Review https://github.com/acme/app/issues/3 and fix it."))).toEqual(["github-issue acme/app#3 implementing"]);
    });

    it("doesn't take 'preview', 'ready for review' or 'review' in a URL for a review", () => {
      expect(refs(fromAgent("preview https://github.com/acme/app/pull/4"))).toEqual(["github-pr acme/app#4 implementing"]);
      expect(refs(fromAgent("Finish https://github.com/acme/app/pull/4 and mark it ready for review."))).toEqual(["github-pr acme/app#4 implementing"]);
      expect(refs(fromAgent("Fix https://github.com/acme/review/pull/4"))).toEqual(["github-pr acme/review#4 implementing"]);
    });

    it("ignores code blocks and URLs in inline code: an example URL, a log, a command", () => {
      expect(refs(fromAgent("Make chips for URLs like `https://github.com/acme/app/issues/3`, and fix https://github.com/acme/app/issues/9"))).toEqual([
        "github-issue acme/app#9 implementing",
      ]);
      expect(refs(fromAgent("The log says:\n```\nfetching https://github.com/acme/app/pull/4\n```\nFix https://github.com/acme/app/issues/5"))).toEqual([
        "github-issue acme/app#5 implementing",
      ]);
      // "review" in a log doesn't make the prompt a review.
      expect(refs(fromAgent("Fix https://github.com/acme/app/pull/4. Log:\n```\nreview failed\n```"))).toEqual(["github-pr acme/app#4 implementing"]);
    });
  });
});

describe("parseLinkTarget", () => {
  it("reads every form a link can be typed in", () => {
    expect(parseLinkTarget(" https://github.com/acme/app/pull/4 ", ctx)).toMatchObject({ kind: "github-pr", ref: "acme/app#4" });
    expect(parseLinkTarget("https://github.com/acme/app/issues/4#issuecomment-1", ctx)).toMatchObject({ kind: "github-issue", ref: "acme/app#4" });
    expect(parseLinkTarget("other/lib#7", ctx)).toMatchObject({ kind: "github-issue", ref: "other/lib#7", url: "https://github.com/other/lib/issues/7" });
    expect(parseLinkTarget("#12", ctx)).toMatchObject({ ref: "acme/app#12" });
    expect(parseLinkTarget("https://acme.atlassian.net/browse/CLD-9?focusedId=1", ctx)).toEqual({
      kind: "jira",
      ref: "CLD-9",
      url: "https://acme.atlassian.net/browse/CLD-9",
    });
    expect(parseLinkTarget("cld-9", ctx)).toEqual({ kind: "jira", ref: "CLD-9", url: null });
    expect(parseLinkTarget("CLD-9", withJira)).toMatchObject({ url: "https://acme.atlassian.net/browse/CLD-9" });
  });

  it("rejects anything else", () => {
    expect(parseLinkTarget("#12", { repo: null, jiraSite: "" })).toBeNull();
    expect(parseLinkTarget("hello", ctx)).toBeNull();
    expect(parseLinkTarget("https://example.com/pull/4", ctx)).toBeNull();
  });
});

describe("Jira sites", () => {
  it("normalizes what the user types", () => {
    expect(normalizeJiraSite("acme.atlassian.net")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://ACME.atlassian.net/")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://acme.atlassian.net/browse/CLD-1")).toBe("https://acme.atlassian.net");
    expect(normalizeJiraSite("https://example.com/jira/")).toBe("https://example.com/jira");
    expect(normalizeJiraSite("  ")).toBe("");
    expect(normalizeJiraSite("not a site")).toBeNull();
    expect(normalizeJiraSite("ftp://acme.atlassian.net")).toBeNull();
  });

  it("finds an Atlassian Cloud site in text", () => {
    expect(findJiraSite('{"self":"https://Acme.atlassian.net/rest/api/3/issue/1"}')).toBe("https://acme.atlassian.net");
    expect(findJiraSite("https://acme.atlassian.network")).toBeNull();
  });
});

describe("linksInBranch", () => {
  const key = (branch: string, projects: string[]) => linksInBranch(branch, new Set(projects), withJira).links.map((l) => l.ref)[0] ?? null;

  it("takes an uppercase key, or a lowercase one in a Jira project already linked", () => {
    expect(key("rigidity/CLD-1234-fix", [])).toBe("CLD-1234");
    expect(key("nimis/cld-1234-fix-abc123", ["CLD"])).toBe("CLD-1234");
    expect(key("nimis/fix-2-bugs-abc123", ["CLD"])).toBeNull();
    expect(key("nimis/cld-1234-fix", [])).toBeNull();
    expect(key("nimis/UTF-8-support", [])).toBeNull();
    expect(linksInBranch("x/CLD-1", new Set(), withJira).links).toEqual([
      { kind: "jira", ref: "CLD-1", url: "https://acme.atlassian.net/browse/CLD-1", role: "implementing" },
    ]);
  });
});

describe("shellCommands", () => {
  it("splits command lines and removes quotes", () => {
    expect(shellCommands(`cd "my dir" && gh pr view 12 --json title | jq '.title'; echo $(gh issue view 3)`)).toEqual([
      ["cd", "my dir"],
      ["gh", "pr", "view", "12", "--json", "title"],
      ["jq", ".title"],
      ["echo"],
      ["gh", "issue", "view", "3"],
    ]);
  });

  it("skips heredoc bodies, whatever quotes they hold", () => {
    expect(shellCommands("cat > /tmp/a.md <<EOF\nthe thread's \"body\nEOF\ngh pr view 1")).toEqual([
      ["cat", ">", "/tmp/a.md"],
      ["gh", "pr", "view", "1"],
    ]);
    expect(shellCommands("cat <<'EOF' > a\nit's $(x)\nEOF\necho ok")).toEqual([["cat", ">", "a"], ["echo", "ok"]]);
    expect(shellCommands('cat <<"END" | wc -l\ndon\'t\nEND\necho ok')).toEqual([["cat"], ["wc", "-l"], ["echo", "ok"]]);
    expect(shellCommands("cat<<\\EOF\n'\nEOF\necho ok")).toEqual([["cat"], ["echo", "ok"]]);
  });

  it("ends a heredoc only at a line that is exactly its delimiter, after leading tabs for <<-", () => {
    expect(shellCommands("cat <<EOF\n EOF\nEOF \nEOFX\nEOF\necho ok")).toEqual([["cat"], ["echo", "ok"]]);
    expect(shellCommands("cat <<-EOF\n\tit's\n\t\tEOF\necho ok")).toEqual([["cat"], ["echo", "ok"]]);
    // Without the dash, a tabbed delimiter is body text, and an unclosed heredoc runs to the end.
    expect(shellCommands("cat <<EOF\n\tEOF\necho no")).toEqual([["cat"]]);
  });

  it("skips several heredocs started on one line, in order", () => {
    expect(shellCommands("paste <<A /dev/stdin 3<<-'B' && echo after\na's\nB\nA\nb's\n\tB\necho next")).toEqual([
      ["paste", "/dev/stdin", "3"],
      ["echo", "after"],
      ["echo", "next"],
    ]);
  });

  it("reads a here-string's word and arithmetic shifts as usual", () => {
    expect(shellCommands("cat <<< 'it''s'\necho ok")).toEqual([["cat", "its"], ["echo", "ok"]]);
    expect(shellCommands("cat <<<$x; echo ok")).toEqual([["cat", "$x"], ["echo", "ok"]]);
    // In arithmetic, `<<` is a shift, not a heredoc that would swallow the next lines.
    expect(shellCommands("echo $((1 << 2)) && (( x <<= 1 ))\ngh pr view 3")).toEqual([["echo"], ["1", "<<", "2"], ["x", "<<=", "1"], ["gh", "pr", "view", "3"]]);
    expect(shellCommands("echo $(( $(gh pr view 4 -q .n) << 1 ))\necho ok")).toEqual([["echo"], ["gh", "pr", "view", "4", "-q", ".n"], ["<<", "1"], ["echo", "ok"]]);
    // `((` that's nested subshells, which bash runs as commands.
    expect(shellCommands("((cd sub; gh pr view 2) | head)")).toEqual([["cd", "sub"], ["gh", "pr", "view", "2"], ["head"]]);
  });

  it("skips comments, and the quotes and heredoc markers in them", () => {
    expect(shellCommands("# it's done, write it with <<EOF\ngh pr view 8 # the PR's state\necho a#b")).toEqual([
      ["gh", "pr", "view", "8"],
      ["echo", "a#b"],
    ]);
    expect(shellCommands("cat <<EOF # body's next\nit's\nEOF\necho ok")).toEqual([["cat"], ["echo", "ok"]]);
    expect(shellCommands("echo $(date)#tag `date`#x; gh pr view 3")).toEqual([["echo"], ["date"], ["#tag"], ["date"], ["#x"], ["gh", "pr", "view", "3"]]);
  });

  it("finds commands in a double-quoted $(…), skipping a heredoc in it", () => {
    const command = 'git commit -m "$(cat <<\'EOF\'\nA 12" screen, it\'s "done\nEOF\n)" && gh pr edit 4 --body "$(gh pr view 4 -q .body)"';
    expect(shellCommands(command)).toEqual([
      ["git", "commit", "-m", "$(cat <<'EOF'\nA 12\" screen, it's \"done\nEOF\n)"],
      ["cat"],
      ["gh", "pr", "edit", "4", "--body", "$(gh pr view 4 -q .body)"],
      ["gh", "pr", "view", "4", "-q", ".body"],
    ]);
    // The edit comes first, so its link (implementing) is the one kept.
    expect(bash(command)).toMatchObject([{ ref: "acme/app#4", role: "implementing", upgrades: true }]);
    expect(shellCommands('echo "$((1 << 2))"\necho ok')).toEqual([["echo", "$((1 << 2))"], ["echo", "ok"]]);
  });
});

describe("gh commands after heredocs", () => {
  it("links a PR edited after a heredoc whose body has unbalanced quotes", () => {
    const command = [
      'C=85ce86b; U="https://github.com/acme/app/blob/$C"; cat > /tmp/pr109.md <<EOF',
      "First of a stack: the thread's provider moves behind an interface.",
      "",
      "## What changed",
      "![Shot]($U/shot.png?raw=true)",
      "EOF",
      "gh pr edit 109 --title \"Add a provider\" --body-file /tmp/pr109.md >/dev/null && gh pr view 109 --json isDraft,baseRefName,title -q '.title'",
    ].join("\n");
    expect(bash(command).map((l) => `${l.ref} ${l.role}`)).toEqual(["acme/app#109 implementing"]);
  });

  it("never links a gh command inside a heredoc body", () => {
    expect(bash("cat > notes.md <<'EOF'\ngh pr edit 5\ngh issue develop 6\nEOF\n")).toEqual([]);
    expect(bash("git commit -F - <<-EOF\n\tgh pr merge 5\n\tEOF\ngh pr view 7")).toMatchObject([{ ref: "acme/app#7" }]);
  });
});

describe("gh commands", () => {
  it("links the PR a gh pr command changes, and only fills in one it reads", () => {
    expect(bash("gh pr view 12")).toMatchObject([{ kind: "github-pr", ref: "acme/app#12", url: "https://github.com/acme/app/pull/12", existingOnly: true }]);
    expect(bash("gh pr diff 12 | head")).toMatchObject([{ existingOnly: true }]);
    expect(bash("gh pr checkout 12")).toMatchObject([{ existingOnly: true }]);
    expect(bash("gh pr edit 12 --body 'x'")).toMatchObject([{ role: "implementing", upgrades: true }]);
    expect(bash("gh pr merge 12 --squash")).toMatchObject([{ role: "implementing", upgrades: true }]);
    expect(bash("gh pr view 12")[0].upgrades).toBeFalsy();
  });

  it("only fills in an issue it reads, links one it makes a branch for as implementing, and ignores triage", () => {
    expect(bash("gh issue view 5 --comments")).toMatchObject([{ kind: "github-issue", ref: "acme/app#5", existingOnly: true }]);
    expect(bash("gh issue view 15 --json body -q .body")).toMatchObject([{ ref: "acme/app#15", existingOnly: true }]);
    expect(bash("gh issue develop 7 --checkout")).toMatchObject([{ kind: "github-issue", ref: "acme/app#7", role: "implementing", upgrades: true }]);
    expect(bash("gh issue develop --name rigidity/x -R other/lib 7")).toMatchObject([{ ref: "other/lib#7", role: "implementing" }]);
    expect(bash("gh issue develop --branch-repo me/fork 7")).toMatchObject([{ ref: "acme/app#7", role: "implementing" }]);
    // Listing an issue's branches only reads it; there -l is --list, not --label.
    expect(bash("gh issue develop -l 7")).toMatchObject([{ ref: "acme/app#7", existingOnly: true }]);
    expect(bash("gh issue develop 7 --list")).toMatchObject([{ ref: "acme/app#7", existingOnly: true }]);
    expect(bash("gh issue edit 59 --body-file /tmp/body.md")).toEqual([]);
    expect(bash("gh issue comment 5 --body 'Done'")).toEqual([]);
    expect(bash("gh issue close 5")).toEqual([]);
    expect(bash("gh issue reopen 5")).toEqual([]);
    expect(bash('gh issue create --title "x" --body "y"', "https://github.com/acme/app/issues/46\n")).toEqual([]);
  });

  it("links only the issue a thread develops, and only fills in one it reads, when it also files and edits them", () => {
    const command = [
      "gh issue view 15 --json body -q .body",
      'gh issue create --title "A" --body-file a.md',
      'gh issue create --title "B" --body-file b.md',
      "gh issue edit 47 --body-file b.md",
      "gh issue develop 21 --checkout",
    ].join(" && ");
    expect(bash(command, "https://github.com/acme/app/issues/46\nhttps://github.com/acme/app/issues/47\n").map((l) => `${l.ref} ${l.existingOnly ? "details" : l.role}`)).toEqual([
      "acme/app#15 details",
      "acme/app#21 implementing",
    ]);
  });

  it("lets a change in the same command line win over a read of the same PR", () => {
    expect(bash("gh pr view 12 --json state && gh pr merge 12 --squash")).toMatchObject([{ ref: "acme/app#12", role: "implementing", upgrades: true }]);
    expect(bash("gh pr view 12 --json state && gh pr merge 12 --squash")[0].existingOnly).toBeUndefined();
    expect(bash("gh pr merge 12 --squash && gh pr view 12")).toMatchObject([{ ref: "acme/app#12", role: "implementing" }]);
  });

  it("honours -R/--repo, URLs and flags that take values", () => {
    expect(bash("gh pr view -R other/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view 12 --repo=github.com/other/lib")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view -Rother/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("GH_REPO=other/lib gh pr view 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr review --body 'Looks good' 12 --approve")).toMatchObject([{ ref: "acme/app#12", existingOnly: true }]);
    expect(bash("gh pr view https://github.com/x/y/pull/3", "", { repo: null, jiraSite: "" })).toMatchObject([{ ref: "x/y#3" }]);
  });

  it("ignores branch names, lists, other subcommands, and numbers with no repository to resolve them in", () => {
    expect(bash("gh pr view my-branch")).toEqual([]);
    expect(bash("gh pr view")).toEqual([]);
    expect(bash("gh pr list --limit 50")).toEqual([]);
    expect(bash("gh issue list")).toEqual([]);
    expect(bash("gh api repos/acme/app/pulls/12")).toEqual([]);
    expect(bash("gh pr view 12 -R ghe.example.com/acme/app")).toEqual([]);
    expect(bash("gh pr view 12", "", { repo: null, jiraSite: "" })).toEqual([]);
    expect(bash("echo gh pr view 12")).toEqual([]);
    expect(bash("GH_PAGER= gh pr view 12")).toMatchObject([{ ref: "acme/app#12" }]);
  });

  it("links the PR gh pr create opened, as implementing", () => {
    expect(bash('gh pr create --title "x" --body "Fixes #3"', "Creating pull request\nhttps://github.com/acme/app/pull/13\n")).toMatchObject([
      { kind: "github-pr", ref: "acme/app#13", role: "implementing", upgrades: true, state: "open" },
    ]);
    expect(bash("gh pr create --fill", "")).toEqual([]);
  });

  it("takes the PR gh pr create printed, not one an earlier command on the line showed", () => {
    expect(bash("gh pr view 12 && gh pr create --base feat-12 --fill", "url:\thttps://github.com/acme/app/pull/12\nhttps://github.com/acme/app/pull/13\n")).toMatchObject([
      { ref: "acme/app#12", existingOnly: true },
      { ref: "acme/app#13", role: "implementing", upgrades: true },
    ]);
  });

  it("only confirms a create receipt, never another command's URL or a dry run", () => {
    const url = "https://github.com/acme/app/pull/13";
    expect(bash("git push && gh pr create --fill", url)[0].created).toBe(true);
    expect(bash("gh pr create --fill;  ", url)[0].created).toBe(true);
    expect(bash('gh pr create --title change --body "$(cat body.md)"', url)[0].created).toBe(true);
    expect(bash('gh pr create --body "$(cat <<EOF\nText || text\nEOF\n)"', url)[0].created).toBe(true);
    for (const command of ["gh pr create --dry-run", "gh pr create && gh pr view 13", "gh pr edit 13",
      "gh pr view 13 --json url --jq .url || gh pr create --fill", "gh pr view 13 | gh pr create --fill"]) {
      expect(bash(command, url).some(link => link.created)).toBe(false);
    }
  });

  it("links every PR gh stack submit created, skipping existing layers and unrelated output", () => {
    // Creation line recorded in #120.
    const output = [
      "https://github.com/acme/app/pull/8",
      "  ✓ Created PR #110 (https://github.com/OWNER/REPO/pull/110) for feature/base",
      "✓ Updated PR #111 (https://github.com/OWNER/REPO/pull/111) for feature/middle",
      "\x1b[32m✓\x1b[0m Created PR #112 (https://github.com/OWNER/REPO/pull/112) for feature/top",
    ].join("\r\n");
    expect(bash("cd repo && gh stack submit --auto --open", output)).toMatchObject([
      { kind: "github-pr", ref: "OWNER/REPO#110", role: "implementing", upgrades: true, state: "open" },
      { kind: "github-pr", ref: "OWNER/REPO#112", role: "implementing", upgrades: true, state: "open" },
    ]);
  });

  it("requires a stack submission and a complete creation line with a matching PR URL", () => {
    const created = "✓ Created PR #12 (https://github.com/acme/app/pull/12) for topic";
    expect(bash("gh stack submit --auto", created)).toMatchObject([{ ref: "acme/app#12", state: "draft", created: true }]);
    expect(bash("cat log || gh stack submit --auto", created)[0].created).toBeFalsy();
    for (const command of ["gh stack submit --help", "gh stack push", "gh stack view", "echo gh stack submit", "cat <<EOF\ngh stack submit\nEOF"]) {
      expect(bash(command, created)).toEqual([]);
    }
    expect(bash("gh stack submit", [
      "example: " + created,
      created.replace("#12", "#13"),
      created.replace("/pull/", "/issues/"),
      created.replace("github.com", "github.com.example.org"),
      created.replace(" for topic", ""),
    ].join("\n"))).toEqual([]);
  });

  it("keeps a new layer separate from other commands in the same shell output", () => {
    const created = "✓ Created PR #12 (https://github.com/acme/app/pull/12) for topic";
    const [layer] = bash("gh stack submit --auto && gh pr view", created + "\ntitle:\tOther layer\nstate:\tOPEN");
    expect(layer.state).toBe("draft");
    expect(layer.title).toBeUndefined();
    const layers = bash("gh stack submit --auto && gh stack submit --open", created);
    expect(layers).toHaveLength(1);
    expect(layers[0].state).toBeUndefined();
    expect(bash("gh stack submit && gh pr view 123", "title:\tTopic\nstate:\tOPEN")).toMatchObject([
      { ref: "acme/app#123", title: "Topic", state: "open" },
    ]);
  });

  it("records a PR gh pr create opened as a draft as one", () => {
    const url = "https://github.com/acme/app/pull/13\n";
    expect(bash("gh pr create --draft --fill", url)).toMatchObject([{ state: "draft" }]);
    expect(bash("gh pr create -d --fill", url)).toMatchObject([{ state: "draft" }]);
    // "--draft" as the value of --title isn't the flag.
    expect(bash('gh pr create --title --draft --body "x"', url)).toMatchObject([{ state: "open" }]);
  });

  it("takes the title and state from what a single view printed", () => {
    expect(bash("gh pr view 12 --json title,state,isDraft", '{"title":"Fix it","state":"OPEN","isDraft":true}')).toMatchObject([
      { title: "Fix it", state: "draft" },
    ]);
    expect(bash("gh pr view 12", "title:\tFix it\nstate:\tMERGED\nauthor:\tme\n")).toMatchObject([{ title: "Fix it", state: "merged" }]);
  });
});

describe("MCP calls", () => {
  const mcp = (name: string, input: Record<string, unknown>, result = "", c = ctx) => linksInToolCall({ name, input }, result, c);

  it("links the PR a GitHub MCP call changes, and only fills in a PR or issue it reads", () => {
    expect(mcp("mcp__github__pull_request_read", { owner: "o", repo: "r", pullNumber: 4, method: "get" }).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#4", existingOnly: true },
    ]);
    expect(mcp("mcp__github__merge_pull_request", { owner: "o", repo: "r", pullNumber: 4 }).links).toMatchObject([{ role: "implementing", upgrades: true }]);
    expect(mcp("mcp__github__update_pull_request", { owner: "o", repo: "r", pullNumber: 4, title: "x" }).links).toMatchObject([
      { role: "implementing", upgrades: true },
    ]);
    // GitHub's MCP comments on PRs through the issue tools; that says nothing about working on the PR.
    // Filing, editing, commenting on or assigning issues is triage, as with gh (add_issue_comment
    // comments on PRs too, which says nothing about working on one either).
    expect(mcp("mcp__github__add_issue_comment", { owner: "o", repo: "r", issue_number: 4, body: "LGTM" }).links).toEqual([]);
    expect(mcp("mcp__github__update_issue", { owner: "o", repo: "r", issue_number: 4, state: "closed" }).links).toEqual([]);
    expect(mcp("mcp__github__issue_write", { owner: "o", repo: "r", issue_number: 4, method: "update", body: "x" }).links).toEqual([]);
    expect(mcp("mcp__github__assign_copilot_to_issue", { owner: "o", repo: "r", issueNumber: 4 }).links).toEqual([]);
    expect(mcp("mcp__github__create_issue", { owner: "o", repo: "r", title: "x" }, '{"number":46,"html_url":"https://github.com/o/r/issues/46"}').links).toEqual([]);
    expect(mcp("mcp__plugin_github_github__issue_read", { owner: "o", repo: "r", issue_number: 9, method: "get" }).links).toMatchObject([
      { kind: "github-issue", ref: "o/r#9", existingOnly: true },
    ]);
    expect(mcp("mcp__github__get_issue", { owner: "o", repo: "r", issue_number: 9 }).links).toMatchObject([{ ref: "o/r#9", existingOnly: true }]);
    expect(mcp("mcp__github__get_issue_comments", { owner: "o", repo: "r", issue_number: 9 }).links).toMatchObject([{ ref: "o/r#9", existingOnly: true }]);
    expect(mcp("mcp__github__list_pull_requests", { owner: "o", repo: "r" }).links).toEqual([]);
    // Reviewing a PR, or bringing its branch up to date, isn't making or editing it.
    const review = JSON.stringify({ html_url: "https://github.com/o/r/pull/4#pullrequestreview-9" });
    expect(mcp("mcp__github__create_pull_request_review", { owner: "o", repo: "r", pull_number: 4, event: "APPROVE" }, review).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#4", existingOnly: true },
    ]);
    expect(mcp("mcp__github__update_pull_request_branch", { owner: "o", repo: "r", pullNumber: 4 }).links).toMatchObject([
      { existingOnly: true },
    ]);
  });

  it("links the PR create_pull_request opened", () => {
    const result = JSON.stringify({ html_url: "https://github.com/o/r/pull/5", title: "New", state: "open", draft: false });
    expect(mcp("mcp__github__create_pull_request", { owner: "o", repo: "r", title: "New" }, result).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#5", role: "implementing", upgrades: true, created: true, title: "New", state: "open" },
    ]);
  });

  it("links the Jira ticket an Atlassian MCP call names, and learns the site", () => {
    const result = JSON.stringify({ key: "CLD-7", self: "https://acme.atlassian.net/rest/api/3/issue/1", fields: { summary: "Do it", status: { name: "In Progress" } } });
    const found = mcp("mcp__claude_ai_Atlassian__executeRead", { name: "getJiraIssue", cloudId: "Acme.atlassian.net", inputs: { issueIdOrKey: "cld-7" } }, result);
    expect(found.jiraSite).toBe("https://acme.atlassian.net");
    expect(found.links).toEqual([
      { kind: "jira", ref: "CLD-7", url: "https://acme.atlassian.net/browse/CLD-7", role: "implementing", title: "Do it", state: "In Progress" },
    ]);
    // A cloud id that isn't a site teaches nothing, and neither does a link in the ticket itself.
    const partner = JSON.stringify({ fields: { description: "See https://partner.atlassian.net/browse/X-1" } });
    expect(mcp("mcp__atlassian__getJiraIssue", { cloudId: "1a2b-3c", issueIdOrKey: "CLD-7" }, partner)).toEqual({
      links: [{ kind: "jira", ref: "CLD-7", url: null, role: "implementing" }],
      jiraSite: null,
    });
    // Listing the user's sites does.
    expect(mcp("mcp__claude_ai_Atlassian__getAccessibleAtlassianResources", {}, '[{"url":"https://acme.atlassian.net"}]').jiraSite).toBe(
      "https://acme.atlassian.net",
    );
    // A numeric id isn't a key.
    expect(mcp("mcp__atlassian__getJiraIssue", { issueIdOrKey: "10023" }).links).toEqual([]);
  });

  it("learns the Jira site only from Atlassian calls, not from output that mentions one", () => {
    const readme = "Upstream bug: https://ecosystem.atlassian.net/browse/FOO-1";
    expect(linksInToolCall({ name: "Bash", input: { command: "cat README.md" } }, readme, ctx).jiraSite).toBeNull();
    expect(linksInToolCall({ name: "Bash", input: { command: "grep -r https://ecosystem.atlassian.net ." } }, "", ctx).jiraSite).toBeNull();
    expect(mcp("mcp__github__issue_read", { owner: "o", repo: "r", issue_number: 1 }, readme).jiraSite).toBeNull();
  });

  it("remembers only the calls that can link", () => {
    expect(["Bash", "mcp__github__issue_read", "mcp__claude_ai_Atlassian__getJiraIssue", "Read", "mcp__slack__post"].map(mayLink)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("githubDetails", () => {
  it("reads GitHub's states", () => {
    expect(githubDetails('{"state":"closed","merged":true}')).toEqual({ state: "merged" });
    expect(githubDetails('{"state":"closed","merged_at":"2026-01-01"}')).toEqual({ state: "merged" });
    expect(githubDetails('{"state":"CLOSED"}')).toEqual({ state: "closed" });
    expect(githubDetails("not json")).toEqual({});
  });
});

describe("mergeLink", () => {
  const fresh = { id: "new", threadId: "t", now: 2 };
  const record = (over: Partial<LinkRecord> = {}): LinkRecord => ({
    id: "l",
    threadId: "t",
    kind: "github-pr",
    ref: "o/r#1",
    url: "https://github.com/o/r/pull/1",
    role: "reviewing",
    source: "auto",
    title: null,
    state: null,
    pr: null,
    createdAt: 1,
    updatedAt: 1,
    dismissed: false,
    ...over,
  });
  const pr = { kind: "github-pr" as const, ref: "o/r#1", url: "https://github.com/o/r/pull/1" };

  it("adds a new link, implementing unless a role was given", () => {
    expect(mergeLink(undefined, pr, "user", fresh)).toMatchObject({ change: "added", record: { id: "new", role: "implementing", source: "user" } });
    expect(mergeLink(undefined, { ...pr, role: "reviewing" }, "auto", fresh)).toMatchObject({ change: "added", record: { role: "reviewing" } });
  });

  it("only fills in details from a read: never adds, revives or re-roles a link", () => {
    const read = { ...pr, existingOnly: true, title: "T", state: "open" };
    expect(mergeLink(undefined, read, "auto", fresh)).toEqual({ record: null, change: null });
    const removed = record({ dismissed: true });
    expect(mergeLink(removed, read, "auto", fresh)).toEqual({ record: removed, change: null });
    expect(mergeLink(record({ role: "implementing" }), read, "auto", fresh)).toMatchObject({ change: "updated", record: { role: "implementing", title: "T", state: "open" } });
    // A "#1" stored as an issue turns out to be a PR.
    const issue = record({ kind: "github-issue", url: "https://github.com/o/r/issues/1", role: "implementing" });
    expect(mergeLink(issue, read, "auto", fresh).record).toMatchObject({ kind: "github-pr", url: "https://github.com/o/r/pull/1", role: "implementing" });
  });

  it("keeps a PR's checks and reviews unless GitHub says otherwise", () => {
    const status = { head: "a", checks: "failing" as const, failed: [{ name: "test", url: null, summary: null }], running: 0, review: null, unresolved: 1 };
    const stored = record({ state: "open", pr: status });
    // Found in a message or tool call: no status, so the stored one stays.
    expect(mergeLink(stored, pr, "auto", fresh)).toMatchObject({ change: null, record: { pr: status } });
    // GitHub's same answer again isn't a change, even as a new object.
    expect(mergeLink(stored, { ...pr, pr: structuredClone(status) }, "auto", fresh).change).toBeNull();
    expect(mergeLink(stored, { ...pr, pr: { ...status, unresolved: 2 } }, "auto", fresh)).toMatchObject({ change: "updated", record: { pr: { unresolved: 2 } } });
    // Merged or closed: cleared.
    expect(mergeLink(stored, { ...pr, state: "merged", pr: null }, "auto", fresh)).toMatchObject({ change: "updated", record: { state: "merged", pr: null } });
    expect(mergeLink(undefined, { ...pr, pr: status }, "auto", fresh).record?.pr).toEqual(status);
    // Added back after it was removed (and not looked at meanwhile): the next look starts afresh.
    expect(mergeLink({ ...stored, dismissed: true }, pr, "user", fresh)).toMatchObject({ change: "added", record: { pr: null } });
  });

  it("lets detection upgrade its own link to implementing when the thread changed the PR, never downgrade it", () => {
    expect(mergeLink(record(), { ...pr, role: "implementing", upgrades: true }, "auto", fresh)).toMatchObject({
      change: "updated",
      record: { role: "implementing", updatedAt: 2 },
    });
    // A mention or comment without "review" in it isn't a sign the thread is working on it.
    expect(mergeLink(record(), { ...pr, role: "implementing" }, "auto", fresh).change).toBeNull();
    expect(mergeLink(record({ role: "implementing" }), { ...pr, role: "reviewing" }, "auto", fresh).change).toBeNull();
  });

  it("never changes the role of a link the user or an agent set", () => {
    expect(mergeLink(record({ source: "user" }), { ...pr, role: "implementing", upgrades: true }, "auto", fresh).change).toBeNull();
    expect(mergeLink(record({ source: "agent" }), { ...pr, role: "implementing", upgrades: true }, "auto", fresh).change).toBeNull();
  });

  it("never brings back a link a person removed on its own, but adding it by hand does", () => {
    const removed = record({ dismissed: true, source: "user" });
    expect(mergeLink(removed, { ...pr, role: "implementing", title: "x" }, "auto", fresh)).toEqual({ record: removed, change: null });
    expect(mergeLink(removed, { ...pr, role: "implementing", upgrades: true }, "auto", fresh)).toEqual({ record: removed, change: null });
    expect(mergeLink(removed, pr, "agent", fresh)).toMatchObject({ change: "added", record: { dismissed: false, source: "agent", role: "reviewing" } });
  });

  it("brings back a link nimis removed itself only once the thread shows it works on it", () => {
    const status = { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0 };
    const removed = record({ dismissed: true, source: "auto", reviewHead: "x", pr: status });
    // A mention, a read or a sighting with no sign of work leaves it removed.
    expect(mergeLink(removed, { ...pr, role: "implementing" }, "auto", fresh).change).toBeNull();
    expect(mergeLink(removed, { ...pr, existingOnly: true, title: "T" }, "auto", fresh).change).toBeNull();
    expect(mergeLink(removed, { ...pr, role: "reviewing", upgrades: true }, "auto", fresh).change).toBeNull();
    // Merged, edited or opened from its branch: back, as implementing, looked at afresh.
    const back = mergeLink(removed, { ...pr, role: "implementing", upgrades: true, state: "merged" }, "auto", fresh);
    expect(back).toMatchObject({ change: "added", record: { dismissed: false, role: "implementing", source: "auto", state: "merged", pr: null } });
    expect(back.record?.reviewHead).toBeUndefined();
  });

  it("fills in facts from any source: a PR that was an issue, a URL, a title and state", () => {
    const issue = record({ kind: "github-issue", url: "https://github.com/o/r/issues/1", source: "user" });
    expect(mergeLink(issue, { ...pr, role: "reviewing", title: "T", state: "open" }, "auto", fresh).record).toMatchObject({
      kind: "github-pr",
      url: "https://github.com/o/r/pull/1",
      role: "reviewing",
      source: "user",
      title: "T",
      state: "open",
    });
    // An issue sighting doesn't turn a PR back into an issue.
    expect(mergeLink(record(), { ...pr, kind: "github-issue", url: "https://github.com/o/r/issues/1", role: "reviewing" }, "auto", fresh).change).toBeNull();
    const jira = record({ kind: "jira", ref: "CLD-1", url: null, role: "implementing" });
    expect(mergeLink(jira, { kind: "jira", ref: "CLD-1", url: "https://a.atlassian.net/browse/CLD-1", role: "implementing" }, "auto", fresh).record?.url).toBe(
      "https://a.atlassian.net/browse/CLD-1",
    );
  });

  it("makes an existing link the user's when they add it, keeping its role unless they gave one", () => {
    expect(mergeLink(record(), pr, "user", fresh)).toMatchObject({ change: "updated", record: { source: "user", role: "reviewing" } });
    expect(mergeLink(record({ source: "user" }), pr, "user", fresh).change).toBeNull();
  });
});
