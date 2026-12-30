import { type AccountKey, accountProvider } from "@shared/accounts";
import { ownWords } from "@shared/messageRefs";
import { type ProviderId, providerLabel, providerOfModel } from "@shared/providers";
import { statSync } from "node:fs";
import type { RequestedFollowUp } from "./scheduleTools";
import { isOrdinary } from "@shared/privacy";
import { checkCommand, NO_PROJECT, needsAttention } from "@shared/types";
import { FOLLOW_UP_FOR, withSenderNote } from "@shared/threadRefs";
import { parsePermissionMode, startsWithCompact, permissionWithin, type PermissionMode } from "@shared/types";
import { createHash, randomUUID } from "node:crypto";
import { nextRun, nextRunOrError, pendingScheduleCheck, sameScheduleTask } from "@shared/schedule";
import { EFFORT_LEVELS, type BackendEvent, type CreateThreadInput, type Schedule, type ScheduleInput, type ScheduledInput, type Thread } from "@shared/types";
import { rolePrompt, type PromptTemplate } from "@shared/templates";
import type { Store, StoredQueuedMessage } from "./db";

/** Compare directory identity without exposing local paths through tool errors. */
export function scheduleDirectory(path: string) {
  try {
    const stat = statSync(path, { bigint: true });
    if (stat.isDirectory()) return [stat.dev, stat.ino];
  } catch { /* A moved or inaccessible destination cannot receive work. */ }
  throw new Error("Follow-up directory unavailable.");
}

const ALLOCATING = "|allocating";
const directoryKey = (path: string) => scheduleDirectory(path).join(":");

// Legacy schedules also captured a managed grant revision. Ignore only a
// canonical nonnegative revision, keeping the exact browser revision and profile.
function browserRevision(saved: string) {
  if (typeof saved !== "string") return;
  const grant = saved.split(":", 1)[0];
  if (!Number.isSafeInteger(Number(grant)) || Number(grant) < 0 || String(Number(grant)) !== grant) return;
  return "0" + saved.slice(grant.length);
}

const USER_HINT = " If it's the user's and they asked you to change it, pass userRequested.";

/** General tasks have independent folders and never share repository authority. */
export function sameRepository(callerId: string, destinationId: string): boolean {
  return destinationId !== NO_PROJECT && callerId === destinationId;
}

/** The longest delay setTimeout takes; a wait any longer is done in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export class CreatorOffline extends Error {}

type PairedCreator = { inbound?: boolean; id: string; permissionMode: PermissionMode; followUpError?: string };
type CreatorStatus = Omit<PairedCreator, "id"> | { error: string; revoked?: boolean };

// Keep the pairing in the delegation key, but attribute delivered input to the actual thread.
function sender(owner: string) {
  return owner.startsWith("paired:") ? owner.split(":")[2] : owner;
}

type Delegation = { owner: string; ceiling: PermissionMode };

/** What settles the account of a schedule's new threads. */
export type StartsThreads = Pick<Schedule, "creatorId" | "model"> & Pick<ScheduleInput, "threadId" | "route">;

/** Whether each run starts a new thread. */
export const startsThreads = (s: Pick<ScheduleInput, "threadId" | "route">): boolean => (s.route ? s.route.delivery === "worker" : s.threadId === null);

/** What the scheduler needs from the backend to run a schedule. */
export interface ScheduleHost {
  now(): number;
  getThread(id: string): Thread | undefined;
  /** Starts a new thread; throws if it can't (work is stopped at the usage limit, the project is gone…). */
  createThread(input: CreateThreadInput, scheduled: ScheduledInput, owner?: string, recheck?: () => void, creatorId?: string, action?: "run"): Promise<Thread>;
  /** False waits for transient work, an exception pauses for user review. */
  followUpReady(thread: Thread, requireIdle: boolean, queuedId?: string, continuing?: string): boolean;
  /** Throws unless new threads can run with the model on the account. */
  checkAccount(account: AccountKey, model: string): void;
  /** The account a thread's work on the provider has to stay on, if there is one. */
  keptAccount(threadId: string | undefined, provider: ProviderId): AccountKey | undefined;
  /** The account a schedule's new threads have to stay on, like other work of the thread that set it up, if there is one. */
  staysOn(schedule: StartsThreads): AccountKey | undefined;
  /** Whether the thread, or a worker it starts for `worker`, can't work until a usage limit resets. Throws when its account can't be used, which the user has to change. */
  usageStopped(thread: Thread, worker?: Schedule): boolean;
  recovering(id: string): boolean;
  followUpInput(request: RequestedFollowUp): ScheduleInput;
  inbound?(id: string): boolean;
  scheduleCreator?(trust: string, thread: string, action?: "write" | "run"): Promise<CreatorStatus | undefined>;
  scheduleLinked?(trust: string): boolean;
  checkParticipants(creator: Thread | undefined, assistant?: Thread, target?: Thread | null, continuing?: string): void;
  workerRoles(owner: string, project: string): PromptTemplate[];
  assistantRevision(home: string, primary: string): string;
  /** Sends a message to a thread as the user would; throws if it can't. */
  sendMessage(threadId: string, text: string, owner?: string, scheduled?: ScheduledInput): void;
}

/** A schedule's thread was deleted: every run would fail the same way, so the schedule is paused. */
class ThreadGoneError extends Error {
  constructor() {
    super("Its thread was deleted, so the schedule was paused. Edit it to pick another thread (or to start a new one each time), then resume it.");
  }
}

/**
 * A schedule's next run after `now`, or null if it has none. Never `now` or earlier, whatever the
 * cron reading gives, so a mistake there can't make it run again and again.
 */
