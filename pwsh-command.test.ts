import { expect, test } from "bun:test";
// Subpath, not the package root: the root pulls in the whole host graph (35s+
// to import), while the registry and settings modules are what these tests need.
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
  PWSH_COMMAND_USAGE,
  formatBackgroundReport,
  formatDurationMs,
  formatInstanceReport,
  formatInstancesReport,
  formatThresholdReport,
  parsePwshCommand,
  pwshArgumentCompletions,
} from "./command";
import type { PwshJob } from "./job";
import {
  AUTO_BACKGROUND_ENABLED_ID,
  AUTO_BACKGROUND_THRESHOLD_ID,
  describeAutoBackground,
  readAutoBackgroundSettings,
  setAutoBackgroundEnabled,
  setAutoBackgroundThresholdMs,
} from "./settings";

test("no arguments still means the jobs listing", () => {
  expect(parsePwshCommand("")).toEqual({ kind: "jobs" });
  expect(parsePwshCommand("   ")).toEqual({ kind: "jobs" });
  expect(parsePwshCommand("jobs")).toEqual({ kind: "jobs" });
  expect(parsePwshCommand("LIST")).toEqual({ kind: "jobs" });
});

test("the background switch accepts its aliases", () => {
  expect(parsePwshCommand("background")).toEqual({ kind: "showBackground" });
  for (const on of ["on", "true", "1", "yes", "ON"]) {
    expect(parsePwshCommand(`background ${on}`)).toEqual({
      kind: "setBackground",
      enabled: true,
    });
  }
  for (const off of ["off", "false", "0", "no"]) {
    expect(parsePwshCommand(`background ${off}`)).toEqual({
      kind: "setBackground",
      enabled: false,
    });
  }
});

test("instance verbs take the name to the end of the line", () => {
  expect(parsePwshCommand("instances")).toEqual({ kind: "instances" });
  expect(parsePwshCommand("ps")).toEqual({ kind: "instances" });
  expect(parsePwshCommand("info build")).toEqual({ kind: "info", name: "build" });
  expect(parsePwshCommand("kill build")).toEqual({
    kind: "killInstance",
    name: "build",
  });
  expect(parsePwshCommand("stop build")).toEqual({
    kind: "killInstance",
    name: "build",
  });
  expect(parsePwshCommand("restart build")).toEqual({
    kind: "restartInstance",
    name: "build",
  });
  // Names may contain spaces; only the verb is tokenized.
  expect(parsePwshCommand("restart my build")).toEqual({
    kind: "restartInstance",
    name: "my build",
  });
  for (const action of ["info", "kill", "restart"]) {
    expect(parsePwshCommand(action)).toEqual({ kind: "needsName", action });
  }
});

test("jobs kill takes a job id", () => {
  expect(parsePwshCommand("jobs kill pwsh_1")).toEqual({
    kind: "killJob",
    jobId: "pwsh_1",
  });
  expect(parsePwshCommand("jobs kill")).toEqual({
    kind: "needsJobId",
    action: "jobs kill",
  });
});

test("the threshold accepts bare milliseconds, suffixes, and resets", () => {
  expect(parsePwshCommand("threshold")).toEqual({ kind: "showThreshold" });
  expect(parsePwshCommand("threshold 30000")).toEqual({
    kind: "setThreshold",
    thresholdMs: 30_000,
  });
  expect(parsePwshCommand("threshold 30s")).toEqual({
    kind: "setThreshold",
    thresholdMs: 30_000,
  });
  expect(parsePwshCommand("threshold 500ms")).toEqual({
    kind: "setThreshold",
    thresholdMs: 500,
  });
  expect(parsePwshCommand("threshold 2m")).toEqual({
    kind: "setThreshold",
    thresholdMs: 120_000,
  });
  // 0 is the documented "background immediately", not a reset.
  expect(parsePwshCommand("threshold 0")).toEqual({
    kind: "setThreshold",
    thresholdMs: 0,
  });
  for (const reset of ["default", "reset", "unset"]) {
    expect(parsePwshCommand(`threshold ${reset}`)).toEqual({
      kind: "resetThreshold",
    });
  }
});

test("unrecognized input is reported instead of guessed at", () => {
  expect(parsePwshCommand("wat")).toEqual({ kind: "unknown", token: "wat" });
  expect(parsePwshCommand("background maybe")).toEqual({
    kind: "unknown",
    token: "maybe",
  });
  expect(parsePwshCommand("threshold soon")).toEqual({
    kind: "unknown",
    token: "soon",
  });
  expect(parsePwshCommand("threshold -5")).toEqual({
    kind: "unknown",
    token: "-5",
  });
});

