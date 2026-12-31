import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Description, ReviewTarget } from "@shared/dashboardReview";
import { Button } from "@/components/ui/button";
import { takeCalloutMarker } from "@shared/callouts";
import { externalLinkProps } from "@/externalLink";
import { Callout } from "../Callout";
import { timeAgoPhrase } from "../time";

function https(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return parsed;
  } catch { /* Relative and local paths have no authority here. */ }
}

/** Only public GitHub media. Don't send tokens, resolve local files or proxy URLs through gh. */
export function reviewImage(src: string, repo: string) {
  const url = https(src);
  if (!url || url.port || url.hash) return;
  if (url.hostname === "github.com" && /^\/user-attachments\/assets\/[a-f\d-]{36}$/i.test(url.pathname) && !url.search) return url.href;
  const path = url.pathname.split("/").slice(1);
  if (path.slice(0, 2).join("/").toLowerCase() !== repo.toLowerCase()) return;
  if (url.hostname === "github.com" && ["blob", "raw"].includes(path[2])) path.splice(2, 1);
  else if (url.hostname !== "raw.githubusercontent.com") return;
  if (url.search && url.search !== "?raw=true") return;
  if (/^[a-f\d]{40}$/i.test(path[2]) && path.slice(3).every(p => /^[\w.-]+$/.test(p)) && /\.(png|jpe?g|gif|webp)$/i.test(path.at(-1)!))
    return "https://raw.githubusercontent.com/" + path.join("/");
}

function Media({ src, alt, auto }: { src?: string; alt: string; auto: boolean }) {
  const [load, setLoad] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span className="text-muted-foreground">{alt} · Image unavailable here</span>;
  if (!load && !auto) return <Button size="sm" variant="outline" aria-label={`Load GitHub image: ${alt}`} onClick={() => setLoad(true)}>Load GitHub image</Button>;
  // GitHub answers for an attachment without the headers an anonymous request needs, so that would never load.
  const cors = src.startsWith("https://raw.githubusercontent.com/") ? "anonymous" : undefined;
  return <img loading="lazy" crossOrigin={cors} referrerPolicy="no-referrer" className="my-2 block max-w-full rounded-md" alt={alt} src={src} onError={() => setFailed(true)} />;
}

