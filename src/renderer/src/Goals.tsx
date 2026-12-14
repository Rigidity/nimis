import { useEffect, useState } from "react";
import type { AssistantGoal, GoalAction } from "@shared/goals";
import type { Project, Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OptionSelect } from "./OptionSelect";
import { showError } from "./errors";

function numbers(text: string) {
  return text.split(/[,\s]+/).filter(Boolean).map(part => {
    if (!/^#?[1-9]\d*$/.test(part)) throw new Error("Enter issue numbers separated by spaces or commas.");
    return Number(part.replace("#", ""));
  });
}

export function GoalsCard({ assistant, projects, open }: { assistant: Thread; projects: Project[]; open: (id: string) => void }) {
  const repos = projects.filter(p => !p.assistant);
  const [goal, setGoal] = useState<AssistantGoal | null>();
  const [project, setProject] = useState(repos[0]?.id ?? "");
  const repo = repos.find(p => p.id === project)?.githubRepo;
  const [scope, setScope] = useState("");
  const [issues, setIssues] = useState("");
  const [exclude, setExclude] = useState("");
  const [slots, setSlots] = useState("3");
  const [limit, setLimit] = useState("6");
  const [minutes, setMinutes] = useState("30");
  const [native, setNative] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let disposed = false;
    const refresh = () => void window.nimis.getGoal().then(g => { if (!disposed) setGoal(g); }, showError);
    refresh();
    const timer = setInterval(refresh, 2500);
    return () => { disposed = true; clearInterval(timer); };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
      setGoal(await window.nimis.getGoal());
      setEditing(false);
      setScope(""); setIssues(""); setExclude(""); setNative(false);
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  };
  const control = (action: GoalAction, issue?: number) => {
    if (goal) void run(() => window.nimis.controlGoal(goal.id, action, issue));
  };
  if (goal === undefined) return null;
  const active = goal?.state === "active";
  const ended = goal && (goal.state === "cancelled" || goal.state === "exhausted");
  return (
    <Card className="gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-medium">Backlog goal</h3>
        {goal && !editing && <span className="text-muted-foreground capitalize">{goal.state}</span>}
        {goal && !ended && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => control(active ? "pause" : "resume")}>{active ? "Pause" : "Resume"}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => control("cancel")}>Cancel goal</Button>
        </>}
        {(!goal || ended) && !editing && <Button size="sm" variant="outline" onClick={() => setEditing(true)}>New goal</Button>}
      </div>
      {!goal && !editing && <p className="text-muted-foreground">Keep a limited number of workers on straightforward issues. Review each result here.</p>}
      {editing && (!goal || ended) && <>
        <div className="flex items-center justify-between">Repository
          <OptionSelect label="Goal repository" value={project} options={repos.map(p => ({ value: p.id, label: p.name }))} onChange={setProject} />
        </div>
        <p className="text-muted-foreground">{repo || "Choose a project with a GitHub remote."}</p>
        <label>Scope and success criteria
          <Textarea value={scope} onChange={e => setScope(e.target.value)} maxLength={1500} placeholder="Fix simple layout bugs and verify both themes. Ask about design changes." />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label>Issues in priority order<Input value={issues} onChange={e => setIssues(e.target.value)} placeholder="#12, #18, #23" /></label>
          <label>Exclude<Input value={exclude} onChange={e => setExclude(e.target.value)} placeholder="#18" /></label>
          <label>Parallel workers (1–6)<Input type="number" min={1} max={6} value={slots} onChange={e => setSlots(e.target.value)} /></label>
          <label>Total workers (1–50)<Input type="number" min={1} max={50} value={limit} onChange={e => setLimit(e.target.value)} /></label>
        </div>
        <label>Minutes per worker, including setup and approvals (1–120)<Input type="number" min={1} max={120} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
        {assistant.provider === "codex" && <label className="flex items-center gap-2"><Checkbox checked={native} onCheckedChange={v => setNative(v === true)} />Use native Codex Goals when available (3 turns, 50k token budget per issue)</label>}
        <p className="text-muted-foreground">Starts {assistant.model ?? assistant.provider} workers in new worktrees with standard approvals. Uses plan allowance and may continue after restart. Local work only. No publishing or merging. A new goal replaces the previous report.</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => setEditing(false)}>Back</Button>
          <Button size="sm" disabled={busy || !repo || !project || !scope.trim() || !issues.trim()} onClick={() => void run(() => window.nimis.startGoal({
            projectId: project, repo: repo!, scope, issues: numbers(issues), exclude: numbers(exclude), slots: Number(slots), limit: Number(limit), minutes: Number(minutes), native: native && assistant.provider === "codex",
          }))}>Start goal</Button>
        </div>
      </>}
      {goal && !editing && <>
        <p className="break-words">{goal.scope}</p>
        <p className="text-muted-foreground">{goal.repo} · {goal.model ?? goal.provider} · {goal.slots} parallel · {goal.minutes} min each · {goal.jobs.filter(j => j.threadId).length}/{goal.limit} started · {goal.jobs.filter(j => j.state === "verified").length} verified</p>
        {goal.reason && <p>{goal.reason}</p>}
        {!ended && <p className="text-muted-foreground">Pause or cancel stops current workers. Resume picks up unstarted issues only.</p>}
        {goal.exclude.length > 0 && <p className="text-muted-foreground">Excluded: {goal.exclude.map(n => "#" + n).join(", ")}</p>}
        <div className="divide-y">
          {goal.jobs.map(j => <div className="py-2" key={j.issue}>
            <div className="flex flex-wrap items-center gap-2">
              {j.threadId ? <button className="font-medium underline" onClick={() => open(j.threadId!)}>#{j.issue}</button> : <span>#{j.issue}</span>}
              <span className="capitalize">{j.state}</span>
              <span className="text-muted-foreground">{j.engine}</span>
              {j.threadId && goal.state !== "cancelled" && ["decision", "blocked", "review"].includes(j.state) && <Button className="ml-auto" size="sm" variant="outline" disabled={busy} onClick={() => control("verify", j.issue)}>Mark verified</Button>}
            </div>
            {j.detail && <p className="mt-1 line-clamp-3 break-words text-xs text-muted-foreground">{j.detail}</p>}
          </div>)}
        </div>
      </>}
    </Card>
  );
}
