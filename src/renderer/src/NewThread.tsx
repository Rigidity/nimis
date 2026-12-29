import { NO_PROJECT } from "@shared/types";
import { checkCommand } from "./slashCommands";
import { CommandTextarea } from "./CommandTextarea";
import { modelPickerOpen, useCodexModels } from "./codexModels";
import { ArrowUp, ChevronDown, Cpu, GitBranch, GitFork, HardDrive } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  EFFORT_LEVELS,
  type EffortLevel,
  effortLabel,
  modelLabel,
  type Project,
  type ProviderUsage,
  type Settings,
  type Thread,
  type Workspace,
} from "@shared/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { PromptInput, PromptInputBody, PromptInputFooter, type PromptInputMessage, PromptInputSubmit, PromptInputTools } from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { agentName, modelGroups, type ProviderId, providerLabel, providerOfModel } from "@shared/providers";
import { showError } from "./errors";
import { composerClass } from "./Composer";
import { issueUrl } from "@shared/links";
import { useQuoteCheck } from "./MessageRefs";
import { draftChoices, readRoleDraft, roleDraft, roleKey, selectRoleDraft, accountDraftKey, drafts, useDraft } from "./drafts";
import { showSendFailure } from "./attachmentFiles";
import { AttachButton, COMPOSER_ATTACHMENT_PROPS, ComposerAttachments, ComposerDropZone, pageOpen, sendWithComposerFiles, useComposerSend, useOpenPage, useOpenRef } from "./ComposerAttachments";
import { type AccountKey, pickedFor, threadAccount } from "@shared/accounts";
import { AccountSelect, PermissionSelect } from "./FormParts";
import { ownId } from "./pairedId";
import { ImportSessionButton } from "./ImportSession";
import { pillTrigger } from "./OptionSelect";
import { newThreadDefaults } from "@shared/projectDefaults";
import { touchScreen } from "./narrow";
import { presetPatch, type ComposerChoices, rolePrompt, ROLE_CONTEXT, roleSummary, type PromptTemplate, templatesFor } from "@shared/templates";
import { TemplateMenu, TemplatesDialog, type SyncTemplate, useTemplateFill } from "./Templates";
import { focusAtEnd } from "./typeToFocus";
import { insertIntoDraft, VoiceInput } from "./VoiceInput";
import { offered } from "./pairedApi";
import { accountStopped } from "./accountUsage";
import { UsageStopBanner } from "./UsageMeter";
import { replyText } from "./forkView";

/**
 * One composer pill for a new thread's model and reasoning effort, e.g. "Opus 5.6 · Medium". The
 * models are those of `providers`, under each provider's name when
 * there's more than one: a model's provider is the one the thread runs with.
 */
