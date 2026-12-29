import { templatesFor, ROLE_CONTEXT, type PromptTemplate } from "@shared/templates";
import { NO_PROJECT, permissionModeLabel, providerOfModel } from "@shared/types";
import { CalendarClock, GitBranch, HardDrive, Pause, Pencil, Play, Plus, Trash2, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { describeCron, WEEKDAYS } from "@shared/schedule";
import type { Project, Schedule, Settings, Thread } from "@shared/types";
import { accountName, automaticBlocked, pickedFor, unusable, type ProviderAccount } from "@shared/accounts";
import { providerLabel, type ProviderId } from "@shared/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { drafts, openDraftKey, scheduleDraftKey, useDraft } from "./drafts";
import { errorText, showError } from "./errors";
import { useKeptForm } from "./keptForm";
import { LoadFailure } from "./LoadFailure";
import { AccountSelect, EffortSelect, FormPage, IconButton, ModelSelect, PermissionSelect, SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { draftAccount, draftFrom, draftInput, draftNextRun, draftRouteError, dropBriefings, moveDraft, NEW_THREAD, newDraft, REPEATS, type ScheduleDraft } from "./scheduleDraft";
import { clockTime, timeAgoPhrase, timeUntil, useMinuteTick } from "./time";

/** Every schedule, kept current from the backend's schedules-changed events, and why they couldn't be loaded. */
function useSchedules(): { schedules: Schedule[] | null; error: string | null; retry: () => void } {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // Only the latest load counts, and an update that arrives during it is newer still.
    let latest = 0;
    // Again after a resync, when an update may have been missed.
    const load = () => {
      const mine = ++latest;
      setError(null);
      window.nimis.listSchedules().then(
        (loaded) => mine === latest && setSchedules(loaded),
        (err) => mine === latest && setError(errorText(err)),
      );
    };
    load();
    const off = window.nimis.onEvent((e) => {
      // An account's settings can change which one a schedule stays on.
      if (e.type === "resync" || e.type === "queue-updated" || e.type === "settings-changed") return load();
      if (e.type !== "schedules-changed") return;
      latest++;
      setError(null);
      setSchedules(e.schedules);
    });
    return () => {
      latest++;
      off();
    };
  }, [attempt]);
  return { schedules, error, retry: () => setAttempt((n) => n + 1) };
}

/** When a schedule runs, in words: "Once, Fri 3:00 PM" or "Weekdays at 9:00 AM". */
function whenText(s: Schedule): string {
  if (s.when.kind === "idle") return "Once when idle";
  return s.when.kind === "once" ? `Once, ${clockTime(s.when.at)}` : describeCron(s.when.cron);
}

/** Which editor is open: a schedule's by its id, or a new one's. Each keeps its own unsaved form. */
const NEW_SLOT = "new";
/** The last two are what someone typed after pressing a briefing button, which older versions had: now an ordinary new schedule. */
const NEW_SLOTS = [NEW_SLOT, "new:Morning briefing", "new:Evening briefing"];
/** The form New schedule opens: one with something typed in it, if any. */
export const newSlot = () => NEW_SLOTS.find(slot => drafts.get(scheduleDraftKey(slot))) ?? NEW_SLOT;
const OPEN_KEY = openDraftKey("schedules");
const WHEN_FIELDS = ["repeat", "onceAt", "time", "minute", "weekday", "cron"] as const;

/** Forgets the open editor if nothing was changed in it, so the page starts from the list again. */
const closeUntouched = () => {
  if (!drafts.get(scheduleDraftKey(drafts.get(OPEN_KEY)))) drafts.save(OPEN_KEY, { text: "" });
};

