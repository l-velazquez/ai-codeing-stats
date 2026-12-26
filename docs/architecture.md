# Architecture

[Documentation index](index.md)

## Process boundaries

azul-code uses Electron, React, TypeScript, and electron-vite. The main process owns filesystem access, subprocesses, GitHub requests, native windows, preferences, and the tray. The renderer presents typed snapshots. A sandboxed CommonJS preload exposes a narrow `window.azulCode` bridge.

```mermaid
flowchart LR
  Files[Agent files and OpenCode DB] --> Scanner[Scanner and parsers]
  Scanner --> Service[Main StatsService]
  Service --> IPC[Preload bridge]
  IPC --> Dashboard[React dashboard]
  IPC --> Panel[React menu bar panel]
  Service --> Tray[Native tray title]
  GitHub[GitHub API] --> Fetcher[Main GitHub fetcher]
  Fetcher --> IPC
  Settings[Local settings store] <--> IPC
```

## Source map

| Location | Responsibility |
| --- | --- |
| `src/main/index.ts` | App lifecycle, IPC handlers, dashboard window, shared service wiring |
| `src/main/transcripts.ts` | Codex and Claude line parsing and normalized usage records |
| `src/main/scanner.ts` | Source discovery, OpenCode query, allowance reads, aggregation, record cache |
| `src/main/pricingUpdater.ts` | Live model prices from models.dev: fetch schedule, ETag revalidation, on-disk price history |
| `src/main/statsService.ts` | Shared refresh scheduling, request coalescing, state/error broadcasts |
| `src/main/menuBar.ts` | Native tray, panel placement/window, quick actions, theme updates |
| `src/main/claudeStatusLine.ts` | Claude wrapper installation and capture parsing |
| `src/main/github.ts` | Credential discovery, API reads, month aggregation/cache |
| `src/main/githubStore.ts` | Commits kept on disk between launches: validation, expiry, size limit, atomic writes |
| `src/main/systemChecks.ts` | Tool discovery and setup status |
| `src/main/settingsStore.ts` | Atomic preference persistence and usable window bounds |
| `src/preload/index.ts` | Typed IPC facade and event subscription cleanup |
| `src/shared/` | Contracts, settings normalization, token/pricing math, projection, invoice text, menu bar formatting |
| `src/renderer/src/app/routes.ts` | Page IDs, labels, navigation, range support |
| `src/renderer/src/pages/` | Six dashboard pages |
| `src/renderer/src/components/` | Shell, settings, allowance, data, GitHub, and primitive UI |
| `src/renderer/src/hooks/` | Snapshot/month loading, theme, sidebar, clipboard, refresh helpers |
| `src/renderer/src/styles/` | Theme tokens and component/page CSS |
| `src/renderer/src/MenuBarApp.tsx` | Compact menu bar renderer |

## Refresh and data flow

`StatsService` is the refresh owner for all windows. Startup invalidates the scanner cache and scans sources. Concurrent refresh requests share a promise. The service builds the menu bar summary from records since local midnight and publishes change notifications. Dashboard range reads reuse cached normalized records and aggregate them on demand.

A `SourceWatcher` watches the directories every source writes to -- both transcript trees recursively, plus the Claude status-line capture directory and the OpenCode database directory, where the `-wal` file is the signal. Events are throttled, not debounced on a resetting timer: the first event after a quiet spell schedules a scan about a second out, events until then ride along with it, anything arriving mid-scan earns exactly one more, and two scans are never closer than two seconds. A provider with no directory is skipped, and the watcher reports how many targets it took.

The service schedules its next scan after completion, within its poll interval or at the next local midnight. That interval is five seconds when nothing is watched and fifteen when the watcher is running, because the poll is then only a safety net: a missed event, a provider installed after launch, and the midnight rollover. Suspend stops the timer; resume starts it again. Closing the dashboard does not stop the service on macOS. The scanner also has a two-second cache for direct callers, but service refresh explicitly invalidates it.

Scans are incremental. The scanner keeps per-file parse results keyed by file identity, size, and mtime; an unchanged transcript is reused, and a transcript that only grew is read from the byte offset of its last complete line, so a half-written line is deferred rather than lost. Same-size edits, truncations, and atomic replacements are parsed from the beginning. A pass that finds nothing new costs one `stat` per transcript instead of a re-parse of every byte, which is what allows the short interval. `statsRevision()` tracks usage, source status, and allowance changes. Background ticks publish a fresh scan time to the menu bar without a spinner; renderers re-aggregate when the revision differs from the last published revision or the local date changes. This also catches prices changed before a scan started and provider directories removed between scans. `resetStatsCache()` forgets every file and exists for tests.

On failure, the service retains its previous menu bar summary and exposes an error. Renderer snapshot loading retains an existing dashboard on refresh failure and uses a retry state when the first load fails. Request IDs prevent older responses replacing a newer range/month selection.

GitHub uses a separate ten-minute in-memory month cache and renderer month cursor. `useGithubMonth` lives above page transitions, preserving the selected month during navigation. The daily AI cost index reads All history so older contribution months do not depend on the dashboard range. Projects caps GitHub reads at six calendar months; for All, it requests usage from the same exact cutoff so both cost-per-commit figures use comparable periods, while the ledger retains all-time totals.

Automatic callers of the same month share one fetch. A refresh always returns data requested after the press: it cancels and replaces an automatic fetch, or queues one follow-up behind another refresh, and further presses share that follow-up. A request times out when nothing arrives for ten seconds, before or during the body, so a slow response that keeps arriving can finish; two minutes is the overall limit. Six temporary failures in a row (network, timeout, rate limit, 5xx, or rejected sign-in), or thirty timeouts in total, end the whole fetch.

