/**
 * Background job management for pwsh.
 *
 * Each async job runs on the named instance it targets, or in a private
 * one-shot worker (`async:<jobId>`). A job owns its instance until it settles:
 * a one-shot worker is dropped, a named instance stays. Completed jobs
 * automatically deliver an `async-result` aside notification to wake the model
 * without polling.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { sanitizeTerminalText } from "./sanitize";
import {
  namedInstanceKey,
  type PwshRunResult,
  type PwshSessionPool,
} from "./session";

/** Maximum output characters retained in-memory per background job (1 MB tail window). */
export const MAX_JOB_OUTPUT_CHARS = 1024 * 1024;

/** Maximum output characters included in the async completion message sent to the agent prompt (16 KB). */
const MAX_DELIVERY_OUTPUT_CHARS = 16 * 1024;

/**
 * Settled jobs kept addressable by id. Each retains up to 1 MB of output, and a
 * long session that keeps starting background work would otherwise grow the job
 * map without bound; the newest `N` by settle time stay inspectable.
 */
export const MAX_RETAINED_SETTLED_JOBS = 32;

/**
 * Running-job cap for the private manager, mirroring the host manager's
 * `async.maxJobs` ceiling that bash jobs also obey. Without it this registry —
 * process-global and shared by every session in the process — could start
 * unbounded PowerShell workers.
 */
export const MAX_RUNNING_JOBS = 100;

/**
 * Default command deadline, matching omp bash's `TOOL_TIMEOUTS.bash.default`
 * (300s) so the two shells behave the same when `timeout` is omitted.
 */
export const DEFAULT_TIMEOUT_SEC = 300;

export type PwshJobStatus = "running" | "completed" | "failed" | "killed";

export interface PwshJob {
  /** Assigned by the runtime that starts the job (host job id when host-backed). */
  id: string;
  readonly command: string;
  readonly sessionKey: string;
  /** Named instance the command runs on; absent for a one-shot worker. */
  readonly instance?: string;
  /** True when the job owns a private session that is dropped at settle. */
  readonly ephemeral: boolean;
  readonly cwd: string;
  readonly startTime: number;
  readonly timeoutSec: number;
  endTime?: number;
  status: PwshJobStatus;
  exitCode?: number | null;
  output: string;
  outputTruncated?: boolean;
  /**
   * Total output characters received. `output` is a bounded tail of it, so
   * this is the only honest progress signal for a job producing more than
   * {@link MAX_JOB_OUTPUT_CHARS}.
   */
  outputChars?: number;
  /** When output last arrived; absent while the job has produced none. */
  lastOutputAt?: number;
  error?: string | null;
  /** The run hit its deadline: still `failed`, but the card says "timed out". */
  timedOut?: boolean;
  /** The runner process died mid-run: still `failed`, but the card says so. */
  dead?: boolean;
  intent?: string;
  /**
   * Late intent lookup. `i` is stripped from the tool's parameters before
   * `execute` runs (intent tracing), so the label is only known once the
   * `tool_execution_start` hook has recorded it for that call id — by delivery
   * time, always.
   */
  readonly resolveIntent?: () => string | undefined;
  readonly abortController: AbortController;
  readonly settled: Promise<PwshJob>;
}

export type PwshWaitOutcome = "settled" | "timeout" | "aborted";

/**
 * An in-flight foreground command a runtime takes over when the call
 * auto-backgrounds: it keeps running on the session it already owns (never
 * disposed by the runtime), and the runtime becomes responsible for listing,
 * progress, cancellation, and completion delivery from here on.
 */
