import type { Nodes } from "hast";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { replyHeadline } from "@shared/headline";
import type { CardItem } from "./cardAnswer";
import { unified } from "unified";
import { canPreviewLocalImage, localImageSource, viewedImageSource, VIEWED_IMAGE } from "@shared/localLink";
import { isAgentTool, toolLabel } from "@shared/tools";
import type { ToolImage } from "@shared/types";
import { parseChatBlocks, REHYPE_PLUGINS, REMARK_PLUGINS } from "./lib/markdownPlugins";
import { disclosureId, endsTurn, onDashboard, type Item, type Timeline, type ToolItem } from "./timelineItems";
import { inputSummary } from "./turnTrigger";

type ImageRef = ToolImage | { kind: "local"; path: string } | { kind: "remote"; url: string };
export type Source = { occurrence: string; key: string; row: string; agent?: string; reveal?: string; label: string; at?: number; savedView?: boolean };
export type Capture = { id: string; image: ImageRef; title: string; ordinal?: number; sources: Source[] };
export type Run = { key: string; prompt: string; at?: number; images: Capture[]; live: boolean };

// Run the chat's Markdown plugins without mounting components or loading any URLs.
// In particular, code samples, comments and plain paths aren't image references.
const processor = unified().use(remarkParse).use(REMARK_PLUGINS)
  .use(remarkRehype, { allowDangerousHtml: true }).use(REHYPE_PLUGINS);

