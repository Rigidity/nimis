import { describe, expect, it } from "vitest";
import type { PrStatus, ThreadLink } from "@shared/types";
import { doneVerb, githubState, groupCount, groupLabel, isDone, listTail, jiraSites, linkedUrl, linkGroups, linksLine, linkTooltip, prStatus, prStatusLines, reReviewRules, rowLinks, shortRef, textWithItems, threadLinkFor, urlItem, writtenText } from "./linkView";

const link = (fields: Partial<ThreadLink>): ThreadLink => ({
  id: "l",
  threadId: "t",
  kind: "github-pr",
  ref: "acme/app#12",
  url: "https://github.com/acme/app/pull/12",
  role: "implementing",
  source: "auto",
  title: null,
  state: null,
  pr: null,
  createdAt: 0,
  updatedAt: 0,
  ...fields,
});

describe("doneVerb and listTail", () => {
  it("say what happened to each PR, in a list", () => {
    const sentence = (states: string[]) => states.map((s, i) => `#${i + 1} ${doneVerb(s)}${listTail(i, states.length)}`).join(" ");
    expect(sentence(["merged"])).toBe("#1 was merged");
    expect(sentence(["merged", "closed"])).toBe("#1 was merged and #2 was closed");
    expect(sentence(["merged", "merged", "closed"])).toBe("#1 was merged, #2 was merged and #3 was closed");
  });
});

describe("shortRef", () => {
  it("drops the project's own repository, ignoring case, and keeps any other", () => {
    expect(shortRef("acme/app#12", "acme/app")).toBe("#12");
    expect(shortRef("ACME/App#12", "acme/app")).toBe("#12");
    expect(shortRef("acme/app-old#12", "acme/app")).toBe("acme/app-old#12");
    expect(shortRef("acme/app#12", null)).toBe("acme/app#12");
    expect(shortRef("CLD-1234", "acme/app")).toBe("CLD-1234");
  });
});

describe("githubState", () => {
  it("knows GitHub's states in any case, and not Jira's", () => {
    expect(githubState(link({ state: "merged" }))).toBe("merged");
    expect(githubState(link({ state: "OPEN" }))).toBe("open");
    expect(githubState(link({ state: null }))).toBeNull();
    expect(githubState(link({ kind: "jira", state: "open" }))).toBeNull();
    expect(githubState(link({ state: "In Progress" }))).toBeNull();
  });
});

