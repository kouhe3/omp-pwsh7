/**
 * `/pwsh` argument parsing and reporting.
 *
 * The command is the tool's human surface, with the same management semantics
 * the model gets from `action: "instances" / "info" / "kill" / "restart"`: the
 * named-instance registry, the background-job listing, and the auto-background
 * settings. An extension-registered setting cannot appear in the `/settings`
 * panel — that panel builds its rows from the host's own settings modules — so
 * the switch and the threshold are edited here instead, writing the same global
 * config layer the panel writes.
 */
import type { PwshJob } from "./job";
import { MAX_NAMED_INSTANCES, type PwshInstanceSnapshot } from "./session";
import type { AutoBackgroundReport } from "./settings";

export type PwshCommand =
  | { kind: "jobs" }
  | { kind: "killJob"; jobId: string }
  | { kind: "help" }
  | { kind: "instances" }
  | { kind: "info"; name: string }
  | { kind: "killInstance"; name: string }
  | { kind: "restartInstance"; name: string }
  | { kind: "showBackground" }
  | { kind: "setBackground"; enabled: boolean }
  | { kind: "showThreshold" }
  | { kind: "setThreshold"; thresholdMs: number }
  | { kind: "resetThreshold" }
  | { kind: "needsName"; action: string }
  | { kind: "needsJobId"; action: string }
  | { kind: "unknown"; token: string };

export const PWSH_COMMAND_USAGE = [
  "/pwsh — list background jobs and named instances",
  "/pwsh jobs kill <id> — stop a background job",
  "/pwsh instances — list named pwsh instances (state, pid, cwd, holder)",
  "/pwsh info <name> — show one instance",
  "/pwsh kill <name> — kill an idle instance (refuses while a command runs)",
  "/pwsh restart <name> — restart an idle instance",
  "/pwsh background — show the auto-background policy",
  "/pwsh background on|off — set it; persisted to the global config",
  "/pwsh threshold — show the auto-background threshold",
  "/pwsh threshold 30s|30000|default — set it, or drop the key so the default applies",
].join("\n");

/** Spellings accepted for the auto-background switch, normalized to its value. */
const BACKGROUND_VALUES: Record<string, boolean> = {
  on: true,
  true: true,
  "1": true,
  yes: true,
  off: false,
  false: false,
  "0": false,
  no: false,
};

/** Values that remove a numeric key instead of setting it. */
const RESET_VALUES = new Set(["default", "reset", "unset", "none", "clear"]);

/**
 * Parse the command line. Anything unrecognized comes back as `unknown` so the
 * handler can show the usage instead of guessing at an intent (`/pwsh` with no
 * arguments keeps meaning "list jobs").
 */
export function parsePwshCommand(args: string): PwshCommand {
  const trimmed = args.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const head = tokens[0]?.toLowerCase();
  if (!head || head === "jobs" || head === "list") {
    if (head && tokens[1]?.toLowerCase() === "kill") {
      const jobId = tokens[2];
      return jobId
        ? { kind: "killJob", jobId }
        : { kind: "needsJobId", action: "jobs kill" };
    }
    return { kind: "jobs" };
  }
  if (head === "help" || head === "-h" || head === "--help" || head === "?") {
    return { kind: "help" };
  }
  if (head === "instances" || head === "ps") return { kind: "instances" };
  if (head === "info" || head === "kill" || head === "stop" || head === "restart") {
    // The name runs to the end of the line: instance names may contain spaces,
    // which whitespace tokenization would otherwise truncate.
    const name = trimmed.slice(head.length).trim();
    if (!name) return { kind: "needsName", action: head };
    if (head === "info") return { kind: "info", name };
    return head === "restart"
      ? { kind: "restartInstance", name }
      : { kind: "killInstance", name };
  }
  const value = tokens[1]?.toLowerCase();
  if (head === "background") {
    if (value === undefined) return { kind: "showBackground" };
    const enabled = BACKGROUND_VALUES[value];
    return enabled === undefined
      ? { kind: "unknown", token: tokens[1] ?? "" }
      : { kind: "setBackground", enabled };
  }
  if (head === "threshold") {
    if (value === undefined) return { kind: "showThreshold" };
    if (RESET_VALUES.has(value)) return { kind: "resetThreshold" };
    const thresholdMs = parseDurationMs(value);
    return thresholdMs === undefined
      ? { kind: "unknown", token: tokens[1] ?? "" }
      : { kind: "setThreshold", thresholdMs };
  }
  return { kind: "unknown", token: tokens[0] ?? "" };
}

/** `30`/`30000` = milliseconds, `30s`/`500ms` = suffixed; negative/NaN = invalid. */
function parseDurationMs(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(value);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;
  const unit = match[2] ?? "ms";
  const scale = unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  return Math.max(0, Math.floor(amount * scale));
}

/** Whole seconds when the value divides evenly, else milliseconds. */
export function formatDurationMs(ms: number): string {
  if (ms === 0) return "0s (background immediately)";
  return ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;
}

