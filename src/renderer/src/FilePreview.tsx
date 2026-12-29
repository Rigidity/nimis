// Previews of files in a dialog: attachments (see Attachments.tsx) and linked local text files (see
// Links.tsx), on the Mac and on paired devices alike, and linked local images in the Linux app. Text is
// capped at PREVIEW_BYTES and tables at MAX_TABLE_ROWS; PDFs, audio, video and images show from a blob:
// URL of the whole file.

import { Download, ExternalLink, FolderOpen } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { MAX_TABLE_ROWS, parseTable, PREVIEW_BYTES, type PreviewKind, type TextPreview } from "@shared/textPreview";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { cn } from "@/lib/utils";
import { codeLanguage } from "./codeLanguage";
import { errorText } from "./errors";
import { HtmlPreview } from "./HtmlPreview";
import { viaHttp } from "./httpBridge";
import { sizeChatImage } from "./ToolImages";

/**
 * A file's preview: its kind, how to read it (text for text kinds, the whole file for players), how
 * Markdown renders (Links.tsx's renderPreviewMarkdown), the name its language goes by when that isn't
 * the title, how to get the whole file: in its app on the Mac, as a download from afar, and how to show
 * it in the file manager.
 */
export interface FilePreview {
  kind: PreviewKind;
  read: () => Promise<TextPreview | Blob>;
  renderMarkdown?: (text: string) => ReactNode;
  html?: { url: string; threadId: string };
  path?: string;
  open?: () => void;
  /** `open` saves a copy here rather than opening it in its app. */
  downloads?: boolean;
  reveal?: () => void;
}

const LABEL: Record<PreviewKind, string> = { markdown: "Markdown", csv: "CSV", tsv: "TSV", code: "Code", text: "Plain text", pdf: "PDF", audio: "Audio", video: "Video", image: "Image" };

/** A dialog, opened by its child, previewing a file, read each time it opens. */
export function FilePreviewDialog({ title, detail, preview, children }: { title: string; detail?: string; preview: FilePreview; children: ReactNode }) {
  const [result, setResult] = useState<TextPreview | Blob | Error | undefined>();
  const [source, setSource] = useState(false);
  const [unplayable, setUnplayable] = useState(false);
  const request = useRef(0);

  async function onOpenChange(open: boolean) {
    // Ignore late responses after a close or reopen.
    const id = ++request.current;
    setResult(undefined);
    setSource(false);
    setUnplayable(false);
    if (!open) return;
    const value = await preview.read().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (id === request.current) setResult(value);
  }

  const { kind } = preview;
  const text = result && !(result instanceof Error) && !(result instanceof Blob) ? result : undefined;
  const html = text?.text && !text.truncated ? preview.html : undefined;
  const formattedHtml = !source && html;
  const unplayableText = kind === "image" ? "This image can't be shown here." : "This file can't play here.";
  const wide = kind !== "markdown" && kind !== "text" && kind !== "audio";
  return (
    <Dialog onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className={cn("max-h-[90dvh] grid-cols-1 overflow-auto", wide ? "sm:max-w-5xl" : "sm:max-w-3xl")}>
        <DialogTitle className="truncate pr-6">{title}</DialogTitle>
        {detail && <p className="-mt-1.5 truncate font-mono text-xs text-muted-foreground" title={detail}>{detail}</p>}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <DialogDescription role="status">{unplayable ? unplayableText : formattedHtml ? "Static HTML · Scripts and external content blocked" : previewStatus(kind, result)}</DialogDescription>
          <div className="flex shrink-0 gap-1.5">
            {(html || (kind === "markdown" && preview.renderMarkdown && text?.text)) && (
              <Button type="button" size="xs" variant="outline" onClick={() => setSource(!source)}>
                {source ? "Show formatted" : "Show source"}
              </Button>
            )}
            {preview.open && (
              <Button type="button" size="xs" variant="outline" onClick={preview.open}>
                {preview.downloads ? <><Download /> Download</> : <><ExternalLink /> Open in default app</>}
              </Button>
            )}
            {preview.reveal && (
              <Button type="button" size="xs" variant="outline" onClick={preview.reveal}>
                <FolderOpen /> Show in folder
              </Button>
            )}
          </div>
        </div>
        {text?.text && (formattedHtml
          ? <HtmlPreview {...formattedHtml} text={text.text} />
          : <TextBody kind={kind} name={preview.path ?? title} text={text.text} renderMarkdown={source ? undefined : preview.renderMarkdown} />)}
        {result instanceof Blob && !(unplayable && kind === "image") && <MediaBody kind={kind} name={title} blob={result} onError={() => setUnplayable(true)} />}
      </DialogContent>
    </Dialog>
  );
}

