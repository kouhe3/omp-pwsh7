import { expect, setDefaultTimeout, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  definePwshTool,
  runPwsh,
} from "./pwsh-tool";
import { getJobsRuntime, resetJobsRuntime } from "./jobs-runtime";
import {
  MAX_RUNNING_JOBS,
  MAX_RETAINED_SETTLED_JOBS,
  PwshJobManager,
  appendPwshJobOutput,
  jobLabel,
  jobsReport,
  type PwshJob,
} from "./job";
import { PwshSessionPool, type PwshRunResult } from "./session";

// Real background jobs spawn real sessions; bun's 5s default is a machine-speed
// budget, not an assertion.
setDefaultTimeout(30_000);

// Mock schema builder similar to zod
const schema = () => {
  const self: Record<string, unknown> = {
    describe() {
      return self;
    },
    optional() {
      return self;
    },
  };
  return self;
};

const zStub = {
  string: schema,
  number: schema,
  enum: schema,
  object: (shape: Record<string, unknown>) => ({ ...schema(), shape }),
  record: schema,
  boolean: schema,
};

/** The unicode symbol preset's keys the card reads (`theme/symbols.ts`). */
const SYMBOLS: Record<string, string> = {
  "status.success": "✔",
  "status.error": "✘",
  "status.warning": "⚠",
  "status.running": "⟳",
  "status.aborted": "⏹",
  "status.pending": "⏳",
  "sep.dot": " · ",
  "lang.shell": "💻",
};

const theme = {
  fg: (_color: string, text: string) => `\x1b[38;5;244m${text}\x1b[0m`,
  symbols: {
    symbol: (key: string) => SYMBOLS[key] ?? "",
    langIcon: (lang: string | undefined) => (lang === "powershell" ? "💻" : ""),
  },
};

type SentMessage = { message: unknown; options: unknown };

/** Every footer/notification call the tool made through its UI context. */
interface UiRecorder {
  statuses: Array<[key: string, text: string | undefined]>;
  notices: string[];
}

/**
 * The tool bound to a host stub that records every `sendMessage` aside. Tests
 * assert both directions: the completion notice that fires on its own, and the
 * suppression a blocked `wait` imposes. `startJob` runs a real background job
 * and returns its id plus the start result.
 */
function makeTool() {
  const sentMessages: SentMessage[] = [];
  const starts: Array<(event: unknown, ctx: unknown) => void> = [];
  const commands = new Map<
    string,
    { handler: (args: string, ctx: unknown) => Promise<void> }
  >();
  const ui: UiRecorder = { statuses: [], notices: [] };
  // One context object, like the host's session-scoped UI context. `hasUI` is
  // what the extension checks before letting a context own the footer slot.
  const ctx = {
    hasUI: true,
    ui: {
      setStatus(key: string, text: string | undefined) {
        ui.statuses.push([key, text]);
      },
      notify(message: string) {
        ui.notices.push(message);
      },
    },
  };
  const pi = {
    zod: zStub,
    sendMessage(message: unknown, options: unknown) {
      sentMessages.push({ message, options });
    },
    on(event: string, handler: (event: unknown, ctx: unknown) => void) {
      if (event === "tool_execution_start") starts.push(handler);
    },
    registerCommand(
      name: string,
      options: { handler: (args: string, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, options);
    },
  } as unknown as ExtensionAPI;
  const tool = definePwshTool(pi);
  const startJob = async (
    callId: string,
    params: { command: string; i?: string; timeout?: number },
  ) => {
    const res = await tool.execute(
      callId,
      { ...params, async: true },
      undefined,
      undefined,
    );
    const jobId = res.details.jobId ?? "";
    expect(jobId).not.toBe("");
    return { jobId, res };
  };
  /**
   * Replay `tool_execution_start` for pwsh, as the host loop emits it. `from`
   * overrides the context (a subagent session reports `hasUI: false`).
   */
  const fireStart = (
    event: {
      toolCallId: string;
      args: unknown;
      intent?: string;
    },
    from: unknown = ctx,
  ) => {
    for (const handler of starts) {
      handler({ toolName: "pwsh", ...event }, from);
    }
  };
  return { tool, sentMessages, startJob, fireStart, commands, ctx, ui };
}

/** Text body of a recorded aside, or "" when it is not a text message. */
function messageText(sent: SentMessage | undefined): string {
  const message = sent?.message;
  if (
    message &&
    typeof message === "object" &&
    "content" in message &&
    typeof message.content === "string"
  ) {
    return message.content;
  }
  return "";
}

test("schema accepts async, jobId, and action parameters", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const shape = (
    tool.parameters as unknown as { shape: Record<string, unknown> }
  ).shape;

  expect(shape).toBeDefined();
  expect(shape.async).toBeDefined();
  expect(shape.jobId).toBeDefined();
  expect(shape.action).toBeDefined();
  expect(shape.restart).toBeDefined();
});

test("rejects restart combined with job parameters", async () => {
  const { tool } = makeTool();

  const withAsync = await tool.execute(
    "call_restart_async",
    { command: "Write-Output 'x'", restart: true, async: true },
    undefined,
    undefined,
  );
  expect(withAsync.isError).toBe(true);
  expect(withAsync.content[0]?.text).toContain("cannot be combined");

  const withJobId = await tool.execute(
    "call_restart_job",
    { restart: true, jobId: "job_1", action: "kill" },
    undefined,
    undefined,
  );
  expect(withJobId.isError).toBe(true);
  expect(withJobId.content[0]?.text).toContain("cannot be combined");
});

