// Templates and snippets: the new-thread composer's template menu, the thread composer's snippet
// menu, the dialog that fills in a template's {{placeholders}}, and the Settings card that edits them.

import { FileText, MessageSquareQuote, Pencil, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { EFFORT_LEVELS, effortLabel, modelLabel, modelOptions, PERMISSION_MODES, type Project } from "@shared/types";
import { fillTemplate, type PromptTemplate, type TemplateInput, type TemplateKind, templateFields } from "@shared/templates";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { showError } from "./errors";

/**
 * Using a template or snippet: `fill` hands its text to `done` at once when it has no placeholders,
 * and otherwise asks for them first in a dialog, which the component must render. `returnFocus`
 * takes the focus once the dialog closes, filled or not; otherwise it would go back to the menu
 * the template was picked from, which the Enter that filled it can open again.
 */
export function useTemplateFill(returnFocus: () => void) {
  const [pending, setPending] = useState<{ template: PromptTemplate; fields: string[]; done: (text: string) => void } | null>(null);
  const fill = (template: PromptTemplate, done: (text: string) => void) => {
    const fields = templateFields(template.text);
    if (fields.length) setPending({ template, fields, done });
    else done(template.text);
  };
  const dialog = <FillDialog key={pending?.template.id} pending={pending} onClose={() => setPending(null)} returnFocus={returnFocus} />;
  return { fill, dialog };
}

function FillDialog({
  pending,
  onClose,
  returnFocus,
}: {
  pending: { template: PromptTemplate; fields: string[]; done: (text: string) => void } | null;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const submit = (e: FormEvent) => {
    e.preventDefault();
    // React bubbles events through portals: keep this one from any form the dialog was opened from.
    e.stopPropagation();
    if (!pending) return;
    pending.done(fillTemplate(pending.template.text, values));
    onClose();
  };
  return (
    <Dialog open={pending !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          returnFocus();
        }}
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{pending?.template.name}</DialogTitle>
            <DialogDescription>Fill in the blanks. One left empty stays in the text, for you to fill in there.</DialogDescription>
          </DialogHeader>
          {pending?.fields.map((field, i) => (
            <div key={field} className="flex flex-col gap-1.5">
              <Label htmlFor={`template-field-${i}`}>{field}</Label>
              <Input id={`template-field-${i}`} autoFocus={i === 0} value={values[field] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [field]: e.target.value }))} />
            </div>
          ))}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">{pending?.template.kind === "snippet" ? "Insert" : "Use template"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The new-thread composer's menu of templates for the project, with a way to Settings to make them. */