export interface AdoptJobOptions {
  command: string;
  cwd: string;
  /** Session the command already runs on. */
  sessionKey: string;
  /** Named instance the command runs on; absent for a one-shot session. */
  instance?: string;
  /** The session is private to the command and must be dropped at settle. */
  ephemeral: boolean;
  /** Wall-clock start of the command, before adoption, so elapsed time is honest. */
  startTime: number;
  /** Output captured before adoption. */
  output: string;
  timeoutSec: number;
  intent?: string;
  resolveIntent?: () => string | undefined;
  /** Cancels the command (kills its process tree); owned by the caller. */
  abortController: AbortController;
  /**
   * The in-flight run. The runtime folds it into the record and resolves
   * `job.settled`; the tool call that started it has already returned.
   */
  completion: Promise<PwshRunResult>;
  /**
   * Subscribes to output after adoption; the returned function unsubscribes.
   * Runtimes with a live progress surface (the host jobs sheet) use it; one
   * without a surface to feed may ignore it.
   */
  onProgress: (sink: (tail: string) => void) => () => void;
}

/**
 * Background-job surface the pwsh tool drives, implemented twice: the private
 * {@link PwshJobManager} (stock omp) and {@link HostPwshJobs} (omp's scoped
 * async-job manager, when the session exposes one). The tool and the renderers
 * only ever see {@link PwshJob} records, so both runtimes report the same way.
 */
export interface PwshJobsRuntime {
  /**
   * Who delivers a settled job's result: `"self"` — this runtime posts the
   * `async-result` aside and a wait that consumed the result suppresses it;
   * `"host"` — the host manager owns delivery, so a wait reports state only.
   */
  readonly resultDelivery: "self" | "host";
  setJobsChangedListener(listener: (() => void) | undefined): void;
  listJobs(): readonly PwshJob[];
  /** Live pids of a job's process(es); empty once its session is gone. */
  pidsFor(job: PwshJob): readonly number[];
  getJob(id: string): PwshJob | undefined;
  startJob(options: StartJobOptions): PwshJob;
  /**
   * Take over an already-running foreground command (auto-backgrounding).
   * Returns `undefined` when the runtime cannot take it — the host's
   * running-job cap — and the caller must then keep waiting for the command.
   */
  adoptJob(options: AdoptJobOptions): PwshJob | undefined;
  killJob(id: string): PwshJob | undefined;
  /**
   * Block until the job settles, the budget elapses, or `signal` aborts. A
   * private-runtime waiter suppresses that job's completion aside: the waiter
   * returns the result itself, so the model never receives it twice.
   */
  waitJob(
    id: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ job: PwshJob; outcome: PwshWaitOutcome } | undefined>;
  disposeAll(): void;
}

/**
 * Fold a finished session run into the job record: status, exit code, output
 * fallback, error. Only {@link JobTable.settle} calls it, so a job's outcome
 * does not depend on which runtime is running it.
 */
export function finishPwshJob(
  job: PwshJob,
  res: PwshRunResult,
  aborted: boolean,
): void {
  try {
    if (aborted || job.status === "killed") {
      job.status = "killed";
      if (!job.output && res.partialOutput) job.output = res.partialOutput;
      return;
    }
    if (res.timedOut) {
      job.status = "failed";
      job.timedOut = true;
      job.error = "Command timed out.";
      if (!job.output && res.partialOutput) job.output = res.partialOutput;
      return;
    }
    if (res.dead || res.error) {
      job.status = "failed";
      if (res.dead) job.dead = true;
      job.error = res.error ?? "Subprocess failed.";
      if (!job.output && res.partialOutput) job.output = res.partialOutput;
      return;
    }
    const resp = res.response;
    job.exitCode = resp?.exitCode;
    if (resp?.output && !job.output) {
      if (resp.output.length > MAX_JOB_OUTPUT_CHARS) {
        job.output = resp.output.slice(-MAX_JOB_OUTPUT_CHARS);
        job.outputTruncated = true;
      } else {
        job.output = resp.output;
      }
    }
    if (resp?.error) job.error = resp.error;
    const hasError = Boolean(
      job.error || (job.exitCode != null && job.exitCode !== 0),
    );
    job.status = hasError ? "failed" : "completed";
  } finally {
    // A run that never streamed still produced output: seed the progress
    // counters from the final payload so `status` can tell "finished with
    // output" from "never said anything".
    if (job.outputChars == null) job.outputChars = job.output.length;
    if (job.lastOutputAt == null && job.output.length > 0) {
      job.lastOutputAt = Date.now();
    }
  }
}