test("starts an async job immediately without blocking and delivers result via sendMessage", async () => {
  const { sentMessages, startJob } = makeTool();

  // Execute with async: true
  const { jobId, res } = await startJob("call_async_1", {
    command: "Write-Output 'async finished'",
    i: "Testing async execution",
  });

  // Tool execution returns immediately with running state
  expect(res.content[0]?.text).toContain("Backgrounded as job");
  const details = res.details;
  expect(details.state).toBe("running");

  // Await deterministic job settlement promise without using real wall-clock sleeps
  const job = getJobsRuntime().getJob(jobId);
  expect(job).toBeDefined();
  await job?.settled;

  expect(sentMessages.length).toBe(1);
  const delivery = sentMessages[0]!;
  const rawMsg = delivery.message;
  expect(rawMsg).toBeDefined();
  if (
    rawMsg &&
    typeof rawMsg === "object" &&
    "customType" in rawMsg &&
    "details" in rawMsg
  ) {
    const msg = rawMsg as {
      customType: string;
      content: string;
      display?: boolean;
      details: { jobId: string; type: string; label?: string };
    };
    expect(msg.customType).toBe("async-result");
    // The host paints an `async-result` message only when `display` is set
    // (`ui-helpers.ts`: `if (message.display)`), so a delivery without it
    // reached the model but left the transcript empty.
    expect(msg.display).toBe(true);
    expect(msg.content).toContain("async finished");
    expect(msg.details.jobId).toBe(jobId);
    expect(msg.details.type).toBe("pwsh");
    expect(msg.details.label).toBe("Testing async execution");
  }
  expect(job?.intent).toBe("Testing async execution");
  expect(job?.timeoutSec).toBe(300);
  expect(delivery.options).toEqual({ deliverAs: "aside", triggerTurn: true });
});

test("can inspect status and kill a running async job", async () => {
  const { tool, startJob } = makeTool();

  // Start a long-running job
  const { jobId, res } = await startJob("call_async_long", {
    command: "Start-Sleep -Seconds 10; Write-Output 'done'",
  });

  // Inspect status
  const statusRes = await tool.execute(
    "call_status",
    {
      jobId,
      action: "status",
    },
    undefined,
    undefined,
  );

  expect(statusRes.content[0]?.text).toContain(jobId);
  expect(statusRes.details.state).toBe("running");

  // Kill the job
  const killRes = await tool.execute(
    "call_kill",
    {
      jobId,
      action: "kill",
    },
    undefined,
    undefined,
  );

  expect(killRes.content[0]?.text).toContain("killed");
  expect(killRes.details.state).toBe("killed");

  // Verify ergonomic card rendering for running async job (Case 1: No body, direct status bottom)
  const runningRows = tool
    .renderResult({ details: res.details }, { expanded: false }, theme, {
      command: "Start-Sleep -Seconds 10; Write-Output 'done'",
      async: true,
      jobId,
    })
    .render(80);
  const runningCard = runningRows.join("\n");

  expect(runningCard).toContain("running");
  expect(runningCard).toContain(jobId);
  // Rules only: the host band is the card's frame, so no corners or bars.
  expect(runningCard).not.toMatch(/[╭╮╰╯│├┤]/);
  // The labelled status rule closes the card.
  expect(runningRows[runningRows.length - 1]).toContain("running");

  // Verify ergonomic card rendering for killed job (Case 1 with fallback title and command context)
  const killedRows = tool
    .renderResult({ details: killRes.details }, { expanded: false }, theme, {
      jobId,
      action: "kill",
    })
    .render(80);
  const killedCard = killedRows.join("\n");

  expect(killedCard).toContain("killed");
  expect(killedCard).toContain(jobId);
  // Ergonomic check: Header intelligently reflects the action instead of generic "PowerShell 7"
  expect(killedCard).toContain(`Kill job ${jobId}`);
  // Ergonomic check: Displays the cancelled command from details even though args.command was empty
  expect(killedCard).toContain("Start-Sleep");
  // Ergonomic check: the status row closes the card
  expect(killedRows[killedRows.length - 1]).toContain("killed");

  // No row may be wider than the width the host handed the renderer.
  const widths = killedRows.map((r) =>
    Bun.stringWidth(r, { countAnsiEscapeCodes: false }),
  );
  expect(Math.max(...widths)).toBeLessThanOrEqual(80);
});

test("handles command interruption by message gracefully", async () => {
  // Auto-backgrounding off: a steering interrupt is a plain cancellation. With
  // it on, the same interrupt detaches the command instead (see
  // `pwsh-autobg.test.ts`).
  const pool = new PwshSessionPool();
  const controller = new AbortController();

  // Start command and abort with message-interrupt reason
  const runPromise = runPwsh(
    {
      command:
        "Write-Output 'pre-interrupt'; Start-Sleep -Seconds 5; Write-Output 'post'",
    },
    pool,
    undefined,
    controller.signal,
    { enabled: false, thresholdMs: 60_000 },
  );

  // Abort with TOOL_INTERRUPT_ABORT_REASON
  controller.abort(Symbol.for("pi-agent-core.tool-interrupt"));
  const res = await runPromise;

  expect(res.text).toContain("Command interrupted by message");
  pool.disposeAll();
});

test("disposes worker session in pool upon job completion to prevent subprocess leaks", async () => {
  const disposedKeys: string[] = [];
  const fakePool = {
    getOrCreate: (_key: string, _cwd?: string) => ({
      run: async () => ({
        response: { output: "done", exitCode: 0 },
      }),
    }),
    dispose: (key: string) => {
      disposedKeys.push(key);
    },
  } as unknown as PwshSessionPool;

  const jm = new PwshJobManager(fakePool);
  const job = jm.startJob({
    command: "Write-Output 'done'",
    cwd: process.cwd(),
  });
  await job.settled;

  expect(job.status).toBe("completed");
  expect(disposedKeys).toContain(`async:${job.id}`);
});

