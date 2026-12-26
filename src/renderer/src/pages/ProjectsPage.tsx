import { useState } from "react";
import { SearchField } from "@renderer/components/primitives/SearchField";
import { EmptyState } from "@renderer/components/primitives/EmptyState";
import { ProjectRow } from "@renderer/components/data/ProjectRow";
import { StatRail } from "@renderer/components/primitives/StatRail";
import { money, shortDate } from "@renderer/format";
import { projectKey, useProjectCommits } from "@renderer/hooks/useProjectCommits";
import type { StatsSnapshot } from "@shared/types";

export function ProjectsPage({ snapshot }: { snapshot: StatsSnapshot }) {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState("cost");
  const filter = query.trim().toLowerCase();
  const projects = snapshot.projects.filter((project) => `${project.name} ${project.path}`.toLowerCase().includes(filter));
  if (order === "recent") projects.sort((a, b) => b.lastActive - a.lastActive);
  if (order === "sessions") projects.sort((a, b) => b.sessions - a.sessions);
  const maxCost = snapshot.projects[0]?.cost ?? 1;
  const github = useProjectCommits(snapshot);

  // Cost per commit only over projects that have both, so a workspace with no
  // repository does not inflate the figure with spend that never could ship.
  let pairedCost = 0;
  let pairedCommits = 0;
  for (const project of snapshot.projects) {
    const entry = github.byProject.get(projectKey(project));
    if (entry && entry.activity.commits > 0) {
      pairedCost += entry.cost;
      pairedCommits += entry.activity.commits;
    }
  }
  const matched = github.byProject.size;

  const githubStat = github.state === "ok"
    ? { value: pairedCommits > 0 ? money(pairedCost / pairedCommits) : "—", detail: `Since ${shortDate(github.since)} · ${matched}/${snapshot.projects.length} matched` }
    : github.state === "setup"
      ? { value: "—", detail: "Connect GitHub on Contributions" }
      : github.state === "error"
        ? { value: "—", detail: "GitHub activity could not be loaded" }
        : { value: "…", detail: "Reading GitHub" };

  const showGithub = github.state === "ok" || github.state === "loading";
  const leader = snapshot.projects[0];
  return (
    <div className="page-stack projects-page">
      <StatRail stats={[
        { label: "Workspaces", value: String(snapshot.projects.length), detail: "Local paths stay on this Mac" },
        { label: "Highest spend", value: leader?.name ?? "—", detail: money(leader?.cost ?? 0) },
        { label: "Average per project", value: leader ? money(snapshot.summary.cost / snapshot.projects.length) : "—", detail: "API equivalent" },
        { label: "AI cost per commit", ...githubStat },
      ]} />
      <header className="report-heading">
        <h2>Workspaces</h2>
        <div className="report-tools">
          <SearchField label="Search by name or path" value={query} onChange={setQuery} />
          <select aria-label="Sort projects" value={order} onChange={(event) => setOrder(event.target.value)}>
            <option value="cost">Highest spend</option>
            <option value="recent">Recently active</option>
            <option value="sessions">Most sessions</option>
          </select>
        </div>
      </header>
      <section className="panel report-table workspace-list" aria-label="Workspace usage">
        <div className="report-columns workspace-columns" data-github={showGithub}>
          <span>Project</span><span>Relative spend</span><span>Providers</span>
          <span>Sessions</span><span>Spend</span>
          {showGithub && <span>GitHub commits</span>}
        </div>
        {projects.map((project) => {
          const key = projectKey(project);
          const entry = github.unread.has(key) ? "unread" : github.byProject.get(key) ?? null;
          return (
            <ProjectRow
              key={key}
              detailed
              project={project}
              maxCost={maxCost}
              github={github.state === "loading" ? "loading" : github.state === "ok" ? entry : undefined}
            />
          );
        })}
        {!projects.length && <EmptyState label={filter ? "No matching workspaces" : "No workspace activity in this range"} />}
      </section>
      {showGithub && (
        <p className="report-note">Commits and cost per commit use activity since {shortDate(github.since)}. Projects match GitHub by Git remote, then folder name.</p>
      )}
    </div>
  );
}
