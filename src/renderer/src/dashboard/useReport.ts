import { useEffect, useState } from "react";
import type { LatestReply } from "@shared/dashboardPage";
import type { Thread } from "@shared/types";
import { useWindowFocused } from "../alerts";
import { errorText } from "../errors";
import { recentActivity } from "../threadTree";

/**
 * A thread's last reply, read again once it says more; undefined until loaded, null without one. Showing
 * the newest to a user who's at the window counts as having read the thread, as opening it would.
 */
export function useReport(thread: Thread): { reply: LatestReply | null | undefined; failed: string | null; retry: () => void } {
  const said = recentActivity(thread);
  const [answer, setAnswer] = useState<{ said: number; reply: LatestReply | null }>();
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const focused = useWindowFocused();
  useEffect(() => {
    let current = true;
    window.nimis.latestReply(thread.id).then((reply) => {
      if (!current) return;
      setAnswer({ said, reply });
      setFailed(null);
    }, (err) => current && setFailed(errorText(err)));
    return () => {
      current = false;
    };
  }, [thread.id, said, attempt]);
  const read = focused && failed === null && answer?.said === said;
  useEffect(() => {
    // It stays unread if this fails, which the row shows.
    if (read && thread.attentionAt !== null) void window.nimis.markThreadSeen(thread.id, { attentionAt: thread.attentionAt }).catch(() => {});
  }, [read, thread.id, thread.attentionAt]);
  return { reply: answer?.said === said ? answer.reply : undefined, failed, retry: () => setAttempt((n) => n + 1) };
}
