// Rolling a thread back to the end of an earlier turn, files and conversation together, and undoing that.
//
// The files come from the snapshots of each turn (turnSnapshots.ts, restore.ts). The conversation comes
// from a copy of the turn's session, cut off after it (providers.ts, forkSessionAt), which is made
// before any file is touched. The timeline keeps everything, and a "rolled-back" event marks what no
// longer counts (@shared/rollback). What the folder held just before is kept too, for Undo.

import { existsSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isUndone, rollbackPoints, stuckRollback, undoableRollback } from "@shared/rollback";
import { type FinishedTurn, type ForkPoint, forkPoints } from "@shared/forks";
import { providerLabel, type ProviderId } from "@shared/providers";
import type { RollbackPreview, StoredEvent, Thread } from "@shared/types";
import { threadAccount, type AccountKey } from "@shared/accounts";
import { leaving, type Store, type ThreadAccount } from "./db";
import { privateIndex, realPath } from "./git";
import { withinFolder } from "./insideFolder";
import { apply, CHANGED_MEANWHILE, changedPaths, checkRecordable, checkSettled, commitsSince, planRestore, putBack, Refused, type RestorePlan, setStaged, type Snapshot } from "./restore";
import { rollbackNote } from "./rotation";
import { commitTree, NoSnapshot, type TurnSnapshot, type TurnSnapshots } from "./turnSnapshots";

/** What rolling back needs of the backend. */
export interface RollbackHost {
  /** The thread, or throws saying why it isn't one that can be rolled back here. */
  thread(id: string): Thread;
  /** Why the thread can't leave its session now, or null. `switching`: it's in duringSwitch already, which doesn't count. */
  blocked(thread: Thread, switching: boolean): string | null;
  /** Why the provider can't run threads on the account now, or null. */
  unavailable(provider: ProviderId, account: AccountKey): string | null;
  /** Whether Commit & PR is running in the folder or one inside it. */
  committing(folder: string): boolean;
  /** Whether the thread is at work, or something it started is. */
  working(id: string): boolean;
  /** Stops the thread's session, then runs `change`. Messages sent meanwhile wait in the queue. */
  duringSwitch(id: string, change: () => Promise<void>): Promise<void>;
  forkSession(provider: ProviderId, cwd: string, at: ForkPoint, account: AccountKey): Promise<string>;
  /** What the thread's next message must carry if the session was compacted at the end of the turn, or "". */
  compactionNote(id: string, at: FinishedTurn): string;
  /** Tells everyone about the thread's new event and state, and holds what's in its queue until the user resumes it, saying why. `reply` is the one it's back at. */
  published(id: string, event: StoredEvent, why: string, reply?: number): void;
}

/** Where the thread is to go back to. */
interface Target {
  thread: Thread;
  /** What was recorded of the turn to go back to, or of the rollback to undo. */
  turn: TurnSnapshot;
  snapshot: Snapshot;
  /** The turn, or null to undo a rollback. */
  point: FinishedTurn | null;
  /** The provider the thread returns to, if it isn't the one it's on. */
  returnsTo: ({ provider: ProviderId; model: string | null } & ThreadAccount) | null;
}

/** Why messages wait after a rollback stopped partway. */
export const HALF_ROLLED_BACK = "Rolling back stopped partway. Undo it first, or resume to go on with the files as they are.";
/** The same once Undo is gone: the thread went on, or the files it needs are no longer kept. */
const CANT_UNDO = "Rolling back stopped partway and can't be undone now. Resume to go on with the files as they are.";
/** Why it can't do something else until then. */
export const UNDO_FIRST = "The last rollback stopped partway. Undo that first.";
const MIXED = "Some files may be missing or from another turn, and the conversation didn't change.";
const CLOSED = `Nimis closed while this thread was being rolled back. ${MIXED}`;
const STUCK = `Rolling back stopped partway. ${MIXED}`;

export class Rollbacks {
  constructor(private store: Store, private turns: TurnSnapshots, private host: RollbackHost) {}

  async preview(threadId: string, seq: number): Promise<RollbackPreview> {
    try {
      const target = this.target(threadId, seq);
      return await this.turns.after(threadId, () => this.prepare(target, async ({ plan, commits, state }) => ({
        blocked: null, state, files: plan.files, left: plan.left, between: await this.between(target, plan), commits, staged: plan.staged !== null, returnsTo: target.returnsTo?.provider ?? null,
      })));
    } catch (err) {
      if (err instanceof Refused || err instanceof NoSnapshot) return { blocked: err.message };
      throw err;
    }
  }

