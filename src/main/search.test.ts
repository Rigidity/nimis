import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replyText, type Thread, type ThreadEvent } from "@shared/types";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { parseQuery, snippet } from "./search";
import { fromSdk } from "../test/sdkEvents";

/** The migration that added search; databases from before it ran the ones before. */
const SEARCH_MIGRATION = 11;

function makeStore(migrations?: readonly string[]) {
  const file = join(tempDir(), "nimis.db");
  return { file, store: new Store(file, migrations) };
}

let n = 0;
// Tracked here rather than looked up, as reading a project needs tables that older schemas some tests play forward don't have yet.
const madeProjects = new WeakMap<Store, Set<string>>();
function addThread(store: Store, title: string, projectId = "p1"): Thread {
  const made = madeProjects.get(store) ?? new Set<string>();
  madeProjects.set(store, made);
  if (!made.has(projectId)) {
    made.add(projectId);
    store.insertProject({ id: projectId, name: projectId, path: `/tmp/${projectId}`, setupScript: "", createdAt: 1 });
  }
  const now = ++n;
  return store.insertThread({
    id: `t${now}`, projectId, title, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
    branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "default", effort: "medium", costUsd: 0, error: null, createdAt: now, updatedAt: now,
  });
}

const user = (text: string): ThreadEvent => ({ kind: "user", text });
const assistant = (content: unknown, parent: string | null = null): ThreadEvent =>
  fromSdk({ type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content } });
/** An assistant message as nimis stored it before its events were provider-neutral. */
const storedSdk = (content: unknown, parent: string | null = null): ThreadEvent =>
  ({ kind: "sdk", message: { type: "assistant", parent_tool_use_id: parent, message: { role: "assistant", content } } }) as unknown as ThreadEvent;

describe("parseQuery", () => {
  it("matches each word as a prefix, quoted so nothing is read as FTS syntax", () => {
    expect(parseQuery('  flaky "test" OR NEAR(xy) ')?.fts).toBe('"flaky"* "test"* "or"* "near"* "xy"*');
    // A single letter would be the prefix of nearly every word.
    expect(parseQuery("a fix")?.fts).toBe('"a" "fix"*');
  });

  it("finds nothing to search for in punctuation", () => {
    expect(parseQuery("  #  ")).toBeNull();
    expect(parseQuery("")).toBeNull();
  });

  it("keeps a pasted paragraph to a query SQLite can run", () => {
    const q = parseQuery(Array.from({ length: 1500 }, (_, i) => `w${i}`).join(" ") + " " + "x".repeat(100_000))!;
    expect(q.fts.split(" ")).toHaveLength(32);
    expect(parseQuery("y".repeat(100_000))!.fts).toBe(`"${"y".repeat(100)}"*`);
  });

  it("folds case and accents like the message index", () => {
    const q = parseQuery("ÜBER café")!;
    expect(q.fts).toBe('"uber"* "cafe"*');
    expect(q.title("Über das Café")).toBe(true);
    expect(q.title("Über")).toBe(false);
    expect(q.link("ABC-1", "Cafe über alles")).toBe(true);
  });

  it("treats a ref as a whole", () => {
    expect(parseQuery("#12")?.fts).toBe('"12"');
    expect(parseQuery("Rigidity/nimis#12")?.fts).toBe('"12"');
    expect(parseQuery("abc-123")?.fts).toBe('"abc 123"');
    const short = parseQuery("#12")!;
    expect([short.link("Rigidity/nimis#12", null), short.link("Rigidity/nimis#123", null), short.link("a/b#112", null)]).toEqual([true, false, false]);
    expect([short.title("Fix #12 now"), short.title("Fix #123"), short.title("#12")]).toEqual([true, false, true]);
    const full = parseQuery("rigidity/nimis#12")!;
    expect([full.link("Rigidity/nimis#12", null), full.link("other/Rigidity/nimis#12", null), full.link("x/rigidity/nimis#12", null)]).toEqual([true, false, false]);
    const jira = parseQuery("cld-12")!;
    expect([jira.link("CLD-12", null), jira.link("XCLD-12", null), jira.title("see CLD-12."), jira.title("ACLD-12"), jira.title("CLD-123")]).toEqual([true, false, true, false, false]);
  });
});

