import { ROUTINE_UPDATES } from "@shared/attention";
import { notificationOrigin } from "@shared/notificationOrigin";
import { signsBuild } from "@shared/packageSeal";
import { AssistantUpdatesCard } from "./AssistantUpdates";
import { Bell, ChevronRight, FileText, Gauge, GitPullRequest, HardDrive, Palette, Mic, Plus, SlidersHorizontal, Smartphone, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  CLEANUP_DELAYS,
  DEFAULT_SNOOZE_MINUTES,
  snoozeLabel,
  BYPASS_ASKS,
  RELAUNCH_POLICIES,
  VOICE_MODELS,
  type Project,
  type ProviderUsage,
  type RelaunchInfo,
  type ProviderStatus,
  type Settings,
  type Thread,
  USAGE_STOP_PERCENTS,
  MAX_BUILD_SLOTS,
} from "@shared/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { enabledModel, PROVIDER_IDS, type ProviderId, providerLabel, providerOfModel } from "@shared/providers";
import { showError } from "./errors";
import { useLoadOnce } from "./firstLoad";
import { LoadFailure } from "./LoadFailure";
import { scrollToStart } from "./scrollToStart";
import { githubState, reReviewRules } from "./linkView";
import { defaultAssistantHome } from "./assistantHome";
import { AssistantCard, GlassesCard, PhoneNotificationsCard, VoiceShortcutCard } from "./Assistant";
import { AssistantMemory } from "./AssistantMemory";
import { AssistantPreferencesCard } from "./AssistantPreferences";
import { CUSTOM_APP, openAppOptions } from "@shared/openIn";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Autosave, useEdits } from "./settingsDraft";
import { AutosaveStatus } from "./AutosaveStatus";
import { addSnoozeLength } from "./snoozeLengths";
import { EffortSelect, ModelSelect, PermissionSelect, SettingRow, SettingWarning } from "./FormParts";
import { StorageSettings } from "./Storage";
import { DesktopSettings, type DesktopPoll } from "./Desktops";
import { OptionSelect, withCurrent } from "./OptionSelect";
import { sleepAlertsSetter, SleepSetting, sleepSetter } from "./SleepMode";
import { QuestionSettings } from "./QuestionMode";
import { useBackendState } from "./state";
import { useNarrow } from "./narrow";
import { AppearanceSettings } from "./AppearanceSettings";
import { RemoteAccessCard } from "./RemoteAccess";
import { type PromptTemplate } from "@shared/templates";
import { TemplatesSettings } from "./Templates";
import { voiceShortcutLabel } from "./voice";
import { useSpeechState } from "./VoiceInput";
import { ReadAloudDeviceSettings, useReadAloudState } from "./ReadAloud";
import { WorkerModelsCard } from "./WorkerModelsCard";

/** The choices for Settings.buildSlots. */
const BUILD_SLOT_OPTIONS = [
  { value: "off", label: "Off" },
  ...Array.from({ length: MAX_BUILD_SLOTS }, (_, i) => ({ value: String(i + 1), label: i === 0 ? "1 at a time" : `${i + 1} at once` })),
];

/** The choices for Settings.usageStopPercent, keeping one set outside them (through the API). */
function usageStopOptions(current: number | null) {
  const percents = withCurrent(USAGE_STOP_PERCENTS, current);
  return [{ value: "off", label: "Never" }, ...percents.map((p) => ({ value: String(p), label: `At ${p}% of a weekly limit` }))];
}

export const preferences = new Autosave<Settings>(showError);
type Destination = Pick<Settings, "ntfyTopic" | "ntfyToken">;
const destinations = new Autosave<{ pair: Destination }>(showError);
export type SyncSettings = (patch?: Partial<Settings>, base?: Partial<Settings>) => Promise<Settings>;

export function LengthsDialog({ settings, syncSettings, close }: { settings: Settings; syncSettings: SyncSettings; close: () => void }) {
  const { patch } = useEdits(preferences);
  const [text, setText] = useState("");
  return (
    <Dialog open onOpenChange={open => !open && close()}>
      <DialogContent>
        <DialogTitle>Snooze lengths</DialogTitle>
        <DialogDescription>These choices apply to every thread on all devices.</DialogDescription>
        <SnoozeLengths value={patch.snoozeMinutes ?? settings.snoozeMinutes} onChange={value => preferences.edit(settings, "snoozeMinutes", value, syncSettings)} text={text} onTextChange={setText} />
        <AutosaveStatus queue={preferences} />
      </DialogContent>
    </Dialog>
  );
}

/** The parts of the Settings page, in the order its side menu lists them. */
const SETTINGS_SECTIONS = [
  { id: "general", label: "General", icon: SlidersHorizontal, description: "Providers, new threads, questions, apps, startup, names and folders." },
  { id: "appearance", label: "Appearance", icon: Palette, description: "Themes, tool calls, progress messages and web images." },
  { id: "notifications", label: "Notifications", icon: Bell, description: "Desktop alerts, phone notifications, quiet hours and alarms." },
  { id: "assistant", label: "Assistant", icon: Sparkles, description: "Preferences, memory, updates and handoffs." },
  { id: "github", label: "GitHub and Jira", icon: GitPullRequest, description: "Links, settling, PR follow-up, re-reviews and PR writing." },
  { id: "usage", label: "Usage and limits", icon: Gauge, description: "Weekly limits, workers' models, bypass checks and relaunches." },
  { id: "templates", label: "Templates", icon: FileText, description: "Templates, snippets and worker roles." },
  { id: "voice", label: "Voice", icon: Mic, description: "Dictation, read aloud, Siri and Even G2 glasses." },
  { id: "storage", label: "Storage and maintenance", icon: HardDrive, description: "Cleanup, disk use, build turns and relaunching." },
  { id: "remote-access", label: "Remote access", icon: Smartphone, description: "Use Nimis from your phone or another computer. Changes apply at once." },
] as const;

/** A section, or a part of one to scroll to. */
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"] | "disk";

export function Heading({ children, id }: { children: string; id?: string }) {
  return <h3 id={id} className="mt-2 scroll-mt-14 text-sm font-semibold">{children}</h3>;
}

type TimelinePreferences = Pick<Settings, "collapseToolCalls" | "intermediateText">;

