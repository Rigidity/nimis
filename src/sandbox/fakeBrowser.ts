// The browser sandbox's BrowserHost. There's no Electron there to draw a real page, so the panel
// shows the page's URL in an iframe (display "frame"), and this stand-in answers the agent's tools
// from the page's HTML, fetched on the server: snapshots list its headings, text, links, buttons and
// fields; clicking a link follows it; screenshots are a placeholder image of a page. Tests use it too.

import { crc32, deflateSync } from "node:zlib";
import { type BrowserNavigation, type BrowserRect, type BrowserState, type BrowserViewport, DESKTOP_VIEWPORT_WIDTH, viewportLayout } from "@shared/types";
import {
  assertAllowedUrl,
  assertBrowserPartition,
  awaitLoad,
  type BrowserHost,
  type BrowserListener,
  type BrowserScreenshot,
  type BrowserTarget,
  keyEventParams,
  NO_PAGE,
  pushConsole,
} from "../main/browser";

interface Element {
  role: string;
  name: string;
  href?: string;
  value?: string;
}

interface FakePage {
  partition: string;
  history: string[];
  index: number;
  title: string;
  html: string;
  loading: boolean;
  error: string | null;
  console: string[];
  refs: Map<string, Element>;
  /** Bumped by every navigation, so a slow fetch can't overwrite a newer page. */
  generation: number;
  /** What the sandbox panel was last placed at; recorded so tests can check it. */
  rect: BrowserRect | null;
  viewport: BrowserViewport;
}

