import { ChevronRight, FolderCode } from "lucide-react";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { compact, money, ago } from "@renderer/format";
import { openPath } from "@renderer/lib/bridge";
import type { ProjectStat } from "@shared/types";
import type { ProjectRepoMatch, RepoActivity } from "@shared/projectRepos";

/** Undefined hides the column (Overview); null means no repository matched; "unread" means git has not answered. */
export type ProjectGithub = { match: ProjectRepoMatch; activity: RepoActivity; cost: number } | null | "loading" | "unread";

function GithubCell({ github }: { github: ProjectGithub }) {
  if (github === "loading") return <div className="numeric-cell project-commits"><strong>…</strong><span>Reading GitHub</span></div>;
  if (github === "unread") return <div className="numeric-cell project-commits is-unmatched" title="Git has not answered for this folder, which may be on a slow or disconnected volume. azul-code keeps trying."><strong>…</strong><span>Git remote not read</span></div>;
  if (!github) return <div className="numeric-cell project-commits is-unmatched" title="No GitHub repository matched this workspace's git remote or folder name"><strong>—</strong><span>No repo matched</span></div>;
  const { match, activity, cost } = github;
  const perCommit = activity.commits > 0 ? `${money(cost / activity.commits)} / commit` : activity.pullRequests > 0 ? `${activity.pullRequests} PR, no commits` : "No commits";
  return (
    <div className="numeric-cell project-commits" title={`${match.repo} · matched by ${match.via === "remote" ? "git remote" : "folder name"}`}>
      <strong>{activity.commits} {activity.commits === 1 ? "commit" : "commits"}</strong>
      <span>{perCommit}</span>
    </div>
  );
}

export function ProjectRow({ project, maxCost, github, detailed = false }: { project: ProjectStat; maxCost: number; github?: ProjectGithub; detailed?: boolean }) {
  return (
    <button
      className={github === undefined ? "data-row project-row" : "data-row project-row project-row--github"}
      onClick={() => openPath(project.path)}
      disabled={!project.path || !window.azulCode}
      title={project.path || "No workspace path recorded"}
    >
      <div className="project-rank-icon"><FolderCode size={16} /></div>
      <div className="project-name"><strong>{project.name}</strong><span>{project.path || "Unassigned workspace"}</span></div>
      <div className="project-spend-bar"><i style={{ width: `${maxCost > 0 ? project.cost / maxCost * 100 : 0}%` }} /></div>
      <div className="project-providers">{project.providers.map((provider) => <ProviderMark key={provider} provider={provider} small />)}</div>
      {detailed && <div className="numeric-cell"><strong>{project.sessions}</strong><span>{ago(project.lastActive)}</span></div>}
      <div className="numeric-cell"><strong>{money(project.cost)}</strong><span>{compact(project.tokens)} tokens</span></div>
      {github === undefined ? null : <GithubCell github={github} />}
      <ChevronRight className="row-chevron" size={15} />
    </button>
  );
}