describe("snippet", () => {
  const q = parseQuery("flak tes")!;

  it("marks the matching words and keeps the snippet on one line", () => {
    expect(snippet("  Fixed the flaky\n\ntest in CI. ", q.word)).toEqual([
      { text: "Fixed the ", match: false },
      { text: "flaky", match: true },
      { text: " ", match: false },
      { text: "test", match: true },
      { text: " in CI.", match: false },
    ]);
  });

  it("cuts a long message around its first match", () => {
    const words = Array.from({ length: 100 }, (_, i) => `w${i}`);
    words[50] = "Flaky";
    const parts = snippet(words.join(" "), q.word);
    expect(parts[0].text.startsWith("…w44 ")).toBe(true);
    expect(parts[1]).toEqual({ text: "Flaky", match: true });
    expect(parts[2].text.endsWith(" w67…")).toBe(true);
    // Near the end, it shows the last words rather than fewer.
    words[50] = "w50";
    words[98] = "flaky";
    expect(snippet(words.join(" "), q.word).map((p) => p.text).join("")).toBe(`…${words.slice(76).join(" ")}`);
  });

  it("matches one-letter words and refs whole, accents or not", () => {
    expect(snippet("a apple", parseQuery("a")!.word).filter((p) => p.match)).toEqual([{ text: "a", match: true }]);
    expect(snippet("see #12 and #123", parseQuery("#12")!.word)).toEqual([
      { text: "see #", match: false },
      { text: "12", match: true },
      { text: " and #123", match: false },
    ]);
    expect(snippet("Le café", parseQuery("cafe")!.word)).toContainEqual({ text: "café", match: true });
  });
});

