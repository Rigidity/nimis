import { useContext } from "react";
import { Owner } from "./decisionOwner";
import { errorText } from "./errors";

/** An image read for a reply, or why it can't be shown. */
export type LocalImage = { url: string; problem?: undefined } | { url?: undefined; problem: string };
type Listener = (image: LocalImage) => void;

interface Preview {
  listeners: Set<Listener>;
  image?: LocalImage;
  start(): void;
}

// One read per image near the viewport. Drop queued work when the last copy
// scrolls away, and keep an in-flight read shareable until it settles.
const previews = new Map<string, Preview>();
const queued = new Set<Preview>();
let active = 0;

function drain() {
  while (active < 3 && queued.size) {
    const preview = queued.values().next().value!;
    queued.delete(preview);
    preview.start();
  }
}

export function watchLocalImage(threadId: string, path: string, listener: Listener, scope = "chat") {
  return watchPreview(JSON.stringify([scope, threadId, path]), () => window.nimis.previewLocalImage(path, threadId), listener);
}

export function watchHtmlImage(threadId: string, linked: string, listener: Listener) {
  return watchPreview(JSON.stringify(["html", threadId, linked]), () => window.nimis.previewLocalImage({ linked }, threadId), listener);
}

export function watchSavedImage(threadId: string, name: string, listener: Listener) {
  return watchPreview(JSON.stringify(["saved", threadId, name]), () => window.nimis.toolImage(threadId, name), listener);
}

function watchPreview(key: string, read: () => Promise<string | null>, listener: Listener) {
  let preview = previews.get(key);
  if (!preview) {
    const entry: Preview = {
      listeners: new Set(),
      async start() {
        active++;
        try {
          entry.image = await read().then(
            (url) => url ? { url } : { problem: "This saved image is no longer available." },
            (err: unknown) => ({ problem: errorText(err) }),
          );
          for (const notify of entry.listeners) notify(entry.image);
        } finally {
          if ((!entry.listeners.size || entry.image?.problem) && previews.get(key) === entry) previews.delete(key);
          active--;
          drain();
        }
      },
    };
    previews.set(key, entry);
    queued.add(entry);
    preview = entry;
  }
  preview.listeners.add(listener);
  if (preview.image) listener(preview.image);
  drain();
  return () => {
    preview.listeners.delete(listener);
    if (!preview.listeners.size && previews.get(key) === preview && (queued.delete(preview) || preview.image)) previews.delete(key);
  };
}

/** For the effect that watches an image, which runs again when this changes: once its computer is back, for one that couldn't be read. */
export function useImageRetry(url: string | null | undefined): boolean {
  return !!useContext(Owner)?.held && !url;
}
