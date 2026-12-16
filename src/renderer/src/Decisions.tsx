import { useState } from "react";
import { showError } from "./errors";
import { CircleCheck } from "lucide-react";
import { PendingApproval } from "./Timeline";
import { providerLabel } from "@shared/providers";
import { Textarea } from "@/components/ui/textarea";
import { replyText, type Project, type Thread } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { isHidden, type Decision, type Hidden } from "./decisionView";
import { FormPage } from "./FormParts";
import { clockTime, timeAgoPhrase, useMinuteTick } from "./time";

export function DecisionsView(props: {
  decisions: readonly Decision[];
  projects: readonly Project[];
  openThread: (threadId: string) => void;
  hidden: Hidden;
  setHidden: (next: Hidden) => void;
  trackedWorkError: string;
}) {
  useMinuteTick();
  const { decisions, hidden, openThread } = props;
  const projects = new Map(props.projects.map(p => [p.id, p]));
  const visible = decisions.filter(d => !isHidden(d, hidden));
  const later = decisions.filter(d => isHidden(d, hidden));
  for (const d of visible) {
    if (d.followUp && isHidden(d.followUp, hidden)) later.push(d.followUp);
  }

  // Matching tracked work can arrive or disappear while a reply is being composed.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  function reply(d: Decision, dismiss?: () => void) {
    return <FreeReply key={d.key} decision={d} dismiss={dismiss} text={drafts[d.key] ?? ""}
      setText={text => setDrafts(prev => ({ ...prev, [d.key]: text }))} />;
  }

  function hide(d: Decision, until?: number) {
    // Retain dismissed cards temporarily absent while a linked thread is snoozed.
    const next: Hidden = Object.fromEntries(Object.entries(hidden).filter(([, time]) => time === -1 || time > Date.now()));
    for (const key of [d.visibilityKey, d.followUp?.visibilityKey]) {
      if (!key) continue;
      if (until) next[key] = until;
      else delete next[key];
    }
    props.setHidden(next);
  }

  return (
    <FormPage title="Decisions" subtitle="Answer here or open the thread. Dismissing a question form skips it for the agent. Work and follow-up cards hide only on this device.">
      {props.trackedWorkError && <p className="text-sm text-destructive">Couldn't refresh decisions. {props.trackedWorkError}</p>}
      {!visible.length ? (
        <Card className="items-center gap-2 py-8 text-muted-foreground">
          <CircleCheck className="size-6" />
          <p>Nothing waiting right now.</p>
        </Card>
      ) : (
        <Card className="gap-0 py-0">
          {visible.map((d) => {
            if (d.work) {
              const { worker } = d.work;
              return <WorkRow key={d.key} work={d.work}
                project={projects.get((worker ?? d.thread).projectId)?.name} owner={d.thread}
                followUp={d.followUp && !isHidden(d.followUp, hidden) && <>
                  <p className="font-medium">Reply to {d.thread.title}</p>
                  {![d.work.title, d.work.summary, d.work.prompt].includes(d.followUp.action) && <p>{d.followUp.action}</p>}
                  <ReplyContext key={d.followUp.key} thread={d.thread} />
                  {reply(d.followUp)}
                </>}
                review={() => openThread(worker?.id ?? d.thread.id)}
                discuss={() => openThread(d.thread.id)}
                hide={until => hide(d, until)} stale={!!props.trackedWorkError} />;
            }
            const { thread, request } = d;
            const project = projects.get(thread.projectId);
            return (
              <article key={d.key} className="min-w-0 space-y-3 border-b p-4 text-sm wrap-anywhere last:border-b-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">{d.replySeq ? "Follow-up" : request && d.kind === "question" ? "Question" : "Approval"}</Badge>
                  <strong>{project?.name ?? thread.title}</strong>
                  <Button className="ml-auto" size="sm" variant="outline" onClick={() => openThread(thread.id)}>Open thread</Button>
                </div>
                <p className="text-xs text-muted-foreground">{thread.title}{d.since != null && ` · ${timeAgoPhrase(d.since)}`}</p>
                <h2 className="text-base font-semibold">{d.replySeq || d.kind === "approval" ? d.action : d.detail}</h2>
                <p>{d.replySeq ? (d.detail && d.detail !== d.action ? d.detail : "Your reply starts a new turn in this thread.") : d.kind === "approval" ? d.detail : request?.reason || "The agent needs your decision to continue."}</p>
                {thread.headline && <ReplyContext key={thread.headline.seq} thread={thread} />}
                {request && <>
                  {d.kind === "approval" && <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap">{JSON.stringify(request.input, null, 2)}</pre>}
                  <PendingApproval request={request} who={request.agentId ? "Sub-agent" : providerLabel(thread.provider)} />
                </>}
                {d.replySeq && reply(d, () => hide(d, -1))}
              </article>
            );
          })}
        </Card>
      )}
      {!!later.length && (
        <details>
          <summary className="cursor-pointer text-sm font-medium">Snoozed and dismissed ({later.length})</summary>
          {later.map(d => {
            const until = hidden[d.visibilityKey!];
            return (
              <div key={d.key} className="flex items-center justify-between gap-2 border-b py-3 text-sm wrap-anywhere">
                <div>{d.action}<p className="text-xs text-muted-foreground">{until === -1 ? "Dismissed" : `Snoozed until ${clockTime(until)}`}</p></div>
                <Button size="sm" variant="outline" onClick={() => hide(d)}>Restore</Button>
              </div>
            );
          })}
        </details>
      )}
    </FormPage>
  );
}

function ReplyContext({ thread }: { thread: Thread }) {
  const [context, setContext] = useState("");
  const seq = thread.headline?.seq;
  return <details onToggle={async e => {
    if (!e.currentTarget.open || context) return;
    try {
      const events = await window.nimis.getEvents(thread.id);
      setContext(replyText(events.find(x => x.seq === seq)?.event) || "Open the thread for details.");
    } catch (error) { setContext("Couldn’t load this reply. Open the thread for details."); showError(error); }
  }}>
    <summary className="cursor-pointer font-medium">Full reply</summary>
    <p className="mt-2 whitespace-pre-wrap">{context || "Loading…"}</p>
  </details>;
}

function FreeReply({ decision, text, setText, dismiss }: { decision: Decision; dismiss?: () => void; text: string; setText: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function send() {
    setBusy(true);
    try {
      await window.nimis.respondDecision({ kind: "reply", threadId: decision.thread.id, seq: decision.replySeq!, text });
      setText("");
    } catch (error) {
      showError(error);
      setBusy(false);
    }
  }
  return <div className="space-y-2">
    <Textarea aria-label="Your reply" placeholder="Write your reply…" value={text} onChange={e => setText(e.target.value)} />
    <Button disabled={busy || !text.trim()} onClick={send}>Send reply</Button>
    {dismiss && <Button variant="ghost" disabled={busy} onClick={dismiss}>Dismiss</Button>}
  </div>;
}

function WorkRow({ work, project, owner, review, discuss, hide, stale, followUp }: {
  followUp?: React.ReactNode;
  work: NonNullable<Decision["work"]>;
  project?: string;
  owner: Thread;
  review: () => void;
  discuss: () => void;
  hide: (until: number) => void;
  stale: boolean;
}) {
  const [confirm, setConfirm] = useState<typeof work.ship>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<typeof work.feedback>(null);
  const [text, setText] = useState("");
  const { ship, pr, worker, hold, feedback } = work;

  const changed = stale || JSON.stringify(editing) !== JSON.stringify(feedback);
  const confirmed = confirm && !stale && JSON.stringify(confirm) === JSON.stringify(ship);

  async function respond(changes: boolean) {
    if (!hold || busy || stale || (changes && (!feedback || changed))) return;
    setBusy(true);
    try {
      await window.nimis.respondDecision(changes
        ? { kind: "changes", target: feedback!, text }
        : { kind: "hold", target: hold });
      if (changes) review();
      else discuss();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  async function authorize() {
    if (!ship || busy || !confirmed) return;
    setBusy(true);
    try {
      await window.nimis.shipDecision(ship);
      discuss();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  return (
    <article className="space-y-2 border-b p-4 text-sm wrap-anywhere last:border-b-0">
      <h2 className="text-base font-semibold tracking-tight">{work.title}</h2>
      {work.summary && <p className="text-foreground/80">{work.summary}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>Coordinator · {owner.title}</span>
        {project && <span>{project}</span>}
        {pr && <a className="underline underline-offset-2" href={pr.url} target="_blank" rel="noreferrer">{pr.ref}</a>}
        {work.state && <span className="font-medium text-foreground">{work.state}</span>}
      </div>
      <details>
        <summary className="cursor-pointer font-medium">Context</summary>
        {worker && <p>Thread · {worker.title}</p>}
        {feedback && <p>Revision · {feedback.head}</p>}
        {worker?.headline?.text && <p>{worker.headline.text}</p>}
      </details>
      {editing ? (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-semibold">Request changes · {editing.pr}</p>
          {changed ? <p role="alert">The decision changed. Copy your draft and review the thread before trying again.</p> : <p>To {worker?.title}</p>}
          <p>This puts shipping on hold and starts a private turn in the implementing thread. Nothing is posted to GitHub.</p>
          <Textarea aria-label="Private feedback" value={text} placeholder="What should change?" onChange={e => setText(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => { setText(""); setEditing(null); }}>Cancel</Button>
            <Button size="sm" disabled={changed || busy || !text.trim()} onClick={() => respond(true)}>Send privately</Button>
          </div>
        </div>
      ) : confirmed && ship ? (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-semibold">Ship {ship.pr}?</p>
          <p>Authorize the assistant to take this PR through merge after review and checks. All holds still apply.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
            <Button size="sm" disabled={busy} onClick={authorize}>Confirm Ship</Button>
          </div>
        </div>
      ) : (
        <>
          {followUp}
          <p className="font-medium">{work.prompt}</p>
          {hold && <p className="text-xs text-muted-foreground">Hold withdraws shipping for this item and pauses automatic conflict resolution.</p>}
          {work.shipSent && <p>Ship submitted to the assistant.</p>}
          {work.feedbackSent && <p>Private feedback sent for this revision.</p>}
          {pr && !work.feedbackSent && !feedback && <p className="text-xs text-muted-foreground">Private feedback needs one idle implementing thread linked to this open revision.</p>}
          <div className="flex flex-wrap gap-2">
            {!worker && pr ? (
              <Button size="sm" variant="outline" asChild><a href={pr.url} target="_blank" rel="noreferrer">Review</a></Button>
            ) : <Button size="sm" variant="outline" onClick={review}>Review</Button>}
            {ship && !stale && <Button size="sm" onClick={() => setConfirm(ship)}>Ship</Button>}
            {hold && !stale && <Button size="sm" variant="outline" disabled={busy} onClick={() => respond(false)}>Hold</Button>}
            {pr && <Button size="sm" variant="outline" disabled={!feedback || stale || busy} onClick={() => setEditing(feedback)}>Request changes</Button>}
            {(worker || pr) && <Button size="sm" variant="ghost" onClick={discuss}>Discuss</Button>}
            <Button size="sm" variant="ghost" onClick={() => hide(Date.now() + 3_600_000)}>Snooze 1h</Button>
            <Button size="sm" variant="ghost" onClick={() => hide(-1)}>Dismiss</Button>
          </div>
        </>
      )}
    </article>
  );
}
