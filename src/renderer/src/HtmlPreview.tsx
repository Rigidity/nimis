import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { createElement, type ReactNode, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { canPreviewLocalImage, localImageSource } from "@shared/localLink";
import { type LocalImage, useImageRetry, watchHtmlImage } from "./localImages";
import { ImageLightbox } from "./ToolImages";
import { useNearby } from "./useNearby";

// Only this constant goes to the browser's HTML parser. Same-origin lets Nimis populate the
// frame and observe scrolling. The sandbox forbids scripts and the frame's own CSP confines CSS.
const FRAME = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>body{background:Canvas;color:CanvasText;overflow-wrap:anywhere}img{max-width:100%}img[src]{cursor:zoom-in}img:not([src]){min-height:4em}a[role=link]{cursor:pointer;text-decoration:underline}</style><body>`;

const TAGS = new Set(("style main header footer section article aside nav div span h1 h2 h3 h4 h5 h6 p br hr a img picture figure figcaption " +
  "table caption thead tbody tfoot tr td th ul ol li dl dt dd blockquote pre code b strong em i s u small sub sup time mark details summary").split(" "));

export function htmlImageUrl(url: string, src: string) {
  const image = localImageSource(src);
  if (image?.base !== "thread" || !canPreviewLocalImage(image.path) || image.path.split("/").some(part => part.startsWith("."))) return;
  return url.slice(0, url.lastIndexOf("/") + 1) + src.replace(/^\.\//, "");
}

type Gallery = { url: string; threadId: string };

export function HtmlPreview({ text, url, threadId }: Gallery & { text: string }) {
  const [body, setBody] = useState<HTMLElement>();
  const { attributes, content } = useMemo(() => htmlContent(text, { url, threadId }), [text, url, threadId]);
  useLayoutEffect(() => {
    if (!body) return;
    body.className = attributes.class ?? "";
    body.id = attributes.id ?? "";
    body.style.cssText = attributes.style ?? "";
  }, [body, attributes]);
  return <>
    <iframe title="HTML preview" className="h-[65dvh] w-full rounded-md border" sandbox="allow-same-origin" srcDoc={FRAME}
      onLoad={event => setBody(event.currentTarget.contentDocument?.body)} />
    {body && createPortal(content, body)}
  </>;
}

// Parse without a browser (even detached documents can fetch resources). Rebuild only display
// elements, never passing through URL attributes, event handlers, foreign markup or raw HTML.
export function htmlContent(text: string, gallery: Gallery) {
  function render(node: DefaultTreeAdapterTypes.ChildNode, key: number, depth: number): ReactNode {
    if ("value" in node) return node.value;
    if (!("tagName" in node) || !TAGS.has(node.tagName) || depth > 100) return null;
    const tag = node.tagName;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    const props = { id: attrs.id, className: attrs.class, title: attrs.title,
      ref: (el: HTMLElement | null) => { if (el && attrs.style) el.style.cssText = attrs.style; } };
    if (tag === "img") {
      const linked = htmlImageUrl(gallery.url, attrs.src);
      return linked ? <GalleryImage key={key} linked={linked} threadId={gallery.threadId} alt={attrs.alt || "Image"} attrs={attrs} />
        : <span key={key}>Image unavailable · {attrs.alt || "Only relative local images are shown"}</span>;
    }
    if (tag === "br" || tag === "hr") return createElement(tag, { ...props, key });
    // Table whitespace from formatted source isn't valid as a React child of a row or row group.
    const table = ["table", "thead", "tbody", "tfoot", "tr"].includes(tag);
    const children = node.childNodes.map((child, i) => table && "value" in child ? null : render(child, i, depth + 1));
    if (tag === "a" && attrs.href?.startsWith("#")) {
      // A real href would resolve against the host page in a srcdoc frame.
      const jump = (el: HTMLElement) => el.ownerDocument.getElementById(attrs.href.slice(1))?.scrollIntoView();
      return <a {...props} key={key} role="link" tabIndex={0} onClick={e => jump(e.currentTarget)}
        onKeyDown={e => { if (e.key === "Enter") jump(e.currentTarget); }}>{children}</a>;
    }
    if (tag === "td" || tag === "th") return createElement(tag, { ...props, key, colSpan: attrs.colspan, rowSpan: attrs.rowspan }, children);
    return createElement(tag, { ...props, key }, children);
  }
  // A fragment would lose the body's layout class and inline colors. Keep head styles, too.
  const html = parse(text).childNodes.find(node => "tagName" in node);
  const parts = html?.childNodes.filter(node => "tagName" in node) ?? [];
  const body = parts.find(node => node.tagName === "body");
  const head = parts.find(node => node.tagName === "head");
  const styles = head?.childNodes.filter(node => node.nodeName === "style") ?? [];
  const attributes = Object.fromEntries((body?.attrs ?? [])
    .filter(({ name }) => ["id", "class", "style"].includes(name))
    .map(({ name, value }) => [name, value]));
  const content = [...styles, ...(body?.childNodes ?? [])].map((node, i) => render(node, i, 0));
  return { attributes, content };
}

function GalleryImage({ linked, threadId, alt, attrs }: { linked: string; threadId: string; alt: string; attrs: Record<string, string> }) {
  const { ref, near, previous } = useNearby<HTMLImageElement>();
  const [image, setImage] = useState<LocalImage>();
  const [open, setOpen] = useState(false);
  const retry = useImageRetry(image?.url);
  useEffect(() => {
    if (near || open) return watchHtmlImage(threadId, linked, setImage);
    setImage(undefined);
  }, [near, open, linked, threadId, retry]);
  // While the image is unloaded, let the measured dimensions override its inline sizing.
  const placeholder = image ? undefined : previous;
  useLayoutEffect(() => {
    if (attrs.style && !placeholder && ref.current) ref.current.style.cssText = attrs.style;
  }, [ref, attrs.style, placeholder]);
  const zoom = () => { if (image?.url) setOpen(true); };
  return <>
    <img ref={ref} src={image?.url} id={attrs.id} className={attrs.class} width={attrs.width} height={attrs.height}
      alt={image?.problem ? `Image unavailable · ${alt} · ${image.problem}` : alt}
      style={placeholder} onError={() => setImage({ problem: "The file is damaged." })}
      role={image?.url ? "button" : undefined} tabIndex={image?.url ? 0 : undefined} onClick={zoom}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); zoom(); } }} />
    {open && image?.url && <ImageLightbox url={image.url} alt={alt} onClose={() => setOpen(false)} />}
  </>;
}
