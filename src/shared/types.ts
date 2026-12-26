import type { ResolvedTheme, Settings, ThemePreference } from "./settings";
import type { MenuBarState } from "./menuBar";

export type { ResolvedTheme, Settings, ThemePreference, WindowBounds } from "./settings";

export type Provider = "codex" | "claude" | "opencode";
export type RangeKey = "7d" | "30d" | "90d" | "all";

export interface TokenTotals {
  readonly uncachedInput: number;
  readonly cachedInput: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly output: number;
  readonly reasoning: number;
}

export interface UsageRecord {
  readonly provider: Provider;
  readonly timestamp: number;
  readonly model: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly tokens: TokenTotals;
  readonly reportedCost: number | null;
  readonly dedupeKey: string | null;
}

export interface DailyPoint {
  readonly date: string;
  readonly cost: number;
  readonly tokens: number;
  readonly sessions: number;
  readonly byProvider: Record<Provider, number>;
}

/** What one local day cost, without the rest of a snapshot. */
export type DailyCost = Pick<DailyPoint, "date" | "cost" | "sessions">;

export interface ModelStat {
  readonly model: string;
  readonly provider: Provider;
  readonly tokens: TokenTotals;
  readonly totalTokens: number;
  readonly cost: number;
  readonly savings: number;
  readonly sessions: number;
  readonly records: number;
  readonly priced: boolean;
}

export interface ProviderStat {
  readonly provider: Provider;
  readonly cost: number;
  readonly tokens: number;
  readonly sessions: number;
  readonly savings: number;
}

export interface ProjectStat {
  readonly name: string;
  readonly path: string;
  readonly cost: number;
  readonly tokens: number;
  readonly sessions: number;
  readonly providers: Provider[];
  readonly lastActive: number;
}

export interface SessionStat {
  readonly id: string;
  readonly provider: Provider;
  readonly model: string;
  readonly models: string[];
  readonly project: string;
  readonly path: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly cost: number;
  readonly savings: number;
  readonly tokens: TokenTotals;
  readonly totalTokens: number;
  readonly records: number;
  readonly priced: boolean;
}

export interface SourceStatus {
  readonly provider: Provider;
  readonly label: string;
  readonly path: string;
  readonly state: "connected" | "missing" | "error";
  readonly files: number;
  readonly records: number;
  readonly detail: string;
}

export interface SubscriptionWindow {
  readonly label: string;
  readonly usedPercent: number;
  readonly windowMinutes: number;
  readonly resetsAt: number;
}

export interface SubscriptionUsage {
  readonly provider: "codex" | "claude";
  readonly state: "live" | "unavailable";
  readonly plan: string | null;
  readonly updatedAt: number | null;
  readonly windows: SubscriptionWindow[];
  readonly detail: string;
  readonly capture?: {
    readonly kind: "claude-statusline" | "t3-cache";
    readonly state: "not-configured" | "waiting" | "active";
  };
}

export interface StatsSummary {
  readonly cost: number;
  readonly tokens: TokenTotals;
  readonly totalTokens: number;
  readonly sessions: number;
  readonly cacheHitRate: number;
  readonly savings: number;
  readonly pricedPercent: number;
  readonly projectedMonthly: number;
  readonly activeDays: number;
}

export interface StatsSnapshot {
  readonly generatedAt: number;
  readonly range: RangeKey;
  readonly since: number | null;
  readonly summary: StatsSummary;
  readonly daily: DailyPoint[];
  readonly models: ModelStat[];
  readonly providers: ProviderStat[];
  readonly projects: ProjectStat[];
  readonly sessions: SessionStat[];
  readonly sources: SourceStatus[];
  readonly subscriptions: SubscriptionUsage[];
  readonly warnings: string[];
}

export interface GitHubCommitEntry {
  readonly sha: string;
  readonly message: string;
  readonly at: number;
  readonly url: string;
}

export interface GitHubRepoDayActivity {
  readonly repo: string;
  readonly commits: GitHubCommitEntry[];
}

export interface GitHubPullRequestEntry {
  readonly number: number;
  readonly title: string;
  readonly repo: string;
  readonly at: number;
  readonly url: string;
  readonly merged: boolean;
}