  /** Rolls the thread back, or undoes that. `state` is what the preview the user agreed to was of. */
  async run(threadId: string, seq: number, state: string): Promise<void> {
    const check = async (ready: Ready) => {
      if (ready.state !== state) throw new Refused(CHANGED_MEANWHILE);
    };
    // Everything that can be checked is, before the session is stopped.
    const first = this.target(threadId, seq);
    await this.turns.after(threadId, () => this.prepare(first, check));
    // A message may have been sent meanwhile.
    const target = this.target(threadId, seq);
    await this.host.duringSwitch(threadId, async () => {
      // The conversation first: if it can't go back, the files don't either.
      const session = target.point && (await this.copySession(target.thread, target.point, threadAccount({ provider: target.point.provider, account: (target.returnsTo ?? target.thread).account })));
      // That took a while, so everything is worked out and checked again.
      await this.turns.after(threadId, () => this.prepare(target, async (ready) => {
        await check(ready);
        await this.carryOut(target, session, ready);
      }));
    });
  }

  /** At startup: says so where Nimis closed partway through rolling a thread back, and makes that undoable. */
  recover(): void {
    for (const id of this.store.brokenRollbacks()) {
      const thread = this.store.getThread(id);
      if (!thread) continue;
      const held = this.store.turnSnapshot(id, 0)!;
      // See carryOut. Not in a worktree that's gone altogether.
      const { cwd, worktreePath } = thread;
      try {
        if (existsSync(worktreePath ?? held.repo)) mkdirSync(cwd, { recursive: true });
      } catch (err) {
        console.warn(`[nimis] Couldn't make ${cwd} again: ${err instanceof Error ? err.message : err}`);
      }
      const last = this.store.listEvents(id).findLast(({ event }) => event.kind === "rolled-back");
      // It may have finished, but for recording what it changed.
      const { seq } = last && last.at >= held.at ? last : this.cutShort(id, CLOSED);
      void this.turns.after(id, () => this.turns.rolledBack(id, seq)).catch(() => {});
    }
  }

  /** Whether the thread's last rollback stopped partway, so nothing should run on its files until the user has seen to it. */
  stuck(threadId: string): boolean {
    return this.store.wasRolledBack(threadId) && stuckRollback(this.store.listEvents(threadId)) !== null;
  }

  /** Why the queue is paused, as far as that still holds: Undo can go while messages wait. */
  pauseReason(threadId: string, reason: string | null): string | null {
    if (reason !== HALF_ROLLED_BACK) return reason;
    const seq = stuckRollback(this.store.listEvents(threadId));
    // Until its own record is saved, what `hold` kept is there.
    const kept = seq !== null && (this.store.turnSnapshot(threadId, seq)?.start || this.store.turnSnapshot(threadId, 0)?.rollback);
    return kept ? reason : CANT_UNDO;
  }

  private target(threadId: string, seq: number): Target {
    const thread = this.host.thread(threadId);
    const events = this.store.listEvents(threadId);
    const stuck = stuckRollback(events);
    // Going back from there would make the half-restored files what Undo brings back.
    if (stuck !== null && stuck !== seq) throw new Refused(UNDO_FIRST);
    const event = events.find((e) => e.seq === seq)?.event;
    const undoing = event?.kind === "rolled-back" ? event : null;
    if (undoing && undoableRollback(events) !== seq) throw new Refused("The thread has moved on since that rollback, so it can't be undone.");
    const point = undoing ? null : rollbackPoints(events, thread.provider).find((p) => p.seq === seq);
    if (point === undefined) throw new Refused("A thread can only go back to an earlier turn that finished with a reply.");
    const turn = this.store.turnSnapshot(threadId, point ? point.resultSeq : seq);
    const commit = point ? turn?.end : turn?.start;
    const skipped = point ? turn?.skipped.filter((f) => !f.gone) : turn?.rollback?.skipped;
    if (!turn || !commit || !skipped) throw new Refused("The files weren't recorded then, or are no longer kept.");
    const blocked = this.host.blocked(thread, false);
    if (blocked) throw new Refused(blocked);
    // One that stopped partway left the session alone. The thread may have switched provider since any other.
    const was = undoing && !undoing.cutShort ? this.store.rolledBackFrom(threadId) : null;
    let returnsTo: Target["returnsTo"] = was && was.provider !== thread.provider ? was : null;
    if (point && point.provider !== thread.provider) {
      const account = this.store.lastAccountOn(threadId, point.provider) ?? {};
      const why = this.host.unavailable(point.provider, threadAccount({ provider: point.provider, ...account }));
      if (why) throw new Refused(`${providerLabel(point.provider)} ran that turn, and only it can carry on from there. ${why}.`);
      returnsTo = { provider: point.provider, model: this.store.lastModelOn(threadId, point.provider), ...account };
    }
    return { thread, turn, point, returnsTo, snapshot: { repo: turn.repo, commit, head: turn.head, skipped, written: undoing ? turn.rollback?.after : undefined } };
  }

