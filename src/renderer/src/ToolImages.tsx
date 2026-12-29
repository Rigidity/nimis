import { ImageOff } from "lucide-react";
import { type ReactNode, useContext, useEffect, useState } from "react";
import type { ToolImage } from "@shared/types";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Owner } from "./decisionOwner";
import { useImageRetry, watchSavedImage } from "./localImages";
import { useNearby } from "./useNearby";

/** The image's URL: undefined while a saved one loads, null if it's gone. */
export function useImageUrl(image: ToolImage): string | null | undefined {
  const inline = image.kind === "inline" ? image.url : undefined;
  const threadId = image.kind === "file" ? image.threadId : "";
  const name = image.kind === "file" ? image.name : "";
  const [url, setUrl] = useState<{ key: string; url: string | null }>();
  const retry = useImageRetry(inline ?? url?.url);
  useEffect(() => {
    if (inline !== undefined || !threadId) return;
    return watchSavedImage(threadId, name, image => setUrl({ key: threadId + "/" + name, url: image.url ?? null }));
  }, [inline, threadId, name, retry]);
  return inline ?? (url?.key === threadId + "/" + name ? url.url : undefined);
}

/** How big a thumbnail is: a tool's result, an image on a message in the chat, or a small square (composers, the queue). */
export type ThumbnailSize = "tool" | "large" | "small";

const THUMBNAIL: Record<ThumbnailSize, { loading: string; image: string }> = {
  tool: { loading: "h-32 w-52", image: "max-h-56 max-w-full object-contain" },
  large: { loading: "h-32 w-48", image: "max-h-40 max-w-64 object-contain" },
  small: { loading: "size-16", image: "size-16 object-cover" },
};

/**
 * An image's thumbnail, which opens it full size: `url` is undefined while it loads, and null if it's
 * gone. `children` go over its corner (a remove button, say).
 */
export function Thumbnail({ url, alt, size, onOpen, children }: { url: string | null | undefined; alt: string; size: ThumbnailSize; onOpen: (url: string) => void; children?: ReactNode }) {
  // It loads once the computer it's on is back.
  const held = !!useContext(Owner)?.held;
  let body: ReactNode;
  if (url === undefined) body = <div className={cn("animate-pulse rounded-md border bg-muted", THUMBNAIL[size].loading)} />;
  else if (url === null) {
    body =
      size === "small" ? (
        <div className="flex size-16 items-center justify-center rounded-md border border-dashed text-muted-foreground" title={`${alt}: ${held ? "not loaded yet" : "no longer available"}`}>
          <ImageOff className="size-4" />
        </div>
      ) : (
        <div className="flex h-9 items-center gap-1.5 rounded-md border border-dashed px-2.5 text-xs text-muted-foreground">
          <ImageOff className="size-3.5" />
          {held ? "Image not loaded yet" : "Image no longer available"}
        </div>
      );
  } else {
    body = (
      <button type="button" className="block overflow-hidden rounded-md border bg-muted/40 hover:border-ring" title={alt} onClick={() => onOpen(url)}>
        <img src={url} alt={alt} className={cn("block", THUMBNAIL[size].image)} />
      </button>
    );
  }
  return children ? (
    <div className="relative">
      {body}
      {children}
    </div>
  ) : (
    body
  );
}

/** The thumbnail of an image saved for a thread, or given inline. */
export function SavedThumbnail({ image, ...props }: { image: ToolImage; alt: string; size: ThumbnailSize; onOpen: (url: string) => void; children?: ReactNode }) {
  if (props.size === "small") return <LoadedThumbnail image={image} {...props} />;
  return <ChatThumbnail image={image} {...props} />;
}

// A jump into old history can mount hundreds of tool results and attachments at once.
function ChatThumbnail(props: Parameters<typeof SavedThumbnail>[0]) {
  const { ref, near, previous } = useNearby();
  return <div ref={ref} className="max-w-full">
    {near ? <LoadedThumbnail {...props} /> : <div style={previous} className={cn("max-w-full", THUMBNAIL[props.size].loading)} />}
  </div>;
}

function LoadedThumbnail({ image, ...props }: Parameters<typeof SavedThumbnail>[0]) {
  return <Thumbnail url={useImageUrl(image)} {...props} />;
}

/**
 * Images a tool returned, such as a browser screenshot, as thumbnails that show even while the call
 * is collapsed. Clicking one opens it full size.
 */
export function ToolImages({ images, label }: { images: ToolImage[]; label: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const alt = `Image from ${label}`;
  return (
    <>
      <div className="flex flex-wrap gap-2 px-3 pt-1 pb-3">
        {images.map((image, i) => (
          <SavedThumbnail key={i} image={image} alt={alt} size="tool" onOpen={setOpen} />
        ))}
      </div>
      <ImageLightbox url={open} alt={alt} onClose={() => setOpen(null)} />
    </>
  );
}

/** Scale tiny textures by whole pixels. Leave photographs at their intrinsic size. */
export function sizeChatImage(image: HTMLImageElement, target: number) {
  const side = Math.max(image.naturalWidth, image.naturalHeight);
  if (side > 0 && side <= 64) {
    image.width = image.naturalWidth * Math.floor(target / side);
    image.style.imageRendering = "pixelated";
  }
}

/** An image full size, over the window, while `url` is set. Clicking it or outside closes it. */
export function ImageLightbox({ url, alt, onClose }: { url: string | null; alt: string; onClose: () => void }) {
  return (
    <Dialog open={url !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[90vh] w-auto max-w-[90vw] p-2 sm:max-w-[90vw]">
        <DialogTitle className="sr-only">{alt}</DialogTitle>
        {url && <img referrerPolicy="no-referrer" onLoad={(e) => sizeChatImage(e.currentTarget, 512)} src={url} alt={alt} className="max-h-[calc(90vh-1rem)] max-w-full cursor-zoom-out rounded object-contain" onClick={onClose} />}
      </DialogContent>
    </Dialog>
  );
}
