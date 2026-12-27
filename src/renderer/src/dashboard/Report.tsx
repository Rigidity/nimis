import { type ReactNode, useMemo } from "react";
import { followUpVersion } from "@shared/dashboardPage";
import { isBusy, type Thread, type ThreadLink } from "@shared/types";
import { MessageResponse } from "@/components/ai-elements/message";
import { parseChatBlocks } from "@/lib/markdownPlugins";
import { LinksContext, RESPONSE_COMPONENTS } from "../Links";
import { jiraSites } from "../linkView";
import { LoadFailure } from "../LoadFailure";
import { Timestamp } from "../Timestamp";
import { Failure } from "./Failure";
import { cannotReply } from "./model";
import { Reply } from "./Reply";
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

/**
 * The last thing a thread said, in full. Showing it counts as having read the thread, as opening it would.
 * Beside a PR's description or under a stack (`review`, naming the PRs), which most of these repeat, that's only an answer to what the user said there about one of them, or why it failed.
 */
export function Report({ thread, context, review, canReply, placeholder = "Ask, or say what’s next…" }: { thread: Thread; context: ReportContext; review?: readonly string[] | "full"; canReply?: boolean; placeholder?: string }) {
  const { reply, failed, retry } = useReport(thread);
  // A thread that failed part way may have said something first.
  const error = reply?.error ?? (thread.status === "error" || !reply ? thread.error : null);
  if (review && review !== "full" && !error && !failed && !(reply?.text && review.some(ref => reply.about?.includes(`${ref} `)))) return null;
  const unavailable = !review && !canReply && cannotReply(thread);
  return (
    <div className="flex flex-col gap-3 px-3.5 py-3">
      {failed ? <LoadFailure text={failed} retry={retry} />
        : reply === undefined ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
        : <>
          {error && <Failure error={error} />}
          {!reply && !error && <p className="text-sm text-muted-foreground">{isBusy(thread.status) ? "It's working on something new. Open the thread to see it." : "It ended without a report. Open the thread to see what it did."}</p>}
          {reply?.text && (
            <ReportText text={reply.text} at={reply.at} projectId={thread.projectId} threadId={thread.id} links={thread.links} context={context}>
              {reply.optional?.map(({ title, options }, i) => (
                <div key={i} className="flex flex-col gap-1 rounded-md border p-3 text-sm wrap-anywhere">
                  <span className="text-muted-foreground">Optional{!cannotReply(thread) && (canReply || review ? " · Reply below" : " · Reply in the thread")}</span>
                  <span>{title}</span>
                  {!!options?.length && <ul className="list-disc pl-5">{options.map((option, j) => <li key={j}>{option}</li>)}</ul>}
                </div>
              ))}
            </ReportText>
          )}
        </>}
      {unavailable && <p className="text-sm">{unavailable}</p>}
      {canReply && reply !== undefined && !failed && <div className="flex">
        <Reply key={thread.id} thread={thread} target={{ version: followUpVersion(thread), ...(reply?.text && { report: reply.at }) }} placeholder={placeholder} />
      </div>}
    </div>
  );
}