export function TimelineSettings({ draft, set }: {
  draft: TimelinePreferences;
  set: <K extends keyof TimelinePreferences>(key: K, value: Settings[K]) => void;
}) {
  return (
    <Card className="gap-0 py-0">
      <SettingRow title="Tool calls" id="collapse-tool-calls">
        <OptionSelect label="Tool calls" id="collapse-tool-calls" value={draft.collapseToolCalls}
          onChange={(value) => set("collapseToolCalls", value)} options={[
            { value: "none", label: "Don’t collapse" },
            { value: "routine", label: "Collapse routine calls" },
            { value: "all", label: "Collapse everything" },
          ]} />
        <p className="mt-1 text-xs text-muted-foreground">
          {draft.collapseToolCalls === "none" ? "Show each call with its input and output."
            : draft.collapseToolCalls === "all" ? "Fold every call into steps. Keep pending decisions visible."
            : "Keep failures, decisions and subagents visible."}
        </p>
      </SettingRow>
      <SettingRow title="Intermediate text" id="intermediate-text">
        <OptionSelect label="Intermediate text" id="intermediate-text" value={draft.intermediateText}
          onChange={(value) => set("intermediateText", value)} options={[
            { value: "show", label: "Always show" },
            { value: "after", label: "Hide after the turn" },
            { value: "hide", label: "Always hide" },
          ]} />
        <p className="mt-1 text-xs text-muted-foreground">
          {draft.intermediateText === "show" ? "Show progress messages. Expand tool groups or previews to read reasoning."
            : draft.intermediateText === "after" ? "Fold updates when the turn ends."
            : "Keep one live status line. Expand to read more."}
        </p>
      </SettingRow>
    </Card>
  );
}

