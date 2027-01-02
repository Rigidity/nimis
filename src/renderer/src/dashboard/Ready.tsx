import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { QuestionItem } from "@shared/dashboard";
import { desktopName } from "@shared/desktop";
import { machineOf } from "../pairedApi";
import { LinkedRow } from "./LinkedPrs";
import { Button } from "@/components/ui/button";
import { reviewTarget } from "@shared/dashboardReview";
import type { CardActions } from "../QuestionCard";
import { SavedQuestion } from "./Questions";
import { PrDescription } from "./Description";
import { questionOpen, shipAction } from "./Ship";
import { Reply } from "./Reply";
import { CircleAlert, CircleCheck, CirclePause, GitPullRequest, Layers } from "lucide-react";
import { mergeRepo } from "@shared/readyMerges";
import type { Thread } from "@shared/types";
import { CHECKS_LABEL, REVIEW_LABEL } from "@shared/links";
import { prIdentity } from "@shared/workDecision";
import { shortRef } from "../linkView";
import { timeAgoPhrase } from "../time";
import { explained } from "./Failure";
import { hasNewReport, prList, HAS_QUESTION, type LinkedGroup, type LinkedPr, type NameOf, type ReadyItem, type ReviewGroup, type ReviewPr, shorten, stillOpen, stoppedAt, type StuckThread } from "./model";
import { stackTitle, type Outcome } from "./notes";
import { OutcomeRow } from "./Outcomes";
import { dotted, Fold, Items, Problem, Row, Section } from "./parts";
import { useConflicts } from "./ReadyMerges";
import { NoteLines, putAway, ReadyNote } from "./ReadyNote";
import { Report, type ReportContext } from "./Report";

/**
 * Ready to look at: PRs an agent marked ready, finished work that hasn't been read, and results agents shared.
 * Then Stuck: work left that nobody is doing. Then stacks that aren't ready yet.
 */
