// A project's tasks: the issues in its GitHub repository. Starting one opens an editable new-thread draft.

import { ALL_OPEN, type Issue } from "@shared/issues";
import type { Project } from "@shared/types";
import { Button } from "@/components/ui/button";
import { showError } from "./errors";
import { FormPage } from "./FormParts";
import { ProjectIssues } from "./ProjectIssues";

export function ProjectTasks({ project, startIssue }: { project: Project; startIssue: (issue: Issue) => void }) {
  return <FormPage title="Project tasks" subtitle={project.githubRepo ? `${project.name} · ${project.githubRepo}` : project.name}>
    {project.githubRepo ? <ProjectIssues key={project.githubRepo} project={project} start={startIssue} /> : <div className="space-y-3">
      <p>This project has no GitHub repository. Add a GitHub remote to it to see its issues here.</p>
      {/* Looks the remote up again; the page follows the project. */}
      <Button size="sm" variant="outline" onClick={() => window.nimis.projectIssues(project.id, ALL_OPEN).catch(showError)}>Check again</Button>
    </div>}
  </FormPage>;
}
