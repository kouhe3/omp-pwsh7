import { expect, test } from "bun:test";
import {
  busyInstanceText,
  formatInstanceReport,
  formatInstancesReport,
  holderFor,
  missingInstanceText,
  runInstanceVerb,
  type InstanceSource,
} from "./instances";
import type { PwshJob } from "./job";
import type { PwshInstanceSnapshot } from "./session";

const now = 100_000;

function instance(
  overrides: Partial<PwshInstanceSnapshot> = {},
): PwshInstanceSnapshot {
  return {
    name: "build",
    key: "instance:build",
    cwd: "C:/work",
    pid: 42,
    state: "idle",
    dead: false,
    createdAt: now - 60_000,
    lastUsedAt: now - 5_000,
    ...overrides,
  };
}

function runningJob(overrides: Partial<PwshJob> = {}): PwshJob {
  return {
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
    ...overrides,
  };
}

/** A pool-shaped source that records the verbs it was asked to perform. */
function source(instances: PwshInstanceSnapshot[]) {
  const entries = new Map(instances.map((item) => [item.name, item]));
  const calls: string[] = [];
  const restarted: Array<[string, string]> = [];
  const value: InstanceSource = {
    instance: (name) => entries.get(name),
    listInstances: () => [...entries.values()],
    killInstance: (name) => {
      calls.push(`kill:${name}`);
      const found = entries.get(name);
      entries.delete(name);
      return found;
    },
    restartInstance: async (name, cwd) => {
      calls.push(`restart:${name}`);
      restarted.push([name, cwd]);
      const previousPid = entries.get(name)?.pid;
      return { session: { pid: 77 }, previousPid, created: false };
    },
  };
  return { value, calls, restarted };
}

const runtime = (jobs: readonly PwshJob[] = []) => ({
  listJobs: () => [...jobs],
});

test("the roster reports state, holder, and pid", () => {
  const running = instance({ state: "running" });
  const list = formatInstancesReport([running], [runningJob()], now);
  expect(list).toContain("Named pwsh instances (1/8)");
  expect(list).toContain("build — running (job pwsh_1), pid 42, C:/work");
  expect(list).toContain("last used 5s ago");

  const info = formatInstanceReport(running, runningJob(), now);
  expect(info).toContain("Instance 'build'");
  expect(info).toContain("state: running (job pwsh_1)");
  expect(info).toContain("created: 1m ago");

  expect(formatInstancesReport([])).toContain("No named pwsh instances");
});

test("a holder is the running job on the instance, never a settled one", () => {
  const settled = runningJob({ id: "pwsh_old", status: "completed" });
  expect(holderFor(runtime([settled]), "instance:build")).toBeUndefined();
  expect(holderFor(runtime([]), "instance:build")).toBeUndefined();
  expect(holderFor(undefined, "instance:build")).toBeUndefined();

  const live = runningJob();
  expect(holderFor(runtime([settled, live]), "instance:build")?.id).toBe(
    "pwsh_1",
  );
});

test("list renders the roster through the verb interface", async () => {
  const result = await runInstanceVerb(source([]).value, runtime(), {
    kind: "list",
  });
  expect(result.text).toContain("No named pwsh instances");
  expect(result.isError).toBeUndefined();
});

test("a missing instance is one wording, whatever the verb", async () => {
  const { value } = source([]);
  for (const verb of ["info", "kill", "restart"] as const) {
    const result = await runInstanceVerb(value, runtime(), {
      kind: verb,
      name: "ghost",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(missingInstanceText("ghost"));
  }
});

test("info carries the pid and the holder into the report", async () => {
  const { value } = source([instance({ state: "running" })]);
  const result = await runInstanceVerb(value, runtime([runningJob()]), {
    kind: "info",
    name: "build",
  });
  expect(result.isError).toBeUndefined();
  expect(result.pid).toBe(42);
  expect(result.text).toContain("state: running (job pwsh_1)");
});

test("kill frees an idle name and reports the released pid", async () => {
  const { value, calls } = source([instance()]);
  const result = await runInstanceVerb(value, runtime(), {
    kind: "kill",
    name: "build",
  });
  expect(result.isError).toBeUndefined();
  expect(result.pid).toBe(42);
  expect(result.text).toContain("Killed instance 'build' (pid 42)");
  expect(calls).toEqual(["kill:build"]);
});

test("kill and restart refuse a busy instance without touching it", async () => {
  const { value, calls } = source([instance({ state: "running" })]);
  for (const verb of ["kill", "restart"] as const) {
    const result = await runInstanceVerb(value, runtime([runningJob()]), {
      kind: verb,
      name: "build",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(busyInstanceText("build", runningJob()));
  }
  expect(calls).toEqual([]);
});

test("restart resets the instance in place and reports the pid transition", async () => {
  const { value, calls, restarted } = source([instance()]);
  const result = await runInstanceVerb(value, runtime(), {
    kind: "restart",
    name: "build",
  });
  expect(result.isError).toBeUndefined();
  expect(result.pid).toBe(77);
  expect(result.text).toContain("Restarted instance 'build' (pid 42 → 77)");
  expect(result.text).toContain(
    "State (variables, modules, location) was reset",
  );
  expect(calls).toEqual(["restart:build"]);
  // A restart stays where the name was created.
  expect(restarted).toEqual([["build", "C:/work"]]);
});