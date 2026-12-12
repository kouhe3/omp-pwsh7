/**
 * The `/pwsh` surface: footer status, host event wiring, and the command
 * handler. The tool module keeps schema, dispatch, and the render hooks; this
 * module owns everything the human sees about jobs and instances.
 *
 * The handlers only adapt: instance management goes through `runInstanceVerb`,
 * jobs through the runtime, settings through `settings.ts`. The surface holds
 * the one piece of state only it needs — which UI context owns the footer slot.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolExecutionStartEvent,
} from "@oh-my-pi/pi-coding-agent";
import {
  PWSH_COMMAND_USAGE,
  SETTINGS_UNAVAILABLE_TEXT,
  formatBackgroundReport,
  formatThresholdReport,
  parsePwshCommand,
  pwshArgumentCompletions,
} from "./command";
import { runInstanceVerb } from "./instances";
import { jobsReport, type PwshJobsRuntime } from "./job";
import type { JobsRuntimeContext } from "./jobs-runtime";
import {
  describeAutoBackground,
  setAutoBackgroundEnabled,
  setAutoBackgroundThresholdMs,
  settingsScopeOf,
} from "./settings";
import type { PwshSessionPool } from "./session";

/** Footer key for the pwsh job count. One key per extension feature. */
const JOBS_STATUS_KEY = "pwsh-jobs";

export interface JobsSurfaceDeps {
  pi: ExtensionAPI;
  pool: PwshSessionPool;
  getRuntime: (ctx?: JobsRuntimeContext) => PwshJobsRuntime;
  /** Register the refresh hook with the runtime source. */
  setChangedListener?: (listener: (() => void) | undefined) => void;
  /**
   * Called for every pwsh `tool_execution_start`. The tool uses it to record the
   * call's intent; the surface itself only refreshes the footer.
   */
  onCallStart?: (event: ToolExecutionStartEvent, ctx: ExtensionContext) => void;
}

export interface JobsSurface {
  /** Wire the event listeners and the `/pwsh` command onto the host. */
  install(): void;
  /** Refresh the footer job count from the current runtime. */
  refresh(ctx?: ExtensionContext): void;
}

