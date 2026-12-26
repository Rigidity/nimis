import { type ReactNode, useMemo } from "react";
import { isBusy, type Thread, type ThreadLink } from "@shared/types";
import { MessageResponse } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { parseChatBlocks } from "@/lib/markdownPlugins";
import { LinksContext, RESPONSE_COMPONENTS } from "../Links";
import { jiraSites } from "../linkView";
import { LoadFailure } from "../LoadFailure";
import { openChanges } from "../openChanges";
import { settleThread } from "../threadActions";
import { Timestamp } from "../Timestamp";
import { FollowUp } from "./FollowUp";
import { cannotReply, type NextStep } from "./model";
import { useReport } from "./useReport";

/** What the page's reports are shown with, the same for each. */
export interface ReportContext {
  jiraSite: string;
  loadRemoteImages: boolean;
  repoOf: (projectId: string) => string | null;
  onOpen: (threadId: string) => void;
}

const NO_LINKS: ThreadLink[] = [];

/** An agent's Markdown and when it wrote it, with links and pull requests shown as in a thread. */
export function ReportText({ text, at, projectId, threadId, links: linked = NO_LINKS, context: { jiraSite, loadRemoteImages, repoOf }, children }: {
  text: string;
  at: number;
  projectId: string | null;
  threadId: string | null;
  links?: ThreadLink[];
  context: ReportContext;
  /** Shown between the text and its time. */
  children?: ReactNode;
}) {
  const repo = projectId && repoOf(projectId);
  const links = useMemo(
    () => ({ repo: repo || null, links: linked, jiraSites: jiraSites(jiraSite, linked), threadId: threadId ?? undefined, loadRemoteImages }),
    [repo, linked, threadId, jiraSite, loadRemoteImages],
  );
  return (
    <LinksContext.Provider value={links}>
      <div className="min-w-0 text-sm select-text">
        <MessageResponse parseMarkdownIntoBlocksFn={parseChatBlocks} components={RESPONSE_COMPONENTS}>{text}</MessageResponse>
      </div>
      {children}
      <Timestamp at={at} className="text-xs text-muted-foreground" />
    </LinksContext.Provider>
  );
}

/** The last thing a thread said, in full, with the changes of `pr`, its own link to one, to see. Showing it counts as having read the thread, as opening it would. */
export function Report({ thread, context, settle, pr, followUp }: { followUp?: true | NextStep; thread: Thread; context: ReportContext; settle?: boolean; pr?: string }) {
  const { reply, failed, retry } = useReport(thread);
  const { onOpen } = context;
  const unavailable = cannotReply(thread);
  // A thread that failed part way may have said something first.
  const error = reply?.error ?? (thread.status === "error" || !reply ? thread.error : null);
  return (
    <div className="flex flex-col gap-3 border-t px-3.5 py-3">
      {failed ? <LoadFailure text={failed} retry={retry} />
        : reply === undefined ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
        : <>
          {error && <p className="text-sm text-destructive wrap-anywhere">{error}</p>}
          {!reply && !error && <p className="text-sm text-muted-foreground">{isBusy(thread.status) ? "It's working on something new. Open the thread to see it." : "It ended without a report. Open the thread to see what it did."}</p>}
          {reply?.text && (
            <ReportText text={reply.text} at={reply.at} projectId={thread.projectId} threadId={thread.id} links={thread.links} context={context}>
              {reply.optional?.map(({ title, options }, i) => (
                <div key={i} className="flex flex-col gap-1 rounded-md border p-3 text-sm wrap-anywhere">
                  <span className="text-muted-foreground">Optional{!unavailable && (followUp ? " · Reply below" : " · Reply in the thread")}</span>
                  <span>{title}</span>
                  {!!options?.length && <ul className="list-disc pl-5">{options.map((option, j) => <li key={j}>{option}</li>)}</ul>}
                </div>
              ))}
            </ReportText>
          )}
        </>}
      {!followUp && settle && unavailable && <p className="text-sm">{unavailable}</p>}
      {followUp && reply !== undefined && !failed && <FollowUp thread={thread} step={followUp === true ? undefined : followUp} />}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => onOpen(thread.id)}>Open thread</Button>
        {pr && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => {
          openChanges(thread.id, pr);
          onOpen(thread.id);
        }}>See changes</Button>}
        {settle && !thread.assistant && <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => void settleThread(thread.id)}>Settle thread</Button>}
      </div>
    </div>
  );
}
