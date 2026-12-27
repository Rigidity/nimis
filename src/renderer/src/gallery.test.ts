import { expect, it } from "vitest";
import { type ThreadEvent } from "@shared/types";
import { viewedImageSource, VIEWED_IMAGE } from "@shared/localLink";
import { fromSdk } from "../../test/sdkEvents";
import { captureLabel, capturePosition, galleryIndex, pageStart, provenance, replyImages, selectedSource } from "./gallery";
import { buildTimeline } from "./timelineItems";

const timeline = (events: ThreadEvent[]) => buildTimeline(events.map((event, i) => ({ seq: i + 1, threadId: "t", at: i + 1, event })));
const message = (text: string, agent?: string): ThreadEvent => ({ kind: "reply", phase: "commentary", agent, blocks: [{ type: "text", text }] });
const call = (id: string, path: string, agent?: string): ThreadEvent => ({
  kind: "reply", agent, blocks: [{ type: "tool", id, name: "Read", input: { file_path: path } }],
});
const view = (toolId: string, file?: string): ThreadEvent => ({
  kind: "tool-results", results: [{ toolId, text: VIEWED_IMAGE, isError: false, images: file ? [{ mediaType: "image/png", file }] : [] }],
});
const end: ThreadEvent = { kind: "turn-end", ok: true, durationMs: 1, turns: 1, sessionCostUsd: null };

it("matches rendered images, including references and HTML, with no reads or path scraping", () => {
  expect(replyImages(`![home](file:///game/home%20screen.png) ![Next][next]

[next]: /game/menu.png

<img src="arena.png" alt="Arena">

![External](https://example.org/a.png)

[screenshot](/file.png) /path.png \`![code](/secret.png)\`

<!-- ![hidden](/ignore.png) -->

~~~md
![code](/hidden.png)
~~~
`)).toEqual([
    { title: "home", image: { kind: "local", path: "file:///game/home%20screen.png" } },
    { title: "Next", image: { kind: "local", path: "/game/menu.png" } },
    { title: "Arena", image: { kind: "local", path: "arena.png" } },
    { title: "External", image: { kind: "remote", url: "https://example.org/a.png" } },
  ]);
  expect(replyImages("![](../a.png) ![](//bad.test/a.png) ![](javascript:bad) ![](data:image/png;base64,AAAA)")).toEqual([]);
});

it("keeps live runs and stable source positions beyond mounted history, grouping repeats by identity within a turn", () => {
  const events: ThreadEvent[] = [];
  for (let i = 0; i < 500; i++) {
    events.push({ kind: "user", text: "Run " + i, attachments: [{ kind: "image", name: "shot.png", file: "shared.png", mediaType: "image/png" }] },
      call("a" + i, "/a/shot.png"), view("a" + i, "shared.png"),
      call("b" + i, "/a/shot.png"), view("b" + i, i + ".png"),
      call("c" + i, "/c/shot.png"), view("c" + i), message("![end](/c/shot.png)"), end);
  }
  const index = galleryIndex();
  const runs = index(timeline(events), "t", false);
  expect(runs).toHaveLength(500);
  expect(runs[0].prompt).toBe("Run 499");
  const first = runs.at(-1)!;
  expect(first.images.map(i => i.title)).toEqual(["shot.png", "shot.png", "shot.png"]);
  expect(first.images.map(captureLabel)).toEqual(["1 · shot.png", "2 · shot.png", "3 · shot.png"]);
  expect(first.images.map(provenance)).toEqual(["Saved at view time", "Saved at view time", "Current file"]);
  expect(first.images.map(i => i.sources.map(s => s.key))).toEqual([["1", "2.0"], ["4.0"], ["6.0", "8.0"]]);
  expect(first.images[1].sources[0]).toMatchObject({ row: "2.0", reveal: "b0" });
  events.push({ kind: "user", text: "One more" }, message("![start](/a/shot.png)"), call("live", "/b/shot.png"));
  const live = index(timeline(events), "t", true);
  expect(live[0]).toMatchObject({ prompt: "One more", live: true, images: [{ title: "start" }] });
  expect(live[1]).toEqual(runs[0]);
  events.push(view("live"));
  expect(index(timeline(events), "t", true)[0].images.map(i => i.title)).toEqual(["start", "shot.png"]);
});

it("uses Claude result bytes and visible child chats, ignoring failed and unrelated reads", () => {
  const run = galleryIndex()(timeline([
    call("read", "/a/shot.png"),
    fromSdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ] }] } }),
    { kind: "reply", blocks: [{ type: "tool", name: "Agent", id: "child", input: {} }] },
    message("![child](child.png)", "child"), call("view", "space #?.png", "child"), view("view"),
    call("fake", "/x.png"), { kind: "tool-results", results: [{ toolId: "fake", text: "/x.png", isError: false }] },
    call("error", "/bad.png"), { kind: "tool-results", results: [{ toolId: "error", text: VIEWED_IMAGE, isError: true }] },
    call("denied", "/bad.png"), { kind: "denied", toolUseId: "denied" }, view("denied"),
    message("![last](last.png)"),
  ]), "t", false)[0];
  expect(run.images.map(i => i.image)).toEqual([
    { kind: "inline", url: "data:image/png;base64,AAAA" },
    { kind: "local", path: "child.png" },
    { kind: "local", path: "space %23%3F.png" },
    { kind: "local", path: "last.png" },
  ]);
  expect(run.images[1].sources[0]).toMatchObject({ agent: "child", reveal: "message:4.0" });
  expect(run.images[2].sources[0]).toMatchObject({ agent: "child", reveal: "view" });
  for (const path of ["https://example.org", "//example.org", "../x.png", "/a/../x", "file:///x", "\0"]) expect(viewedImageSource(path)).toBeNull();
});