export function Ready({ actions, questions = [], reviews, paired = false, onPeer, items, held = [], stuck, outcomes, threads, nameOf, reading, setReading, context }: {
  actions?: CardActions;
  questions?: readonly QuestionItem[];
  reviews: readonly (ReviewGroup | LinkedGroup)[];
  paired?: boolean;
  onPeer?: (trust: string, id: string) => void;
  items: readonly ReadyItem[];
  held?: readonly ReviewGroup[];
  stuck: readonly (ReviewGroup | StuckThread)[];
  outcomes: readonly Outcome[];
  threads: readonly Thread[];
  nameOf: NameOf;
  /** The item that's open, or a stack with none of its PRs open. */
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}) {
  // The background comparison covers PRs targeting the same base, so only stack roots take part.
  const conflictsOf = useConflicts(items.flatMap(i => i.kind === "pr" && !i.basedOn && mergeRepo(i.link) ? [i.link] : []));
  const groups = [...reviews, ...held, ...stuck.filter((s): s is ReviewGroup => !("kind" in s))];
  const opened = groups.find(g => (g.prs.length > 1 && g.id === reading) || g.prs.some(p => p.id === reading));
  const last = useRef<{ reading: string; group: ReviewGroup | LinkedGroup }>(undefined);
  useLayoutEffect(() => {
    // A review may move sections or disappear while its thread works. Don't open a
    // newly attached report just because the same PR was open before the refresh.
    const previous = last.current;
    last.current = reading && opened ? { reading, group: opened } : undefined;
    if (!previous || previous.reading !== reading) return;
    if (!opened) setReading(stillOpen(groups, previous.group) ?? null);
    else if (hasNewReport(opened, previous.group)) setReading(null);
  });
  type Entry = ReviewGroup | LinkedGroup | StuckThread | Extract<ReadyItem, { kind: "report" }> | { kind: "outcome"; id: string; outcome: Outcome };
  type ReviewEntry = ReviewGroup | LinkedGroup | Extract<ReadyItem, { kind: "report" }>;
  const age = (e: ReviewEntry) => "since" in e ? e.since : e.prs[0].since;
  const holds = (e: ReviewEntry) => "since" in e ? 0 : e.prs[0].holdsUp;
  const entries: Entry[] = [
    ...[...reviews, ...items.filter(i => i.kind === "report")].sort((a, b) => holds(b) - holds(a) || age(a) - age(b)),
    ...outcomes.map(outcome => ({ kind: "outcome" as const, id: `outcome:${outcome.id}`, outcome })),
  ];
  const show = (item: ReviewPr | Extract<ReadyItem, { kind: "report" }>, action?: ReactNode, stack: (LinkedPr | ReviewPr)[] = [], stackId: string | null = null) => (
    <ReadyRow paired={paired} action={action} key={item.id} stack={stack} item={item} project={nameOf(item.thread.projectId)} open={reading === item.id} onToggle={() => setReading(reading !== item.id ? item.id : stackId)} context={context} />
  );
  const prsOf = (entry: Entry) => "prs" in entry && Array.isArray(entry.prs) ? entry.prs : [];
  const entry = (group: Entry) => {
    if ("kind" in group) {
      if (group.kind === "linked") {
        const { id, prs } = group;
        const member = (p: typeof prs[number]) => p.kind === "pr" ? show(p, null, prs, id)
          : <LinkedRow key={p.peer.trustId + p.id} item={p} open={reading === p.id} onThread={onPeer}
            onToggle={() => setReading(reading !== p.id ? p.id : prs.length === 1 ? null : id)} />;
        if (prs.length === 1) return member(prs[0]);
        const open = reading === id || prs.some(p => p.id === reading);
        const title = stackTitle(prs.map(p => p.kind === "pr" ? p.note : p.row.note && { body: p.row.note }));
        const computers = new Set(prs.map(p => p.kind === "pr" ? machineOf(p.thread.id) ?? "This computer" : desktopName(p.peer)));
        const issues = prs.filter(p => p.kind === "pr" && p.blocker).length;
        return <Fold key={id} id={id} icon={<Layers className="text-info" />} title={title ?? "Stack"} count={`${title ? "stack " : ""}of ${prs.length}`}
          open={open} onToggle={() => setReading(open ? null : id)}
          summary={dotted(issues > 0 && <Problem>{issues} blocked</Problem>, ...stackDetail(prs), prs.map(p => p.kind === "pr" ? p.link.ref : p.row.ref).join(", "), ...computers)}>
          <p className="px-3 py-2 text-xs text-muted-foreground">Each reply goes to the worker for the selected PR only.</p>
          {prs.map(member)}
        </Fold>;
      }
      if (group.kind === "report") return show(group);
      if (group.kind === "thread" && group.question && actions) return <SavedQuestion key={group.id} item={group.question} open={reading === group.id} onToggle={() => setReading(reading === group.id ? null : group.id)} actions={actions} />;
      if (group.kind === "thread") return <StuckRow key={group.id} item={group} project={nameOf(group.thread.projectId)} open={reading === group.id} onToggle={() => setReading(reading === group.id ? null : group.id)} context={context} />;
      const { id, outcome } = group;
      return <OutcomeRow key={id} item={outcome} project={outcome.projectId ? nameOf(outcome.projectId) : outcome.projectName} thread={threads.find(t => t.id === outcome.threadId)} open={reading === id} onToggle={() => setReading(reading === id ? null : id)} context={context} />;
    }
    const { prs, id } = group;
    const first = prs[0];
    const viewing = prs.find(p => p.id === reading)?.link.ref;
    const conflicts = conflictsOf(first.link).map(l => shortRef(l.ref, context.repoOf(first.thread.projectId)));
    const action = shipAction(prs, questions, viewing, conflicts);
    if (prs.length === 1) return show(first, action);
    const issues = prs.filter(p => p.blocker);
    const title = group.title ?? stackTitle(prs.map(p => p.note));
    // Opening anything else closes it, as it does a row.
    const open = reading === id || prs.some(p => p.id === reading);
    // What someone can act on comes before what only waits. Open, each PR gives its own.
    const why = !open && (issues.find(p => p.stuck) ?? issues.find(p => p.needsWork) ?? issues[0]);
    const name = (p: ReviewPr) => shortRef(p.link.ref, context.repoOf(p.thread.projectId));
    // The agent of the PR whose reason is given, before any other's.
    const byReason = why ? [why, ...prs] : prs;
    const asks = byReason.find(p => p.doing === HAS_QUESTION);
    const onIt = byReason.find(p => p.doing && p.doing !== HAS_QUESTION);
    // Named unless it's the PR whose reason is given.
    const doing = (p: ReviewPr) => `${why === p ? "its" : `${name(p)}’s`} agent ${p.doing}`;
    const reason = why && <Problem>{name(why)} {why.blocker}{why.stuck && (onIt || asks) && ", nobody on it"}</Problem>;
    const question = asks ? doing(asks) : issues.length > 0 && questionOpen(prs, questions) && "question open";
    const agents = [question && <Problem>{question}</Problem>, onIt && doing(onIt)];
    // “Its” has to follow the PR it's about.
    if (onIt && onIt === why) agents.reverse();
    const report = !open && prs.map(p => p.report?.prs).find(Boolean);
    const summary = dotted(issues.length > 0 && issues.length < prs.length && <Problem>{issues.length} blocked · Ship waits for all PRs</Problem>,
      reason, report && <Problem>{report}</Problem>, ...agents,
      `${nameOf(first.thread.projectId)} ${paired ? prs.map(p=>p.link.ref+(p.thread.projectId===first.thread.projectId ? "" : " on "+(machineOf(p.thread.id) ?? "this computer"))).join(", ") : prList(prs, context.repoOf)}`, ...stackDetail(prs), !held.includes(group) && prAge(prs), prs.some(p => p.report?.unread) && "not read yet");
    return <Fold action={action} threadTitle={first.thread.title} key={id} id={id} icon={<Layers className={isReady(prs) ? "text-info" : "text-muted-foreground"} />} title={title ?? (group.rest ? "Rest of a stack" : "Stack")} count={group.rest ? `${title ? "rest of stack, " : ""}${prs.length} PRs` : `${title ? "stack " : ""}of ${prs.length}`}
      open={open} onToggle={() => setReading(open ? null : id)} summary={summary} onOpen={() => context.onOpen(first.thread.id)}>
      {prs.map(pr => show(pr, null, prs, id))}
      {prs.map((pr, i) => prs.findIndex(p => p.thread.id === pr.thread.id) === i &&
        <ReviewReport key={pr.thread.id} item={pr} context={context} refs={prs.map(p => prIdentity(p.link.ref)!)} />)}
      <div className="flex p-3">
        <Reply key={first.thread.id} thread={first.thread} viewing={viewing} placeholder={!issues.length && !first.basedOn ? "Ship the stack, or ask…" : isReady(prs) || prs.some(p => p.stuck) ? FIX : "Ask anything…"}
          target={{ stack: prs.map(p => reviewTarget(p.thread.id, p.link, p.afterEdit)) }} />
      </div>
    </Fold>;
  };
  const part = (id: string, title: string, entries: readonly Entry[]) => {
    if (!entries.length) return null;
    const { listed, rest } = shorten(entries);
    return (
      <Section title={title} count={entries.length}>
        <Items id={id} listed={listed} rest={rest} open={entries.find(e => prsOf(e).some(p => p.id === reading))?.id ?? reading}>{entry}</Items>
      </Section>
    );
  };
  return <>
    {part("ready", "Ready to look at", entries)}
    {part("stuck", "Stuck", stuck)}
    {part("held", "Not ready yet", held)}
  </>;
}

