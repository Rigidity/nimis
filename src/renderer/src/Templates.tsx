import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { Owner, useDecisionComputer, useDecisionOwner } from "./decisionOwner";
import { pairedId } from "./pairedId";
import { modelPickerOpen, useCodexModels, useModelDiscovery } from "./codexModels";
// Templates and worker roles: the new-thread composer's menu of them, the dialog that fills in a
// template's {{placeholders}}, and the one that manages them all.

import { toast } from "sonner";
import { FileText, Pencil, Plus, Trash2 } from "lucide-react";
import { createContext, type FormEvent, useContext, useRef, useState } from "react";
import { type ApprovalRequest, NO_PROJECT, EFFORT_LEVELS, modelOptions, permissionModeLabel, permissionModes, permissionWithin, providerOfModel, type Project, WORKSPACES } from "@shared/types";
import type { ProviderId } from "@shared/providers";
import { editedNames, plainNames } from "@shared/plainNames";
import { duplicateRole, ROLE_CONTEXT, roleSummary, exportRoleSettings, fillTemplate, presetSummary, type PromptTemplate, type TemplateInput, type TemplateKind, templateFields } from "@shared/templates";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { drafts, templateDraftKey } from "./drafts";
import { showError } from "./errors";
import { useKeptForm } from "./keptForm";
import { OptionSelect } from "./OptionSelect";

/**
 * Using a template: `fill` hands its text to `done` at once when it has no placeholders,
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
            <Button type="submit">Use template</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The new-thread composer's menu of templates for the project, with a way to manage them. Once an item
 * is picked, the focus goes to `returnFocus` (the composer) rather than back to the button, where the
 * next Enter would open the menu again. Closing it without a pick (Escape) hands it back to the button.
 */
