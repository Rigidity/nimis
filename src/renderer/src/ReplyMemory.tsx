import { useEffect, useState } from "react";
import type { ReplyMemory } from "@shared/memory";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { viaHttp } from "./httpBridge";

type Props = { assistantId: string; threadId: string; seq: number };

// The sandbox and paired clients share the HTTP bridge, even on loopback.
export function useLocalMemoryOwner(assistantId?: string) {
  const [local, setLocal] = useState(() => !viaHttp());
  useEffect(() => {
    if (!assistantId || !viaHttp()) return;
    let active = true;
    window.nimis.getRemoteAccess().then(state => {
      if (active) setLocal(!state.thisDevice);
    }, () => { if (active) setLocal(false); });
    return () => { active = false; };
  }, [assistantId]);
  return local ? assistantId : undefined;
}

export function ReplyMemoryButton(props: Props) {
  return <Dialog>
    <DialogTrigger className="no-drag font-medium text-foreground hover:underline">View memory</DialogTrigger>
    <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
      <DialogTitle>Memory supplied for this reply</DialogTitle>
      <DialogDescription>
        Nimis can show notes and excerpts sent with this turn. It can’t tell which ones the model used.
        This excludes prior chat, preferences and files read through tools.
      </DialogDescription>
      <Inspection key={JSON.stringify(props)} {...props} />
    </DialogContent>
  </Dialog>;
}

// Mounted only while open. Recheck access on every visit and never reuse the previous result.
function Inspection({ assistantId, threadId, seq }: Props) {
  const [memory, setMemory] = useState<ReplyMemory | null>();
  useEffect(() => {
    let active = true;
    window.nimis.inspectReplyMemory(assistantId, threadId, seq)
      .then(value => { if (active) setMemory(value); }, () => { if (active) setMemory(null); });
    return () => { active = false; };
  }, [assistantId, threadId, seq]);
  if (memory === undefined) return <p role="status">Checking sources…</p>;
  if (!memory) return <p className="text-sm">Details unavailable. Only recent, confirmed turns on this Mac can be inspected. Restarting Nimis clears these details.</p>;
  return <div className="space-y-3 text-sm">
    <p>First input · {new Date(memory.suppliedAt).toLocaleString()}</p>
    {memory.partial && <p className="text-warning">The file search skipped some entries. It may have missed relevant notes.</p>}
    {memory.inspectionPartial && <p className="text-warning">Some files were skipped while checking current access. Supplied excerpts may be missing here.</p>}
    {!memory.entries.length && <p>No supplied notes are available to show.</p>}
    {memory.entries.map(({ source, text, date, why }, index) => (
      <div className="space-y-1 rounded-lg border p-3 wrap-anywhere" key={index}>
        <p className="font-medium">{source}</p>
        {date && <p className="text-xs text-muted-foreground">{date}</p>}
        <p className="whitespace-pre-wrap">{text}</p>
        {why && <p className="whitespace-pre-wrap">Reason · {why}</p>}
      </div>
    ))}
    <p className="text-xs text-muted-foreground">Only unchanged, accessible entries appear. Reopen this view to check again.</p>
  </div>;
}
