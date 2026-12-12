import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createJobsSurface } from "./jobs-surface";
import type { PwshJob, PwshJobsRuntime } from "./job";
import type { PwshSessionPool } from "./session";

interface Recorder {
  statuses: Array<[key: string, text: string | undefined]>;
  notices: string[];
}

function ctx(hasUI = true): { context: ExtensionContext; ui: Recorder } {
  const ui: Recorder = { statuses: [], notices: [] };
  return {
    ui,
    context: {
      hasUI,
      ui: {
        setStatus(key: string, text: string | undefined) {
          ui.statuses.push([key, text]);
        },
        notify(text: string) {
          ui.notices.push(text);
        },
      },
    } as unknown as ExtensionContext,
  };
}

function runningJob(): PwshJob {
  return {
    id: "pwsh_1",
    command: "Start-Sleep 30",
    sessionKey: "async:pwsh_1",
    ephemeral: true,
    cwd: "C:/work",
    startTime: Date.now(),
    timeoutSec: 0,
    status: "running",
    output: "",
    abortController: new AbortController(),
    settled: Promise.resolve(undefined as never),
  };
}

/** Minimal host + runtime + pool; the surface only touches these members. */
function makeSurface(options: { withHost?: boolean } = {}) {
  const starts: Array<(event: unknown, ctx: unknown) => void> = [];
  const ends: Array<(event: unknown, ctx: unknown) => void> = [];
  let command:
    | {
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: unknown) => Promise<void>;
      }
    | undefined;
  let changed: (() => void) | undefined;
  const jobs: PwshJob[] = [runningJob()];
  const runtime = {
    resultDelivery: "self",
    setJobsChangedListener(listener: (() => void) | undefined) {
      changed = listener;
    },
    listJobs: () => jobs,
    getJob: (id: string) => jobs.find((job) => job.id === id),
    killJob: () => undefined,
    pidsFor: () => [] as number[],
    startJob: () => undefined,
    adoptJob: () => undefined,
    waitJob: async () => undefined,
    disposeAll: () => {},
  } as unknown as PwshJobsRuntime;
  const pool = {
    listInstances: () => [],
    instance: () => undefined,
  } as unknown as PwshSessionPool;
  const pi = {
    ...(options.withHost === false
      ? {}
      : {
          on(
            event: string,
            handler: (event: unknown, ctx: unknown) => void,
          ) {
            if (event === "tool_execution_start") starts.push(handler);
            else ends.push(handler);
          },
          registerCommand(
            _name: string,
            options: {
              getArgumentCompletions?: (prefix: string) => unknown;
              handler: (args: string, ctx: unknown) => Promise<void>;
            },
          ) {
            command = options;
          },
        }),
  } as unknown as ExtensionAPI;

  const surface = createJobsSurface({
    pi,
    pool,
    getRuntime: () => runtime,
    setChangedListener: (listener) => {
      changed = listener;
    },
    onCallStart: () => {},
  });
  surface.install();

  return {
    surface,
    command,
    jobs,
    fireStart: (event: unknown, context: unknown) => {
      for (const handler of starts) handler(event, context);
    },
    fireEnd: (event: unknown, context: unknown) => {
      for (const handler of ends) handler(event, context);
    },
    notifyChanged: () => changed?.(),
  };
}

test("install wires the command and both tool events", () => {
  const { command, fireStart, fireEnd } = makeSurface();
  expect(command).toBeDefined();
  // The handlers are only registered, not called, by install.
  fireStart({ toolName: "pwsh" }, ctx().context);
  fireEnd({ toolName: "pwsh" }, ctx().context);
});

test("a schema-only host gets no wiring and no crash", () => {
  expect(() => makeSurface({ withHost: false })).not.toThrow();
});

test("the footer counts running jobs on the owning UI context", () => {
  const { fireStart, notifyChanged, jobs } = makeSurface();
  const parent = ctx();
  fireStart({ toolName: "pwsh" }, parent.context);
  expect(parent.ui.statuses.at(-1)).toEqual(["pwsh-jobs", "pwsh 1 running"]);

  // A subagent context cannot take the slot; the parent keeps rendering.
  const child = ctx(false);
  fireStart({ toolName: "pwsh" }, child.context);
  expect(child.ui.statuses).toHaveLength(0);
  expect(parent.ui.statuses.at(-1)).toEqual(["pwsh-jobs", "pwsh 1 running"]);

  // A settling job refreshes through the changed listener, with no tool event.
  jobs.length = 0;
  notifyChanged();
  expect(parent.ui.statuses.at(-1)).toEqual(["pwsh-jobs", undefined]);
});

test("/pwsh lists jobs and the instance roster through the injected deps", async () => {
  const { command } = makeSurface();
  const { context, ui } = ctx();
  await command!.handler("", context);

  const report = ui.notices.at(-1) ?? "";
  expect(report).toContain("1 running");
  expect(report).toContain("pwsh_1");
  expect(report).toContain("No named pwsh instances");
});

test("/pwsh surfaces usage and settings availability", async () => {
  const { command } = makeSurface();
  const { context, ui } = ctx();

  await command!.handler("help", context);
  expect(ui.notices.at(-1)).toContain("/pwsh jobs kill");

  // No settings scope on this host stub: the write is refused, not faked.
  await command!.handler("background on", context);
  expect(ui.notices.at(-1)).toContain("Settings are unavailable");
});