const FIX = "Say “fix it”, or ask anything…";
const isReady = (prs: readonly (ReviewPr | LinkedPr)[]) => prs.some(p => p.kind === "linked" || !p.blocker);

/** Since when it's been marked ready, or nobody has worked on it. Nothing for one that's only waiting. */
function prAge(prs: readonly ReviewPr[]): string {
  if (!isReady(prs)) return prs.some(p => p.stuck) ? `stopped ${timeAgoPhrase(stoppedAt(prs.map(p => p.thread)))}` : "";
  return `marked ready ${timeAgoPhrase(Math.max(...prs.flatMap(p => p.blocker || !p.note ? [] : p.note.updatedAt)))}`;
}

/** What's unusual about a PR, less what blocks it, which has its own line. Passed checks and an approval go without saying. */
export function prDetail({ link, basedOn, blocker }: ReviewPr): string {
  if (!link.pr) return "checking GitHub";
  const { checks, review, into } = link.pr;
  return [
    !checks ? "no checks" : checks !== "passing" && CHECKS_LABEL[checks].toLowerCase(),
    review && review !== "approved" && REVIEW_LABEL[review].toLowerCase(),
    !basedOn && !link.pr.target && into && `merges into ${into}`,
  ].filter(part => part && !blocker?.includes(part)).join(" · ");
}