test("retains only the newest settled jobs and evicts the oldest", async () => {
  const fakePool = {
    getOrCreate: () => ({
      run: async () => ({ response: { output: "done", exitCode: 0 } }),
    }),
    dispose: () => {},
  } as unknown as PwshSessionPool;

  const jm = new PwshJobManager(fakePool);
  const total = MAX_RETAINED_SETTLED_JOBS + 5;
  const ids: string[] = [];
  for (let index = 0; index < total; index++) {
    const job = jm.startJob({
      command: `Write-Output 'job-${index}'`,
      cwd: process.cwd(),
    });
    ids.push(job.id);
    await job.settled;
  }

  // Each job holds up to 1 MB of output, so the map is bounded by count.
  expect(jm.listJobs().length).toBe(MAX_RETAINED_SETTLED_JOBS);
  // The newest stay addressable; the oldest are gone.
  expect(jm.getJob(ids[total - 1]!)).toBeDefined();
  expect(jm.getJob(ids[total - MAX_RETAINED_SETTLED_JOBS]!)).toBeDefined();
  expect(jm.getJob(ids[0]!)).toBeUndefined();
});

test("reports accurate status and wall time when inspecting a finished job", async () => {
  const { tool, startJob } = makeTool();

  const { jobId } = await startJob("call_async_short", {
    command: "Write-Output 'quick'",
  });
  await getJobsRuntime().getJob(jobId)?.settled;

  // Inspect status of completed job
  const statusRes = await tool.execute(
    "call_status_completed",
    { jobId, action: "status" },
    undefined,
    undefined,
  );
  expect(statusRes.details.wallTimeMs).toBeGreaterThanOrEqual(0);
  expect(statusRes.details.state).toBe("completed");

  // Attempt to kill already completed job
  const killAfterDone = await tool.execute(
    "call_kill_after_done",
    { jobId, action: "kill" },
    undefined,
    undefined,
  );
  expect(killAfterDone.content[0]?.text).toContain(
    "is not running (status: completed)",
  );
  expect(killAfterDone.details.state).toBe("completed");
});

test("callLabel sanitizes multi-line jobId and prevents visual frame splitting", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const multiLineJobId = "pwsh_1234\nmalicious_line";

  const rows = tool
    .renderResult(
      {
        details: {
          state: "completed",
          cwd: process.cwd(),
          sessionKey: "k",
          format: "text",
          timeoutSec: 120,
          wallTimeMs: 0,
        },
      },
      { expanded: false },
      theme,
      { jobId: multiLineJobId, action: "kill" },
    )
    .render(80);

  const header = rows[0]!;
  expect(header).not.toContain("\n");
  expect(header).toContain("Kill job pwsh_1234 malicious_line");
});

test("strips terminal control sequences from the card title, cwd, and command", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  // An OSC 52 clipboard write plus a clear-screen CSI, as a model-authored
  // argument or a script's output would carry them.
  const evil = "\u001b[2J\u001b]52;c;aGk=\u0007";

  const rows = tool
    .renderCall(
      {
        i: `Kill${evil} jobs`,
        command: `Write-Output '${evil}safe'`,
        cwd: `sub${evil}dir`,
      },
      { argsComplete: true },
      theme,
    )
    .render(80);

  const card = rows.join("\n");
  const plain = Bun.stripANSI(card);
  // The sequences are gone; the text around them is not.
  expect(plain).toContain("Kill jobs");
  expect(plain).toContain("subdir");
  expect(plain).toContain("Write-Output 'safe'");
  expect(card).not.toContain("\u001b[2J");
  expect(card).not.toContain("\u001b]52;");
  expect(card).not.toContain("\u0007");
});

test("strips control sequences from job output and error text in the card body", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const evil = "\u001b]52;c;aGk=\u0007\u001b[2J";

  const rows = tool
    .renderResult(
      {
        details: {
          state: "completed",
          cwd: process.cwd(),
          sessionKey: "k",
          format: "text",
          timeoutSec: 120,
          wallTimeMs: 12,
          jobId: "pwsh_clean",
          output: `before ${evil} after\n`,
        },
      },
      { expanded: false },
      theme,
      { jobId: "pwsh_clean", action: "status" },
    )
    .render(80);

  const card = rows.join("\n");
  expect(Bun.stripANSI(card)).toContain("before  after");
  expect(card).not.toContain("\u001b]52;");
  expect(card).not.toContain("\u001b[2J");
});

test("strips control sequences from the jobId tag in the status row", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const evilJobId = "pwsh_x\u001b[2J\u001b]52;c;aGk=\u0007";

  const rows = tool
    .renderResult(
      {
        details: {
          state: "running",
          cwd: process.cwd(),
          sessionKey: "k",
          format: "text",
          timeoutSec: 120,
          wallTimeMs: 5,
          jobId: evilJobId,
          command: "Start-Sleep 10",
          output: "",
        },
      },
      { expanded: false },
      theme,
      { jobId: evilJobId, action: "status" },
    )
    .render(80);

  const card = rows.join("\n");
  expect(card).toContain("pwsh_x");
  expect(card).not.toContain("\u001b[2J");
  expect(card).not.toContain("\u001b]52;");
  expect(card).not.toContain("\u0007");
});

test("renders failed async job with failed indicator rather than false completed", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      {
        details: {
          state: "failed",
          cwd: process.cwd(),
          sessionKey: "k",
          format: "text",
          timeoutSec: 120,
          wallTimeMs: 1500,
          jobId: "pwsh_fail",
        },
      },
      { expanded: false },
      theme,
      { jobId: "pwsh_fail", action: "status" },
    )
    .render(80);

  const card = rows.join("\n");
  expect(card).toContain("failed");
  expect(card).not.toContain("✓ completed");
});

