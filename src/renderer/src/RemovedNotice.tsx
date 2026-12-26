// Tells someone, once after updating, that something they used is gone and what became of it.

import { type ReactNode, useEffect, useState } from "react";
import type { RemovedFeature } from "@shared/removed";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { showError } from "./errors";
import { focusDialog } from "./PrivateThreads";

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

/** What it was called, and what the user should know now. Nothing for one a newer Nimis removed, before going back to this one. */
function explain(removed: RemovedFeature): { title: string; text: ReactNode } | undefined {
  switch (removed.feature) {
    case "beads":
      return {
        title: "Beads tasks",
        text: <>
          <p>Your tasks are safe in each project’s folder, but Nimis no longer shows or syncs them. To see, change or sync them, ask a thread in that project. It can use Beads’ own bd command.</p>
          <p>A task that a thread claimed may still be assigned to it. If you were writing something about a task, it’s now on its project’s New thread page.</p>
          {removed.projects.length > 0 && <p>You had this on in {list(removed.projects)}.</p>}
          {removed.links.length > 0 && <>
            <p>These threads were linked to a task:</p>
            <ul className="list-disc pl-5">{removed.links.map(({ thread, task }, i) => <li key={i}>{thread} ({task})</li>)}</ul>
          </>}
        </>,
      };
  }
}

export function RemovedFeatures({ removed }: { removed: RemovedFeature[] }) {
  return <div className="max-h-[60vh] space-y-4 overflow-y-auto text-sm" tabIndex={0} role="region" aria-label="What was removed">
    {removed.map(explain).map((entry) => entry && <section key={entry.title} className="space-y-1.5 wrap-anywhere">
      <h3 className="font-medium">{entry.title}</h3>
      <div className="space-y-1.5 text-muted-foreground">{entry.text}</div>
    </section>)}
  </div>;
}

export function RemovedNotice() {
  const [removed, setRemoved] = useState<RemovedFeature[]>([]);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    // Nothing to say if Nimis can't be reached: it asks again once it can.
    const load = () => void window.nimis.removedFeatures().then((all) => setRemoved(all.filter(explain)), () => {});
    load();
    return window.nimis.onEvent((e) => { if (e.type === "resync") load(); });
  }, []);
  // Closed any other way, it shows again the next time Nimis opens.
  const dismiss = () => {
    setOpen(false);
    window.nimis.dismissRemovedFeatures(removed.map((r) => r.feature)).catch(showError);
  };
  return <Dialog open={open && removed.length > 0} onOpenChange={setOpen}>
    <DialogContent onOpenAutoFocus={focusDialog}>
      <DialogHeader>
        <DialogTitle>Removed in this update</DialogTitle>
        <DialogDescription>You were using {removed.length === 1 ? "something Nimis no longer has" : "some things Nimis no longer has"}.</DialogDescription>
      </DialogHeader>
      <RemovedFeatures removed={removed} />
      <DialogFooter><Button onClick={dismiss}>Got it</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
