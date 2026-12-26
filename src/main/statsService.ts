import type { RangeKey, StatsSnapshot } from "../shared/types";
import { menuBarSummary, type MenuBarState } from "../shared/menuBar";

export interface StatsSource {
  /** With `paths`, only those files are known to have changed; without, everything has to be checked. */
  refresh: (paths?: readonly string[] | null) => Promise<unknown>;
  read: (range: RangeKey, today?: boolean, since?: number) => StatsSnapshot;
  /**
   * A counter that moves only when a refresh found different usage on disk.
   * Omit it and every refresh counts as a change.
   */
  revision?: () => number;
}

/**
 * How often the background loop re-checks local usage. Scanning is incremental --
 * an idle pass is a stat() per transcript, not a re-parse of every byte -- so the
 * interval is short enough that the dashboard and the menu bar track a session as
 * it happens rather than lagging a minute behind it.
 */
export const LIVE_INTERVAL_MS = 5_000;

/**
 * The interval once a file system watcher is running. The watcher reports a
 * finished turn within about a second, so the poll stops being the live path and
 * becomes a safety net: it covers a missed event, a provider installed after
 * launch, and the local midnight rollover.
 */
export const WATCHED_INTERVAL_MS = 15_000;

/** One refresh owner for every window, including when all renderers are closed. */
export class StatsService {
  private state: MenuBarState = { summary: null, refreshing: false, error: null };
  private pending: Promise<MenuBarState> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** Whether the pass in flight checks every source, or has to before it ends. */
  private full = false;
  private generation = 0;
  private intervalMs = LIVE_INTERVAL_MS;
  private publishedRevision: number | null = null;
  private listeners = new Set<(state: MenuBarState, updated: boolean) => void>();

  constructor(private readonly source: StatsSource) {}
  /** Survives stop/start, so waking from sleep keeps whatever cadence was chosen. */
  setPollInterval(ms: number): void { this.intervalMs = ms; }
  getState = (): MenuBarState => this.state;
  subscribe(listener: (state: MenuBarState, updated: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit(updated = false): void {
    for (const listener of this.listeners) listener(this.state, updated);
  }
  /**
   * `silent` is for the background loop: it still publishes the new state, so the
   * menu bar keeps showing a live scan time, but it never raises the spinner --
   * at this interval a visible "Refreshing…" would blink continuously -- and it
   * reports `updated` only when the data really moved, so an idle tick costs the
   * renderers nothing.
   *
   * `paths` is for the watcher: see `StatsSource.refresh`.
   */
  refresh = (options?: { silent?: boolean; paths?: readonly string[] | null }): Promise<MenuBarState> => {
    const silent = options?.silent === true;
    const paths = options?.paths ?? null;
    if (this.pending) {
      // The poll and the refresh button must not be answered by a look at a few files.
      if (paths === null) this.full = true;
      if (!silent && !this.state.refreshing) {
        this.state = { ...this.state, refreshing: true };
        this.emit();
      }
      return this.pending;
    }
    if (!silent) this.state = { ...this.state, refreshing: true };
    // Defer the read so pending is set before any listener can request a refresh.
    // A failed pass leaves no telling what it missed, so the next one checks everything.
    this.full = paths === null || this.state.error !== null;
    this.pending = Promise.resolve().then(async () => {
      if (!this.full) await this.source.refresh(paths);
      if (this.full) await this.source.refresh();
    }).then(() => {
      const revision = this.source.revision?.() ?? null;
      const summary = menuBarSummary(this.source.read("7d", true));
      // Prices can change before a scan starts, and dates change without disk
      // writes. Compare with what we published, not just the start of this scan.
      const updated = revision === null || revision !== this.publishedRevision || summary.day !== this.state.summary?.day;
      this.publishedRevision = revision;
      this.state = { summary, refreshing: false, error: null };
      this.emit(updated);
      return this.state;
    }).catch((error: unknown) => {
      this.state = { ...this.state, refreshing: false, error: error instanceof Error ? error.message : "Usage could not be refreshed." };
      this.emit();
      return this.state;
    }).finally(() => { this.pending = null; });
    if (!silent) this.emit();
    return this.pending;
  };
  async read(range: RangeKey, refresh = false, since?: number): Promise<StatsSnapshot> {
    if (refresh || !this.state.summary) await this.refresh();
    else if (this.pending) await this.pending;
    if (this.state.error) throw new Error(this.state.error);
    return this.source.read(range, false, since);
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    const tick = async () => {
      await this.refresh({ silent: true });
      if (!this.running || generation !== this.generation) return;
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      this.timer = setTimeout(() => { void tick(); }, Math.min(this.intervalMs, Math.max(1, midnight.getTime() - Date.now())));
    };
    void tick();
  }
  stop(): void {
    this.running = false;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
