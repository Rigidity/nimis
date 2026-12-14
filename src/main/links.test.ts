import { describe, expect, it } from "vitest";
import {
  findJiraSite,
  githubDetails,
  type LinkContext,
  type LinkRecord,
  linksInBranch,
  linksInToolCall,
  linksInUserText,
  mayLink,
  mergeLink,
  normalizeJiraSite,
  parseGitHubRemote,
  parseLinkTarget,
  pickGitHubRepo,
  shellCommands,
} from "./links";
import { withSenderNote } from "@shared/threadRefs";

const ctx: LinkContext = { repo: "acme/app", jiraSite: "" };
const withJira: LinkContext = { ...ctx, jiraSite: "https://acme.atlassian.net", jiraProjects: new Set(["CLD", "UTF", "SHA", "ISO", "X86", "HTML", "IPV", "IE"]) };

const refs = (text: string, c = ctx) => linksInUserText(text, c).links.map((l) => `${l.kind} ${l.ref} ${l.role}`);
const bash = (command: string, result = "", c = ctx) => linksInToolCall({ name: "Bash", input: { command } }, result, c).links;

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

describe("linksInUserText", () => {
  it("finds GitHub URLs, with PRs as implementing unless the message says review", () => {
    expect(refs("Fix https://github.com/acme/app/issues/3 and update https://github.com/acme/app/pull/4/files")).toEqual([
      "github-issue acme/app#3 implementing",
      "github-pr acme/app#4 implementing",
    ]);
    expect(refs("Please review https://github.com/acme/app/pull/4")).toEqual(["github-pr acme/app#4 reviewing"]);
    expect(refs("reviewing https://github.com/acme/app/issues/3")).toEqual(["github-issue acme/app#3 implementing"]);
    // "preview" isn't "review".
    expect(refs("preview https://github.com/acme/app/pull/4")).toEqual(["github-pr acme/app#4 implementing"]);
  });

  it("resolves #12 after an issue or PR word against the project's repository, as an issue until something says PR", () => {
    expect(refs("Work on issue #12 and other/lib#7")).toEqual(["github-issue other/lib#7 implementing", "github-issue acme/app#12 implementing"]);
    expect(refs("Can you review PR #12?")).toEqual(["github-issue acme/app#12 reviewing"]);
    expect(refs("This fixes #5, closes #6 and resolves #7")).toEqual([
      "github-issue acme/app#5 implementing",
      "github-issue acme/app#6 implementing",
      "github-issue acme/app#7 implementing",
    ]);
    expect(refs("Look at PRs #3, #4 and #5, and pull request #6")).toEqual([
      "github-issue acme/app#3 implementing",
      "github-issue acme/app#4 implementing",
      "github-issue acme/app#5 implementing",
      "github-issue acme/app#6 implementing",
    ]);
    expect(refs("Work on issue #12", { repo: null, jiraSite: "" })).toEqual([]);
  });

  it("doesn't take a bare #n for a reference, since it's usually an item in a list", () => {
    expect(refs("Do #2 and #4 from your list, skip #3")).toEqual([]);
    expect(refs("1. Rename things\n2. Fix tests\n\nGo with #2, then review #1")).toEqual([]);
    expect(refs("#12")).toEqual([]);
  });

  it("doesn't take anchors, entities or URL fragments for references", () => {
    expect(refs("See https://github.com/acme/app/blob/main/a.ts#L12 and &#123; and a#1 and step#2")).toEqual([]);
  });

  it("doesn't take colours, zero-led numbers or file anchors for references", () => {
    expect(refs("Make the header color #333333 and the border #000; also background: #fff")).toEqual([]);
    expect(refs("set it to #123456;")).toEqual([]);
    expect(refs("the #0 thing and #012")).toEqual([]);
    expect(refs("see src/app.ts#42 and docs/guide.md#3 and my.org/repo#4")).toEqual([]);
    // A three-digit issue number after an issue word is still an issue.
    expect(refs("Fix #333 please")).toEqual(["github-issue acme/app#333 implementing"]);
  });

  it("ignores code blocks and URLs in inline code: an example URL, a log, a command", () => {
    const withJira = { repo: "acme/app", jiraSite: "https://acme.atlassian.net", jiraProjects: new Set(["CLD"]) };
    expect(refs("Make chips for URLs like `https://github.com/acme/app/issues/3`, and fix https://github.com/acme/app/issues/9")).toEqual([
      "github-issue acme/app#9 implementing",
    ]);
    expect(refs("The log says:\n```\nfetching https://github.com/acme/app/pull/4\nCLD-12 failed\n```\nWork on CLD-5", withJira)).toEqual([
      "jira CLD-5 implementing",
    ]);
    expect(refs("~~~ts\nconst url = 'https://github.com/acme/app/issues/3';\n~~~\nand issue #4")).toEqual(["github-issue acme/app#4 implementing"]);
    // An unclosed fence runs to the end; a fence line with an info string doesn't close one.
    expect(refs("Fix issue #4:\n```\nhttps://github.com/acme/app/issues/3")).toEqual(["github-issue acme/app#4 implementing"]);
    expect(refs("```\nhttps://github.com/acme/app/issues/3\n```js\nx\n```\nFix https://github.com/acme/app/issues/5")).toEqual([
      "github-issue acme/app#5 implementing",
    ]);
    // "review" in a log doesn't make the message a review.
    expect(refs("Fix https://github.com/acme/app/pull/4. Log:\n```\nreview failed\n```")).toEqual(["github-pr acme/app#4 implementing"]);
  });

  it("keeps refs written as inline code, and doesn't take stray backticks for code", () => {
    const withJira = { repo: "acme/app", jiraSite: "https://acme.atlassian.net", jiraProjects: new Set(["CLD"]) };
    // Agents write refs this way in the prompts they send other threads.
    expect(refs("Implement `acme/app#61`, see `CLD-12`", withJira)).toEqual(["github-issue acme/app#61 implementing", "jira CLD-12 implementing"]);
    expect(refs("Type a ` then fix https://github.com/acme/app/issues/3")).toEqual(["github-issue acme/app#3 implementing"]);
    expect(refs("Use ``a ` b`` for https://github.com/acme/app/issues/3")).toEqual(["github-issue acme/app#3 implementing"]);
    // A code span doesn't run across a blank line.
    expect(refs("Don't add a ` to names.\n\nFix https://github.com/acme/app/issues/3 and then run `npm test`")).toEqual([
      "github-issue acme/app#3 implementing",
    ]);
  });

  it("counts each item once", () => {
    expect(refs("issue #12 https://github.com/acme/app/issues/12 fixes #12")).toEqual(["github-issue acme/app#12 implementing"]);
  });

  it("finds Jira URLs on any site, and learns an Atlassian site from them", () => {
    const found = linksInUserText("Do https://acme.atlassian.net/browse/CLD-12 then https://jira.example.com/browse/OPS-3", ctx);
    expect(found.links.map((l) => [l.ref, l.url])).toEqual([
      ["CLD-12", "https://acme.atlassian.net/browse/CLD-12"],
      ["OPS-3", "https://jira.example.com/browse/OPS-3"],
    ]);
    expect(found.jiraSite).toBe("https://acme.atlassian.net");
  });

  it("finds bare Jira keys only once a Jira site is known", () => {
    expect(refs("Implement CLD-1234")).toEqual([]);
    expect(linksInUserText("Implement CLD-1234 please", withJira).links).toEqual([
      { kind: "jira", ref: "CLD-1234", url: "https://acme.atlassian.net/browse/CLD-1234", role: "implementing" },
    ]);
  });

  it("takes a bare Jira key only in a project the user has links in, or one a Jira URL in the message names", () => {
    const known: LinkContext = { ...withJira, jiraProjects: new Set(["CLD"]) };
    // "SC-7" is a finding's label in a review, not a ticket.
    expect(refs("Finding #11 / SC-7. Implement CLD-5, see SEC-747", known)).toEqual(["jira CLD-5 implementing"]);
    expect(refs("Do https://acme.atlassian.net/browse/OPS-3 and OPS-4", withJira)).toEqual(["jira OPS-3 implementing", "jira OPS-4 implementing"]);
  });

  it("makes a PR reviewing only when its own sentence asks for a review", () => {
    expect(refs("Fix https://github.com/acme/app/pull/4. Then review https://github.com/acme/app/pull/5.")).toEqual([
      "github-pr acme/app#4 implementing",
      "github-pr acme/app#5 reviewing",
    ]);
    expect(refs("Implement other/lib#7 and open a ready-for-review PR.")).toEqual(["github-issue other/lib#7 implementing"]);
    expect(refs("Review these:\n- PR #3\n- PR #4")).toEqual(["github-issue acme/app#3 reviewing", "github-issue acme/app#4 reviewing"]);
    expect(refs("Fix PR #3, avoiding conflicts with PR #4. Then review PR #5.")).toEqual([
      "github-issue acme/app#3 implementing",
      "github-issue acme/app#4 implementing",
      "github-issue acme/app#5 reviewing",
    ]);
  });

  it("makes a lone PR reviewing when the message asks for a review anywhere", () => {
    for (const text of [
      "Can you review?\nhttps://github.com/acme/app/pull/5",
      "https://github.com/acme/app/pull/5\n\nPlease review this.",
      "Here's the PR: https://github.com/acme/app/pull/5. Please review it.",
      "## Review\n\n- PR #5",
    ]) {
      expect(refs(text).map((r) => r.split(" ").at(-1)), text).toEqual(["reviewing"]);
    }
    // A PR named twice is still one PR, and one asked about by name is reviewing wherever else it's named.
    expect(refs("https://github.com/acme/app/pull/6 is up. Can you review acme/app#6?")).toEqual(["github-pr acme/app#6 reviewing"]);
    expect(refs("https://github.com/acme/app/pull/5 and https://github.com/acme/app/pull/6 are up. Can you review PR #6?")).toEqual([
      "github-pr acme/app#5 implementing",
      "github-pr acme/app#6 reviewing",
    ]);
    // With several, asking in none of their sentences is about them all.
    expect(refs("Please review these:\n\nhttps://github.com/acme/app/pull/5\n\nhttps://github.com/acme/app/pull/6")).toEqual([
      "github-pr acme/app#5 reviewing",
      "github-pr acme/app#6 reviewing",
    ]);
  });

  it("doesn't take 'review' in a URL for a review", () => {
    expect(refs("Fix https://github.com/acme/review/pull/4")).toEqual(["github-pr acme/review#4 implementing"]);
  });

  describe("in a message another thread's agent wrote", () => {
    const fromAgent = (text: string) => withSenderNote(text, "16ba5570");
    const known: LinkContext = { ...withJira, jiraProjects: new Set(["CLD", "SEC"]) };

    it("links only the first GitHub or Jira URL, leaving background mentions alone", () => {
      const prompt = fromAgent(
        [
          'Implement Jira ticket CLD-2626 (https://acme.atlassian.net/browse/CLD-2626), "Fill the clear signing test gaps". Open a ready-for-review PR.',
          "- Regression test adapted from the SEC-367 PoC. Coordinate with CLD-2441. Out of scope: CLD-2291.",
          "- Open PR xch-dev/chia-wallet-sdk#596 (CLD-2622) also touches clear signing; avoid conflicts with PR #596.",
          "- Take a fresh critical look and budget review rounds. See https://github.com/xch-dev/chia-wallet-sdk/pull/596.",
        ].join("\n"),
      );
      expect(refs(prompt, known)).toEqual(["jira CLD-2626 implementing"]);
    });

    it("doesn't resolve a #n against the thread's own repository, or take a label for a ticket", () => {
      // Quoted from another thread's prompt, about another repository.
      const quoted = fromAgent('Its prompt said "avoid conflicts with PR #596" and "finding #11 / SC-7". Links: CLD-2625; xch-dev/chia-wallet-sdk#596 as issue.');
      expect(refs(quoted, known)).toEqual([]);
    });

    it("takes the first URL by position, a PR with its own sentence's role", () => {
      // GitHub URLs are matched before Jira ones, so this one comes second in the list but first in the text.
      expect(refs(fromAgent("Implement https://acme.atlassian.net/browse/CLD-1. Its PR https://github.com/acme/app/pull/9 needs review."), known)).toEqual([
        "jira CLD-1 implementing",
      ]);
      expect(refs(fromAgent("Review https://github.com/acme/app/pull/9. It's for https://acme.atlassian.net/browse/CLD-1."), known)).toEqual([
        "github-pr acme/app#9 reviewing",
      ]);
      expect(refs(fromAgent("Fix https://github.com/acme/app/pull/9. Budget two review rounds."), known)).toEqual(["github-pr acme/app#9 implementing"]);
    });

    it("still learns the Jira site", () => {
      expect(linksInUserText(fromAgent("Do https://acme.atlassian.net/browse/CLD-1"), ctx).jiraSite).toBe("https://acme.atlassian.net");
    });
  });

  it("doesn't take standards, versions or branch names for Jira keys", () => {
    expect(refs("Use UTF-8, SHA-256 and ISO-8601; see rigidity/CLD-1-x and CLD-2.5 and cld-3", withJira)).toEqual([]);
    expect(refs("Build for X86-64 with HTML-5 and IPV-6 on IE-11", withJira)).toEqual([]);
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
  it("links the PR a gh pr command names, with the role the subcommand implies", () => {
    expect(bash("gh pr view 12")).toMatchObject([{ kind: "github-pr", ref: "acme/app#12", url: "https://github.com/acme/app/pull/12", role: "reviewing" }]);
    expect(bash("gh pr diff 12 | head")).toMatchObject([{ role: "reviewing" }]);
    expect(bash("gh pr checkout 12")).toMatchObject([{ role: "reviewing" }]);
    expect(bash("gh pr edit 12 --body 'x'")).toMatchObject([{ role: "implementing", upgrades: true }]);
    expect(bash("gh pr merge 12 --squash")).toMatchObject([{ role: "implementing", upgrades: true }]);
    expect(bash("gh pr view 12")[0].upgrades).toBeFalsy();
  });

  it("links an issue it reads as reviewing and one it makes a branch for as implementing, but not triage", () => {
    expect(bash("gh issue view 5 --comments")).toMatchObject([{ kind: "github-issue", ref: "acme/app#5", role: "reviewing", upgrades: false }]);
    expect(bash("gh issue view 15 --json body -q .body")).toMatchObject([{ ref: "acme/app#15", role: "reviewing" }]);
    expect(bash("gh issue develop 7 --checkout")).toMatchObject([{ kind: "github-issue", ref: "acme/app#7", role: "implementing", upgrades: true }]);
    expect(bash("gh issue develop --name rigidity/x -R other/lib 7")).toMatchObject([{ ref: "other/lib#7", role: "implementing" }]);
    expect(bash("gh issue develop --branch-repo me/fork 7")).toMatchObject([{ ref: "acme/app#7", role: "implementing" }]);
    // Listing an issue's branches only reads it; there -l is --list, not --label.
    expect(bash("gh issue develop -l 7")).toMatchObject([{ ref: "acme/app#7", role: "reviewing", upgrades: false }]);
    expect(bash("gh issue develop 7 --list")).toMatchObject([{ ref: "acme/app#7", role: "reviewing" }]);
    expect(bash("gh issue edit 59 --body-file /tmp/body.md")).toEqual([]);
    expect(bash("gh issue comment 5 --body 'Done'")).toEqual([]);
    expect(bash("gh issue close 5")).toEqual([]);
    expect(bash("gh issue reopen 5")).toEqual([]);
    expect(bash('gh issue create --title "x" --body "y"', "https://github.com/acme/app/issues/46\n")).toEqual([]);
  });

  it("links only the issues a thread reads or develops when it also files and edits them", () => {
    const command = [
      "gh issue view 15 --json body -q .body",
      'gh issue create --title "A" --body-file a.md',
      'gh issue create --title "B" --body-file b.md',
      "gh issue edit 47 --body-file b.md",
      "gh issue develop 21 --checkout",
    ].join(" && ");
    expect(bash(command, "https://github.com/acme/app/issues/46\nhttps://github.com/acme/app/issues/47\n").map((l) => `${l.ref} ${l.role}`)).toEqual([
      "acme/app#15 reviewing",
      "acme/app#21 implementing",
    ]);
  });

  it("honours -R/--repo, URLs and flags that take values", () => {
    expect(bash("gh pr view -R other/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view 12 --repo=github.com/other/lib")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr view -Rother/lib 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("GH_REPO=other/lib gh pr view 12")).toMatchObject([{ ref: "other/lib#12" }]);
    expect(bash("gh pr review --body 'Looks good' 12 --approve")).toMatchObject([{ ref: "acme/app#12", role: "reviewing" }]);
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
    expect(bash("gh stack submit --auto", created)).toMatchObject([{ ref: "acme/app#12", state: "draft" }]);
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

  it("links the PR or issue a GitHub MCP call names", () => {
    expect(mcp("mcp__github__pull_request_read", { owner: "o", repo: "r", pullNumber: 4, method: "get" }).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#4", role: "reviewing" },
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
      { kind: "github-issue", ref: "o/r#9", role: "reviewing", upgrades: false },
    ]);
    expect(mcp("mcp__github__get_issue", { owner: "o", repo: "r", issue_number: 9 }).links).toMatchObject([{ ref: "o/r#9", role: "reviewing" }]);
    expect(mcp("mcp__github__get_issue_comments", { owner: "o", repo: "r", issue_number: 9 }).links).toMatchObject([{ ref: "o/r#9", role: "reviewing" }]);
    expect(mcp("mcp__github__list_pull_requests", { owner: "o", repo: "r" }).links).toEqual([]);
    // Reviewing a PR, or bringing its branch up to date, isn't making or editing it.
    const review = JSON.stringify({ html_url: "https://github.com/o/r/pull/4#pullrequestreview-9" });
    expect(mcp("mcp__github__create_pull_request_review", { owner: "o", repo: "r", pull_number: 4, event: "APPROVE" }, review).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#4", role: "reviewing", upgrades: false },
    ]);
    expect(mcp("mcp__github__update_pull_request_branch", { owner: "o", repo: "r", pullNumber: 4 }).links).toMatchObject([
      { role: "reviewing", upgrades: false },
    ]);
  });

  it("links the PR create_pull_request opened", () => {
    const result = JSON.stringify({ html_url: "https://github.com/o/r/pull/5", title: "New", state: "open", draft: false });
    expect(mcp("mcp__github__create_pull_request", { owner: "o", repo: "r", title: "New" }, result).links).toMatchObject([
      { kind: "github-pr", ref: "o/r#5", role: "implementing", upgrades: true, title: "New", state: "open" },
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
    expect(mergeLink(undefined, { ...pr, pr: status }, "auto", fresh).record.pr).toEqual(status);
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

  it("never brings back a removed link on its own, but adding it by hand does", () => {
    const removed = record({ dismissed: true });
    expect(mergeLink(removed, { ...pr, role: "implementing", title: "x" }, "auto", fresh)).toEqual({ record: removed, change: null });
    expect(mergeLink(removed, pr, "agent", fresh)).toMatchObject({ change: "added", record: { dismissed: false, source: "agent", role: "reviewing" } });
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
    expect(mergeLink(jira, { kind: "jira", ref: "CLD-1", url: "https://a.atlassian.net/browse/CLD-1", role: "implementing" }, "auto", fresh).record.url).toBe(
      "https://a.atlassian.net/browse/CLD-1",
    );
  });

  it("makes an existing link the user's when they add it, keeping its role unless they gave one", () => {
    expect(mergeLink(record(), pr, "user", fresh)).toMatchObject({ change: "updated", record: { source: "user", role: "reviewing" } });
    expect(mergeLink(record({ source: "user" }), pr, "user", fresh).change).toBeNull();
  });
});
