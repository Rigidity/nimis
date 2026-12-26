// Tells someone, once after updating, that something they used is gone and what became of it.

import { type ReactNode, useEffect, useState } from "react";
import type { RemovedFeature } from "@shared/removed";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { showError } from "./errors";

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

/** What it was called, and what the user should know now. */
function explain(removed: RemovedFeature): { title: string; text: ReactNode } {
  switch (removed.feature) {
    case "beads":
      return {
        title: "Beads tasks",
        text: <>
          <p>Your tasks are untouched, in each project’s .beads folder. Nimis no longer lists them or gives agents tools for them. Use the bd command, or ask a thread to run it.</p>
          <p>It was on for {list(removed.projects)}.{removed.links > 0 && ` ${removed.links === 1 ? "One thread was" : `${removed.links} threads were`} linked to a task, which Nimis no longer shows.`}</p>
        </>,
      };
  }
}

export function RemovedFeatures({ removed }: { removed: RemovedFeature[] }) {
  return <div className="max-h-[60vh] space-y-4 overflow-y-auto text-sm">
    {removed.map(explain).map(({ title, text }) => <section key={title} className="space-y-1.5 wrap-anywhere">
      <h3 className="font-medium">{title}</h3>
      <div className="space-y-1.5 text-muted-foreground">{text}</div>
    </section>)}
  </div>;
}

export function RemovedNotice() {
  const [removed, setRemoved] = useState<RemovedFeature[]>([]);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    let current = true;
    // Nothing to say if it can't be reached: it asks again the next time Nimis opens.
    window.nimis.removedFeatures().then((all) => { if (current) setRemoved(all); }, () => {});
    return () => { current = false; };
  }, []);
  // Closed any other way, it shows again the next time Nimis opens.
  const dismiss = () => {
    setOpen(false);
    window.nimis.dismissRemovedFeatures(removed.map((r) => r.feature)).catch(showError);
  };
  return <Dialog open={open && removed.length > 0} onOpenChange={setOpen}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Removed in this update</DialogTitle>
        <DialogDescription>You were using {removed.length === 1 ? "something Nimis no longer has" : "some things Nimis no longer has"}.</DialogDescription>
      </DialogHeader>
      <RemovedFeatures removed={removed} />
      <DialogFooter><Button onClick={dismiss}>Got it</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
