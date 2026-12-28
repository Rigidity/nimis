import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "parse5";
import { build } from "./build.mjs";

function* elements(node) {
  if (node.tagName) yield node;
  for (const child of node.childNodes ?? []) yield* elements(child);
}

for (const base of ["/nimis/", "/"]) {
  test(`Public files and links under ${base}`, t => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-site-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    build(dir, base);
    const read = path => readFileSync(join(dir, path), "utf8");
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory())
      .map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1));
    const pages = ["start", "parallel", "review", "assistant", "agents", "devices", "help", "privacy", "terms"];
    assert.deepEqual(files.sort(), [
      "index.html", "llms.txt", "style.css", "cavern.png", "icon-512.png", "dashboard.png", "question.png",
      ...pages.flatMap(page => [page + ".md", page + "/index.html"]),
    ].sort());

    function checkLink(file, url, asset = false) {
      if (!asset && /^(https:\/\/|mailto:)/.test(url)) return;
      const target = new URL(url, "https://example.org" + base + file);
      const message = file + " → " + url;
      assert.equal(target.origin, "https://example.org", message);
      assert.ok(target.pathname.startsWith(base), message);
      const path = target.pathname.slice(base.length) + (target.pathname.endsWith("/") ? "index.html" : "");
      assert.ok(files.includes(path), message);
      if (target.hash) assert.ok(read(path).includes(`id="${target.hash.slice(1)}"`), message);
    }

    for (const file of files.filter(f => f.endsWith(".html"))) {
      const tree = parse(read(file), { onParseError: e => assert.fail(file + ": " + e.code) });
      const nodes = [...elements(tree)];
      for (const tag of ["title", "main", "h1"]) assert.equal(nodes.filter(n => n.tagName === tag).length, 1, file);
      for (const node of nodes) {
        const attrs = Object.fromEntries(node.attrs.map(a => [a.name, a.value]));
        assert.ok(!["script", "iframe", "form"].includes(node.tagName), file);
        if (node.tagName === "img") assert.ok("alt" in attrs, file);
        if ("src" in attrs) checkLink(file, attrs.src, true);
        if ("srcset" in attrs) checkLink(file, attrs.srcset, true);
        if ("href" in attrs) checkLink(file, attrs.href, node.tagName !== "a");
      }
    }
    for (const [, url] of read("style.css").matchAll(/url\(([^)]+)\)/g)) checkLink("style.css", url, true);
    for (const page of pages) {
      const html = read(page + "/index.html");
      assert.ok(html.includes(`href="${base}${page}.md"`), page + " Markdown link");
      assert.ok(html.includes(`href="${base}llms.txt"`), page + " guide index link");
      assert.ok(read("llms.txt").includes(`](${page}.md)`));
      assert.equal(read(page + ".md"), readFileSync(join(import.meta.dirname, "pages", page + ".md"), "utf8"));
    }
    for (const file of files.filter(f => /\.(md|txt)$/.test(f))) {
      for (const [, url] of read(file).matchAll(/\]\(([^)]+)\)/g)) checkLink(file, url);
    }
  });
}