export interface FakeBrowserOptions {
  /** Fetches pages; tests pass a stub. */
  fetch?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

/**
 * A base64 PNG that looks roughly like a web page (a header bar and three cards), standing in for
 * screenshots. Drawn here rather than checked in, so there's no binary in the repository.
 */
function placeholderPng(width: number, height: number): string {
  const pixel = (x: number, y: number): [number, number, number] => {
    if (y < 48) return x > 16 && x < 120 && y > 18 && y < 30 ? [255, 255, 255] : [37, 99, 235];
    const card = Math.floor((x - 24) / 200);
    const inCard = card >= 0 && card < 3 && (x - 24) % 200 < 184 && y > 72 && y < 300;
    if (!inCard) return [243, 244, 246];
    const top = y - 72;
    const line = top > 20 && top < 30 ? (x - 24) % 200 < 140 : top > 44 && top < 52 ? (x - 24) % 200 < 110 : false;
    return line ? [156, 163, 175] : [255, 255, 255];
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return png.toString("base64");
}

const SCREENSHOT_SIZE = { width: 640, height: 400 };
const PLACEHOLDER_PNG = placeholderPng(SCREENSHOT_SIZE.width, SCREENSHOT_SIZE.height);

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
const textOf = (html: string) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const attr = (tag: string, name: string) => decode(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(1).find((v) => v !== undefined) ?? "");

export class FakeBrowserHost implements BrowserHost {
  private pages = new Map<string, FakePage>();
  /** Every input the agent sent, in order, for tests. */
  readonly inputs: { threadId: string; action: string; detail: string }[] = [];
  /** The partition each thread's page was opened in, for tests. */
  get partitions(): ReadonlyMap<string, string> {
    return new Map(Array.from(this.pages, ([id, page]) => [id, page.partition]));
  }

  constructor(
    private listener: BrowserListener,
    private options: FakeBrowserOptions = {},
  ) {}

  open(threadId: string, partition: string): BrowserState {
    assertBrowserPartition(partition, this.pages.get(threadId)?.partition);
    if (!this.pages.has(threadId)) {
      this.pages.set(threadId, {
        partition,
        history: ["about:blank"],
        index: 0,
        title: "",
        html: "",
        loading: false,
        error: null,
        console: [],
        refs: new Map(),
        generation: 0,
        rect: null,
        viewport: "desktop",
      });
      this.changed(threadId);
    }
    return this.state(threadId)!;
  }

  close(threadId: string): void {
    if (this.pages.delete(threadId)) this.listener(threadId, null);
  }

  state(threadId: string, expectedPartition?: string): BrowserState | null {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (!page) return null;
    return {
      threadId,
      url: page.history[page.index],
      title: page.title,
      loading: page.loading,
      canGoBack: page.index > 0,
      canGoForward: page.index < page.history.length - 1,
      error: page.error,
      display: "frame",
      viewport: page.viewport,
    };
  }

  /** Where the panel last placed the thread's page, for tests. */
  placement(threadId: string): BrowserRect | null {
    return this.pages.get(threadId)?.rect ?? null;
  }

  async navigate(threadId: string, navigation: BrowserNavigation, timeoutMs: number, expectedPartition?: string): Promise<void> {
    const page = this.page(threadId, expectedPartition);
    switch (navigation.kind) {
      case "url":
        assertAllowedUrl(navigation.url);
        page.history.splice(page.index + 1, Infinity, navigation.url);
        page.index = page.history.length - 1;
        break;
      case "back":
        if (page.index === 0) throw new Error("There's no page to go back to.");
        page.index--;
        break;
      case "forward":
        if (page.index >= page.history.length - 1) throw new Error("There's no page to go forward to.");
        page.index++;
        break;
      case "reload":
        break;
      default: {
        const unknown: never = navigation;
        throw new Error(`Unknown navigation ${JSON.stringify(unknown)}`);
      }
    }
    await awaitLoad(this.load(threadId, page), timeoutMs);
  }

  /** Fetches the page's current URL; resolves with why it failed, or null. */
  private async load(threadId: string, page: FakePage): Promise<string | null> {
    const generation = ++page.generation;
    const url = page.history[page.index];
    Object.assign(page, { loading: true, error: null, html: "", title: "", refs: new Map() });
    this.changed(threadId);
    let error: string | null = null;
    let html = "";
    if (url.startsWith("http")) {
      try {
        const res = await (this.options.fetch ?? fetch)(url);
        html = await res.text();
        if (!res.ok) pushConsole(page.console, `[error] Failed to load resource: the server responded with a status of ${res.status}`);
      } catch (err) {
        error = `${err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)} (${url})`;
      }
    }
    if (page.generation !== generation || this.pages.get(threadId) !== page) return null;
    Object.assign(page, { loading: false, error, html, title: textOf(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "") });
    if (error) pushConsole(page.console, `[load failed] ${error}`);
    this.changed(threadId);
    return error;
  }

  async snapshot(threadId: string, expectedPartition?: string): Promise<string> {
    const page = this.page(threadId, expectedPartition);
    const url = page.history[page.index];
    page.refs = new Map();
    const lines = [`Page: ${page.title || "(untitled)"}`, `URL: ${url}`, `Viewport: ${this.layoutSize(page)}, scrolled to 0 (the sandbox's stand-in browser)`, ""];
    const body = page.html.replace(/<(script|style|head|noscript|template)\b[\s\S]*?<\/\1>/gi, "");
    // Headings, links, buttons, fields and text, in the order they appear.
    const pattern = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>|<a\b([^>]*)>([\s\S]*?)<\/a>|<button\b([^>]*)>([\s\S]*?)<\/button>|<(input|textarea|select)\b([^>]*)>|<[^>]*>|([^<]+)/gi;
    for (const m of body.matchAll(pattern)) {
      if (m[1]) lines.push(`heading(${m[1]}) "${textOf(m[2])}"`);
      else if (m[3] !== undefined) this.addRef(page, lines, { role: "link", name: textOf(m[4]), href: new URL(attr(m[3], "href") || url, url).href });
      else if (m[5] !== undefined) this.addRef(page, lines, { role: "button", name: textOf(m[6]) });
      else if (m[7]) {
        const type = attr(m[8], "type").toLowerCase();
        if (type === "hidden") continue;
        const role = type === "submit" || type === "button" ? "button" : type === "checkbox" || type === "radio" ? type : "textbox";
        this.addRef(page, lines, { role, name: attr(m[8], "aria-label") || attr(m[8], "placeholder") || attr(m[8], "name") || attr(m[8], "value"), value: "" });
      } else if (m[9] && textOf(m[9])) lines.push(`text "${textOf(m[9])}"`);
    }
    if (lines.length === 4) lines.push(page.error ? `(the page didn't load: ${page.error})` : "(the page shows nothing)");
    return lines.join("\n");
  }

  /** The size the page lays out at, as the real host would give it ("1280×800"): the panel's width for "fit". */
  private layoutSize(page: FakePage): string {
    const { width, height, zoom } = viewportLayout(page.rect?.width ?? DESKTOP_VIEWPORT_WIDTH, page.rect?.height ?? 800, page.viewport);
    return `${Math.round(width / zoom)}×${Math.round(height / zoom)}`;
  }

  private addRef(page: FakePage, lines: string[], el: Element): void {
    const ref = `e${page.refs.size + 1}`;
    page.refs.set(ref, el);
    lines.push(`[${ref}] ${el.role}${el.name ? ` "${el.name}"` : ""}${el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : ""}${el.href ? ` href=${el.href}` : ""}`);
  }

  async screenshot(threadId: string, expectedPartition?: string): Promise<BrowserScreenshot> {
    this.page(threadId, expectedPartition);
    return { data: PLACEHOLDER_PNG, mimeType: "image/png", ...SCREENSHOT_SIZE };
  }

  async click(threadId: string, target: BrowserTarget, expectedPartition?: string): Promise<string> {
    const el = this.element(this.page(threadId, expectedPartition), target);
    this.inputs.push({ threadId, action: "click", detail: JSON.stringify(target) });
    if (!el) return "x" in target ? `(${target.x}, ${target.y})` : `the element matching ${"selector" in target ? target.selector : ""}`;
    if (el.href) await this.navigate(threadId, { kind: "url", url: el.href }, 5000, expectedPartition).catch(() => {});
    return `${el.role}${el.name ? ` "${el.name}"` : ""}`;
  }

  async type(threadId: string, text: string, target: BrowserTarget | null, clear: boolean, expectedPartition?: string): Promise<string> {
    const page = this.page(threadId, expectedPartition);
    const el = target ? this.element(page, target) : null;
    this.inputs.push({ threadId, action: "type", detail: text });
    if (el) el.value = clear ? text : `${el.value ?? ""}${text}`;
    return el ? `${el.role}${el.name ? ` "${el.name}"` : ""}` : "the focused element";
  }

  async press(threadId: string, key: string, expectedPartition?: string): Promise<void> {
    this.page(threadId, expectedPartition);
    keyEventParams(key); // Rejects keys the real host would.
    this.inputs.push({ threadId, action: "press", detail: key });
  }

  async scroll(threadId: string, dx: number, dy: number, _target?: BrowserTarget | null, expectedPartition?: string): Promise<string> {
    this.page(threadId, expectedPartition);
    this.inputs.push({ threadId, action: "scroll", detail: `${dx},${dy}` });
    return `the page by ${dx}, ${dy}`;
  }

  async evaluate(threadId: string, expression: string, expectedPartition?: string): Promise<string> {
    const page = this.page(threadId, expectedPartition);
    if (expression.trim() === "document.title") return JSON.stringify(page.title);
    if (expression.trim() === "location.href") return JSON.stringify(page.history[page.index]);
    throw new Error("The sandbox's stand-in browser can't run JavaScript; it only knows document.title and location.href.");
  }

  async waitFor(threadId: string, condition: { text?: string; selector?: string }, _timeoutMs?: number, expectedPartition?: string): Promise<boolean> {
    const page = this.page(threadId, expectedPartition);
    if (condition.text !== undefined) return textOf(page.html).includes(condition.text);
    return new RegExp(`<${condition.selector?.replace(/[^a-z0-9-]/gi, "")}\\b`, "i").test(page.html);
  }

  consoleMessages(threadId: string, expectedPartition?: string): string[] {
    return [...this.page(threadId, expectedPartition).console];
  }

  clearConsole(threadId: string, expectedPartition?: string): void {
    this.page(threadId, expectedPartition).console.length = 0;
  }

  place(threadId: string, rect: BrowserRect | null, expectedPartition?: string): void {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (page) page.rect = rect;
  }

  setViewport(threadId: string, viewport: BrowserViewport, expectedPartition?: string): void {
    const page = this.pages.get(threadId);
    if (page) assertBrowserPartition(page.partition, expectedPartition);
    if (!page || page.viewport === viewport) return;
    page.viewport = viewport;
    this.changed(threadId);
  }

  async settle(threadId: string, expectedPartition?: string): Promise<void> {
    this.page(threadId, expectedPartition);
  }

  private page(threadId: string, expectedPartition?: string): FakePage {
    const page = this.pages.get(threadId);
    if (!page) throw new Error(NO_PAGE);
    assertBrowserPartition(page.partition, expectedPartition);
    return page;
  }

  private element(page: FakePage, target: BrowserTarget): Element | null {
    if (!("ref" in target)) return null;
    const el = page.refs.get(target.ref);
    if (!el) throw new Error(`There's no element ${target.ref} in the latest snapshot. Take a new snapshot.`);
    return el;
  }

  private changed(threadId: string): void {
    this.listener(threadId, this.state(threadId));
  }
}

/** Pages the sandbox serves under /browser-demo/, so the fake agent has something to browse. */
export const DEMO_PAGES: Record<string, string> = {
  "/browser-demo/": `<!doctype html>
<html><head><title>Demo shop</title><style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; color: #1f2328; background: #fff; }
header { background: #0f766e; color: white; padding: 14px 24px; display: flex; gap: 18px; align-items: center; }
header a { color: white; }
main { padding: 24px; max-width: 640px; }
.card { border: 1px solid #d0d7de; border-radius: 10px; padding: 14px 16px; margin: 12px 0; }
button { background: #0f766e; color: white; border: 0; border-radius: 6px; padding: 6px 12px; font: inherit; }
input { border: 1px solid #d0d7de; border-radius: 6px; padding: 6px 10px; font: inherit; }
</style></head>
<body>
<header><strong>Demo shop</strong><a href="/browser-demo/">Home</a><a href="/browser-demo/about">About</a></header>
<main>
<h1>Welcome to the demo shop</h1>
<p>A page served by the nimis sandbox, for the fake agent to browse.</p>
<div class="card"><h2>Teapot</h2><p>Short and stout. $18</p><button>Add to cart</button></div>
<div class="card"><h2>Kettle</h2><p>Whistles when it's done. $24</p><button>Add to cart</button></div>
<form onsubmit="return false"><input placeholder="Email for the newsletter" aria-label="Email"> <button>Subscribe</button></form>
</main>
</body></html>`,
  "/browser-demo/about": `<!doctype html>
<html><head><title>About the demo shop</title><style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; color: #1f2328; background: #fff; }
header { background: #0f766e; color: white; padding: 14px 24px; display: flex; gap: 18px; align-items: center; }
header a { color: white; }
main { padding: 24px; max-width: 640px; }
</style></head>
<body>
<header><strong>Demo shop</strong><a href="/browser-demo/">Home</a><a href="/browser-demo/about">About</a></header>
<main><h1>About us</h1><p>We sell kitchen things that make noise. This page exists so the agent has a link to follow.</p></main>
</body></html>`,
};