/** The Schedules page: the list, with an editor for a new or existing schedule above it. */
export function SchedulesView({
  templates,
  templatesLoaded,
  retryTemplates,
  projects,
  threads,
  settings,
  defaultProjectId,
  openThread,
}: {
  templates: PromptTemplate[];
  templatesLoaded: boolean;
  retryTemplates?: () => void;
  projects: Project[];
  threads: Thread[];
  settings: Settings;
  defaultProjectId: string;
  openThread: (threadId: string) => void;
}) {
  const { schedules, error, retry } = useSchedules();
  const roleLabel = (s: Schedule) => {
    if (s.route?.delivery !== "worker") return undefined;
    if (retryTemplates) return "Could not verify role";
    if (!templatesLoaded) return "Loading roles…";
    const role = templatesFor(templates, "role", s.projectId).find(t => t.id === s.route?.roleId);
    return role ? `${role.name} · ${role.id.slice(0, 8)}` : "Role unavailable";
  };
  // Keeps "in 45m" and "5m ago" current, here and in the editor.
  useMinuteTick();
  // Kept with the drafts, so an editor left with something typed in it is open again when the user comes back.
  const [open, setOpen] = useDraft(OPEN_KEY);
  const [editing, setEditing] = useState<{ slot: string; id: string | null; initial: ScheduleDraft } | null>(null);
  const begin = (slot: string) => {
    const project = projects.find(p => p.id === defaultProjectId);
    if (NEW_SLOTS.includes(slot)) return { slot, id: null, initial: newDraft(defaultProjectId, settings, Date.now(), project) };
    // Not until the schedules have loaded.
    const saved = schedules?.find(s => s.id === slot);
    return saved ? { slot, id: slot, initial: draftFrom(saved) } : null;
  };
  if (open !== (editing?.slot ?? "")) {
    const next = open ? begin(open) : null;
    if (next || editing) setEditing(next);
  }
  useEffect(() => {
    dropBriefings();
    closeUntouched();
    return closeUntouched;
  }, []);
  // One deleted while its editor is open keeps what's typed there.
  useEffect(() => {
    if (schedules) drafts.pruneSchedules([...schedules.map(s => s.id), ...(editing?.id ? [editing.id] : [])]);
  }, [schedules, editing?.id]);

  return (
    <FormPage
      title="Schedules"
      subtitle="Prompts Nimis sends by itself: as a new thread each time, or as a message to a thread you pick. A run missed while Nimis was closed happens once when it next starts."
    >
      {editing === null ? (
        <div>
          <Button size="sm" onClick={() => setOpen(newSlot())}>
            <Plus /> New schedule
          </Button>
        </div>
      ) : (
        <ScheduleEditor
          templates={templates}
          templatesLoaded={templatesLoaded}
          retryTemplates={retryTemplates}
          key={editing.slot}
          slot={editing.slot}
          initial={editing.initial}
          scheduleId={editing.id}
          current={schedules?.find(s => s.id === editing.id)}
          projects={projects}
          threads={threads}
          providers={settings.providers}
          settings={settings}
          onDone={() => drafts.get(OPEN_KEY) === editing.slot && setOpen("")}
        />
      )}

      {error ? <LoadFailure text={`Couldn't load your schedules. ${error}`} retry={retry} /> : !schedules && <p role="status">Loading…</p>}
      {schedules?.length === 0 && editing === null && (
        <Card className="items-center gap-2 px-4.5 py-10 text-center text-muted-foreground">
          <CalendarClock className="size-6" />
          <p className="max-w-90 text-sm">No schedules yet. A schedule can start a thread every weekday morning, or remind a thread to check on something tomorrow.</p>
        </Card>
      )}

      {schedules?.map(
        (s) =>
          s.id !== editing?.id && (
            <ScheduleCard roleLabel={roleLabel(s)} key={s.id} schedule={s} projects={projects} threads={threads} accounts={settings.accounts} onEdit={() => setOpen(s.id)} openThread={openThread} />
          ),
      )}
    </FormPage>
  );
}