test("renders a timed-out job as timed out, not failed", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      {
        details: {
          state: "timedOut",
          cwd: process.cwd(),
          sessionKey: "k",
          format: "text",
          timeoutSec: 1,
          wallTimeMs: 1_200,
          exitCode: null,
        },
      },
      { expanded: false },
      theme,
      { jobId: "pwsh_slow", action: "status" },
    )
    .render(100);

  const card = rows.join("\n");
  expect(card).toContain("timed out");
  expect(card).not.toContain("failed");
});

test("injects pi into existing jobManager singleton and sends completion", async () => {
  // Simulate early access without pi (e.g. shutdown hook or inspect before tool run)
  const earlyJm = getJobsRuntime();
  expect(earlyJm).toBeDefined();

  // Now define tool with valid pi
  const { sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_early_singleton", {
    command: "Write-Output 'singleton notified'",
  });
  await getJobsRuntime().getJob(jobId)?.settled;

  expect(sentMessages.length).toBeGreaterThan(0);
  expect(messageText(sentMessages[0])).toContain("singleton notified");
});

test("truncates large job output in deliverCompletion prompt to prevent context overflow", async () => {
  const { sentMessages, startJob } = makeTool();
  // Emit 30,000 characters
  const { jobId } = await startJob("call_large_output", {
    command: "'A' * 30000",
  });
  await getJobsRuntime().getJob(jobId)?.settled;

  expect(sentMessages.length).toBe(1);
  const content = messageText(sentMessages[0]);
  expect(content).toContain("output truncated");
  expect(content.length).toBeLessThan(20000);
});

test("preserves original timeoutSec when inspecting job status", async () => {
  const { tool, startJob } = makeTool();
  const { jobId } = await startJob("call_custom_timeout", {
    command: "Write-Output 'timeout test'",
    timeout: 300,
  });
  await getJobsRuntime().getJob(jobId)?.settled;

  const statusRes = await tool.execute(
    "call_check_timeout",
    {
      jobId,
      action: "status",
    },
    undefined,
    undefined,
  );

  expect(statusRes.details?.timeoutSec).toBe(300);
});

test("rejects action 'status' when jobId is missing instead of falling through to command error", async () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const res = await tool.execute(
    "call_status_no_jobid",
    { action: "status" },
    undefined,
    undefined,
  );

  expect(res.isError).toBe(true);
  expect(res.content[0]?.text).toBe("Missing jobId for action 'status'.");
});

test("returns immediately when signal is already aborted without executing command", async () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const controller = new AbortController();
  controller.abort();

  const res = await tool.execute(
    "call_already_aborted",
    { command: "Write-Output 'should never run'" },
    controller.signal,
    undefined,
  );

  expect(res.content[0]?.text).toContain("Command cancelled");
});

test("normalizes default timeout to bash's 300s and allows 0 to disable it", async () => {
  const { startJob } = makeTool();

  // Start with default timeout (omitted)
  const defaultStart = await startJob("call_default_timeout", {
    command: "Write-Output 'default timeout'",
  });
  expect(defaultStart.res.details?.timeoutSec).toBe(300);
  const defaultJob = getJobsRuntime().getJob(defaultStart.jobId);
  expect(defaultJob?.timeoutSec).toBe(300);
  await defaultJob?.settled;

  // Start with 0 timeout (disabled)
  const zeroStart = await startJob("call_zero_timeout", {
    command: "Write-Output 'zero timeout'",
    timeout: 0,
  });
  expect(zeroStart.res.details?.timeoutSec).toBe(0);
  const zeroJob = getJobsRuntime().getJob(zeroStart.jobId);
  expect(zeroJob?.timeoutSec).toBe(0);
  await zeroJob?.settled;
});

test("sanitizes async completion notification label and preserves command in startJob details", async () => {
  const { sentMessages, startJob } = makeTool();
  const multiLineCmd = "Get-Process |\n  Select-Object -First 1";
  const { jobId, res } = await startJob("call_multiline_delivery", {
    command: multiLineCmd,
    i: "   ", // whitespace only should fallback to command
  });

  expect(res.details.command).toBe(multiLineCmd);
  await getJobsRuntime().getJob(jobId)?.settled;

  expect(sentMessages.length).toBe(1);
  const msg = sentMessages[0]?.message;
  let label: string | undefined;
  if (
    msg &&
    typeof msg === "object" &&
    "details" in msg &&
    msg.details &&
    typeof msg.details === "object" &&
    "label" in msg.details
  ) {
    label =
      typeof msg.details.label === "string" ? msg.details.label : undefined;
  }
  expect(label).toBeDefined();
  expect(label).not.toContain("\n");
  expect(label).toContain("Get-Process");
});

test("action 'wait' blocks until the job settles and claims the result without a duplicate aside", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_start", {
    command: "Start-Sleep -Milliseconds 500; Write-Output 'wait-finished'",
  });

  const waitRes = await tool.execute(
    "call_wait",
    { jobId, action: "wait" },
    undefined,
    undefined,
  );

  // Terminal state proves the call blocked until settlement, not that it peeked.
  expect(waitRes.details.state).toBe("completed");
  expect(waitRes.content[0]?.text).toContain("wait-finished");
  // The explicit waiter returns the result itself; the auto-delivery must not
  // push the same output a second time as an aside.
  expect(sentMessages.length).toBe(0);
});

