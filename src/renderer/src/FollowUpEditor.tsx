import { accessDescription } from "./accessDescription";
import type { FollowUpPreview } from "@shared/assistantPreferences";
import { providerLabel } from "@shared/providers";
import { nextRunOrError } from "@shared/schedule";
import { ROLE_CONTEXT } from "@shared/templates";
import { NO_PROJECT, permissionModeLabel } from "@shared/types";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useNow } from "./time";
import { fromLocalInput, toLocalInput } from "./scheduleDraft";

export type FollowUpDraft = Pick<FollowUpPreview["input"], "name" | "prompt" | "when">;

export function FollowUpEditor({ preview, draft, setDraft, busy, save, cancel }: {
  draft?: FollowUpDraft;
  setDraft: (draft: FollowUpDraft) => void;
  preview: FollowUpPreview;
  busy: boolean;
  save: (text: string) => void;
  cancel: () => void;
}) {
  const { input, role, watched } = preview;
  const { route } = input;
  const recipient = route.delivery === "thread" ? watched : undefined;
  const { name, prompt, when } = draft ?? input;
  const next = nextRunOrError(when, useNow(when.kind !== "idle", 10_000));
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const repeating = when.kind === "cron";
  return <>
    <DialogHeader>
      <DialogTitle className="break-words">New follow-up · {preview.name}</DialogTitle>
      <DialogDescription className="break-all">
        Home {preview.home} · Primary {preview.primaryId}<br />
        {preview.project} · {input.projectId} {preview.path}
      </DialogDescription>
    </DialogHeader>
    <div className="space-y-2 break-words text-sm">
      <p>Owner · {providerLabel(route.provider)} · {input.model} · {input.effort} effort · {permissionModeLabel(input.permissionMode)} · Browser {preview.browser}</p>
      {watched && <p>Watch · {watched.title} · {input.threadId} · {providerLabel(watched.provider)} · {watched.model ?? "Default"} · {watched.effort} effort · {permissionModeLabel(watched.permissionMode)}<br />
        {watched.cwd ? (watched.workspace === "worktree" ? "Worktree" : "Local folder") + " · " + watched.cwd : "Worktree being created"}</p>}
      <p>Wait for the assistant{watched && " and watched thread"} to be ready{route.condition === "attention" && " and the watched thread to need attention"}.
        {" "}{role ? "Start a new worker each time." : route.delivery === "thread" ? "Send to the watched thread." : "Send to the assistant conversation."}
        {" "}No phone delivery.</p>
      <p>{when.kind === "idle" ? "Both conversations must be idle and awake with empty queues." : role ? "A timed run can start a worker while the assistant is busy." : "Timed messages queue once if the recipient is busy."}
        After a stopped or failed turn, continue the conversation manually and resume the follow-up in Schedules.</p>
      {role && <>
        <p>Role · {role.name} · {role.id} · {preview.worktreeRoot ? "New worktree under " + preview.worktreeRoot : "Local folder"}
          {preview.setup && input.workspace === "worktree" && " · Project setup script may run"}</p>
        <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words border-l-2 pl-2">{role.text}</pre>
        <p>Workers use the latest role instructions and the owner’s model, effort and permissions at launch.
          {ROLE_CONTEXT}</p>
      </>}
      {route.delivery !== "assistant" && <p>Recipient uses the {input.projectId === NO_PROJECT ? "individual thread" : "shared project"} browser profile, independent of the owner’s browser.</p>}
      <p>{accessDescription(recipient?.provider ?? route.provider, recipient?.permissionMode ?? input.permissionMode, preview.bypassAsks)}</p>
      <p>Delivery uses the recipient’s ordinary access and can act on signed-in accounts.
        This does not grant new permissions.</p>
      <p>Runs can spend usage unattended{repeating && " on every recurrence"}.
        Manage or cancel this user-owned follow-up in Schedules. It can run after the proposing thread closes.
        It follows provider changes. Higher permissions or a different browser profile pause delivery.</p>
    </div>
    <label className="text-sm">Schedule name
      <Input value={name} maxLength={200} disabled={busy} placeholder="First line of prompt" onChange={e => setDraft({ name: e.target.value, prompt, when })} />
    </label>
    <label className="text-sm">Prompt
      <Textarea className="min-h-24" maxLength={32000} value={prompt} disabled={busy} onChange={e => setDraft({ name, prompt: e.target.value, when })} />
    </label>
    {when.kind === "cron" ? <label className="text-sm">Repeat · five-field cron or macro · {preview.timeZone}
      <Input value={when.cron} maxLength={256} disabled={busy} onChange={e => setDraft({ name, prompt, when: { kind: "cron", cron: e.target.value } })} />
    </label> : when.kind === "once" ? <label className="text-sm">Once · date and time · {localZone}
      <Input type="datetime-local" value={when.at ? toLocalInput(when.at) : ""} disabled={busy}
        onChange={e => setDraft({ name, prompt, when: { kind: "once", at: fromLocalInput(e.target.value) ?? 0 } })} />
    </label> : <p>First check one minute after creation. Check every minute and send once when ready.</p>}
    {when.kind !== "idle" && <p className="text-sm" aria-live="polite">{"error" in next ? next.error :
      repeating && preview.timeZone !== localZone ? "Repeats in the owning computer’s time zone · " + preview.timeZone :
      "Next check · " + new Date(next.at).toLocaleString() + " · " + localZone}</p>}
    <DialogFooter>
      <Button variant="outline" disabled={busy} onClick={cancel}>Cancel proposal</Button>
      <Button disabled={busy || !prompt.trim() || "error" in next} onClick={() => save(JSON.stringify({ name, prompt, when }))}>
        {repeating ? "Create recurring follow-up" : "Create follow-up"}
      </Button>
    </DialogFooter>
  </>;
}