test("help is reachable through the usual spellings", () => {
  for (const help of ["help", "?", "-h", "--help"]) {
    expect(parsePwshCommand(help)).toEqual({ kind: "help" });
  }
  expect(PWSH_COMMAND_USAGE).toContain("/pwsh background on|off");
  expect(PWSH_COMMAND_USAGE).toContain("/pwsh instances");
  expect(PWSH_COMMAND_USAGE).toContain("/pwsh restart <name>");
  expect(PWSH_COMMAND_USAGE).toContain("/pwsh jobs kill <id>");
});

test("durations render in the unit a reader expects", () => {
  expect(formatDurationMs(0)).toBe("0s (background immediately)");
  expect(formatDurationMs(60_000)).toBe("60s");
  expect(formatDurationMs(1_500)).toBe("1500ms");
});

test("reports name the background policy, the threshold, and the layer", () => {
  const on = formatBackgroundReport({
    settings: { enabled: true, thresholdMs: 60_000 },
    provenance: "default",
  });
  expect(on).toContain("auto-background: on");
  expect(on).toContain("steerable");
  expect(on).toContain("source: default");

  const off = formatBackgroundReport({
    settings: { enabled: false, thresholdMs: 60_000 },
    provenance: "project",
  });
  expect(off).toContain("auto-background: off");
  expect(off).toContain("source: project");

  const threshold = formatThresholdReport({
    settings: { enabled: true, thresholdMs: 30_000 },
  });
  expect(threshold).toContain("30s");

  // A threshold nobody can reach is worth saying out loud.
  const dormant = formatThresholdReport({
    settings: { enabled: false, thresholdMs: 30_000 },
    provenance: "global",
  });
  expect(dormant).toContain("Auto-backgrounding is off");
  expect(dormant).toContain("source: global");
});

test("the instance roster reports state, holder, and pid", () => {
  expect(formatInstancesReport([])).toContain("No named pwsh instances");
  const now = 100_000;
  const instance = {
    name: "build",
    key: "instance:build",
    cwd: "C:/work",
    pid: 42,
    state: "running" as const,
    dead: false,
    createdAt: now - 60_000,
    lastUsedAt: now - 5_000,
  };
  const job = {
    id: "pwsh_1",
    command: "dotnet build",
    sessionKey: "instance:build",
    instance: "build",
    ephemeral: false,
    cwd: "C:/work",
    startTime: now,
    timeoutSec: 300,
    status: "running",
    output: "",
    abortController: new AbortController(),
    settled: Promise.resolve(undefined as never),
  } satisfies PwshJob;

  const list = formatInstancesReport([instance], [job], now);
  expect(list).toContain("Named pwsh instances (1/8)");
  expect(list).toContain("build — running (job pwsh_1), pid 42, C:/work");
  expect(list).toContain("last used 5s ago");

  const info = formatInstanceReport(instance, job, now);
  expect(info).toContain("Instance 'build'");
  expect(info).toContain("state: running (job pwsh_1)");
  expect(info).toContain("created: 1m ago");
});

test("completions cover the whole surface", () => {
  const values = pwshArgumentCompletions("").map((item) => item.value);
  expect(values).toContain("instances");
  expect(values).toContain("kill");
  expect(values).toContain("jobs kill");
  expect(values).toContain("background off");
  expect(values).toContain("threshold 30s");
  expect(pwshArgumentCompletions("background ").map((item) => item.value)).toEqual([
    "background on",
    "background off",
  ]);
  expect(pwshArgumentCompletions("nope")).toEqual([]);
});

test("a missing scope reports the documented defaults", () => {
  expect(readAutoBackgroundSettings(undefined)).toEqual({
    enabled: true,
    thresholdMs: 60_000,
  });
  expect(describeAutoBackground(undefined).provenance).toBeUndefined();
});

test("the writers persist to the global layer and read back through it", () => {
  // An isolated store: writes land in its global layer with no file behind it.
  const scope = Settings.isolated();
  expect(readAutoBackgroundSettings(scope)).toEqual({
    enabled: true,
    thresholdMs: 60_000,
  });

  expect(setAutoBackgroundEnabled(scope, false)).toBe(true);
  expect(readAutoBackgroundSettings(scope)).toEqual({
    enabled: false,
    thresholdMs: 60_000,
  });
  expect(describeAutoBackground(scope).provenance).toBe("global");
  expect(
    scope.getGlobalSettings()[AUTO_BACKGROUND_ENABLED_ID.split(".")[0]],
  ).toEqual({
    autoBackground: { enabled: false },
  });

  expect(setAutoBackgroundThresholdMs(scope, 30_000)).toBe(true);
  expect(readAutoBackgroundSettings(scope).thresholdMs).toBe(30_000);

  // `undefined` drops the key again, so the declared default applies.
  expect(setAutoBackgroundThresholdMs(scope, undefined)).toBe(true);
  expect(readAutoBackgroundSettings(scope).thresholdMs).toBe(60_000);
  expect(
    scope.getGlobalSettings()[AUTO_BACKGROUND_THRESHOLD_ID.split(".")[0]],
  ).toEqual({ autoBackground: { enabled: false } });
});
