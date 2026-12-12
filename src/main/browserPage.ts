// The helper the Electron host installs in each page it drives, in an isolated JavaScript world (see
// electronBrowser.ts), so the page's own scripts can't see or tamper with it. It reads the page for
// snapshots and finds elements for clicks, typing and scrolling; the input itself is sent through the
// DevTools protocol, like a user's.
//
// It's plain JavaScript in a string, not a function compiled with the app, so a bundler can't rename
// or wrap anything it refers to. Every call goes through `globalThis.__nimis`, which the script
// creates once per document.

/** Where snapshots stop, so a huge page can't flood the agent's context. */
export const SNAPSHOT_LIMIT = 20_000;

export const PAGE_SCRIPT = String.raw`
(() => {
  if (globalThis.__nimis) return;
  const refs = new Map();
  let nextRef = 1;
  const LIMIT = ${SNAPSHOT_LIMIT};
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD", "META", "LINK"]);
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [role="textbox"], [role="combobox"], [role="searchbox"], [role="slider"], [contenteditable=""], [contenteditable="true"]';

  const clip = (s, n) => {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  };
  const shown = (el) => {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || getComputedStyle(el).display === "contents";
  };
  const roleOf = (el) => {
    const role = el.getAttribute("role");
    if (role) return role;
    const tag = el.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return tag.toLowerCase();
  };
  const nameOf = (el) => {
    const label = el.getAttribute("aria-label");
    if (label) return clip(label, 80);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
      if (text.trim()) return clip(text, 80);
    }
    if (el.labels && el.labels.length) return clip(Array.from(el.labels).map((l) => l.innerText).join(" "), 80);
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return clip(el.value, 80);
    const own = clip(el.innerText || el.textContent, 80);
    if (own) return own;
    return clip(el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt") || el.querySelector("img[alt]")?.alt || "", 80);
  };
  const describe = (el) => {
    const name = nameOf(el);
    return roleOf(el) + (name ? ' "' + name + '"' : "");
  };
  const details = (el) => {
    const out = [];
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || type === "radio") out.push(el.checked ? "checked" : "unchecked");
      else if (type === "password") out.push(el.value ? "value=(hidden)" : 'value=""');
      else if (!["button", "submit", "reset", "image"].includes(type)) out.push("value=" + JSON.stringify(clip(el.value, 120)));
      if (el.placeholder && nameOf(el) !== clip(el.placeholder, 80)) out.push("placeholder=" + JSON.stringify(clip(el.placeholder, 60)));
    }
    if (el.tagName === "SELECT") out.push("value=" + JSON.stringify(clip(el.selectedOptions[0]?.text || "", 80)));
    if (el.getAttribute("aria-checked")) out.push("checked=" + el.getAttribute("aria-checked"));
    if (el.getAttribute("aria-expanded")) out.push("expanded=" + el.getAttribute("aria-expanded"));
    if (el.getAttribute("aria-selected") === "true") out.push("selected");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    if (el.tagName === "A") {
      const href = el.getAttribute("href") || "";
      if (href && !href.startsWith("javascript:")) out.push("href=" + clip(href, 100));
    }
    return out.length ? " " + out.join(" ") : "";
  };

  const snapshot = () => {
    refs.clear();
    nextRef = 1;
    const lines = [];
    let size = 0;
    let full = false;
    const add = (depth, line) => {
      if (full) return;
      const text = "  ".repeat(Math.min(depth, 8)) + line;
      size += text.length + 1;
      if (size > LIMIT) {
        full = true;
        lines.push("… (the page goes on; scroll or use evaluate to read more)");
        return;
      }
      lines.push(text);
    };
    const walk = (node, depth) => {
      if (full) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = clip(node.textContent, 300);
        if (text) add(depth, 'text "' + text + '"');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (SKIP.has(el.tagName.toUpperCase()) || el.getAttribute("aria-hidden") === "true" || !shown(el)) return;
      if (el.matches(INTERACTIVE)) {
        const ref = "e" + nextRef++;
        refs.set(ref, el);
        add(depth, "[" + ref + "] " + describe(el) + details(el));
        return;
      }
      const heading = /^H([1-6])$/.exec(el.tagName);
      if (heading) {
        add(depth, "heading(" + heading[1] + ') "' + clip(el.innerText, 200) + '"');
        return;
      }
      if (el.tagName === "IMG") {
        if (el.alt) add(depth, 'img "' + clip(el.alt, 100) + '"');
        return;
      }
      if (el.tagName === "IFRAME") {
        add(depth, "iframe " + clip(el.src, 100) + " (not read; navigate to it to read it)");
        return;
      }
      // A run of text with nothing to act on inside (a paragraph, a list item) reads best as one line.
      if (!el.shadowRoot && !el.querySelector(INTERACTIVE + ", h1, h2, h3, h4, h5, h6, img[alt], iframe")) {
        const text = clip(el.innerText, 1000);
        if (text) add(depth, 'text "' + text + '"');
        return;
      }
      const children = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
      for (const child of children) walk(child, depth);
    };
    if (document.body) walk(document.body, 0);
    const scroller = document.scrollingElement || document.documentElement;
    const header = [
      "Page: " + (document.title || "(untitled)"),
      "URL: " + location.href,
      "Viewport: " + innerWidth + "×" + innerHeight + ", scrolled to " + Math.round(scroller.scrollTop) + " of " + Math.round(scroller.scrollHeight) + " tall",
      "",
    ];
    return header.concat(lines.length ? lines : ["(the page shows nothing)"]).join("\n");
  };

  const find = (target) => {
    if (target.ref !== undefined) {
      const el = refs.get(target.ref);
      if (!el) throw new Error("There's no element " + target.ref + " in the latest snapshot. Take a new snapshot.");
      if (!el.isConnected) throw new Error("Element " + target.ref + " has left the page. Take a new snapshot.");
      return el;
    }
    if (target.selector !== undefined) {
      let el;
      try {
        el = document.querySelector(target.selector);
      } catch {
        throw new Error(target.selector + " isn't a valid CSS selector.");
      }
      if (!el) throw new Error("Nothing on the page matches " + target.selector + ".");
      return el;
    }
    return null;
  };

  /** Scrolls the target into view and returns the point to click it at, and what's there. */
  const point = (target) => {
    if (target.x !== undefined) {
      const hit = document.elementFromPoint(target.x, target.y);
      return { x: target.x, y: target.y, what: (hit ? describe(hit) + " at " : "") + "(" + target.x + ", " + target.y + ")" };
    }
    const el = find(target);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) throw new Error(describe(el) + " isn't visible on the page.");
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    let what = describe(el);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) what += " (but " + describe(hit) + " covers it and got the click)";
    return { x, y, what };
  };

  /** Focuses the target for typing, selecting what it holds when it's to be replaced. */
  const focus = (target, clear) => {
    const el = target ? find(target) : document.activeElement;
    if (!el || el === document.body) throw new Error("Nothing has focus to type into. Give a ref or selector.");
    if (target) {
      el.scrollIntoView({ block: "center", behavior: "instant" });
      el.focus();
    }
    if (clear) {
      if (typeof el.select === "function") el.select();
      else if (el.isContentEditable) getSelection().selectAllChildren(el);
    }
    return describe(el);
  };

  const scroll = (target, dx, dy) => {
    let box = target ? find(target) : null;
    while (box && box !== document.body && box !== document.documentElement) {
      const style = getComputedStyle(box);
      if (/(auto|scroll|overlay)/.test(style.overflowY + style.overflowX) && (box.scrollHeight > box.clientHeight || box.scrollWidth > box.clientWidth)) break;
      box = box.parentElement;
    }
    const scroller = box && box !== document.body && box !== document.documentElement ? box : document.scrollingElement || document.documentElement;
    scroller.scrollBy({ left: dx, top: dy, behavior: "instant" });
    const what = scroller === (document.scrollingElement || document.documentElement) ? "the page" : describe(scroller);
    return what + " to " + Math.round(scroller.scrollLeft) + ", " + Math.round(scroller.scrollTop) + " (of " + Math.round(scroller.scrollWidth) + "×" + Math.round(scroller.scrollHeight) + ")";
  };

  const has = (condition) => {
    if (condition.selector !== undefined) {
      try {
        return !!document.querySelector(condition.selector);
      } catch {
        throw new Error(condition.selector + " isn't a valid CSS selector.");
      }
    }
    return !!document.body && document.body.innerText.includes(condition.text);
  };

  // Two animation frames: the first runs before the next frame is drawn, the second once it has been.
  // A hidden page runs none, so it's given up on after a while.
  const painted = () =>
    Promise.race([new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))), new Promise((resolve) => setTimeout(resolve, 300))]).then(() => ({
      width: innerWidth,
      height: innerHeight,
    }));

  globalThis.__nimis = { snapshot, point, focus, scroll, has, painted, viewport: () => ({ width: innerWidth, height: innerHeight }) };
})();
`;

/** A call into the page helper, as a script to run in its isolated world. Arguments go in as JSON. */
export function pageCall(method: string, ...args: unknown[]): string {
  return `${PAGE_SCRIPT}\nglobalThis.__nimis.${method}(${args.map((a) => JSON.stringify(a)).join(", ")})`;
}