describe("Store.search", () => {
  it("finds messages by word prefix and snippets around them", () => {
    const { store } = makeStore();
    const t = addThread(store, "Something");
    store.appendEvent(t.id, user("Please fix the flaky login test"));
    const reply = store.appendEvent(t.id, assistant([{ type: "text", text: "I fixed the flaky test by waiting for the server." }]));
    const [result] = store.search("flak serv");
    expect(result).toMatchObject({ threadId: t.id, title: false, links: [], hitCount: 1 });
    expect(result.hits).toEqual([
      expect.objectContaining({ seq: reply.seq, from: "assistant", snippet: expect.arrayContaining([{ text: "flaky", match: true }, { text: "server", match: true }]) }),
    ]);
    expect(store.search("fla").map((r) => r.hitCount)).toEqual([2]);
    expect(store.search("nothing here")).toEqual([]);
  });

  it("indexes only the user's messages and the thread's own assistant text", () => {
    const { store } = makeStore();
    const t = addThread(store, "Thread");
    store.appendEvent(t.id, { kind: "setup", stream: "stdout", text: "zebra" });
    store.appendEvent(t.id, { kind: "error", text: "zebra" });
    store.appendEvent(t.id, assistant([{ type: "text", text: "zebra" }], "toolu_1"));
    store.appendEvent(t.id, assistant([{ type: "tool_use", id: "x", name: "Bash", input: { command: "zebra" } }]));
    store.appendEvent(t.id, fromSdk({ type: "user", message: { content: [{ type: "tool_result", content: "zebra" }] } }));
    expect(store.search("zebra")).toEqual([]);
    // Odd shapes are stored without being indexed, never refused.
    store.appendEvent(t.id, { kind: "reply", blocks: "zebra as a string" } as unknown as ThreadEvent);
    store.appendEvent(t.id, { kind: "reply", blocks: ["zebra", 3, null, { type: "text" }, { type: "text", text: 5 }] } as unknown as ThreadEvent);
    store.appendEvent(t.id, { kind: "reply", blocks: null } as unknown as ThreadEvent);
    store.appendEvent(t.id, { kind: "user", text: 12 } as unknown as ThreadEvent);
    // Nested past SQLite's JSON depth limit, which its JSON functions refuse to read.
    let deep: unknown = "zebra";
    for (let i = 0; i < 1100; i++) deep = [deep];
    store.appendEvent(t.id, assistant([{ type: "tool_use", id: "z", name: "Bash", input: { deep } }]));
    expect(store.search("zebra")).toEqual([]);
    expect(store.listEvents(t.id)).toHaveLength(10);
    const both = store.appendEvent(t.id, assistant([{ type: "text", text: "first zebra" }, { type: "tool_use", id: "y", name: "Read", input: {} }, { type: "text", text: "second" }]));
    expect(store.search("zebra second")[0].hits.map((h) => h.seq)).toEqual([both.seq]);
  });

  it("matches titles and links, putting those threads first", () => {
    const { store } = makeStore();
    const byMessage = addThread(store, "Unrelated");
    store.appendEvent(byMessage.id, user("the login page is broken"));
    const byTitle = addThread(store, "Fix login redirect");
    const byLink = addThread(store, "Other");
    store.saveLink({ id: "l1", threadId: byLink.id, kind: "github-issue", ref: "Rigidity/nimis#12", url: null, role: "implementing", source: "user", title: "Login fails on Safari", state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false });
    const results = store.search("login");
    expect(results.map((r) => r.threadId)).toEqual([byLink.id, byTitle.id, byMessage.id]);
    expect(results[0]).toMatchObject({ title: false, links: ["Rigidity/nimis#12"], hits: [] });
    expect(results[1]).toMatchObject({ title: true, links: [], hits: [] });
    expect(store.search("safari")[0].links).toEqual(["Rigidity/nimis#12"]);
  });

  it("matches refs whole, and leaves out removed links", () => {
    const { store } = makeStore();
    const twelve = addThread(store, "Twelve");
    const link = { kind: "github-pr" as const, url: null, role: "implementing" as const, source: "user" as const, title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false };
    store.saveLink({ ...link, id: "a", threadId: twelve.id, ref: "Rigidity/nimis#12" });
    const other = addThread(store, "Fixes #123");
    store.saveLink({ ...link, id: "b", threadId: other.id, ref: "Rigidity/nimis#123" });
    const jira = addThread(store, "Ticket");
    store.saveLink({ ...link, kind: "jira", id: "c", threadId: jira.id, ref: "CLD-12" });
    const removed = addThread(store, "Removed");
    store.saveLink({ ...link, id: "d", threadId: removed.id, ref: "Rigidity/nimis#12", dismissed: true });
    const titled = addThread(store, "Follow up on #12");
    expect(store.search("#12").map((r) => r.threadId).sort()).toEqual([twelve.id, titled.id].sort());
    const said = addThread(store, "Said");
    store.appendEvent(said.id, user("this is about #12 really"));
    store.appendEvent(other.id, user("and this one about #123"));
    expect(store.search("#12").map((r) => r.threadId)).toContain(said.id);
    expect(store.search("#12").map((r) => r.threadId)).not.toContain(other.id);
    // The index drops the "#", but a bare 12 isn't the ref; a link to the PR is.
    const counted = addThread(store, "Counted");
    store.appendEvent(counted.id, user("12 tests passed on line 12"));
    const url = addThread(store, "Url");
    store.appendEvent(url.id, user("see https://github.com/Rigidity/nimis/pull/12 for it"));
    expect(store.search("#12").map((r) => r.threadId)).not.toContain(counted.id);
    expect(store.search("#12").map((r) => r.threadId)).toContain(url.id);
    expect(store.search("Rigidity/nimis#12").map((r) => r.threadId)).not.toContain(counted.id);
    const jiraSaid = addThread(store, "Jira said");
    store.appendEvent(jiraSaid.id, user("working on cld-12 now, not cld 12"));
    // The links first; then the messages that say the ref.
    expect(store.search("rigidity/nimis#12").map((r) => r.threadId)).toEqual([twelve.id, said.id, url.id]);
    expect(store.search("cld-12").map((r) => r.threadId)).toEqual([jira.id, jiraSaid.id]);
  });

  it("puts the best matching messages first, within a thread and across threads", () => {
    const { store } = makeStore();
    const filler = "nothing to see here at all ".repeat(40);
    // Written in the opposite order to how well they match, so newest first wouldn't pass.
    const strong = addThread(store, "Strong");
    const best = store.appendEvent(strong.id, user("otter otter otter"));
    const meh = store.appendEvent(strong.id, user(`${filler} otter ${filler}`));
    const weak = addThread(store, "Weak");
    store.appendEvent(weak.id, user(`${filler} otter ${filler}`));
    const results = store.search("otter");
    expect(results.map((r) => r.threadId)).toEqual([strong.id, weak.id]);
    expect(results[0].hits.map((h) => h.seq)).toEqual([best.seq, meh.seq]);
  });

  it("shows a few messages per thread, counts the rest, and stops at the limit", () => {
    const { store } = makeStore();
    const many = addThread(store, "Many");
    for (let i = 0; i < 5; i++) store.appendEvent(many.id, user(`heron number ${i}`));
    expect(store.search("heron")[0]).toMatchObject({ hitCount: 5, hits: expect.any(Array) });
    expect(store.search("heron")[0].hits).toHaveLength(3);
    addThread(store, "heron one");
    addThread(store, "heron two");
    expect(store.search("heron")).toHaveLength(3);
    expect(store.search("heron", 2)).toHaveLength(2);
    // Every word must be in a title.
    expect(store.search("heron one").filter((r) => r.title)).toHaveLength(1);
  });

  it("finds words with or without their accents", () => {
    const { store } = makeStore();
    const t = addThread(store, "Thread");
    store.appendEvent(t.id, user("the café menu"));
    expect(store.search("cafe")).toHaveLength(1);
    expect(store.search("CAFÉ")).toHaveLength(1);
  });

  it("forgets a thread's messages when it's deleted, with its project or alone", () => {
    const { store } = makeStore();
    const a = addThread(store, "A", "p1");
    const b = addThread(store, "B", "p2");
    store.appendEvent(a.id, user("walrus"));
    store.appendEvent(b.id, user("walrus"));
    expect(store.search("walrus")).toHaveLength(2);
    store.deleteThread(a.id);
    expect(store.search("walrus").map((r) => r.threadId)).toEqual([b.id]);
    store.deleteProject("p2");
    expect(store.search("walrus")).toEqual([]);
  });

  it("indexes the messages stored before search existed", () => {
    const { file, store: before } = makeStore(MIGRATIONS.slice(0, SEARCH_MIGRATION));
    const t = addThread(before, "Old");
    before.appendEvent(t.id, user("an old message about capybaras"));
    before.appendEvent(t.id, storedSdk([{ type: "text", text: "Capybaras, noted." }]));
    before.appendEvent(t.id, storedSdk([{ type: "text", text: "capybaras from a sub-agent" }], "toolu_1"));
    const after = new Store(file);
    expect(after.search("capybara")[0].hitCount).toBe(2);
    // New messages are indexed too, after the old ones.
    after.appendEvent(t.id, user("capybara again"));
    expect(after.search("capybara")[0].hitCount).toBe(3);
    const db = new DatabaseSync(file);
    expect(db.prepare("SELECT count(*) AS n FROM message_text").get()).toEqual({ n: 3 });
    db.close();
  });

  it("counts the messages it indexes at upgrade as older than any stored since, and in the order they were written", () => {
    const { file, store: before } = makeStore(MIGRATIONS.slice(0, SEARCH_MIGRATION));
    // Thread ids are random; the newer thread's sorts first.
    const old = addThread(before, "Old");
    const fresh = addThread(before, "Fresh");
    const db = new DatabaseSync(file);
    db.exec(`UPDATE threads SET id = 'zzzz' WHERE id = '${old.id}'; UPDATE threads SET id = 'aaaa' WHERE id = '${fresh.id}';`);
    db.close();
    for (let i = 0; i < 600; i++) before.appendEvent("zzzz", user(`deploy ${i}`));
    for (let i = 0; i < 600; i++) before.appendEvent("aaaa", user(`deploy ${i}`));
    const after = new Store(file);
    expect(after.search("deploy").map((r) => r.threadId)).toEqual(["aaaa"]);
  });
});

describe("Backend.searchThreads", () => {
  it("finds a turn's messages once they're stored, and opens at the matching one", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "tell me about the pelican module", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const [result] = t.backend.searchThreads("pelican");
    const first = t.store.listEvents(thread.id).find((e) => e.event.kind === "user")!;
    expect(result).toMatchObject({ threadId: thread.id, hits: expect.arrayContaining([expect.objectContaining({ seq: first.seq, from: "user" })]) });
    // The fake agent's reply is indexed too.
    const reply = t.store.listMessageEvents(thread.id, 10).find((e) => e.event.kind === "reply")!;
    const word = replyText(reply.event).match(/[A-Za-z]{4,}/)![0];
    expect(t.backend.searchThreads(word)[0].hits.some((h) => h.seq === reply.seq && h.from === "assistant")).toBe(true);
  });
});
