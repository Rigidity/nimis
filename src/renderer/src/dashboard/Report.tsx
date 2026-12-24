import { useMemo } from "react";
import type { Thread } from "@shared/types";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { parseChatBlocks } from "@/lib/markdownPlugins";
import { LinksContext, RESPONSE_COMPONENTS } from "../Links";
import { jiraSites } from "../linkView";
import { LoadFailure } from "../LoadFailure";
import { settleThread } from "../threadActions";
import { Timestamp } from "../Timestamp";
import { useReport } from "./useReport";

/** What the page's reports are shown with, the same for each. */
export interface ReportContext {
  jiraSite: string;
  loadRemoteImages: boolean;
  repoOf: (projectId: string) => string | null;
  onOpen: (threadId: string) => void;
}

/** The last thing a thread said, in full. Showing it counts as having read the thread, as opening it would. */
export function Report({ thread, context, settle }: { thread: Thread; context: ReportContext; settle?: boolean }) {
  const { reply, failed, retry } = useReport(thread);
  const { jiraSite, loadRemoteImages, repoOf, onOpen } = context;
  const links = useMemo(
    () => ({ repo: repoOf(thread.projectId), links: thread.links, jiraSites: jiraSites(jiraSite, thread.links), threadId: thread.id, loadRemoteImages }),
    [repoOf, thread.projectId, thread.links, thread.id, jiraSite, loadRemoteImages],
  );
  return (
    <div className="flex flex-col gap-3 border-t px-3.5 py-3">
      {failed ? <LoadFailure text={failed} retry={retry} />
        : reply === undefined ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
        : reply?.error || (!reply && thread.error) ? <p className="text-sm text-destructive wrap-anywhere">{reply?.text ?? thread.error}</p>
        : reply === null ? <p className="text-sm text-muted-foreground">It ended without a report. Open the thread to see what it did.</p>
        : (
          <LinksContext.Provider value={links}>
            <div className="min-w-0 text-sm select-text">
              <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{reply.text}</MessageResponse>
            </div>
            <Timestamp at={reply.at} className="text-xs text-muted-foreground" />
          </LinksContext.Provider>
        )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => onOpen(thread.id)}>Open thread</Button>
        {settle && !thread.assistant && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => void settleThread(thread.id)}>Settle thread</Button>}
      </div>
    </div>
  );
}
