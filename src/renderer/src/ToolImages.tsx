import { ImageOff } from "lucide-react";
import { useEffect, useState } from "react";
import type { ToolImage } from "@shared/types";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

/** Saved images recently read from the backend, as data: URLs, so scrolling back doesn't read them again. */
const loaded = new Map<string, Promise<string | null>>();
const KEEP_LOADED = 64;

function load(threadId: string, name: string): Promise<string | null> {
  const key = `${threadId}/${name}`;
  let image = loaded.get(key);
  if (!image) {
    image = window.nimis.toolImage(threadId, name).catch(() => null);
    loaded.set(key, image);
    if (loaded.size > KEEP_LOADED) loaded.delete(loaded.keys().next().value!);
  }
  return image;
}

/** The image's URL: undefined while a saved one loads, null if it's gone. */
export function useImageUrl(image: ToolImage): string | null | undefined {
  const inline = image.kind === "inline" ? image.url : undefined;
  const threadId = image.kind === "file" ? image.threadId : "";
  const name = image.kind === "file" ? image.name : "";
  const [url, setUrl] = useState<{ key: string; url: string | null }>();
  useEffect(() => {
    if (inline !== undefined) return;
    let current = true;
    void load(threadId, name).then((u) => current && setUrl({ key: name, url: u }));
    return () => {
      current = false;
    };
  }, [inline, threadId, name]);
  return inline ?? (url?.key === name ? url.url : undefined);
}

function Thumbnail({ image, alt, onOpen }: { image: ToolImage; alt: string; onOpen: (url: string) => void }) {
  const url = useImageUrl(image);
  if (url === undefined) return <div className="h-32 w-52 animate-pulse rounded-md border bg-muted" />;
  if (url === null) {
    return (
      <div className="flex h-9 items-center gap-1.5 rounded-md border border-dashed px-2.5 text-xs text-muted-foreground">
        <ImageOff className="size-3.5" />
        Image no longer available
      </div>
    );
  }
  return (
    <button type="button" className="overflow-hidden rounded-md border bg-muted/40 hover:border-ring" onClick={() => onOpen(url)}>
      <img src={url} alt={alt} className="block max-h-56 max-w-full object-contain" />
    </button>
  );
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
          <Thumbnail key={i} image={image} alt={alt} onOpen={setOpen} />
        ))}
      </div>
      <ImageLightbox url={open} alt={alt} onClose={() => setOpen(null)} />
    </>
  );
}

/** An image full size, over the window, while `url` is set. Clicking it or outside closes it. */
export function ImageLightbox({ url, alt, onClose }: { url: string | null; alt: string; onClose: () => void }) {
  return (
    <Dialog open={url !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent showCloseButton={false} className="max-h-[90vh] w-auto max-w-[90vw] p-2 sm:max-w-[90vw]">
        <DialogTitle className="sr-only">{alt}</DialogTitle>
        {url && <img src={url} alt={alt} className="max-h-[calc(90vh-1rem)] max-w-full cursor-zoom-out rounded object-contain" onClick={onClose} />}
      </DialogContent>
    </Dialog>
  );
}
