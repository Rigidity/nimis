import { useContext, useEffect, useRef, useState } from "react";
import { ChevronLeft, CircleCheck, CircleDot, ExternalLink, MessageSquare, RefreshCw } from "lucide-react";
import { ALL_OPEN, type Issue, type IssuePage, type IssueSummary } from "@shared/issues";
import { issueUrl } from "@shared/links";
import type { Project, Thread } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { errorText } from "./errors";
import { TaskList } from "./TaskList";
import { ThreadChip, ThreadNavContext } from "./ThreadRefs";
import { timeAgoPhrase } from "./time";

/** How long typing pauses before GitHub is searched, since each search uses its rate limit. */
const SEARCH_DELAY_MS = 500;

/**
 * The threads on this computer linked to an issue, open ones first. Links made before the repository
 * was renamed still have its old name, the one the project's remote gives.
 */
export function issueThreads(threads: readonly Thread[], issue: Pick<IssueSummary, "ref" | "number">, oldRepo: string | null): Thread[] {
  const refs = new Set([issue.ref, `${oldRepo}#${issue.number}`].map(ref => ref.toLowerCase()));
  return threads.filter(t => !t.assistant && t.links.some(l => l.kind === "github-issue" && refs.has(l.ref.toLowerCase())))
    .sort((a, b) => Number(a.settledAt !== null) - Number(b.settledAt !== null));
}

