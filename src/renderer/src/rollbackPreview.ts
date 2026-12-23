import type { RollbackPreview } from "@shared/types";
import { errorText } from "./errors";

/**
 * Asks what a rollback would do, and again while it's refused: what stops it can end without the thread
 * changing, like background work. Less and less often, since some refusals stay and take git a while.
 */
export function watchPreview(ask: () => Promise<RollbackPreview>, show: (preview: RollbackPreview) => void): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = async (wait: number) => {
    const preview = await ask().catch((err): RollbackPreview => ({ blocked: errorText(err) }));
    if (stopped) return;
    show(preview);
    if (preview.blocked !== null) timer = setTimeout(() => void next(Math.min(wait * 2, 15_000)), wait);
  };
  void next(2000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