export function ScheduleCard({
  roleLabel,
  schedule: s,
  projects,
  threads,
  accounts,
  onEdit,
  openThread,
}: {
  roleLabel?: string;
  schedule: Schedule;
  projects: Project[];
  threads: Thread[];
  accounts?: ProviderAccount[];
  onEdit: () => void;
  openThread: (threadId: string) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [running, setRunning] = useState(false);
  const project = projects.find((p) => p.id === s.projectId);
  const target = s.threadId === null ? null : threads.find((t) => t.id === s.threadId);
  const creator = s.creatorId && threads.find(t => t.id === s.creatorId);
  const lastThread = s.lastThreadId === null ? undefined : threads.find((t) => t.id === s.lastThreadId);
  const idle = s.when.kind === "idle";
  const owner = s.route && threads.find(t => t.id === s.route?.primaryId && t.assistantId === s.route?.assistantId);
  const checksReadiness = idle || !!s.route;
  // The one its new threads run on, if that's settled, and what's wrong with it, or with Automatic.
  const accountKey = s.account ?? s.staysOn;
  const account = accounts?.find((a) => a.key === accountKey);
  const done = (!!s.route || s.when.kind !== "cron") && s.nextRunAt === null && !s.paused;
  const accountProblem = done ? null : accountKey ? (account ? unusable(account)?.toLowerCase() : "")
    : s.threadId === null && !s.route && automaticBlocked(providerOfModel(s.model), accounts, () => null) ? "no account is ready" : null;

  const unconfirmed = checksReadiness && s.lastError?.startsWith("Delivery unconfirmed.");
  const runNow = async () => {
    setRunning(true);
    try {
      const thread = await window.nimis.runScheduleNow(s.id);
      if (s.route?.condition === "attention" && s.route.delivery === "thread") {
        toast.success("Sent or queued the prompt. You can send a queued prompt here without clearing unread attention.");
        return;
      }
      toast.success((s.route ? s.route.delivery === "worker" : s.threadId === null) ? "Started a thread." : "Sent or queued the prompt.", { action: { label: "Open", onClick: () => openThread(thread.id) } });
    } catch (err) {
      showError(err);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card className="gap-1.5 px-4.5 py-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium">{s.name}</span>
            {s.queuedThreadId && <Badge variant="secondary">Queued</Badge>}
            {s.paused && <Badge variant="secondary">Paused</Badge>}
            {(unconfirmed || (done && !s.queuedThreadId)) && <Badge variant="secondary">{s.launching ? "Starting worker" : unconfirmed ? "Unconfirmed" : s.lastError?.startsWith("Skipped") ? "Skipped" : s.lastError ? "Failed" : "Dispatched"}</Badge>}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {whenText(s)} · {project?.name ?? "Unknown project"} ·{" "}
            {s.route && creator && <><button type="button" className="underline" onClick={() => openThread(creator.id)}>Creator {creator.title} · {creator.id.slice(0, 8)}</button> · </>}
            {s.route && <>Owner {owner ? `${owner.title} · ${owner.id.slice(0, 8)}` : "unavailable"} · {s.route.delivery === "worker" ? `New ${s.workspace} worker · ${roleLabel}` : s.route.delivery === "assistant" ? "Assistant conversation" : "Thread delivery"}
              {s.route.condition === "attention" && " · Needs attention"}{s.threadId && " · "}</>}
            {s.route && !s.threadId ? null : s.threadId === null ? (
              `new ${s.workspace} thread`
            ) : target ? (
              <button type="button" className="underline-offset-2 hover:underline" onClick={() => openThread(target.id)}>
                {s.route && s.route.delivery !== "thread" ? "watching" : "to"} “{target.title}”
              </button>
            ) : (
              s.route && s.route.delivery !== "thread" ? "watching a deleted thread" : "to a deleted thread"
            )}
            {(accountKey || accountProblem) && <> · <span className={cn(accountProblem != null && "text-warning")}>{[accountKey ? accountName(accountKey, accounts) : "Automatic", accountProblem].filter(Boolean).join(": ")}{accountProblem != null && ", so this won't run"}</span></>}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {(!idle || s.route) && <IconButton label="Run now" onClick={() => void runNow()} disabled={running || !!s.launching || !!unconfirmed}>
            <Zap />
          </IconButton>}
          <IconButton label={s.paused ? "Resume" : "Pause"} onClick={() => window.nimis.setSchedulePaused(s.id, !s.paused).catch(showError)} disabled={done}>
            {s.paused ? <Play /> : <Pause />}
          </IconButton>
          <IconButton label="Edit" onClick={onEdit} disabled={checksReadiness && done}>
            <Pencil />
          </IconButton>
          <IconButton label="Delete" onClick={() => setDeleting(true)}>
            <Trash2 />
          </IconButton>
        </div>
      </div>
      <p className="line-clamp-2 text-xs whitespace-pre-wrap text-muted-foreground/80">{s.prompt}</p>
      <div className="flex flex-wrap gap-x-4 text-xs">
        {s.nextRunAt !== null && (
          <span>
            {checksReadiness ? "Next check" : accountProblem != null ? "Next try" : "Next run"} {clockTime(s.nextRunAt)} <span className="text-muted-foreground">(in {timeUntil(s.nextRunAt)})</span>
          </span>
        )}
        {!s.launching && s.lastRunAt !== null && (
          <span className="text-muted-foreground">
            {s.lastError && (!checksReadiness || done || unconfirmed || s.lastError.startsWith("Skipped:")) ? "Last attempted" : "Last dispatched"} {timeAgoPhrase(s.lastRunAt)}
            {lastThread && s.lastError === null && (
              <>
                {" · "}
                <button type="button" className="text-foreground underline-offset-2 hover:underline" onClick={() => openThread(lastThread.id)}>
                  {lastThread.title}
                </button>
              </>
            )}
          </span>
        )}
      </div>
      {s.queuedThreadId && <p className="text-xs">
        {idle && "This follow-up needs idle conversations and resumed queues. "}
        {!idle && s.queuedAttentionId && <>
          <button type="button" className="underline" disabled={running} onClick={async () => {
            setRunning(true);
            try {
              await window.nimis.sendQueuedMessage(s.queuedAttentionId!, "scheduled");
              toast.success("Sent the queued prompt.");
            } catch (err) {
              showError(err);
            } finally {
              setRunning(false);
            }
          }}>Send queued prompt</button> while idle. This leaves any queue pause in place.{" "}
        </>}
        <button type="button" className="underline" onClick={() => openThread(s.queuedThreadId!)}>View queued prompt</button>
        {s.paused && ". Resuming this schedule only affects future runs."}
        {s.route?.condition === "attention" && s.route.delivery === "thread" && " Opening this thread clears unread attention and may hold the prompt."}
      </p>}
      {s.reviewQueue && <p className="text-xs">
        An earlier prompt is still queued. <button type="button" className="underline" onClick={() => openThread(s.reviewQueue!)}>Open the conversation</button>
        {s.route || s.creatorId ? " to remove it and resume the queue." : " to remove it. Otherwise it will still run."}
      </p>}
      {creator && creator.settledAt !== null && (!done || s.lastError || s.queuedThreadId) && (
        <p className="text-xs">
          Unsettle the creator{" "}
          <button type="button" className="underline" onClick={() => openThread(creator.id)}>{creator.title}</button>.
          {s.queuedThreadId && " Then resume the recipient’s queue if paused."}
          {s.route && s.paused && (s.when.kind === "once" ? " Edit the time if it has passed, then choose Resume." : " Choose Resume for future checks.")}
          {!s.route && !s.queuedThreadId && s.paused && (s.when.kind === "cron" ? " Choose Resume for future runs." : " Choose Run now or edit the time if it has passed.")}
          {!s.route && !s.queuedThreadId && s.lastError && " Choose Run now to retry."}
        </p>
      )}
      {s.skippedAt != null && <p className="text-xs">Skipped while paused from {clockTime(s.skippedAt)}. Use Run now to catch up.</p>}
      {s.lastError && <p className="text-xs text-destructive">{!checksReadiness && "Last run didn't happen: "}{s.lastError}</p>}

      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this schedule?</AlertDialogTitle>
            <AlertDialogDescription>"{s.name}" won't run again. Threads it already started are kept.
              {((s.reviewQueue || s.queuedThreadId) && (s.route || s.creatorId)) && " Remove outdated prompts from the queue to let other messages through."}
              {(s.queuedThreadId || s.reviewQueue) && !s.route && !s.creatorId && " The queued prompt will still run unless you remove it from the queue."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => window.nimis.deleteSchedule(s.id).catch(showError)}>
              Delete schedule
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function ScheduleEditor({
  templates,
  templatesLoaded,
  retryTemplates,
  slot,
  initial,
  scheduleId,
  current,
  projects,
  threads,
  providers,
  settings,
  onDone,
}: {
  templates: PromptTemplate[];
  templatesLoaded: boolean;
  retryTemplates?: () => void;
  slot: string;
  initial: ScheduleDraft;
  scheduleId: string | null;
  current?: Schedule;
  projects: Project[];
  threads: Thread[];
  providers: readonly ProviderId[];
  settings: Settings;
  onDone: () => void;
}) {
  // Of a saved schedule only what the user changed is kept; the rest follows the schedule. When it runs is one choice.
  const { form: kept, change: setDraft, forget, save: saveKept, saving } = useKeptForm(scheduleDraftKey(slot), initial, scheduleId === null || WHEN_FIELDS);
  // The project can be removed while the form is kept.
  const homeless = projects.some(p => p.id !== NO_PROJECT) && kept.projectId !== NO_PROJECT && !projects.some(p => p.id === kept.projectId);
  const draft = homeless ? { ...kept, projectId: initial.projectId, target: initial.target } : kept;
  const set = <K extends keyof ScheduleDraft>(key: K, value: ScheduleDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const assistants = threads.filter(t => t.assistant && t.assistantId && !t.assistantDisabled && t.settledAt === null);
  const route = draft.route;
  const fixedOwner = !!(current?.creatorId && current.route);
  const owner = route && assistants.find(t => t.id === route.primaryId && t.assistantId === route.assistantId);
  // The threads it can write to: the project's open ones, and the one it writes to now, wherever that is.
  const targets = threads.filter(t => t.projectId === draft.projectId &&
    (route || draft.repeat === "idle" ? !t.assistant && t.settledAt === null : t.settledAt === null || t.id === initial.target));
  const next = draftNextRun(draft, Date.now(), current);
  const input = draftInput(draft);
  const idle = draft.repeat === "idle";
  const target = targets.find(t => t.id === draft.target);
  if (input?.route && owner) {
    input.permissionMode = owner.permissionMode;
    input.route = { ...input.route, provider: owner.provider, targetMode: target?.permissionMode ?? null };
  } else if (idle && input && target) input.permissionMode = target.permissionMode;
  const roles = templatesFor(templates, "role", draft.projectId);
  const worker = route?.delivery === "worker";
  const role = roles.find(r => r.id === route?.roleId);
  const routeError = draftRouteError(draft, current, owner, target) ??
    (!worker ? null : retryTemplates ? "Worker roles unavailable." : !templatesLoaded ? "Loading roles…" :
      !role ? "Choose an available role for this project." : null);
  const repeats = scheduleId ? REPEATS.filter(r => (r.value === "idle") === (initial.repeat === "idle")) : REPEATS;

  const save = async () => {
    if (!input || routeError) return;
    // Sent from here even if the page is left meanwhile.
    await saveKept(() => (scheduleId ? window.nimis.updateSchedule(scheduleId, input) : window.nimis.createSchedule(input)), onDone).catch(showError);
  };

  return (
    <Card className="gap-0 py-0">
      <fieldset disabled={saving} className="contents disabled:pointer-events-none">
      <SettingRow id="schedule-prompt" stacked title="Prompt" description="Sent as you'd send it: the first message of a new thread, or a message to the thread you pick.">
        <Textarea id="schedule-prompt" rows={4} autoFocus placeholder={draft.projectId === NO_PROJECT ? "What should this task do?" : "Check my open PRs for review comments and address them."} value={draft.prompt} onChange={(e) => set("prompt", e.target.value)} />
      </SettingRow>
      <SettingRow id="schedule-name" title="Name" description="What the list calls it. Left empty, it's named after the prompt.">
        <Input id="schedule-name" value={draft.name} placeholder="Named after the prompt" onChange={(e) => set("name", e.target.value)} />
      </SettingRow>
      {(route || (!scheduleId && assistants.length > 0)) && (
        <SettingRow id="schedule-owner" title="Owner" description={owner
          ? `Uses ${providerLabel(owner.provider)} with ${permissionModeLabel(owner.permissionMode)}. Follows provider changes. Higher permissions or a different browser profile pause delivery. ${idle ? "Waits for idle conversations with empty queues." : worker ? "Each run can start a worker while the assistant is busy." : "Messages queue once if the recipient is busy."}`
          : fixedOwner ? "The original assistant is unavailable. Restore it or create a new schedule." : "Choose an assistant to own this follow-up."}>
          <OptionSelect id="schedule-owner" label="Owner" disabled={fixedOwner} value={route?.primaryId ?? "none"}
            options={[...(!scheduleId ? [{ value: "none", label: "No assistant" }] : []),
              ...assistants.map(t => ({ value: t.id, label: `${t.title} · ${t.id.slice(0, 8)}` }))]}
            onChange={id => {
              const selected = assistants.find(t => t.id === id);
              if (id === "none") set("route", undefined);
              else if (selected?.assistantId) set("route", { assistantId: selected.assistantId, primaryId: id, provider: selected.provider, targetMode: null,
                roleId: route?.roleId, delivery: route?.delivery ?? "assistant", condition: route?.condition ?? "ready" });
            }} />
        </SettingRow>
      )}
      <SettingRow id="schedule-project" title="Project" description={fixedOwner ? "Create another schedule to change the assistant or project." : "Where its threads run."}>
        <OptionSelect
          id="schedule-project"
          disabled={fixedOwner}
          label="Project"
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
          value={draft.projectId}
          onChange={(projectId) => setDraft((d) => ({
            ...d,
            // Only a new schedule follows project defaults. A saved one keeps its choices.
            ...(scheduleId === null && moveDraft(d, settings, projects.find(p => p.id === d.projectId), projects.find(p => p.id === projectId))),
            projectId, target: NEW_THREAD,
          }))}
        />
      </SettingRow>
      <SettingRow id="schedule-target" title={route ? "Watch thread" : "Sends to"} description={route ? "Choose a thread to check before delivery." : "A new thread each time it runs, or a message to an existing thread."}>
        <OptionSelect
          id="schedule-target"
          label={route ? "Watch thread" : "Sends to"}
          options={[{ value: NEW_THREAD, label: route ? "No watched thread" : "A new thread" }, ...targets.map((t) => ({ value: t.id, label: t.title }))]}
          value={draft.target}
          onChange={(v) => set("target", v)}
        />
      </SettingRow>
      {route && <>
        <SettingRow title="Condition" description="Optionally require unread attention on the watched thread.">
          <OptionSelect label="Condition" value={route.condition} options={[{ value: "ready", label: "Ready" }, { value: "attention", label: "Ready and needs attention" }]} onChange={condition => set("route", { ...route, condition })} />
        </SettingRow>
        <SettingRow title="Delivery" description={<>
          {worker && "Start a fresh worker each time. "}
          {target && `Watched thread uses ${permissionModeLabel(target.permissionMode)}. Increasing its permissions pauses delivery. `}
          No phone delivery.
        </>}>
          <OptionSelect label="Delivery" value={route.delivery} options={[{ value: "assistant", label: "Assistant conversation" }, { value: "thread", label: "Watched thread" }, { value: "worker", label: "New worker" }]} onChange={delivery => set("route", { ...route, delivery, roleId: undefined })} />
        </SettingRow>
        {worker && <SettingRow title="Worker role" description={`Schedules use the latest role instructions with your selected workspace and the owner’s provider, model, effort and permission mode. The worker uses the destination’s ordinary access and browser profile. ${ROLE_CONTEXT}`}>
          {retryTemplates ? <p role="alert">Could not load roles. <Button size="sm" variant="outline" onClick={retryTemplates}>Retry</Button></p> :
            !templatesLoaded ? <p role="status">Loading roles…</p> :
            roles.length ? <OptionSelect label="Worker role" value={role?.id ?? "none"}
            options={[{ value: "none", label: "Choose a role" }, ...roles.map(r => ({ value: r.id, label: `${r.name} · ${r.id.slice(0, 8)}` }))]}
            onChange={id => set("route", { ...route, roleId: id === "none" ? undefined : id })} /> :
            <p className="text-xs">None for this project yet. To make one, open a new thread on this computer, press the page button beside the paperclip, and choose Manage templates and roles.</p>}
        </SettingRow>}
      </>}
      {(worker || (!route && draft.target === NEW_THREAD)) && (
        <SettingRow title="New thread" description={worker ? "Where the worker runs." : "Where it runs, and its model, account, permission mode and reasoning effort. Tool approvals can pause a scheduled run."}>
          <div className="flex flex-col gap-2">
            {draft.projectId === NO_PROJECT ? <p className="text-xs">Each new thread runs in its own folder without Git.</p> : <ToggleGroup type="single" variant="outline" size="sm" value={draft.workspace} onValueChange={(v) => v && set("workspace", v as ScheduleDraft["workspace"])} aria-label="Where the thread runs">
              <ToggleGroupItem value="worktree" className="gap-1.5 text-xs">
                <GitBranch className="size-3.5" /> Worktree
              </ToggleGroupItem>
              <ToggleGroupItem value="local" className="gap-1.5 text-xs">
                <HardDrive className="size-3.5" /> Local
              </ToggleGroupItem>
            </ToggleGroup>}
            {!worker && <>
            <ModelSelect value={draft.model} onChange={(v) => set("model", v)} providers={providers} />
            <AccountSelect provider={providerOfModel(draft.model)} accounts={settings.accounts} staysOn={pickedFor(providerOfModel(draft.model), current?.staysOn)} value={draftAccount(draft)} onChange={(v) => set("account", v)} />
            <PermissionSelect provider={providerOfModel(draft.model)} value={draft.permissionMode} onChange={(v) => set("permissionMode", v)} />
            <EffortSelect value={draft.effort} onChange={(v) => set("effort", v)} />
            </>}
          </div>
        </SettingRow>
      )}
      <SettingRow id="schedule-repeat" title="When" description="In this computer's time zone.">
        <div className="flex flex-col gap-2">
          <OptionSelect id="schedule-repeat" label="Repeat" options={repeats} value={draft.repeat} onChange={(v) => set("repeat", v)} />
          {draft.repeat === "once" && <Input type="datetime-local" aria-label="Date and time" value={draft.onceAt} onChange={(e) => set("onceAt", e.target.value)} />}
          {draft.repeat === "hourly" && (
            <div className="flex items-center gap-2 text-sm">
              At
              <Input type="number" min={0} max={59} aria-label="Minutes past the hour" className="w-20" value={draft.minute} onChange={(e) => set("minute", Number(e.target.value))} />
              minutes past
            </div>
          )}
          {draft.repeat === "weekly" && (
            <OptionSelect label="Day" options={WEEKDAYS.map((d, i) => ({ value: String(i), label: d }))} value={String(draft.weekday)} onChange={(v) => set("weekday", Number(v))} />
          )}
          {(draft.repeat === "daily" || draft.repeat === "weekdays" || draft.repeat === "weekly") && (
            <Input type="time" aria-label="Time" value={draft.time} onChange={(e) => set("time", e.target.value)} />
          )}
          {draft.repeat === "custom" && (
            <Input aria-label="Cron expression" className="font-mono" placeholder="0 9 * * 1-5" value={draft.cron} onChange={(e) => set("cron", e.target.value)} />
          )}
          <p className={routeError || "error" in next ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {routeError || ("error" in next ? next.error : route ? `Next check ${clockTime(next.at)}` : idle ? (
              target ? `Checks every minute. Sends once when idle, awake and the queue is empty. Uses up to ${permissionModeLabel(target.permissionMode)}. Increased permissions pause delivery.` : "Choose an active thread."
            ) : `Next run ${clockTime(next.at)} (in ${timeUntil(next.at)})`)}
          </p>
        </div>
      </SettingRow>
      </fieldset>
      {current?.creatorId && <p className="px-4.5 pb-3 text-xs text-muted-foreground">Saving here puts future edits under your control. The creating thread can no longer manage this schedule.</p>}
      <div className="flex justify-end gap-2 border-t px-4.5 py-3">
        <Button variant="ghost" size="sm" onClick={() => { forget(); onDone(); }}>
          Cancel
        </Button>
        <Button size="sm" disabled={!input || !!routeError || (idle && !target) || "error" in next || saving} onClick={() => void save()}>
          {scheduleId ? "Save" : "Create schedule"}
        </Button>
      </div>
    </Card>
  );
}
