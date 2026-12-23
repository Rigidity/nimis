// A linked PR's comments, reviews and checks in the Changes panel: a summary above its files, review
// threads for ReviewDiff to put beside their lines, and what's selected to send to the thread.

import { ChevronRight, CircleCheck, CircleDashed, CircleMinus, CircleX, ExternalLink, FileText, Loader2, MessageSquare, type LucideIcon } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { type CheckLog, LOG_ERROR_LINES, type PrCheck, type PrComment, type PrDiscussion, type PrRemark, type PrThread, threadLines, threadPlace } from "@shared/prDiscussion";
import { REVIEW_LABEL } from "@shared/links";
import type { ThreadLink } from "@shared/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { count, plural } from "./activity";
import { errorText, showError } from "./errors";
import { OutsideMarkdown } from "./Links";
import { pick, prDraft, sendPrDraft, subscribePrDrafts, updatePrDraft } from "./prDraft";
import { checkKey, checksLabel, chipVersion, feedbackLabel, feedbackMessage, selectedFeedback } from "./prThreads";
import { formatDuration, timeAgoPhrase, timeOnDay } from "./time";

/** Reads the PR's discussion when it's shown, on Refresh (`retry`), and when its link chip changes. */
export function usePrDiscussion(threadId: string, link: ThreadLink | undefined, retry: number) {
  const [result, set] = useState<{ ref: string; retry: number; discussion?: PrDiscussion; error?: string }>();
  const ref = link?.ref;
  const version = chipVersion(link);
  useEffect(() => {
    if (!ref) return;
    let live = true;
    window.nimis.prDiscussion(threadId, ref).then(
      (discussion) => live && set({ ref, retry, discussion }),
      // Keep what was read before, with the error above it.
      (e) => live && set((old) => ({ ref, retry, discussion: old?.ref === ref ? old.discussion : undefined, error: errorText(e) })),
    );
    return () => {
      live = false;
    };
  }, [threadId, ref, version, retry]);
  return ref && result?.ref === ref ? result : undefined;
}

/** Which draft the panel's checkboxes are for: its thread and PR. */
export const PrDraftKey = createContext("");

function usePrDraft() {
  const key = useContext(PrDraftKey);
  const get = () => prDraft(key);
  return { key, ...useSyncExternalStore(subscribePrDrafts, get, get) };
}

function SelectBox({ id, label }: { id: string; label: string }) {
  const { key, selected, busy } = usePrDraft();
  return (
    <label className="flex shrink-0 items-center gap-1 text-muted-foreground">
      <input type="checkbox" aria-label={label} disabled={busy} checked={selected.has(id)} onChange={(e) => pick(key, [id], e.target.checked)} /> Select
    </label>
  );
}

function OnGitHub({ url, label }: { url: string | null; label: string }) {
  if (!url) return null;
  return (
    <a href={url} target="_blank" rel="noreferrer" aria-label={label} title={label} className="shrink-0 text-muted-foreground hover:text-foreground">
      <ExternalLink className="size-3.5" />
    </a>
  );
}

const authorOf = (c: PrComment) => c.author ?? "Deleted account";

function Comment({ comment, says }: { comment: PrComment; says?: string }) {
  return (
    <div className="min-w-0">
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <span className="min-w-0 truncate">
          <strong className="font-medium text-foreground">{authorOf(comment)}</strong>
          {says && ` ${says}`} · <time title={timeOnDay(comment.createdAt)}>{timeAgoPhrase(comment.createdAt)}</time>
        </span>
        <OnGitHub url={comment.url} label="Open comment on GitHub" />
      </p>
      {comment.hidden ? (
        <details>
          <summary className="cursor-pointer text-muted-foreground">Hidden on GitHub ({comment.hidden})</summary>
          <OutsideMarkdown>{comment.body}</OutsideMarkdown>
        </details>
      ) : (
        comment.body && <OutsideMarkdown>{comment.body}</OutsideMarkdown>
      )}
    </div>
  );
}

const firstLine = (text: string) => text.trim().split("\n")[0].slice(0, 200);

/** What a review thread is under: its line, its file (where it says which line, and shows that code), or neither. */
type Under = "line" | "file" | "neither";

export function Threads({ threads, under }: { threads: PrThread[]; under: Under }) {
  return threads.map((t) => <ThreadCard key={t.id} thread={t} under={under} />);
}

