import { canPreviewText, decodePreview, PREVIEW_BYTES, type TextPreview } from "@shared/textPreview";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Eye, FileText, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { type AttachmentInput, base64Bytes, isShownImageType, checkRemoteDownload, type ToolImage } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { errorText, showError } from "./errors";
import { viaHttp } from "./httpBridge";
import { ImageLightbox, SavedThumbnail } from "./ToolImages";

/**
 * The images and files attached to a message (or being attached, while a queued message is edited):
 * images as thumbnails that open full size, other files by name, which open in their app.
 * `onRemove` adds a button to take each off. `large` shows images at a size to read them by, as in the chat.
 */
export function AttachmentList({
  threadId,
  attachments,
  onRemove,
  large = false,
  className,
}: {
  threadId: string;
  attachments: AttachmentInput[];
  onRemove?: (index: number) => void;
  large?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState<{ url: string; name: string } | null>(null);
  if (!attachments.length) return null;
  return (
    <>
      <div className={cn("flex flex-wrap items-end gap-1.5", className)}>
        {attachments.map((a, i) => {
          const remove = onRemove && (() => onRemove(i));
          const image = imageOf(a, threadId);
          return image ? (
            <SavedThumbnail key={i} image={image} alt={a.name} size={large ? "large" : "small"} onOpen={(url) => setOpen({ url, name: a.name })}>
              {remove && <RemoveButton name={a.name} onRemove={remove} />}
            </SavedThumbnail>
          ) : (
            <AttachedFile
              key={a.kind === "file" ? `${i}:${a.path}` : i}
              name={a.name}
              size={a.kind === "file" || a.kind === "staged" ? a.size : base64Bytes(a.kind === "upload" ? a.data : "")}
              onOpen={a.kind === "file" && !onRemove ? () => void openAttachment(threadId, a.path, a.name, a.size).catch(showError) : undefined}
              title={a.kind === "file" ? a.path : undefined}
              preview={previewReader(a, threadId)}
              onRemove={remove}
            />
          );
        })}
      </div>
      <ImageLightbox url={open?.url ?? null} alt={open?.name ?? ""} onClose={() => setOpen(null)} />
    </>
  );
}

/**
 * Opens a file attached to a message: in its app on the Mac, or, on a device using nimis from afar
 * (a phone), as a download there, where the browser shows it if it can.
 */
async function openAttachment(threadId: string, path: string, name: string, size: number): Promise<void> {
  if (!viaHttp()) return window.nimis.openAttachment(threadId, path);
  // Said before asking for it, rather than after the Mac refuses (see MAX_REMOTE_DOWNLOAD_BYTES).
  checkRemoteDownload(name, size);
  const data = await window.nimis.readAttachment(threadId, path);
  const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // After the browser has started the download, which reads the URL.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** How an attachment shows as an image, or null if it's a file. An upload is only an image if nimis would send it as one. */
function imageOf(a: AttachmentInput, threadId: string): ToolImage | null {
  if (a.kind === "image") return { kind: "file", threadId, name: a.file };
  if (a.kind === "upload" && isShownImageType(a.mediaType)) return { kind: "inline", url: `data:${a.mediaType};base64,${a.data}` };
  return null;
}

/** Takes an attachment off, from the corner of its thumbnail or chip. */
export function RemoveButton({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="icon-xs"
      className="absolute -top-1.5 -right-1.5 size-5 rounded-full shadow-sm [&_svg]:size-3"
      aria-label={`Remove ${name}`}
      onClick={(e) => {
        e.stopPropagation();
        onRemove();
      }}
    >
      <X />
    </Button>
  );
}

function previewReader(a: AttachmentInput, threadId: string) {
  // Sanitizing the saved name can strip the extension.
  if (a.kind === "file" && canPreviewText(a.path)) return () => window.nimis.previewAttachment(threadId, a.path);
  if (a.kind === "upload") {
    // A queued edit already holds base64. Decode only enough complete groups for the prefix.
    return async () => {
      const prefix = a.data.slice(0, Math.ceil((PREVIEW_BYTES + 1) / 3) * 4);
      return decodePreview(Uint8Array.from(atob(prefix), (c) => c.charCodeAt(0)));
    };
  }
}

/** A file by name (and size, when known). With `onOpen`, clicking it opens it; `title` shows on hover. */
export function AttachedFile({ name, size, title, preview, onOpen, onRemove }: { name: string; preview?: () => Promise<TextPreview>; size?: number; title?: string; onOpen?: () => void; onRemove?: () => void }) {
  const showPreview = preview && canPreviewText(name);
  const body = (
    <>
      {!showPreview && <FileText className="size-4 shrink-0 text-muted-foreground" />}
      <span className="min-w-0 truncate font-medium">{name}</span>
      {size !== undefined && <span className="shrink-0 text-muted-foreground">{fileSize(size)}</span>}
    </>
  );
  const chip = cn("flex h-8 min-w-0 max-w-60 items-center gap-1.5 rounded-md border bg-background px-2 text-xs", showPreview && "rounded-l-none");
  return (
    <div className="relative flex max-w-full items-center">
      {showPreview && <PreviewButton name={name} read={preview} />}
      {onOpen ? (
        <button type="button" className={cn(chip, "hover:border-ring")} title={title ?? name} onClick={onOpen}>
          {body}
        </button>
      ) : (
        <div className={chip} title={title ?? name}>
          {body}
        </div>
      )}
      {onRemove && <RemoveButton name={name} onRemove={onRemove} />}
    </div>
  );
}

function PreviewButton({ name, read }: { name: string; read: () => Promise<TextPreview> }) {
  return (
    <TextPreviewDialog title={name} read={read}>
      <Button type="button" size="icon-sm" variant="outline" className="rounded-r-none border-r-0 shadow-none" title="Preview text" aria-label={`Preview ${name}`}>
        <Eye />
      </Button>
    </TextPreviewDialog>
  );
}

/**
 * A dialog, opened by its child, showing the start of a text file, read each time it opens. With
 * `renderText`, the text shows that way (Markdown, say), with a switch to the plain text.
 */
export function TextPreviewDialog({
  title,
  detail,
  read,
  renderText,
  children,
}: {
  title: string;
  detail?: string;
  read: () => Promise<TextPreview>;
  renderText?: (text: string) => ReactNode;
  children: ReactNode;
}) {
  const [result, setResult] = useState<TextPreview | Error | undefined>();
  const [source, setSource] = useState(false);
  const request = useRef(0);

  async function onOpenChange(open: boolean) {
    // Ignore late responses after a close or reopen.
    const id = ++request.current;
    setResult(undefined);
    setSource(false);
    if (!open) return;
    const value = await read().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (id === request.current) setResult(value);
  }

  const text = result instanceof Error ? undefined : result?.text;
  const rendered = renderText && !source;
  return (
    <Dialog onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-auto sm:max-w-3xl">
        <DialogTitle className="truncate pr-6">{title}</DialogTitle>
        {detail && <p className="-mt-1.5 truncate font-mono text-xs text-muted-foreground" title={detail}>{detail}</p>}
        <div className="flex min-w-0 items-center justify-between gap-2">
          <DialogDescription role="status">{previewStatus(result, renderText ? "Markdown" : "Plain text")}</DialogDescription>
          {renderText && text && (
            <Button type="button" size="xs" variant="outline" onClick={() => setSource(!source)}>
              {source ? "Show formatted" : "Show source"}
            </Button>
          )}
        </div>
        {text &&
          (rendered ? (
            <div tabIndex={0} className="max-h-[65dvh] min-w-0 overflow-auto rounded-md border p-3 text-sm">{renderText(text)}</div>
          ) : (
            <pre tabIndex={0} className="max-h-[65dvh] overflow-auto rounded-md bg-muted p-3 text-sm whitespace-pre-wrap wrap-anywhere">{text}</pre>
          ))}
      </DialogContent>
    </Dialog>
  );
}

function previewStatus(result: TextPreview | Error | undefined, kind: string) {
  if (result === undefined) return "Loading preview…";
  // The backend's messages say what went wrong (missing, not text, refused).
  if (result instanceof Error) return errorText(result);
  if (result.truncated) return `Showing the first ${PREVIEW_BYTES / 1024} KiB of text.`;
  return result.text ? kind : "This file is empty.";
}