  /** Throws if the thread or its folder is in use, or another thread worked in the folder since the snapshot. */
  private checkFree({ thread, turn }: Target, folder: string): void {
    // `target` made sure that it wasn't switching already.
    const blocked = this.host.blocked(this.host.thread(thread.id), true);
    if (blocked) throw new Refused(blocked);
    if (this.host.committing(folder)) throw new Refused("Commit & PR is running in this folder. Wait for it to finish.");
    for (const other of this.store.listThreads(undefined, true)) {
      if (other.id === thread.id) continue;
      const path = realPath(other.worktreePath ?? other.cwd);
      if (other.worktreePath ? path !== folder : !withinFolder(path, folder)) continue;
      // One withheld since private threads were removed keeps its title to itself.
      const name = this.store.isLocalOnly(other.id) ? "Another thread" : `The thread “${other.title}”`;
      if (this.host.working(other.id)) throw new Refused(`${name} is working in this folder.`);
      if (this.store.workedAfter(other.id, turn.at)) throw new Refused(`${name} has worked in this folder since then, and this would undo that too.`);
    }
  }

  /** Works out what going back takes, with nothing changed yet, and hands that to `use`. */
  private async prepare<T>(target: Target, use: (ready: Ready) => Promise<T>): Promise<T> {
    const { thread, snapshot } = target;
    try {
      const at = await this.turns.checkout(thread.id);
      if (!at) throw new Refused("The thread's folder is gone, or is no longer a Git repository.");
      if (at.repo !== snapshot.repo) throw new Refused("The folder was in another repository then.");
      this.checkFree(target, realPath(at.cwd));
      await checkSettled(at.cwd);
      const commits = await commitsSince(at.cwd, at.head, snapshot);
      return await privateIndex(at.cwd, async (env) => {
        const plan = await planRestore(at.cwd, env, snapshot, at.head);
        if (target.point) await checkRecordable(at.cwd, at.head, plan.after);
        return use({ ...at, env, plan, commits, state: [at.head, plan.before, plan.staged].join() });
      }, at.index);
    } catch (err) {
      // A fork starts from the turn's commit in a worktree of its own, so nothing here is in its way.
      if (err instanceof Refused && err.message !== CHANGED_MEANWHILE && forkPoints(this.store.listEvents(thread.id), thread.provider).some((p) => p.seq === target.point?.seq)) throw new Refused(`${err.message} You can use Fork from here instead.`);
      throw err;
    }
  }

  private async copySession(thread: Thread, point: FinishedTurn, account: AccountKey): Promise<string> {
    try {
      const copy = await this.host.forkSession(point.provider, thread.cwd, point, account);
      // Even if the rollback is refused now: an imported session's copy would look like one started in a terminal.
      this.store.ownSession(copy);
      return copy;
    } catch (err) {
      throw new Refused(`The conversation can't go back to that turn, so nothing was changed. ${err instanceof Error ? err.message : err}`);
    }
  }