function safeNextRun(s: Schedule, now: number): number | null {
  try {
    const next = nextRun(s.when, now);
    return next !== null && next > now ? next : null;
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Keeps the schedules (see Schedule) and runs each when it comes due: as a new thread, or a message
 * to an existing one, made the same way the user would make it, so the usage stop and everything else
 * that guards those applies. One that came due while nimis was closed runs once at launch, however
 * many runs it missed; its next run is worked out from then.
 */
export class Scheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private store: Store,
    private emit: (event: BackendEvent) => void,
    private host: ScheduleHost,
    /** False leaves the timer off; tests call runDue() themselves. */
    private useTimer = true,
  ) {}

  private readonly running = new Set<string>();

  // Authority exists only for synchronous checks. Never carry it across timers or async setup.
  private readonly creators: PairedCreator[] = [];

  asCreator<T>(creator: PairedCreator, run: () => T) {
    this.creators.unshift(creator);
    try { return run(); }
    finally { this.creators.shift(); }
  }

  /** A user-requested edit can involve both a paired caller and a different paired creator. */
  async withOwner<T>(id: string, run: () => T, routesOnly = false) {
    // App edits and resumes bind only assistant routes. Regular schedules recheck at dispatch.
    if (routesOnly && !this.must(id).route) return run();
    const owner = this.store.scheduleDelegation(id)?.owner;
    const caller = this.creators[0];
    if (!owner?.startsWith("paired:") || caller?.id === owner) return run();
    const revision = this.must(id).updatedAt;
    const authorized = await this.refreshCreator(owner, run);
    // A different caller can have stopped or lost write authority during the owner lookup.
    const check = caller ? await this.refreshCreator(caller.id, authorized, "write") : authorized;
    if (this.must(id).updatedAt !== revision) throw new Error("Schedule changed. Refresh list_schedules.");
    return check();
  }

  async refreshCreator<T>(owner: string, run: () => T, action?: "write" | "run") {
    const status = await this.liveCreator(owner, action);
    if (!status) throw new CreatorOffline("Schedule creator offline.");
    if ("error" in status) throw new Error(status.error);
    return () => {
      if (this.stopped) throw new Error("Scheduler stopped.");
      return this.asCreator({ ...status, id: owner }, run);
    };
  }

  creatorStatus(id: string): CreatorStatus {
    const t = this.host.getThread(id);
    if (!t || !isOrdinary(t)) return { error: "Scheduling requires an active owner and an accessible repository project." };
    if (t.settledAt !== null) return { error: "Skipped: this schedule needed an active owner. Its creator was settled." };
    const inbound = this.host.inbound?.(id);
    try {
      this.host.checkParticipants(t);
      return { inbound, permissionMode: t.permissionMode };
    } catch (error) {
      return { inbound, permissionMode: t.permissionMode, followUpError: errorMessage(error) };
    }
  }

  private participants(creator: Thread | PairedCreator, assistant?: Thread, target?: Thread | null, continuing?: string) {
    if ("settledAt" in creator) return this.host.checkParticipants(creator, assistant, target, continuing);
    if (creator.followUpError) throw new Error(creator.followUpError);
    this.host.checkParticipants(undefined, assistant, target, continuing);
  }

  private owner(id: string, projectId: string) {
    const paired = this.creators.find(c => c.id === id);
    const owner = paired && this.host.scheduleLinked?.(id.split(":")[1]) ? paired : this.host.getThread(id);
    const project = this.store.getProject(projectId);
    if (owner && "settledAt" in owner && owner.settledAt !== null) throw new Error("Skipped: this schedule needed an active owner. Its creator was settled.");
    if (!owner || (projectId !== NO_PROJECT && (!project || project.assistant))) {
      throw new Error("Scheduling requires an active owner and an accessible repository project.");
    }
    return owner;
  }

  private checkVisibility(owner: string, input: ScheduleInput) {
    if (owner.startsWith("paired:") && input.threadId && this.store.isHiddenFromComputers(input.threadId))
      throw new Error("Scheduled thread hidden from the computer that scheduled this.");
  }

  private authorize(ownerId: string, ceiling: PermissionMode, input: ScheduleInput, userRequested = false): void {
    if (input.route !== undefined) throw new Error("Assistant routes require the schedule editor.");
    if (input.when.kind === "idle" && !userRequested) throw new Error("Idle follow-ups without an assistant are the user's. If the user asked for one, pass userRequested; otherwise use a once or cron time, or an assistant follow-up with primaryId.");
    this.checkVisibility(ownerId, input);
    const owner = this.owner(ownerId, input.projectId);
    if (input.threadId === null && "inbound" in owner && owner.inbound)
      throw new Error("Paired workers cannot delegate again. Ask the lead to create any additional threads.");
    if (startsWithCompact(input.prompt)) throw new Error("Cannot schedule compaction.");
    const target = input.threadId === null ? undefined : this.host.getThread(input.threadId);
    if (input.threadId !== null && (!target || target.assistant || target.projectId !== input.projectId || target.settledAt !== null)) {
      throw new Error("Choose an active non-assistant thread in this project.");
    }
    if (!permissionWithin(input.permissionMode, owner.permissionMode) || !permissionWithin(input.permissionMode, ceiling) ||
        (target && !permissionWithin(target.permissionMode, input.permissionMode))) {
      throw new Error("The schedule or target exceeds delegated permissions.");
    }
  }

  /** Every schedule in the project, in full: the user chose not to keep schedules private from agents. */
  listFor(owner: string, projectId: string) {
    this.owner(owner, projectId);
    return this.list().flatMap((s) => {
      if (s.projectId !== projectId) return [];
      const d = this.store.scheduleDelegation(s.id);
      const managed = d?.owner === owner && !d.edited;
      return {
        id: s.id, projectId, managed, user: !d || !!d.edited, name: s.name, prompt: s.prompt, when: s.when,
        paused: s.paused, ...(s.queuedThreadId && { queued: true }), nextRunAt: s.nextRunAt, lastRunAt: s.lastRunAt, failed: s.lastError !== null, lastError: s.lastError,
        updatedAt: s.updatedAt, threadId: s.threadId, lastThreadId: s.lastThreadId, permissionMode: s.permissionMode,
        // Also how a stored list is recognized as naming a hidden thread's schedule (see DesktopView).
        ...(s.creatorId && s.creatorId !== owner && !s.creatorId.startsWith("paired:") && { creatorId: s.creatorId }),
        // An assistant follow-up runs with its assistant's current model and effort, so its stored ones would mislead.
        workspace: s.workspace, ...(!s.route && { model: s.model, effort: s.effort }),
        ...(s.route && { primaryId: s.route.primaryId, delivery: s.route.delivery, condition: s.route.condition,
          roleId: s.route.roleId, launching: !!s.launching }),
        ...(s.skippedAt ? { skippedAt: s.skippedAt } : {}),
        ...(s.lastError?.startsWith("Skipped") ? { skipped: true } : {}),
      };
    });
  }

  /**
   * Any schedule in any project, for changing at the user's request: the user's own (created or edited
   * by them, assistant follow-ups included) and other agents'.
   */
  private requestedSchedule(id: string, owner: string, expected: number) {
    const d = this.store.scheduleDelegation(id);
    if (d && d.owner === owner && !d.edited) return this.managed(id, owner, expected).s;
    const s = this.store.getSchedule(id);
    if (!s) throw new Error("No schedule with that id. Refresh list_schedules.");
    const caller = this.owner(owner, s.projectId);
    // Assistant follow-ups take the same participants as their own managed changes.
    if (s.route) this.participants(caller);
    if (s.updatedAt !== expected || this.running.has(id)) throw new Error("Schedule changed or running. Refresh list_schedules.");
    return s;
  }

  private managed(id: string, owner: string, expected: number, hint = "") {
    const d = this.store.scheduleDelegation(id);
    if (!d || d.owner !== owner || d.edited) throw new Error(`This thread cannot manage that schedule.${hint}`);
    const s = this.must(id);
    if (s.route) this.participants(this.owner(owner, s.projectId));
    else this.authorize(owner, d.ceiling, s);
    if (s.updatedAt !== expected || this.running.has(id)) throw new Error("Schedule changed or running. Refresh list_schedules.");
    return { s, ceiling: d.ceiling };
  }

  private unique(input: ScheduleInput, except?: string, creator?: string): void {
    if (this.list().some(s => {
      if (s.id === except || s.projectId !== input.projectId || s.threadId !== input.threadId ||
          s.prompt !== input.prompt || (!s.paused && !s.launching && !s.queuedThreadId && s.nextRunAt === null)) return false;
      if (!input.route) return !s.route;
      return s.creatorId === creator && !this.store.scheduleDelegation(s.id)?.edited &&
        s.route?.primaryId === input.route.primaryId && s.route.delivery === input.route.delivery && s.route.roleId === input.route.roleId;
    })) {
      throw new Error("A schedule already sends that prompt to this destination. Check list_schedules.");
    }
  }

  // Never accept a caller-built route or access revision. Resolve the exact
  // primary, then let assistantRoute check the home and live access.
  private requested(input: ScheduleInput | RequestedFollowUp): ScheduleInput {
    if ("primaryId" in input) return this.host.followUpInput(input);
    if (input.route !== undefined) throw new Error("Raw assistant routes require the schedule editor.");
    return input;
  }

  createFor(owner: string, requestId: string, request: ScheduleInput | RequestedFollowUp, userRequested = false) {
    const caller = this.owner(owner, request.projectId);
    const input = this.requested(request);
    if (!input.route) this.authorize(owner, caller.permissionMode, input, userRequested);
    // An idle follow-up without an assistant is the user's, as if they made it in Schedules. A retry finds the first.
    if (!input.route && input.when.kind === "idle") {
      this.unique(input);
      return this.create(input);
    }
    return this.create(input, { owner, ceiling: caller.permissionMode, requestId });
  }

  /**
   * `userRequested` extends this to every schedule (see requestedSchedule), and rebinds an assistant
   * follow-up to increased permission modes within the existing caps.
   */
  updateFor(owner: string, id: string, expected: number, request: ScheduleInput | RequestedFollowUp, userRequested = false) {
    const d = this.store.scheduleDelegation(id);
    if (userRequested && !(d && d.owner === owner && !d.edited)) {
      const s = this.requestedSchedule(id, owner, expected);
      if (s.projectId !== request.projectId) throw new Error("Cannot change project.");
      const input = this.keepAccount(owner, s, this.requested(request));
      const caller = this.owner(owner, s.projectId);
      if (!input.route) {
        this.authorize(owner, caller.permissionMode, input, true);
        // It still runs as its creator (see start), so it must fit the creator's limits too.
        if (d) this.authorize(d.owner, d.ceiling, input, true);
      }
      // Assistant follow-ups run as their assistant; keep that within the caller's permissions too.
      else if (!permissionWithin(input.permissionMode, caller.permissionMode)) throw new Error("The schedule or target exceeds delegated permissions.");
      return this.update(id, input, false, true);
    }
    const { s, ceiling } = this.managed(id, owner, expected, USER_HINT);
    if (s.projectId !== request.projectId) throw new Error("Cannot change project.");
    const input = this.keepAccount(owner, s, this.requested(request));
    if (!input.route) this.authorize(owner, ceiling, input);
    return this.update(id, input, true, userRequested);
  }

  /**
   * An agent can't pick a schedule's account, nor make a change that the user's pick wouldn't outlast. One whose
   * own work stays on an account can't write what another one is sent, nor have what a schedule sends go to
   * another one, as it may have written that in an earlier change.
   */
  private keepAccount(caller: string, s: Schedule, input: ScheduleInput): ScheduleInput {
    const provider = providerOfModel(input.model);
    const next = { ...s, route: undefined, ...input };
    const redirected = !startsThreads(s) || provider !== providerOfModel(s.model);
    const own = startsThreads(next) && (redirected || input.prompt.trim() !== s.prompt) ? this.host.keptAccount(caller, provider) : undefined;
    if (own && own !== (s.account ?? this.host.staysOn(next))) {
      throw new Error("This thread's work stays on its account, and this schedule doesn't. Ask the user to make this change in Schedules.");
    }
    if (s.account && (input.threadId !== null || provider !== accountProvider(s.account))) {
      throw new Error(`The user picked a ${providerLabel(accountProvider(s.account))} account for this schedule's new threads. Ask them to make this change in Schedules.`);
    }
    return { ...input, account: s.account };
  }

  /** `userRequested` extends this to every schedule. */
  pauseFor(owner: string, id: string, expected: number, paused: boolean, userRequested = false) {
    const s = userRequested ? this.requestedSchedule(id, owner, expected) : this.managed(id, owner, expected, USER_HINT).s;
    // Resuming another agent's schedule mustn't bring back runs above the caller's own mode.
    const d = this.store.scheduleDelegation(id);
    if (!paused && d && !d.edited && d.owner !== owner && !permissionWithin(s.permissionMode, this.owner(owner, s.projectId).permissionMode)) {
      throw new Error("The schedule or target exceeds delegated permissions.");
    }
    if (!paused) this.unique(s, id, owner);
    return this.setPaused(id, paused);
  }

  deleteFor(owner: string, id: string, expected: number, userRequested = false) {
    if (userRequested) this.requestedSchedule(id, owner, expected);
    else this.managed(id, owner, expected, USER_HINT);
    this.delete(id);
  }

  async runFor(owner: string, id: string, expected: number) {
    const dispatch = () => this.dispatchManaged(owner, id, expected);
    if (owner.startsWith("paired:")) return (await this.refreshCreator(owner, dispatch, "run"))();
    return dispatch();
  }

  private dispatchManaged(owner: string, id: string, expected: number) {
    const { s } = this.managed(id, owner, expected);
    if (s.route) return this.runFollowUpNow(s, "agent");
    if (s.nextRunAt !== null && s.nextRunAt <= this.host.now()) throw new Error("Already due.");
    // Consume this revision before dispatch, even on failure or a restart.
    const claimed = { ...s, updatedAt: Math.max(s.updatedAt + 1, this.host.now()) };
    this.store.saveSchedule(claimed);
    return this.run(claimed, "agent");
  }

  preview(when: ScheduleInput["when"]): number {
    return this.nextFrom({ when }, this.host.now());
  }

  /** What the user sees: each with the account it stays on, if nobody picked that. */
  shown(): Schedule[] {
    return this.list().map((s) => {
      const staysOn = s.account ? undefined : this.host.staysOn(s);
      return staysOn ? { ...s, staysOn } : s;
    });
  }

  list(): Schedule[] {
    const schedules = this.store.listSchedules();
    const byId = new Map<string, Schedule>();
    for (const s of schedules) {
      byId.set(s.id, s);
      if (s.route && this.running.has(s.id)) Object.assign(s, { launching: true, lastError: null });
      // Older versions paused on provider changes. Leave the pause intact and retire the obsolete instructions.
      if (s.route && s.paused && s.lastError?.startsWith("Assistant provider changed.")) {
        s.lastError = "Paused after a provider change. Follow-ups now use the current provider. Use Run now or resume for future runs.";
      }
    }
    for (const item of this.store.queuedSchedules()) {
      const s = byId.get(item.origin!.scheduled!.id);
      if (!s) continue;
      if (matchesTask(s, item)) {
        s.queuedThreadId = item.threadId;
        if (s.route?.condition === "attention" && s.route.delivery === "thread") s.queuedAttentionId = item.id;
      } else s.reviewQueue ??= item.threadId;
    }
    return schedules;
  }

  /** Only the allocator may replace this placeholder. If interrupted before
   * binding, later checks reject the unexpected directory instead of adopting it. */
  bindWorktree(threadId: string, path: string) {
    let key: string | undefined;
    for (const s of this.store.delegatedChecksFor(threadId)) {
      if (!s.route?.accessRevision?.endsWith(ALLOCATING)) continue;
      key ??= directoryKey(path);
      const accessRevision = s.route.accessRevision.slice(0, -ALLOCATING.length) + "|" + key;
      this.store.saveSchedule({ ...s, route: { ...s.route, accessRevision }, updatedAt: Math.max(this.host.now(), s.updatedAt + 1) });
    }
    if (key) this.changed();
  }

  hasActiveDelegation(threadId: string): boolean {
    return this.list().some(s => s.creatorId && (s.creatorId === threadId || s.threadId === threadId) &&
      (s.queuedThreadId || this.running.has(s.id) || (!s.paused && s.nextRunAt !== null)));
  }

  /** Keep delegated schedules recoverable even while paused or awaiting retry. */
  needsThread(threadId: string): boolean {
    return this.list().some(s => this.needs(s, threadId));
  }

  private needs(s: Schedule, threadId: string) {
    if (s.route) return (s.route.primaryId === threadId || s.threadId === threadId || s.creatorId === threadId) && (!!s.queuedThreadId || s.paused || s.nextRunAt !== null || !!s.launching);
    if (s.when.kind === "idle") return s.threadId === threadId && s.nextRunAt !== null;
    if (!s.creatorId) return s.threadId === threadId && !s.paused;
    return (s.creatorId === threadId || s.threadId === threadId) &&
      (!!s.queuedThreadId || s.paused || s.nextRunAt !== null || s.lastError !== null);
  }

  pairedOwners(prefix: string) {
    const active = new Set<string>();
    const needed = new Set<string>();
    for (const s of this.list()) {
      if (!s.creatorId?.startsWith(prefix)) continue;
      const id = s.creatorId.slice(prefix.length);
      if (s.queuedThreadId || (!s.paused && s.nextRunAt !== null) || this.running.has(s.id)) active.add(id);
      if (this.needs(s, s.creatorId)) needed.add(id);
    }
    return { active: [...active], needed: [...needed] };
  }

  private idleTarget(input: ScheduleInput): Thread {
    const thread = input.threadId && this.host.getThread(input.threadId);
    if (!thread || thread.projectId !== input.projectId || thread.assistant || thread.settledAt !== null ||
        !isOrdinary(thread) ||
        (input.projectId !== NO_PROJECT && this.store.getProject(input.projectId)?.assistant !== false)) {
      throw new Error("Choose an active ordinary thread in this project.");
    }
    if (!permissionWithin(thread.permissionMode, input.permissionMode)) throw new Error("Target permissions increased. Review the follow-up.");
    return thread;
  }

  /**
   * Re-resolve both IDs. Neither an absent home nor a replacement primary may inherit a schedule.
   * Providers follow the primary. Saved modes are ceilings. Only a requested edit may
   * raise them, still within the creator and role limits.
   */
  private assistantRoute(input: ScheduleInput, previous?: Schedule, delegation?: Delegation, rebind = false, continuing?: string) {
    if (previous) delegation = this.store.scheduleDelegation(previous.id);
    const route = input.route;
    if (!route || !isOrdinary(route) || typeof route.assistantId !== "string" || !route.assistantId ||
        typeof route.primaryId !== "string" || !route.primaryId ||
        !["assistant", "thread", "worker"].includes(route.delivery) ||
        (route.delivery === "worker" ? !route.roleId : route.roleId !== undefined) || !["ready", "attention"].includes(route.condition) ||
        (input.threadId === null && (route.delivery === "thread" || route.condition !== "ready" || input.when.kind === "idle")) ||
        (input.threadId === null && input.projectId !== NO_PROJECT && this.store.getProject(input.projectId)?.assistant !== false)) {
      throw new Error("Choose an assistant, project and compatible target.");
    }
    const { assistantId, primaryId, delivery, condition } = route;
    const owner = this.store.getAssistantThread(assistantId);
    if (!owner || owner.id !== primaryId || owner.assistantId !== assistantId || owner.assistantDisabled ||
        owner.settledAt !== null || !isOrdinary(owner) || !this.host.getThread(primaryId)) {
      throw new Error("Scheduled assistant unavailable. Review the owner.");
    }
    // @prompt Changed follow-up binding
    if (!permissionWithin(owner.permissionMode, input.permissionMode)) throw new Error("Assistant permissions changed. Review the follow-up before increasing its permissions.");
    // @endprompt
    let accessRevision = this.host.assistantRevision(assistantId, primaryId);
    const role = delivery === "worker" ? this.host.workerRoles(primaryId, input.projectId).find(r => r.id === route.roleId) : undefined;
    if (delivery === "worker" && !role) throw new Error("Worker role unavailable. Choose a role for this project.");
    const target = input.threadId === null ? null : this.idleTarget({ ...input, permissionMode: owner.permissionMode });
    const targetMode = target?.permissionMode ?? null;
    const withinTarget = (saved: Schedule["permissionMode"] | null) => targetMode === null
      ? saved === null : saved !== null && permissionWithin(targetMode, saved);
    if (delegation) {
      this.checkVisibility(delegation.owner, input);
      const creator = this.owner(delegation.owner, input.projectId);
      this.participants(creator, owner, target, continuing);
      // Bind the assistant, repository and watched conversation independently.
      // Any of their paths can point at a replacement directory after restart.
      accessRevision += ":" + directoryKey(owner.cwd);
      if (input.projectId !== NO_PROJECT) {
        const project = this.store.getProject(input.projectId)!; // verified by owner()
        accessRevision += ":" + directoryKey(project.path);
      }
      if (target) accessRevision += target.workspace === "worktree" && !target.worktreePath
        ? ALLOCATING : "|" + directoryKey(target.cwd);
      if (previous && (previous.projectId !== input.projectId || previous.route?.primaryId !== primaryId ||
          previous.route.assistantId !== assistantId)) throw new Error("Create a new follow-up to change assistant or project.");
      if (!permissionWithin(owner.permissionMode, creator.permissionMode) || !permissionWithin(owner.permissionMode, delegation.ceiling) ||
          (role?.permissionMode && !permissionWithin(owner.permissionMode, role.permissionMode))) {
        throw new Error("The assistant exceeds delegated permissions or the role limit.");
      }
      if (role) checkCommand(rolePrompt(role, input.prompt), owner.provider, false, false);
    }
    if (!withinTarget(route.targetMode) || (!rebind && previous?.route && previous.threadId === input.threadId && !withinTarget(previous.route.targetMode))) {
      throw new Error("Thread permissions changed. Restore the original mode or request an update to the follow-up.");
    }
    // Editing a prompt or resuming must not silently recapture wider authority.
    if (previous?.route) {
      if (!previous.route.assistantId || !previous.route.primaryId) throw new Error("Incomplete owner binding. Create a new schedule.");
      // An explicit change of watched thread may replace only its own binding.
      const scope = (revision?: string) => delegation && previous.threadId !== input.threadId ? revision?.split("|", 1)[0] : revision;
      const modesChanged = !rebind && !permissionWithin(owner.permissionMode, previous.permissionMode);
      if (previous.route.assistantId === assistantId && (previous.route.primaryId !== primaryId || modesChanged ||
          scope(browserRevision(previous.route.accessRevision)) !== scope(accessRevision))) {
        throw new Error("Assistant access changed. Check the browser profile and folders, then create a new schedule.");
      }
    }
    return { owner, target, role, route: { ...(role && { roleId: role.id }), assistantId, primaryId, delivery, condition, accessRevision, targetMode, provider: owner.provider } };
  }

  /** Throws unless the input makes a schedule that can run, and returns it tidied. */
  private check(input: ScheduleInput, previous?: Schedule, delegation?: Delegation, rebind = false) {
    if (!isOrdinary(input) || !isOrdinary(input.when)) throw new Error("Schedules require ordinary conversations.");
    if (input.route === undefined && input.when.kind !== "idle" && input.projectId !== NO_PROJECT && this.store.getProject(input.projectId)?.assistant !== false) throw new Error("Unknown project.");
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("A schedule needs a prompt to send.");
    if (input.route === undefined && input.when.kind !== "idle" && input.threadId !== null) {
      const thread = this.host.getThread(input.threadId);
      if (!thread || thread.assistant || !isOrdinary(thread) || thread.projectId !== input.projectId) throw new Error("That thread isn't in this project any more. Pick another, or start a new thread each time.");
    }
    if (input.workspace !== "worktree" && input.workspace !== "local") throw new Error(`"${input.workspace}" isn't a place a thread can run.`);
    input = { ...input, permissionMode: parsePermissionMode(input.permissionMode) };
    if (!EFFORT_LEVELS.some((e) => e.value === input.effort)) throw new Error(`"${input.effort}" isn't a reasoning effort.`);
    if (!input.model.trim()) throw new Error("Pick a model.");
    if (!["idle", "cron", "once"].includes(input.when.kind)) throw new Error("Unknown schedule trigger.");
    const when = input.when.kind === "cron" ? { kind: "cron" as const, cron: input.when.cron.trim() } : input.when;
    if (when.kind === "once" && !(typeof when.at === "number" && Number.isFinite(when.at))) throw new Error("Pick a time to run it.");
    const binding = input.route === undefined ? undefined : this.assistantRoute(input, previous, delegation, rebind);
    const route = binding?.route;
    if (when.kind === "idle" && !route) this.idleTarget(input);
    if (startsWithCompact(prompt)) throw new Error("Cannot schedule compaction.");
    const name = input.name.trim() || ownWords(prompt).trim().split("\n")[0].slice(0, 60);
    const { projectId, threadId, workspace, permissionMode, effort } = input;
    const account = threadId === null && !route ? input.account : undefined;
    if (account !== undefined && (account !== previous?.account || input.model.trim() !== previous?.model)) this.host.checkAccount(account, input.model.trim());
    const checked: Omit<ScheduleInput, "route"> & Pick<Schedule, "route"> = {
      ...(route && { route }), projectId, threadId, workspace: projectId === NO_PROJECT ? "local" : workspace, permissionMode: binding?.owner.permissionMode ?? permissionMode, effort, name, prompt, when, model: input.model.trim(), account,
    };
    return { checked, role: binding?.role };
  }

  validateFollowUp(input: ScheduleInput) {
    const { checked, role } = this.check(input);
    if (!checked.route) throw new Error("Choose an assistant.");
    return { role, workspace: checked.workspace, accessRevision: checked.route.accessRevision };
  }

  /** When a schedule runs next from now; throws if it never will. */
  private nextFrom(input: Pick<ScheduleInput, "when">, now: number): number {
    const next = nextRunOrError(input.when, now);
    if ("error" in next) throw new Error(next.error);
    return next.at;
  }

  create(input: ScheduleInput, delegation?: Delegation & { requestId: string }): Schedule {
    if (delegation && !input.route && input.when.kind === "idle") throw new Error("Idle follow-ups without an assistant are the user's. If the user asked for one, pass userRequested; otherwise use a once or cron time, or an assistant follow-up with primaryId.");
    const { checked } = this.check(input, undefined, delegation);
    const now = this.host.now();
    const schedule: Schedule = {
      id: randomUUID(),
      ...checked,
      paused: false,
      nextRunAt: this.nextFrom(checked, now),
      lastRunAt: null,
      lastThreadId: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    if (delegation) {
      this.unique(checked, undefined, delegation.owner);
      this.store.delegateSchedule(schedule.id, delegation.owner, delegation.ceiling, delegation.requestId);
    }
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  private checkEditable(current: Schedule): void {
    if (current.route && this.running.has(current.id)) throw new Error("Already dispatching this schedule.");
    if ((current.when.kind === "idle" || current.route) && !current.paused && current.nextRunAt === null) throw new Error("Follow-up already dispatched.");
  }

  /** A requested edit can approve increased modes within the existing caps. */
  update(id: string, input: ScheduleInput, delegated = false, rebind = false): Schedule {
    const current = this.must(id);
    this.checkEditable(current);
    if (!!current.route !== (input.route !== undefined)) throw new Error("Create a separate schedule to change ownership type.");
    if ((input.when.kind === "idle") !== (current.when.kind === "idle")) throw new Error("Create a separate schedule to change trigger type.");
    const { checked } = this.check(input, current, undefined, rebind);
    const now = this.host.now();
    // Checked even while paused, so it can't be saved never to run; a paused schedule stays paused,
    // and its next run is worked out again when it's resumed.
    const next = pendingScheduleCheck(current, checked) ?? this.nextFrom(checked, now);
    const nextRunAt = current.paused ? null : next;
    const changedTask = (!current.route && current.when.kind === "idle") || !sameScheduleTask(current, checked);
    const missed = !current.route && current.paused && current.when.kind === "cron" && nextRun(current.when, current.updatedAt);
    const schedule: Schedule = { ...current, ...checked, nextRunAt,
      ...(!current.skippedAt && missed && missed <= now ? { skippedAt: missed } : {}),
      ...((current.account !== checked.account || current.model !== checked.model) && { lastError: null }),
      ...(changedTask && { skippedAt: undefined, lastError: null, lastRunAt: null, lastThreadId: null }),
      updatedAt: Math.max(now, current.updatedAt + 1) };
    if (delegated) this.unique(checked, id, current.creatorId);
    else this.store.lockScheduleEdits(id);
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  setPaused(id: string, paused: boolean): Schedule {
    const current = this.must(id);
    if (current.paused === paused) return current;
    this.checkEditable(current);
    const now = this.host.now();
    if (!paused && current.route) this.assistantRoute(current, current);
    // Resuming skips what it missed while paused: it next runs at its next time from now.
    if (!paused && current.when.kind === "once" && current.when.at <= now)
      throw new Error("That time has passed. Use Run now or edit the time.");
    const nextRunAt = paused ? null : this.nextFrom(current, now);
    const missed = !current.route && !paused && current.when.kind !== "idle" && nextRun(current.when, current.updatedAt);
    const schedule: Schedule = { ...current, paused, nextRunAt,
      ...(!paused && current.route && { lastError: null }),
      ...(!current.skippedAt && missed && missed <= now ? { skippedAt: missed } : {}),
      updatedAt: Math.max(now, current.updatedAt + 1) };
    this.store.saveSchedule(schedule);
    this.changed();
    return schedule;
  }

  delete(id: string): void {
    this.store.deleteSchedule(id);
    this.changed();
  }

  /** Runs a schedule now, leaving its next run as it was. Rejects with why it couldn't run. */
  async runNow(id: string): Promise<Thread> {
    const s = this.must(id);
    if (!s.route && s.when.kind === "idle") throw new Error("Idle follow-ups run only when the thread is ready.");
    return this.withOwner(id, () => {
      if (this.stopped || this.must(id).updatedAt !== s.updatedAt) throw new Error("Schedule changed.");
      return s.route ? this.runFollowUpNow(s, "user") : this.run(s);
    });
  }

  private async runFollowUpNow(s: Schedule, source: "user" | "agent") {
    if (this.running.has(s.id)) throw new Error("Already dispatching this schedule.");
    if (s.lastError?.startsWith("Delivery unconfirmed.")) throw new Error(s.lastError);
    const now = this.host.now();
    if (s.nextRunAt !== null && s.nextRunAt <= now) throw new Error("Already due.");
    try {
      const thread = await this.checkReady(s, now, source);
      if (!thread) throw new Error("Schedule cancelled.");
      return thread;
    } finally {
      if (!this.stopped) this.changed();
    }
  }

  private ready(owner: Thread | undefined, target: Thread | null, s: Schedule, continuing?: string, queuedId?: string) {
    // Whose usage it runs on. A worker is a new thread, with its owner's provider.
    const runs = owner && s.route?.delivery !== "thread" ? owner : target;
    const idle = s.when.kind === "idle";
    return (!owner || this.host.followUpReady(owner, idle, queuedId, continuing)) && (!target || (this.host.followUpReady(target, idle, queuedId, continuing) &&
      (s.route?.condition !== "attention" || needsAttention(target)))) &&
      // It resets by itself, so the follow-up waits rather than pausing for the user.
      !(runs && this.host.usageStopped(runs, startsThreads(s) ? s : undefined));
  }

  /** Claimed worker launches that can't have started one yet (see checkReady), and when they were claimed. */
  private launching = new Map<string, { original: Schedule; claimedAt: number }>();

  private async checkReady(s: Schedule, now: number, manual?: "user" | "agent"): Promise<Thread | undefined> {
    // Claim before delivery. A crash between the two writes leaves an uncertain
    // outcome for inspection, never an automatic retry.
    const claim: Schedule = { ...s, nextRunAt: null, updatedAt: Math.max(now, s.updatedAt + 1),
      lastRunAt: now, lastError: "Delivery unconfirmed. Check the thread before scheduling again." };
    let recipient: Thread;
    let prompt = s.prompt;
    let binding;
    const defer = () => {
      if (manual) throw new Error("Follow-up not ready. Check snooze, usage limits and the selected conditions.");
      this.store.saveSchedule({ ...s, nextRunAt: nextRun({ kind: "idle" }, now) });
      return undefined;
    };
    try {
      // Startup checks due schedules before interrupted turns resume. A pending
      // recovery is transient. Revalidate the complete binding on the next check.
      if (s.creatorId && this.host.recovering(s.creatorId)) return defer();
      if (startsWithCompact(s.prompt)) throw new Error("Cannot schedule compaction.");
      binding = s.route && this.assistantRoute(s, s);
      const target = binding ? binding.target : this.idleTarget(s);
      if (!this.ready(binding?.owner, target, s)) return defer();
      if (binding && binding.route.delivery !== "thread") {
        recipient = binding.owner;
        const context = target ? `thread ${target.id}` : `project ${s.projectId}`;
        prompt += `\n\n${FOLLOW_UP_FOR}${context}.`;
      } else if (target) {
        recipient = target;
        if (binding) prompt += `\n\nScheduled follow-up owned by assistant thread ${binding.owner.id}.`;
      } else throw new Error("Missing schedule target.");
      if (s.creatorId && (binding?.role || recipient.id !== s.creatorId)) prompt = withSenderNote(prompt, sender(s.creatorId));
      if (!binding?.role && this.queued(s, recipient.id)) {
        if (manual) throw new Error("This follow-up is already queued.");
        this.record(s.id, { nextRunAt: safeNextRun(s, now) });
        return;
      }
      this.store.saveSchedule(claim);
    } catch (err) {
      if (manual) throw err;
      this.store.saveSchedule({ ...s, paused: true, nextRunAt: null, updatedAt: claim.updatedAt, lastError: errorMessage(err) });
      return;
    }
    // Sending may throw after appending the message. Keep the claim terminal even then.
    if (binding?.role) {
      const { owner, role } = binding;
      let authorized = false;
      let waiting = false;
      this.running.add(s.id);
      this.launching.set(s.id, { original: s, claimedAt: claim.updatedAt });
      try {
        recipient = await this.host.createThread({
          projectId: s.projectId, prompt, workspace: s.workspace, provider: owner.provider, model: owner.model ?? undefined,
          permissionMode: owner.permissionMode, effort: owner.effort, workerRole: { id: role.id, updatedAt: role.updatedAt },
        }, scheduledInput(s), owner.id, () => {
          // Repository lookup yields before insertion. Cancellation and live settings still win.
          if (this.stopped || this.must(s.id).updatedAt !== claim.updatedAt) throw new Error("Schedule cancelled.");
          const live = this.assistantRoute(s, s);
          if (live.owner.provider !== owner.provider || live.owner.permissionMode !== owner.permissionMode) {
            waiting = true;
            throw new Error("Assistant settings changed during setup. Try again.");
          }
          if (live.role?.updatedAt !== role.updatedAt || live.owner.model !== owner.model || live.owner.effort !== owner.effort)
            throw new Error("Worker settings changed during setup.");
          waiting = !this.ready(live.owner, live.target, s);
          if (waiting) throw new Error("Waiting for readiness.");
          authorized = true;
          this.launching.delete(s.id);
        }, s.creatorId, manual === "agent" ? "run" : undefined);
      } catch (err) {
        this.running.delete(s.id);
        this.launching.delete(s.id);
        if (this.stopped || this.store.getSchedule(s.id)?.updatedAt !== claim.updatedAt) return;
        // A rejected pre-insertion check cannot have started a worker. After authorization
        // the launch may have succeeded, so keep the terminal claim.
        if (err instanceof CreatorOffline) waiting = true;
        if (authorized) this.record(s.id, { lastError: claim.lastError + " " + errorMessage(err) });
        else if (manual) this.store.saveSchedule({ ...s, updatedAt: claim.updatedAt + 1 });
        else {
          this.store.saveSchedule({ ...s, updatedAt: claim.updatedAt + 1, paused: !waiting,
            nextRunAt: waiting ? nextRun({ kind: "idle" }, this.host.now()) : null,
            lastError: waiting ? s.lastError : errorMessage(err) });
          this.changed();
        }
        if (manual) throw err;
        return;
      }
      this.running.delete(s.id);
      if (this.stopped) return;
    } else this.host.sendMessage(recipient.id, prompt, s.creatorId && sender(s.creatorId), scheduledMessage(s));
    const delivered = { lastThreadId: recipient.id, lastError: null,
      nextRunAt: manual ? s.nextRunAt : s.when.kind === "cron" ? safeNextRun(s, this.host.now()) : null };
    if (binding?.role) this.record(s.id, delivered);
    else this.store.saveSchedule({ ...claim, ...delivered });
    return recipient;
  }

  private readonly checking = new Set<string>();

  private liveCreator(id: string, action?: "write" | "run") {
    const [, trust, thread] = id.split(":");
    return this.host.scheduleCreator?.(trust, thread, action);
  }

  private async pairedDue(s: Schedule, id: string) {
    if (this.checking.has(s.id) || this.running.has(s.id)) return;
    this.checking.add(s.id);
    try {
      const status = await this.liveCreator(id);
      const current = this.store.getSchedule(s.id);
      if (!status || this.stopped || !current || current.updatedAt !== s.updatedAt ||
          current.paused || current.nextRunAt !== s.nextRunAt) return;
      const now = this.host.now();
      // Its creator is on a computer the thread is now hidden from. Later runs go ahead if it's shown again.
      if (s.threadId && this.store.isHiddenFromComputers(s.threadId)) {
        this.record(s.id, { skippedAt: undefined, lastRunAt: now, nextRunAt: safeNextRun(s, now), lastError: "Skipped: its thread is hidden from the computer that scheduled this." });
        return;
      }
      if ("error" in status) {
        // As locally, a settled creator skips this occurrence. Unlinking ends the delegation.
        this.record(s.id, status.revoked || s.route
          ? { paused: true, nextRunAt: null, lastError: status.error }
          : { skippedAt: undefined, lastRunAt: now, nextRunAt: safeNextRun(s, now), lastError: status.error });
        return;
      }
      await this.asCreator({ ...status, id }, () => {
        if (s.route) {
          const checking = this.checkReady(s, now);
          this.changed();
          return checking;
        }
        this.store.saveSchedule({ ...s, nextRunAt: safeNextRun(s, now) });
        return this.run(s, "automatic").catch(() => {});
      });
    } finally {
      this.checking.delete(s.id);
    }
  }

  /**
   * Runs every schedule that's due, once each, and moves it on to its next run. Then waits for the
   * next one. Never rejects: timers call it, and each run's failure is recorded on its schedule.
   */
  async runDue(): Promise<void> {
    if (this.stopped) return;
    const timed: Schedule[] = [];
    const checks: Promise<unknown>[] = [];
    try {
      const now = this.host.now();
      const due = this.store.listSchedules().filter((s) => !s.paused && s.nextRunAt !== null && s.nextRunAt <= now);
      // Moved on before running, so a run that's slow to start (or a timer firing again) doesn't run it twice.
      for (const s of due) {
        if (s.creatorId?.startsWith("paired:")) {
          checks.push(this.pairedDue(s, s.creatorId));
          continue;
        }
        if (!s.route && s.when.kind !== "idle") {
          this.store.saveSchedule({ ...s, nextRunAt: safeNextRun(s, now) });
          timed.push(s);
          continue;
        }
        checks.push(this.checkReady(s, now).catch(err => {
          console.warn(`[nimis] Couldn't finish scheduled follow-up: ${errorMessage(err)}`);
        }));
      }
      if (due.some(s => !s.creatorId?.startsWith("paired:"))) this.changed();
      else this.arm();
      await Promise.all([...checks, ...timed.map(s => this.run(s).catch(() => {}))]);
    } catch (err) {
      console.warn(`[nimis] Couldn't check schedules: ${errorMessage(err)}`);
      return;
    }
  }

  /**
   * Starts the schedule's thread or sends its prompt, and records how that went. A schedule whose
   * thread was deleted is paused, since every run would fail the same way.
   */
  private async run(s: Schedule, source: "agent" | "automatic" | "user" = "user"): Promise<Thread> {
    const at = this.host.now();
    const delegated = !!this.store.scheduleDelegation(s.id);
    if (delegated && this.running.has(s.id)) throw new Error("Already dispatching this schedule.");
    if (delegated) this.running.add(s.id);
    let thread: Thread;
    try {
      thread = await this.start(s, source === "agent" ? "run" : undefined);
    } catch (err) {
      if (source === "automatic" && err instanceof CreatorOffline && this.store.getSchedule(s.id)?.updatedAt === s.updatedAt) {
        // No insertion took place. Restore the due time for one catch-up after reconnect.
        this.store.saveSchedule(s);
        this.arm();
        throw err;
      }
      const gone = err instanceof ThreadGoneError;
      this.record(s.id, { skippedAt: undefined, lastRunAt: at, lastError: errorMessage(err), ...(gone ? { paused: true, nextRunAt: null } : {}) });
      throw err;
    } finally {
      this.running.delete(s.id);
    }
    this.record(s.id, { skippedAt: undefined, lastRunAt: at, lastThreadId: thread.id, lastError: null });
    return thread;
  }

  private async start(s: Schedule, action?: "run"): Promise<Thread> {
    // One saved by an older version.
    if (startsWithCompact(s.prompt)) throw new Error("Cannot schedule compaction.");
    const delegation = this.store.scheduleDelegation(s.id);
    const recheck = () => {
      if (this.must(s.id).updatedAt !== s.updatedAt) throw new Error("Schedule changed during dispatch.");
      if (delegation) this.authorize(delegation.owner, delegation.ceiling, s);
    };
    if (s.threadId !== null && !this.host.getThread(s.threadId)) throw new ThreadGoneError();
    if (delegation && !delegation.owner.startsWith("paired:") && !this.host.getThread(delegation.owner)) throw new Error("Skipped: creator deleted. Recreate this schedule in Nimis.");
    if (delegation) recheck();
    const prompt = delegation && delegation.owner !== s.threadId ? withSenderNote(s.prompt, sender(delegation.owner)) : s.prompt;
    if (s.threadId === null) {
      return this.host.createThread({ projectId: s.projectId, prompt, workspace: s.workspace, model: s.model, permissionMode: s.permissionMode, effort: s.effort, account: s.account }, scheduledInput(s), delegation?.owner, delegation ? recheck : undefined, s.creatorId, action);
    }
    const thread = this.host.getThread(s.threadId);
    if (!thread) throw new ThreadGoneError();
    // While the thread is busy the prompt waits in its queue. A run that finds the last one's still
    // waiting is skipped, so a thread held at an approval overnight doesn't wake to a pile of copies.
    if (this.queued(s, thread.id)) throw new Error("Skipped: the prompt from its last run is still waiting in the thread's queue.");
    this.host.sendMessage(thread.id, prompt, delegation && sender(delegation.owner), scheduledMessage(s));
    return thread;
  }

  private queued(s: Schedule, recipient: string) {
    const waiting = this.store.pendingSchedule(recipient, scheduledMessage(s), s.prompt);
    if (waiting && !matchesTask(s, waiting)) throw new Error("Remove the outdated scheduled prompt from the queue before running again.");
    return !!waiting;
  }

  staleMessage(item: StoredQueuedMessage) {
    const s = this.store.getSchedule(item.origin!.scheduled!.id);
    return !s || !matchesTask(s, item);
  }

  /** Recheck authority synchronously before interrupting work or consuming the message. */
  checkQueued(item: StoredQueuedMessage, continuing?: string) {
    const scheduled = item.origin?.scheduled;
    if (!scheduled?.check || item.directEdit) return;
    const s = this.store.getSchedule(scheduled.id);
    if (!s || !matchesTask(s, item)) throw new Error((s ? "Schedule changed." : "Schedule deleted.") +
      " Remove the old message and resume the queue.");
    if (s.route) {
      const { owner, target } = this.assistantRoute(s, s, undefined, false, continuing);
      if (target && s.route.condition === "attention" && !needsAttention(target))
        throw new Error("Follow-up not ready. The watched thread no longer needs attention. Remove the prompt and resume the queue to send other messages.");
      if (!this.ready(owner, target, s, continuing, item.id)) throw new Error("Follow-up not ready. Check snooze, usage limits and the selected conditions before resuming.");
    } else {
      const d = this.store.scheduleDelegation(s.id)!;
      this.authorize(d.owner, d.ceiling, s);
    }
  }

  /** Saves how a run went on the schedule as it is now (it may have been changed or deleted meanwhile). */
  private record(id: string, patch: Partial<Schedule>): void {
    const current = this.store.getSchedule(id);
    if (!current) return;
    this.store.saveSchedule({ ...current, ...patch, updatedAt: Math.max(current.updatedAt + 1, this.host.now()) });
    this.changed();
  }

  private must(id: string): Schedule {
    const s = this.store.getSchedule(id);
    if (!s) throw new Error("That schedule no longer exists.");
    return s;
  }

  /** Tells the UI, and sets the timer for the next run. Also after something else removed schedules (a project). */
  changed(): void {
    this.emit({ type: "schedules-changed", schedules: this.shown() });
    this.arm();
  }

  /** Sets the timer for the soonest run, replacing the one set before. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.useTimer) return;
    let next = Infinity;
    for (const s of this.store.listSchedules()) {
      if (s.paused || s.nextRunAt === null) continue;
      // An overdue idle check may still be due after a failed write. Avoid a tight retry loop.
      const earliest = s.creatorId?.startsWith("paired:") && s.nextRunAt <= this.host.now()
        ? this.host.now() + 5000 : s.route || s.when.kind === "idle" ? this.host.now() + 1000 : 0;
      next = Math.min(next, Math.max(earliest, s.nextRunAt));
    }
    if (next === Infinity) return;
    this.timer = setTimeout(() => void this.runDue(), Math.min(Math.max(0, next - this.host.now()), MAX_TIMER_MS));
    // A pending run shouldn't keep the process (the sandbox, a test run) alive.
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // From here on they can't start one either, so they're still due at the next start.
    for (const [id, { original, claimedAt }] of this.launching) {
      if (this.store.getSchedule(id)?.updatedAt === claimedAt) this.store.saveSchedule({ ...original, updatedAt: claimedAt + 1 });
    }
    this.launching.clear();
  }
}

function scheduledInput(s: Schedule): ScheduledInput {
  return { id: s.id, name: s.name.trim() || null };
}

/** Keep the check with the input through dispatch, rollback and restart. A rename,
 * pause or provider switch does not change the authorized task. */
function scheduledMessage(s: Schedule): ScheduledInput {
  const r = s.route;
  if (!r && !s.creatorId) return scheduledInput(s);
  const task = createHash("sha256").update(JSON.stringify([s.creatorId, s.projectId, s.threadId, s.prompt,
    r?.assistantId, r?.primaryId, r?.delivery, r?.condition, r && browserRevision(r.accessRevision)])).digest("hex");
  return { ...scheduledInput(s), check: { task, mode: s.permissionMode, target: r?.targetMode ?? null } };
}

/** A save may narrow the task's permissions. It cannot grant an older message wider access. */
function matchesTask(s: Schedule, item: StoredQueuedMessage) {
  const submitted = item.origin?.scheduled;
  const recipient = s.route?.delivery === "assistant" ? s.route.primaryId : s.threadId;
  if (item.directEdit || item.threadId !== recipient || submitted?.id !== s.id) return false;
  const saved = submitted.check;
  const current = scheduledMessage(s).check;
  if (!saved || !current) return !saved && !current && item.text === s.prompt;
  return current.task === saved.task && permissionWithin(current.mode, saved.mode) &&
    (current.target === null ? saved.target === null : saved.target !== null && permissionWithin(current.target, saved.target));
}
