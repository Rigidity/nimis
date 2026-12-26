// Tells someone, once after updating, that something they used is gone and what became of it.

import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import type { RemovedFeature } from "@shared/removed";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { type BeadDraft, beadDrafts, forgetBeadDrafts } from "./beadDrafts";
import { copyText } from "./copyText";
import { showError } from "./errors";
import { focusDialog } from "./PrivateThreads";

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

/** What it was called, and what the user should know now. Nothing for one a newer Nimis removed, before going back to this one. */
function explain(removed: RemovedFeature, unsent: BeadDraft[]): { title: string; text: ReactNode } | undefined {
  switch (removed.feature) {
    case "beads":
      return {
        title: "Beads tasks",
        text: <>
          <p>Your tasks are safe in each project’s folder, but Nimis no longer shows or syncs them. To see, change or sync them, use Beads there with its bd command, or ask a thread to.</p>
          <p>Tasks that a thread had claimed may still look taken.</p>
          {removed.projects.length > 0 && <p>Projects that used it: {list(removed.projects)}.</p>}
          {removed.links.length > 0 && <>
            <p>These threads were linked to a task. Nimis won’t show this list again after Got it.</p>
            <ul className="list-disc pl-5">{removed.links.map(({ thread, task }, i) => <li key={i}>{thread} ({task})</li>)}</ul>
          </>}
          {unsent.length > 0 && <>
            <p>You hadn’t sent this yet:</p>
            {unsent.map(({ key, task, text }) => <div key={key} className="rounded-md border p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">{task ? `Thread for ${task}` : "New task"}</span>
                <Button size="sm" variant="ghost" aria-label={task ? `Copy the text for ${task}` : `Copy the new task ${text}`}
                  onClick={() => void copyText(text).then(() => toast.success("Copied"), showError)}>Copy</Button>
              </div>
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap">{text}</p>
            </div>)}
          </>}
        </>,
      };
  }
}

/** What to tell on this device: also about Beads, dismissed on another one, while there's text typed here to copy. */
export function toTell(removed: RemovedFeature[], unsent: BeadDraft[]): RemovedFeature[] {
  const known = removed.filter((r) => explain(r, unsent));
  return unsent.length && !known.some((r) => r.feature === "beads") ? [...known, { feature: "beads", projects: [], links: [] }] : known;
}

export function RemovedFeatures({ removed, unsent = [] }: { removed: RemovedFeature[]; unsent?: BeadDraft[] }) {
  return <div className="space-y-4 overflow-y-auto text-sm" tabIndex={0} role="region" aria-label="What was removed">
    {removed.map((r) => explain(r, unsent)).map((entry) => entry && <section key={entry.title} className="space-y-1.5 wrap-anywhere">
      <h3 className="font-medium">{entry.title}</h3>
      <div className="space-y-1.5 text-muted-foreground">{entry.text}</div>
    </section>)}
  </div>;
}

export function RemovedNotice() {
  const [unsent] = useState(() => beadDrafts());
  const [removed, setRemoved] = useState<RemovedFeature[]>([]);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    // Nothing to say if Nimis can't be reached: it asks again once it can.
    const load = () => void window.nimis.removedFeatures().then((all) => setRemoved(toTell(all, unsent)), () => {});
    load();
    return window.nimis.onEvent((e) => { if (e.type === "resync") load(); });
  }, [unsent]);
  // Closed any other way, it shows again the next time Nimis opens.
  const dismiss = () => {
    setOpen(false);
    window.nimis.dismissRemovedFeatures(removed.map((r) => r.feature)).then(() => forgetBeadDrafts(unsent), showError);
  };
  return <Dialog open={open && removed.length > 0} onOpenChange={setOpen}>
    <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto]" onOpenAutoFocus={focusDialog}>
      <DialogHeader>
        <DialogTitle>Removed in this update</DialogTitle>
        <DialogDescription>You were using {removed.length === 1 ? "something Nimis no longer has" : "some things Nimis no longer has"}.{unsent.length > 0 && " Copy the unsent text below before you choose Got it, which deletes it."}</DialogDescription>
      </DialogHeader>
      <RemovedFeatures removed={removed} unsent={unsent} />
      <DialogFooter><Button onClick={dismiss}>Got it</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
