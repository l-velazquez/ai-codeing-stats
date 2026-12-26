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
| `src/main/mergedRecords.ts` | Each provider's records per transcript, with duplicates across files removed |
| `src/main/transcriptCache.ts` | File format, validation, and atomic writes for parsed transcripts kept between launches |
| `src/main/pricingUpdater.ts` | Live model prices from models.dev: fetch schedule, ETag revalidation, on-disk price history |
| `src/main/statsService.ts` | Shared refresh scheduling, request coalescing, state/error broadcasts |
| `src/main/menuBar.ts` | Native tray, panel placement/window, quick actions, theme updates |
| `src/main/claudeStatusLine.ts` | Claude wrapper installation and capture parsing |
| `src/main/github.ts` | Credential discovery, API reads, month aggregation/cache |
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

Scans are incremental. The scanner keeps per-file parse results keyed by file identity, size, and mtime; an unchanged transcript is reused, and a transcript that only grew is read from the byte offset of its last complete line, so a half-written line is deferred rather than lost. Before resuming, a SHA-256 of the 4 KB before that offset must match, because a file rewritten in place can keep its identity and still end up larger. Same-size edits, truncations, rewrites, and atomic replacements are parsed from the beginning. A full pass that finds nothing new costs one `stat` per transcript instead of a re-parse of every byte, which is what allows the short interval. `statsRevision()` tracks usage, source status, and allowance changes. Background ticks publish a fresh scan time to the menu bar without a spinner; renderers re-aggregate when the revision differs from the last published revision or the local date changes. This also catches prices changed before a scan started and provider directories removed between scans. `resetStatsCache()` forgets every file and exists for tests.

### Reported paths and full passes

While an agent writes, the watcher causes a pass every few seconds, usually for one line in one file. It therefore hands over the paths that changed since the pass before, and the scanner looks at those files only: no directory walk, no other source, and no work for the records it already has. `mergedRecords.ts` keeps each provider's records per transcript in path order, so an append changes one entry instead of merging the history again. The menu bar summary is built from today's records, found through the transcripts that reach past midnight. The single list of all records is put together only when a dashboard asks for a range.

This path accepts exactly two things: a known transcript that grew, with the same identity and unchanged bytes before the resume offset, and a new transcript under a path the directory walk would also have produced. It decides from the file itself, because macOS reports creating, appending, renaming, and deleting all as a rename. Everything else runs a full pass:

- an event without a file name, more than 50 paths at once, the first event after the watcher starts, a watcher error, or a pass that failed
- a directory, a file that is not a transcript, or one of the other sources (OpenCode, T3 caches, status-line capture)
- a transcript that was deleted, moved, truncated, rewritten, or replaced, or that cannot be read
- the first transcript of a provider, a path through a symbolic link, or another spelling of a known name
- a record that also exists in a later transcript, since the first one in path order keeps it

The poll, a manual refresh, and a price change always run a full pass, also when they arrive during a pass over reported paths. A missed event is therefore still corrected within one poll interval. Both kinds of pass produce the same records in the same order, so every total is identical to the last bit; a test compares them after each of several hundred random changes. Prices and the current day are never stored with the records, so neither needs a full pass to be right.

### Parsed transcripts between launches

The per-file results are also saved to `transcripts.cache` in the user-data directory and loaded before the first scan, so a launch re-reads only what changed while the app was closed. `index.ts` passes the path to the scanner; without one, as in tests, nothing is loaded or written. The file is only a shortcut, and any doubt means parsing again:

- **The whole file** is ignored when its header does not carry the current `TRANSCRIPT_CACHE_VERSION` or its SHA-256 does not match, which covers truncated, damaged, foreign, older, and newer files.
- **One provider** is ignored when any of its fields has an unexpected type or value. It is restored completely or not at all.
- **One transcript** is parsed again unless its inode, size, mtime, and ctime all match, or it grew and the bytes before the resume offset match. The device number may differ if those bytes match: macOS numbers volumes in the order they attach, so it can change with a restart.

Records are saved per file before duplicates across files are removed, together with what the Codex parser remembers between lines. Costs calculated from prices are never saved, so new prices apply to old usage.

**Raise `TRANSCRIPT_CACHE_VERSION` with any change to what the parsers produce.** Unchanged transcripts are not parsed again, so without a new version the old results stay. A fingerprint test over fixed transcripts fails when a change it covers has no new version; extend its fixture when a parser learns something new.

The file is written about three seconds after a first scan that had to parse everything, at most every ten minutes after that when something changed, and on quit. Encoding runs on the main process, so it is never done on every tick. Writes go to a temporary file that is renamed into place; a crash or a failed write leaves the previous file, and the next launch reads the difference. Only the instance that holds the single-instance lock sets the path.

On failure, the service retains its previous menu bar summary and exposes an error. Renderer snapshot loading retains an existing dashboard on refresh failure and uses a retry state when the first load fails. Request IDs prevent older responses replacing a newer range/month selection.

GitHub uses a separate ten-minute in-memory month cache and renderer month cursor. `useGithubMonth` lives above page transitions, preserving the selected month during navigation. The daily AI cost index reads All history so older contribution months do not depend on the dashboard range. Projects caps GitHub reads at six calendar months; for All, it requests usage from the same exact cutoff so both cost-per-commit figures use comparable periods, while the ledger retains all-time totals.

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
