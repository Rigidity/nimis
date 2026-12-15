import { useEffect, useState } from "react";
import { PR_UPDATE_LEVELS, UPDATE_INTERVALS, type AssistantUpdates, type PrUpdateLevel, type Project, type Settings, type UpdateSources } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";
import { showError } from "./errors";

const SOURCES: { key: Exclude<keyof UpdateSources, "prs">; title: string; description: string }[] = [
  { key: "ci", title: "CI on the default branch", description: "When it starts failing, and when it passes again." },
  { key: "issues", title: "New issues from others", description: "Issues other people open." },
  { key: "assigned", title: "Issues assigned to you", description: "Including older issues someone assigns to you." },
  { key: "reviewRequests", title: "Review requests", description: "PRs you're asked to review, directly or through a team." },
];

const QUIET_FOR = [
  { label: "1 hour", minutes: 60 },
  { label: "4 hours", minutes: 240 },
  { label: "Until morning", minutes: null },
];

/** The next 8am, local time: today's before 8, else tomorrow's. */
function nextMorning(now: number): number {
  const date = new Date(now);
  if (date.getHours() >= 8) date.setDate(date.getDate() + 1);
  date.setHours(8, 0, 0, 0);
  return date.getTime();
}

/**
 * Settings → Assistant: what Nimis tells the assistant about the user's GitHub repositories without
 * being asked (see proactive.ts). Edits the draft like the rest of the page, except quieting, which
 * takes effect at once.
 */
