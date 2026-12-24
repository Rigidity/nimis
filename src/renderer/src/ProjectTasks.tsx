// A project's tasks, from its GitHub repository or from Beads, on one page. Each source has its own list
// and details; both open an editable new-thread draft, and neither starts anything by itself.

import { useState } from "react";
import { ALL_OPEN, type Issue } from "@shared/issues";
import { hasBeads, type Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { showError } from "./errors";
import { FormPage } from "./FormParts";
import { ProjectBeads } from "./ProjectBeads";
import { ProjectIssues } from "./ProjectIssues";

export type TaskSource = "github" | "beads";

/** The source last shown for each project, until the window closes. */
const lastSource = new Map<string, TaskSource>();

/** Whether a project has tasks to browse. */
export const hasTasks = (project: Project) => hasBeads(project) || !!project.githubRepo;

/** The source to show: the one asked for or last chosen where there's a choice, else the one there is. */
export function taskSource(project: Project, chosen?: TaskSource): TaskSource {
  return project.githubRepo && !(hasBeads(project) && chosen !== "github") ? "github" : "beads";
}

export function ProjectTasks({ project, from, settings, startBead, startIssue }: {
  project: Project;
  /** The source to open on; the one last chosen if left out. */
  from?: TaskSource;
  settings: () => void;
  startBead: (id: string) => void;
  startIssue: (issue: Issue) => void;
}) {
  const [chosen, choose] = useState(from ?? lastSource.get(project.id));
  const source = taskSource(project, chosen);
  return <FormPage title="Project tasks" subtitle={!hasTasks(project) ? project.name : source === "github" ? `${project.name} · ${project.githubRepo}`
    : `${project.name} · ${project.beads === "write" ? "Read and write" : "Read only"}`}>
    {hasBeads(project) && project.githubRepo && <div role="group" aria-label="Where tasks come from" className="flex gap-1 border-b pb-3">
      {([["github", "GitHub issues"], ["beads", "Beads tasks"]] as const).map(([value, label]) =>
        <Button key={value} size="sm" aria-pressed={source === value} variant={source === value ? "secondary" : "ghost"}
          onClick={() => { lastSource.set(project.id, value); choose(value); }}>{label}</Button>)}
    </div>}
    {!hasTasks(project) ? <div className="space-y-3">
      <p>This project has no GitHub repository. Add a GitHub remote to it, or enable Beads in project settings.</p>
      {/* Looks the remote up again; the page follows the project. */}
      <Button size="sm" variant="outline" onClick={() => window.nimis.projectIssues(project.id, ALL_OPEN).catch(showError)}>Check again</Button>
    </div> : source === "github" ? <ProjectIssues key={project.githubRepo} project={project} start={startIssue} />
      : <ProjectBeads project={project} settings={settings} start={startBead} />}
  </FormPage>;
}
