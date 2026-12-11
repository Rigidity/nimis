import { FileText, ImageOff, X } from "lucide-react";
import { useState } from "react";
import { type AttachmentInput, isShownImageType, type ToolImage } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { fileSize } from "./attachmentFiles";
import { ImageLightbox, useImageUrl } from "./ToolImages";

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
            <SavedImage key={i} image={image} name={a.name} large={large} onOpen={(url) => setOpen({ url, name: a.name })} onRemove={remove} />
          ) : (
            <AttachedFile key={i} name={a.name} size={a.kind === "file" ? a.size : uploadSize(a.kind === "upload" ? a.data : "")} path={a.kind === "file" ? a.path : null} onRemove={remove} />
          );
        })}
      </div>
      <ImageLightbox url={open?.url ?? null} alt={open?.name ?? ""} onClose={() => setOpen(null)} />
    </>
  );
}

/** How an attachment shows as an image, or null if it's a file. An upload is only an image if nimis would send it as one. */
function imageOf(a: AttachmentInput, threadId: string): ToolImage | null {
  if (a.kind === "image") return { kind: "file", threadId, name: a.file };
  if (a.kind === "upload" && isShownImageType(a.mediaType)) return { kind: "inline", url: `data:${a.mediaType};base64,${a.data}` };
  return null;
}

function uploadSize(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

function RemoveButton({ name, onRemove, className }: { name: string; onRemove: () => void; className?: string }) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="icon-xs"
      className={cn("size-5 rounded-full shadow-sm [&_svg]:size-3", className)}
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

function SavedImage({ image, ...props }: { image: ToolImage; name: string; large?: boolean; onOpen: (url: string) => void; onRemove?: () => void }) {
  return <AttachedImage url={useImageUrl(image)} {...props} />;
}

/**
 * An image's thumbnail: `url` is undefined while it loads, and null if it's gone. A `large` one
 * keeps the image's shape, for reading in the chat; otherwise it's a small square.
 */
export function AttachedImage({
  url,
  name,
  large = false,
  onOpen,
  onRemove,
}: {
  url: string | null | undefined;
  name: string;
  large?: boolean;
  onOpen: (url: string) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="group/attachment relative">
      {url === undefined ? (
        <div className="size-16 animate-pulse rounded-md border bg-muted" />
      ) : url === null ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="flex size-16 items-center justify-center rounded-md border border-dashed text-muted-foreground" aria-label={`${name} (no longer available)`}>
              <ImageOff className="size-4" />
            </div>
          </TooltipTrigger>
          <TooltipContent>{name}: no longer available</TooltipContent>
        </Tooltip>
      ) : (
        <button type="button" className="block overflow-hidden rounded-md border bg-muted/40 hover:border-ring" title={name} onClick={() => onOpen(url)}>
          <img src={url} alt={name} className={cn("block", large ? "max-h-40 max-w-64 object-contain" : "size-16 object-cover")} />
        </button>
      )}
      {onRemove && <RemoveButton name={name} onRemove={onRemove} className="absolute -top-1.5 -right-1.5" />}
    </div>
  );
}

/** A file by name (and size, when known). With a path, and nothing to remove, clicking it opens it in its app. */
export function AttachedFile({ name, size, path, onRemove }: { name: string; size?: number; path: string | null; onRemove?: () => void }) {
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
      {path && !onRemove ? (
        <button type="button" className={cn(chip, "hover:border-ring")} title={path} onClick={() => void window.nimis.openPath(path).catch(() => {})}>
          {body}
        </button>
      ) : (
        <div className={chip} title={name}>
          {body}
        </div>
      )}
      {onRemove && <RemoveButton name={name} onRemove={onRemove} className="absolute -top-1.5 -right-1.5" />}
    </div>
  );
}