export function previewStatus(kind: PreviewKind, result: TextPreview | Blob | Error | undefined) {
  if (result === undefined) return "Loading preview…";
  // The backend's messages say what went wrong (missing, not text, refused, too big).
  if (result instanceof Error) return errorText(result);
  if (result instanceof Blob) return LABEL[kind];
  if (result.truncated) return `Showing the first ${PREVIEW_BYTES / 1024} KiB of text.`;
  return result.text ? LABEL[kind] : "This file is empty.";
}

const SCROLL = "max-h-[65dvh] min-w-0 overflow-auto rounded-md";

/** Whether any line is long enough to slow highlighting: one pass, where a regex would retry from every character. */
const hasLongLine = (text: string) => text.split("\n").some((line) => line.length >= 1000);

export function TextBody({ kind, name, text, renderMarkdown }: { kind: PreviewKind; name: string; text: string; renderMarkdown?: (text: string) => ReactNode }) {
  if (kind === "csv" || kind === "tsv") return <TableBody text={text} delimiter={kind === "csv" ? "," : "\t"} />;
  if (kind === "markdown" && renderMarkdown) return <div tabIndex={0} className={cn(SCROLL, "border p-3 text-sm")}>{renderMarkdown(text)}</div>;
  // Shiki highlights on the main thread, which a minified file's long lines would hold up for a second or more.
  if (kind === "code" && !hasLongLine(text)) return <CodeBlock tabIndex={0} code={text} language={codeLanguage(name)} unbounded className={SCROLL} />;
  return <pre tabIndex={0} className={cn(SCROLL, "bg-muted p-3 text-sm whitespace-pre-wrap wrap-anywhere")}>{text}</pre>;
}

function TableBody({ text, delimiter }: { text: string; delimiter: "," | "\t" }) {
  const { rows, truncated } = useMemo(() => parseTable(text, delimiter), [text, delimiter]);
  const [head, ...body] = rows;
  const cell = "max-w-80 truncate border-b px-2 py-1 text-left align-top";
  return (
    <>
      <div tabIndex={0} className={cn(SCROLL, "border")}>
        <table className="w-max min-w-full text-xs">
          <thead className="sticky top-0 bg-muted">
            <tr>{head?.map((h, i) => <th key={i} className={cn(cell, "font-medium")} title={h}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>{row.map((c, i) => <td key={i} className={cell} title={c}>{c}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {truncated && <p className="text-xs text-muted-foreground">Showing the first {MAX_TABLE_ROWS} rows.</p>}
    </>
  );
}

function MediaBody({ kind, name, blob, onError }: { kind: PreviewKind; name: string; blob: Blob; onError: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  if (!url) return null;
  if (kind === "image") return <img src={url} alt={name} className="max-h-[70dvh] max-w-full justify-self-center rounded-md object-contain" onLoad={(e) => sizeChatImage(e.currentTarget, 512)} onError={onError} />;
  if (kind === "audio") return <audio controls src={url} className="w-full" aria-label={name} onError={onError} />;
  if (kind === "video") return <video controls playsInline src={url} className="max-h-[70dvh] w-full rounded-md bg-black" aria-label={name} onError={onError} />;
  return (
    <>
      {/* Chromium's own viewer, with its zoom. Phones' browsers may show only a page or two, so they can open it in a tab too. */}
      <iframe src={url} title={name} className="h-[65dvh] w-full rounded-md border bg-muted" />
      {viaHttp() && (
        <Button asChild size="xs" variant="outline" className="justify-self-start">
          <a href={url} target="_blank" rel="noreferrer">
            <ExternalLink /> Open in a new tab
          </a>
        </Button>
      )}
    </>
  );
}
