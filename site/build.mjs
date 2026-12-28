import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { micromark } from "micromark";

export const base = process.env.SITE_BASE ?? "/nimis/";
export const output = "dist/site";
const repo = "https://github.com/Rigidity/nimis";
const read = file => readFileSync(join(import.meta.dirname, file), "utf8");

// Only these pages and the named assets below go to Pages.
const guides = ["start", "parallel", "review", "assistant", "devices", "agents", "help"];
const policies = ["privacy", "terms"];
const pages = [...guides, ...policies].map(slug => {
  const source = read(`pages/${slug}.md`);
  const title = source.match(/^# (.+)/)?.[1];
  if (!title || /[<>&"]/.test(title)) throw Error(`Expected a plain heading in ${slug}.md`);
  return { slug, source, title };
});

export function build(dir, prefix) {
  if (!["/nimis/", "/"].includes(prefix)) throw Error("SITE_BASE must be /nimis/ or /");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const write = (file, content) => writeFileSync(join(dir, file), content);
  for (const file of ["style.css", "cavern.png", "dashboard.png", "question.png", "../assets/icon-512.png"]) {
    copyFileSync(join(import.meta.dirname, file), join(dir, file.split("/").pop()));
  }

  const link = (slug, path, label) => `<a href="${prefix}${path}/"${slug === path ? ' aria-current="page"' : ""}>${label}</a>`;
  function render(slug, title, description, body) {
    const brand = `<a class="brand" href="${prefix}"><img width="42" height="42" src="${prefix}icon-512.png" alt="">Nimis</a>`;
    mkdirSync(join(dir, slug), { recursive: true });
    write(join(slug, "index.html"), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${description}">
  <title>${title} · Nimis</title>
  <link rel="icon" href="${prefix}icon-512.png">
  <link rel="stylesheet" href="${prefix}style.css">
</head>
<body>
  <a href="#main" class="skip">Skip to content</a>
  <header class="wrap">${brand}
    <nav aria-label="Main">
      ${link(slug, "start", "Docs")}
      ${link(slug, "agents", "For agents")}
      <a href="${repo}">GitHub ↗</a>
    </nav>
  </header>
  <main id="main">${body}</main>
  <footer class="wrap">
    ${brand}
    <nav aria-label="Footer">
      ${link(slug, "help", "Support")}
      <a href="${repo}/blob/main/LICENSE">Apache 2.0</a>
      ${link(slug, "privacy", "Privacy")}
      ${link(slug, "terms", "Terms")}
    </nav>
  </footer>
</body>
</html>\n`);
  }

  render("", "Claude Code and Codex in parallel", "Run coding agents in separate Git worktrees and review their work on one desktop dashboard.", read("home.html"));
  write("llms.txt", "# Nimis\n\n> Desktop app for running Claude Code and Codex in parallel.\n\n" +
    pages.map(({ slug, title }) => `- [${title}](${slug}.md)`).join("\n") + "\n");

  for (const { slug, source, title } of pages) {
    write(`${slug}.md`, source);
    const html = micromark(source).replace(/href="([a-z-]+)\.md"/g, `href="${prefix}$1/"`);
    const nav = pages.filter(page => guides.includes(page.slug) === guides.includes(slug))
      .map(page => link(slug, page.slug, page.title)).join("\n");
    render(slug, title, `${title} — Nimis for macOS and Linux.`, `
    <div class="wrap doc">
      <a class="jump" href="#related">Browse ${guides.includes(slug) ? "guides" : "policies"} ↓</a>
      <article>${html}
        <p class="source"><a href="${prefix}${slug}.md">View Markdown</a> · <a href="${prefix}llms.txt">All Markdown guides</a></p>
      </article>
      <nav id="related" aria-label="Related pages"><p class="eyebrow">${guides.includes(slug) ? "Guides" : "Legal"}</p>${nav}</nav>
    </div>`);
  }
}

if (import.meta.main) build(output, base);
