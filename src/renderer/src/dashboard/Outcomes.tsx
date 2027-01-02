import { Bookmark, FileText } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { OutcomeAction } from "@shared/dashboard";
import type { Thread } from "@shared/types";
import { Button } from "@/components/ui/button";
import { showError } from "../errors";
import { ImageLightbox, SavedThumbnail } from "../ToolImages";
import { timeAgoPhrase } from "../time";
import { cannotReply } from "./model";
import type { Outcome } from "./notes";
import { Row } from "./parts";
import { putAway } from "./ReadyNote";
import { Reply } from "./Reply";
import { ReportText, type ReportContext } from "./Report";

interface OutcomeProps {
  item: Outcome;
  thread: Thread | undefined;
  context: ReportContext;
}

/** A result an agent put here to be read, listed after the finished threads. */
export function OutcomeRow({ item, project, thread, open, onToggle, context }: OutcomeProps & { project: string; open: boolean; onToggle: () => void }) {
  return (
    <Row
      icon={<FileText className="text-muted-foreground" />}
      title={item.body.title}
      detail={`${thread?.assistant ? "" : `${project} · `}from ${item.threadTitle} ${timeAgoPhrase(item.updatedAt)}`}
      open={open}
      onToggle={onToggle}
      onOpen={thread && (() => context.onOpen(thread.id))}
    >
      <OutcomeDetails item={item} thread={thread} context={context} />
    </Row>
  );
}

const labels = { save: "Save for later", restore: "Restore", try: "Move to Things to try", ready: "Move to Ready" };

export function Organize({ item, action }: { item: Outcome; action: OutcomeAction }) {
  const [busy, setBusy] = useState(false);
  const change = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await window.nimis.organizeOutcome(item.id, item.revision, action);
      const trying = action === "try" || (action === "restore" && (item.body.experience || item.body.movedToTry));
      toast.success(action === "save" ? "Saved for later." : trying ? "Moved to Things to try." : "Moved to Ready to look at.");
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  };
  return <Button variant="ghost" size="sm" className="min-h-10 text-muted-foreground @max-md/try:flex-col @max-md/try:gap-1 @max-md/try:text-xs" title={labels[action]} aria-label={`${labels[action]}: ${item.body.title}`}
    aria-disabled={busy} onClick={() => void change()}>
    {action === "save" ? <><Bookmark aria-hidden /><span>Save<span className="@max-md/try:hidden"> for later</span></span></> : labels[action]}
  </Button>;
}

export function OutcomeDetails({ item, thread, context, preview = false }: OutcomeProps & { preview?: boolean }) {
  const image = item.images?.[0];
  const [enlarged, setEnlarged] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3 px-3.5 py-3">
      {/* Things to try shows it on the row. */}
      {!preview && image && thread && <>
        <SavedThumbnail image={{ kind: "file", threadId: thread.id, name: image.file }} alt={image.alt} size="large" onOpen={setEnlarged} />
        <ImageLightbox url={enlarged} alt={image.alt} onClose={() => setEnlarged(null)} />
      </>}
      <ReportText text={item.body.text} at={item.updatedAt} projectId={item.projectId} threadId={thread?.id ?? null} links={thread?.links} context={context} />
      {!thread && <p className="text-sm text-muted-foreground">The original thread is gone.</p>}
      {thread && <div className="space-y-2 wrap-anywhere">
        {preview && !cannotReply(thread) && <p className="text-xs text-muted-foreground">Sending a message to {thread.title} puts this result away and can start work.</p>}
        <Reply key={thread.id} thread={thread} target={{ outcome: item.id, revision: item.revision }} choices={item.body.choices} placeholder="Ask, or say what’s next…" />
      </div>}
      <div className="flex flex-wrap items-center gap-1">
        {preview && thread && <Button size="sm" variant="outline" onClick={() => context.onOpen(thread.id)}>Open thread</Button>}
        {!preview && <Organize item={item} action="save" />}
        {!item.body.experience && !item.body.saved && <Organize item={item} action={item.body.movedToTry ? "ready" : "try"} />}
        <Button size="sm" variant="ghost" className="ml-auto text-muted-foreground" onClick={() => void putAway(item.id, "Result put away.")}>Put away</Button>
      </div>
    </div>
  );
}
