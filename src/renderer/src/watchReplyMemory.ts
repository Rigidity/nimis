import { isOrdinary } from "@shared/privacy";
import type { NimisApi } from "@shared/types";
import type { ReplyMemory } from "@shared/memory";

// A save, removal or home switch can invalidate an inspection while its read is in flight.
export function watchReplyMemory(
  focus: EventTarget,
  api: Pick<NimisApi, "inspectReplyMemory" | "onEvent">,
  assistantId: string, threadId: string, seq: number,
  show: (value: ReplyMemory | null | undefined) => void,
) {
  let revision = 0;
  let revoked = false;
  let midnight: ReturnType<typeof setTimeout>;
  async function refresh() {
    if (revoked) return;
    const request = ++revision;
    clearTimeout(midnight);
    const day = 86_400_000;
    midnight = setTimeout(refresh, day - Date.now() % day);
    show(undefined);
    const result = await api.inspectReplyMemory(assistantId, threadId, seq).catch(() => null);
    if (request === revision) show(result);
  }
  const off = api.onEvent(event => {
    const local = event.type === "thread-updated" && !isOrdinary(event.thread);
    if ((local && event.thread.id === threadId) || (event.type === "thread-deleted" && event.threadId === threadId)) {
      revoked = true;
      clearTimeout(midnight);
      revision++;
      show(null);
      return;
    }
    if (local || event.type === "assignments-changed" || event.type === "projects-changed" ||
        event.type === "thread-deleted" || event.type === "resync") void refresh();
  });
  focus.addEventListener("focus", refresh);
  void refresh();
  return () => {
    revision++;
    clearTimeout(midnight);
    focus.removeEventListener("focus", refresh);
    off();
  };
}
