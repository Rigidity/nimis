import type { NimisApi } from "@shared/types";
import type { ReplyMemory } from "@shared/memory";

// A save, removal or home switch can invalidate an inspection while its read is in flight.
export function watchReplyMemory(
  api: Pick<NimisApi, "inspectReplyMemory" | "onEvent">,
  assistantId: string, threadId: string, seq: number,
  show: (value: ReplyMemory | null | undefined) => void,
) {
  let revision = 0;
  async function refresh() {
    const request = ++revision;
    show(undefined);
    const result = await api.inspectReplyMemory(assistantId, threadId, seq).catch(() => null);
    if (request === revision) show(result);
  }
  const off = api.onEvent(event => {
    if (event.type === "assignments-changed" || event.type === "projects-changed" ||
        event.type === "thread-deleted" || event.type === "resync") void refresh();
  });
  void refresh();
  return () => { revision++; off(); };
}
