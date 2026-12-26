import { CircleCheck, CirclePause, GitPullRequest, Layers } from "lucide-react";
import type { Thread } from "@shared/types";
import { CHECKS_LABEL, REVIEW_LABEL } from "@shared/links";
import { prIdentity } from "@shared/workDecision";
import { Button } from "@/components/ui/button";
import { count } from "../activity";
import { shortRef } from "../linkView";
import { timeAgoPhrase } from "../time";
import { arrange, type NameOf, type ReadyItem } from "./model";
import { noteLine, type Outcome } from "./notes";
import { Outcomes } from "./Outcomes";
import { Card, Groups, Row, Section } from "./parts";
import { LinkedPrs, type LinkedPr } from "./LinkedPrs";
import { ReadyNote } from "./ReadyNote";
import { Report, type ReportContext } from "./Report";

/** Ready to look at: PRs an agent marked ready, finished work that hasn't been read, and results agents shared. */
export function Ready({ items, paired, linked = [], onThread, outcomes, threads, nameOf, reading, setReading, context }: {
  items: readonly ReadyItem[];
  paired?: boolean;
  linked?: LinkedPr[];
  onThread?: (trust: string, id: string) => void;
  outcomes: readonly Outcome[];
  threads: readonly Thread[];
  nameOf: NameOf;
  /** The item whose report is open. */
  reading: string | null;
  setReading: (id: string | null) => void;
  context: ReportContext;
}) {
  if (!items.length && !outcomes.length && !linked.length) return null;
  const { listed, groups } = arrange(items, nameOf);
  const show = (item: ReadyItem) => (
    <ReadyRow paired={paired} key={item.id} item={item} project={(paired && item.kind === "pr" ? "This computer · " : "") + nameOf(item.thread.projectId)} open={reading === item.id} onToggle={() => setReading(reading === item.id ? null : item.id)} context={context} />
  );
  return (
    <Section title="Ready to look at" count={items.length + outcomes.length + linked.length}>
      {listed.length > 0 && <Card>{listed.map(show)}</Card>}
      <Groups id="ready" groups={groups} open={reading} summary={(group) => readySummary(group, context.repoOf)}>{show}</Groups>
      <LinkedPrs rows={linked} onThread={onThread} />
      <Outcomes items={outcomes} threads={threads} nameOf={nameOf} reading={reading} setReading={setReading} context={context} />
    </Section>
  );
}

/** A group's PRs and reports in a line: "#12, #15 · 2 reports". */
export function readySummary(items: readonly ReadyItem[], repoOf: ReportContext["repoOf"]): string {
  const refs = items.flatMap((i) => (i.kind === "pr" ? [shortRef(i.link.ref, repoOf(i.thread.projectId))] : []));
  const reports = items.length - refs.length;
  const shown = refs.length > 6 ? [...refs.slice(0, 5), `${refs.length - 5} more`] : refs;
  const stacked = items.some((i) => i.kind === "pr" && i.basedOn);
  return [stacked && "Expand for merge order", shown.join(", "), reports && count(reports, "report")].filter(Boolean).join(" · ");
}

/** What's known about a ready PR, after its project and number. */
export function prDetail({ link, holdsUp, basedOn }: Extract<ReadyItem, { kind: "pr" }>): string {
  const { checks, review, into } = link.pr!;
  return [
    checks ? CHECKS_LABEL[checks].toLowerCase() : "no checks",
    review === "approved" && REVIEW_LABEL.approved.toLowerCase(),
    !basedOn && into && `merges into ${into}`,
    holdsUp > 0 && `holds up ${count(holdsUp, "other PR")}`,
  ].filter(Boolean).join(" · ");
}

function ReadyRow({ item, project, open, onToggle, context, paired }: { paired?: boolean; item: ReadyItem; project: string; open: boolean; onToggle: () => void; context: ReportContext }) {
  const { thread } = item;
  if (item.kind === "report") {
    return (
      <Row
        icon={item.stopped ? <CirclePause className="text-warning" /> : <CircleCheck className="text-muted-foreground" />}
        title={thread.title}
        detail={`${project} · ${item.stopped ? "stopped before it finished" : "finished"} ${timeAgoPhrase(item.since)}${item.unread ? ", not read yet" : ""}${item.prs && ` · ${item.prs}`}`}
        note={open ? undefined : thread.headline?.text}
        open={open}
        onToggle={onToggle}
        toggleLabel={open ? "Close" : "Read"}
      >
        <Report thread={thread} context={context} settle />
      </Row>
    );
  }
  const { link, note, basedOn, holdsUp } = item;
  const repo = context.repoOf(thread.projectId);
  const ref = shortRef(link.ref, repo);
  const title = link.title ?? thread.title;
  const stacked = basedOn || holdsUp > 0;
  return (
    <Row
      icon={stacked ? <Layers className="text-info" /> : <GitPullRequest className="text-success" />}
      title={title}
      detail={<>
        {stacked && (
          <span className="block font-semibold text-info">
            {basedOn ? `Review now · Merge after ${shortRef(basedOn, repo)}` : "First in this stack"}
          </span>
        )}
        {`${project} ${ref} · ${prDetail(item)}${paired && holdsUp ? " on this computer" : ""}`}
      </>}
      note={!open && noteLine(note)}
      open={open}
      onToggle={onToggle}
      actions={
        <Button asChild size="sm" variant="outline">
          <a href={link.url ?? undefined} target="_blank" rel="noreferrer" aria-label={`Review ${ref}, ${title}, on GitHub`}>Review</a>
        </Button>
      }
    >
      <ReadyNote note={note} />
      <Report thread={thread} context={context} pr={thread.links.find((l) => prIdentity(l.ref) === prIdentity(link.ref))?.ref} />
    </Row>
  );
}