test("a wait timeout detaches the waiter so a later completion still delivers", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_timeout_start", {
    command: "Start-Sleep -Milliseconds 1500; Write-Output 'late-finished'",
  });

  const waitRes = await tool.execute(
    "call_wait_timeout",
    { jobId, action: "wait", timeout: 1 },
    undefined,
    undefined,
  );
  expect(waitRes.details.state).toBe("running");
  expect(waitRes.content[0]?.text).toContain("still running");
  expect(sentMessages.length).toBe(0);

  // The detached waiter must not swallow the completion notice.
  await getJobsRuntime().getJob(jobId)?.settled;
  expect(sentMessages.length).toBe(1);
});

test("action 'wait' on an unknown job reports not found", async () => {
  const { tool } = makeTool();
  const res = await tool.execute(
    "call_wait_missing",
    { jobId: "pwsh_does_not_exist", action: "wait" },
    undefined,
    undefined,
  );
  expect(res.isError).toBe(true);
  expect(res.content[0]?.text).toContain("not found");
});

test("action 'kill' on an unknown job reports not found instead of doing nothing", async () => {
  const { tool } = makeTool();
  const res = await tool.execute(
    "call_kill_missing",
    { jobId: "pwsh_no_such_job", action: "kill" },
    undefined,
    undefined,
  );
  expect(res.isError).toBe(true);
  expect(res.content[0]?.text).toBe("Job 'pwsh_no_such_job' not found.");
});

test("renders 'Wait job <jobId>' card header when intent is omitted for action 'wait'", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const jobId = "pwsh_test_wait_label";
  const rows = tool
    .renderCall(
      { jobId, action: "wait" },
      { argsComplete: true },
      theme as never,
    )
    .render(80);
  const header = Bun.stripANSI(rows[0] ?? "");
  expect(header).toContain(`Wait job ${jobId}`);
});

test("falls back to 'Job status <jobId>' when a jobId carries no action", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const jobId = "pwsh_test_status_label";
  const rows = tool
    .renderCall({ jobId }, { argsComplete: true }, theme as never)
    .render(80);
  expect(Bun.stripANSI(rows[0] ?? "")).toContain(`Job status ${jobId}`);
});

test("abort signal interrupts 'wait' action and detaches waiter so later completion still delivers", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_abort_start", {
    command:
      "Start-Sleep -Milliseconds 600; Write-Output 'aborted-wait-finished'",
  });

  const controller = new AbortController();
  const waitPromise = tool.execute(
    "call_wait_abort",
    { jobId, action: "wait" },
    controller.signal,
    undefined,
  );

  controller.abort();
  const waitRes = await waitPromise;

  expect(waitRes.details.state).toBe("running");
  expect(waitRes.content[0]?.text).toContain("Wait aborted");
  expect(waitRes.content[0]?.text).toContain("still running");
  expect(sentMessages.length).toBe(0);

  await getJobsRuntime().getJob(jobId)?.settled;
  expect(sentMessages.length).toBe(1);
});

test("action 'wait' with timeout: 0 waits indefinitely until job completion", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_zero_start", {
    command:
      "Start-Sleep -Milliseconds 300; Write-Output 'zero-timeout-finished'",
  });

  const waitRes = await tool.execute(
    "call_wait_zero",
    { jobId, action: "wait", timeout: 0 },
    undefined,
    undefined,
  );

  expect(waitRes.details.state).toBe("completed");
  expect(waitRes.content[0]?.text).toContain("zero-timeout-finished");
  expect(sentMessages.length).toBe(0);
});

test("action 'wait' on an already settled job returns the shared snapshot without a new aside", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_settled_start", {
    command: "Write-Output 'settled-before-wait'",
  });

  await getJobsRuntime().getJob(jobId)?.settled;
  // The job completed with no waiter attached, so the aside went out once.
  expect(sentMessages.length).toBe(1);

  const waitRes = await tool.execute(
    "call_wait_settled",
    { jobId, action: "wait" },
    undefined,
    undefined,
  );

  // Falls through to the shared snapshot: a wait that already settled must be
  // byte-identical to a plain status inspection of the same job.
  const statusRes = await tool.execute(
    "call_wait_settled_status",
    { jobId },
    undefined,
    undefined,
  );
  expect(waitRes.content[0]?.text).toBe(statusRes.content[0]?.text);
  expect(waitRes.details).toEqual(statusRes.details);
  expect(waitRes.details.state).toBe("completed");
  expect(waitRes.content[0]?.text).toContain("settled-before-wait");
  expect(sentMessages.length).toBe(1);
});

test("action 'wait' surfaces a failed job as an error result instead of an aside", async () => {
  const { tool, sentMessages, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_failed_start", {
    command: "throw 'boom-failed'",
  });

  const waitRes = await tool.execute(
    "call_wait_failed",
    { jobId, action: "wait" },
    undefined,
    undefined,
  );

  // The failure is the point of waiting: it must reach the model as isError,
  // and the suppressed aside must not re-deliver it.
  expect(waitRes.details.state).toBe("failed");
  expect(waitRes.isError).toBe(true);
  expect(waitRes.content[0]?.text).toContain("boom-failed");
  expect(sentMessages.length).toBe(0);
});

test("a timed-out job settles as timed out, not just failed", async () => {
  const { tool, startJob } = makeTool();
  const { jobId } = await startJob("call_timeout_start", {
    command: "Start-Sleep -Seconds 5",
    timeout: 1,
  });

  const waited = await tool.execute(
    "call_timeout_wait",
    { jobId, action: "wait", timeout: 10 },
    undefined,
    undefined,
  );

  expect(waited.details.state).toBe("timedOut");
  expect(waited.content[0]?.text).toContain("timed out");
  expect(waited.isError).toBe(true);
});

