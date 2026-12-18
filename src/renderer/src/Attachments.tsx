import { decodePreview, PREVIEW_BYTES, previewKind, previewMediaType } from "@shared/textPreview";
import { FileText, X } from "lucide-react";
import { useState } from "react";
import { type AttachmentInput, base64Bytes, checkRemoteDownload, isShownImageType, MAX_REMOTE_DOWNLOAD_BYTES, type ToolImage } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { showError } from "./errors";
import { type FilePreview, FilePreviewDialog } from "./FilePreview";
import { renderPreviewMarkdown } from "./Links";
import { viaHttp } from "./httpBridge";
import { ImageLightbox, SavedThumbnail } from "./ToolImages";

/**
 * The images and files attached to a message (or being attached, while a queued message is edited):
 * images as thumbnails that open full size, other files by name, which preview in nimis when it can
 * (with a way to open them in their app on the Mac) and otherwise open in their app.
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
              preview={attachmentPreview(a, threadId, !onRemove)}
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
  const url = URL.createObjectURL(base64Blob(await window.nimis.readAttachment(threadId, path), ""));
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

/** How an attachment previews, if nimis can preview it (see previewKind). A file too big to send inline (staged) has none. */
export function attachmentPreview(a: AttachmentInput, threadId: string, canOpen: boolean): FilePreview | undefined {
  if (a.kind === "file") {
    // Sanitizing the saved name can strip the extension, so the saved path says what it is.
    const kind = previewKind(a.path);
    if (!kind) return;
    // From afar, nothing over MAX_REMOTE_DOWNLOAD_BYTES downloads, so it isn't offered.
    const open = canOpen && !(viaHttp() && a.size > MAX_REMOTE_DOWNLOAD_BYTES) ? () => void openAttachment(threadId, a.path, a.name, a.size).catch(showError) : undefined;
    const media = previewMediaType(a.path);
    if (!media) return { kind, open, path: a.path, renderMarkdown: renderPreviewMarkdown, read: () => window.nimis.previewAttachment(threadId, a.path) };
    // Players read the whole file as base64 in one reply (see MAX_REMOTE_DOWNLOAD_BYTES). A bigger one
    // opens as before: in its app on the Mac, and with the reason it can't from afar.
    if (a.size > MAX_REMOTE_DOWNLOAD_BYTES) return;
    return { kind, open, read: async () => base64Blob(await window.nimis.readAttachment(threadId, a.path), media) };
  }
  if (a.kind === "upload") return uploadPreview(a.name, a.data);
}

/** A preview of a file held as base64, as a queued message's new uploads are. */
function uploadPreview(name: string, data: string): FilePreview | undefined {
  const kind = previewKind(name);
  const media = previewMediaType(name);
  if (!kind) return;
  if (media) return { kind, read: async () => base64Blob(data, media) };
  // Decode only enough complete groups for the prefix.
  return { kind, renderMarkdown: renderPreviewMarkdown, read: async () => decodePreview(Uint8Array.from(atob(data.slice(0, Math.ceil((PREVIEW_BYTES + 1) / 3) * 4)), (c) => c.charCodeAt(0))) };
}

/** A preview of a file the composer holds, read from the file itself. */
export function composerFilePreview(name: string, file: Blob): FilePreview | undefined {
  const kind = previewKind(name);
  const media = previewMediaType(name);
  if (!kind) return;
  // Typed by its name: never a type the browser would run as a page.
  if (media) return { kind, read: async () => new Blob([file], { type: media }) };
  return { kind, renderMarkdown: renderPreviewMarkdown, read: async () => decodePreview(new Uint8Array(await file.slice(0, PREVIEW_BYTES + 1).arrayBuffer())) };
}

function base64Blob(data: string, type: string): Blob {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return new Blob([bytes], { type });
}

/**
 * A file by name (and size, when known). With `preview`, clicking it previews it; else, with `onOpen`,
 * clicking it opens it. `title` shows on hover.
 */
export function AttachedFile({ name, size, title, preview, onOpen, onRemove }: { name: string; preview?: FilePreview; size?: number; title?: string; onOpen?: () => void; onRemove?: () => void }) {
  const body = (
    <>
      <FileText className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate font-medium">{name}</span>
      {size !== undefined && <span className="shrink-0 text-muted-foreground">{fileSize(size)}</span>}
    </>
  );
  const chip = "flex h-8 min-w-0 max-w-60 items-center gap-1.5 rounded-md border bg-background px-2 text-xs";
  const button = (onClick?: () => void) => (
    <button type="button" className={cn(chip, "hover:border-ring")} title={title ?? name} aria-label={preview ? `Preview ${name}${size === undefined ? "" : `, ${fileSize(size)}`}` : undefined} onClick={onClick}>
      {body}
    </button>
  );
  return (
    <div className="relative flex max-w-full items-center">
      {preview ? (
        <FilePreviewDialog title={name} preview={preview}>{button()}</FilePreviewDialog>
      ) : onOpen ? (
        button(onOpen)
      ) : (
        <div className={chip} title={title ?? name}>
          {body}
        </div>
      )}
      {onRemove && <RemoveButton name={name} onRemove={onRemove} />}
    </div>
  );
}
