// What each of a thread's turns changed: the list, how a turn is named and described, and the link
// under the reply that ended one.

import { FileDiff } from "lucide-react";
import { useEffect, useState } from "react";
import { turnSource, type TurnChanges } from "@shared/types";
import { Button } from "@/components/ui/button";
import { ChangeCounts } from "./ChangeCounts";
import { showError } from "./errors";
import { sameDay, timeOfDay, timeOnDay } from "./time";

/** Picks whichever turn ended last, moving on as turns end. */
export const LAST_TURN = "last-turn";

/** The thread's recorded turns, newest first, kept current; undefined until loaded. */
export function useTurnChanges(threadId: string): TurnChanges[] | undefined {
  const [turns, set] = useState<TurnChanges[]>();
  useEffect(() => {
    let latest = 0;
    const load = () => {
      const mine = ++latest;
      window.nimis.turnChanges(threadId).then(
        (loaded) => mine === latest && set(loaded),
        (e) => mine === latest && showError(e),
      );
    };
    const off = window.nimis.onEvent((e) => {
      if (e.type === "resync" || (e.type === "turn-changes-updated" && e.threadId === threadId)) load();
    });
    load();
    return () => {
      latest = -1;
      off();
    };
  }, [threadId]);
  return turns;
}

const changedAnything = (turn: TurnChanges) => turn.files > 0 || turn.skipped > 0;

const fileCount = (turn: TurnChanges) => {
  const n = turn.files + turn.skipped;
  return `${n} ${n === 1 ? "file" : "files"}`;
};

/** When the turn ended: "9:48 AM", or with its date on another day. `now` is for tests. */
export const turnTime = (turn: TurnChanges, now = Date.now()) => (sameDay(turn.at, now) ? timeOfDay(turn.at) : timeOnDay(turn.at));

/** A turn in the picker: when it ended, how much it changed and what it was asked. */
export function turnOption(turn: TurnChanges, now = Date.now()): string {
  return `${turnTime(turn, now)} · ${turn.problem ? "not recorded" : fileCount(turn)} · ${turn.since === "rollback" ? "Rolled back" : (turn.prompt ?? "Continued on its own")}`;
}

/** The turn a picker's value stands for, if it's one that's kept. */
export const pickedTurn = (picked: string, turns: TurnChanges[] | undefined) =>
  picked === LAST_TURN ? turns?.[0] : turns?.find((t) => turnSource(t.seq) === picked);

/** The turns to pick from: ones that changed something or couldn't be recorded, and the one on show. */
export function TurnOptions({ turns, picked }: { turns: TurnChanges[] | undefined; picked: string }) {
  const listed = turns?.filter((t) => changedAnything(t) || t.problem || turnSource(t.seq) === picked) ?? [];
  return (
    <>
      <option value={LAST_TURN} disabled={!turns?.length}>
        {turns && !turns.length ? "Last turn · none recorded" : "Last turn"}
      </option>
      {listed.length > 0 && (
        <optgroup label="Turns">
          {listed.map((t) => (
            <option key={t.seq} value={turnSource(t.seq)}>
              {turnOption(t)}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

/** What a turn's changes take in, since Nimis compares the folder before and after. */
export function turnScope(turn: Pick<TurnChanges, "since" | "reopened">, local: boolean): string {
  if (turn.since === "rollback") return `What rolling back changed in the ${local ? "project folder" : "worktree"}.`;
  const [from, more] = turn.since === "last-turn" ? ["since an earlier turn", " This can include changes from earlier turns, and any made between them."]
    : turn.since === "resumed" ? ["since this turn first started, including while Nimis was closed", ""]
    : turn.since === "commit" ? ["since the last commit before this turn", " This includes uncommitted work from before it."]
    : ["while this turn ran", ""];
  return `Everything that changed in the ${local ? "project folder" : "worktree"} ${from}${turn.reopened ? ", up to when Nimis opened again" : ""}.${more} Nimis can’t tell the agent’s edits from yours or another thread’s.`;
}

/** Opens what a turn changed; nothing for a turn that changed no files. */
export function TurnLink({ turn, onOpen }: { turn: TurnChanges | undefined; onOpen: ((seq: number) => void) | undefined }) {
  if (!turn || !onOpen || !changedAnything(turn)) return null;
  return (
    <Button variant="ghost" size="xs" className="text-muted-foreground" title="Show what changed during this turn" onClick={() => onOpen(turn.seq)}>
      <FileDiff /> {fileCount(turn)} {turn.files > 0 && <ChangeCounts totals={turn} />}
    </Button>
  );
}