test("a wait racing job-manager disposal reports the killed job instead of not-found", async () => {
  const { tool, startJob } = makeTool();
  const { jobId } = await startJob("call_wait_dispose_start", {
    command: "Start-Sleep -Seconds 10",
  });

  // Attach the waiter, then tear the manager down under it: `disposeAll` clears
  // the job map before the job settles, so the awaited handle — not a fresh
  // lookup — has to carry the result.
  const waitPromise = tool.execute(
    "call_wait_dispose",
    { jobId, action: "wait", timeout: 5 },
    undefined,
    undefined,
  );
  resetJobsRuntime();
  const waitRes = await waitPromise;

  expect(waitRes.details.state).toBe("killed");
  expect(waitRes.isError).toBeFalsy();
  expect(waitRes.content[0]?.text).toContain(`Job '${jobId}'`);
});

test("foreground requests report a PowerShell-level exit code and keep earlier output", async () => {
  const { tool } = makeTool();
  const res = await tool.execute(
    "call_sync_exit",
    { command: "Write-Output 'sync-before-exit'; exit 3" },
    undefined,
    undefined,
  );

  // `exit N` stops the runspace pipeline before the result frame, so the code
  // only survives through the runspace host's SetShouldExit.
  expect(res.details.exitCode).toBe(3);
  expect(res.content[0]?.text).toContain("sync-before-exit");
  expect(res.content[0]?.text).toContain("Exit code: 3");
});

test("an async job that calls exit N fails with that code instead of reporting success", async () => {
  const { tool, startJob } = makeTool();
  const { jobId } = await startJob("call_exit_job_start", {
    command: "Write-Output 'job-before-exit'; exit 4",
  });

  const waitRes = await tool.execute(
    "call_exit_job_wait",
    { jobId, action: "wait" },
    undefined,
    undefined,
  );

  expect(waitRes.details.exitCode).toBe(4);
  expect(waitRes.details.state).toBe("failed");
  expect(waitRes.isError).toBe(true);
  expect(waitRes.content[0]?.text).toContain("job-before-exit");
  expect(waitRes.content[0]?.text).toContain("Exit code: 4");
});

test("an async job that calls exit 0 still reports success", async () => {
  const { tool, startJob } = makeTool();
  const { jobId } = await startJob("call_exit_zero_start", {
    command: "Write-Output 'zero-ok'; exit 0",
  });

  const waitRes = await tool.execute(
    "call_exit_zero_wait",
    { jobId, action: "wait" },
    undefined,
    undefined,
  );

  expect(waitRes.details.exitCode).toBe(0);
  expect(waitRes.details.state).toBe("completed");
  expect(waitRes.isError).toBeFalsy();
  expect(waitRes.content[0]?.text).toContain("zero-ok");
});

test("publishes the pwsh job count in the footer and clears it when the pool drains", async () => {
  const { startJob, fireStart, ui } = makeTool();
  // Drop anything an earlier test left running so the count is exact.
  getJobsRuntime().disposeAll();

  const { jobId } = await startJob("call_footer_count", {
    command: "Start-Sleep -Milliseconds 400",
  });
  // The host loop does not await the event consumer before `tool.execute`, so
  // the start event arrives with the job already registered.
  fireStart({
    toolCallId: "call_footer_count",
    args: { command: "Start-Sleep -Milliseconds 400", async: true },
    intent: "Sleeping briefly",
  });

  expect(ui.statuses.at(-1)).toEqual(["pwsh-jobs", "pwsh 1 running"]);

  await getJobsRuntime().getJob(jobId)?.settled;
  expect(ui.statuses.at(-1)).toEqual(["pwsh-jobs", undefined]);
});

test("registers /pwsh and lists running jobs with their intent", async () => {
  const { startJob, commands, ctx, ui } = makeTool();
  getJobsRuntime().disposeAll();

  const { jobId } = await startJob("call_job_list", {
    command: "Start-Sleep -Milliseconds 400",
    i: "Sleeping briefly",
  });
  const command = commands.get("pwsh");
  expect(command).toBeDefined();

  await command!.handler("", ctx);
  const report = ui.notices.at(-1) ?? "";
  expect(report).toContain("1 running");
  expect(report).toContain(jobId);
  expect(report).toContain("Sleeping briefly");

  await getJobsRuntime().getJob(jobId)?.settled;
});

test("labels a listed job from the intent recorded on tool_execution_start", async () => {
  const { tool, fireStart, commands, ctx, ui } = makeTool();
  getJobsRuntime().disposeAll();

  // `i` is stripped from the parameters before `execute` runs under intent
  // tracing, so the label can only come from what the start event recorded —
  // and it has to be read by *call id*: the host may hand `execute` a rebuilt
  // copy of the args (`transformToolCallArguments`, `deobfuscateToolArguments`),
  // modelled here by two distinct objects under one id.
  const executeArgs = { command: "Start-Sleep -Milliseconds 300", async: true };
  const res = await tool.execute(
    "call_late_intent",
    executeArgs,
    undefined,
    undefined,
  );
  const jobId = res.details.jobId ?? "";
  fireStart({
    toolCallId: "call_late_intent",
    args: { ...executeArgs },
    intent: "Sleeping late",
  });
  await getJobsRuntime().getJob(jobId)?.settled;

  await commands.get("pwsh")!.handler("", ctx);
  const report = ui.notices.at(-1) ?? "";
  expect(report).toContain(jobId);
  expect(report).toContain("Sleeping late");
});

