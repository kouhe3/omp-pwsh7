/**
 * Model-facing reminder that pwsh jobs are still running.
 *
 * The footer count and `/pwsh` listing are for the human; a foreground tool
 * result said nothing about background work, so the model regularly forgot a
 * job and started a duplicate. This hook appends one compact line to every tool
 * result while jobs run. A result that already names a job (its own background
 * notice, a status/wait snapshot, the listing) does not get that job repeated.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import {
  formatJobOutputChars,
  type PwshJob,
  type PwshJobsRuntime,
} from "./job";

/** Jobs named individually before the roster collapses into a count. */
const MAX_NAMED_JOBS = 3;

/** Compact roster entry: id, elapsed wall time, live pid, output progress. */
function reminderEntry(
  job: PwshJob,
  now: number,
  pidsFor: (job: PwshJob) => readonly number[],
): string {
  const facts = [`${((now - job.startTime) / 1000).toFixed(1)}s`];
  const pids = pidsFor(job);
  if (pids.length > 0) facts.splice(1, 0, `pid ${pids.join(", ")}`);
  facts.push(`out ${formatJobOutputChars(job)}`);
  return `${job.id} (${facts.join(", ")})`;
}

/**
 * The reminder line for a running set, or undefined when nothing runs.
 * `pidsFor` is optional so pure formatting (tests) needs no session pool.
 */
export function runningJobsReminder(
  jobs: readonly PwshJob[],
  now = Date.now(),
  pidsFor: (job: PwshJob) => readonly number[] = () => [],
): string | undefined {
  if (jobs.length === 0) return undefined;
  const named = jobs.slice(0, MAX_NAMED_JOBS);
  const hidden = jobs.length - named.length;
  const roster = named.map((job) => reminderEntry(job, now, pidsFor)).join(", ");
  const extra = hidden > 0 ? `, +${hidden} more` : "";
  const single = jobs.length === 1;
  const noun = single ? "job" : "jobs";
  const delivery = single
    ? "its output is injected as a follow-up when it finishes"
    : "their outputs are injected as follow-ups as they finish";
  const duplicate = single ? "a duplicate" : "duplicates";
  const waitId = single ? `"${jobs[0].id}"` : '"<id>"';
  return `[pwsh] ${jobs.length} ${noun} still running: ${roster}${extra}. Do not poll or start ${duplicate}; ${delivery}. Wait with pwsh { jobId: ${waitId}, action: "wait" }; list with pwsh { action: "list" }.`;
}

/**
 * True when the result already names the job: the background notice that
 * started it, a status/wait snapshot, or the `action: "list"` roster.
 */
function mentionsJob(event: ToolResultEvent, id: string): boolean {
  return event.content.some(
    (block) => block.type === "text" && block.text.includes(id),
  );
}

/** Append the reminder as the result's final line, keeping its error state. */
function withReminder(
  event: ToolResultEvent,
  hint: string,
): ToolResultEventResult {
  const last = event.content[event.content.length - 1];
  const content: ToolResultEvent["content"] =
    last?.type === "text"
      ? [
          ...event.content.slice(0, -1),
          { ...last, text: `${last.text}\n\n${hint}` },
        ]
      : [...event.content, { type: "text", text: hint }];
  return { content, isError: event.isError };
}

/**
 * Wire the reminder onto every tool result. The runtime is resolved per event
 * (a host-backed swap changes where jobs live), and the handler stays silent
 * when no job runs or every running job is already named by the result.
 */
export function installJobReminder(
  pi: ExtensionAPI,
  getRuntime: (ctx?: ExtensionContext) => PwshJobsRuntime,
): void {
  // Schema-only hosts (`definePwshTool` is also called with `{ zod }` in
  // tests) have no event bus; nothing to install there.
  if (typeof pi.on !== "function") return;
  pi.on("tool_result", (event: ToolResultEvent, ctx: ExtensionContext) => {
    // A nested dispatch (eval's `tool.*`, a tool command inside bash) returns
    // its text to the script, not straight to the model: appending there could
    // break a script parsing JSON output. The outer call's own result carries
    // the reminder instead.
    if (event.parentToolCallId !== undefined) return;
    const runtime = getRuntime(ctx);
    const unreported = runtime
      .listJobs()
      .filter(
        (job) => job.status === "running" && !mentionsJob(event, job.id),
      );
    if (unreported.length === 0) return;
    const hint = runningJobsReminder(unreported, Date.now(), (job) =>
      runtime.pidsFor(job),
    );
    return hint === undefined ? undefined : withReminder(event, hint);
  });
}