function ReReviewSettings({ threads }: { threads: Thread[] }) {
  const rules = reReviewRules(threads);
  if (!rules.length) return null;
  return (
    <SettingRow title="Re-review on push" description="Disabling a rule takes effect immediately." stacked>
        <ul className="divide-y">
          {rules.map(({ reviewer, settled, link, head }) => (
            <li key={link.id} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1 text-sm wrap-anywhere">
                {link.ref}{githubState(link) === "closed" && " (closed)"}
                <p className="text-xs text-muted-foreground">
                  Reviewer: {reviewer}{settled && " (settled)"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {head ? <>Last seen head <code title={head}>{head.slice(0, 8)}</code></> : "No head observed yet"}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Disable re-review of ${link.ref} by ${reviewer}`}
                onClick={() => window.nimis.setAutoReview(link.threadId, link.id, false).catch(showError)}
              >
                Disable
              </Button>
            </li>
          ))}
        </ul>
    </SettingRow>
  );
}

/** The cleanup menu: never, or a delay. One set outside the usual ones (through the API) is still shown, in hours. */
function cleanupOptions(hours: number | null) {
  const delays = withCurrent(CLEANUP_DELAYS.map((d) => d.value), hours);
  return [{ value: "null", label: "Never" }, ...delays.map((h) => ({ value: String(h), label: `After ${CLEANUP_DELAYS.find((d) => d.value === h)?.label ?? `${h} hours`}` }))];
}

/**
 * `onPlan`: a session has reported plan usage. Without it (an API key login, or none reported yet)
 * there's nothing to stop work at.
 */
export function SettingsView({
  settings,
  onPlan,
  syncSettings,
  syncTemplate,
  usage,
  templates,
  projects,
  threads,
  section,
  onSection,
  onOpenThread,
  onOpenPeer,
  onOpenProject,
  onOpenUsageHistory,
  desktops,
}: {
  desktops: DesktopPoll;
  threads: Thread[];
  settings: Settings;
  onPlan: boolean;
  syncSettings: SyncSettings;
  syncTemplate: ReturnType<typeof useBackendState>["syncTemplate"];
  usage: ProviderUsage;
  templates: PromptTemplate[];
  projects: Project[];
  /** The section to show, from the view; none shows General, or on a phone the list of sections. */
  section?: SettingsSection;
  onSection: (section: SettingsSection | undefined) => void;
  onOpenThread: (threadId: string) => void;
  onOpenPeer: (id: string, trustId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenUsageHistory: () => void;
}) {
  const defaultHome = defaultAssistantHome(projects, settings);
  /** The assistant the voice shortcut and the glasses ask. */
  const assistantRecipient = threads.find(t => t.assistant && !t.assistantDisabled && t.projectId === defaultHome)?.title;
  /** Why the glasses' replies can't go to the phone too (see Settings.glassesPhoneReplies), if they can't. */
  const glassesPhoneBlocked = !settings.ntfyTopic ? "Set up phone notifications first, in Settings → Notifications."
    : !settings.alertPreview ? "Turn on alert previews first, in Settings → Notifications."
    : null;
  const [selectedHome, selectHome] = useState<string>();
  const { patch, pending, errors } = useEdits(preferences);
  const draft = { ...settings, ...patch };
  // Keep the destination shown when typing began, even on a live refresh.
  // Compare and write the pair together. A stale edit needs explicit recovery.
  const phone = useEdits(destinations);
  const pair = { ntfyTopic: settings.ntfyTopic, ntfyToken: settings.ntfyToken };
  const destination = phone.patch.pair ?? pair;
  const editDestination = (next: Destination) => {
    destinations.edit({ pair }, "pair", next, (value, base) => syncSettings(value.pair, base.pair), "pair", null);
  };
  useEffect(() => destinations.flush, [section]);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    const group = key === "editorCommand" ? "editor" : key === "terminalCommand" ? "terminal"
      : ["providers", "defaultModel", "utilityModel"].includes(key) ? "models" : key;
    // Never activate a half-typed command, notification destination or token.
    const leaveField = ["editorCommand", "terminalCommand", "jiraSite", "worktreesDir", "clonesDir"].includes(key);
    preferences.edit(settings, key, value, async (patch, base) => {
      if (patch.worktreesDir !== undefined && !patch.worktreesDir.trim()) throw new Error("Enter a worktrees folder.");
      await syncSettings(patch, base);
    }, group, leaveField ? null : typeof value === "string" ? 400 : 0);
  };
  const narrow = useNarrow();
  const scroller = useRef<HTMLDivElement>(null);
  const speech = useSpeechState();
  const readAloud = useReadAloudState();
  const hours = draft.phoneQuietHours;
  const invalidHours = hours.enabled && (!hours.start || !hours.end || hours.start === hours.end);
  const active = section === "disk" ? "storage" : section ?? (narrow ? null : "general");
  useEffect(() => {
    const list = scroller.current;
    if (!list) return;
    list.scrollTo({ top: 0 });
    const heading = section && list.querySelector('#section-' + section);
    if (heading) scrollToStart(list, heading);
  }, [section, active]);
  useEffect(() => { void syncSettings().catch(showError); }, []);
  useEffect(() => preferences.flush, [active]);

  const current = SETTINGS_SECTIONS.find((s) => s.id === active);

  const content = (() => {
    if (!current) return null;
    switch (current.id) {
      case "general":
        return (
          <>
            <Heading>Providers</Heading>
            <ProvidersCard draft={draft} set={set} />
            <Heading>New threads</Heading>
            <Card className="gap-0 py-0">
              <SettingRow title="Model">
                <ModelSelect value={draft.defaultModel} onChange={(v) => set("defaultModel", v)} providers={draft.providers} />
              </SettingRow>
              <SettingRow title="Reasoning effort" description="How much threads think before answering.">
                <EffortSelect value={draft.defaultEffort} onChange={(v) => set("defaultEffort", v)} />
              </SettingRow>
              <SettingRow title="Permissions" description="How tool calls are handled.">
                <PermissionSelect provider={draft.providers.length === 1 ? draft.providers[0] : undefined} value={draft.defaultPermissionMode} onChange={(v) => set("defaultPermissionMode", v)} />
              </SettingRow>
            </Card>
            <Heading>Questions</Heading>
            <QuestionSettings value={draft.questionModes} onChange={(v) => set("questionModes", v)} />
            <Heading>Apps and startup</Heading>
            <Card className="gap-0 py-0">
              <OpenAppSetting target="editor" draft={draft} set={set} />
              <OpenAppSetting target="terminal" draft={draft} set={set} />
              <SettingRow
                id="resume-on-launch"
                title="Resume interrupted threads"
                description="Continue active threads when Nimis reopens. Resumed turns use your plan or API credit."
                details={
                  <p>This includes threads waiting on background tasks that stopped when Nimis quit. They resume one at a time without a new message, and wait while this computer is busy. If Nimis stops unexpectedly twice within an hour, they wait for you instead.</p>
                }
                compact
              >
                <Checkbox id="resume-on-launch" checked={draft.resumeOnLaunch} onCheckedChange={(v) => set("resumeOnLaunch", v === true)} />
              </SettingRow>
            </Card>
            <Heading>Names and folders</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                id="auto-title"
                title="Name threads automatically"
                description="The utility model names each thread, and renames it as the work moves on."
                details="Names you set yourself are never changed. Regenerating a name works either way."
                compact
              >
                <Checkbox id="auto-title" checked={draft.autoTitle} onCheckedChange={(v) => set("autoTitle", v === true)} />
              </SettingRow>
              <SettingRow
                title="Utility model"
                description="Names threads, and writes headlines and spoken summaries for the assistant's replies."
                details="A fast, cheap model is enough. Each assistant reply uses one small call for its headline. On a plan, its use counts toward that provider's limits."
              >
                <ModelSelect label="Utility model" value={draft.utilityModel} onChange={(v) => set("utilityModel", v)} providers={draft.providers} />
              </SettingRow>
              <SettingRow id="branch-prefix" title="Branch prefix" description="Added to the start of each new worktree branch name.">
                <Input id="branch-prefix" className="font-mono text-xs" value={draft.branchPrefix} onChange={(e) => set("branchPrefix", e.target.value)} />
              </SettingRow>
              <SettingRow id="worktrees-dir" title="Worktrees folder" description="Nimis creates a subfolder for each project.">
                <Input id="worktrees-dir" className="font-mono text-xs" value={draft.worktreesDir} onChange={(e) => set("worktreesDir", e.target.value)} />
              </SettingRow>
              <SettingRow id="clones-dir" title="Clones folder" description="Where this computer clones GitHub repositories that agents add as projects, each in a folder named after it. Existing files are never overwritten.">
                <Input id="clones-dir" className="font-mono text-xs" value={draft.clonesDir} onChange={(e) => set("clonesDir", e.target.value)} />
              </SettingRow>
            </Card>
          </>
        );
      case "appearance":
        return (
          <>
            <AppearanceSettings />
            <Heading>Timeline</Heading>
            <TimelineSettings draft={draft} set={set} />
            <Card className="gap-0 py-0">
              <SettingRow
                id="load-remote-images"
                title="Load web images automatically"
                description="Image hosts can see your IP address and when you view a chat. Turn this off to load individual images on demand."
                compact
              >
                <Checkbox id="load-remote-images" checked={draft.loadRemoteImages} onCheckedChange={(v) => set("loadRemoteImages", v === true)} />
              </SettingRow>
            </Card>
          </>
        );
      case "notifications":
        return (
          <>
            <Card className="gap-0 py-0">
              <SleepSetting settings={settings} setSleep={sleepSetter(syncSettings)} setAlerts={sleepAlertsSetter(syncSettings)} />
              <SettingRow title="Attention mode" description="Focus batches routine updates until you switch modes. Decisions alert immediately."
                details="Change routine updates for each assistant in Settings → Assistant. Phone quiet hours and thread snoozes still apply. Wake alarms are separate.">
                <OptionSelect label="Attention mode" value={draft.attentionMode} onChange={mode => set("attentionMode", mode)}
                  options={[{ value: "normal", label: "Normal" }, { value: "focus", label: "Focus" }]} />
              </SettingRow>
              <SettingRow
                id="alert-notify"
                title="Show desktop notifications"
                description="While you're in another app. Also bounces the Dock icon once, or flashes the taskbar button on Windows and Linux."
                details="With previews on, approvals offer Allow and Deny when the full call fits, or Deny and Open otherwise. Questions, assistant settings proposals and catch-ups offer only Open. Opening the thread clears the notification."
                compact
              >
                <Checkbox id="alert-notify" checked={draft.alertNotify} onCheckedChange={(v) => set("alertNotify", v === true)} />
              </SettingRow>
              <SettingRow id="alert-sound" title="Play a sound" description="Only for threads you aren’t viewing." compact>
                <Checkbox id="alert-sound" checked={draft.alertSound} onCheckedChange={(v) => set("alertSound", v === true)} />
              </SettingRow>
              <SettingRow id="alert-preview" title="Show alert previews" description="Include details in desktop and phone alerts, including catch-ups. Turn off for shared screens. Read aloud has separate controls." compact>
                <Checkbox id="alert-preview" checked={draft.alertPreview} onCheckedChange={v => set("alertPreview", v === true)} />
              </SettingRow>
            </Card>
            <Heading>Phone notifications</Heading>
            <PhoneNotificationsCard
              topic={destination.ntfyTopic}
              token={destination.ntfyToken}
              hours={hours}
              invalidHours={invalidHours}
              onTopic={ntfyTopic => editDestination({
                ntfyTopic,
                ntfyToken: notificationOrigin(ntfyTopic) === notificationOrigin(destination.ntfyTopic) ? destination.ntfyToken : "",
              })}
              onToken={ntfyToken => editDestination({ ...destination, ntfyToken })}
              onHours={(v) => set("phoneQuietHours", !v.enabled && invalidHours ? { ...settings.phoneQuietHours, enabled: false } : v)}
            />
            <Heading>Wake-up alarms</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                compact
                id="wake-alarms"
                title="Allow wake-up alarms"
                description="Ask the assistant or a thread to “wake me when all three builds pass.” Alternating tones and a short spoken reason repeat until you choose Stop alarm."
                details="Allows agents to ring via wake_user independently of ordinary alerts. Only preset phrases are spoken. Sound reaches full app volume in about 30 seconds. Keep Nimis running and your computer awake and audible. Unlock to stop. Sends a high-priority backup to the phone topic above if configured."
              >
                <Checkbox id="wake-alarms" checked={draft.wakeAlarms} onCheckedChange={(v) => set("wakeAlarms", v === true)} />
              </SettingRow>
              <AlarmTest />
            </Card>
          </>
        );
      case "github":
        return (
          <Card className="gap-0 py-0">
            <SettingRow
              id="auto-link"
              title="Link issues and PRs automatically"
              description="Link threads to GitHub issues, PRs and Jira tickets as they work."
              details="Covers PRs opened from the thread's branch or with gh or GitHub's tools, PRs it edits or merges, issues it makes a branch for, Jira tickets in its branch name or read with Atlassian's tools, and the first issue, PR or ticket URL in a prompt another thread's agent sends. Mentions and reads link nothing. Links you add, change or remove yourself are left alone."
              compact
            >
              <Checkbox id="auto-link" checked={draft.autoLink} onCheckedChange={(v) => set("autoLink", v === true)} />
            </SettingRow>
            <SettingRow
              id="auto-settle-merged"
              title="Settle threads when their PRs are done"
              description="Once every PR a thread is implementing is merged or closed and the thread is idle."
              details="PRs a thread is only reviewing don't count. Nimis checks linked issues and PRs with your gh login every minute (every 20 seconds while a PR's checks run) and after each turn. Linking a PR that's already merged doesn't settle a thread. A thread's right-click menu can turn this on or off for that thread alone."
              compact
            >
              <Checkbox id="auto-settle-merged" checked={draft.autoSettleMerged} onCheckedChange={(v) => set("autoSettleMerged", v === true)} />
            </SettingRow>
            <SettingRow
              id="resolve-conflicts"
              title="Resolve base conflicts automatically"
              description="Up to three paid turns per conflict on existing and new implementation PRs, even while awaiting review."
              details="Uses the implementing thread’s permissions. Persists across restarts and new sessions. Pause or resume from the PR menu. Turning this off prevents future attempts. Stop a running turn separately."
              compact
            >
              <Checkbox id="resolve-conflicts" checked={draft.resolveConflicts} onCheckedChange={(v) => set("resolveConflicts", v === true)} />
            </SettingRow>
            <SettingRow
              id="notify-pr-activity"
              title="Tell threads about PR problems"
              description="For standalone threads. A parent can separately set a paid follow-up budget for each PR assignment. The default is three turns."
              details={
                <>
                  <p>
                    For PRs a standalone thread is implementing (opened from its branch, or marked as implementing): when checks fail, a reviewer requests changes or new review comments arrive, Nimis sends the thread a message about it. Each message starts a turn.
                  </p>
                  <p>PR status stays visible either way. Delegated follow-up can use plan usage even when this is off. Send new instructions to the worker to cancel future turns.</p>
                </>
              }
              compact
            >
              <Checkbox id="notify-pr-activity" checked={draft.notifyPrActivity} onCheckedChange={(v) => set("notifyPrActivity", v === true)} />
            </SettingRow>
            <ReReviewSettings threads={threads} />
            <SettingRow
              id="post-re-reviews"
              title="Let re-reviews post on the PR"
              description="Automatic re-reviews post their findings as PR comments or a review, as well as reporting in the thread."
              details="They post with your gh login and are told (an instruction, not an enforced limit) to only comment or request changes, never approve, merge or push. Threads in plan mode only report. Off, they only report in the thread."
              compact
            >
              <Checkbox id="post-re-reviews" checked={draft.postReReviews} onCheckedChange={(v) => set("postReReviews", v === true)} />
            </SettingRow>
            <SettingRow
              id="commit-instructions"
              title="Commit and PR writing"
              description="Your instructions for the commit messages and PRs the utility model writes for a thread's Commit & PR."
              details="Added to the model's own guidance, and followed over it. The repository's PR template, if it has one, shapes the description too. You edit the text before anything is committed or pushed."
              stacked
            >
              <Textarea
                id="commit-instructions"
                className="min-h-20 text-xs"
                placeholder="For example: Use Conventional Commits. Keep PR descriptions to a few bullet points."
                value={draft.commitInstructions}
                onChange={(e) => set("commitInstructions", e.target.value)}
              />
            </SettingRow>
            <SettingRow
              id="jira-site"
              title="Jira site"
              description="Used to recognize ticket keys like ABC-123 and open them in Jira."
              details="Filled in from the first Atlassian link Nimis sees."
            >
              <Input
                id="jira-site"
                className="font-mono text-xs"
                placeholder="https://acme.atlassian.net"
                value={draft.jiraSite}
                onChange={(e) => set("jiraSite", e.target.value)}
              />
            </SettingRow>
          </Card>
        );
      case "usage":
        return (
          <>
            <Card className="gap-0 py-0">
              <SettingRow
                id="usage-stop"
                title="Stop a provider's work near its weekly limit"
                description={
                  onPlan
                    ? "Stops that provider's threads and starts none of its work until the limit resets. Only the main weekly limit counts for Codex. Other providers' threads carry on. If usage is already past it, work stops immediately."
                    : "Available after a thread reports subscription usage. API keys don’t report plan limits."
                }
                details={
                  onPlan &&
                  "Each provider's threads stop, sub-agents and all, and none of its work starts (your messages, agents' messages and threads, and naming if the utility model is its) until its limit resets or you raise or turn off this setting. Usage is reported in whole points, so it can stop a point late."
                }
              >
                <OptionSelect
                  id="usage-stop"
                  label="Stop a provider's work at"
                  options={usageStopOptions(draft.usageStopPercent)}
                  value={draft.usageStopPercent === null ? "off" : String(draft.usageStopPercent)}
                  onChange={(v) => set("usageStopPercent", v === "off" ? null : Number(v))}
                  disabled={!onPlan}
                />
              </SettingRow>
              <SettingRow title="Usage history" description="Claude costs and plan estimates, Codex tokens and subscription limits.">
                <Button variant="outline" size="sm" onClick={onOpenUsageHistory}>
                  Open
                </Button>
              </SettingRow>
            </Card>
            <WorkerModelsCard rules={draft.workerModels} providers={draft.providers} usage={usage} stopPercent={draft.usageStopPercent} onChange={(v) => set("workerModels", v)} />
            <Heading>Approvals</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                title="Safety and sandbox checks in bypass mode"
                description={draft.bypassAsks === "approve"
                  ? <SettingWarning>Threads can leave the sandbox, change protected files or delete your home folder or filesystem root without asking.</SettingWarning>
                  : draft.bypassAsks === "reject"
                    ? <SettingWarning>Threads that need one of these calls are refused, and have to work around it or stop.</SettingWarning>
                    : "You or a watcher with bypass permissions can approve these requests."}
                details="Ask waits for you or a watcher, including the assistant. Approve allows even wide deletions. Reject immediately denies safety and sandbox requests. Your ask rules, hooks, organization limits and in-person requests still apply. Linked account classifier requests still ask. Auto threads follow this too while sleep mode is on."
              >
                <OptionSelect label="Safety and sandbox checks in bypass mode" options={BYPASS_ASKS} value={draft.bypassAsks} onChange={(v) => set("bypassAsks", v)} />
              </SettingRow>
              <SettingRow
                title="Automatic relaunches"
                description={draft.relaunchPolicy === "approve"
                  ? <SettingWarning>Any thread or CLI request can stop all sessions, sign and run new code and apply database changes without confirmation.</SettingWarning>
                  : "Applies to threads and the command line. You can always relaunch in Storage and maintenance."}
                details="Choose Never to block thread and CLI requests. Ask requires confirmation. Approve includes builds and skips confirmation even with database warnings."
              >
                <OptionSelect label="Automatic relaunches" options={RELAUNCH_POLICIES} value={draft.relaunchPolicy} onChange={(v) => set("relaunchPolicy", v)} />
              </SettingRow>
            </Card>
          </>
        );
      case "templates":
        return <TemplatesSettings syncTemplate={syncTemplate} templates={templates} projects={projects.filter((p) => !p.assistant)} providers={settings.providers} />;
      case "storage":
        return (
          <>
            <Card className="gap-0 py-0">
              <SettingRow
                id="clean-up-settled"
                title="Clean up settled threads"
                description="Deletes a settled thread, its worktree and its branch after a while. Ignored files in the worktree, such as .env and reports, are deleted too."
                details="A thread with queued messages, or whose worktree has other work that would be lost, is kept, as is a branch with unmerged commits. Changing the delay applies to threads already settled."
              >
                <OptionSelect
                  id="clean-up-settled"
                  label="Clean up settled threads"
                  options={cleanupOptions(draft.cleanUpAfterHours)}
                  value={String(draft.cleanUpAfterHours)}
                  onChange={(v) => set("cleanUpAfterHours", v === "null" ? null : Number(v))}
                />
              </SettingRow>
              <SettingRow
                id="clear-build-output"
                title="Clear idle build output"
                description="Deletes what Cargo built in a thread's worktree once the thread has been idle for a while."
                details="Finished programs and libraries, and files Cargo didn't make are kept. Threads that are working are skipped, and so are worktrees built in more recently than this. Two limits also apply, unless this is set to Never. A worktree with more than 25 GB of build output loses older builds between turns. When all worktrees together have more than 150 GB, the longest idle are cleared."
              >
                <OptionSelect
                  id="clear-build-output"
                  label="Clear idle build output"
                  options={cleanupOptions(draft.clearBuildAfterHours)}
                  value={String(draft.clearBuildAfterHours)}
                  onChange={(v) => set("clearBuildAfterHours", v === "null" ? null : Number(v))}
                />
              </SettingRow>
            </Card>
            <Heading id="section-disk">Disk use</Heading>
            <StorageSettings projects={projects} threads={threads} onOpenThread={onOpenThread} onOpenProject={onOpenProject} />
            <Heading>Builds</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                id="build-slots"
                title="Take turns at heavy builds and tests"
                description="Threads ask Nimis for a slot for each full build or test run, and wait while all slots are in use or memory is short, so the machine stays responsive."
                details="Top-level threads, including the assistant, and threads answering you directly go first. Other delegated threads catch up after waiting 10 minutes. A slot is freed when a run of 5 seconds or longer ends and nothing else started with the slot still runs, when its thread releases it, or when its turn ends and no background task started with it still runs. A thread that asks again within 10 minutes of its run ending or releasing its slot goes ahead of the line once. While memory is short, no run starts beside another, and none starts at all while it's critically short. Turning slots on applies to sessions that start afterwards."
              >
                <OptionSelect
                  id="build-slots"
                  label="Heavy builds and tests"
                  options={BUILD_SLOT_OPTIONS}
                  value={draft.buildSlots === null ? "off" : String(draft.buildSlots)}
                  onChange={(v) => set("buildSlots", v === "off" ? null : Number(v))}
                />
              </SettingRow>
            </Card>
            <RelaunchCard />
          </>
        );
      case "voice":
        return (
          <>
            <Heading>Voice input · All devices</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                id="voice-model"
                title="Transcription model"
                description={
                  <>
                    Click the microphone to start or stop dictation, or hold {voiceShortcutLabel()} while speaking.
                    {draft.voiceModel !== "off" && speech.status === "unavailable" && (
                      <SettingWarning>
                        whisper.cpp isn't installed. Install it with <code>brew install whisper-cpp</code>.
                      </SettingWarning>
                    )}
                  </>
                }
                details={
                  <>
                    <p>
                      OpenAI's Whisper transcribes it on this computer, run by whisper.cpp (<code>brew install whisper-cpp</code>). The model is downloaded from Hugging
                      Face the first time you use it, and your recordings never leave the computer.
                    </p>
                    <p>Turbo is Whisper Large v3 Turbo, its most accurate model for the size.</p>
                  </>
                }
              >
                <OptionSelect id="voice-model" label="Voice input" options={VOICE_MODELS} value={draft.voiceModel} onChange={(v) => set("voiceModel", v)} />
              </SettingRow>
              {draft.voiceModel !== "off" && (
                <SettingRow
                  id="voice-vocabulary"
                  title="Words to listen for"
                  description="Names and terms to spell your way, separated by commas."
                  details="People, products, libraries. The thread's and project's names are added on their own."
                >
                  <Input
                    id="voice-vocabulary"
                    placeholder="Nimis, Tailwind, shadcn, SQLite"
                    value={draft.voiceVocabulary}
                    onChange={(e) => set("voiceVocabulary", e.target.value)}
                  />
                </SettingRow>
              )}
            </Card>
            <Heading>Read aloud · All devices</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                id="read-aloud"
                title="Enable read aloud"
                description={
                  <>
                    Turn on playback for final replies and choose a voice on each device.
                    {draft.readAloud && readAloud.status === "failed" && <SettingWarning>The voice model didn't load: {readAloud.error}</SettingWarning>}
                  </>
                }
                details={
                  <>
                    <p>
                      Kokoro, a small open speech model, speaks replies on this computer, and the device you're on plays them, so a phone keeps playing with its screen
                      locked. The first time you read a reply or turn on automatic reading, Nimis downloads the model (350 MB) from GitHub. It keeps the model
                      ready while a connected device has automatic reading on. Otherwise the model unloads after 10 minutes of inactivity.
                    </p>
                    <p>Code blocks and tables are named rather than read out, links read as their text, and file paths as the file's name.</p>
                  </>
                }
                compact
              >
                <Checkbox id="read-aloud" checked={draft.readAloud} onCheckedChange={(v) => set("readAloud", v === true)} />
              </SettingRow>
            </Card>
            {draft.readAloud && (
              <>
                <Heading>Playback and hands-free · This device</Heading>
                <Card className="gap-0 py-0"><ReadAloudDeviceSettings /></Card>
              </>
            )}
            {threads.some(t => t.assistant) && (
              <>
                <Heading>Assistant connections · All devices</Heading>
                <VoiceShortcutCard recipient={assistantRecipient} />
                <GlassesCard recipient={assistantRecipient}>
                  <SettingRow
                    id="glasses-phone-replies"
                    title="Copy glasses replies to your phone"
                    description={glassesPhoneBlocked
                      ?? "Send an ntfy notification for replies shown on the glasses. Late replies are sent either way."}
                    details="Copies use the title “Nimis”. To hear them on AirPods, enable Announce Notifications for ntfy on your iPhone."
                    compact
                  >
                    <Checkbox id="glasses-phone-replies" checked={draft.glassesPhoneReplies && !glassesPhoneBlocked} disabled={!!glassesPhoneBlocked}
                      onCheckedChange={(v) => set("glassesPhoneReplies", v === true)} />
                  </SettingRow>
                </GlassesCard>
              </>
            )}
          </>
        );
      case "remote-access":
        return (
          <>
            <DesktopSettings pair={desktops} threads={threads} openThread={onOpenThread} openPeer={onOpenPeer} />
            <Card className="gap-0 py-0">
              <SettingRow
                id="hide-from-computers"
                title="Hide threads from other computers"
                description="Linked desktops can't see or reach threads on this one. Your phone still can."
                details="Covers lists, messages, notifications and agents there, and applies to every thread without its own choice. A thread's right-click menu can hide or show that thread alone. Threads that a hidden thread starts or schedules, and forks of one, begin hidden too. A thread started from another computer stays visible there. Assistants are never hidden. A browser paired through remote access counts as a phone, even on another computer."
                compact
              >
                <Checkbox id="hide-from-computers" checked={draft.hideFromComputers} onCheckedChange={(v) => set("hideFromComputers", v === true)} />
              </SettingRow>
            </Card>
            <RemoteAccessCard />
          </>
        );
      case "assistant": {
        const homes = projects.filter(p => p.assistant);
        const primary = defaultHome;
        const selected = selectedHome ?? primary ?? "new";
        const home = homes.find(p => p.id === selected);
        const assistants = threads.filter(t => t.assistantId);
        const assistant = assistants.find(t => t.assistantId === selected);
        const recipient = draft.assistantUpdates.assistantId ?? primary;
        const label = (id: string, title: string) => `${title} · ${id.slice(0, 8)}`;
        return (
          <>
            {settings.assistantProfiles && !!homes.length && <Card className="gap-0 py-0">
              <SettingRow title="Assistant" description="Each assistant is pinned above your projects and keeps its own history.">
                <OptionSelect label="Assistant" value={selected} onChange={selectHome}
                  options={[...homes.map(p => {
                    const thread = assistants.find(t => t.assistantId === p.id);
                    return { value: p.id, label: label(p.id, thread?.title ?? p.name + " (set up again)") };
                  }), { value: "new", label: "Add assistant" }]} />
              </SettingRow>
            </Card>}
            {(selected === "new" || home) && <AssistantCard key={assistant?.id ?? selected} settings={settings} assistant={assistant} home={home?.path}
              homeId={home?.id} homeName={home?.name} additional={!home && !!homes.length} onOpenThread={onOpenThread} />}
            {(assistant || !homes.length || selected === primary) && <AssistantPreferencesCard key={`preferences-${assistant?.id}`} assistantId={assistant?.assistantId} threadId={assistant?.id} />}
            {assistant?.assistantId && <Card className="gap-0 py-0">
              <SettingRow id="routine-updates" title="Routine updates" description="When this assistant finishes. Requests for input and urgent messages always alert."
                details="Alert uses your enabled alerts, or one catch-up after Focus, and lets replies auto-read. Highlight only marks unread results in the sidebar. Silent keeps them in the thread. During phone quiet hours, whatever only a GitHub update led to waits.">
                <OptionSelect id="routine-updates" label="Routine updates" options={[...ROUTINE_UPDATES]} value={draft.routineUpdates[assistant.assistantId] ?? "alert"}
                  onChange={value => set("routineUpdates", { ...draft.routineUpdates, [assistant.assistantId!]: value })} />
              </SettingRow>
            </Card>}
            {assistant && <Card className="p-4 text-sm"><AssistantMemory key={assistant.id} assistantId={assistant.projectId} threadId={assistant.id} openThread={onOpenThread} /></Card>}
            {settings.assistantProfiles && !!assistants.length && <Card className="gap-0 py-0">
              <SettingRow title="Project updates" description="Send GitHub updates from all watched projects to this assistant.">
                <OptionSelect label="Project updates" value={recipient || "missing"} onChange={assistantId => set("assistantUpdates", { ...draft.assistantUpdates, assistantId })}
                  options={assistants.map(t => ({ value: t.projectId, label: label(t.projectId, t.title) }))} />
                {assistants.find(t => t.projectId === recipient)?.assistantDisabled && <p role="status">Updates paused. Enable this assistant or choose another recipient.</p>}
                {!assistants.some(t => t.projectId === recipient) && <p role="alert">Recipient unavailable. Choose an assistant to resume updates.</p>}
              </SettingRow>
            </Card>}
            {!!assistants.length && (
              <AssistantUpdatesCard
                draft={draft.assistantUpdates}
                onChange={(v) => set("assistantUpdates", v)}
                quietUntil={draft.assistantUpdatesQuietUntil}
                onQuiet={until => set("assistantUpdatesQuietUntil", until)}
              />
            )}
            <Heading>All assistants</Heading>
            <Card className="gap-0 py-0">
              <SettingRow
                title="Automatic handoff"
                description="Start a fresh session between turns at this context limit. Worker threads keep their sessions."
                details={<p>The fresh session picks up from the assistant’s notes, watches and checklist and the latest messages, quoted as they were. Earlier instructions provide context and restrictions. They cannot authorize a merge. It goes after any of the assistant’s turns, once that turn and its background work are done; messages and news waiting for it go to the fresh session. Compaction stays as the fallback if context fills during a long turn. For Claude the percentage is of the 200k tokens Claude Code compacts at, whatever the model’s window. New session clears temporary defaults. Holds and review requirements still apply.</p>}
              >
                <OptionSelect
                  label="Automatic handoff"
                  options={[
                    { value: "off", label: "Off" },
                    ...[...new Set([50, 60, 70, 75, draft.assistantRotationPercent ?? 75])].sort((a, b) => a - b)
                      .map(p => ({ value: String(p), label: `At ${p}% context` })),
                  ]}
                  value={String(draft.assistantRotationPercent ?? "off")}
                  onChange={(v) => set("assistantRotationPercent", v === "off" ? null : Number(v))}
                />
              </SettingRow>
            </Card>
          </>
        );
      }
      default: {
        const unhandled: never = current;
        return unhandled;
      }
    }
  })();

  return (
    <div ref={scroller} onBlur={event => {
      preferences.flush();
      if (event.relatedTarget?.id !== "ntfy-topic" && event.relatedTarget?.id !== "ntfy-token") destinations.flush();
    }} className="@container/settings overflow-y-auto pointer-coarse:overscroll-none">
      {/* Beside the sidebar in a small window, the sections go in rows above the open one, which needs the width. */}
      <div className="mx-auto flex w-full max-w-236 xl:max-w-242 items-start gap-10 px-6 pt-13 pb-10 max-xl:gap-4 @max-[680px]/settings:flex-col @max-[680px]/settings:items-stretch max-md:px-4 max-md:pt-4">
        {!narrow && (
          <nav aria-label="Settings sections" className="sticky top-13 w-54 shrink-0 @max-[680px]/settings:static @max-[680px]/settings:w-full">
            <h1 className="mb-4 px-2.5 text-xl font-semibold tracking-tight">Settings</h1>
            <ul className="flex flex-col gap-0.5 @max-[680px]/settings:flex-row @max-[680px]/settings:flex-wrap">
              {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => (
                <li key={id}>
                  <button
                    type="button"
                    aria-current={id === active ? "page" : undefined}
                    onClick={() => onSection(id)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                      id === active && "bg-accent font-medium text-foreground",
                    )}
                  >
                    <Icon className="size-4 shrink-0" />
                    {label}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          {current ? (
            <>
              <header>
                <h2 className="text-xl font-semibold tracking-tight">{current.label}</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">{current.id === "remote-access" && "Changes apply at once. "}Shared across devices unless marked otherwise.</p>
              </header>
              {content}
            </>
          ) : (
            <>
              <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
              <Card className="gap-0 py-0">
                <ul>
                  {SETTINGS_SECTIONS.map(({ id, label, icon: Icon, description }) => (
                    <li key={id} className="not-first:border-t">
                      <button type="button" onClick={() => onSection(id)} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-accent">
                        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
                          <Icon className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium">{label}</span>
                          <span className="block text-xs text-muted-foreground">{description}</span>
                        </span>
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    </li>
                  ))}
                </ul>
              </Card>
            </>
          )}
          <div className={cn("space-y-1 rounded-md p-2", (pending || errors.length || phone.pending || phone.errors.length) && "sticky bottom-2 bg-background")}>
            {(phone.pending || phone.errors.length > 0) && <AutosaveStatus queue={destinations} />}
            {phone.errors.length > 0 && (
              <Button size="sm" variant="outline" onClick={() => destinations.takeFailed()}>Use current phone destination</Button>
            )}
            <AutosaveStatus queue={preferences} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** What the editor and terminal settings are called, and the example custom command each shows. */
const OPEN_APP_SETTINGS = {
  editor: { title: "Editor", commandKey: "editorCommand", example: "subl" },
  terminal: { title: "Terminal", commandKey: "terminalCommand", example: "wezterm start --cwd" },
} as const;

/** What each provider's checkbox says about it. */
const PROVIDER_NOTES: Record<ProviderId, { description: string; missing: string }> = {
  claude: { description: "Claude Code, signed in with your Claude plan or API key.", missing: "Claude Code isn't available." },
  codex: { description: "OpenAI's Codex, signed in with your ChatGPT plan or API key.", missing: "Codex isn't installed. Install the Codex app or its CLI, and sign in once." },
};

function AlarmTest() {
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const test = window.testWakeAlarm;
  if (!test) return null;

  const start = async () => {
    if (running) return;
    setRunning(true);
    try {
      await test(true);
    } catch (error) {
      showError(error);
    } finally {
      setRunning(false);
    }
  };

  return (
    <SettingRow title="Test on this computer" description="Can get loud. Check your output and remove headphones first. No phone notification.">
      {running ? (
        <Button size="sm" variant="destructive" onClick={() => void test(false).catch(showError)}>Stop test</Button>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>Test Alarm</Button>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Play a loud alarm on this computer?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove headphones and check your volume. Tones and speech rise to full app volume in 30 seconds.
              Choose Stop alarm or press Escape in the alarm window to end it early. The test ends after 35 seconds.
              It won’t notify your phone or change any settings.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void start()}>Start audible test</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingRow>
  );
}

/**
 * The providers new threads can run with. Turning one off moves the default and utility models to a
 * provider that's on; its threads keep running.
 */
function ProvidersCard({ draft, set }: { draft: Settings; set: <K extends keyof Settings>(key: K, value: Settings[K]) => void }) {
  const [status, setStatus] = useState<ProviderStatus[] | null>(null);
  const missing = useLoadOnce(() => window.nimis.providerStatus().then(setStatus));
  const toggle = (provider: ProviderId, on: boolean) => {
    const providers = PROVIDER_IDS.filter((p) => (p === provider ? on : draft.providers.includes(p)));
    if (!providers.length) return;
    set("providers", providers);
    if (!providers.includes(providerOfModel(draft.defaultModel))) set("defaultModel", enabledModel(draft.defaultModel, providers, "defaultModel"));
    if (!providers.includes(providerOfModel(draft.utilityModel))) set("utilityModel", enabledModel(draft.utilityModel, providers, "utilityModel"));
  };
  return (
    <Card className="gap-0 py-0">
      {PROVIDER_IDS.map((provider) => {
        const found = status?.find((s) => s.provider === provider);
        const on = draft.providers.includes(provider);
        const lastEnabled = on && draft.providers.length === 1;
        return (
          <SettingRow
            key={provider}
            id={`provider-${provider}`}
            title={providerLabel(provider)}
            description={
              <>
                {PROVIDER_NOTES[provider].description}
                {lastEnabled && " Enable another provider before turning this one off."}
                {found && !found.installed && <SettingWarning>{PROVIDER_NOTES[provider].missing}</SettingWarning>}
              </>
            }
            details={found?.path ? <p>Runs <code>{found.path}</code>.</p> : undefined}
            compact
          >
            <Checkbox
              id={`provider-${provider}`}
              checked={on}
              // The last one on stays on: threads need something to run with.
              disabled={lastEnabled}
              onCheckedChange={(v) => toggle(provider, v === true)}
            />
          </SettingRow>
        );
      })}
      {missing && <div className="border-t px-4.5 py-3 text-xs"><LoadFailure text={`Couldn't check which of these are installed. ${missing.reason}`} retry={missing.retry} /></div>}
    </Card>
  );
}

/** Choosing the editor or terminal a thread's folder opens in: one nimis knows, or a command of your own. */
function OpenAppSetting({ target, draft, set }: { target: "editor" | "terminal"; draft: Settings; set: <K extends keyof Settings>(key: K, value: Settings[K]) => void }) {
  const { title, commandKey, example } = OPEN_APP_SETTINGS[target];
  const custom = draft[target] === CUSTOM_APP;
  const [installed, setInstalled] = useState<string[] | null>(null);
  useEffect(() => {
    if (target === "terminal") window.nimis.listTerminals().then(setInstalled, showError);
  }, [target]);
  const options = openAppOptions(target, draft[target], installed);
  return (
    <SettingRow
      id={`${target}-command`}
      title={title}
      description={
        custom ? (
          <>
            Runs in your login shell with the folder's path added, like <code>{example}</code>.
          </>
        ) : (
          "Where a thread's folder opens from its header and menu."
        )
      }
    >
      <div className="flex flex-col gap-2">
        <OptionSelect label={title} options={options} value={draft[target]} onChange={(v) => set(target, v)} />
        {custom && (
          <Input id={`${target}-command`} className="font-mono text-xs" placeholder={example} value={draft[commandKey]} onChange={(e) => set(commandKey, e.target.value)} />
        )}
      </div>
    </SettingRow>
  );
}

/** Editing the snooze lengths: one chip each, removable, and a field to add one like "45m" or "2d". */
function SnoozeLengths(props: { value: number[]; onChange: (minutes: number[]) => void; text: string; onTextChange: (text: string) => void }) {
  const { value, onChange, text, onTextChange: setText } = props;
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    const added = addSnoozeLength(value, text);
    if ("problem" in added) return setProblem(added.problem);
    onChange(added.lengths);
    setText("");
    setProblem(null);
  };
  const isDefault = value.length === DEFAULT_SNOOZE_MINUTES.length && value.every((m, i) => m === DEFAULT_SNOOZE_MINUTES[i]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {value.map((m) => (
          <span key={m} className="flex h-6.5 items-center gap-0.5 rounded-full border bg-muted/40 pr-0.5 pl-2.5 text-xs">
            {snoozeLabel(m)}
            <button
              className="grid size-5 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
              aria-label={`Remove ${snoozeLabel(m)}`}
              title={value.length === 1 ? "Keep at least one length" : `Remove ${snoozeLabel(m)}`}
              disabled={value.length === 1}
              onClick={() => onChange(value.filter((x) => x !== m))}
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Input
          id="snooze-length"
          className="h-8 max-w-40 text-xs"
          placeholder="Add, e.g. 30m or 2d"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setProblem(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button size="sm" variant="outline" disabled={!text.trim()} onClick={add}>
          <Plus /> Add
        </Button>
        {!isDefault && (
          <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => onChange([...DEFAULT_SNOOZE_MINUTES])}>
            Reset to defaults
          </Button>
        )}
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
    </div>
  );
}

/** Building nimis from a branch and relaunching into it. Shown only where the host can (the app, and the fake sandbox pretending). */
function RelaunchCard() {
  const [info, setInfo] = useState<RelaunchInfo | null>(null);
  const [branch, setBranch] = useState("");

  const missing = useLoadOnce(() => window.nimis.relaunchInfo().then((loaded) => {
    setInfo(loaded);
    setBranch((b) => b || loaded?.running.branch || "main");
  }));
  useEffect(() => window.nimis.onEvent((e) => {
    if (e.type === "relaunch-updated") setInfo((i) => i && { ...i, state: e.state });
  }), []);

  if (missing) return <Card className="px-4.5 py-4 text-sm"><LoadFailure text={`Couldn't check whether Nimis can run from a branch. ${missing.reason}`} retry={missing.retry} /></Card>;
  if (!info) return null;
  const { running, state } = info;
  const busy = state.status === "building" || state.status === "relaunching";

  const build = async () => {
    try {
      await window.nimis.buildForRelaunch(branch);
    } catch (err) {
      showError(err);
    }
  };
  const relaunch = async () => {
    try {
      if (state.status === "ready") await window.nimis.relaunch(state.warning, state.macSeal);
    } catch (err) {
      showError(err);
    }
  };

  return (
    <Card className="gap-0 py-0">
      <SettingRow
        id="relaunch-branch"
        title="Run from a branch"
        description={
          <>
            Builds a branch and relaunches into it. Running {running.branch ?? "a detached commit"} at <code>{running.commit.slice(0, 7)}</code>.
          </>
        }
        details="Builds Nimis from the latest commit of a branch on its remote, in a separate copy, then relaunches into it. Nothing changes if the build fails, and threads that were working carry on after the relaunch."
      >
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void build();
          }}
        >
          <Input id="relaunch-branch" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" disabled={busy} spellCheck={false} />
          <Button type="submit" variant="outline" disabled={busy || !branch.trim()}>
            Build
          </Button>
        </form>
      </SettingRow>
      {state.status !== "idle" && (
        <div className="flex items-start gap-6 border-t px-4.5 py-4 text-sm">
          {state.status === "building" && <Shimmer className="text-sm">{`Building ${state.branch}: ${state.step}…`}</Shimmer>}
          {state.status === "relaunching" && <Shimmer className="text-sm">{`Relaunching into ${state.branch}…`}</Shimmer>}
          {state.status === "failed" && (
            <div className="min-w-0 flex-1">
              <p className="font-medium text-destructive">Couldn't build {state.branch}. Nimis is still running the code it was.</p>
              <pre className="mt-1.5 max-h-48 overflow-auto rounded-md bg-muted p-2.5 font-mono text-xs whitespace-pre-wrap text-muted-foreground">{state.error}</pre>
            </div>
          )}
          {state.status === "ready" && (
            <>
              <div className="min-w-0 flex-1">
                <p>
                  <span className="font-medium">{state.branch}</span> is built at <code>{state.commit.slice(0, 7)}</code>: {state.subject}
                </p>
                {signsBuild(state.macSeal) && <p>Relaunch signs this build. Only approve code you trust with Nimis’s permissions.</p>}
                {state.warning && <SettingWarning className="text-xs">{state.warning}</SettingWarning>}
              </div>
              <Button onClick={() => void relaunch()} variant={state.warning ? "outline" : "default"}>
                {state.warning ? "Relaunch anyway" : "Relaunch now"}
              </Button>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
