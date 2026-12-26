// Tells someone, once after updating, that something they used is gone and what became of it.

import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import type { RemovedFeature, Snippet } from "@shared/removed";
import type { Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { type BeadDraft, beadDrafts, forgetBeadDrafts } from "./beadDrafts";
import { copyText } from "./copyText";
import { saveAs } from "./saveAs";
import { showError } from "./errors";
import { TextWithLinks } from "./Links";
import { focusDialog } from "./PrivateThreads";
import { forgetUnsavedSnippet, snippetsFile, unsavedSnippet } from "./snippets";

const list = (names: string[]) => new Intl.ListFormat("en").format(names);

type Unsent = BeadDraft & { project?: string };

const copy = (text: string) => void copyText(text).then(() => toast.success("Copied"), showError);

/** Something the user wrote that goes with the notice, to copy. */
function Written({ what, text }: { what: string; text: string }) {
  return <div className="rounded-md border p-2">
    <div className="flex items-center justify-between gap-2">
      <span className="font-medium text-foreground">{what}</span>
      <Button size="sm" variant="ghost" aria-label={`Copy: ${what}`} onClick={() => copy(text)}>Copy</Button>
    </div>
    <p className="whitespace-pre-wrap">{text}</p>
  </div>;
}

/** What it was called, and what the user should know now. Nothing for one a newer Nimis removed, before going back to this one. */
function explain(removed: RemovedFeature, unsent: Unsent[]): { title: string; text: ReactNode } | undefined {
  switch (removed.feature) {
    case "beads":
      return {
        title: "Beads tasks",
        text: <>
          {unsent.length > 0 && <>
            <p>You hadn’t sent this yet:</p>
            {unsent.map(({ key, project, task, text }) => {
              const what = `${task ? `Thread for ${task}` : "New task"}${project ? ` in ${project}` : ""}`;
              return <Written key={key} what={what} text={text} />;
            })}
          </>}
          <p>Your tasks are safe in each project’s folder, but Nimis no longer shows or syncs them. To see, change or sync them, use Beads there with its bd command, or ask a thread to.</p>
          <p>Tasks that a thread had claimed may still look taken.</p>
          {removed.projects.length > 0 && <p>Projects that used it: {list(removed.projects)}.</p>}
          {removed.links.length > 0 && <>
            <p>These threads were linked to a task. Nimis won’t show this list again.</p>
            <ul className="list-disc pl-5">{removed.links.map(({ thread, task }, i) => <li key={i}>{thread} ({task})</li>)}</ul>
          </>}
        </>,
      };
    case "github-updates":
      return {
        title: "Updates from GitHub",
        text: <>
          <p>Your assistant no longer hears about other people’s issues and pull requests by itself. GitHub can still notify you of those, if you watch the repository there.</p>
          <p>Nothing keeps watching your main branch’s checks either. You can ask a thread to tell you once when they finish.</p>
          <p>Pull requests your threads work on are still followed.</p>
          {removed.projects.length > 0 && <p>Projects that used it: {list(removed.projects)}.</p>}
          {removed.waiting.length > 0 && <>
            <p>These hadn’t reached your assistant yet. Nimis won’t show this list again.</p>
            <ul className="list-disc pl-5">{removed.waiting.map((line, i) => <li key={i}><TextWithLinks text={line.replace(/^GitHub:? /, "")} /></li>)}</ul>
          </>}
        </>,
      };
    case "briefings":
      return {
        title: "Briefings",
        text: <>
          <p>Nimis no longer puts together what changed in a project for a briefing, or sends one to your phone. These are paused, and any run still waiting to start was dropped:</p>
          <ul className="list-disc pl-5">{removed.schedules.map(({ name, project }, i) => <li key={i}>{name} ({project})</li>)}</ul>
          <p>You’ll find them in Schedules, to delete or resume. A resumed one sends only its prompt, so say there what to look up.</p>
          <p>To get the result on your phone, ask for that in the prompt, and take out “Report here only, without taking action” if it’s there. If it should wait for your quiet hours to end, say that too. A schedule in Plan mode can’t message your phone.</p>
        </>,
      };
    case "snippets":
      return {
        title: "Snippets",
        text: <>
          <p>Nimis no longer has saved messages to insert into a reply. Yours are below, to copy or save. They’re kept until you choose to delete them here. Until then, this notice comes back each time Nimis opens.</p>
          <p>To start threads from one, make it a template: open a new thread on this computer, press the page button beside the paperclip, and choose Manage templates and roles.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => saveAs("nimis-snippets.md", new Blob([snippetsFile(removed.snippets)], { type: "text/markdown" }))}>Save all as a file</Button>
            <Button size="sm" variant="outline" onClick={() => copy(snippetsFile(removed.snippets))}>Copy all</Button>
          </div>
          {removed.snippets.map(({ name, project, text }, i) => <Written key={i} what={name + (project ? ` (${project})` : "")} text={text} />)}
        </>,
      };
    case "re-review-posts":
      return {
        title: "Re-reviews posting on the PR",
        text: <p>Automatic re-reviews no longer post what they find on the pull request. They report it in their thread, where you can ask for it to be posted.</p>,
      };
    case "handoff-percent":
      return {
        title: "Choosing when the assistant hands off",
        text: <p>Your assistant started a fresh session at {removed.percent}% of its context. It now does at 75%, so each session gets longer, and long ones can use more of your plan per message. You can still turn this off, or start a new session yourself, in Settings → Assistant.</p>,
      };
  }
}