export function TemplateMenu({ templates, onPick, onManage, disabled }: { templates: PromptTemplate[]; onPick: (t: PromptTemplate) => void; onManage: () => void; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <PromptInputButton className="rounded-full text-muted-foreground" aria-label="Templates" disabled={disabled}>
              <FileText />
            </PromptInputButton>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>Start from a template</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Templates</DropdownMenuLabel>
        {templates.length === 0 ? (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">None for this project yet.</DropdownMenuLabel>
        ) : (
          templates.map((t) => {
            const summary = presetSummary(t);
            return (
              <DropdownMenuItem key={t.id} onSelect={() => onPick(t)} className="flex-col items-start gap-0">
                <span className="w-full truncate">{t.name}</span>
                {summary && <span className="w-full truncate text-xs text-muted-foreground">{summary}</span>}
              </DropdownMenuItem>
            );
          })
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onManage}>
          <Pencil /> Manage templates…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The thread composer's menu of snippets to insert. Nothing when the project has none. */
export function SnippetMenu({ snippets, onPick, disabled }: { snippets: PromptTemplate[]; onPick: (t: PromptTemplate) => void; disabled?: boolean }) {
  if (!snippets.length) return null;
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <PromptInputButton className="rounded-full text-muted-foreground" aria-label="Insert a snippet" disabled={disabled}>
              <MessageSquareQuote />
            </PromptInputButton>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>Insert a snippet</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Snippets</DropdownMenuLabel>
        {snippets.map((s) => (
          <DropdownMenuItem key={s.id} onSelect={() => onPick(s)}>
            <span className="truncate">{s.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What a template sets besides its prompt, in short, like "Local · Opus 5.5". */
function presetSummary(t: PromptTemplate): string {
  return [
    t.workspace === "worktree" ? "Worktree" : t.workspace === "local" ? "Local" : null,
    t.permissionMode && PERMISSION_MODES.find((m) => m.value === t.permissionMode)?.label,
    t.model && modelLabel(t.model),
    t.effort && effortLabel(t.effort),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The Settings card that lists, adds, edits and deletes templates and snippets. Each change is saved at once. */
export function TemplatesSettings({ templates, projects }: { templates: PromptTemplate[]; projects: Project[] }) {
  const [editing, setEditing] = useState<{ id: string | null; input: TemplateInput } | null>(null);
  const [deleting, setDeleting] = useState<PromptTemplate | null>(null);
  const projectName = (id: string | null) => (id === null ? "All projects" : (projects.find((p) => p.id === id)?.name ?? ""));
  const blank = (kind: TemplateKind): TemplateInput => ({ kind, projectId: null, name: "", text: "", workspace: null, permissionMode: null, model: null, effort: null });

  const section = (kind: TemplateKind) => {
    const items = templates.filter((t) => t.kind === kind);
    return (
      <div className="px-4.5 py-4 not-first:border-t">
        <div className="flex items-start gap-6">
          <div className="min-w-0 flex-1">
            <div className="font-medium">{kind === "template" ? "Templates" : "Snippets"}</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {kind === "template" ? (
                <>
                  A prompt to start a thread from, with the settings it should run with. Pick one from the new thread page or the command palette; you can still edit it before
                  starting.
                </>
              ) : (
                <>A saved message to insert into a thread's reply box, from the speech-bubble button beside the paperclip.</>
              )}{" "}
              Write <code className="rounded border bg-muted px-1 font-mono text-[11px]">{"{{pr}}"}</code> for something to fill in each time.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setEditing({ id: null, input: blank(kind) })}>
            <Plus /> New {kind}
          </Button>
        </div>
        {items.length > 0 && (
          <ul className="mt-3 flex flex-col divide-y rounded-md border">
            {items.map((t) => (
              <li key={t.id} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{t.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{[projectName(t.projectId), presetSummary(t)].filter(Boolean).join(" · ")}</div>
                </div>
                <Button variant="ghost" size="icon" className="size-7" aria-label={`Edit ${t.name}`} onClick={() => setEditing({ id: t.id, input: t })}>
                  <Pencil />
                </Button>
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-destructive" aria-label={`Delete ${t.name}`} onClick={() => setDeleting(t)}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  return (
    <>
      <Card id="templates" className="gap-0 py-0">
        {section("template")}
        {section("snippet")}
      </Card>
      {editing && <TemplateEditor key={editing.id ?? "new"} id={editing.id} initial={editing.input} projects={projects} onClose={() => setEditing(null)} />}
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>Threads already started from it aren't affected.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => deleting && window.nimis.deleteTemplate(deleting.id).catch(showError)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Select value for "keep the composer's choice" (Radix selects can't use ""). */
const KEEP = "__keep";
const ALL_PROJECTS = "__all";

function TemplateEditor({ id, initial, projects, onClose }: { id: string | null; initial: TemplateInput; projects: Project[]; onClose: () => void }) {
  const [draft, setDraft] = useState<TemplateInput>(initial);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof TemplateInput>(key: K, value: TemplateInput[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const isTemplate = draft.kind === "template";
  const fields = templateFields(draft.text);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSaving(true);
    try {
      if (id === null) await window.nimis.createTemplate(draft);
      else await window.nimis.updateTemplate(id, draft);
      onClose();
    } catch (err) {
      showError(err);
    } finally {
      setSaving(false);
    }
  };

  const preset = <T extends string>(label: string, value: T | null, options: { value: T; label: string }[], onChange: (v: T | null) => void) => (
    <div className="flex flex-col gap-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <Select value={value ?? KEEP} onValueChange={(v) => onChange(v === KEEP ? null : (v as T))}>
        <SelectTrigger size="sm" className="w-full" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={KEEP}>Default</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={save} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>
              {id === null ? "New" : "Edit"} {draft.kind}
            </DialogTitle>
            <DialogDescription>
              {isTemplate ? "Fills in the new thread page's prompt and settings. Settings left at Default keep what the page has." : "Inserted where the cursor is in a thread's reply box."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="template-name" className="text-xs text-muted-foreground">
                Name
              </Label>
              <Input id="template-name" autoFocus value={draft.name} onChange={(e) => set("name", e.target.value)} placeholder={isTemplate ? "Review a PR" : "Run the tests"} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs text-muted-foreground">Offered in</Label>
              <Select value={draft.projectId ?? ALL_PROJECTS} onValueChange={(v) => set("projectId", v === ALL_PROJECTS ? null : v)}>
                <SelectTrigger size="sm" className="w-full" aria-label="Offered in">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="template-text" className="text-xs text-muted-foreground">
              {isTemplate ? "Prompt" : "Message"}
            </Label>
            <Textarea
              id="template-text"
              rows={6}
              value={draft.text}
              onChange={(e) => set("text", e.target.value)}
              placeholder={isTemplate ? "Review PR #{{pr}} and take it through the review loop." : "Run the tests and fix anything that fails."}
            />
            <p className={cn("text-xs text-muted-foreground", !fields.length && "opacity-80")}>
              {fields.length ? <>Asks for: {fields.join(", ")}</> : <>Write {"{{name}}"} for something to fill in each time it's used.</>}
            </p>
          </div>
          {isTemplate && (
            <div className="grid grid-cols-2 gap-3">
              {preset("Where it runs", draft.workspace, [
                { value: "worktree", label: "Worktree" },
                { value: "local", label: "Local" },
              ], (v) => set("workspace", v))}
              {preset("Permission mode", draft.permissionMode, PERMISSION_MODES, (v) => set("permissionMode", v))}
              {preset("Model", draft.model, modelOptions(draft.model), (v) => set("model", v))}
              {preset("Reasoning effort", draft.effort, EFFORT_LEVELS, (v) => set("effort", v))}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