function ThreadCard({ thread, under }: { thread: PrThread; under: Under }) {
  const beside = under === "line";
  const [open, setOpen] = useState(!thread.resolved);
  // Resolving it on GitHub folds it here too.
  useEffect(() => setOpen(!thread.resolved), [thread.resolved]);
  const place = threadPlace(thread);
  const lines = threadLines(thread);
  const at = lines && `${lines.includes("-") ? "Lines" : "Line"} ${lines}`;
  const [first] = thread.comments;
  const states = [thread.resolved && "Resolved", thread.outdated && "Outdated"].filter(Boolean).join(" · ");
  const about = [// Right under its line, so only what that doesn't show.
    beside && (thread.side === "old" || lines.includes("-")) && at, count(thread.comments.length, "comment")].filter(Boolean).join(" · ");
  return (
    <section aria-label={`Review comment on ${place}`} className="m-2 min-w-0 rounded-md border bg-background font-sans text-xs leading-normal whitespace-normal">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} />
          <MessageSquare className={cn("size-3.5 shrink-0", thread.resolved ? "text-muted-foreground" : "text-info")} />
          {states && <span className="shrink-0 text-muted-foreground">{states}</span>}
          {under === "file" && <span className="shrink-0">{thread.wholeFile ? "Whole file" : at}</span>}
          {under === "neither" && <span className="min-w-0 truncate font-mono">{place}</span>}
          {open && <span className="shrink-0 text-muted-foreground">{about}</span>}
          {!open && <span className="min-w-0 flex-1 truncate text-muted-foreground">{authorOf(first)}: {first.hidden ? `Hidden on GitHub (${first.hidden})` : firstLine(first.body)}</span>}
        </button>
        <SelectBox id={thread.id} label={`Select the comment on ${place}`} />
      </div>
      {open && (
        <div className="space-y-3 border-t p-2">
          {!beside && !thread.wholeFile && thread.hunk && (
            <pre className="overflow-x-auto rounded bg-muted p-2 font-mono">{thread.hunk.split("\n").slice(-4).join("\n")}</pre>
          )}
          {thread.comments.map((c) => (
            <Comment key={c.id} comment={c} />
          ))}
        </div>
      )}
    </section>
  );
}

const CHECK_ICON: Record<PrCheck["state"], { icon: LucideIcon; className: string }> = {
  failed: { icon: CircleX, className: "text-destructive" },
  running: { icon: CircleDashed, className: "text-warning" },
  waiting: { icon: CircleDashed, className: "text-muted-foreground" },
  passed: { icon: CircleCheck, className: "text-success" },
  skipped: { icon: CircleMinus, className: "text-muted-foreground" },
};

function LogText({ text }: { text: string }) {
  // Opens at the last error, which is usually what's wanted.
  const [error, setError] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const box = error?.closest("pre");
    if (error && box) box.scrollTop = error.offsetTop - box.clientHeight / 2;
  }, [error]);
  const parts = text.split(LOG_ERROR_LINES);
  return (
    <pre tabIndex={0} aria-label="Log" className="relative max-h-80 overflow-auto rounded bg-muted p-2 font-mono text-[11px] leading-4 whitespace-pre-wrap [overflow-wrap:anywhere]">
      {parts.map((part, i) => (i % 2 ? <span key={i} ref={i === parts.length - 2 ? setError : undefined} className="text-destructive">{part}</span> : part))}
    </pre>
  );
}

/** What an opened check says, read when it's opened and whenever the PR is read again. */
function CheckDetail({ check, threadId, prRef }: { check: PrCheck; threadId: string; prRef: string }) {
  const [log, setLog] = useState<CheckLog>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!check.detail) return;
    let live = true;
    setError("");
    window.nimis.prCheckLog(threadId, prRef, check.id).then(
      (l) => live && setLog(l),
      (e) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [check, threadId, prRef]);
  return (
    <div className="space-y-1 pb-2 pl-5">
      {/* A report starts with its summary. */}
      {check.summary && log?.kind !== "output" && <p className="wrap-anywhere text-muted-foreground">{check.summary}</p>}
      {error ? <p role="alert" className="text-destructive">{error}</p>
        : !check.detail ? null
        : !log ? <p className="flex items-center gap-1.5 text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Loading…</p>
        : !log.text ? <p className="text-muted-foreground">Nothing was reported.</p>
        : log.kind === "output" ? <OutsideMarkdown>{log.text}</OutsideMarkdown>
        : <LogText text={log.text} />}
      {log?.cut && <p className="text-muted-foreground">This is only part of a long log. Open the check in the browser for all of it.</p>}
    </div>
  );
}