/** Append streamed output to a job, keeping the retained tail window bounded. */
export function appendPwshJobOutput(job: PwshJob, chunk: string): void {
  job.outputChars = (job.outputChars ?? job.output.length) + chunk.length;
  job.lastOutputAt = Date.now();
  if (job.output.length + chunk.length > MAX_JOB_OUTPUT_CHARS) {
    job.output = (job.output + chunk).slice(-MAX_JOB_OUTPUT_CHARS);
    job.outputTruncated = true;
  } else {
    job.output += chunk;
  }
}

/**
 * Run one background job in its own pooled session and fold the outcome into
 * its record. Both runtimes call this, so a job's terminal state (killed,
 * timed out, failed, completed) does not depend on which one started it.
 *
 * Never rejects: a thrown run is recorded as the job's failure. Callers that
 * only await settlement, and host bodies that must report the final state to
 * their own manager, can therefore always rely on the record being final.
 */
export async function runPwshJob(
  table: JobTable,
  job: PwshJob,
  pool: PwshSessionPool,
  options: StartJobOptions,
  signal: AbortSignal,
  onChunk?: (chunk: string, job: PwshJob) => void,
): Promise<void> {
  try {
    const session = pool.getOrCreate(job.sessionKey, options.cwd);
    const res = await session.run(
      {
        code: options.command,
        env: options.env,
        width: options.width,
        format: options.format,
      },
      {
        timeoutMs: job.timeoutSec > 0 ? job.timeoutSec * 1000 : undefined,
        signal,
        onChunk: (chunk) => {
          appendPwshJobOutput(job, chunk);
          onChunk?.(chunk, job);
        },
      },
    );
    table.settle(job, res, signal.aborted);
  } catch (err) {
    table.fail(job, err);
  } finally {
    // Settlement retires the runner; it does not cancel. A cancel or a timeout
    // already killed the tree inside `session.run`, so a process the finished
    // command deliberately detached must survive — the same rule the one-shot
    // foreground path follows.
    if (job.ephemeral) pool.dispose(job.sessionKey, { tree: false });
  }
}

/**
 * Drop the oldest settled jobs once more than {@link MAX_RETAINED_SETTLED_JOBS}
 * are retained, newest by settle time first — each record keeps up to
 * {@link MAX_JOB_OUTPUT_CHARS} of output, so an unbounded map is a leak.
 * Running jobs stay; `keep` protects a record a runtime still needs (the
 * private manager holds jobs with a waiter blocked on them, since that waiter
 * must be able to return the handle).
 */
export function pruneSettledJobs(
  jobs: Map<string, PwshJob>,
  keep: (job: PwshJob) => boolean,
): void {
  const settled: PwshJob[] = [];
  for (const job of jobs.values()) {
    if (job.status === "running" || keep(job)) continue;
    settled.push(job);
  }
  if (settled.length <= MAX_RETAINED_SETTLED_JOBS) return;
  settled.sort((a, b) => (a.endTime ?? 0) - (b.endTime ?? 0));
  for (const job of settled.slice(
    0,
    settled.length - MAX_RETAINED_SETTLED_JOBS,
  )) {
    jobs.delete(job.id);
  }
}

/** How a table's owner reacts to lifecycle events; delivery stays outside. */
export interface JobTableHooks {
  /** The retained set or one job's status changed (footer, listings). */
  onChanged?: () => void;
  /** A job settled through {@link JobTable.settle}. */
  onSettled?: (job: PwshJob) => void;
  /** A running job is being killed; the host runtime mirrors the cancel. */
  onKilled?: (job: PwshJob) => void;
}

/** Fields every job record starts with, before it runs. */
export interface NewJobOptions {
  id: string;
  command: string;
  cwd: string;
  sessionKey: string;
  instance?: string;
  ephemeral: boolean;
  startTime: number;
  timeoutSec: number;
  output?: string;
  intent?: string;
  resolveIntent?: () => string | undefined;
  /** The caller's controller when an in-flight run is adopted. */
  abortController?: AbortController;
}

