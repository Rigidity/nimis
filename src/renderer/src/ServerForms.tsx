import { useEffect, useState } from "react";
import { answers, choices, type Prompt, type Reply } from "@shared/elicitation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function formInbox(render: () => void, send: (id: string, decision: Reply) => void) {
  const pending = new Map<string, Prompt>();
  let selected: string | undefined;
  return {
    pending,
    get current() { return selected ? pending.get(selected) : undefined; },
    receive(id: string, prompt?: Prompt) {
      if (prompt) pending.set(id, prompt);
      else {
        pending.delete(id);
        if (selected === id) selected = undefined;
      }
      render();
    },
    select(id?: string) {
      selected = id && pending.has(id) ? id : undefined;
      render();
    },
    reply(id: string, decision: Reply) {
      if (id !== selected || !pending.delete(id)) return;
      selected = undefined;
      render();
      send(id, decision);
    },
  };
}

export function ServerForms() {
  const [, update] = useState(0);
  const [inbox] = useState(() => formInbox(() => update(n => n + 1), (id, reply) => window.answerServerForm?.(id, reply)));
  useEffect(() => window.onServerForm?.(inbox.receive), [inbox]);
  const pending = [...inbox.pending.values()];
  const prompt = inbox.current ?? pending[0];
  if (!prompt) return null;
  return <>
    <Button className="fixed right-4 top-12 z-[100]" onClick={() => inbox.select(prompt.id)}>
      MCP request · {pending.length} pending
    </Button>
    <Dialog open={inbox.current === prompt} onOpenChange={value => inbox.select(value ? prompt.id : undefined)}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        {pending.length > 1 && <label className="grid gap-1 text-sm">Pending server requests
          <select className="w-full rounded border bg-background p-2" value={prompt.id} onChange={e => inbox.select(e.target.value)}>
            {pending.map(p => <option key={p.id} value={p.id}>{p.server} · {p.title} · {p.thread}</option>)}
          </select>
        </label>}
        <ServerForm key={prompt.id} prompt={prompt} reply={decision => inbox.reply(prompt.id, decision)} />
      </DialogContent>
    </Dialog>
  </>;
}

export function ServerForm({ prompt, reply }: { prompt: Prompt; reply: (reply: Reply) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const content = answers(prompt, values);
  return <>
    <DialogHeader className="break-all">
      <DialogTitle>Codex MCP request from <bdi>{prompt.server}</bdi></DialogTitle>
      <DialogDescription>
        {prompt.environment && <>Registration scope <bdi>{prompt.environment}</bdi><br /></>}
        {prompt.delegated ? "Delegated worker" : "Thread"} · <bdi>{prompt.title}</bdi> · {prompt.thread}
      </DialogDescription>
    </DialogHeader>
    {prompt.unsupported ? <p role="alert">{prompt.unsupported}</p> : <>
      <blockquote className="whitespace-pre-wrap break-words border-l-2 pl-3">{prompt.message}</blockquote>
      <p className="text-sm">Only send non-sensitive information. Never enter passwords, tokens or payment details.</p>
      {prompt.watchable && <p className="text-xs">A watching thread can answer first and close this form.</p>}
      <p className="text-xs">Requests expire after five minutes. Closing or switching requests discards unsent answers.</p>
      {prompt.fields.map(f => {
        const options = choices(f);
        const value = values[f.name] ?? "";
        const update = (v: string) => setValues(previous => ({ ...previous, [f.name]: v }));
        return <label key={f.name} className="grid gap-1 break-words text-sm">
          {f.title ? f.title + " (" + f.name + ")" : f.name} {f.required ? "(required)" : "(optional)"}
          {f.description && <span className="text-muted-foreground">{f.description}</span>}
          {f.type === "number" || f.type === "integer" ? <span>{f.type === "integer" ? "Whole number" : "Number"}
            {f.minimum !== undefined && " · minimum " + f.minimum}{f.maximum !== undefined && " · maximum " + f.maximum}</span> : null}
          {"minLength" in f && <span>Minimum length {f.minLength}</span>}
          {"maxLength" in f && <span>Maximum length {f.maxLength}</span>}
          {options
            ? <select className="rounded border bg-background p-2" value={value} onChange={e => update(e.target.value)}>
                <option value="">Choose…</option>
                {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            : <input className="rounded border p-2" autoComplete="off" spellCheck={false} value={value}
                type={f.type === "string" ? ("format" in f && f.format) || "text" : "number"}
                step={f.type === "integer" ? 1 : "any"} maxLength={4096} onChange={e => update(e.target.value)} />}
        </label>;
      })}
      {content ? <div className="text-sm">Send to <bdi>{prompt.server}</bdi> via Codex
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(content, null, 2)}</pre>
      </div> : <p className="text-sm">Check required fields, formats and limits. Sensitive answers cannot be sent.</p>}
    </>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="outline" onClick={() => reply({ action: "cancel" })}>Cancel</Button>
      <Button variant="outline" onClick={() => reply({ action: "decline" })}>Decline</Button>
      {!prompt.unsupported && <Button disabled={!content} onClick={() => reply({ action: "accept", values })}>{prompt.fields.length ? "Send to server" : "Accept request"}</Button>}
    </div>
  </>;
}