it("orders parallel legacy reports by their actual results and keeps jumps unique", () => {
  const run = galleryIndex()(timeline([
    { kind: "reply", blocks: ["left", "right"].map(id => ({ type: "tool", name: "Agent", id, input: {} })) },
    call("step", "first.png", "left"), view("step"),
    { kind: "tool-results", results: ["right", "left"].map(toolId => ({ toolId, text: `![${toolId}](${toolId}.png)`, isError: false })) },
  ]), "t", false)[0];
  expect(run.images.map(c => c.title)).toEqual(["first.png", "right", "left"]);
  expect(run.images.map(c => c.sources[0].agent)).toEqual(["left", "right", "left"]);
  expect(new Set(run.images.map(c => c.id)).size).toBe(3);
});

it("keeps a current-file fallback and chat jump if saving the copy failed", () => {
  const [run] = galleryIndex()(timeline([
    call("a", "shot.png"),
    { kind: "tool-results", results: [{ toolId: "a", text: VIEWED_IMAGE + "\n[image]", isError: false }] },
  ]), "t", false);
  expect(run.images[0]).toMatchObject({ image: { kind: "local", path: "shot.png" }, sources: [{ reveal: "a" }] });
});

it("skips dashboard placeholders and uses plain prompt headings", () => {
  const chat = timeline([
    { kind: "user", text: "Inspect **dawn** ![ridge](frame.png)" },
    { kind: "reply", blocks: [{ type: "text", text: "![photo](question.png)", dashboardQuestionId: "q" }] },
  ]);
  const index = galleryIndex();
  const shown = new Map([["q", { revision: 1 } as import("./cardAnswer").CardItem]]);
  expect(index(chat, "t", false, shown)).toEqual([]);
  expect(index(chat, "t", false)).toMatchObject([{ prompt: "Inspect dawn ridge", images: [{ title: "photo" }] }]);
});

it("previews named screenshot files over the inline budget without scanning other file attachments", () => {
  const chat = timeline([{ kind: "user", text: "landing", attachments: [
    { kind: "file", name: "wide.PNG", size: 4194304, path: "/thread/files/abc/wide #1.PNG" },
    { kind: "file", name: "notes.txt", size: 90, path: "/thread/files/abc/notes.txt" },
  ] }]);
  const [run] = galleryIndex()(chat, "t", false);
  expect(run.images.map(captureLabel)).toEqual(["wide.PNG"]);
  expect(run.images[0].image).toEqual({ kind: "local", path: "/thread/files/abc/wide %231.PNG" });
});

it("keeps the grid on a valid page when a live update removes the last capture", () => {
  expect(pageStart(60, 61)).toBe(60);
  expect(pageStart(60, 60)).toBe(0);
  expect(pageStart(120, 0)).toBe(0);
});

it("keeps background child captures between turns out of the next prompt", () => {
  const runs = galleryIndex()(timeline([
    { kind: "user", text: "Start" },
    { kind: "reply", blocks: [{ type: "tool", id: "child", name: "Agent", input: { run_in_background: true } }] },
    end, message("![late](same.png)", "child"),
    { kind: "user", text: "Next" }, message("![new](same.png)"),
  ]), "t", true);
  expect(runs.map(r => [r.prompt, r.live, r.images.map(c => c.title)])).toEqual([
    ["Next", true, ["new"]], ["", false, ["late"]],
  ]);
});

it("keeps the selected capture when a slower duplicate becomes its first source", () => {
  const events = [call("first", "x.png"), call("second", "y.png"), view("second", "same.png")];
  const index = galleryIndex();
  const selected = index(timeline(events), "t", true)[0].images[0].id;
  const [run] = index(timeline([...events, view("first", "same.png")]), "t", true);
  expect(run.images).toHaveLength(1);
  expect(run.images[0].id).not.toBe(selected);
  expect(capturePosition(run.images, selected)).toBe(0);
  expect(selectedSource(run.images[0], selected).reveal).toBe("second");
});

it("keeps a manually chosen source when a duplicate lands before it", () => {
  const events = [call("a", "x.png"), call("b", "x.png"), call("c", "x.png"), view("a", "same.png"), view("c", "same.png")];
  const index = galleryIndex();
  const before = index(timeline(events), "t", true)[0].images[0];
  const chosen = before.sources[1].occurrence;
  const after = index(timeline([...events, view("b", "same.png")]), "t", true)[0].images[0];
  expect(after.sources.map(s => s.reveal)).toEqual(["a", "b", "c"]);
  expect(selectedSource(after, chosen)).toMatchObject({ key: "3.0", reveal: "c" });
});