/**
 * The record lifecycle shared by both runtimes: construction, the one
 * settlement fold, waiters, kill, and retention. Delivery and host
 * registration stay in the runtime that owns them, wired through
 * {@link JobTableHooks}.
 */
export class JobTable {
  readonly #jobs = new Map<string, PwshJob>();
  readonly #waiters = new WeakMap<PwshJob, number>();
  readonly #resolvers = new WeakMap<PwshJob, (job: PwshJob) => void>();
  readonly #hooks: JobTableHooks;

  constructor(hooks: JobTableHooks = {}) {
    this.#hooks = hooks;
  }

  add(options: NewJobOptions): PwshJob {
    const settled = Promise.withResolvers<PwshJob>();
    const job: PwshJob = {
      id: options.id,
      command: options.command,
      sessionKey: options.sessionKey,
      instance: options.instance,
      ephemeral: options.ephemeral,
      cwd: options.cwd,
      startTime: options.startTime,
      timeoutSec: options.timeoutSec,
      status: "running",
      output: options.output ?? "",
      intent: options.intent,
      resolveIntent: options.resolveIntent,
      abortController: options.abortController ?? new AbortController(),
      settled: settled.promise,
    };
    this.#resolvers.set(job, settled.resolve);
    this.#jobs.set(job.id, job);
    this.#hooks.onChanged?.();
    return job;
  }

  /** Move a record under the host's id (registration can answer after the body starts). */
  rekey(job: PwshJob, id: string): void {
    if (job.id === id) return;
    this.#jobs.delete(job.id);
    job.id = id;
    this.#jobs.set(id, job);
    this.#hooks.onChanged?.();
  }

  /** Drop a record that was never queued (registration refused it). */
  remove(job: PwshJob): void {
    this.#jobs.delete(job.id);
    this.#hooks.onChanged?.();
  }

  get(id: string): PwshJob | undefined {
    return this.#jobs.get(id);
  }