/** What a closed stack says is unusual about its PRs' checks and reviews. */
export function stackDetail(prs: readonly (ReviewPr | LinkedPr)[]): string[] {
  const some = (n: number, all: string, one: string) => !n ? [] : [n === prs.length ? all : `${n} of ${prs.length} ${one}`];
  return [
    ...some(prs.filter(p => p.kind === "linked" ? p.row.noChecks : p.link.pr && !p.link.pr.checks).length, "no checks", "without checks"),
    ...some(prs.filter(p => p.kind === "linked" ? p.row.reviewRequired : p.link.pr?.review === "review-required").length, "review required", "need a review"),
  ];
}

/** A thread that failed, was stopped, or left PRs no agent marked ready. */
function StuckRow({ item: { thread, failed, unread, prTitle, prs, notes, actionProblem }, project, open, onToggle, context }: { item: StuckThread; project: string; open: boolean; onToggle: () => void; context: ReportContext }) {
  if (actionProblem) return (
    <Row icon={<CircleAlert className="text-warning" />} title={prTitle ?? thread.title}
      detail={dotted(project, prs, <Problem>{actionProblem}</Problem>)} note={failed && thread.error && (explained(thread.error) ?? thread.error)}
      onOpen={() => context.onOpen(thread.id)} />
  );
  return (
    <Row
      icon={failed ? <CircleAlert className="text-destructive" /> : <CirclePause className="text-warning" />}
      title={prTitle ?? thread.title}
      detail={<>{project}{prTitle && prTitle !== thread.title && ` · ${thread.title}`} · {failed ? "stopped by an error" : prs ? "stopped" : "stopped before it finished"} {timeAgoPhrase(stoppedAt([thread]))}{unread && ", not read yet"}{prs && <span className="block"><Problem>{prs}</Problem></span>}</>}
      note={!open && failed && thread.error && (explained(thread.error) ?? thread.error)}
      open={open}
      onToggle={onToggle}
      onOpen={() => context.onOpen(thread.id)}
    >
      {notes.map(note => <ReadyNote key={note.id} note={note} pr={shortRef(note.pr!, context.repoOf(thread.projectId))} />)}
      <Report thread={thread} context={context} canReply placeholder={failed ? "Say “retry”, or what to do instead…" : "Say “continue”, or what to do instead…"} />
    </Row>
  );
}