/** Render only known Markdown nodes. In particular, no chat file links, diagrams, HTML or embedded controls. */
export function ReviewMarkdown({ body, repo, auto }: { body: string; repo: string; auto: boolean }) {
  return useMemo(() => {
    try {
      // Parsing takes time by the square of these, so a body made of them would freeze the page.
      if ((body.match(/[~*_[\]>]/g)?.length ?? 0) > 5000) throw Error();
      const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      const definitions = new Map(tree.children.flatMap(n => n.type === "definition" ? [[n.identifier, n.url] as const] : []));
      const media = (url: string, alt?: string | null) => <Media key={url} src={reviewImage(url, repo)} alt={alt || "Image"} auto={auto} />;
      function containsMedia(n: Nodes): boolean {
        return n.type === "image" || n.type === "imageReference" || (n.type === "html" && /<img\s/i.test(n.value))
          || ("children" in n && n.children.some(containsMedia));
      }
      function render(n: Nodes, depth = 0): ReactNode {
        if (depth > 64) throw Error();
        // Takes the marker off what's rendered next.
        const callout = n.type === "blockquote" && n.children[0]?.type === "paragraph" && takeCalloutMarker(n.children[0].children);
        const children = "children" in n && n.children.map((child, i) => <Fragment key={i}>{render(child, depth + 1)}</Fragment>);
        switch (n.type) {
          case "text": return n.value;
          // Only its images, line breaks and words. The rest of its markup, comments included, is dropped.
          case "html": return n.value.replace(/<!--[^]*?(?:-->|$)/g, "").split(/(<img\s[^<>]+>)/i).map((part, i) => <Fragment key={i}>
            {i % 2 ? media(/\ssrc=["']([^"']+)["']/i.exec(part)?.[1] ?? "", /\salt=["']([^"']*)["']/i.exec(part)?.[1])
              : part.split(/<br\s*\/?>/i).map((line, j) => <Fragment key={j}>{j > 0 && <br />}{line.replace(/<\/?[a-z][^<>]*>/gi, "")}</Fragment>)}
          </Fragment>);
          case "linkReference":
          case "link": {
            const href = https(n.type === "link" ? n.url : definitions.get(n.identifier) ?? "");
            if (!href || containsMedia(n)) return children;
            return <a href={href.href} className="text-info underline" {...externalLinkProps(href.href)} rel="noopener noreferrer">{children}</a>;
          }
          case "image": return media(n.url, n.alt);
          case "imageReference": return media(definitions.get(n.identifier) ?? "", n.alt);
          case "heading": return <h4 className="mt-3 font-semibold first:mt-0">{children}</h4>;
          case "paragraph": return <p>{children}</p>;
          case "list": return n.ordered ? <ol className="list-decimal pl-5">{children}</ol> : <ul className="list-disc pl-5">{children}</ul>;
          case "listItem":
            // Its text is a paragraph, which would start below the box.
            if (n.checked != null) return <li className="-ml-5 flex gap-1.5"><span>{n.checked ? "☑" : "☐"}</span><div className="min-w-0">{children}</div></li>;
            return <li>{children}</li>;
          case "emphasis": return <em>{children}</em>;
          case "strong": return <strong>{children}</strong>;
          case "delete": return <del>{children}</del>;
          case "code": return <pre className="overflow-auto rounded bg-muted p-2"><code>{n.value}</code></pre>;
          case "inlineCode": return <code className="rounded bg-muted px-1">{n.value}</code>;
          case "blockquote": return callout ? <Callout kind={callout}>{children}</Callout> : <blockquote className="border-l-2 pl-3">{children}</blockquote>;
          case "table": return <div className="overflow-auto"><table><tbody>{children}</tbody></table></div>;
          case "tableRow": return <tr>{children}</tr>;
          case "tableCell": return <td className="border px-2 py-1">{children}</td>;
          case "break": return <br />;
          case "thematicBreak": return <hr />;
          default: return children;
        }
      }
      return <div className="space-y-2 select-text">{render(tree)}</div>;
    } catch {
      return <p className="whitespace-pre-wrap select-text">{body}</p>;
    }
  }, [body, repo, auto]);
}

const recent = new Map<string, Description>();

/** A PR's description on GitHub. Mounted only while expanded, keyed by worker and revision. `empty` is shown if there's none, or none could be loaded. */
export function PrDescription({ target, auto, empty }: { target: ReviewTarget; auto: boolean; empty?: ReactNode }) {
  const key = JSON.stringify(target);
  const [description, setDescription] = useState(() => recent.get(key));
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<"loading" | "failed" | "loaded">("loading");
  useEffect(() => {
    let current = true;
    setState("loading");
    window.nimis.dashboardDescription(target).then(value => {
      if (!current) return;
      recent.set(key, value);
      if (recent.size > 20) recent.delete(recent.keys().next().value!);
      setDescription(value);
      setState("loaded");
    }, () => { if (current) setState("failed"); });
    return () => { current = false; };
  }, [key, attempt]);
  return <div className="space-y-2 px-3.5 py-3 text-sm wrap-anywhere">
    <div role="status" className="flex flex-wrap items-center gap-2 text-muted-foreground empty:hidden">
      {state === "failed" ? <>
        {description ? `Couldn’t check for changes. This is from ${timeAgoPhrase(description.checkedAt)}.` : "Couldn’t load the description. The PR may have just changed."}
        <Button size="sm" variant="outline" onClick={() => setAttempt(a => a + 1)}>Try again</Button>
      </> : !description && "Loading…"}
    </div>
    {description?.body.trim() ? <ReviewMarkdown body={description.body} repo={target.ref.split("#")[0]} auto={auto} />
      : (description || state === "failed") && (empty || (description && <p className="text-muted-foreground">No description.</p>))}
  </div>;
}