export function AssistantUpdatesCard({
  draft,
  projects,
  onChange,
  quietUntil,
  onQuietSaved,
}: {
  draft: AssistantUpdates;
  projects: Project[];
  onChange: (next: AssistantUpdates) => void;
  quietUntil: number | null;
  onQuietSaved: (latest: Settings) => void;
}) {
  const set = <K extends keyof AssistantUpdates>(key: K, value: AssistantUpdates[K]) => onChange({ ...draft, [key]: value });
  const quiet = async (until: number | null) => {
    try {
      onQuietSaved(await window.nimis.updateSettings({ assistantUpdatesQuietUntil: until }));
    } catch (err) {
      showError(err);
    }
  };
  const [now, setNow] = useState(Date.now);
  const quieted = quietUntil !== null && quietUntil > now;
  // Switch back to the quiet buttons when the hold ends.
  useEffect(() => {
    if (quietUntil === null || quietUntil <= Date.now()) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(quietUntil - Date.now() + 500, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [quietUntil, now]);
  const watchable = projects.filter((p) => !p.assistant);
  return (
    <>
      <Card className="gap-0 py-0">
        <SettingRow
          id="assistant-updates"
          title="Updates from GitHub"
          description="Nimis checks the repositories of the projects you pick and tells the assistant what's new. The assistant decides whether to tell you or suggest something."
          details={
            <p>
              Uses your gh login, one call per check for up to eight repositories. Updates arrive together, at most four times an hour, sooner when the default
              branch starts failing. Each delivery can start an assistant turn, which counts toward usage. Updates never grant the assistant anything: it can't merge
              or start work because of one beyond what it already may. PRs linked to threads are left to thread watches.
            </p>
          }
          compact
        >
          <Checkbox id="assistant-updates" checked={draft.enabled} onCheckedChange={(v) => set("enabled", v === true)} />
        </SettingRow>
        {draft.enabled && (
          <>
            <SettingRow id="assistant-updates-interval" title="Check GitHub" description="Less often uses less of your GitHub rate limit.">
              <OptionSelect
                id="assistant-updates-interval"
                label="Check GitHub"
                options={UPDATE_INTERVALS.map((m) => ({ value: String(m), label: m === 60 ? "Every hour" : `Every ${m} minutes` }))}
                value={String(draft.intervalMinutes)}
                onChange={(v) => set("intervalMinutes", Number(v))}
              />
            </SettingRow>
            {SOURCES.map(({ key, title, description }) => (
              <SettingRow key={key} id={`assistant-updates-${key}`} title={title} description={description} compact>
                <Checkbox id={`assistant-updates-${key}`} checked={draft[key]} onCheckedChange={(v) => set(key, v === true)} />
              </SettingRow>
            ))}
            <SettingRow id="assistant-updates-prs" title="Pull requests from others" description="Pushes are new commits on a PR after you first heard about it.">
              <OptionSelect id="assistant-updates-prs" label="Pull requests from others" options={[...PR_UPDATE_LEVELS]} value={draft.prs} onChange={(v) => set("prs", v)} />
            </SettingRow>
            <SettingRow id="assistant-updates-quiet-hours" title="During quiet hours" description="The phone quiet hours under Notifications.">
              <OptionSelect
                id="assistant-updates-quiet-hours"
                label="During quiet hours"
                options={[
                  { value: "hold", label: "Hold for one digest after" },
                  { value: "deliver", label: "Deliver as usual" },
                ]}
                value={draft.quietHours}
                onChange={(v) => set("quietHours", v)}
              />
            </SettingRow>
            <SettingRow
              title="Quiet updates now"
              description={quieted ? `Held until ${new Date(quietUntil!).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}, then delivered together.` : "Hold them for a while, then get one digest. The assistant can do this when you ask it."}
            >
              <div className="flex flex-wrap justify-end gap-2">
                {quieted ? (
                  <Button size="sm" variant="outline" onClick={() => void quiet(null)}>
                    Resume
                  </Button>
                ) : (
                  QUIET_FOR.map(({ label, minutes }) => (
                    <Button key={label} size="sm" variant="outline" onClick={() => void quiet(minutes === null ? nextMorning(Date.now()) : Date.now() + minutes * 60_000)}>
                      {label}
                    </Button>
                  ))
                )}
              </div>
            </SettingRow>
          </>
        )}
      </Card>
      {draft.enabled && (
        <Card className="gap-0 py-0">
          <div className="px-4.5 pt-3.5 pb-1">
            <h3 className="text-sm font-medium">Watched projects</h3>
            <p className="text-sm text-muted-foreground">Nothing is watched until you pick a project. Projects without a GitHub repository can't be watched.</p>
          </div>
          {watchable.length === 0 && <p className="px-4.5 pb-3.5 text-sm text-muted-foreground">Add a project first.</p>}
          {watchable.map((project) => (
            <WatchedProject key={project.id} project={project} updates={draft} onChange={onChange} />
          ))}
        </Card>
      )}
    </>
  );
}

type Choice = "default" | "on" | "off";

function WatchedProject({ project, updates, onChange }: { project: Project; updates: AssistantUpdates; onChange: (next: AssistantUpdates) => void }) {
  const own = updates.projects[project.id];
  const watched = own !== undefined;
  const [open, setOpen] = useState(false);
  const customized = watched && Object.keys(own).length > 0;
  const setOwn = (next: Partial<UpdateSources> | undefined) => {
    const projects = { ...updates.projects };
    if (next === undefined) delete projects[project.id];
    else projects[project.id] = next;
    onChange({ ...updates, projects });
  };
  const change = <K extends keyof UpdateSources>(key: K, value: UpdateSources[K] | undefined) => {
    const next = { ...own };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setOwn(next);
  };
  const id = `watch-${project.id}`;
  const onOff = (on: boolean) => (on ? "on" : "off");
  return (
    <div className="border-t px-4.5 py-3">
      <div className="flex items-center gap-3">
        <Checkbox id={id} aria-label={`Watch ${project.name}`} checked={watched} disabled={!project.githubRepo && !watched} onCheckedChange={(v) => setOwn(v === true ? {} : undefined)} />
        <label htmlFor={id} className="min-w-0 flex-1 text-sm">
          <span className="font-medium">{project.name}</span>
          <span className="ml-2 text-muted-foreground">{project.githubRepo ?? "No GitHub repository"}</span>
        </label>
        {watched && (
          <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {customized ? "Customized" : "Uses the defaults"}
          </Button>
        )}
      </div>
      {watched && open && (
        <div className="mt-3 grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 pl-7 text-sm max-md:grid-cols-1">
          {SOURCES.map(({ key, title }) => (
            <SourceChoice
              key={key}
              title={title}
              options={[
                { value: "default", label: `Default (${onOff(updates[key])})` },
                { value: "on", label: "On" },
                { value: "off", label: "Off" },
              ]}
              value={own[key] === undefined ? "default" : onOff(own[key]!)}
              onChange={(v: Choice) => change(key, v === "default" ? undefined : v === "on")}
            />
          ))}
          <SourceChoice
            title="Pull requests from others"
            options={[{ value: "default", label: `Default (${PR_UPDATE_LEVELS.find((o) => o.value === updates.prs)?.label})` }, ...PR_UPDATE_LEVELS]}
            value={own.prs ?? "default"}
            onChange={(v: "default" | PrUpdateLevel) => change("prs", v === "default" ? undefined : v)}
          />
        </div>
      )}
    </div>
  );
}

function SourceChoice<T extends string>({ title, options, value, onChange }: { title: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <>
      <span>{title}</span>
      <div className="w-72 max-md:w-full">
        <OptionSelect label={title} options={options} value={value} onChange={onChange} />
      </div>
    </>
  );
}