A failed fetch, or a missing `gh` sign-in, is remembered for one minute, so scans do not repeat it; Refresh ignores that. A month with temporary gaps is kept for one minute, then two, four, and eight, up to the normal ten while it stays incomplete. Repositories GitHub refuses to read, such as empty ones, do not shorten the cache. If no repository could be read for a temporary reason, the fetch fails instead of reporting zero commits.

A fetch requests the user and the first repository page together, then pull requests beside the remaining pages and the commits. Repositories are listed newest push first, so when the first page reaches back past the start of the month, no other page is requested; otherwise the other four are requested at once.

`GithubStore` keeps each repository's commits in `github-commits.json`, for one account at a time and by the month's exact bounds, which move with the time zone. An automatic fetch skips the commit request when it finds a stored answer under a hash of the repository's ID, name, `pushed_at`, and default branch from the listing, so a change to any of them is a miss. The file holds only commit hashes, times, and subjects; names and links come from the listing. Pull requests are always requested. Some answers are never stored: failed reads, reads that reached the page limit, and reads less than five minutes after the repository's last push. `pushed_at` has whole seconds and can appear before the commits do, so an answer that close to a push may be incomplete. Ages use GitHub's `Date` header, not the local clock; without that header nothing is stored or reused.

A push is not the only thing that changes the answer. Linking an email address to the account later adds commits without one, so Refresh ignores the stored month and replaces it, and stored answers expire after 24 hours. While the app runs, each fetch after a month's first also asks again about its six oldest answers that are over an hour old, so they rarely expire together. If such a check fails for a passing reason, the stored answer is used until it expires; if GitHub refuses the repository, it is dropped. An unreadable file, another version, or any invalid field makes the store start empty. The store is only enabled by `setGithubStorePath()`; without it, nothing is kept beyond the in-memory month cache.

Everything kept belongs to one token. When the token changes, is missing, or gets a 401, the in-memory months are dropped, and a fetch still running with the old token is neither kept nor shown: it is read again. A missing or rejected token, or a different account, also deletes the file. Every call compares the modification time of `gh`'s `hosts.yml`, which `gh` writes last when it signs in, signs out, or switches, so a change takes effect at the next scan instead of when the month cache expires.

## Bridge contract

[`AzulCodeBridge`](../src/shared/types.ts) is the authoritative interface exposed as `window.azulCode`.

| Bridge group | Operations |
| --- | --- |
| Usage | `scan(range, refresh?, since?)`, `subscriptions()`, `onStatsChanged()` |
| Claude setup | `setupClaudeStatusLine()` |
| GitHub/system | `github(month, refresh?)`, `systemChecks()` |
| Preferences | `settings.get()`, `settings.set(patch)`, `onSettingsChanged()` |
| Native actions | `openPath()`, `openUrl()`, `onOpenSettings()` |
| Menu bar | `get`, `refresh`, `onChange`, `openDashboard`, `hide`, `quit`, `setHeight(height)` |
| Startup state | `initial` theme/accent/sidebar/range values, `platform` |

The preload exposes specific methods, not arbitrary IPC channels or Electron event objects. Subscriptions return cleanup functions. Main handlers validate usage ranges and month input. The optional `since` cutoff is accepted only with All and must be a finite timestamp between the Unix epoch and now. External URLs are restricted to HTTP(S). Native path opening delegates to Electron's shell.

Windows use sandboxing, context isolation, and disabled Node integration. Main points to `out/preload/index.cjs`; keeping the preload CommonJS is required for this sandboxed loader. `verify:build` checks the compiled preload reference and tray resources.

## State and lifecycle

Settings normalize unknown/corrupt values into defaults. Main reads them synchronously before creating windows, passes initial theme/sidebar state through preload arguments, and broadcasts later changes across windows. Window bounds are saved after move/resize and on close; off-display positions are discarded when restoring.

The app requests a single-instance lock. A second launch opens the dashboard. The macOS Dock activation event also reopens it. Quit stops the service and destroys the tray. The display name, app-data directory, bridge, IPC namespace, and packaging identity all use azul-code.

The dashboard persists and restores `range`, with a preload launch hint to select the correct range on its first render. The settings schema also contains `subscriptionPollSeconds`, which is not used by the refresh service's five-second fallback or fifteen-second watched schedule.

## Settings reference

The version-1 schema in [`settings.ts`](../src/shared/settings.ts) normalizes each field independently.

| Field | Default | Accepted values / behavior |
| --- | --- | --- |
| `theme` | `system` | `dark`, `light`, `system` |
| `accent` | `blue` | `red`, `orange`, `green`, `blue`, `pink`, `violet`, or `custom` |
| `customAccent` | `#00c8ff` | Hex colour (`#rgb` or `#rrggbb`); used when `accent` is `custom` and re-derived into readable roles per theme |
| `range` | `30d` | `7d`, `30d`, `90d`, `all`; persisted and restored by App |
| `subscriptionPollSeconds` | `15` | Positive values rounded and clamped to 5–300; not used by the current service schedule |
| `window` | `null` | Positive width/height, optional finite x/y coordinates |
| `sidebarCollapsed` | `false` | Boolean |
| `menuBarEnabled` | `true` | Boolean |
| `menuBarDisplay` | `cost` | `cost`, `allowance`, `both`, `icon` |
| `menuBarProvider` | `codex` | `codex`, `claude` |
| `menuBarWindow` | `session` | `session`, `weekly` |
