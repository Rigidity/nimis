// A project's tasks, from its GitHub repository or from Beads, on one page. Each source has its own list
// and details; both open an editable new-thread draft, and neither starts anything by itself.

import { useState } from "react";
import type { Issue } from "@shared/issues";
import { hasBeads, type Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { FormPage } from "./FormParts";
import { ProjectBeads } from "./ProjectBeads";
import { ProjectIssues } from "./ProjectIssues";

type Source = "github" | "beads";

/** The source last shown for each project, until the window closes. */
const lastSource = new Map<string, Source>();

/** Whether a project has tasks to browse. */
export const hasTasks = (project: Project) => hasBeads(project) || !!project.githubRepo;

export function ProjectTasks({ project, settings, startBead, startIssue }: {
  project: Project;
  settings: () => void;
  startBead: (id: string) => void;
  startIssue: (issue: Issue) => void;
}) {
  const [chosen, choose] = useState(lastSource.get(project.id));
  const both = hasBeads(project) && !!project.githubRepo;
  const source: Source = both ? chosen ?? "beads" : project.githubRepo ? "github" : "beads";
  return <FormPage title="Project tasks" subtitle={source === "github" ? `${project.name} · ${project.githubRepo}`
    : `${project.name} · ${project.beads === "write" ? "Read and write" : hasBeads(project) ? "Read only" : "Off"}`}>
    {both && <div role="group" aria-label="Where tasks come from" className="flex gap-1 border-b pb-3">
      {([["github", "GitHub issues"], ["beads", "Beads tasks"]] as const).map(([value, label]) =>
        <Button key={value} size="sm" aria-pressed={source === value} variant={source === value ? "secondary" : "ghost"}
          onClick={() => { lastSource.set(project.id, value); choose(value); }}>{label}</Button>)}
    </div>}
    {source === "github" ? <ProjectIssues key={project.githubRepo} project={project} start={startIssue} />
      : <ProjectBeads project={project} settings={settings} start={startBead} />}
  </FormPage>;
}
