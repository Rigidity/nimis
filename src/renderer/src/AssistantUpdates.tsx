import { useEffect, useState } from "react";
import { PR_COMMIT_SCOPES, UPDATE_INTERVALS, type AssistantUpdates, projectSources, projectUpdatesEnabled, type Project, type UpdateSources } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { SettingRow } from "./FormParts";
import { OptionSelect } from "./OptionSelect";

const SOURCES: { key: Exclude<keyof UpdateSources, "prCommits">; title: string; description: string }[] = [
  { key: "ci", title: "CI on the default branch", description: "When it starts failing, and when it passes again." },
  { key: "issues", title: "New issues from others", description: "Issues other people open." },
  { key: "assigned", title: "Issues assigned to you", description: "Including older issues someone assigns to you." },
  { key: "newPrs", title: "New pull requests", description: "When someone else opens a PR." },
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

export function ProjectUpdatesCard({ project, updates, onChange, hasAssistant }: {
  project: Project;
  updates: AssistantUpdates;
  onChange: (next: AssistantUpdates) => void;
  hasAssistant: boolean;
}) {
  const enabled = projectUpdatesEnabled(updates, project.id);
  const draft = projectSources(updates, project.id);
  const set = <K extends keyof UpdateSources | "enabled">(key: K, value: AssistantUpdates[K]) =>
    onChange({ ...updates, projects: { ...updates.projects, [project.id]: { ...updates.projects[project.id], [key]: value } } });
  return (
    <Card className="gap-0 py-0">
      <SettingRow
        id="assistant-updates"
        title="Updates from GitHub"
        description={<span className="wrap-anywhere">
          {project.githubRepo ? `Tell the assistant about activity in ${project.githubRepo}. Each delivery can use an assistant turn.` : "No GitHub repository detected. Updates are unavailable."}
          {!hasAssistant && project.githubRepo && " Updates paused. Set up, enable or choose a recipient in Settings → Assistant."}
        </span>}
        details={
          <p>
            Uses your gh login, one call per check for up to eight repositories. Updates arrive together, at most four times an hour, sooner when the default
            branch starts failing. Each delivery can start an assistant turn, which counts toward usage. Updates never grant the assistant anything: it can't merge
            or start work because of one beyond what it already may. PRs being implemented by threads are left to thread watches. Projects sharing a repository combine their choices. Set timing in Settings → Assistant.
          </p>
        }
        compact
      >
        <Checkbox id="assistant-updates" checked={enabled} disabled={!enabled && !project.githubRepo} onCheckedChange={v => set("enabled", v === true)} />
      </SettingRow>
      {enabled && (
        <>
          {SOURCES.map(({ key, title, description }) => (
            <SettingRow key={key} id={`assistant-updates-${key}`} title={title} description={description} compact>
              <Checkbox id={`assistant-updates-${key}`} checked={draft[key]} onCheckedChange={(v) => set(key, v === true)} />
            </SettingRow>
          ))}
          <SettingRow id="assistant-updates-prCommits" title="New commits on pull requests" description="Choose which PRs to follow for new commits, even if new PR alerts are off.">
            <OptionSelect id="assistant-updates-prCommits" label="New commits on pull requests" options={[...PR_COMMIT_SCOPES]} value={draft.prCommits} onChange={(v) => set("prCommits", v)} />
          </SettingRow>
        </>
      )}
    </Card>
  );
}

export function AssistantUpdatesCard({
  draft,
  onChange,
  quietUntil,
  onQuiet,
}: {
  draft: AssistantUpdates;
  onChange: (next: AssistantUpdates) => void;
  quietUntil: number | null;
  onQuiet: (until: number | null) => void;
}) {
  const set = <K extends keyof AssistantUpdates>(key: K, value: AssistantUpdates[K]) => onChange({ ...draft, [key]: value });
  const [now, setNow] = useState(Date.now);
  const quieted = quietUntil !== null && quietUntil > now;
  // Switch back to the quiet buttons when the hold ends.
  useEffect(() => {
    if (quietUntil === null || quietUntil <= Date.now()) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(quietUntil - Date.now() + 500, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [quietUntil, now]);
  return (
    <Card className="gap-0 py-0">
      <div className="px-4.5 py-3.5">
        <h3 className="text-sm font-medium">Updates from GitHub</h3>
        <p className="text-xs text-muted-foreground">Choose events in Project settings for each repository. Timing applies to all enabled projects.</p>
      </div>
      <SettingRow id="assistant-updates-interval" title="Check GitHub" description="Less often uses less of your GitHub rate limit.">
        <OptionSelect
          id="assistant-updates-interval"
          label="Check GitHub"
          options={UPDATE_INTERVALS.map((m) => ({ value: String(m), label: m === 60 ? "Every hour" : `Every ${m} minutes` }))}
          value={String(draft.intervalMinutes)}
          onChange={(v) => set("intervalMinutes", Number(v))}
        />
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
            <Button size="sm" variant="outline" onClick={() => onQuiet(null)}>
              Resume
            </Button>
          ) : (
            QUIET_FOR.map(({ label, minutes }) => (
              <Button key={label} size="sm" variant="outline" onClick={() => onQuiet(minutes === null ? nextMorning(Date.now()) : Date.now() + minutes * 60_000)}>
                {label}
              </Button>
            ))
          )}
        </div>
      </SettingRow>
    </Card>
  );
}
