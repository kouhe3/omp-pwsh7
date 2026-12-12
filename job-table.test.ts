import { expect, test } from "bun:test";
import {
  JobTable,
  MAX_RETAINED_SETTLED_JOBS,
  type NewJobOptions,
  type PwshJob,
} from "./job";
import type { PwshRunResult } from "./session";

function newJob(overrides: Partial<NewJobOptions> = {}): NewJobOptions {
  return {
    id: "pwsh_1",
    command: "Write-Output hi",
    cwd: "C:/work",
    sessionKey: "async:pwsh_1",
    ephemeral: true,
    startTime: 1_000,
    timeoutSec: 30,
    ...overrides,
  };
}

function completed(output = "hi", exitCode = 0): PwshRunResult {
  return { response: { id: 1, output, exitCode } };
}

test("add creates a running record under its id", () => {
  let changed = 0;
  const table = new JobTable({ onChanged: () => (changed += 1) });
  const job = table.add(newJob());

  expect(job.status).toBe("running");
  expect(job.output).toBe("");
  expect(job.abortController).toBeInstanceOf(AbortController);
  expect(job.settled).toBeInstanceOf(Promise);
  expect(table.get("pwsh_1")).toBe(job);
  expect(table.list()).toEqual([job]);
  expect(table.runningCount()).toBe(1);
  expect(changed).toBe(1);
});

test("settle is the one fold: status, output, exit code, and end time", async () => {
  const settled: PwshJob[] = [];
  const table = new JobTable({ onSettled: (job) => settled.push(job) });
  const job = table.add(newJob());

  table.settle(job, completed("done", 0), false);

  expect(job.status).toBe("completed");
  expect(job.output).toBe("done");
  expect(job.exitCode).toBe(0);
  expect(job.endTime).toBeGreaterThanOrEqual(job.startTime);
  expect(settled).toEqual([job]);
  expect(await job.settled).toBe(job);
});

test("a failed exit code settles as failed; a killed job keeps its status", () => {
  const table = new JobTable();
  const failed = table.add(newJob({ id: "pwsh_failed" }));
  table.settle(failed, completed("boom", 1), false);
  expect(failed.status).toBe("failed");

  const killed = table.add(newJob({ id: "pwsh_killed" }));
  table.kill(killed.id);
  table.fail(killed, new Error("killed mid-flight"));
  expect(killed.status).toBe("killed");
});

test("kill aborts the run and mirrors the cancel through the hook", () => {
  const killed: string[] = [];
  const table = new JobTable({ onKilled: (job) => killed.push(job.id) });
  const job = table.add(newJob());

  expect(table.kill(job.id)).toBe(job);
  expect(job.status).toBe("killed");
  expect(job.abortController.signal.aborted).toBe(true);
  expect(killed).toEqual(["pwsh_1"]);
  expect(job.endTime).toBeDefined();

  // A second kill is a no-op, and an unknown id is not an error.
  expect(table.kill(job.id)).toBe(job);
  expect(table.kill("missing")).toBeUndefined();
  expect(killed).toEqual(["pwsh_1"]);
});

test("wait reports settled, timeout, and aborted", async () => {
  const table = new JobTable();
  const job = table.add(newJob());

  const timedOut = await table.wait(job.id, undefined, 5);
  expect(timedOut?.outcome).toBe("timeout");

  const controller = new AbortController();
  const aborted = table.wait(job.id, controller.signal, 1_000);
  controller.abort();
  expect((await aborted)?.outcome).toBe("aborted");

  const waiting = table.wait(job.id, undefined, 1_000);
  table.settle(job, completed(), false);
  expect((await waiting)?.outcome).toBe("settled");
});

test("a pending wait is visible to the delivery hook", async () => {
  let waiterSeen: boolean | undefined;
  const table = new JobTable({
    onSettled: (job) => {
      waiterSeen = table.hasWaiter(job);
    },
  });
  const job = table.add(newJob());

  const waiting = table.wait(job.id, undefined, 1_000);
  expect(table.hasWaiter(job)).toBe(true);
  table.settle(job, completed(), false);
  // The fold runs before the waiter's continuation, so delivery can see it.
  expect(waiterSeen).toBe(true);
  await waiting;
  expect(table.hasWaiter(job)).toBe(false);
});

test("disposeAll kills running records and forgets every record", () => {
  const killed: string[] = [];
  const table = new JobTable({ onKilled: (job) => killed.push(job.id) });
  const first = table.add(newJob({ id: "pwsh_a" }));
  const second = table.add(newJob({ id: "pwsh_b" }));
  table.settle(second, completed(), false);

  table.disposeAll();

  expect(first.status).toBe("killed");
  expect(first.abortController.signal.aborted).toBe(true);
  // A settled record is not killed again, but it is still forgotten.
  expect(second.status).toBe("completed");
  expect(killed).toEqual(["pwsh_a"]);
  expect(table.list()).toHaveLength(0);
});

test("rekey moves a record under the host id", () => {
  const table = new JobTable();
  const job = table.add(newJob({ id: "pwsh_pending_1" }));

  table.rekey(job, "host-7");

  expect(job.id).toBe("host-7");
  expect(table.get("host-7")).toBe(job);
  expect(table.get("pwsh_pending_1")).toBeUndefined();
  table.rekey(job, "host-7");
  expect(table.list()).toHaveLength(1);
});

test("retention bounds settled records", () => {
  const table = new JobTable();
  for (let index = 0; index < MAX_RETAINED_SETTLED_JOBS + 5; index += 1) {
    const job = table.add(newJob({ id: `pwsh_${index}` }));
    table.settle(job, completed(), false);
  }
  expect(table.list()).toHaveLength(MAX_RETAINED_SETTLED_JOBS);
  // The oldest records are the ones dropped.
  expect(table.get("pwsh_0")).toBeUndefined();
  expect(table.get(`pwsh_${MAX_RETAINED_SETTLED_JOBS + 4}`)).toBeDefined();
});