function CheckRow({ check, threadId, prRef }: { check: PrCheck; threadId: string; prRef: string }) {
  const [open, setOpen] = useState(false);
  const { icon: Icon, className } = CHECK_ICON[check.state];
  const detail = check.detail || check.summary;
  const name = (
    <>
      {detail && <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} />}
      <Icon role="img" aria-label={check.state} className={cn("size-3.5 shrink-0", !detail && "ml-5", className)} />
      <span className="min-w-0 truncate">{check.name}</span>
      <span className="min-w-0 truncate text-muted-foreground">{[check.source, check.ms !== null && duration(check.ms)].filter(Boolean).join(" · ")}</span>
    </>
  );
  return (
    <li>
      <div className="flex items-center gap-2 py-1">
        {detail ? (
          <button className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>{name}</button>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5">{name}</span>
        )}
        <OnGitHub url={check.url} label={`Open ${check.name} in the browser`} />
        {check.state === "failed" && <SelectBox id={checkKey(check.id)} label={`Select the check ${check.name}`} />}
      </div>
      {open && detail && <CheckDetail check={check} threadId={threadId} prRef={prRef} />}
    </li>
  );
}

/** The checks that want a look, with the rest behind a button so a long list doesn't push the files away. */
function Checks({ checks, link }: { checks: PrCheck[]; link: ThreadLink }) {
  const [all, showAll] = useState(false);
  const first = checks.filter((c) => c.state !== "passed" && c.state !== "skipped");
  const shown = all || !first.length ? checks : first;
  return (
    <>
      <ul>
        {shown.map((c) => (
          <CheckRow key={c.id} check={c} threadId={link.threadId} prRef={link.ref} />
        ))}
      </ul>
      {shown.length < checks.length && (
        <button className="py-1 pl-5 text-muted-foreground hover:underline" onClick={() => showAll(true)}>
          Show {checksLabel(checks.filter((c) => !first.includes(c)))}
        </button>
      )}
    </>
  );
}

const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms));

function Fold({ title, detail, start, children }: { title: string; detail: string; start: boolean; children: ReactNode }) {
  const [picked, pick] = useState<boolean>();
  const open = picked ?? start;
  return (
    <div className="border-t">
      <button className="flex w-full items-center gap-1.5 px-3 py-2 text-left" aria-expanded={open} onClick={() => pick(!open)}>
        <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} />
        <span className="font-medium">{title}</span>
        <span className="min-w-0 truncate text-muted-foreground">{detail}</span>
      </button>
      {open && <div className="px-3 pb-2">{children}</div>}
    </div>
  );
}

const VERDICT: Record<NonNullable<PrRemark["review"]>, string> = { approved: "approved", "changes-requested": "requested changes", commented: "reviewed", dismissed: "left a review, since dismissed" };