test("a subagent context cannot hijack the footer slot from the interactive session", async () => {
  const { startJob, fireStart, ui } = makeTool();
  getJobsRuntime().disposeAll();

  const { jobId } = await startJob("call_parent", {
    command: "Start-Sleep -Milliseconds 300",
  });
  fireStart({
    toolCallId: "call_parent",
    args: { async: true },
    intent: "Parent job",
  });
  expect(ui.statuses.at(-1)).toEqual(["pwsh-jobs", "pwsh 1 running"]);

  // A subagent session re-binds this module's factories and reports
  // `hasUI: false` against a no-op UI. If it owned the slot, the settling job's
  // reset would land there and the interactive footer would keep the stale
  // count. The list must stay untouched.
  const noUiCtx = { hasUI: false, ui: { setStatus: () => {} } };
  fireStart(
    { toolCallId: "call_child", args: { async: true }, intent: "Child job" },
    noUiCtx,
  );

  await getJobsRuntime().getJob(jobId)?.settled;
  expect(ui.statuses.at(-1)).toEqual(["pwsh-jobs", undefined]);
});

test("job labels strip terminal control sequences before they reach the UI", () => {
  // The label is drawn in the `/pwsh` notice and the host jobs sheet, neither of
  // which runs the card's sanitizer — an OSC 52 sequence in a command's first
  // line must not survive to the terminal.
  const job = {
    id: "pwsh_x",
    command: "Get-ChildItem \x1b]52;c;payload\x07",
    intent: undefined,
    resolveIntent: undefined,
  } as unknown as PwshJob;

  const label = jobLabel(job);
  expect(label).not.toContain("\x1b");
  expect(label).not.toContain("\x07");
  expect(label).toContain("Get-ChildItem");
});

test("job labels strip control sequences from a declared intent too", () => {
  const job = {
    id: "pwsh_y",
    command: "whatever",
    intent: "Do\x1b[31mthing",
  } as unknown as PwshJob;

  expect(jobLabel(job)).toBe("Dothing");
});

test("jobsReport shows the live pid, output progress, and last-output age", () => {
  const now = 1_000_000;
  const running = {
    id: "pwsh_run",
    command: "python pull.py",
    status: "running",
    startTime: now - 12_400,
    timeoutSec: 0,
    output: "",
    outputChars: 1234,
    lastOutputAt: now - 2_000,
  } as unknown as PwshJob;
  const settled = {
    id: "pwsh_done",
    command: "Write-Output hi",
    status: "completed",
    startTime: now - 9_000,
    endTime: now - 2_500,
    exitCode: 0,
    timeoutSec: 120,
    output: "hi",
    outputChars: 2,
  } as unknown as PwshJob;

  const report = jobsReport([running, settled], now, (job) =>
    job.id === "pwsh_run" ? [4242] : [],
  );
  expect(report).toContain("1 running · 1 settled retained");
  expect(report).toContain(
    "pwsh_run running 12.4s · pid 4242 · out 1.2k chars · last 2.0s ago — python pull.py",
  );
  // A settled job has no live process, so no pid segment.
  expect(report).toContain(
    "pwsh_done completed 6.5s · out 2 chars — Write-Output hi",
  );
});

test("streamed output tracks total characters and the last output time", () => {
  const job = { output: "", status: "running" } as PwshJob;
  const before = Date.now();

  appendPwshJobOutput(job, "hello");
  appendPwshJobOutput(job, " world");

  expect(job.output).toBe("hello world");
  expect(job.outputChars).toBe(11);
  expect(job.lastOutputAt).toBeGreaterThanOrEqual(before);
});

test("the private manager enforces the host's running-job cap", () => {
  // A session whose run never settles keeps each job "running" without
  // spawning a process, so the cap is observable without real workers.
  const pool = {
    getOrCreate: () => ({
      pid: 1,
      dead: false,
      run: () => new Promise(() => {}),
    }),
    dispose: () => {},
    pidFor: () => [1],
  } as unknown as PwshSessionPool;
  const manager = new PwshJobManager(pool);

  for (let i = 0; i < MAX_RUNNING_JOBS; i += 1) {
    manager.startJob({ command: `job ${i}`, cwd: process.cwd() });
  }

  expect(() =>
    manager.startJob({ command: "one too many", cwd: process.cwd() }),
  ).toThrow(`Background job limit reached (${MAX_RUNNING_JOBS})`);

  // At the cap an auto-backgrounding call is refused too, so the foreground
  // call keeps waiting instead of backgrounding without a record.
  expect(
    manager.adoptJob({
      command: "adopt",
      cwd: process.cwd(),
      sessionKey: "foreground",
      ephemeral: true,
      startTime: Date.now(),
      output: "",
      timeoutSec: 0,
      abortController: new AbortController(),
      completion: new Promise<PwshRunResult>(() => {}),
      onProgress: () => () => {},
    }),
  ).toBeUndefined();

  manager.disposeAll();
  expect(manager.listJobs()).toHaveLength(0);
});

test("action 'list' enumerates jobs without a jobId", async () => {
  const { tool, startJob } = makeTool();
  getJobsRuntime().disposeAll();

  const empty = await tool.execute(
    "call_list_empty",
    { action: "list" },
    undefined,
    undefined,
  );
  expect(empty.content[0]?.text).toContain("No PowerShell background jobs");

  const { jobId } = await startJob("call_list_job", {
    command: "Start-Sleep -Seconds 10",
    i: "Listing probe",
  });

  const listed = await tool.execute(
    "call_list_jobs",
    { action: "list" },
    undefined,
    undefined,
  );
  const text = listed.content[0]?.text ?? "";
  expect(text).toContain(jobId);
  expect(text).toContain("running");
  // No output yet is reported as progress, not as an empty snapshot.
  expect(text).toContain("out 0 chars");
  expect(text).toContain("Listing probe");

  // Inspecting one job still reports its cwd, so a caller can correlate it.
  const status = await tool.execute(
    "call_list_status",
    { jobId },
    undefined,
    undefined,
  );
  expect(status.content[0]?.text).toContain("cwd:");
  expect(status.content[0]?.text).toContain("Output: none yet");

  await tool.execute(
    "call_list_kill",
    { jobId, action: "kill" },
    undefined,
    undefined,
  );
});