/** Relative age for instance listings: `5s ago`, `2m ago`, `3.5h ago`. */
function formatAgo(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${(min / 60).toFixed(1)}h ago`;
}

/** How auto-backgrounding behaves, and where the setting came from. */
export function formatBackgroundReport(report: AutoBackgroundReport): string {
  const source = report.provenance ? `\nsource: ${report.provenance}` : "";
  return `${report.settings.enabled ? BACKGROUND_ON_TEXT : BACKGROUND_OFF_TEXT}${source}`;
}

/** Auto-background threshold, in the unit the config key uses. */
export function formatThresholdReport(report: AutoBackgroundReport): string {
  const source = report.provenance ? `\nsource: ${report.provenance}` : "";
  const effect = report.settings.enabled
    ? "A foreground command still running after it moves to a background job and the call becomes steerable."
    : "Auto-backgrounding is off (/pwsh background on enables it).";
  return `pwsh auto-background threshold: ${formatDurationMs(report.settings.thresholdMs)}\n${effect}${source}`;
}

/** The named-instance roster, shared by the model's `action: "instances"` and `/pwsh instances`. */
export function formatInstancesReport(
  instances: readonly PwshInstanceSnapshot[],
  jobs: readonly PwshJob[] = [],
  now = Date.now(),
): string {
  if (instances.length === 0) {
    return 'No named pwsh instances. Pass instance: "<name>" on a call to create one; unnamed calls are one-shot.';
  }
  const lines = [
    `Named pwsh instances (${instances.length}/${MAX_NAMED_INSTANCES}):`,
  ];
  for (const instance of instances) {
    const holder = jobs.find(
      (job) => job.status === "running" && job.sessionKey === instance.key,
    );
    const state =
      instance.state === "running"
        ? `running (${holder ? `job ${holder.id}` : "foreground call"})`
        : instance.dead
          ? "idle, process dead (rebuilds empty on next use)"
          : "idle";
    const pid = instance.pid == null ? "" : `, pid ${instance.pid}`;
    lines.push(
      `  ${instance.name} — ${state}${pid}, ${instance.cwd}, last used ${formatAgo(now - instance.lastUsedAt)}`,
    );
  }
  return lines.join("\n");
}

/** One instance's detail, for `action: "info"` and `/pwsh info`. */
export function formatInstanceReport(
  instance: PwshInstanceSnapshot,
  job?: PwshJob,
  now = Date.now(),
): string {
  const state =
    instance.state === "running"
      ? `running (${job ? `job ${job.id}` : "foreground call"})`
      : instance.dead
        ? "idle, process dead (rebuilds empty on next use)"
        : "idle";
  return [
    `Instance '${instance.name}'`,
    `  state: ${state}`,
    `  pid: ${instance.pid ?? "none"}`,
    `  cwd: ${instance.cwd}`,
    `  created: ${formatAgo(now - instance.createdAt)}`,
    `  last used: ${formatAgo(now - instance.lastUsedAt)}`,
  ].join("\n");
}

/** Shown when the settings surface is unavailable, instead of a false save. */
export const SETTINGS_UNAVAILABLE_TEXT =
  "Settings are unavailable in this session, so /pwsh cannot change the policy. Set pwsh.autoBackground.enabled / pwsh.autoBackground.thresholdMs in ~/.omp/agent/config.yml (or a project config.yml) instead.";

/** Completions for `/pwsh ` — the surface is discoverable only through the command. */
export function pwshArgumentCompletions(
  prefix: string,
): Array<{ value: string; label: string; description?: string }> {
  const items = [
    { value: "instances", label: "instances", description: "List named instances" },
    {
      value: "jobs kill",
      label: "jobs kill",
      description: "Stop a background job by id",
    },
    { value: "info", label: "info", description: "Show one instance" },
    { value: "kill", label: "kill", description: "Kill an idle instance" },
    {
      value: "restart",
      label: "restart",
      description: "Restart an idle instance",
    },
    {
      value: "background",
      label: "background",
      description: "Show the auto-background policy",
    },
    {
      value: "background on",
      label: "background on",
      description: "Background long calls and make them steerable",
    },
    {
      value: "background off",
      label: "background off",
      description: "Run foreground calls to completion",
    },
    {
      value: "threshold",
      label: "threshold",
      description: "Show the auto-background threshold",
    },
    {
      value: "threshold 30s",
      label: "threshold 30s",
      description: "Background after 30s",
    },
    {
      value: "threshold default",
      label: "threshold default",
      description: "Drop the key; 60s default",
    },
    { value: "help", label: "help", description: "Usage" },
  ];
  const trimmed = prefix.trimStart();
  if (trimmed.length === 0) return items;
  return items.filter((item) => item.value.startsWith(trimmed));
}

const BACKGROUND_ON_TEXT =
  "pwsh auto-background: on — a foreground command still running after the threshold moves to a background job and the call becomes steerable.";
const BACKGROUND_OFF_TEXT =
  "pwsh auto-background: off — foreground commands run to completion and are not steerable.";