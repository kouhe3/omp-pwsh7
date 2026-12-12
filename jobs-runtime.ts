/**
 * The background-job runtime in use for this extension process.
 *
 * Stock omp exposes no async-job surface, so jobs live in the private
 * {@link PwshJobManager}. A session that hands `ctx.asyncJobs` a full surface
 * (register + cancel) upgrades to {@link HostPwshJobs} — but only while no job
 * is in flight, so an upgrade can never orphan a record. The selection state
 * lives here, not as loose singletons in the tool module.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { HostPwshJobs, hostAsyncJobs } from "./host-jobs";
import { PwshJobManager, type PwshJobsRuntime } from "./job";
import type { PwshSessionPool } from "./session";

/**
 * The subset of the host context runtime selection reads. Declared structurally
 * because `asyncJobs` exists only on patched omp — the published
 * `ExtensionContext` this extension compiles against has no such field, and a
 * stock session never sets it.
 */
export type JobsRuntimeContext = ExtensionContext | { asyncJobs?: unknown };

let pool: PwshSessionPool | undefined;
let pi: ExtensionAPI | undefined;
let runtime: PwshJobsRuntime | null = null;
let changedListener: (() => void) | undefined;

/** Bind the extension's pool and host handle; called by `definePwshTool`. */
export function configureJobsRuntime(
  nextPool: PwshSessionPool,
  nextPi?: ExtensionAPI,
): void {
  pool = nextPool;
  if (nextPi) pi = nextPi;
  if (pi && runtime instanceof PwshJobManager) runtime.setExtensionApi(pi);
}

/**
 * The runtime in use, created on the first call that carries a context (or the
 * first read). A later host-backed surface upgrades the private runtime while
 * it holds no jobs.
 */
export function getJobsRuntime(ctx?: JobsRuntimeContext): PwshJobsRuntime {
  if (!pool) throw new Error("jobs runtime used before configureJobsRuntime");
  const host = hostAsyncJobs(ctx);
  if (!runtime) {
    runtime = create(host);
  } else if (
    host &&
    runtime.resultDelivery === "self" &&
    runtime.listJobs().length === 0
  ) {
    runtime = create(host);
  }
  // The private manager delivers its own asides, so it needs the API handle; a
  // runtime created before the host handle was known must still be injected.
  if (pi && runtime instanceof PwshJobManager) runtime.setExtensionApi(pi);
  return runtime;
}

/** The footer and listings refresh through this hook; it survives a swap. */
export function setJobsChangedListener(
  listener: (() => void) | undefined,
): void {
  changedListener = listener;
  runtime?.setJobsChangedListener(listener);
}

/** Drop every record and forget the runtime (session shutdown, tests). */
export function resetJobsRuntime(): void {
  runtime?.disposeAll();
  runtime = null;
}

function create(host: ReturnType<typeof hostAsyncJobs>): PwshJobsRuntime {
  if (!pool) throw new Error("jobs runtime used before configureJobsRuntime");
  const next: PwshJobsRuntime = host
    ? new HostPwshJobs(host, pool)
    : new PwshJobManager(pool, pi);
  next.setJobsChangedListener(changedListener);
  return next;
}