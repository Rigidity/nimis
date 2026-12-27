import { ZoomIn } from "lucide-react";
import { useState } from "react";
import type { ReviewFile } from "@shared/types";
import { ImageLightbox, sizeChatImage } from "./ToolImages";

function ImageSide({ value, label, path }: { value: string; label: string; path: string }) {
  const [dimensions, setDimensions] = useState("");
  const [failed, fail] = useState(false);
  const [open, enlarge] = useState(false);
  const alt = `${label} · ${path}`;
  const image = /^data:image\/(png|jpeg|gif|webp);base64,/.test(value);
  return (
    <figure className="flex min-w-0 flex-col gap-1.5">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-muted-foreground">{dimensions}</span>
      </figcaption>
      {image && !failed ? (
        <button
          type="button"
          className="relative flex min-h-24 flex-1 cursor-zoom-in items-center justify-center rounded-md border p-2 hover:border-ring"
          style={{ backgroundImage: "conic-gradient(var(--muted) 25%, transparent 0 50%, var(--muted) 0 75%, transparent 0)", backgroundSize: "16px 16px" }}
          aria-label={`Enlarge ${alt}`}
          onClick={() => enlarge(true)}
        >
          <img
            loading="lazy"
            alt={alt}
            src={value}
            className="max-h-[38vh] min-w-0 max-w-full object-contain"
            onLoad={({ currentTarget: img }) => {
              sizeChatImage(img, 144);
              setDimensions(`${img.naturalWidth} × ${img.naturalHeight}`);
            }}
            onError={() => fail(true)}
          />
          <ZoomIn aria-hidden className="absolute right-1.5 bottom-1.5 size-5 rounded bg-background/90 p-0.5" />
        </button>
      ) : (
        <p className="rounded-md bg-muted p-3 text-muted-foreground">{failed ? "Couldn’t decode image." : value}</p>
      )}
      {open && <ImageLightbox url={value} alt={alt} onClose={() => enlarge(false)} />}
    </figure>
  );
}

export function ReviewImages({ before, after, path, oldPath }: Pick<ReviewFile, "before" | "after"> & { path: string; oldPath: string | null }) {
  const same = before === after && before.startsWith("data:");
  return (
    <div data-hunk className="grid scroll-mt-10 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3 p-3">
      {before && !same && <ImageSide key={"before:" + before} value={before} label="Before" path={oldPath ?? path} />}
      {after && <ImageSide key={"after:" + after} value={after} label={same ? "Before and after · Unchanged" : "After"} path={path} />}
    </div>
  );
}
