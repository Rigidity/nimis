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
  // A thread that failed part way may have said something first.
  const error = reply?.error ? reply.text : thread.status === "error" || !reply ? thread.error : null;
  return (
    <div className="flex flex-col gap-3 border-t px-3.5 py-3">
      {failed ? <LoadFailure text={failed} retry={retry} />
        : reply === undefined ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
        : <>
          {error && <p className="text-sm text-destructive wrap-anywhere">{error}</p>}
          {!reply && !error && <p className="text-sm text-muted-foreground">It ended without a report. Open the thread to see what it did.</p>}
          {reply && !reply.error && (
            <LinksContext.Provider value={links}>
              <div className="min-w-0 text-sm select-text">
                <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{reply.text}</MessageResponse>
              </div>
              {reply.optional?.map(({ title, options }, i) => (
                <div key={i} className="flex flex-col gap-1 rounded-md border p-3 text-sm wrap-anywhere">
                  <span className="text-muted-foreground">Optional · Reply in the thread</span>
                  <span>{title}</span>
                  {!!options?.length && <ul className="list-disc pl-5">{options.map((option, j) => <li key={j}>{option}</li>)}</ul>}
                </div>
              ))}
              <Timestamp at={reply.at} className="text-xs text-muted-foreground" />
            </LinksContext.Provider>
          )}
        </>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => onOpen(thread.id)}>Open thread</Button>
        {settle && !thread.assistant && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => void settleThread(thread.id)}>Settle thread</Button>}
      </div>
    </div>
  );
}
