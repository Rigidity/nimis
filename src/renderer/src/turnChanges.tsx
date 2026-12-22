// What each of a thread's turns changed: the list, how a turn is named and described, and the link
// under the reply that ended one.

import { FileDiff } from "lucide-react";
import { useEffect, useState } from "react";
import type { TurnChanges } from "@shared/types";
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

export const changedAnything = (turn: TurnChanges) => turn.files > 0 || turn.skipped > 0;

const fileCount = (turn: TurnChanges) => {
  const n = turn.files + turn.skipped;
  return `${n} ${n === 1 ? "file" : "files"}`;
};

/** When the turn ended: "9:48 AM", or with its date on another day. `now` is for tests. */
export const turnTime = (turn: TurnChanges, now = Date.now()) => (sameDay(turn.at, now) ? timeOfDay(turn.at) : timeOnDay(turn.at));

/** A turn in the picker: when it ended, how much it changed and what it was asked. */
export function turnOption(turn: TurnChanges, now = Date.now()): string {
  return `${turnTime(turn, now)} · ${fileCount(turn)} · ${turn.prompt ?? "Continued on its own"}`;
}

/** What a turn's changes take in, since Nimis compares the folder before and after. */
export function turnScope(turn: Pick<TurnChanges, "since">, local: boolean): string {
  const when = turn.since === "last-turn"
    ? "since the turn before ended (background work was still running, that turn was cut off, or this one’s start was missed)"
    : turn.since === "commit"
      ? "since the commit this turn started from, uncommitted work from before it included (its start was missed)"
      : "while this turn ran";
  return local
    ? `Everything that changed in the project folder ${when}. Nimis can’t tell the agent’s edits from yours or another thread’s.`
    : `Everything that changed in the worktree ${when}. Nimis can’t tell the agent’s edits from yours.`;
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
