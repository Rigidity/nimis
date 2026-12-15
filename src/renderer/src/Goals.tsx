import { useCallback, useEffect, useRef, useState } from "react";
import type { GoalGrant, GoalPolicy, AssistantGoal, GoalAction, GoalProposal, GoalProposalReview, GoalInput } from "@shared/goals";
import { GOAL_MAX, legacyAccess, prerequisites, PUBLISHING, publishingLabels, type Publishing, startedWorkers, workerCeiling } from "@shared/goals";
import { decisionText, formatTask, parseTasks, taskOwner } from "./goalPlan";
import { permissionModeLabel, permissionWithin, PERMISSION_MODES, type PermissionMode, type Project, type Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { OptionSelect } from "./OptionSelect";
import { showError } from "./errors";

function beadIds(text: string) {
  return text.split(/[,\s]+/).filter(Boolean);
}

function BeadPicker({ project, value, change, fixed }: { project: string; fixed: string[]; value: string; change: (next: string) => void }) {
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof window.nimis.goalBeads>>>();
  const [loading, setLoading] = useState(false);
  const ids = [...fixed, ...beadIds(value)];
  return (
    <div className="space-y-2 rounded-md border p-3">
      {fixed.length > 0 && <p className="break-words">Existing IDs · {fixed.join(", ")}</p>}
      <label>{fixed.length ? "Additional Beads task IDs" : "Beads task IDs (1–50)"}
        <Input value={value} onChange={e => change(e.target.value)} placeholder="demo-a12, demo-b13" />
      </label>
      <p className="text-xs text-muted-foreground">Only selected IDs can run, in order as dependencies clear. Workers can record follow-ups and blockers. New tasks stay outside this goal.</p>
      <Button size="sm" variant="outline" disabled={loading} onClick={async () => {
        setLoading(true);
        try { setChoices(await window.nimis.goalBeads(project)); }
        catch (error) { setChoices(undefined); showError(error); }
        finally { setLoading(false); }
      }}>{loading ? "Loading…" : choices ? "Refresh tasks" : "Browse tasks"}</Button>
      {choices && <div className="max-h-44 space-y-2 overflow-auto text-xs">
        {(["ready", "blocked"] as const).map(view => <div key={view}>
          <p className="mb-1 font-medium capitalize">{view} · {choices[view].length}</p>
          {choices[view].map(task => <label key={task.id} className="flex items-center gap-2 py-1">
            <Checkbox disabled={fixed.includes(task.id)} checked={ids.includes(task.id)} onCheckedChange={checked =>
              change((checked ? [...ids, task.id] : ids.filter(v => v !== task.id)).slice(fixed.length).join(", "))} />
            <span className="break-words">{task.id} · {task.title}{task.blocked_by?.length ? " · waits for " + task.blocked_by.join(", ") : ""}</span>
          </label>)}
        </div>)}
        <p className="text-muted-foreground">Up to 50 per list. Enter any other full ID above.</p>
      </div>}
    </div>
  );
}

function numbers(text: string) {
  return text.split(/[,\s]+/).filter(Boolean).map(part => {
    if (!/^#?[1-9]\d*$/.test(part)) throw new Error("Enter issue numbers separated by spaces or commas.");
    return Number(part.replace("#", ""));
  });
}

function workerModeLabel(mode: PermissionMode, provider: Thread["provider"]) {
  return provider === "codex" && mode === "auto" ? "Auto (workspace write)" : permissionModeLabel(mode);
}

function ModeWarning({ mode, provider }: { mode: PermissionMode; provider: Thread["provider"] }) {
  return <>
    {provider === "codex" && mode === "auto" && <p>Codex can run commands in its workspace with network access without asking.</p>}
    {mode === "bypassPermissions" && <p className="text-warning">Bypass lets workers run commands without approval, including outside the worktree. {provider === "claude" ? "Claude safety checks use the current Safety checks in bypass mode setting." : "Codex bypass runs without Claude safety prompts."}</p>}
  </>;
}

function workerOptions(mode: PermissionMode, ceiling: PermissionMode, provider: Thread["provider"]) {
  return PERMISSION_MODES.filter(m => m.value === mode || (m.value !== "plan" && permissionWithin(m.value, ceiling)))
    .map(({ value }) => ({ value, label: workerModeLabel(value, provider) }));
}

function AgentStarts({ grant, repos, assistant, ceiling, busy, save }: {
  grant: GoalGrant; repos: Project[]; assistant: Thread; ceiling: PermissionMode;
  busy: boolean; save: (policy: GoalPolicy | null) => void;
}) {
  const [draft, setDraft] = useState<GoalPolicy>();
  const policy = grant.policy;
  const project = repos.find(p => p.id === (draft ?? policy)?.projectId);
  const target = project?.githubRepo ?? undefined;
  if (grant.retryRevoke) return <div role="alert" className="grid gap-2 text-warning">
    Agent starts blocked. Keep Nimis open and retry saving the revocation before restarting.
    <Button size="sm" variant="outline" disabled={busy} onClick={() => save(null)}>Retry revocation</Button>
  </div>;
  if (policy) return <div className="grid gap-2 rounded-md border p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>Agent starts enabled</strong>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => save(null)}>Revoke agent starts</Button>
    </div>
    <p>{policy.projectAgents ? "Assistant and project chats" : "Assistant only"} · {project?.name ?? "Project unavailable"} {policy.target} · {workerModeLabel(policy.permissionMode, assistant.provider)} · {publishingLabels[policy.publishing]}</p>
    <p>Up to {policy.limit} workers, {policy.slots} parallel, {policy.minutes} minutes each. Revoking stops work started under this grant. Revoke before changing limits.</p>
  </div>;
  if (!draft) return <div className="flex flex-wrap items-center justify-between gap-2">
    <span>Agent starts off</span>
    <Button size="sm" variant="outline" disabled={busy || !repos.length} onClick={() => setDraft({
      assistantId: assistant.id, provider: assistant.provider,
      projectId: repos[0].id, permissionMode: "default", publishing: "local",
      slots: 1, limit: 2, minutes: 30, projectAgents: false,
    })}>Configure agent starts</Button>
  </div>;
  const invalid = (draft.publishing !== "local" && !target) || !permissionWithin(draft.permissionMode, ceiling);
  return <div className="grid gap-3 rounded-md border p-3">
    <strong>Allow starts from ordinary chat</strong>
    <p>Trust the assistant to decide when you ask to start a goal. It can start one paid goal per direct message in an idle chat, including a pending proposal, without asking again.</p>
    <label>Authorized project
      <OptionSelect label="Authorized project" value={draft.projectId} options={repos.map(p => ({ value: p.id, label: p.name }))}
        onChange={projectId => setDraft({ ...draft, projectId, publishing: "local" })} />
    </label>
    <p className="break-all text-muted-foreground">{project?.path}<br />{target}</p>
    <label className="flex items-center gap-2"><Checkbox checked={draft.projectAgents} onCheckedChange={v => setDraft({ ...draft, projectAgents: v === true })} />Also trust agents in this project’s chats</label>
    <div className="grid gap-3 sm:grid-cols-2">
      <div>Worker permissions
        <OptionSelect label="Agent worker permissions" value={draft.permissionMode} onChange={permissionMode => setDraft({ ...draft, permissionMode })}
          options={workerOptions(draft.permissionMode, ceiling, assistant.provider)} />
      </div>
      <div>Publishing ceiling
        <OptionSelect label="Publishing ceiling" value={draft.publishing} onChange={publishing => setDraft({ ...draft, publishing })}
          options={PUBLISHING.map(value => ({ value, label: publishingLabels[value] }))} />
      </div>
    </div>
    <div className="grid grid-cols-3 gap-2">
      {([["slots", "Parallel"], ["limit", "Total"], ["minutes", "Minutes each"]] as const).map(([key, label]) => <label key={key}>{label}
        <Input type="number" min={1} max={GOAL_MAX[key]} value={draft[key] || ""} onChange={e => setDraft({ ...draft, [key]: Number(e.target.value) })} />
      </label>)}
    </div>
    <ModeWarning mode={draft.permissionMode} provider={assistant.provider} />
    {draft.publishing === "deliver" && <p className="text-warning">Workers may merge their own PRs after tests, independent review, checks and required approvals.</p>}
    <p>Publishing limits are instructions. They do not restrict shell access. New goals replace finished reports. Native continuation and progress updates stay off.</p>
    {invalid && <p role="alert">Check worker permissions and select a GitHub project for publishing.</p>}
    <div className="flex justify-end gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(undefined)}>Back</Button>
      <Button size="sm" disabled={busy || invalid || !project} onClick={() => save({ ...draft, target })}>Enable agent starts</Button>
    </div>
  </div>;
}

export function GoalsCard({ assistant, projects, open, defaultMode }: { defaultMode: PermissionMode; assistant: Thread; projects: Project[]; open: (id: string) => void }) {
  const repos = projects.filter(p => !p.assistant);
  const [grant, setGrant] = useState<GoalGrant>();
  const [goal, setGoal] = useState<AssistantGoal | null>();
  const [proposal, setProposal] = useState<GoalProposal | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [expectedRevision, setExpectedRevision] = useState<string | null>(null);
  const [review, setReview] = useState<GoalProposalReview | null>(null);
  const [changeId, setChangeId] = useState<string>();
  const [template, setTemplate] = useState<"general" | "backlog" | "beads">("general");
  const general = template === "general";
  const beads = template === "beads";
  const [selection, setSelection] = useState("");
  const fixed = changeId ? goal?.beads?.ids ?? [] : [];
  const [constraints, setConstraints] = useState("");
  const [criteria, setCriteria] = useState("");
  const [firstTask, setFirstTask] = useState<string>();
  const [tasks, setTasks] = useState("");
  const [updates, setUpdates] = useState(false);
  const [project, setProject] = useState(repos[0]?.id ?? "");
  const selected = repos.find(p => p.id === project);
  const repo = selected?.githubRepo;
  const [scope, setScope] = useState("");
  const [issues, setIssues] = useState("");
  const [exclude, setExclude] = useState("");
  const [slots, setSlots] = useState("3");
  const [limit, setLimit] = useState("6");
  const [minutes, setMinutes] = useState("30");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("default");
  const [publishing, setPublishing] = useState<Publishing>("local");
  const [native, setNative] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const edit = (input?: GoalInput, id?: string, confirm = false) => {
    setReview(proposal ? { revision: proposal.revision, confirm } : null);
    setExpectedRevision(goal?.revision ?? null);
    setChangeId(id);
    // Snapshot what the user sees. A settings refresh must never widen an open form.
    setPermissionMode(workerCeiling(defaultMode, assistant.permissionMode, id ? goal ?? undefined : undefined));
    setPublishing(id && !confirm ? goal?.access.publishing ?? "local" : "local");
    setTemplate(input?.beads ? "beads" : !input || input.general ? "general" : "backlog");
    setSelection(input?.beads?.ids.slice(id ? goal?.beads?.ids.length : 0).join(", ") ?? "");
    setProject(input?.projectId ?? repos[0]?.id ?? "");
    setScope(input?.scope ?? "");
    setConstraints(input?.general?.constraints ?? "");
    setCriteria(input?.beads?.criteria ?? input?.general?.criteria ?? "");
    const list = input?.general?.tasks ?? [];
    // The outcome was the first assignment when the original list was empty.
    // Keep it separate so even a multiline outcome remains a single task.
    const implicit = id && goal?.general && !goal.general.tasks.length && goal.jobs[0].state !== "waiting";
    const multiline = /[\r\n]/.test(list[0] ?? "") ? list[0] : undefined;
    const first = implicit && !list.length ? goal.scope : multiline;
    setFirstTask(first);
    const needs = input?.general?.needs;
    setTasks(list.map((task, i) => formatTask(task, needs?.[i])).slice(first ? 1 : 0).join("\n"));
    setIssues(input?.issues.join(", ") ?? "");
    setExclude(input?.exclude.join(", ") ?? "");
    setSlots(String(input?.slots ?? 1));
    setLimit(String(input?.limit ?? 1));
    setMinutes(String(input?.minutes ?? 30));
    setNative(!!input?.native);
    setUpdates(!!input?.updates);
    setEditing(true);
  };
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++request.current;
    const [report, draft, authorization] = await Promise.all([window.nimis.getGoal(), window.nimis.getGoalProposal(), window.nimis.getGoalGrant()]);
    if (seq === request.current) {
      setGrant(authorization);
      setGoal(report);
      setProposal(draft);
    }
  }, []);
  useEffect(() => {
    const off = window.nimis.onEvent(event => {
      if (event.type === "goal-changed" || event.type === "resync") void refresh().catch(showError);
    });
    void refresh().catch(showError);
    return () => { request.current++; off(); };
  }, [refresh]);

  const run = async (action: () => Promise<void>, keepForm = false) => {
    setBusy(true);
    try {
      await action();
      await refresh();
      if (keepForm) return;
      setEditing(false);
      if (editing) heading.current?.scrollIntoView({ block: "start" });
    } catch (error) { showError(error); }
    finally { setBusy(false); }
  };
  const control = (action: GoalAction, issue?: number) => {
    if (goal) void run(() => window.nimis.controlGoal(goal.id, action, goal.revision, issue));
  };
  if (goal === undefined) return null;
  const access = goal?.access ?? legacyAccess;
  const ceiling = workerCeiling(defaultMode, assistant.permissionMode, changeId ? goal ?? undefined : undefined);
  const target = changeId ? access.target : publishing === "deliver" ? repo ?? undefined : undefined;
  const invalidTarget = publishing === "deliver" && (!target || target.toLowerCase() !== repo?.toLowerCase());
  const invalidMode = permissionMode === "plan" || !permissionWithin(permissionMode, ceiling);
  const proposalChanged = (review?.revision ?? null) !== (proposal?.revision ?? null);
  const stale = proposalChanged || expectedRevision !== (goal?.revision ?? null);
  const lines = tasks.split("\n").map(t => t.trim()).filter(Boolean);
  const plan = parseTasks(lines);
  if (firstTask) {
    plan.tasks.unshift(firstTask);
    plan.needs?.unshift([]);
  }
  const active = goal?.state === "active";
  const ended = goal && (goal.state === "cancelled" || goal.state === "exhausted");
  const done = goal?.state === "exhausted" && goal.jobs.every(j => j.state === "verified" || j.state === "excluded");
  const revoked = goal?.grantRevision && (!grant?.policy || goal.grantRevision !== grant.revision);
  const editable = !revoked && goal && (goal.state === "paused" || goal.state === "exhausted");
  const decisions = goal?.jobs.filter(j => j.state === "decision" && j.threadId) ?? [];
  const label = (key: number) => goal?.beads ? goal.beads.ids[key - 1] : goal?.general ? goal.general.tasks[key - 1] ?? "Outcome" : "#" + key;
  return (
    <Card className="gap-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 ref={heading} className="mr-auto scroll-mt-20 font-medium">Assistant goal</h3>
        {goal && !editing && <span className="text-muted-foreground capitalize">{done ? "Done" : goal.state}</span>}
        {goal && !editing && !ended && <>
          <Button size="sm" variant="outline" disabled={busy || (!!revoked && !active)} onClick={() => control(active ? "pause" : "resume")}>{active ? "Pause" : "Resume"}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => control("cancel")}>Cancel goal</Button>
        </>}
        {goal?.beads && goal.state === "exhausted" && !editing && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => control("cancel")}>Cancel goal</Button>
        )}
        {(!goal || ended) && !editing && <Button size="sm" variant="outline" onClick={() => edit()}>New goal</Button>}
        {editable && !editing && <Button size="sm" variant="outline" onClick={() => edit(goal, goal.id)}>Edit goal</Button>}
      </div>
      {grant && (!editing || grant.policy || grant.retryRevoke) && <AgentStarts key={JSON.stringify([grant.revision, assistant.id, assistant.provider])} grant={grant} repos={repos} busy={busy}
        assistant={assistant} ceiling={workerCeiling(defaultMode, assistant.permissionMode)}
        save={policy => void run(() => window.nimis.setGoalGrant(policy, grant.revision), true)} />}
      {revoked && !ended && <p role="alert">Agent authorization revoked. Cancel this goal to start a new one.</p>}
      {!editing && <p className="text-muted-foreground">Start one worker from an idle chat with <code>/goal owner/repo default local 30 outcome</code>. Use the project’s thread or the assistant. The number is minutes. Replace local with push, pr or deliver to allow more publishing. Deliver includes merge after independent review and passing checks. Publishing limits are instructions only. Send <code>/pause-goal</code> to stop. New input in the initiating project chat pauses delivery.</p>}
      {proposal && !editing && <div className="rounded-md border p-3">
        <p className="mb-2 break-words">Assistant proposal · {proposal.input.scope}{proposal.input.beads && " · Beads " + proposal.input.beads.ids.join(", ")}</p>
        {proposal.input.general && proposal.input.general.tasks.length > 0 && <ol className="mb-2 list-decimal space-y-1 pl-5 text-xs">
          {proposal.input.general.tasks.map((task, i) => <li key={i} className="break-words">{task}{proposal.input.general?.needs?.[i]?.length ? ` · after ${proposal.input.general.needs[i].join(", ")}` : ""}</li>)}
        </ol>}
        <p className="mb-2 text-xs text-muted-foreground">A proposal is only a plan. Nothing runs until you review and start it.</p>
        {proposal.changeId ? editable && goal.id === proposal.changeId
          ? <Button size="sm" onClick={() => edit(proposal.input, proposal.changeId, true)}>Review changes</Button>
          : <p>{goal?.id === proposal.changeId && active ? "Pause to review changes." : "This proposal is out of date."}</p>
          : !goal || ended ? <Button size="sm" onClick={() => edit(proposal.input, undefined, true)}>Review proposal</Button> : <p>Finish the current goal first.</p>}
      </div>}
      {!goal && !editing && <p className="text-muted-foreground">Describe an outcome or work through a GitHub or Beads backlog. Review each result here.</p>}
      {editing && <>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>Template
            <OptionSelect label="Template" disabled={!!changeId} value={template} options={[{ value: "general", label: "General" }, { value: "backlog", label: "GitHub backlog" }, { value: "beads", label: "Beads backlog" }]} onChange={v => {
              setTemplate(v);
              setSlots(v === "general" ? "1" : "3");
              setLimit(v === "general" ? "1" : "6");
            }} />
          </div>
          <div>Project
            <OptionSelect label="Goal repository" disabled={!!changeId} value={project} options={repos.map(p => ({ value: p.id, label: p.name }))} onChange={v => { setProject(v); setSelection(""); }} />
          </div>
        </div>
        {changeId && beads && <p>Keep the scope and criteria. Append new IDs after existing ones. Assigned workers count toward the limit.</p>}
        {changeId && !beads && <p>Assigned work stays in place and counts toward the limit. Changes to the outcome, constraints or criteria require fresh verification.</p>}
        {!general && !beads && <p className="text-muted-foreground">{repo || "Choose a project with a GitHub remote."}</p>}
        {beads && (selected?.beads === "write"
          ? <BeadPicker fixed={fixed} key={project} project={project} value={selection} change={setSelection} />
          : <p role="alert" className="text-warning">Choose a project with Read and write enabled under Project settings → Beads tasks.</p>)}
        <label>{general ? "Outcome" : beads ? "Scope" : "Scope and success criteria"}
          <Textarea disabled={beads && !!changeId} value={scope} onChange={e => setScope(e.target.value)} maxLength={1500} placeholder={general ? "Make the onboarding guide usable from a clean checkout." : "Fix simple layout bugs and verify both themes."} />
        </label>
        {beads && <label>Completion criteria<Textarea disabled={!!changeId} value={criteria} maxLength={1500} onChange={e => setCriteria(e.target.value)} placeholder="List the checks each worker must show before you verify and close its task." /></label>}
        {general && <>
          <label>Constraints<Textarea value={constraints} maxLength={1500} onChange={e => setConstraints(e.target.value)} placeholder="Documentation only. Keep all existing examples." /></label>
          <label>Completion criteria<Textarea value={criteria} maxLength={1500} onChange={e => setCriteria(e.target.value)} placeholder="Show that each example runs in a clean checkout." /></label>
          {firstTask && <p className="whitespace-pre-wrap break-words">First task · {firstTask}</p>}
          <label>{firstTask ? "Additional tasks" : "Tasks"} (optional, one per line)
            <Textarea value={tasks} onChange={e => setTasks(e.target.value)} placeholder={firstTask ? "Add new work here and check the total worker limit." : "Leave blank for one worker to handle the outcome."} />
          </label>
          <p className="text-xs text-muted-foreground">Tasks run in parallel up to the worker limit. Start a line with <code>after 1, 2:</code> to hold it until you verify those earlier tasks.</p>
        </>}
        <div className="grid grid-cols-2 gap-3">
          {!general && !beads && <>
            <label>Issues in priority order<Input value={issues} onChange={e => setIssues(e.target.value)} placeholder="#12, #18, #23" /></label>
            <label>Exclude<Input value={exclude} onChange={e => setExclude(e.target.value)} placeholder="#18" /></label>
          </>}
          <label>Parallel workers (1–{GOAL_MAX.slots})<Input type="number" min={1} max={GOAL_MAX.slots} value={slots} onChange={e => setSlots(e.target.value)} /></label>
          <label>Total workers (1–{GOAL_MAX.limit})<Input type="number" min={1} max={GOAL_MAX.limit} value={limit} onChange={e => setLimit(e.target.value)} /></label>
        </div>
        <label>Minutes per worker, including setup and approvals (1–{GOAL_MAX.minutes})<Input type="number" min={1} max={GOAL_MAX.minutes} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
        <label className="flex items-center gap-2"><Checkbox checked={updates} onCheckedChange={v => setUpdates(v === true)} />Send progress to the assistant (may start additional paid turns)</label>
        {assistant.provider === "codex" && <label className="flex items-center gap-2"><Checkbox checked={native} onCheckedChange={v => setNative(v === true)} />Use native Codex Goals when available (3 turns, 50k token budget per worker)</label>}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>Worker permissions
            <OptionSelect label="Worker permissions" value={permissionMode} onChange={setPermissionMode}
              options={workerOptions(permissionMode, ceiling, assistant.provider)} />
          </div>
          <div>Publishing
            <OptionSelect label="Publishing" value={publishing} onChange={setPublishing}
              options={PUBLISHING.slice(0, changeId ? PUBLISHING.indexOf(access.publishing) + 1 : undefined)
                .map(value => ({ value, label: publishingLabels[value] }))} />
          </div>
        </div>
        <p className="text-muted-foreground">Worker permissions are capped by the assistant and the new-thread default. Start a new goal to increase either limit.</p>
        {invalidMode && <p role="alert" className="text-warning">Check worker permissions. Plan mode prevents starting a goal.</p>}
        <ModeWarning mode={permissionMode} provider={assistant.provider} />
        {publishing === "deliver" ? <p className="text-warning">{invalidTarget ? "Choose a matching GitHub repository." : `Allows workers to merge their own PRs into ${target}’s default branch after tests, independent review, current checks and required approvals. Holds and protections still apply.`} These instructions do not restrict shell access.</p> :
        <p>{publishing === "local" ? "No pushes or pull requests." : "Only the worker’s branch on this project’s origin. No force pushes or default branch pushes."} Never merge. These instructions do not restrict shell access.</p>}
        <p className="text-muted-foreground">Starts {assistant.model ?? assistant.provider} workers in new worktrees. Uses plan allowance. {beads ? "Claims tasks before launch. After restart, review reservations and resume manually." : "May continue after restart."} A new goal replaces the previous report.</p>
        {stale && <p role="alert" className="text-warning">
          {proposalChanged ? "The proposal changed. Go back and review the latest proposal before continuing."
            : "The goal changed. Go back and review the latest report before continuing."}
        </p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => setEditing(false)}>Back</Button>
          <Button size="sm" disabled={busy || stale || invalidTarget || invalidMode || !repos.some(p => p.id === project) || !scope.trim() || (beads ? selected?.beads !== "write" || (!fixed.length && !beadIds(selection).length) || !criteria.trim() : general ? !constraints.trim() || !criteria.trim() : !repo || !issues.trim())} onClick={() => void run(() => window.nimis.startGoal({
            projectId: project, scope, updates,
            ...(beads ? { repo: "", issues: [], exclude: [], beads: { ids: [...fixed, ...beadIds(selection)], criteria } }
              : general ? { repo: "", issues: [], exclude: [], general: { constraints, criteria, ...plan } }
              : { repo: repo!, issues: numbers(issues), exclude: numbers(exclude) }),
            slots: Number(slots), limit: Number(limit), minutes: Number(minutes), native: native && assistant.provider === "codex",
          }, changeId, expectedRevision, review, { permissionMode, publishing, target }))}>{changeId ? "Apply and resume" : "Start goal"}</Button>
        </div>
      </>}
      {goal && !editing && <>
        <p className="break-words">{goal.scope}</p>
        <p>Worker limits · {workerModeLabel(access.permissionMode, goal.provider)} · {publishingLabels[access.publishing]} · {access.publishing === "deliver" ? access.target : "Never merge"}</p>
        {goal.beads && <>
          <p className="break-words">Beads · Done when {goal.beads.criteria}</p>
          <p className="text-xs text-muted-foreground">{goal.state !== "cancelled" && "Check the evidence against every criterion before verifying. Verification closes the linked task. "}Cancelling unlocks tasks and thread links in Nimis. Beads claims stay intact for manual review.</p>
        </>}
        {goal.general && <>
          <p className="break-words">Constraints · {goal.general.constraints}</p>
          <p className="break-words">Done when · {goal.general.criteria}</p>
        </>}
        <p className="text-muted-foreground">{goal.repo || repos.find(p => p.id === goal.projectId)?.name || "Project unavailable"} · {goal.model ?? goal.provider} · {goal.slots} parallel · {goal.minutes} min each · {startedWorkers(goal)}/{goal.limit} started · {goal.jobs.filter(j => j.state === "verified").length} verified{goal.updates && " · Assistant updates on"}</p>
        {goal.reason && <p className="break-words">{goal.reason}</p>}
        {!ended && <p className="text-muted-foreground">Pause or cancel stops current workers. Resume picks up unstarted work only.</p>}
        {goal.exclude.length > 0 && <p className="text-muted-foreground">Excluded: {goal.exclude.map(n => "#" + n).join(", ")}</p>}
        {decisions.length > 0 && <div role="status" className="rounded-md border border-warning/50 p-3">
          <p className="mb-1 font-medium">Decisions needed · {decisions.length}</p>
          {decisions.map(j => <p key={j.issue} className="break-words text-xs">
            <button className="font-medium underline" onClick={() => open(j.threadId!)}>{label(j.issue)}</button> · {decisionText(j)}
          </p>)}
        </div>}
        <div className="divide-y">
          {goal.jobs.map(j => <div className="py-2" key={j.issue}>
            <div className="flex flex-wrap items-center gap-2">
              {j.threadId ? <button className="min-w-0 break-words text-left font-medium underline" onClick={() => open(j.threadId!)}>{label(j.issue)}</button> : <span className="min-w-0 break-words">{label(j.issue)}</span>}
              <span className="capitalize">{j.state}</span>
              <span className="text-muted-foreground">{j.engine}</span>
              <div className="ml-auto flex gap-2">
                {j.threadId && goal.general && goal.state !== "cancelled" && ["decision", "blocked"].includes(j.state) && <Button size="sm" variant="outline" disabled={busy || (!!revoked && goal.state === "exhausted") || startedWorkers(goal) >= goal.limit}
                  title={startedWorkers(goal) >= goal.limit ? "Edit the goal to raise the total worker limit first." : "Start a new worker for this task. Verified tasks never rerun."} onClick={() => control("retry", j.issue)}>Retry</Button>}
                {j.threadId && goal.state !== "cancelled" && (j.bead ? j.state === "review" : ["decision", "blocked", "review"].includes(j.state)) && <Button size="sm" variant="outline" disabled={busy} onClick={() => control("verify", j.issue)}>{j.bead ? "Verify and close" : "Mark verified"}</Button>}
              </div>
            </div>
            {goal.general && <p className="text-xs text-muted-foreground">
              {taskOwner(goal, j)}{prerequisites(goal, j.issue).length > 0 && ` · after ${prerequisites(goal, j.issue).join(", ")}`}
              {j.attempts?.map((id, i) => <span key={id}> · <button className="underline" onClick={() => open(id)}>attempt {i + 1}</button></span>)}
            </p>}
            {j.bead?.title && <p className="break-words">{j.bead.title}</p>}
            {j.bead?.discoveries?.map((d, i) => <p key={i} className="wrap-anywhere text-xs text-muted-foreground">{d.replace(/^follow_up /, "Follow-up ").replace(/^depends_on /, "Depends on ")}</p>)}
            {j.detail && j.state !== "verified" && <p className="mt-1 line-clamp-3 break-words text-xs text-muted-foreground">{j.detail}</p>}
          </div>)}
        </div>
      </>}
    </Card>
  );
}
