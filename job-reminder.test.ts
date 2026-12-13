import { expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import type { PwshJob, PwshJobsRuntime } from "./job";
import { installJobReminder, runningJobsReminder } from "./job-reminder";

/** A running job with a stable 12.3s elapsed time unless overridden. */
function runningJob(id: string, overrides: Partial<PwshJob> = {}): PwshJob {
  return {
    id,
    command: "Start-Sleep 30",
    sessionKey: `async:${id}`,
    ephemeral: true,
    cwd: "C:/work",
    startTime: Date.now() - 12_300,
    timeoutSec: 0,
    status: "running",
    output: "",
    outputChars: 1234,
    abortController: new AbortController(),
    settled: Promise.resolve(undefined as never),
    ...overrides,
  };
}

function makeRuntime(
  jobs: () => readonly PwshJob[],
  pids: Record<string, number[]> = {},
): PwshJobsRuntime {
  return {
    listJobs: jobs,
    pidsFor: (job: PwshJob) => pids[job.id] ?? [],
  } as unknown as PwshJobsRuntime;
}

function resultEvent(
  content: ToolResultEvent["content"],
  isError = false,
  parentToolCallId?: string,
): ToolResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "call_1",
    input: {},
    content,
    isError,
    ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
  } as ToolResultEvent;
}

interface Host {
  fire(event: ToolResultEvent): ToolResultEventResult | undefined;
}

function makeHost(runtime: PwshJobsRuntime): Host {
  let handler:
    | ((
        event: ToolResultEvent,
        ctx: ExtensionContext,
      ) => ToolResultEventResult | undefined)
    | undefined;
  const pi = {
    on(event: string, next: typeof handler) {
      if (event === "tool_result") handler = next;
    },
  } as unknown as ExtensionAPI;
  installJobReminder(pi, () => runtime);
  return {
    fire: (event) => handler?.(event, {} as ExtensionContext),
  };
}

test("no running job means no reminder", () => {
  expect(runningJobsReminder([])).toBeUndefined();
});

test("one running job gets a full reminder with id, pid, duration, and wait handle", () => {
  const text = runningJobsReminder(
    [runningJob("pwsh_a")],
    Date.now(),
    () => [1234],
  );
  expect(text).toContain("[pwsh] 1 job still running: pwsh_a");
  expect(text).toContain("12.3s");
  expect(text).toContain("pid 1234");
  expect(text).toContain("out 1.2k chars");
  expect(text).toContain("its output is injected as a follow-up");
  expect(text).toContain('{ jobId: "pwsh_a", action: "wait" }');
  expect(text).not.toContain("<id>");
});

test("several running jobs use the plural form and a placeholder wait handle", () => {
  const text = runningJobsReminder([
    runningJob("pwsh_a"),
    runningJob("pwsh_b"),
  ]);
  expect(text).toContain("[pwsh] 2 jobs still running: pwsh_a");
  expect(text).toContain("pwsh_b");
  expect(text).toContain("their outputs are injected as follow-ups");
  expect(text).toContain("start duplicates");
  expect(text).toContain('{ jobId: "<id>", action: "wait" }');
});

test("the roster caps at three jobs and counts the rest", () => {
  const text = runningJobsReminder(
    ["a", "b", "c", "d", "e"].map((id) => runningJob(`pwsh_${id}`)),
  );
  expect(text).toContain("5 jobs still running");
  expect(text).toContain("pwsh_a");
  expect(text).toContain("pwsh_b");
  expect(text).toContain("pwsh_c");
  expect(text).not.toContain("pwsh_d");
  expect(text).toContain("+2 more");
});

test("a result with no running job is left untouched", () => {
  const host = makeHost(makeRuntime(() => []));
  expect(host.fire(resultEvent([{ type: "text", text: "ok" }]))).toBeUndefined();
});

test("a foreground result gains the reminder and keeps its error state", () => {
  const host = makeHost(
    makeRuntime(
      () => [runningJob("pwsh_a")],
      { pwsh_a: [4321] },
    ),
  );
  const event = resultEvent([{ type: "text", text: "file contents" }], true);
  const next = host.fire(event);

  expect(next?.isError).toBe(true);
  expect(next?.content).toHaveLength(1);
  const text = next?.content?.[0];
  expect(text?.type).toBe("text");
  expect(text && text.type === "text" ? text.text : "").toStartWith(
    "file contents\n\n[pwsh] 1 job still running: pwsh_a",
  );
  // The incoming result is not mutated; the reminder rides on a copy.
  expect(event.content[0]).toEqual({ type: "text", text: "file contents" });
});

test("a result that already names the job does not repeat it", () => {
  const host = makeHost(makeRuntime(() => [runningJob("pwsh_a")]));
  expect(
    host.fire(
      resultEvent([
        {
          type: "text",
          text: "Backgrounded as job pwsh_a; its output is injected as a follow-up.",
        },
      ]),
    ),
  ).toBeUndefined();
});

test("only the jobs the result does not name are listed", () => {
  const host = makeHost(
    makeRuntime(() => [runningJob("pwsh_a"), runningJob("pwsh_b")]),
  );
  const next = host.fire(resultEvent([{ type: "text", text: "job pwsh_a" }]));
  const text = next?.content?.[0];
  expect(text?.type).toBe("text");
  const body = text && text.type === "text" ? text.text : "";
  expect(body).toContain("job pwsh_a"); // the original body
  expect(body).toContain("1 job still running: pwsh_b");
  expect(body).not.toContain("pwsh_a (");
});

test("an image-only result gets the reminder as its own text block", () => {
  const host = makeHost(makeRuntime(() => [runningJob("pwsh_a")]));
  const next = host.fire(
    resultEvent([
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]),
  );
  expect(next?.content?.map((block) => block.type)).toEqual(["image", "text"]);
});

test("a nested eval/bash dispatch is left alone so script data stays intact", () => {
  const host = makeHost(makeRuntime(() => [runningJob("pwsh_a")]));
  expect(
    host.fire(
      resultEvent([{ type: "text", text: '{"ok":true}' }], false, "call_eval"),
    ),
  ).toBeUndefined();
});

test("a schema-only host without an event bus installs nothing and does not throw", () => {
  expect(() =>
    installJobReminder({} as ExtensionAPI, () => makeRuntime(() => [])),
  ).not.toThrow();
});