/** What to tell on this device: also about Beads or snippets, dismissed on another one, while there's text typed here to copy. */
export function toTell(removed: RemovedFeature[], unsent: Unsent[], unsaved?: Snippet): RemovedFeature[] {
  const known = removed.filter((r) => explain(r, unsent));
  if (unsent.length && !known.some((r) => r.feature === "beads")) known.push({ feature: "beads", projects: [], links: [] });
  if (!unsaved) return known;
  if (!known.some((r) => r.feature === "snippets")) known.push({ feature: "snippets", snippets: [] });
  return known.map((r) => (r.feature === "snippets" ? { ...r, snippets: [...r.snippets, unsaved] } : r));
}

/** What dismissing it deletes. */
export const deletes = (removed: RemovedFeature[], unsent: Unsent[]): string[] =>
  [...(unsent.length ? ["unsent text"] : []), ...(removed.some((r) => r.feature === "snippets") ? ["snippets"] : [])];

export function RemovedFeatures({ removed, unsent = [] }: { removed: RemovedFeature[]; unsent?: Unsent[] }) {
  return <div className="space-y-4 overflow-y-auto text-sm" tabIndex={0} role="region" aria-label="What was removed">
    {removed.map((r) => explain(r, unsent)).map((entry) => entry && <section key={entry.title} className="space-y-1.5 wrap-anywhere">
      <h3 className="font-medium">{entry.title}</h3>
      <div className="space-y-1.5 text-muted-foreground">{entry.text}</div>
    </section>)}
  </div>;
}

/** Text typed here goes only once Nimis has forgotten the notice, so it can't be lost to a failed request. */
export async function dismissNotice(removed: RemovedFeature[], unsent: BeadDraft[], unsaved?: Snippet): Promise<void> {
  await window.nimis.dismissRemovedFeatures(removed.map((r) => r.feature));
  forgetBeadDrafts(unsent);
  if (unsaved) forgetUnsavedSnippet(unsaved);
}

export function RemovedNotice({ projects }: { projects: Project[] }) {
  const [unsent] = useState(() => beadDrafts());
  const [unsaved] = useState(() => unsavedSnippet());
  const [removed, setRemoved] = useState<RemovedFeature[]>([]);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    // Nothing to say if Nimis can't be reached: it asks again once it can.
    const load = () => void window.nimis.removedFeatures().then((all) => setRemoved(toTell(all, unsent, unsaved)), () => {});
    load();
    return window.nimis.onEvent((e) => { if (e.type === "resync") load(); });
  }, [unsent, unsaved]);
  // Closed any other way, it shows again the next time Nimis opens.
  const dismiss = () => {
    setOpen(false);
    dismissNotice(removed, unsent, unsaved).catch(showError);
  };
  const lost = deletes(removed, unsent);
  return <Dialog open={open && removed.length > 0} onOpenChange={setOpen}>
    <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto]" onOpenAutoFocus={focusDialog}>
      <DialogHeader>
        <DialogTitle>Removed in this update</DialogTitle>
        <DialogDescription>You were using {removed.length === 1 ? "something Nimis no longer has" : "some things Nimis no longer has"}.{lost.length > 0 && " Copy anything below that you want to keep."}</DialogDescription>
      </DialogHeader>
      <RemovedFeatures removed={removed} unsent={unsent.map((u) => ({ ...u, project: projects.find((p) => p.id === u.projectId)?.name }))} />
      <DialogFooter>
        {lost.length > 0 && <Button variant="outline" onClick={() => setOpen(false)}>Not now</Button>}
        <Button variant={lost.length ? "destructive" : "default"} onClick={dismiss}>{lost.length ? `Delete ${list(lost)}` : "Got it"}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