/** The PR above its files: its state, checks, conversation, and review comments that have no file here. */
export function PrOverview({ link, result, stray, actions }: { link: ThreadLink; result: ReturnType<typeof usePrDiscussion>; stray: PrThread[]; actions?: ReactNode }) {
  const { key, busy } = usePrDraft();
  const pr = result?.discussion;
  if (!pr) {
    return result?.error ? <p role="alert" className="border-b p-3 wrap-anywhere text-destructive">Couldn’t load the PR’s comments and checks: {result.error}</p>
      : <p className="flex items-center gap-1.5 border-b p-3 text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Loading comments and checks…</p>;
  }
  const unresolved = pr.threads.filter((t) => !t.resolved);
  const status = [
    pr.state[0].toUpperCase() + pr.state.slice(1),
    pr.review && REVIEW_LABEL[pr.review],
    pr.threads.length > 0 && (unresolved.length ? `${unresolved.length} unresolved of ${pr.threads.length} review ${plural(pr.threads.length, "comment")}` : "All review comments resolved"),
  ].filter(Boolean).join(" · ");
  return (
    <section aria-label="Pull request" className="border-b">
      <div className="flex items-start gap-2 p-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium wrap-anywhere">{pr.title}</h3>
          <p className="text-muted-foreground">{status}</p>
        </div>
        {unresolved.length > 0 && (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => pick(key, unresolved.map((t) => t.id), true)}>
            Select unresolved
          </Button>
        )}
        <OnGitHub url={link.url} label="Open PR on GitHub" />
      </div>
      {actions}
      {result.error && <p role="alert" className="px-3 pb-2 wrap-anywhere text-destructive">Couldn’t refresh comments and checks: {result.error}</p>}
      {pr.warning && <p className="px-3 pb-2 wrap-anywhere text-warning">{pr.warning}</p>}
      {pr.checks.length > 0 && (
        <Fold title="Checks" detail={checksLabel(pr.checks)} start={pr.checks.some((c) => c.state === "failed")}>
          <Checks checks={pr.checks} link={link} />
        </Fold>
      )}
      {pr.remarks.length > 0 && (
        <Fold title="Conversation" detail={String(pr.remarks.length)} start={false}>
          <ul className="space-y-3">
            {pr.remarks.map((r) => (
              <li key={r.id} className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <Comment comment={r} says={r.review && VERDICT[r.review]} />
                </div>
                {r.body && <SelectBox id={r.id} label={`Select the comment by ${r.author ?? "a deleted account"}`} />}
              </li>
            ))}
          </ul>
        </Fold>
      )}
      {stray.length > 0 && (
        <Fold title="Comments on other files" detail={`${stray.length} · not in this diff`} start={stray.some((t) => !t.resolved)}>
          <Threads threads={stray} under="neither" />
        </Fold>
      )}
    </section>
  );
}

/** How many review threads a file has, for its header: the unresolved ones, or all in grey once they're resolved. */
export function ThreadCount({ threads }: { threads: PrThread[] }) {
  if (!threads.length) return null;
  const unresolved = threads.filter((t) => !t.resolved).length;
  const label = unresolved ? `${unresolved} unresolved ${plural(unresolved, "comment")}` : `${threads.length} resolved`;
  return (
    <span role="img" aria-label={label} title={label} className={cn("flex shrink-0 items-center gap-0.5 tabular-nums", unresolved ? "text-info" : "text-muted-foreground")}>
      <MessageSquare className="size-3" />
      {unresolved || threads.length}
    </span>
  );
}

/** Sends what's selected to the thread, with the user's own words in front. */
export function SendFeedback({ threadId, prRef, discussion }: { threadId: string; prRef: string; discussion: PrDiscussion }) {
  const { key, selected, note, busy } = usePrDraft();
  const feedback = selectedFeedback(discussion, selected);
  const label = feedbackLabel(feedback);
  if (!label) return null;
  async function send() {
    try {
      await sendPrDraft(key, async (note) => window.nimis.sendMessage(threadId, await feedbackMessage(prRef, feedback, note, (check) => window.nimis.prCheckLog(threadId, prRef, check))));
      toast.success("Sent to the thread");
    } catch (e) {
      showError(e);
    }
  }
  return (
    <div className="border-b bg-muted px-2 py-2">
      <textarea
        aria-label="Instructions to send with it"
        className="w-full rounded border bg-background p-2"
        rows={2}
        placeholder="Look into this feedback and fix what’s valid."
        disabled={busy}
        value={note}
        onChange={(e) => updatePrDraft(key, { note: e.target.value })}
      />
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{label} selected</span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => pick(key, selected, false)}>
          Clear
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void send()}>
          Send to thread
        </Button>
      </div>
    </div>
  );
}

/** Where a linked desktop's thread would show this. */
export function PairedPrNotice({ links, machine }: { links: ThreadLink[]; machine: string }) {
  const prs = links.filter((l) => l.kind === "github-pr");
  if (!prs.length) return null;
  return (
    <p className="mb-3 flex flex-wrap items-center gap-x-2 rounded-md border p-2 text-muted-foreground">
      <FileText className="size-3.5 shrink-0" />
      PR comments and check logs, reviewing and merging aren’t available here for a thread on {machine}. Open this thread there, or the PR on GitHub:
      {prs.map((l) => (
        <a key={l.id} href={l.url ?? undefined} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
          {l.ref}
        </a>
      ))}
    </p>
  );
}