describe("linkTooltip", () => {
  it("says what it is, its title and state, the role and who linked it", () => {
    expect(linkTooltip(link({ title: "Fix the parser", state: "open", role: "reviewing" }), null)).toEqual([
      "Pull request acme/app#12",
      "Fix the parser",
      "Open · Reviewing · Linked by Nimis",
    ]);
    expect(linkTooltip(link({ kind: "jira", ref: "CLD-9", url: "https://acme.atlassian.net/browse/CLD-9", source: "user" }), null)).toEqual([
      "Jira ticket CLD-9",
      "Implementing · Linked by you",
    ]);
  });

  it("explains why a Jira ticket with no site can't be opened", () => {
    expect(linkTooltip(link({ kind: "jira", ref: "CLD-9", url: null }), null).at(-1)).toMatch(/doesn't know your Jira site.* Set it in Settings\.$/);
    expect(linkTooltip(link({ kind: "jira", ref: "CLD-9", url: null }), "Studio").at(-1)).toMatch(/Set it in Settings on Studio\.$/);
  });
});

describe("prStatus", () => {
  const pr: PrStatus = { head: "a", checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: "approved", unresolved: 2 };

  it("is an open or draft PR's, and nothing else's", () => {
    expect(prStatus(link({ state: "open", pr }))).toBe(pr);
    expect(prStatus(link({ state: "draft", pr }))).toBe(pr);
    expect(prStatus(link({ state: "merged", pr }))).toBeNull();
    expect(prStatus(link({ state: null, pr }))).toBeNull();
    expect(prStatus(link({ kind: "github-issue", state: "open", pr }))).toBeNull();
  });

  it("reads as tooltip lines, which the link's tooltip ends with", () => {
    expect(prStatusLines(pr)).toEqual(["Checks failed: test", "Approved · 2 unresolved comments"]);
    expect(prStatusLines({ ...pr, checks: "pending" })).toEqual(["Checks running, failed so far: test", "Approved · 2 unresolved comments"]);
    expect(prStatusLines({ ...pr, checks: "passing", failed: [], review: null, unresolved: 1 })).toEqual(["Checks passed", "1 unresolved comment"]);
    expect(prStatusLines({ ...pr, checks: null, failed: [], review: "changes-requested", unresolved: 0 })).toEqual(["Changes requested"]);
    expect(prStatusLines({ head: null, checks: null, failed: [], running: 0, review: null, unresolved: 0 })).toEqual([]);
    expect(prStatusLines({ ...pr, conflicts: true })).toEqual(["Conflicts with the base branch", "Checks failed: test", "Approved · 2 unresolved comments"]);
    expect(linkTooltip(link({ state: "open", pr }), null).slice(-2)).toEqual(["Checks failed: test", "Approved · 2 unresolved comments"]);
    expect(linkTooltip(link({ state: "merged", pr }), null).at(-1)).toBe("Merged · Implementing · Linked by Nimis");
  });
});

describe("linkedUrl", () => {
  it("uses the URL the link had, else the one the thread's link has now", () => {
    const then = link({ kind: "jira", ref: "CLD-9", url: null });
    expect(linkedUrl(then, [link({ ref: "cld-9", url: "https://acme.atlassian.net/browse/CLD-9" })])).toBe("https://acme.atlassian.net/browse/CLD-9");
    expect(linkedUrl(then, [])).toBeNull();
    expect(linkedUrl(link({}), [])).toBe("https://github.com/acme/app/pull/12");
  });
});

describe("linkGroups and linksLine", () => {
  it("counts each kind apart, PRs first, and names every link", () => {
    const issue = link({ id: "i", kind: "github-issue", ref: "acme/app#3" });
    const issue2 = link({ id: "i2", kind: "github-issue", ref: "acme/app#4" });
    const pr = link({ id: "p" });
    const ticket = link({ id: "j", kind: "jira", ref: "CLD-1" });
    expect(linkGroups([issue, ticket, pr, issue2])).toEqual([
      { kind: "github-pr", lead: pr, count: 1, done: 0, links: [pr] },
      { kind: "github-issue", lead: issue, count: 2, done: 0, links: [issue, issue2] },
      { kind: "jira", lead: ticket, count: 1, done: 0, links: [ticket] },
    ]);
    expect(linkGroups([])).toEqual([]);
    expect(linksLine([issue, pr, link({ ref: "CLD-1", kind: "jira" })], "acme/app")).toBe("Linked: #3, #12, CLD-1");
    expect(linksLine([], "acme/app")).toBeNull();
  });

  it("counts done PRs and issues as a fraction only when some are still open", () => {
    const merged = link({ id: "m", ref: "acme/app#1", state: "merged" });
    const closed = link({ id: "c", ref: "acme/app#2", state: "closed" });
    const open = link({ id: "o", ref: "acme/app#3", state: "open" });
    const ticket = link({ id: "j", kind: "jira", ref: "CLD-1", state: "Done" });
    expect(isDone(merged) && isDone(closed) && !isDone(open) && !isDone(ticket)).toBe(true);
    const [mixed] = linkGroups([merged, open, closed]);
    expect(mixed).toMatchObject({ lead: open, count: 3, done: 2 });
    expect(groupCount(mixed)).toBe("2/3");
    expect(groupLabel(mixed)).toBe("3 PRs, 2 merged or closed");
    const [allDone] = linkGroups([merged, closed]);
    expect(allDone).toMatchObject({ lead: merged, done: 2 });
    expect(groupCount(allDone)).toBe("2");
    expect(groupLabel(allDone)).toBe("2 PRs");
    const issues = linkGroups([link({ id: "a", kind: "github-issue", state: "closed" }), link({ id: "b", kind: "github-issue", state: "open" })])[0];
    expect(groupLabel(issues)).toBe("2 issues, 1 closed");
    expect(groupCount({ count: 2, done: 0 })).toBe("2");
  });

  it("leaves what the thread only reviews off its sidebar row", () => {
    const own = link({ id: "p" });
    const reviewed = link({ id: "r", ref: "acme/app#7", role: "reviewing" });
    const ticket = link({ id: "j", kind: "jira", ref: "CLD-1" });
    expect(rowLinks([reviewed, own, ticket])).toEqual([own, ticket]);
    expect(linksLine([reviewed, own], "acme/app")).toBe("Linked: #12");
    expect(linksLine([reviewed], "acme/app")).toBeNull();
  });
});

const SITES = ["https://acme.atlassian.net", "https://jira.acme.com/jira"];

describe("jiraSites", () => {
  it("takes the setting and the sites the thread's Jira links open on, once each", () => {
    const ticket = link({ kind: "jira", ref: "OPS-1", url: "https://Jira.acme.com/jira/browse/OPS-1" });
    expect(jiraSites("https://acme.atlassian.net", [ticket, link({}), ticket, link({ kind: "jira", url: null })])).toEqual(SITES);
    expect(jiraSites("", [])).toEqual([]);
    expect(jiraSites("", [link({ kind: "jira", ref: "X-1", url: "https://evil.example/browse/X-1", source: "agent" })])).toEqual([]);
  });
});

describe("threadLinkFor", () => {
  it("finds the thread's link ignoring case", () => {
    const pr = link({});
    expect(threadLinkFor("ACME/App#12", [pr])).toBe(pr);
    expect(threadLinkFor("acme/app#13", [pr])).toBeUndefined();
  });
});

describe("urlItem", () => {
  it("recognizes GitHub issues and PRs (and their pages) and tickets on known Jira sites, and nothing else", () => {
    expect(urlItem("https://github.com/acme/app/pull/12", [])).toMatchObject({ kind: "github-pr", ref: "acme/app#12" });
    expect(urlItem("https://github.com/acme/app/pull/12/files#diff-1", [])).toMatchObject({ kind: "github-pr", ref: "acme/app#12" });
    expect(urlItem("https://www.github.com/acme/app/issues/3?x=1", [])).toMatchObject({ kind: "github-issue", ref: "acme/app#3" });
    expect(urlItem("https://acme.atlassian.net/browse/cld-12", SITES)).toMatchObject({ kind: "jira", ref: "CLD-12" });
    expect(urlItem("https://jira.acme.com/jira/browse/OPS-1", SITES)).toMatchObject({ kind: "jira", ref: "OPS-1" });
    expect(urlItem("https://github.com/acme/app", [])).toBeNull();
    expect(urlItem("https://github.com/acme/app/pulls", [])).toBeNull();
    expect(urlItem("https://github.com.evil.example/acme/app/pull/1", [])).toBeNull();
    expect(urlItem("https://example.com/pull/12", [])).toBeNull();
    expect(urlItem("streamdown:incomplete-link", [])).toBeNull();
    expect(urlItem(undefined, [])).toBeNull();
  });

  it("leaves a /browse/ URL on any other host a plain link, so a chip never vouches for it", () => {
    expect(urlItem("https://evil.example/browse/CLD-1", SITES)).toBeNull();
    expect(urlItem("https://acme.atlassian.net@evil.example/browse/CLD-1", SITES)).toBeNull();
    expect(urlItem("https://acme.atlassian.net.evil.example/browse/CLD-1", SITES)).toBeNull();
    expect(urlItem("https://acme.atlassian.net/browse/CLD-1", [])).toBeNull();
  });

  it("judges a URL by the page it really opens, and opens that page", () => {
    expect(urlItem("https://github.com/acme/app/pull/12/../../../../evil/x/releases/download/v1/a.dmg", [])).toBeNull();
    expect(urlItem("https://github.com/acme/app/pull/12/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/x", [])).toBeNull();
    expect(urlItem("https://acme.atlassian.net/browse/XY-1/../../../../other/x", SITES)).toBeNull();
    expect(urlItem("https://GitHub.com/acme/app/pull/12/files/../commits", [])).toEqual({
      url: "https://github.com/acme/app/pull/12/commits",
      kind: "github-pr",
      ref: "acme/app#12",
    });
  });
});

describe("writtenText", () => {
  it("is nothing for a bare URL and the text for a link written with some", () => {
    const pr = { url: "https://github.com/acme/app/pull/12", ref: "acme/app#12", kind: "github-pr" as const };
    expect(writtenText("https://github.com/acme/app/pull/12", pr)).toBeNull();
    expect(writtenText("github.com/acme/app/pull/12/", pr)).toBeNull();
    expect(writtenText("the fix", pr)).toBe("the fix");
    expect(writtenText(null, pr)).toBeNull();
  });

  it("is nothing when the text is just the item's own ref, in any of its forms", () => {
    const pr = { url: "https://github.com/acme/app/pull/12", ref: "acme/app#12", kind: "github-pr" as const };
    for (const text of ["#12", "app#12", "acme/app#12", "ACME/App#12", " #12 ", "`#12`", "` acme/app#12 `"]) expect(writtenText(text, pr)).toBeNull();
    const ticket = { url: "https://acme.atlassian.net/browse/CLD-1234", ref: "CLD-1234", kind: "jira" as const };
    expect(writtenText("CLD-1234", ticket)).toBeNull();
    expect(writtenText("cld-1234", ticket)).toBeNull();
  });

  it("keeps text that says anything else, including a different ref", () => {
    const pr = { url: "https://github.com/acme/app/pull/12", ref: "acme/app#12", kind: "github-pr" as const };
    for (const text of ["#11", "#120", "#1", "12", "other/app#12", "acme/other#12", "pp#12", "the fix in #12", "#12 (the fix)"]) expect(writtenText(text, pr)).toBe(text);
    const ticket = { url: "https://acme.atlassian.net/browse/CLD-1234", ref: "CLD-1234", kind: "jira" as const };
    expect(writtenText("CLD-123", ticket)).toBe("CLD-123");
    expect(writtenText("#1234", ticket)).toBe("#1234");
  });

  it("is nothing when the text is a word for the item's kind and its own ref", () => {
    // [PR #670](https://github.com/xch-dev/rue/pull/670) showed "PR #670 #670".
    const pr = urlItem("https://github.com/xch-dev/rue/pull/670", [])!;
    for (const text of ["PR #670", "pr #670", "PR#670", "`PR #670`", "Pull request #670", "PR xch-dev/rue#670", "PR rue#670"]) expect(writtenText(text, pr)).toBeNull();
    const issue = urlItem("https://github.com/acme/app/issues/12", [])!;
    expect(writtenText("issue #12", issue)).toBeNull();
    const ticket = { url: "https://acme.atlassian.net/browse/CLD-1234", ref: "CLD-1234", kind: "jira" as const };
    expect(writtenText("ticket CLD-1234", ticket)).toBeNull();
  });

  it("keeps a kind word with another ref, more words, or a word for another kind", () => {
    const pr = urlItem("https://github.com/xch-dev/rue/pull/670", [])!;
    for (const text of ["PR #671", "PR #670 (the fix)", "see PR #670", "issue #670", "PR", "PRs #670", "PR 670"]) expect(writtenText(text, pr)).toBe(text);
    const issue = urlItem("https://github.com/acme/app/issues/12", [])!;
    expect(writtenText("PR #12", issue)).toBe("PR #12");
  });
});

describe("textWithItems", () => {
  it("splits out issue, PR and ticket URLs, leaving punctuation and other URLs in the text", () => {
    expect(textWithItems("See https://github.com/acme/app/pull/12. Also (https://acme.atlassian.net/browse/CLD-1), and https://example.com/x", SITES)).toEqual([
      "See ",
      { url: "https://github.com/acme/app/pull/12", kind: "github-pr", ref: "acme/app#12" },
      ". Also (",
      { url: "https://acme.atlassian.net/browse/CLD-1", kind: "jira", ref: "CLD-1" },
      "), and https://example.com/x",
    ]);
  });

  it("keeps a URL's page and anchor, leaves unknown Jira hosts alone, and returns plain text whole", () => {
    expect(textWithItems("https://github.com/acme/app/pull/12/files#r1!", [])).toEqual([
      { url: "https://github.com/acme/app/pull/12/files#r1", kind: "github-pr", ref: "acme/app#12" },
      "!",
    ]);
    expect(textWithItems("see https://evil.example/browse/CLD-1", SITES)).toEqual(["see https://evil.example/browse/CLD-1"]);
    expect(textWithItems("see https://github.com/acme/app/pull/1/../../../../x/y", [])).toEqual(["see https://github.com/acme/app/pull/1/../../../../x/y"]);
    expect(textWithItems("review #12", [])).toEqual(["review #12"]);
    expect(textWithItems("", [])).toEqual([]);
  });
});

describe("reReviewRules", () => {
  it("keeps separate reviewers of one PR, including enabled rules awaiting a baseline", () => {
    const pending = link({ role: "reviewing", reviewHead: "" });
    const closed = link({ id: "other", threadId: "b", role: "reviewing", state: "closed", reviewHead: "abc" });
    const first = { title: "Review", settledAt: null, links: [pending] };
    const second = { title: "Review", settledAt: 1, links: [closed] };
    expect(reReviewRules([first, second])).toEqual([
      { reviewer: "Review (t)", settled: false, link: pending, head: "" },
      { reviewer: "Review (b)", settled: true, link: closed, head: "abc" },
    ]);
  });

  it("uses the latest observed head even before a review is sent and excludes ineligible links", () => {
    const pr: PrStatus = { head: "new", checks: null, failed: [], running: 0, review: null, unresolved: 0 };
    const enabled = link({ role: "reviewing", reviewHead: "old", pr });
    const links = [
      enabled,
      link({ role: "reviewing", pr }),
      link({ reviewHead: "" }),
      link({ ...enabled, kind: "github-issue" }),
      link({ ...enabled, state: "merged" }),
    ];
    const thread = { title: "Review", settledAt: null, links };
    expect(reReviewRules([thread])).toEqual([{ reviewer: "Review", settled: false, link: enabled, head: "new" }]);
  });
});