function ModelEffortMenu(props: {
  model: string;
  onModelChange: (model: string) => void;
  effort: EffortLevel;
  onEffortChange: (effort: EffortLevel) => void;
  providers: readonly ProviderId[];
  disabled?: boolean;
}) {
  const summary = `${modelLabel(props.model, useCodexModels())} · ${effortLabel(props.effort)}`;
  return (
    <DropdownMenu onOpenChange={props.providers.includes("codex") ? modelPickerOpen : undefined}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={props.disabled} className={cn(pillTrigger, "font-normal text-muted-foreground")} aria-label={`Model and reasoning effort: ${summary}`}>
          <Cpu className="size-3.5" />
          <span>{summary}</span>
          <ChevronDown className="size-3.5 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        <ModelRadioGroups value={props.model} onChange={props.onModelChange} providers={props.providers} />
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">Reasoning effort</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={props.effort} onValueChange={(v) => props.onEffortChange(v as EffortLevel)}>
          {EFFORT_LEVELS.map((e) => (
            <DropdownMenuRadioItem key={e.value} value={e.value}>
              {e.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A dropdown menu's model choices, grouped by provider when there's more than one, keeping a model
 * that isn't listed (set before the list changed) selectable under its provider.
 */
function ModelRadioGroups({ value, onChange, providers }: { value: string; onChange: (model: string) => void; providers: readonly ProviderId[] }) {
  return modelGroups(value, providers, useCodexModels()).map(({ provider, models }, i) => {
    return (
      <Fragment key={provider}>
        {i > 0 && <DropdownMenuSeparator />}
        <DropdownMenuLabel className="text-xs text-muted-foreground">{providers.length > 1 ? providerLabel(provider) : "Model"}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {models.map((m) => (
            <DropdownMenuRadioItem key={m.value} value={m.value}>
              {m.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </Fragment>
    );
  });
}

export function NewThread({
  draftKey,
  project,
  workspace: requested,
  request,
  issue,
  fork,
  template,
  templates,
  templatesLoaded,
  retryTemplates,
  syncTemplate,
  projects,
  settings,
  usage,
  upsertThread,
  onCreated,
  machine,
  held = false,
}: {
  project: Project;
  /** Where the thread was asked to run; asking again (a new `request`) applies it again, keeping the prompt. Without one, the page keeps its own. */
  workspace: Workspace | undefined;
  request: number;
  /** Where the prompt's draft is saved (see drafts.ts): one per project, GitHub issue or fork. */
  draftKey: string;
  /** The GitHub issue to link the thread to as implementing, "owner/repo#12". */
  issue?: string;
  /** Makes the thread a fork of `thread` (undefined once it's deleted) after the reply at `seq`. */
  fork?: { thread: Thread | undefined; seq: number };
  /** A template to fill the composer with, applied again with each new `request`. */
  template: PromptTemplate | undefined;
  templates: PromptTemplate[];
  templatesLoaded: boolean;
  retryTemplates?: () => void;
  syncTemplate: SyncTemplate;
  /** Those a template can be offered in. */
  projects: Project[];
  settings: Settings;
  usage: ProviderUsage;
  upsertThread: (response: Promise<Thread>) => Promise<Thread | null>;
  /** With whether a page for its draft is open: it may have been left while the thread's files copied. */
  onCreated: (t: Thread, stillHere: boolean) => void;
  /** What the linked computer the project is on is called. */
  machine?: string;
  /** It can be typed in but not started yet. */
  held?: boolean;
}) {
  // The project as its own computer knows it, which its templates name.
  const projectId = ownId(project.id);
  const noProject = projectId === NO_PROJECT;
  // A fork starts out like the thread it's forked from.
  const parent = fork?.thread;
  // Saved as it's typed (see drafts.ts), so leaving the page or quitting doesn't lose it.
  const [prompt, setPrompt, promptSnapshot] = useDraft(draftKey);
  // Keep the role reference separate from free text. A restored draft with a stale role must
  // be reselected or explicitly detached before sending, never silently run unrestricted.
  const selectionKey = "role:" + draftKey;
  const [selection] = useDraft(selectionKey);
  const restored = useMemo(() => readRoleDraft(selection), [selection]);
  const saveRole = (value: string) => {
    if (drafts.set(selectionKey, value)) toast.dismiss(selectionKey);
    else toast.warning("Role change only kept in memory. After restarting, check the role and its settings before sending.", {
      id: selectionKey, duration: Infinity, closeButton: true,
    });
  };
  const usable = useMemo(() => [
    ...templatesFor(templates, "template", projectId),
    ...(!fork ? templatesFor(templates, "role", projectId).map(t =>
      noProject ? { ...t, workspace: "local" as const } : t,
    ) : []),
  ], [templates, projectId, noProject, fork]);
  const selected = restored && templatesLoaded ? usable.find(t => t.kind === "role" && roleKey(t) === restored.key) : undefined;
  const staleRole = !!selection && !selected;
  // Only persist explicit edits. Leave inherited defaults free to follow settings on remount.
  // The project's own defaults, where it has them, in place of Settings › New threads.
  const projectDefaults = newThreadDefaults(settings, project);
  const [defaults] = useState<ComposerChoices>(() => ({
    workspace: requested ?? projectDefaults.workspace,
    permissionMode: parent?.permissionMode ?? projectDefaults.defaultPermissionMode,
    model: parent?.model ?? projectDefaults.defaultModel,
    effort: parent?.effort ?? projectDefaults.defaultEffort,
  }));
  const [managing, setManaging] = useState(false);
  const [manualEdits, configure] = useState<Partial<ComposerChoices>>(() => restored?.overrides ?? {});
  const choices = draftChoices({ manual: { ...defaults, ...manualEdits }, overrides: restored?.overrides ?? {} }, selected);
  const choose = (patch: Partial<ComposerChoices>) => {
    configure(current => ({ ...current, ...patch }));
    const current = readRoleDraft(drafts.get(selectionKey));
    if (current) saveRole(roleDraft(current.key, { ...current.overrides, ...patch }));
  };
  const { permissionMode: mode, model, effort } = choices;
  const workspace = noProject ? "local" : choices.workspace;
  // A fork carries on its parent's session, so it runs with the parent's provider.
  const provider = parent?.provider ?? providerOfModel(model);
  // Kept with the prompt, as what's meant for one account mustn't start on another.
  const accountKey = accountDraftKey(draftKey);
  const [draftAccount, setDraftAccount] = useDraft(accountKey);
  const pickAccount = (key: AccountKey | undefined) => setDraftAccount(key ?? "");
  // One of another provider's is only remembered, for when its model is picked again.
  const account = pickedFor(provider, draftAccount as AccountKey | "");
  // Set from the submit on, while the files are read and the thread is made.
  const { sending: submitting, ...guard } = useComposerSend(draftKey);
  useEffect(() => {
    // Not while it's being submitted: what it was submitted with is what it gets.
    // Explicit palette commands override even a role still loading. Ordinary navigation
    // leaves a restored role in control and gives other new threads the project's workspace.
    if (submitting) return;
    if (requested) choose({ workspace: requested });
    else if (!selection && !template) choose({ workspace: projectDefaults.workspace });
  }, [requested, request]);
  const reply = useForkReply(parent?.id, fork?.seq);
  const quoteCheck = useQuoteCheck();
  const open = useOpenRef();
  useOpenPage(draftKey);
  const page = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const focusPrompt = () => promptRef.current?.focus({ preventScroll: true });
  // An issue's draft shows from its top, to be read, but what's typed goes after it.
  useEffect(() => {
    if (issue) promptRef.current?.setSelectionRange(prompt.length, prompt.length);
  }, []);
  const { fill, dialog: fillDialog } = useTemplateFill(focusPrompt);

  // Fills in the prompt (replacing what's there) and whatever settings the template sets, once its
  // blanks are filled in; cancelling leaves the page as it was. A replaced draft can be put back:
  // one picked from the palette may replace a draft saved earlier that the user hadn't seen yet.
  const applyTemplate = (t: PromptTemplate) => {
    if (submitting) {
      toast.info("Wait for this thread to start, then use the template.");
      return;
    }
    if (t.kind === "role") {
      if (fork || (t.projectId !== null && t.projectId !== projectId)) return;
      saveRole(selectRoleDraft(t, manualEdits));
      setTimeout(() => promptRef.current && focusAtEnd(promptRef.current), 0);
      return;
    }
    fill(t, (text) => {
      // From the store, not `prompt`: the user may have typed while the blanks were being filled in.
      const replaced = drafts.get(draftKey);
      setPrompt(text);
      if (replaced.trim() && replaced !== text) {
        toast.info("Replaced your draft with the template.", { duration: 15_000, action: { label: "Undo", onClick: () => setPrompt(replaced) } });
      }
      // From the choices as they are now: they may have changed while the template's blanks were being filled in.
      choose(presetPatch(t));
      setTimeout(() => promptRef.current && focusAtEnd(promptRef.current), 0);
    });
  };
  // One picked in the command palette.
  useEffect(() => {
    if (template) applyTemplate(template);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request
  }, [request]);

  // Rejects when it fails, so the composer keeps the attachments to try again.
  const submit = async (files: PromptInputMessage["files"]) => {
    let signal: AbortSignal | undefined;
    try {
      if (!prompt.trim() || staleRole) return;
      checkCommand(selected ? rolePrompt(selected, prompt) : prompt, provider, false, files.length > 0);
      if (fork && !parent) throw new Error("The thread to fork has been deleted.");
      signal = guard.signal();
      if (!(await quoteCheck.check(prompt))) {
        // Shown as cancelled, which it was, rather than failed.
        guard.cancel();
        throw signal?.reason;
      }
      const created = await upsertThread(sendWithComposerFiles(files, { about: project.id, onProgress: guard.onProgress, signal, commit: guard.commit }, (attachments) => window.nimis.createThread({
        projectId: project.id,
        workerRole: selected && { id: selected.id, updatedAt: selected.updatedAt },
        prompt,
        attachments,
        workspace,
        permissionMode: mode,
        provider,
        model,
        effort,
        ...(!fork && account && { account }),
        ...(fork && parent && { fork: { threadId: parent.id, seq: fork.seq } }),
        ...(issue && { links: [{ target: issue, role: "implementing" as const }] }),
      })));
      // Unless it was changed while the thread was being made (from this page opened again): that's a new draft.
      // Dictation that arrived meanwhile stays in the draft.
      if (drafts.get(selectionKey) === selection) {
        drafts.clearSent(draftKey, promptSnapshot);
        if (selection && !drafts.get(draftKey)) saveRole("");
        if (!drafts.get(draftKey)) pickAccount(undefined);
      }
      if (created) onCreated(created, pageOpen(draftKey));
    } catch (err) {
      showSendFailure(err, signal, files, open);
      throw err;
    } finally {
      guard.done();
    }
  };

  return (
    // Files dropped anywhere on the page, not only on the composer, are attached.
    <div ref={page} className="relative flex min-h-0 flex-1 flex-col">
      <div className="see-through m-auto flex w-full max-w-180 flex-col gap-4.5 px-6 py-10">
        {fork ? (
          <div className="flex flex-col items-center gap-2 text-center">
            <h1 className="text-[22px] font-semibold tracking-tight">
              {parent ? (
                <>
                  What should the fork of <span className="text-muted-foreground">{parent.title}</span> try{machine && ` on ${machine}`}?
                </>
              ) : (
                "The thread to fork has been deleted"
              )}
            </h1>
            {parent && (
              <p className="flex max-w-full items-start gap-1.5 text-xs text-muted-foreground">
                <GitFork className="mt-px size-3.5 shrink-0" />
                <span className="line-clamp-2 text-left">
                  Carries on from {agentName(provider)}'s reply{reply ? <>: “{reply}”</> : "."}
                </span>
              </p>
            )}
          </div>
        ) : (
          <h1 className="text-center text-[22px] font-semibold tracking-tight">
            What should {agentName(provider)} work on{noProject ? "?" : <> in <span className="text-muted-foreground">{project.name}</span>?</>}
          </h1>
        )}
        {selection && <div className="rounded-md border p-3 text-sm">
          <div className="flex items-center justify-between gap-2">
            <strong className="truncate">{selected ? "Role · " + selected.name : templatesLoaded ? "Role changed or unavailable" : "Role not yet verified"}</strong>
            <Button variant="ghost" size="sm" disabled={submitting} onClick={() => saveRole("")}>Remove role</Button>
          </div>
          {selected ? <>
            <p className="mb-2 text-xs text-muted-foreground">{roleSummary({ ...choices, workspace })}</p>
            <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words">{selected.text}</p>
            <p className="mt-2 text-xs text-muted-foreground">{ROLE_CONTEXT}</p>
          </> : templatesLoaded ? <p role="alert">Select the role again or remove it before starting.</p>
            : !retryTemplates && <p role="status">Waiting for worker roles to load.</p>}
        </div>}
        {retryTemplates && <p role="alert" className="text-sm">Could not load templates and roles. <Button variant="outline" size="sm" onClick={retryTemplates}>Retry</Button></p>}
        {issue && <p className="text-center text-xs text-muted-foreground">Links the thread to <a className="underline" href={issueUrl(issue)} target="_blank" rel="noreferrer">{issue}</a> as implementing.</p>}
        <UsageStopBanner picking={!parent} provider={provider} account={parent ? threadAccount(parent) : account} accounts={settings.accounts} usage={usage} stopPercent={settings.usageStopPercent} machine={machine} />
        <PromptInput className={composerClass} onSubmitCapture={guard.onSubmitCapture} onSubmit={(message) => submit(message.files)} {...COMPOSER_ATTACHMENT_PROPS}>
          <ComposerDropZone zone={page} disabled={submitting} />
          <ComposerAttachments progress={guard.progress} cancelState={guard.cancelState} onCancel={guard.cancel} />
          <PromptInputBody>
            <CommandTextarea textareaRef={promptRef} placeholder={fork ? "What to do differently from here…" : "Describe the task…"}
              value={prompt} setValue={setPrompt} readOnly={submitting} providers={parent ? [parent.provider] : settings.providers}
              model={model} onModel={model => choose({ model })} />
          </PromptInputBody>
          <PromptInputFooter className="@container/composer flex-wrap">
            <PromptInputTools className="min-w-0 flex-wrap gap-2">
              {/* A fork always gets a worktree of its own, so it can't change the original's files. */}
              {!fork && !noProject && (
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={workspace}
                  onValueChange={(v) => v && choose({ workspace: v as Workspace })}
                  disabled={submitting}
                  aria-label="Where the thread runs"
                >
                  <ToggleGroupItem value="worktree" className="h-7 gap-1.5 px-2.5 text-xs">
                    <GitBranch className="size-3.5" /> Worktree
                  </ToggleGroupItem>
                  <ToggleGroupItem value="local" className="h-7 gap-1.5 px-2.5 text-xs">
                    <HardDrive className="size-3.5" /> Local
                  </ToggleGroupItem>
                </ToggleGroup>
              )}
              {/* Taken when it's submitted: changing them while its files copy would do nothing. */}
              <PermissionSelect provider={provider} pill value={mode} onChange={(permissionMode) => choose({ permissionMode })} disabled={submitting} />
              <ModelEffortMenu
                disabled={submitting}
                model={model}
                onModelChange={(model) => choose({ model })}
                effort={effort}
                onEffortChange={(effort) => choose({ effort })}
                providers={parent ? [parent.provider] : settings.providers}
              />
              {/* A fork carries on its parent's session, which is in its parent's account. */}
              {!fork && <AccountSelect pill provider={provider} accounts={settings.accounts} stopped={(key) => accountStopped(key, usage, settings.usageStopPercent, Date.now())} value={account} onChange={pickAccount} disabled={submitting} />}
            </PromptInputTools>
            <div className="ml-auto flex min-w-0 items-center gap-1">
              <VoiceInput enabled={settings.voiceModel !== "off"} disabled={submitting} context={{ projectId: project.id }} draftKey={draftKey} onText={insertIntoDraft(promptRef, prompt, setPrompt)} />
              <TemplateMenu templates={usable} onPick={applyTemplate} onManage={offered(project.id, "createTemplate") ? () => setManaging(true) : undefined} returnFocus={focusPrompt} disabled={submitting || !templatesLoaded} />
              <AttachButton disabled={submitting} />
              <PromptInputSubmit
                className="rounded-full"
                disabled={!prompt.trim() || staleRole || submitting || held || (fork && !parent)}
                status={submitting ? "submitted" : undefined}
                aria-label={fork ? "Start fork" : "Start thread"}
              >
                {submitting ? undefined : <ArrowUp />}
              </PromptInputSubmit>
            </div>
          </PromptInputFooter>
        </PromptInput>
        {/* Outside the form: React events bubble through portals, so submitting one of these would start the thread too. */}
        {fillDialog}
        {managing && <TemplatesDialog syncTemplate={syncTemplate} templates={templates} projects={projects} providers={settings.providers} onClose={() => setManaging(false)} returnFocus={focusPrompt} />}
        {quoteCheck.dialog}
        <p className="text-center text-xs text-muted-foreground/80">
          {fork ? (
            <>
              Creates a <code className="font-mono">{settings.branchPrefix}…</code> branch{machine && ` on ${machine}`} from the commit the original was on at that reply. The original thread is left as it is.{" "}
            </>
          ) : noProject ? (
            <>Runs in its own folder{machine && ` on ${machine}`} without a Git repository. </>
          ) : workspace === "worktree" ? (
            <>
              Creates a <code className="font-mono">{settings.branchPrefix}…</code> branch{machine && ` on ${machine}`} from the latest default branch.{" "}
            </>
          ) : (
            <>Runs directly in {project.path}{machine && ` on ${machine}`}. </>
          )}
          {touchScreen() ? (
            <>Tap ↑ to start. Return adds a new line.</>
          ) : (
            <><Kbd>↩</Kbd> to start, <Kbd>⇧</Kbd> <Kbd>↩</Kbd> for a new line</>
          )}
        </p>
        {!fork && !noProject && offered(project.id, "importSession") && settings.providers.includes("claude") && (
          <ImportSessionButton project={project} accounts={settings.accounts} disabled={submitting} upsertThread={upsertThread} onImported={(t) => onCreated(t, true)} />
        )}
      </div>
    </div>
  );
}

/** The text of the reply a fork carries on from, once the thread's events have loaded. */
function useForkReply(threadId: string | undefined, seq: number | undefined): string | null {
  const [reply, setReply] = useState<string | null>(null);
  useEffect(() => {
    if (!threadId || seq === undefined) return;
    let live = true;
    window.nimis.getEvents(threadId).then((events) => live && setReply(replyText(events, seq)), showError);
    return () => {
      live = false;
    };
  }, [threadId, seq]);
  return reply;
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-b-2 px-1 font-sans text-[11px]">{children}</kbd>;
}
