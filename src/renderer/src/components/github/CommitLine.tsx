import { ArrowUpRight } from "lucide-react";
import { openUrl } from "@renderer/lib/bridge";
import type { GitHubCommitEntry } from "@shared/types";

export function CommitLine({ commit, timeFormat }: { commit: GitHubCommitEntry; timeFormat: Intl.DateTimeFormat }) {
  return (
    <button className="gh-commit" onClick={() => void window.azulCode?.openUrl(commit.url)} title="Open commit on GitHub">
      <span className="gh-commit-time">{timeFormat.format(commit.at)}</span>
      <strong>{commit.message}</strong>
      <ArrowUpRight size={12} />
    </button>
  );
}
