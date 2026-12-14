import { FileText, X } from "lucide-react";
import { useState } from "react";
import { type AttachmentInput, base64Bytes, isShownImageType, type ToolImage } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { showError } from "./errors";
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
            <AttachedFile key={i} name={a.name} size={a.kind === "file" ? a.size : base64Bytes(a.kind === "upload" ? a.data : "")} onOpen={a.kind === "file" && !onRemove ? () => void openAttachment(threadId, a.path, a.name).catch(showError) : undefined} title={a.kind === "file" ? a.path : undefined} onRemove={remove} />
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
async function openAttachment(threadId: string, path: string, name: string): Promise<void> {
  if (!viaHttp()) return window.nimis.openAttachment(threadId, path);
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

/** A file by name (and size, when known). With `onOpen`, clicking it opens it; `title` shows on hover. */
export function AttachedFile({ name, size, title, onOpen, onRemove }: { name: string; size?: number; title?: string; onOpen?: () => void; onRemove?: () => void }) {
  const body = (
    <>
      <FileText className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate font-medium">{name}</span>
      {size !== undefined && <span className="shrink-0 text-muted-foreground">{fileSize(size)}</span>}
    </>
  );
  const chip = "flex h-8 max-w-60 items-center gap-1.5 rounded-md border bg-background px-2 text-xs";
  return (
    <div className="relative">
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