  private async carryOut(target: Target, session: string | null, { cwd, repo, head, env, plan, commits }: Ready): Promise<void> {
    const { turn, snapshot, point, returnsTo } = target;
    const { id } = target.thread;
    // Its model can have been changed while the session was copied.
    const thread = this.host.thread(id);
    // Git deletes a folder with its last file, but a thread needs the one it works in.
    const folders = this.store.listThreads(undefined, true).map((t) => t.cwd).filter((path) => existsSync(path) && withinFolder(realPath(path), realPath(cwd)));
    const keepFolders = () => Promise.all(folders.map((path) => mkdir(path, { recursive: true })));
    const message = `Nimis snapshot: thread ${id}, before rolling back`;
    const index = plan.staged && (await commitTree(repo, plan.staged, [head], `${message} (staged)`));
    const after = await commitTree(repo, plan.after, [head], `${message} (what it was rolled back to)`);
    const start = await commitTree(repo, plan.before, [head, index, after], message);
    let event: StoredEvent;
    try {
      await this.turns.hold(id, { repo, head, start, skipped: plan.skipped, index, after });
      // Another thread may have started here while the files were read.
      this.checkFree(target, realPath(cwd));
      await apply(cwd, env, plan);
      await keepFolders();
      // What was staged is of the files as they were. Undo brings it back, unless there are commits since.
      await setStaged(cwd, head === snapshot.head ? (turn.rollback?.index ?? null) : null);
      if (!point) event = this.store.undoRollback(id, turn.seq);
      else {
        event = this.store.rollBack(id, { to: point.resultSeq, prompt: turn.prompt, ...(returnsTo && { from: leaving(thread), provider: returnsTo.provider, model: returnsTo.model }) }, {
          provider: point.provider, model: returnsTo ? returnsTo.model : thread.model, sessionId: session!, from: point.sessionId,
          account: (returnsTo ?? thread).account, accountPinned: (returnsTo ?? thread).accountPinned,
          note: rollbackNote(commits, plan.left) + this.host.compactionNote(id, point),
        });
      }
    } catch (err) {
      await keepFolders().catch(() => {});
      // Git checks every file before it writes any.
      if (err instanceof Refused || (await putBack(cwd, env, plan))) {
        await this.turns.release(id);
        throw err instanceof Refused ? err : new Error(`Rolling back failed, and everything is as it was. ${err instanceof Error ? err.message : err}`);
      }
      const why = `${STUCK} ${err instanceof Error ? err.message : err}`;
      await this.turns.rolledBack(id, this.cutShort(id, why).seq);
      throw new Error(`You can undo this from the timeline. ${why}`);
    }
    this.host.published(id, event, point ? "The thread was rolled back. Resume to send these." : "The rollback was undone. Resume to send these.", point?.seq);
    await this.turns.rolledBack(id, event.seq);
  }

  /** Records a rollback that changed some files and nothing else, so the user knows and can undo it. */
  private cutShort(id: string, why: string): StoredEvent {
    const event = this.store.rollBack(id, { to: this.store.lastEventSequence(id), prompt: null, cutShort: why }, null);
    // A message sent now would run on half-restored files, and end the chance to undo.
    this.host.published(id, event, HALF_ROLLED_BACK);
    return event;
  }

  /** The files to change that also changed outside the thread's turns since the snapshot: between two of them, or after the last. */
  private async between(target: Target, plan: RestorePlan): Promise<string[]> {
    const { cwd, id } = target.thread;
    const { written } = target.snapshot;
    // Undoing one: whatever isn't as the rollback wrote it, even if Nimis was closed or still writing then.
    if (written) {
      const edited = new Set(await changedPaths(cwd, written, plan.before));
      return plan.files.flatMap((f) => (edited.has(f.path) || (f.oldPath && edited.has(f.oldPath)) ? [f.path] : []));
    }
    // Edits made between turns that were undone are gone already.
    const undone = this.store.undone(id);
    const later = this.store.turnSnapshots(id).filter((t) => t.at > target.turn.at && !isUndone(undone, t.seq)).reverse();
    const paths = new Set<string>();
    let from = target.turn.end;
    for (const { seq, start, end, since, rollback } of [...later, { seq: 0, start: plan.before, end: null, since: null, rollback: undefined }]) {
      let then = start;
      if (since === "rollback") {
        const event = this.store.getEvent(id, seq)?.event;
        // Undoing one brought back what was edited before it. Going back left nothing of that, unless it stopped partway.
        if (event?.kind === "rolled-back" && !event.cutShort) then = event.undo ? end : null;
      }
      // A gap in what was recorded says nothing about whose changes those are.
      if (from && then) for (const path of await changedPaths(cwd, from, then)) paths.add(path);
      from = end;
      // What a rollback's end has that it neither found nor wrote came from somebody else, perhaps while Nimis was closed.
      if (rollback && start && end) {
        const unwritten = new Set(await changedPaths(cwd, rollback.after, end));
        for (const path of await changedPaths(cwd, start, end)) if (unwritten.has(path)) paths.add(path);
      }
    }
    return plan.files.flatMap((f) => (paths.has(f.path) || (f.oldPath && paths.has(f.oldPath)) ? [f.path] : []));
  }
}

interface Ready {
  cwd: string;
  repo: string;
  head: string | null;
  env: Record<string, string>;
  plan: RestorePlan;
  commits: string[];
  /** Changes whenever what's in the folder, staged or committed does. */
  state: string;
}