export interface GitHubDay {
  readonly date: string;
  readonly commits: number;
  readonly repos: GitHubRepoDayActivity[];
  readonly pullRequests: GitHubPullRequestEntry[];
}

export interface GitHubRepoMonthActivity {
  readonly repo: string;
  readonly commits: number;
  readonly activeDays: number;
  readonly lastAt: number | null;
}

export interface GitHubMonthTotals {
  readonly commits: number;
  readonly activeDays: number;
  readonly repos: number;
  readonly pullRequests: number;
}

export interface GitHubMonthSnapshot {
  readonly month: string;
  readonly login: string;
  readonly state: "ok" | "setup";
  readonly detail: string;
  readonly fetchedAt: number;
  readonly days: GitHubDay[];
  readonly repos: GitHubRepoMonthActivity[];
  readonly totals: GitHubMonthTotals;
  readonly setup?: {
    readonly reason: "missing-cli" | "needs-auth";
    readonly command: string;
    readonly helpUrl: string;
  };
}

export type SystemToolId = "github" | "git" | Provider;

export interface SystemCheck {
  readonly id: SystemToolId;
  readonly label: string;
  readonly command: string;
  readonly state: "ready" | "action" | "missing";
  readonly version: string | null;
  readonly detail: string;
  readonly helpUrl: string;
}

export interface SystemCheckSnapshot {
  readonly checkedAt: number;
  readonly checks: SystemCheck[];
}

export interface AzulCodeBridge {
  resources: () => Promise<import("./diagnostics").ResourceSnapshot>;
  /** `since` restricts All history to an exact start, for matching contribution periods. */
  scan: (range: RangeKey, refresh?: boolean, since?: number) => Promise<StatsSnapshot>;
  /** Every recorded day, whatever range is selected. */
  dailyCosts: () => Promise<DailyCost[]>;
  onStatsChanged: (listener: () => void) => () => void;
  onSettingsChanged: (listener: (settings: Settings) => void) => () => void;
  menuBar: {
    get: () => Promise<MenuBarState>;
    refresh: () => Promise<MenuBarState>;
    onChange: (listener: (state: MenuBarState) => void) => () => void;
    openDashboard: (settings?: boolean) => Promise<void>;
    hide: () => Promise<void>;
    quit: () => Promise<void>;
    /** Natural content height in CSS pixels. Main clamps it to the room below the tray. */
    setHeight: (height: number) => void;
  };
  onOpenSettings: (listener: () => void) => () => void;
  subscriptions: () => Promise<SubscriptionUsage[]>;
  setupClaudeStatusLine: () => Promise<SubscriptionUsage>;
  systemChecks: () => Promise<SystemCheckSnapshot>;
  github: (month: string, refresh?: boolean) => Promise<GitHubMonthSnapshot>;
  /** GitHub owner/name of each workspace's git origin, or null. */
  githubRemotes: (paths: string[]) => Promise<Record<string, string | null>>;
  openPath: (path: string) => Promise<void>;
  openUrl: (url: string) => Promise<void>;
  pricingStatus: () => Promise<PricingStatus>;
  settings: {
    get: () => Promise<Settings>;
    set: (patch: Partial<Settings>) => Promise<Settings>;
  };
  /**
   * Resolved synchronously from process.argv, so theme, sidebar, and selected
   * range are known before the first paint. With a custom accent the
   * derived CSS variables come along so the first frame is already tinted.
   */
  initial: {
    range?: RangeKey;
    accent?: import("./settings").AccentColor;
    customAccent?: string;
    roles?: import("./settings").CustomAccentVars | null;
    theme: ThemePreference;
    resolved: ResolvedTheme;
    sidebarCollapsed: boolean;
  };
  platform: string;
}

/** Where model prices currently come from, for the settings sheet. */
export interface PricingStatus {
  readonly source: "models.dev" | "bundled";
  readonly enabled: boolean;
  /** Last successful check against models.dev, epoch ms. */
  readonly checkedAt: number | null;
  /** Models priced from models.dev rather than the bundled table. */
  readonly models: number;
  /** The last check failed for this reason; the previous prices stay in use. */
  readonly error: string | null;
  /** The last check failed because models.dev could not be reached at all. */
  readonly offline: boolean;
}
