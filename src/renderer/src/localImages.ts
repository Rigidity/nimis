type Listener = (url: string | null) => void;

interface Preview {
  listeners: Set<Listener>;
  url?: string | null;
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

export function watchLocalImage(threadId: string, path: string, listener: Listener) {
  const key = JSON.stringify([threadId, path]);
  let preview = previews.get(key);
  if (!preview) {
    const entry: Preview = {
      listeners: new Set(),
      async start() {
        active++;
        try {
          entry.url = await window.nimis.previewLocalImage(path, threadId).catch(() => null);
          for (const notify of entry.listeners) notify(entry.url);
        } finally {
          if (!entry.listeners.size) previews.delete(key);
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
  if (preview.url !== undefined) listener(preview.url);
  drain();
  return () => {
    preview.listeners.delete(listener);
    if (!preview.listeners.size && (queued.delete(preview) || preview.url !== undefined)) previews.delete(key);
  };
}