test("an async start reads like bash's background notice", async () => {
  const { startJob } = makeTool();

  const { jobId, res } = await startJob("call_bash_notice", {
    command: "Write-Output 'notice'",
  });
  const text = res.content[0]?.text ?? "";

  // Same sentences bash's formatBackgroundNotice produces, so the two shells
  // teach the model one background contract.
  expect(text).toContain(`Backgrounded as job ${jobId}`);
  expect(text).toContain(
    "its output is injected into the conversation as a follow-up the moment it finishes",
  );
  expect(text).toContain(
    "Do NOT poll for it (no `sleep`, `ps`, `pgrep`, `top`, `pidwait`, log tailing)",
  );
  expect(text).toContain("killed once it has run 300s in total");

  await getJobsRuntime().getJob(jobId)?.settled;
});

/** A tool context exposing only the published host's read surface. */
function hostSnapshotContext() {
  const now = Date.now();
  return {
    getAsyncJobSnapshot: () => ({
      running: [
        {
          id: "bg_7",
          type: "bash",
          status: "running",
          label: "npm test",
          startTime: now - 12_000,
          ownerId: "main",
        },
      ],
      recent: [
        {
          id: "bg_6",
          type: "task",
          status: "completed",
          label: "scan",
          startTime: now - 90_000,
          endTime: now - 80_000,
          ownerId: "main",
        },
      ],
      delivery: {},
    }),
  };
}

test("a host job id reports its owner and the proc:// path instead of not-found", async () => {
  const { tool } = makeTool();
  const ctx = hostSnapshotContext() as never;

  const status = await tool.execute(
    "call_host_status",
    { jobId: "bg_7" },
    undefined,
    undefined,
    ctx,
  );
  expect(status.content[0]?.text).toContain("host background job (bash, running)");
  expect(status.content[0]?.text).toContain("read proc://bg_7");
  expect(status.isError).toBeFalsy();

  const kill = await tool.execute(
    "call_host_kill",
    { jobId: "bg_7", action: "kill" },
    undefined,
    undefined,
    ctx,
  );
  expect(kill.content[0]?.text).toContain(
    'write { path: "proc://bg_7/kill" }',
  );
});

test("action 'list' appends the host's own jobs from the snapshot API", async () => {
  const { tool } = makeTool();
  getJobsRuntime().disposeAll();

  const res = await tool.execute(
    "call_list_host_jobs",
    { action: "list" },
    undefined,
    undefined,
    hostSnapshotContext() as never,
  );
  const text = res.content[0]?.text ?? "";
  expect(text).toContain("No PowerShell background jobs");
  expect(text).toContain("Host jobs (read proc://<id>)");
  expect(text).toContain("bg_7 running");
  expect(text).toContain("bg_6 completed");
});

test("async jobs run on a named instance and leave it alive", async () => {
  const { tool } = makeTool();
  const instance = `async-inst-${Date.now()}`;
  const started = await tool.execute(
    "call_async_instance",
    {
      command: "Start-Sleep -Milliseconds 100; 'ok'",
      async: true,
      instance,
      cwd: process.cwd(),
    },
    undefined,
    undefined,
  );
  const jobId = started.details.jobId ?? "";
  expect(jobId).not.toBe("");
  expect(started.content[0]?.text).toContain(`on instance '${instance}'`);

  const waited = await tool.execute(
    "call_async_instance_wait",
    { jobId, action: "wait", timeout: 20 },
    undefined,
    undefined,
  );
  expect(waited.details.state).toBe("completed");
  expect(waited.details.instance).toBe(instance);

  const info = await tool.execute(
    "call_async_instance_info",
    { action: "info", instance },
    undefined,
    undefined,
  );
  expect(info.content[0]?.text).toContain(`Instance '${instance}'`);
  expect(info.content[0]?.text).toContain("idle");

  const killed = await tool.execute(
    "call_async_instance_kill",
    { action: "kill", instance },
    undefined,
    undefined,
  );
  expect(killed.content[0]?.text).toContain(`Killed instance '${instance}'`);

  const list = await tool.execute(
    "call_async_instance_list",
    { action: "instances" },
    undefined,
    undefined,
  );
  expect(list.content[0]?.text).not.toContain(instance);
});

test("/pwsh lists, restarts, and kills a named instance", async () => {
  const { tool, commands, ctx, ui } = makeTool();
  const instance = `slash-inst-${Date.now()}`;
  await tool.execute(
    "call_slash_instance",
    { command: "'primed'", instance, cwd: process.cwd() },
    undefined,
    undefined,
  );

  const handler = commands.get("pwsh")?.handler;
  expect(handler).toBeDefined();
  const run = async (args: string) => {
    await handler!(args, ctx);
    return ui.notices.at(-1) ?? "";
  };

  expect(await run("instances")).toContain(instance);
  expect(await run(`info ${instance}`)).toContain("idle");
  expect(await run(`restart ${instance}`)).toContain(
    `Restarted instance '${instance}'`,
  );
  expect(await run(`kill ${instance}`)).toContain(
    `Killed instance '${instance}'`,
  );
  expect(await run(`info ${instance}`)).toContain("does not exist");

  // The default view shows the instance roster next to the job list.
  expect(await run("")).toContain("No named pwsh instances");
});