type Picture = { image: ImageRef; title: string };
export function replyImages(text: string): Picture[] {
  const found: Picture[] = [];
  function visit(node: Nodes) {
    if (node.type === "element") {
      const { path, src, alt } = node.properties;
      const title = typeof alt === "string" && alt.trim();
      if (node.tagName === "nimis-image" && typeof path === "string" && path && localImageSource(path))
        found.push({ image: { kind: "local", path }, title: title || path.split("/").at(-1)! });
      if (node.tagName === "img" && typeof src === "string" && /^https:\/\//i.test(src) && URL.canParse(src))
        found.push({ image: { kind: "remote", url: src }, title: title || new URL(src).host });
    }
    if ("children" in node) node.children.forEach(visit);
  }
  for (const block of parseChatBlocks(text)) visit(processor.runSync(processor.parse(block)));
  return found;
}

function identity(image: ImageRef) {
  switch (image.kind) {
    // ImageFiles names are content hashes. Never group by a display filename.
    case "file": return image.name;
    case "local": return JSON.stringify(localImageSource(image.path));
    default: return image.url;
  }
}

function toolImages(tool: ToolItem): Picture[] {
  const path = tool.name === "Read" && (tool.input as { file_path?: unknown } | null)?.file_path;
  const title = typeof path === "string" && path.split("/").at(-1) || toolLabel(tool.name);
  const result = tool.result;
  if (!result) return [];
  if (result.images.length) return result.images.map(image => ({ image, title }));
  // Only a completed image view, never an arbitrary Read, a denial, or a filename in output.
  const src = !tool.denied && !result.isError && (result.text === VIEWED_IMAGE || result.text === VIEWED_IMAGE + "\n[image]") && viewedImageSource(path);
  return src ? [{ image: { kind: "local", path: src }, title }] : [];
}

type Entry = { item: Exclude<Item, { kind: "tools" }> | ToolItem; row: string; agent?: string };

/** Index references only, scoped to the open gallery. Cache parsing through live timeline rebuilds. */
export function galleryIndex() {
  const messages = new Map<string, Picture[]>();
  return (timeline: Timeline, threadId: string, running: boolean, shown?: ReadonlyMap<string, CardItem>): Run[] => {
    const entries: Entry[] = [];
    function collect(items: Item[], agent?: string) {
      for (const item of items) {
        if (item.kind === "tools") {
          for (const tool of item.tools) if (tool.result && !isAgentTool(tool.name)) entries.push({ item: tool, row: item.key, agent });
        } else if (item.kind === "user" || item.kind === "assistant-text" || endsTurn(item))
          entries.push({ item, row: item.key, agent });
      }
    }
    collect(timeline.items);
    for (const agent of timeline.agents.values()) {
      collect(agent.items, agent.toolUseId);
      // Older sessions can show only the report at the end of SubagentChat.
      if (agent.reportKey && agent.report && !agent.items.some(i => i.kind === "assistant-text")) {
        const key = agent.reportKey;
        entries.push({ item: { kind: "assistant-text", key, text: agent.report, at: agent.lastAt }, row: key, agent: agent.toolUseId });
      }
    }
    // Each list already preserves the order of blocks in an event. Merge child activity by event.
    if (timeline.agents.size) entries.sort((a, b) => parseInt(a.item.key, 10) - parseInt(b.item.key, 10)
      || (a.item.key.includes(".report") && b.item.key.includes(".report")
        ? a.item.key.localeCompare(b.item.key, undefined, { numeric: true }) : 0));
    const runs: Run[] = [];
    let run: Run | undefined;
    let continued = false;
    const seen = new Map<string, Capture>();
    for (const { item, row, agent } of entries) {
      const tool = "id" in item;
      // Background child activity between turns predates the next user prompt.
      if (!agent && !tool && (endsTurn(item) || (item.kind === "user" && (item.imported || continued)))) {
        if (run) run.live = false;
        run = undefined;
        seen.clear();
        if (item.kind !== "user") continue;
      }
      if (!run) {
        continued = !!agent;
        run = { key: item.key, prompt: "", images: [], live: running };
      }
      let pictures: Picture[];
      let label: string;
      if (tool) {
        pictures = toolImages(item);
        label = toolLabel(item.name);
      } else if (item.kind === "user") {
        if (!agent && !run.prompt) {
          const summary = inputSummary(item);
          run.prompt = /[!*`<\[]/.test(summary) ? replyHeadline(summary) : summary;
        }
        pictures = [];
        for (const a of item.attachments ?? []) {
          if (a.kind === "image") pictures.push({ image: { kind: "file", threadId, name: a.file }, title: a.name });
          // An upload beyond the provider's inline image budget remains a file attachment.
          else if (canPreviewLocalImage(a.name) && a.path.startsWith("/")) {
            const path = viewedImageSource(a.path);
            if (path) pictures.push({ image: { kind: "local", path }, title: a.name });
          }
        }
        label = "Attachment";
      } else if (item.kind === "assistant-text" && !onDashboard(item, shown) && /!\[|<img\b/i.test(item.text)) {
        pictures = messages.get(item.text) ?? replyImages(item.text);
        messages.set(item.text, pictures);
        label = "Message";
      } else continue;
      if (!pictures.length) continue;
      if (!run.images.length) {
        runs.push(run);
        run.at = item.at;
      }
      const reveal = tool || item.kind === "assistant-text" ? disclosureId(item) : undefined;
      const savedView = tool && item.name === "Read" && item.result?.text === VIEWED_IMAGE && !!item.result.images.length;
      for (const [i, { title, image }] of pictures.entries()) {
        const occurrence = `${item.key}:${i}`;
        const source = { occurrence, savedView, row, agent, key: item.key, reveal, at: item.at, label: agent ? `Subagent · ${label}` : label };
        const key = identity(image);
        const previous = seen.get(key);
        if (previous) {
          if (previous.sources.at(-1)?.key !== item.key) previous.sources.push(source);
        }
        else {
          const capture = { id: occurrence, image, title, sources: [source] };
          seen.set(key, capture);
          run.images.push(capture);
        }
      }
    }
    for (const { images } of runs) {
      const counts = new Map<string, number>();
      for (const { title } of images) counts.set(title, (counts.get(title) ?? 0) + 1);
      images.forEach((c, i) => { if (counts.get(c.title)! > 1) c.ordinal = i + 1; });
    }
    return runs.reverse();
  };
}

// A slower, earlier tool can become the first source of a photo already open.
export function capturePosition(images: Capture[], selected?: string) {
  return selected ? images.findIndex(c => c.sources.some(s => s.occurrence === selected)) : -1;
}

export function selectedSource(capture: Capture, occurrence?: string) {
  return capture.sources.find(s => s.occurrence === occurrence) ?? capture.sources[0];
}

export const PAGE = 60;

export function pageStart(index: number, total: number) {
  return Math.floor(Math.max(0, Math.min(index, total - 1)) / PAGE) * PAGE;
}

export function captureLabel({ title, ordinal }: Capture) {
  return ordinal ? `${ordinal} · ${title}` : title;
}

export function provenance(capture: Capture) {
  switch (capture.image.kind) {
    case "local": return "Current file";
    case "remote": return "Website";
    default: return capture.sources.some(s => s.savedView) ? "Saved at view time" : "Saved";
  }
}
