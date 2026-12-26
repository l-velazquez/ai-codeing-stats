# User guide

[Documentation index](index.md)

## Navigation and ranges

The app opens on Overview. Use the sidebar for Overview, Plans, Models, Projects, Sessions, and Contributions. **⌘B** toggles the sidebar; **⌘,** opens Settings. The sidebar state survives relaunch. Settings can also be opened from the sidebar or menu bar panel.

The 7d, 30d, 90d, and All controls filter local usage. Timed ranges are rolling periods, not whole calendar weeks or months. Your selection is remembered when the dashboard reopens. Contributions has its own month selector.

Refresh updates local usage on the usage pages. On Contributions it refreshes the selected GitHub month. Local usage updates about a second after a provider writes to disk: azul-code watches the transcript directories and rescans only what changed, so an idle machine does almost no work. A slower poll runs behind that, at local midnight, and after wake. Changing a range projects the cached records into that range.

## Overview

Overview shows API-equivalent spend for the selected range alongside live subscription limits. Select a provider beneath the chart to highlight its share of each day. Select it again to restore all series. The totals stay the same. Hover over a day or focus the chart and use the arrow keys to inspect costs by provider.

The summary row shows processed tokens, cache hit rate, estimated cache savings, and average session cost. **Last 14 days** compares AI spend and GitHub commits on the same timeline. Select a day with commits or pull requests to open Contributions. Below it, explore your top models, daily spending patterns for up to 84 days, and most active projects.

Dollar amounts are estimates of API-equivalent activity, not your subscription bill. Monthly pace uses a trailing 30-day window independently of the selected range. See [calculation definitions](data-and-calculations.md).

## Plans

Compare the limits and reset times reported by Codex and Claude. **Last report** marks an older reading. Refresh checks for new reports, which may take time to arrive while an agent is idle. You can also connect Claude Code here.

The date range applies to **Local activity**. This table compares sessions, tokens, cache savings, and API-equivalent cost across providers, including OpenCode. Changing the date range leaves the provider limits unchanged.

## Models

Select **Spend**, **Tokens**, or **Sessions** to rank models from highest to lowest. The bars compare each model with the leader for that metric. Each provider has its own row even when two providers use the same model.

Select a row to inspect token types, cache hit rate, cache savings, and cost per session. Your selection stays in view when you change the ranking. **Partial estimate** means some usage could not be priced.

## Projects

Search by workspace name or path, then sort by **Highest spend**, **Recently active**, or **Most sessions**. The summary at the top covers all projects in the selected range. Click a workspace to open its folder on your Mac. Identical folder names at different paths stay separate. Missing workspace metadata appears as **Unassigned**.

When GitHub is connected, each row shows commits and AI cost per commit for the matching repository. The app tries the workspace’s Git remote first, then its folder name. **Git remote not read** means Git has not answered for that folder yet; the app keeps trying while the page is open. Cost per commit uses spending and commits from the same period. On **All**, that period covers the current calendar month and the five before it. The project’s spending and token totals still cover the full selected range.

## Sessions

Filter by provider or search by project, model, or provider. You can combine both controls. Search ignores capitalization and checks every model in each session. The count, tokens, and API-equivalent cost above the list cover all matching sessions.

Sessions appear in order of most recent activity, 50 per page. Use **Previous** and **Next** to browse results. Changing a filter or date range takes you back to the first page. Expand a row to see the models, time interval, turns, token breakdown, and cache savings recorded within the selected range.

## Contributions

Use the arrows to browse months through the current month. The chart shows daily commits, pull requests, and AI spend. Hover over a day for its figures and select an active day to open its entry in **Daily activity**. Below it are your streak, AI cost per commit, commits per active day, and spend-only days. The ledger shows commit subjects and pull requests grouped by local day, collapsed to a summary line except for the latest day; click a header to expand it, or use **Expand all**. **Commit times** shows when you commit during the week. **By project** shows totals and a daily activity strip for each repository. Links open GitHub in your browser. A previous month's data stays visible but dimmed while the next month loads.

**Oldest first / Newest first** reverses the day ledger, and the choice survives relaunch. The chart and copied summaries stay in chronological order.

**Copy invoice summary** opens a panel listing the month's projects. Untick personal projects to leave them out (the choice is remembered), choose **By project** — each project with a one-line description and its commits — or **By day**, then copy. Day cards also support copying a single day. The summary includes commit subjects, pull request titles, repository names, and totals. It does not calculate billable hours or invoice amounts. Review the text before sharing, especially for private repositories.

Daily AI cost is matched by date across your full local history. It is not attributed to a particular GitHub repository or proof that AI produced a commit. GitHub activity is fetched at app startup as well as through Contributions when credentials are available.

## Menu bar

The macOS companion defaults to today's USD API equivalent. Click for today's cost, tokens, commits pushed today, provider breakdown, remaining allowances, reset times, Refresh, dashboard/Settings shortcuts, and Quit. Right-click opens a native quick-action menu.

In **Settings → General → Menu bar**, enable or disable the companion and choose cost, allowance, both, or icon only. For allowance, choose Codex or Claude and the short or weekly window. The title names the provider in full, as in `Codex 5h · 80% left`. A period such as `5h` is the length of the allowance window, not the time left in it, and percentages mean **remaining** allowance.

| Display | Meaning |
| --- | --- |
| `$0.00` | A connected source has no priced cost today |
| `<$0.01` | Positive cost below one cent |
| `*` after cost | Partial pricing, source error, refresh failure, or snapshot older than two minutes |
| `—` for cost | No available connected source or no current-day summary |
| `—` for allowance | No provider window has been captured yet |

Today's Codex and Claude totals include events after local midnight even if the session began yesterday. OpenCode supplies session totals and has less precise daily attribution; see the data reference.

Closing the dashboard leaves the macOS app running. Reopen it from the Dock or menu bar. **Quit azul-code** exits the process. Disabling the companion removes its icon; it does not quit the app.

## Settings

**General** includes appearance and menu bar controls. Choose Dark, Light, or System mode. Pick one of six colors, use **Boring** for neutral surfaces with a blue accent, or use **Custom** to pick a color or enter a hex value. These preferences apply to the dashboard and menu bar panel. The Dock icon stays blue.

**Sources** shows GitHub access and the availability of Git and supported agent CLIs. Use **Check again** after installing a tool or signing in. Setup links open external documentation. Under **Data sources**, check the path and scan status for each provider. A connected source can still have files that failed to parse.

**Pricing** lets you keep model prices up to date between app releases. It reads the public [models.dev](https://models.dev) catalog and shows how many models it priced and when it last checked. A price change applies to usage from when the app first saw it; earlier days keep their price. Turn it off to use only the prices bundled with your version. See [privacy](privacy.md#network-and-credentials) for what the request sends.

**Diagnostics** shows CPU and memory use in the desktop app. Use **Pause** to freeze the resource monitor and **Resume** to continue sampling.