export function ProjectIssues({ project, start }: { project: Project; start: (issue: Issue) => void }) {
  const [filter, setFilter] = useState(ALL_OPEN);
  const [text, setText] = useState("");
  const [unstarted, setUnstarted] = useState(false);
  const [page, setPage] = useState<IssuePage>();
  const [selected, select] = useState<number>();
  const [busy, setBusy] = useState(false);
  /** What went wrong, and what to ask again. */
  const [failed, setFailed] = useState<{ text: string; how: { refresh?: boolean; after?: string } }>();
  const { threads } = useContext(ThreadNavContext);
  // Only the latest question's answer is shown.
  const asked = useRef(0);

  async function load(how: { refresh?: boolean; after?: string } = {}) {
    const ask = ++asked.current;
    setBusy(true);
    setFailed(undefined);
    try {
      const next = await window.nimis.projectIssues(project.id, filter, how);
      if (ask !== asked.current) return;
      setPage(was => how.after && was ? { ...next, issues: [...was.issues, ...next.issues.filter(i => !was.issues.some(w => w.number === i.number))] } : next);
    } catch (err) {
      if (ask === asked.current) setFailed({ text: errorText(err), how });
    } finally {
      if (ask === asked.current) setBusy(false);
    }
  }
  useEffect(() => {
    setPage(undefined);
    void load();
    return () => { asked.current++; };
  }, [project.id, filter]);
  useEffect(() => {
    if (text === filter.text) return;
    const timer = setTimeout(() => setFilter(f => ({ ...f, text })), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, filter.text]);

  // Going back to the list gives the focus back to the issue that was open.
  const opened = useRef<number>(undefined);
  useEffect(() => {
    if (selected === undefined && opened.current !== undefined) document.getElementById(`issue-${opened.current}`)?.focus();
    opened.current = selected;
  }, [selected]);

  if (selected !== undefined) return <IssueDetail key={selected} project={project} number={selected} back={() => select(undefined)} start={start} />;
  const rows = page?.issues.map(issue => ({ issue, on: issueThreads(threads, issue, project.githubRepo) })).filter(row => !unstarted || !row.on.length);
  const failure = failed && <Failure text={failed.text} retry={() => load(failed.how)} />;
  const narrowed = !!filter.text.trim() || filter.mine || unstarted;
  return <>
    <div className="flex flex-wrap items-center gap-1">
      {(["open", "closed"] as const).map(state =>
        <Button key={state} size="sm" className="capitalize" aria-pressed={filter.state === state} variant={filter.state === state ? "secondary" : "ghost"}
          onClick={() => setFilter(f => ({ ...f, state }))}>{state}</Button>)}
      <Button size="sm" aria-pressed={filter.mine} variant={filter.mine ? "secondary" : "ghost"} onClick={() => setFilter(f => ({ ...f, mine: !f.mine }))}>Assigned to me</Button>
      <Button size="sm" aria-pressed={unstarted} variant={unstarted ? "secondary" : "ghost"} onClick={() => setUnstarted(on => !on)}>No thread yet</Button>
      <Button size="icon-sm" variant="ghost" className="ml-auto" aria-label="Refresh issues" disabled={busy} onClick={() => load({ refresh: true })}><RefreshCw className={busy ? "animate-spin" : undefined} /></Button>
    </div>
    {failed && !failed.how.after && failure}
    {page?.enabled === false ? <p>Issues are turned off in {page.repo} on GitHub.</p> :
      <TaskList search={{ value: text, onChange: setText, label: "Search issues", placeholder: "Search by text, #number or label:bug", maxLength: 120 }}
        rows={failed && !page ? [] : rows}
        empty={failed && !page ? "No issues loaded." : unstarted && page?.next ? "Every issue loaded so far has a thread." : narrowed ? "No matching issues." : `No ${filter.state} issues.`}
        footer={page && <>
          <span>{unstarted ? `${rows!.length} without a thread · ` : ""}{page.issues.length}{page.total > page.issues.length ? ` of ${page.total}` : ""} {page.total === 1 ? "issue" : "issues"} · Checked {timeAgoPhrase(page.checkedAt)}</span>
          {page.next && <Button size="xs" variant="outline" className="ml-auto" disabled={busy} onClick={() => load({ after: page.next! })}>Load more</Button>}
        </>}>
        {({ issue, on }) => <div key={issue.number} className="hover:bg-muted">
          <button id={`issue-${issue.number}`} className="w-full p-4 text-left" onClick={() => select(issue.number)}><IssueLine issue={issue} /></button>
          {!!on.length && <Threads threads={on} className="px-4 pb-4 pl-10.5" />}
        </div>}
      </TaskList>}
    {/* By the button that asked for more, with the pages so far kept. */}
    {failed?.how.after && failure}
  </>;
}

function Failure({ text, retry }: { text: string; retry: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
    <p className="min-w-0 wrap-anywhere">{text}</p>
    <Button size="sm" variant="outline" className="text-foreground" onClick={retry}>Try again</Button>
  </div>;
}

function IssueDetail({ project, number, back, start }: { project: Project; number: number; back: () => void; start: (issue: Issue) => void }) {
  const [issue, setIssue] = useState<Issue>();
  const [error, setError] = useState("");
  const [tries, retry] = useState(0);
  const { threads } = useContext(ThreadNavContext);
  useEffect(() => {
    let active = true;
    setError("");
    window.nimis.projectIssue(project.id, number).then(i => { if (active) setIssue(i); }, err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [project.id, number, tries]);
  const on = issue ? issueThreads(threads, issue, project.githubRepo) : [];
  return <>
    <div className="flex items-center justify-between gap-2">
      <Button autoFocus size="sm" variant="ghost" onClick={back}><ChevronLeft />Back to list</Button>
      {issue && <Button size="sm" variant="ghost" asChild>
        <a href={issueUrl(issue.ref)} target="_blank" rel="noreferrer"><ExternalLink />Open on GitHub</a>
      </Button>}
    </div>
    {error ? <Failure text={error} retry={() => retry(n => n + 1)} /> : !issue ? <p role="status">Loading…</p> : <Card className="gap-4 p-4">
      <IssueLine issue={issue} />
      {/* As written, not rendered: what a thread would be sent, with nothing hidden and no images loaded. */}
      <p className="max-h-[50vh] overflow-auto whitespace-pre-wrap wrap-anywhere">{issue.body.trim() || <span className="text-muted-foreground">No description.</span>}</p>
      <div className="space-y-2 border-t pt-3">
        <Button size="sm" variant={on.length ? "outline" : "default"} onClick={() => start(issue)}>New thread for #{issue.number}</Button>
        <p className="text-xs text-muted-foreground">Opens a draft with this text for you to edit. Nothing starts until you send it.</p>
        {!!on.length && <Threads threads={on} />}
      </div>
    </Card>}
  </>;
}

function IssueLine({ issue }: { issue: IssueSummary }) {
  const Icon = issue.state === "open" ? CircleDot : CircleCheck;
  return <div className="flex gap-2.5 wrap-anywhere">
    <Icon role="img" aria-label={issue.state === "open" ? "Open" : "Closed"} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
    <div className="min-w-0 flex-1 space-y-1">
      <div className="font-medium">{issue.title}</div>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        <span>#{issue.number}{issue.author && ` · ${issue.author}`} · Updated {timeAgoPhrase(issue.updatedAt)}{!!issue.assignees.length && ` · Assigned to ${issue.assignees.join(", ")}`}</span>
        {issue.comments > 0 && <span className="inline-flex items-center gap-0.5" title={issue.comments === 1 ? "1 comment" : `${issue.comments} comments`}><MessageSquare className="size-3" />{issue.comments}</span>}
        {issue.labels.map(label => <Badge key={label} variant="outline" className="font-normal">{label}</Badge>)}
      </div>
    </div>
  </div>;
}

function Threads({ threads, className = "" }: { threads: Thread[]; className?: string }) {
  return <div className={`flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground ${className}`}>
    {threads.length === 1 ? "Thread" : "Threads"}
    {threads.map(t => <span key={t.id} className="inline-flex max-w-full min-w-0 items-center gap-1"><ThreadChip threadId={t.id} />{t.settledAt !== null && "settled"}</span>)}
  </div>;
}