/** `stack` is all of the stack it's listed in, if any. */
function ReadyRow({ paired, item, stack, project, open, onToggle, context, action }: { paired: boolean; action?: ReactNode; item: Extract<ReadyItem, { kind: "report" }> | ReviewPr; stack: (LinkedPr | ReviewPr)[]; project: string; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { thread } = item;
  if (item.kind === "report") {
    return (
      <Row
        icon={<CircleCheck className="text-muted-foreground" />}
        title={item.prTitle ?? thread.title}
        detail={`${project}${item.prTitle && item.prTitle !== thread.title ? ` · ${thread.title}` : ""} · finished ${timeAgoPhrase(item.since)}${item.unread ? ", not read yet" : ""}${item.prs && ` · ${item.prs}`}`}
        note={open ? undefined : thread.headline?.text}
        open={open}
        onToggle={onToggle}
        onOpen={() => context.onOpen(thread.id)}
      >
        <Report thread={thread} context={context} canReply />
      </Row>
    );
  }
  const { link, basedOn } = item;
  const repo = context.repoOf(thread.projectId);
  const ref = shortRef(link.ref, repo);
  const title = link.title ?? thread.title;
  const branch = link.pr?.target;
  const compact = !open && action && !link.pr?.into;
  // Its place already says what merges first.
  const above = stack[stack.indexOf(item) - 1];
  const afterAbove = !!basedOn && above?.id === `pr:${basedOn}`;
  const after = basedOn && !afterAbove && shortRef(basedOn, repo);
  const detail = prDetail(item);
  const age = (!item.blocker || !stack.length || !isReady(stack)) && prAge([item]);
  return (
    <Row
      action={action}
      threadTitle={thread.title}
      icon={<GitPullRequest className={item.blocker ? "text-muted-foreground" : "text-success"} />}
      title={title}
      detail={<>
        <span className="block">
          {paired && !thread.id.startsWith("paired/") && "This computer · "}{project} {paired ? link.ref : ref}
          {branch && <span className={compact ? "@max-md/ready:hidden" : undefined}> · <span className="font-mono"><bdi>{branch.branch}</bdi>{!afterAbove && <> → <bdi>{branch.base}</bdi></>}</span></span>}
          {detail && ` · ${detail}`}{item.doing && ` · its agent ${item.doing}`}{age && ` · ${age}`}
          {item.report?.unread && " · not read yet"}
        </span>
        {item.report?.prs && <span className="block">{item.report.prs}</span>}
        {after && !item.blocker?.includes(after) && <span className="block text-info">Merge after {after}</span>}
        {item.blocker && <span className="block"><Problem>{item.blocker[0].toUpperCase() + item.blocker.slice(1)}</Problem></span>}
      </>}
      open={open}
      onToggle={onToggle}
      onOpen={() => context.onOpen(thread.id)}
      web={{ url: `https://github.com/${link.ref.replace("#", "/pull/")}`, label: `View ${ref} on GitHub` }}
    >
      <Review item={item} member={stack.some(p => p.kind === "linked")} inStack={stack.length > 1} context={context} />
      {paired && item.note && !item.blocker && <Button size="sm" variant="ghost" onClick={() => void putAway(item.note!.id, `Removed ${ref} from dashboards.`, item.note!.revision)}>Take off this list</Button>}
    </Row>
  );
}

function ReviewReport({ item: { thread, report }, context, refs }: { item: ReviewPr; context: ReportContext; refs: string[] }) {
  if (report === null) return null;
  return <>
    {report?.notes.map(note => <ReadyNote key={note.id} note={note} pr={shortRef(note.pr!, context.repoOf(thread.projectId))} />)}
    <Report thread={thread} context={context} review={report ? "full" : refs} />
  </>;
}

/** An open PR's description, and what can be done about it. In a stack, replies and answers are under the whole stack. */
function Review({ item, member, inStack, context }: { item: ReviewPr; member: boolean; inStack: boolean; context: ReportContext }) {
  const { thread, link, note } = item;
  const target = reviewTarget(thread.id, link, item.afterEdit);
  return <>
    <PrDescription key={JSON.stringify(target)} target={target} auto={context.loadRemoteImages} empty={note && !note.body.notReady && <NoteLines note={note} />} />
    {(!inStack || member) && <>
      <ReviewReport key={thread.id} item={item} context={context} refs={[target.ref]} />
      <div className="flex p-3"><Reply key={thread.id} member={member} target={target} thread={thread} placeholder={item.stuck ? FIX : item.blocker || item.basedOn ? "Ask anything…" : "Ship it, or ask anything…"} /></div>
    </>}
  </>;
}