export function TemplateMenu(props: { templates: PromptTemplate[]; onPick: (t: PromptTemplate) => void; /** Undefined where they can't be managed from here. */ onManage?: () => void; returnFocus: () => void; disabled?: boolean }) {
  const picked = useRef<"template" | "manage">(undefined);
  const tooltip = "Start from a template or worker role";
  return (
    <DropdownMenu onOpenChange={(open) => open && (picked.current = undefined)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <PromptInputButton className="rounded-full text-muted-foreground" aria-label={tooltip} disabled={props.disabled}>
              <FileText />
            </PromptInputButton>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        className="w-72"
        onCloseAutoFocus={(e) => {
          if (!picked.current) return;
          e.preventDefault();
          // The dialog for managing them takes the focus itself.
          if (picked.current === "template") props.returnFocus();
        }}
      >
        <DropdownMenuLabel className="text-xs text-muted-foreground">Templates</DropdownMenuLabel>
        {props.templates.length === 0 ? (
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">None for this project yet.</DropdownMenuLabel>
        ) : (
          props.templates.map((t) => {
            const summary = presetSummary(t);
            return (
              <DropdownMenuItem
                key={t.id}
                className="flex-col items-start gap-0"
                onSelect={() => {
                  picked.current = "template";
                  props.onPick(t);
                }}
              >
                <span className="w-full truncate">{t.kind === "role" && "Role · "}{t.name}</span>
                {summary && <span className="w-full truncate text-xs text-muted-foreground">{summary}</span>}
              </DropdownMenuItem>
            );
          })
        )}
        {props.onManage && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              picked.current = "manage";
              props.onManage!();
            }}
          >
            <Pencil /> Manage templates and roles…
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type SyncTemplate = (id: string, patch: Partial<TemplateInput>) => Promise<void>;

/** Lists, adds, edits and deletes templates and worker roles. Each change is saved at once. */
export function TemplatesDialog({ templates, projects, providers, syncTemplate, onClose, returnFocus }: { syncTemplate: SyncTemplate; templates: PromptTemplate[]; projects: Project[]; providers: readonly ProviderId[]; onClose: () => void; returnFocus: () => void }) {
  const [editing, setEditing] = useState<{ id: string | null; input: TemplateInput; slot?: string } | null>(null);
  const [confirmation, setDeleting] = useState<PromptTemplate | null>(null);
  const deleting = templates.find(t => t.id === confirmation?.id && t.updatedAt === confirmation.updatedAt);
  const live = templates.find(t => t.id === editing?.id);
  // The dialogs opened from here have no trigger of their own to give the focus back to.
  const opener = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const refocus = (e: Event) => {
    e.preventDefault();
    // A deleted one's button is gone.
    (opener.current?.isConnected ? opener.current : list.current)?.focus();
  };
  const projectName = (id: string | null) => (id === null ? "All projects" : (projects.find((p) => p.id === id)?.name ?? ""));
  const blank = (kind: TemplateKind): TemplateInput => ({ kind, projectId: null, name: "", text: "", workspace: null, permissionMode: null, model: null, effort: null });

  const section = (kind: TemplateKind) => {
    const items = templates.filter((t) => t.kind === kind);
    return (
      <div className="px-4 py-4 not-first:border-t sm:px-6">
        <div className="flex items-start gap-6">
          <div className="min-w-0 flex-1">
            <div className="font-medium">{kind === "role" ? "Worker roles" : "Templates"}</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {kind === "role" ? (
                <>Instructions shared by threads, assistants and schedules for the workers they start. Changes affect future workers only. Duplicate leaves out the permission mode. Export copies only the workspace, built-in model and effort.</>
              ) : (
                <>
                  A prompt to start a thread from, with the settings it should run with. Pick one from the new thread page or the command palette; you can still edit it before
                  starting. Write <code className="rounded border bg-muted px-1 font-mono text-[11px]">{"{{pr}}"}</code> for something to fill in each time.
                </>
              )}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setEditing({ id: null, input: blank(kind), slot: kind })}>
            <Plus /> New {kind}
          </Button>
        </div>
        {items.length > 0 && (
          <ul className="mt-3 flex flex-col divide-y rounded-md border">
            {items.map((t) => (
              <li key={t.id} className={cn("flex items-center gap-3 px-3 py-2", kind === "role" && "flex-wrap")}>
                <div className={cn("min-w-0 flex-1", kind === "role" && "basis-40")}>
                  <div className="truncate text-sm">{t.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{[projectName(t.projectId), presetSummary(t)].filter(Boolean).join(" · ")}</div>
                </div>
                {kind === "role" && <>
                  <Button variant="ghost" size="sm" onClick={() => setEditing({ id: null, input: duplicateRole(t), slot: copySlot(t) })}>Duplicate</Button>
                  <Button variant="ghost" size="sm" onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(exportRoleSettings(t));
                      toast.success("Sanitized template copied without names, instructions or grants.");
                    } catch (error) { showError(error); }
                  }}>Export</Button>
                </>}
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
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] gap-0 p-0 sm:max-w-2xl"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            returnFocus();
          }}>
          <DialogHeader className="border-b px-4 py-4 pr-12 sm:px-6 sm:pr-12">
            <DialogTitle>Templates and roles</DialogTitle>
            <DialogDescription>Saved prompts to start threads from, and shared instructions for workers.</DialogDescription>
          </DialogHeader>
          <div ref={list} tabIndex={-1} className="overflow-y-auto text-sm" onClickCapture={(e) => (opener.current = (e.target as Element).closest("button"))}>
            {section("template")}
            {section("role")}
          </div>
        </DialogContent>
      </Dialog>
      {editing && <TemplateEditor syncTemplate={syncTemplate} slot={editing.slot} key={editing.id ?? "new"} id={editing.id} initial={live ?? editing.input} missing={!!editing.id && !live} projects={projects} providers={providers} onClose={() => setEditing(null)} onCloseAutoFocus={refocus} />}
      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent onCloseAutoFocus={refocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>Threads already started from it aren't affected.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => deleting && window.nimis.deleteTemplate(deleting.id, deleting.updatedAt).then(() => void drafts.save(templateDraftKey(copySlot(deleting)), { text: "" }), showError)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Select values for "keep the page's choice" and "every project" (Radix selects can't use ""). */
const KEEP = "__keep";
const ALL_PROJECTS = "__all";

/** Where a template can be offered. Not in an assistant's home, where no thread starts from one. */
export const offeredIn = (projects: Project[], label: (project: Project) => string) =>
  [{ value: ALL_PROJECTS, label: "All projects" }, ...projects.filter((p) => !p.assistant).map((p) => ({ value: p.id, label: label(p) }))];

/** Where an unsaved copy of a template is kept. */
const copySlot = (of: PromptTemplate) => `copy:${of.id}`;

const templateEdits = new Map<string, Autosave<TemplateInput>>();

export const RoleReviewProviders = createContext<readonly ProviderId[] | undefined>(undefined);

type RoleReviewProps = { id: string; proposal: NonNullable<ApprovalRequest["roleProposal"]> };

export function RoleReview({ id, proposal }: RoleReviewProps) {
  const providers = useContext(RoleReviewProviders);
  const decisions = useDecisionOwner();
  const [editor, setEditor] = useState<import("@shared/desktop").RoleReviewData>();
  const cancel = () => decisions.resolveApproval(id, false).catch(showError);
  const review = async () => {
    const api = window.nimis;
    const { replace, draft } = proposal;
    const { projects, previous, providers: enabled } = decisions.reviewWorkerRole
      ? await decisions.reviewWorkerRole(id)
      : {
          projects: await api.listProjects(),
          previous: replace ? (await api.listTemplates()).find(t => t.id === replace.id && t.kind === "role") : undefined,
          providers: providers!,
        };
    const repos = projects.filter(p => !p.assistant);
    if ((replace && previous?.updatedAt !== replace.updatedAt) || (draft.projectId !== null && !repos.some(p => p.id === draft.projectId))) {
      throw new Error("Role or project changed. Cancel and request a fresh proposal.");
    }
    setEditor({ projects: repos, previous, providers: enabled });
  };
  return (
    <div className="flex flex-wrap items-center gap-2 p-3 text-sm">
      <span className="min-w-0 flex-1 break-words">{proposal.replace ? "Replace" : "Create"} shared worker role · {proposal.draft.name}</span>
      <Button size="sm" variant="outline" onClick={cancel}>Cancel</Button>
      <Button size="sm" disabled={!decisions.reviewWorkerRole && !providers} onClick={() => review().catch(showError)}>Review and edit</Button>
      {editor && <TemplateEditor providers={editor.providers} id={null} initial={proposal.draft} missing={false} projects={editor.projects}
        review={{ id, previous: editor.previous, cancel }} onClose={() => setEditor(undefined)} />}
    </div>
  );
}

function TemplateEditor({ slot, id, initial, missing, projects, providers, onClose, onCloseAutoFocus, syncTemplate, review }: {
  /** Where a new template is kept until it's created or cancelled. */
  slot?: string; review?: { id: string; previous?: PromptTemplate; cancel: () => void }; missing: boolean; syncTemplate?: SyncTemplate; id: string | null; initial: TemplateInput; projects: Project[]; providers: readonly ProviderId[]; onClose: () => void; onCloseAutoFocus?: (e: Event) => void }) {
  const decisions = useDecisionOwner();
  const owner = useContext(Owner);
  const computer = useDecisionComputer();
  const localModels = useCodexModels();
  const linkedModels = useModelDiscovery(!!owner && !!review && providers.includes("codex"), owner && pairedId(owner.trustId, initial.projectId ?? NO_PROJECT));
  const codexModels = owner && review ? linkedModels : localModels;
  const [created, setCreated] = useState(() => review ? { ...initial, plainNames: plainNames(initial.text) } : initial);
  const kept = useKeptForm(templateDraftKey(slot ?? "none"), initial);
  // The backend trims names. Keep the space between words during typing pauses.
  const [typedName, setTypedName] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [queue] = useState(() => {
    if (!id) return new Autosave<TemplateInput>();
    if (!templateEdits.has(id)) templateEdits.set(id, new Autosave<TemplateInput>(showError));
    return templateEdits.get(id)!;
  });
  const { patch, pending, errors } = useEdits(queue);
  const last = useRef(initial);
  if (!missing) last.current = initial;
  const draft = id ? { ...(missing ? last.current : initial), ...patch } : slot ? kept.form : created;
  const set = <K extends keyof TemplateInput>(key: K, value: TemplateInput[K]) => {
    if (id && syncTemplate) queue.edit(initial, key, value, change => syncTemplate(id, change), key === "plainNames" ? "text" : key);
    else if (slot) kept.change({ [key]: value });
    else setCreated(d => ({ ...d, [key]: value }));
  };
  const isRole = draft.kind === "role";
  const fields = templateFields(draft.text);
  const previousMode = review?.previous?.permissionMode;
  const disabledModel = review && draft.model && !providers.includes(providerOfModel(draft.model));
  const scope = (project: Project) => review ? `${project.name} · ${project.path}` : project.name;

  const save = async (e: FormEvent | React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if ((id && !missing) || saving) return;
    if (slot) return kept.save(() => window.nimis.createTemplate(draft), onClose).catch(showError);
    setSaving(true);
    try {
      if (review) await decisions.approveWorkerRole(review.id, draft);
      else await window.nimis.createTemplate(draft);
      onClose();
    } catch (err) {
      showError(err);
    } finally {
      setSaving(false);
    }
  };

  // A preset select, with Default (null: keep the page's choice) first.
  const preset = <T extends string>(label: string, value: T | null, options: { value: T; label: string; description?: string }[], onChange: (v: T | null) => void, onOpenChange?: (open: boolean) => void) => (
    <div className="flex flex-col gap-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <OptionSelect<string> onOpenChange={onOpenChange} label={label} options={[{ value: KEEP, label: "Default" }, ...options]} value={value ?? KEEP} onChange={(v) => onChange(v === KEEP ? null : (v as T))} />
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        <form onSubmit={review ? e => { e.preventDefault(); e.stopPropagation(); } : save} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>
              {review ? "Review shared worker role" : (id === null ? "New" : "Edit") + " " + draft.kind}
            </DialogTitle>
            <DialogDescription>
              {review && computer && <strong className="block break-words">On {computer}</strong>}
              {isRole ? "Shared instructions. Keep secrets out. Default fields use the launch settings." : "Fills in the new thread page's prompt and settings. Settings left at Default keep what the page has."}
            </DialogDescription>
          </DialogHeader>
          {review && <div className="space-y-1 text-sm">
            <p>Applies to future workers across threads and assistants. No account or schedule changes. Default keeps the launch choice.</p>
            <p className="break-all">Proposed scope · {projects.find(p => p.id === draft.projectId)?.path ?? "All projects"}</p>
            {disabledModel && <p role="alert">{draft.model} is disabled. Choose an enabled model or Default.</p>}
            {review.previous && <p>Current permission mode · {previousMode ? permissionModeLabel(previousMode) : "Default"}</p>}
            {previousMode && !draft.permissionMode && <p className="font-medium text-destructive">Default removes the saved permission mode. Future workers can run up to the caller’s permissions.</p>}
            {previousMode && draft.permissionMode && !permissionWithin(draft.permissionMode, previousMode) && <p className="font-medium text-destructive">This raises the role’s permission limit.</p>}
            {draft.permissionMode === "bypassPermissions" && <p className="font-medium text-destructive">Bypass lets workers run tools without asking.</p>}
            {review.previous && <details className="break-words">
              <summary className="cursor-pointer">Replacing {review.previous.name} · Show current settings</summary>
              <p>{projects.find(p => p.id === review.previous?.projectId)?.path ?? "All projects"}</p>
              <p>{presetSummary(review.previous) || "Default presets"}</p>
              <p className="whitespace-pre-wrap">{review.previous.text}</p>
            </details>}
          </div>}
          <fieldset disabled={kept.saving} className="contents disabled:pointer-events-none">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="template-name" className="text-xs text-muted-foreground">
                Name
              </Label>
              <Input id="template-name" autoFocus value={typedName ?? draft.name} onBlur={() => setTypedName(undefined)}
                onChange={e => { setTypedName(e.target.value); set("name", e.target.value); }} placeholder="Review a PR" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs text-muted-foreground">Offered in</Label>
              <OptionSelect<string>
                label="Offered in"
                options={offeredIn(projects, scope)}
                value={draft.projectId ?? ALL_PROJECTS}
                onChange={(v) => set("projectId", v === ALL_PROJECTS ? null : v)}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="template-text" className="text-xs text-muted-foreground">
              {isRole ? "Instructions" : "Prompt"}
            </Label>
            <Textarea
              id="template-text"
              rows={6}
              value={draft.text}
              onChange={(e) => {
                if (draft.plainNames?.length) set("plainNames", editedNames(draft, e.target.value, e.target.selectionStart));
                set("text", e.target.value);
              }}
              placeholder={isRole ? "Compare primary sources and cite each finding." : "Review PR #{{pr}} and take it through the review loop."}
            />
            <p className={cn("text-xs text-muted-foreground", !fields.length && "opacity-80")}>
              {isRole ? "Instructions are used literally before the task." : fields.length ? <>Asks for: {fields.join(", ")}</> : <>Write {"{{name}}"} for something to fill in each time it's used.</>}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {preset("Where it runs", draft.workspace, WORKSPACES, (v) => set("workspace", v))}
            {preset("Permission mode", draft.permissionMode, permissionModes(draft.model ? providerOfModel(draft.model) : undefined), (v) => set("permissionMode", v))}
            {preset("Model", draft.model, modelOptions(draft.model, providers, codexModels), (v) => set("model", v), providers.includes("codex") ? modelPickerOpen : undefined)}
            {preset("Reasoning effort", draft.effort, EFFORT_LEVELS, (v) => set("effort", v))}
          </div>
          {isRole && <div className="space-y-1 text-xs text-muted-foreground">
            <p className="break-words">{roleSummary(draft)}</p>
            <p>{ROLE_CONTEXT}</p>
          </div>}
          </fieldset>
          <DialogFooter>
            {review ? <>
              <Button type="button" variant="outline" disabled={saving} onClick={review.cancel}>Cancel proposal</Button>
              <Button type="button" disabled={saving || !!disabledModel} onClick={save}>Approve and {review.previous ? "replace" : "create"} role</Button>
            </> : id && !missing ? <>
              <AutosaveStatus queue={queue} />
              <Button type="button" disabled={pending || !!errors.length} onClick={onClose}>Done</Button>
            </> : <>
              <Button type="button" variant="outline" onClick={() => { if (slot) kept.forget(); onClose(); }}>Cancel</Button>
              {missing && <p role="alert">Deleted on another device. Create a copy to keep these edits.</p>}
              <Button type="submit" disabled={saving || kept.saving || pending}>Create {draft.kind}</Button>
            </>}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

