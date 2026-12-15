import { useEffect, useRef, useState } from "react";
import { CircleCheck } from "lucide-react";
import type { TrackedWork } from "@shared/tracker";
import type { Project } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { Decision } from "./decisionView";
import { FormPage } from "./FormParts";
import { clockTime, timeAgoPhrase, useMinuteTick } from "./time";

const KIND: Record<Decision["kind"], string> = { approval: "Approval", question: "Question", work: "Tracked work" };

/** The assistant's open tracked work, kept current; empty without any (or while it can't be read). */
export function useTrackedWork(): TrackedWork[] {
  const [work, setWork] = useState<TrackedWork[]>([]);
  const request = useRef(0);
  useEffect(() => {
    const refresh = () => {
      const seq = ++request.current;
      window.nimis.listTrackedWork(0).then(
        (items) => seq === request.current && setWork(items),
        () => seq === request.current && setWork([]),
      );
    };
    const off = window.nimis.onEvent((e) => {
      if (e.type === "tracker-changed" || e.type === "resync") refresh();
    });
    refresh();
    return () => {
      request.current++;
      off();
    };
  }, []);
  return work;
}

/**
 * Every decision waiting on the user across threads, in one place: what to do, where, and how long
 * it has waited. Answering happens in the thread, so nothing is settled from here by accident.
 */
export function DecisionsView(props: {
  decisions: readonly Decision[];
  projects: readonly Project[];
  openThread: (threadId: string) => void;
  /** Settings → Assistant, where tracked work is listed and can be dropped. */
  openTrackedWork: () => void;
}) {
  useMinuteTick();
  const { decisions } = props;
  const projects = new Map(props.projects.map((p) => [p.id, p]));
  return (
    <FormPage title="Decisions" subtitle="What's waiting on you across threads. Nothing here is allowed or answered until you respond; waiting never counts as approval.">
      {decisions.length === 0 ? (
        <Card className="items-center gap-2 py-10 text-center text-muted-foreground">
          <CircleCheck className="size-6" />
          <p className="max-w-90 text-sm">Nothing is waiting on you. Approvals, questions and tracked work that need your decision show up here and leave once they're settled.</p>
        </Card>
      ) : (
        <Card className="gap-0 py-0">
          {decisions.map((d) => {
            const project = projects.get(d.thread.projectId);
            return (
              <div key={d.key} className="flex items-start gap-3 border-b px-4.5 py-3.5 last:border-b-0">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{KIND[d.kind]}</Badge>
                    <span className="text-sm font-medium">{d.action}</span>
                  </div>
                  {d.detail && <p className="text-sm break-words text-foreground/80">{d.detail}</p>}
                  <p className="text-xs text-muted-foreground">
                    {/* The assistant's project shares its name, so it isn't said twice. */}
                    {[d.thread.title, project?.name === d.thread.title ? null : project?.name, d.since === null ? null : `waiting since ${timeAgoPhrase(d.since)}`, d.deadline === null ? null : `due ${clockTime(d.deadline)}`]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col gap-1.5">
                  <Button size="sm" variant="outline" onClick={() => props.openThread(d.thread.id)}>
                    {d.kind === "work" ? "Tell the assistant" : "Open"}
                  </Button>
                  {d.kind === "work" && (
                    <Button size="sm" variant="ghost" onClick={props.openTrackedWork}>
                      Tracked work
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </Card>
      )}
    </FormPage>
  );
}