  list(): PwshJob[] {
    return Array.from(this.#jobs.values());
  }

  runningCount(): number {
    let running = 0;
    for (const job of this.#jobs.values()) {
      if (job.status === "running") running += 1;
    }
    return running;
  }

  hasWaiter(job: PwshJob): boolean {
    return (this.#waiters.get(job) ?? 0) > 0;
  }

  /** Fold a finished run into its record; this is the one settlement path. */
  settle(job: PwshJob, res: PwshRunResult, aborted: boolean): void {
    finishPwshJob(job, res, aborted);
    this.#finish(job);
  }

  /** Record a thrown run as the job's failure (a killed job keeps its status). */
  fail(job: PwshJob, error: unknown): void {
    if (job.status !== "killed") {
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
    }
    this.#finish(job);
  }

  #finish(job: PwshJob): void {
    job.endTime = Date.now();
    this.#resolvers.get(job)?.(job);
    this.#hooks.onSettled?.(job);
    this.prune();
    this.#hooks.onChanged?.();
  }

  /**
   * Block until the job settles, the budget elapses, or `signal` aborts. A
   * waiter suppresses nothing by itself: the runtime's delivery hook reads
   * {@link hasWaiter} at settlement.
   */
  async wait(
    id: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ job: PwshJob; outcome: PwshWaitOutcome } | undefined> {
    const job = this.#jobs.get(id);
    if (!job) return undefined;
    this.#waiters.set(job, (this.#waiters.get(job) ?? 0) + 1);
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (job.status !== "running") return { job, outcome: "settled" };
      const aborted = new Promise<"aborted">((resolve) => {
        if (signal?.aborted) {
          resolve("aborted");
          return;
        }
        if (!signal) return;
        onAbort = () => resolve("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const timedOut = new Promise<"timeout">((resolve) => {
        if (!Number.isFinite(timeoutMs)) return;
        timer = setTimeout(() => resolve("timeout"), Math.max(0, timeoutMs));
      });
      const outcome = await Promise.race([
        job.settled.then(() => "settled" as const),
        aborted,
        timedOut,
      ]);
      return { job, outcome };
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      const remaining = (this.#waiters.get(job) ?? 1) - 1;
      if (remaining > 0) this.#waiters.set(job, remaining);
      else this.#waiters.delete(job);
    }
  }

  kill(id: string): PwshJob | undefined {
    const job = this.#jobs.get(id);
    if (!job) return undefined;
    if (job.status === "running") {
      job.status = "killed";
      job.abortController.abort();
      job.endTime = Date.now();
      this.#hooks.onKilled?.(job);
      this.#hooks.onChanged?.();
    }
    return job;
  }

  disposeAll(): void {
    for (const job of this.#jobs.values()) {
      if (job.status !== "running") continue;
      job.status = "killed";
      job.abortController.abort();
      job.endTime = Date.now();
      this.#hooks.onKilled?.(job);
    }
    this.#jobs.clear();
    this.#hooks.onChanged?.();
  }

  /** Drop the oldest settled records, protecting a record a waiter still needs. */
  prune(): void {
    pruneSettledJobs(this.#jobs, (job) => this.hasWaiter(job));
  }
}

export interface StartJobOptions {
  command: string;
  cwd: string;
  /** Named instance to run on; absent starts a private one-shot worker. */
  instance?: string;
  intent?: string;
  resolveIntent?: () => string | undefined;
  env?: Record<string, string>;
  format?: "text" | "json";
  width?: number;
  timeoutSec?: number;
}

/** Marker per job status, matching the card's status language (`card.ts`). */
const JOB_MARKERS: Record<PwshJobStatus, string> = {
  running: "●",
  completed: "✓",
  failed: "✗",
  killed: "◼",
};

/** Settled jobs listed by {@link jobsReport}. */
const RECENT_JOB_ROWS = 5;

/** Label budget in the listing, so one long command cannot flood the notice. */
const JOB_LABEL_CHARS = 60;

/** Whole/partial seconds, the same granularity the job card shows. */
function formatJobDuration(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** Display label for one job: the declared intent, else its first command line. */
export function jobLabel(job: PwshJob): string {
  const declared = job.intent?.trim() || job.resolveIntent?.()?.trim();
  // The intent and the command are both model-authored, and this label is drawn
  // in the `/pwsh` notice, the host jobs sheet, and the completion card — none of
  // which run the card's sanitizer, so strip control sequences here at the source.
  if (declared) return sanitizeTerminalText(declared);
  return sanitizeTerminalText(job.command.split("\n", 1)[0]?.trim() || job.id);
}

/** Terminal word for a job: timeout and death read differently from `failed`. */
export function jobOutcome(job: PwshJob): string {
  if (job.timedOut) return "timed out";
  if (job.dead) return "died";
  return job.status;
}

/**
 * Completion text for one settled job: status, duration, exit code, output,
 * error. `maxChars` caps the inlined output — the private manager passes its
 * prompt cap; host-backed delivery passes none and lets the host spill an
 * oversized payload to an artifact.
 */
export function jobResultText(job: PwshJob, maxChars?: number): string {
  const durationSec = (
    ((job.endTime ?? Date.now()) - job.startTime) /
    1000
  ).toFixed(1);
  const trimmedOutput = job.output.trim();
  let outputSection: string | undefined;
  if (trimmedOutput.length > 0) {
    if (maxChars != null && trimmedOutput.length > maxChars) {
      const tail = trimmedOutput.slice(-maxChars);
      outputSection = `Output (last ${maxChars} chars):\n${tail}\n... [output truncated (${trimmedOutput.length} chars total); inspect with { jobId: "${job.id}" }]`;
    } else {
      outputSection = `Output:\n${trimmedOutput}`;
    }
  }
  return [
    `PowerShell background job '${job.id}' ${jobOutcome(job)} (${durationSec}s).`,
    job.instance ? `Instance: ${job.instance}` : `Session: one-shot`,
    job.exitCode != null ? `Exit code: ${job.exitCode}` : undefined,
    outputSection,
    job.error?.trim() ? `Error:\n${job.error.trim()}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Compact character count, so a chatty job cannot widen the listing. */
function formatJobOutputChars(job: PwshJob): string {
  const chars = job.outputChars ?? job.output.length;
  if (chars < 1000) return `${chars} chars`;
  if (chars < 1_000_000) return `${(chars / 1000).toFixed(1)}k chars`;
  return `${(chars / 1_000_000).toFixed(1)}M chars`;
}

/**
 * One listing row: marker, id, status, elapsed time, live pid, output progress,
 * clamped label. The pid is what lets a caller correlate the job with an OS
 * process without guessing (`Get-Process -Id`), and output progress separates a
 * silently working job from a dead one.
 */
function jobRow(job: PwshJob, now: number, pids: readonly number[]): string {
  const label = jobLabel(job).replace(/\s+/g, " ");
  const shown =
    label.length > JOB_LABEL_CHARS
      ? `${label.slice(0, JOB_LABEL_CHARS - 3)}...`
      : label;
  const elapsed = (job.endTime ?? now) - job.startTime;
  const facts = [formatJobDuration(elapsed), `out ${formatJobOutputChars(job)}`];
  if (pids.length > 0) facts.splice(1, 0, `pid ${pids.join(",")}`);
  if (job.status === "running" && job.lastOutputAt != null) {
    facts.push(`last ${formatJobDuration(now - job.lastOutputAt)} ago`);
  }
  const target = job.instance ? ` on ${job.instance}` : "";
  return `  ${JOB_MARKERS[job.status]} ${job.id} ${jobOutcome(job)}${target} ${facts.join(" · ")} — ${shown}`;
}

/**
 * `/pwsh` listing: running jobs first, then the most recently settled ones.
 * One row per job — marker, id, elapsed time, live pid, output progress, label.
 * `pidsFor` is optional so pure formatting (tests, snapshots) needs no pool.
 */
export function jobsReport(
  jobs: readonly PwshJob[],
  now = Date.now(),
  pidsFor?: (job: PwshJob) => readonly number[],
): string {
  if (jobs.length === 0) {
    return 'No PowerShell background jobs. Start one with pwsh { command: "…", async: true }.';
  }
  const running = jobs.filter((job) => job.status === "running");
  const settled = jobs
    .filter((job) => job.status !== "running")
    .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0))
    .slice(0, RECENT_JOB_ROWS);
  const settledTotal = jobs.length - running.length;
  const lines = [
    `PowerShell jobs — ${running.length} running` +
      (settledTotal > 0 ? ` · ${settledTotal} settled retained` : ""),
  ];
  for (const job of [...running, ...settled]) {
    lines.push(jobRow(job, now, pidsFor?.(job) ?? []));
  }
  const hidden = settledTotal - settled.length;
  if (hidden > 0) lines.push(`  … ${hidden} older settled job(s) not shown`);
  return lines.join("\n");
}

export class PwshJobManager implements PwshJobsRuntime {
  readonly resultDelivery = "self" as const;
  readonly #table: JobTable;
  readonly #pool: PwshSessionPool;
  #pi?: ExtensionAPI;
  #jobsChanged?: () => void;

  constructor(pool: PwshSessionPool, pi?: ExtensionAPI) {
    this.#pool = pool;
    this.#pi = pi;
    const table = new JobTable({
      onChanged: () => this.#jobsChanged?.(),
      onSettled: (job) => {
        // A killed job stays silent, a waiter that consumed the result
        // suppresses the aside, and the record remains inspectable until
        // retention prunes it.
        if (
          job.status !== "killed" &&
          !table.hasWaiter(job) &&
          this.#pi?.sendMessage
        ) {
          this.#deliverCompletion(job);
        }
      },
      onKilled: (job) => this.#pool.dispose(job.sessionKey),
    });
    this.#table = table;
  }

  setExtensionApi(pi: ExtensionAPI): void {
    this.#pi = pi;
  }

  /**
   * Notified whenever the retained job set or a job's status changes — the
   * footer count and the `/pwsh` listing read the pool on demand, so they only
   * need a nudge to refresh.
   */
  setJobsChangedListener(listener: (() => void) | undefined): void {
    this.#jobsChanged = listener;
  }

  generateJobId(): string {
    const randomHex = Math.random().toString(16).slice(2, 10);
    return `pwsh_${randomHex}`;
  }

  getJob(id: string): PwshJob | undefined {
    return this.#table.get(id);
  }

  listJobs(): PwshJob[] {
    return this.#table.list();
  }

  pidsFor(job: PwshJob): readonly number[] {
    return this.#pool.pidFor(job.sessionKey);
  }

  startJob(options: StartJobOptions): PwshJob {
    if (this.#table.runningCount() >= MAX_RUNNING_JOBS) {
      throw new Error(
        `Background job limit reached (${MAX_RUNNING_JOBS}). Wait for running jobs to finish or kill one.`,
      );
    }
    const id = this.generateJobId();
    const sessionKey = options.instance
      ? namedInstanceKey(options.instance)
      : `async:${id}`;
    const job = this.#table.add({
      id,
      command: options.command,
      cwd: options.cwd,
      sessionKey,
      instance: options.instance,
      ephemeral: options.instance === undefined,
      startTime: Date.now(),
      timeoutSec: options.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      intent: options.intent,
      resolveIntent: options.resolveIntent,
    });

    // Launch worker execution asynchronously in the background.
    void runPwshJob(
      this.#table,
      job,
      this.#pool,
      options,
      job.abortController.signal,
    );

    return job;
  }

  /**
   * Take over a running foreground command. The record reuses the caller's
   * abort controller (killing the command is the caller's mechanism) and
   * settles when the caller folds the finished run into it, so delivery and
   * retention behave exactly as for a started job.
   */
  adoptJob(options: AdoptJobOptions): PwshJob | undefined {
    // Same cap as a started job: the caller keeps its foreground wait instead.
    if (this.#table.runningCount() >= MAX_RUNNING_JOBS) return undefined;
    const job = this.#table.add({
      id: this.generateJobId(),
      command: options.command,
      cwd: options.cwd,
      sessionKey: options.sessionKey,
      instance: options.instance,
      ephemeral: options.ephemeral,
      startTime: options.startTime,
      timeoutSec: options.timeoutSec,
      output: options.output,
      intent: options.intent,
      resolveIntent: options.resolveIntent,
      abortController: options.abortController,
    });
    void options.completion.then(
      (res) =>
        this.#table.settle(job, res, options.abortController.signal.aborted),
      (error: unknown) => this.#table.fail(job, error),
    );
    return job;
  }

  killJob(id: string): PwshJob | undefined {
    return this.#table.kill(id);
  }

  /**
   * Block until the job settles, `timeoutMs` elapses, or `signal` aborts.
   * While a waiter is attached the completion aside is suppressed: the waiter
   * returns the result itself, so the model never receives it twice. A timeout
   * or abort detaches immediately, so a later completion still delivers.
   */
  async waitJob(
    id: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ job: PwshJob; outcome: PwshWaitOutcome } | undefined> {
    return this.#table.wait(id, signal, timeoutMs);
  }

  disposeAll(): void {
    this.#table.disposeAll();
  }

  #deliverCompletion(job: PwshJob): void {
    const durationMs = (job.endTime ?? Date.now()) - job.startTime;
    const cleanLabel = jobLabel(job).replace(/\s+/g, " ").trim();
    const label =
      cleanLabel.length > 40 ? `${cleanLabel.slice(0, 37)}...` : cleanLabel;

    try {
      this.#pi?.sendMessage(
        {
          customType: "async-result",
          content: jobResultText(job, MAX_DELIVERY_OUTPUT_CHARS),
          // `display: false` is the payload default, and the host paints an
          // `async-result` message only when it is set (`ui-helpers.ts`:
          // `if (message.display)`), so without it the completion reached the
          // model but never the transcript. `display: true` reuses the host's
          // native "Background job completed" card.
          display: true,
          details: {
            jobId: job.id,
            type: "pwsh",
            label,
            durationMs,
          },
        },
        {
          deliverAs: "aside",
          triggerTurn: true,
        },
      );
    } catch {
      // Best-effort delivery; host session might be tearing down
    }
  }
}