export function createJobsSurface(deps: JobsSurfaceDeps): JobsSurface {
  const { pi, pool, getRuntime, onCallStart } = deps;
  /**
   * Live UI context, captured from the first tool event. Hook status is
   * push-based — the host renders the last string it was handed and polls
   * nothing — so the context is kept to refresh the footer when a job settles
   * with no tool event of its own.
   */
  let statusCtx: ExtensionContext | undefined;

  const refresh = (ctx?: ExtensionContext): void => {
    // Only a UI-bearing context may own the footer slot. A subagent session
    // reports `hasUI: false` against a no-op UI (`runner.ts`:
    // `#uiContext !== noOpUIContext`); letting it overwrite the slot would
    // freeze the interactive footer, because the reset a settling job writes
    // would land on that no-op UI.
    if (ctx?.hasUI === true) statusCtx = ctx;
    const ui = statusCtx?.ui;
    if (!ui) return;
    const running =
      getRuntime().listJobs().filter((job) => job.status === "running").length;
    ui.setStatus(
      JOBS_STATUS_KEY,
      running > 0 ? `pwsh ${running} running` : undefined,
    );
  };

  const runCommand = async (
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> => {
    refresh(ctx);
    const command = parsePwshCommand(args ?? "");
    const scope = settingsScopeOf(pi);
    const notify = (text: string) => ctx.ui.notify(text, "info");
    const manager = getRuntime(ctx);
    switch (command.kind) {
      case "jobs":
        {
          const jobs = manager.listJobs();
          const roster = await runInstanceVerb(pool, manager, {
            kind: "list",
          });
          notify(
            [
              jobsReport(jobs, Date.now(), (job) => manager.pidsFor(job)),
              roster.text,
            ].join("\n\n"),
          );
        }
        return;
      case "killJob": {
        const job = manager.getJob(command.jobId);
        if (!job) {
          notify(`Job '${command.jobId}' not found.`);
          return;
        }
        if (job.status !== "running") {
          notify(`Job '${job.id}' is not running (status: ${job.status}).`);
          return;
        }
        manager.killJob(job.id);
        notify(
          job.instance
            ? `Killed job '${job.id}'; instance '${job.instance}' was reset and will start empty on its next use.`
            : `Killed job '${job.id}'.`,
        );
        return;
      }
      case "help":
        notify(PWSH_COMMAND_USAGE);
        return;
      case "instances":
        notify(
          (await runInstanceVerb(pool, manager, { kind: "list" })).text,
        );
        return;
      case "info":
        notify(
          (
            await runInstanceVerb(pool, manager, {
              kind: "info",
              name: command.name,
            })
          ).text,
        );
        return;
      case "killInstance":
        notify(
          (
            await runInstanceVerb(pool, manager, {
              kind: "kill",
              name: command.name,
            })
          ).text,
        );
        return;
      case "restartInstance":
        notify(
          (
            await runInstanceVerb(pool, manager, {
              kind: "restart",
              name: command.name,
            })
          ).text,
        );
        return;
      case "showBackground":
      case "setBackground": {
        if (
          command.kind === "setBackground" &&
          !setAutoBackgroundEnabled(scope, command.enabled)
        ) {
          notify(SETTINGS_UNAVAILABLE_TEXT);
          return;
        }
        // Read back rather than echoing the argument, so the report shows what
        // the layers resolved (a project config can still outrank the global
        // write).
        notify(formatBackgroundReport(describeAutoBackground(scope)));
        return;
      }
      case "showThreshold":
      case "setThreshold":
      case "resetThreshold": {
        if (
          command.kind !== "showThreshold" &&
          !setAutoBackgroundThresholdMs(
            scope,
            command.kind === "setThreshold" ? command.thresholdMs : undefined,
          )
        ) {
          notify(SETTINGS_UNAVAILABLE_TEXT);
          return;
        }
        notify(formatThresholdReport(describeAutoBackground(scope)));
        return;
      }
      case "needsName":
        notify(
          `Missing instance name for /pwsh ${command.action}.\n\n${PWSH_COMMAND_USAGE}`,
        );
        return;
      case "needsJobId":
        notify(
          `Missing job id for /pwsh ${command.action}.\n\n${PWSH_COMMAND_USAGE}`,
        );
        return;
      case "unknown":
        notify(
          `Unknown /pwsh argument '${command.token}'.\n\n${PWSH_COMMAND_USAGE}`,
        );
        return;
    }
  };

  const install = (): void => {
    // The listener outlives the runtime it was installed on: `refresh` reads
    // whatever runtime is current, so a later host-backed swap keeps the footer
    // live.
    deps.setChangedListener?.(() => refresh());
    // The `typeof` guards keep the test stubs working: `definePwshTool` is also
    // called with a schema-only host object, where neither bus exists.
    if (typeof pi.on === "function") {
      pi.on(
        "tool_execution_start",
        (event: ToolExecutionStartEvent, ctx: ExtensionContext) => {
          if (event.toolName !== "pwsh") return;
          onCallStart?.(event, ctx);
          refresh(ctx);
        },
      );
      pi.on("tool_execution_end", (event, ctx) => {
        if (event.toolName === "pwsh") refresh(ctx);
      });
    }
    if (typeof pi.registerCommand === "function") {
      // `/pwsh` is both the jobs listing and the tool's settings surface: the
      // `/settings` panel cannot show settings an extension registered (see
      // `command.ts`), so the mode switch and the threshold are edited here.
      pi.registerCommand("pwsh", {
        description:
          "List PowerShell jobs or named instances, manage an instance, or configure auto-backgrounding (/pwsh instances, /pwsh restart <name>, /pwsh background on|off)",
        getArgumentCompletions: (prefix: string) =>
          pwshArgumentCompletions(prefix ?? ""),
        handler: runCommand,
      });
    }
  };

  return { install, refresh };
}