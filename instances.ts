/**
 * Named-instance verbs: list, inspect, kill, restart.
 *
 * Both surfaces drive these verbs — the tool's `action: "instances" / "info" /
 * "kill" / "restart"` for the model, and `/pwsh` for the human. Keeping the
 * rules *and* their wording here is what stops the two surfaces from drifting;
 * each surface only adapts the result (tool details vs. a notification).
 */
import { type PwshJob, type PwshJobsRuntime } from "./job";
import {
  MAX_NAMED_INSTANCES,
  type PwshInstanceSnapshot,
} from "./session";

/** The pool capability the verbs need; `PwshSessionPool` satisfies it. */
export interface InstanceSource {
  instance(name: string): PwshInstanceSnapshot | undefined;
  listInstances(): readonly PwshInstanceSnapshot[];
  killInstance(name: string): PwshInstanceSnapshot | undefined;
  restartInstance(
    name: string,
    cwd: string,
  ): Promise<{
    session: { readonly pid?: number };
    previousPid?: number;
    created: boolean;
  }>;
}

/** One management verb; the name is the identity of a named instance. */
export type InstanceVerb =
  | { kind: "list" }
  | { kind: "info"; name: string }
  | { kind: "kill"; name: string }
  | { kind: "restart"; name: string };

/** Text plus the facts a surface may lift into tool details. */
export interface InstanceVerbResult {
  text: string;
  isError?: boolean;
  pid?: number;
}

/** Relative age for instance listings: `5s ago`, `2m ago`, `3.5h ago`. */
function formatAgo(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${(min / 60).toFixed(1)}h ago`;
}

/** Running job that currently owns `key`, from a job list. */
export function runningJobFor(
  jobs: readonly PwshJob[],
  key: string,
): PwshJob | undefined {
  return jobs.find((job) => job.status === "running" && job.sessionKey === key);
}

/** Running job that currently owns `key`, from a runtime (or none). */
export function holderFor(
  runtime: Pick<PwshJobsRuntime, "listJobs"> | undefined,
  key: string,
): PwshJob | undefined {
  return runningJobFor(runtime?.listJobs() ?? [], key);
}

/** The one wording for a name that was never created. */
export function missingInstanceText(name: string): string {
  return `Instance '${name}' does not exist. Named instances are created by a call that passes instance: "${name}" with a command.`;
}

/** The one wording for a named instance occupied by a command or job. */
export function busyInstanceText(
  name: string,
  holder: PwshJob | undefined,
): string {
  return `Instance '${name}' is busy with ${holder ? `job '${holder.id}'` : "another command"}; wait for it, kill the job, or use another instance.`;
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
    const holder = runningJobFor(jobs, instance.key);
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

/** Run one management verb; the caller only adapts the result to its surface. */
export async function runInstanceVerb(
  source: InstanceSource,
  runtime: Pick<PwshJobsRuntime, "listJobs">,
  verb: InstanceVerb,
): Promise<InstanceVerbResult> {
  if (verb.kind === "list") {
    return {
      text: formatInstancesReport(source.listInstances(), runtime.listJobs()),
    };
  }
  const snapshot = source.instance(verb.name);
  if (!snapshot) {
    return { text: missingInstanceText(verb.name), isError: true };
  }
  const holder = holderFor(runtime, snapshot.key);
  if (verb.kind === "info") {
    return { text: formatInstanceReport(snapshot, holder), pid: snapshot.pid };
  }
  if (snapshot.state === "running") {
    return { text: busyInstanceText(verb.name, holder), isError: true };
  }
  if (verb.kind === "kill") {
    const killed = source.killInstance(verb.name);
    if (!killed) {
      return { text: missingInstanceText(verb.name), isError: true };
    }
    return {
      text: `Killed instance '${verb.name}' (pid ${killed.pid ?? "gone"}). The name is free; the next call that uses it starts a fresh instance.`,
      pid: killed.pid,
    };
  }
  const restarted = await source.restartInstance(verb.name, snapshot.cwd);
  const transition =
    restarted.previousPid == null
      ? `pid ${restarted.session.pid ?? "none"}`
      : `pid ${restarted.previousPid} → ${restarted.session.pid ?? "none"}`;
  return {
    text: `Restarted instance '${verb.name}' (${transition}). State (variables, modules, location) was reset.`,
    pid: restarted.session.pid,
  };
}