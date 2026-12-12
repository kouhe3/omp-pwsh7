import { expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { definePwshTool, runPwsh } from "./pwsh-tool";
import {
  MAX_NAMED_INSTANCES,
  PwshSessionPool,
  namedInstanceKey,
} from "./session";
import { getHighlighterInstance, highlightPowerShell } from "./syntax";

// Every test here drives a real `pwsh` process; a restart case is a spawn, a
// taskkill (1.5s grace) and another spawn, which overruns bun's 5s default on a
// busy machine while asserting nothing extra about speed.
setDefaultTimeout(30_000);

const schema = () => ({
  describe() {
    return this;
  },
  optional() {
    return this;
  },
});

const zStub = {
  string: schema,
  number: schema,
  enum: schema,
  object: schema,
  record: schema,
  boolean: schema,
};

/** Params of the `tool_execution_start` event the tool subscribes to. */
interface StartEventStub {
  toolCallId: string;
  args: unknown;
  intent?: string;
}

/**
 * Host stub exposing the registration surface `definePwshTool` touches at load:
 * the schema builder and the event bus. `fireStart` replays
 * `tool_execution_start` for `pwsh` with a live-ish context. The command
 * registry is exercised in `pwsh-async.test.ts`.
 */
function makePi() {
  const starts: Array<(event: unknown, ctx: unknown) => void> = [];
  return {
    zod: zStub,
    on(event: string, handler: (event: unknown, ctx: unknown) => void) {
      if (event === "tool_execution_start") starts.push(handler);
    },
    fireStart(event: StartEventStub) {
      for (const handler of starts) {
        handler(
          { toolName: "pwsh", ...event },
          // Interactive-host shape: a UI context is the only one allowed to own
          // the footer slot (`pwsh-tool.ts` `refreshJobsStatus`).
          { hasUI: true, ui: { setStatus() {} } },
        );
      }
    },
  };
}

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

/** Rows as the terminal reads them: every ANSI sequence stripped. */
function plainRows(rows: readonly string[]): string[] {
  return rows.map((row) => Bun.stripANSI(row));
}

function renderCommand(command: string, width: number): string[] {
  const tool = definePwshTool({ zod: zStub } as never);
  // Card assertions describe the completed-args state; the pending row is covered separately.
  return tool
    .renderCall({ command }, { argsComplete: true }, theme)
    .render(width);
}

test("renders the complete long command instead of replacing its tail with an ellipsis", () => {
  const command = `Write-Output ${"x".repeat(150)}`;
  const rows = renderCommand(command, 80);
  // Row 0 is the title, row 1 its rule; every row after them is a command row
  // behind the 2-cell prompt gutter (`❯ ` on the first, blanks under it).
  const commandRows = plainRows(rows.slice(2)).map((row) => row.slice(2));

  expect(rows.join("\n")).not.toContain("…");
  // Wrapping breaks at a space, so the space at a row boundary is spent on the
  // break; every other character must still be there, in order.
  const squash = (text: string) => text.replaceAll(" ", "");
  expect(squash(commandRows.join(""))).toBe(squash(command));
});

test("renders multi-line here-string commands completely when expanded", () => {
  const command = String.raw`$json = @"
{
  "a": 1
}
"@
Invoke-RestMethod -Method Post -Uri https://example.com/api -Body $json`;
  const tool = definePwshTool({ zod: zStub } as never);
  const ansi = /\x1b\[[0-9;]*m/g;
  const collapsed = tool
    .renderCall({ command }, { argsComplete: true }, theme)
    .render(80)
    .join("\n")
    .replace(ansi, "");
  const expanded = tool
    .renderCall({ command }, { argsComplete: true, expanded: true }, theme)
    .render(80)
    .join("\n")
    .replace(ansi, "");

  expect(collapsed).toContain("more lines (ctrl+o to expand)");
  expect(expanded).not.toContain("more lines (ctrl+o to expand)");
  expect(expanded).toContain('"@');
  expect(expanded).toContain("Invoke-RestMethod -Method Post");
});

test("keeps the complete reported command tail visible after wrapping", () => {
  const command =
    "$items = 1..8 | ForEach-Object { Start-Sleep -Milliseconds 500; [pscustomobject]@{Step = $_; Timestamp = Get-Date -Format 'HH:mm:ss.fff'} }; $items | Format-Table -AutoSize | Out-String";
  const tool = definePwshTool({ zod: zStub } as never);
  const rendered = tool
    .renderResult(
      {
        details: {
          state: "completed",
          cwd: ".",
          sessionKey: ".",
          format: "text",
          timeoutSec: 30,
          exitCode: 0,
          output: "ok",
          wallTimeMs: 1,
        },
      },
      {},
      theme,
      { command },
    )
    .render(80)
    .join("\n");

  expect(rendered).not.toContain("…");
  expect(rendered).toContain("Out-String");
});

test("uses normal optional property names in the public tool schema", () => {
  const objectShapes: Array<Record<string, unknown>> = [];
  const node = () => ({
    optional() {
      return this;
    },
    describe() {
      return this;
    },
  });
  const z = {
    string: node,
    number: node,
    enum: node,
    boolean: node,
    object(shape: Record<string, unknown>) {
      objectShapes.push(shape);
      return node();
    },
    record: (..._args: unknown[]) => node(),
  };

  definePwshTool({ zod: z } as never);
  expect(Object.keys(objectShapes.at(-1)!)).toEqual([
    "i",
    "command",
    "async",
    "jobId",
    "action",
    "cwd",
    "env",
    "format",
    "width",
    "timeout",
    "instance",
    "restart",
  ]);
});
test("defines env as a dynamic string record", () => {
  let recordArgs: unknown[] | undefined;
  const objectShapes: Array<Record<string, unknown>> = [];
  const node = () => ({
    optional() {
      return this;
    },
    describe() {
      return this;
    },
  });
  const stringSchema = node();
  const z = {
    string: () => stringSchema,
    number: node,
    enum: node,
    boolean: node,
    object(shape: Record<string, unknown>) {
      objectShapes.push(shape);
      return node();
    },
    record(...args: unknown[]) {
      recordArgs = args;
      return node();
    },
  };

  definePwshTool({ zod: z } as never);
  expect(recordArgs).toHaveLength(2);
  expect(recordArgs?.[0]).toBe(stringSchema);
  expect(recordArgs?.[1]).toBe(stringSchema);
  expect(objectShapes.every((shape) => !Object.hasOwn(shape, "[string]"))).toBe(
    true,
  );
});

test("preserves deeply nested objects in JSON format", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const session = pool.getOrCreate(`json-depth-${Date.now()}`, process.cwd());
    const result = await session.run(
      {
        code: "$v = [pscustomobject]@{ Value = 'preserve-me' }; 1..12 | ForEach-Object { $v = [pscustomobject]@{ Level = $_; Child = $v } }; [pscustomobject]@{ Name = 'root'; Icons = $v }",
        format: "json",
      },
      { timeoutMs: 30_000 },
    );
    expect(result.response?.error ?? null).toBeNull();
    const value = JSON.parse(result.response?.output ?? "null") as {
      Name: string;
      Icons: { Child: { Child: unknown } };
    };
    expect(value.Name).toBe("root");
    expect(value.Icons.Child.Child).not.toBe("@{Level=4; Child=}");
    expect(JSON.stringify(value)).toContain("preserve-me");
  } finally {
    pool.disposeAll();
  }
});
test("restores overridden environment variables and removes temporary variables", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const existingName = `OMP_PWSH_ENV_EXISTING_${suffix}`;
  const missingName = `OMP_PWSH_ENV_MISSING_${suffix}`;
  const session = pool.getOrCreate(`env-restore-${suffix}`, process.cwd());
  const readEnv = (name: string) =>
    `$item = Get-Item -Path ('Env:' + '${name}') -ErrorAction SilentlyContinue; if ($null -eq $item) { 'missing' } else { [string]$item.Value }`;

  try {
    const initialized = await session.run(
      {
        code: `Set-Item -Path ('Env:' + '${existingName}') -Value 'original-value'; Remove-Item -Path ('Env:' + '${missingName}') -ErrorAction SilentlyContinue; ${readEnv(existingName)}`,
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(initialized.response?.output?.trim()).toBe("original-value");

    const overridden = await session.run(
      {
        code: readEnv(existingName),
        env: { [existingName]: "temporary-value" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(overridden.response?.output?.trim()).toBe("temporary-value");

    const restored = await session.run(
      { code: readEnv(existingName), format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(restored.response?.output?.trim()).toBe("original-value");

    const temporary = await session.run(
      {
        code: readEnv(missingName),
        env: { [missingName]: "temporary-missing" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(temporary.response?.output?.trim()).toBe("temporary-missing");

    const removed = await session.run(
      { code: readEnv(missingName), format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(removed.response?.output?.trim()).toBe("missing");
  } finally {
    pool.disposeAll();
  }
});

test("restores the environment snapshot when request code overwrites runner state", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const name = `OMP_PWSH_ENV_STATE_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const session = pool.getOrCreate(`env-state-restore-${name}`, process.cwd());
  const readEnv = `Get-Item -Path ('Env:' + '${name}') | Select-Object -ExpandProperty Value`;

  try {
    await session.run(
      {
        code: `Set-Item -Path ('Env:' + '${name}') -Value 'original-value'`,
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    const overridden = await session.run(
      {
        code: `$envState = @(); ${readEnv}`,
        env: { [name]: "temporary-value" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(overridden.response?.output?.trim()).toBe("temporary-value");

    const restored = await session.run(
      { code: readEnv, format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(restored.response?.output?.trim()).toBe("original-value");
  } finally {
    pool.disposeAll();
  }
});

test("does not expose any restore handle to request code", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const name = `OMP_PWSH_RESTORE_HANDLE_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const session = pool.getOrCreate(`env-restore-handle-${name}`, process.cwd());
  const readEnv = `Get-Item -Path ('Env:' + '${name}') -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Value`;

  try {
    await session.run(
      {
        code: `Set-Item -Path ('Env:' + '${name}') -Value 'original-value'`,
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    const attempted = await session.run(
      {
        code: `
$ErrorActionPreference = 'SilentlyContinue'
$names = 'restoreDispatcher', 'restoreEnv', 'restoreStateModule', 'requestModule'
foreach ($candidateName in $names) {
    $candidate = Get-Variable -Name $candidateName -ValueOnly -ErrorAction SilentlyContinue
    if ($null -ne $candidate) {
        & $candidate -SetSnapshot @()
        throw "restore handle is visible to request code: $candidateName"
    }
}
$ErrorActionPreference = 'Continue'
${readEnv}`,
        env: { [name]: "temporary-value" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(attempted.response?.error ?? null).toBeNull();
    expect(attempted.response?.output?.trim()).toBe("temporary-value");

    const restored = await session.run(
      { code: readEnv, format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(restored.response?.output?.trim()).toBe("original-value");
  } finally {
    pool.disposeAll();
  }
});

test("does not carry a prior native exit code into an invalid env request", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const session = pool.getOrCreate(
    `env-invalid-exit-${Date.now()}`,
    process.cwd(),
  );

  try {
    const nativeFailure = await session.run(
      { code: "cmd /c exit 17", format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(nativeFailure.response?.exitCode).toBe(17);

    const invalid = await session.run(
      {
        code: "'must-not-run'",
        env: { "INVALID-ENV-KEY": "value" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(invalid.response?.error).toContain("invalid env key");
    expect(invalid.response?.exitCode ?? null).toBeNull();
    expect(invalid.response?.output ?? null).toBeNull();
  } finally {
    pool.disposeAll();
  }
});

test("restores an environment variable once for case-insensitive duplicate keys", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const session = pool.getOrCreate(
    `env-case-restore-${Date.now()}`,
    process.cwd(),
  );
  const readPath = "Get-Item Env:Path | Select-Object -ExpandProperty Value";

  try {
    const original = await session.run(
      { code: readPath, format: "text" },
      { timeoutMs: 30_000 },
    );
    const originalValue = original.response?.output?.trim();
    expect(originalValue).toBeTruthy();

    const overridden = await session.run(
      {
        code: readPath,
        env: { Path: "temporary-path", PATH: "temporary-path-upper" },
        format: "text",
      },
      { timeoutMs: 30_000 },
    );
    expect(overridden.response?.output?.trim()).toBe("temporary-path-upper");

    const restored = await session.run(
      { code: readPath, format: "text" },
      { timeoutMs: 30_000 },
    );
    expect(restored.response?.output?.trim()).toBe(originalValue);
  } finally {
    pool.disposeAll();
  }
});

test("streams text output before the command completes", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const updates: Array<{ text: string; elapsedMs: number }> = [];
    const started = Date.now();
    const result = await runPwsh(
      {
        command:
          "Write-Output 'first'; Start-Sleep -Milliseconds 600; Write-Output 'second'",
        cwd: process.cwd(),
        timeout: 10,
      },
      pool,
      (update) =>
        updates.push({
          text: update.content[0]?.text ?? "",
          elapsedMs: Date.now() - started,
        }),
    );

    const firstOutput = updates.find((update) => update.text.includes("first"));
    expect(firstOutput).toBeDefined();
    // The chunk must land inside the command's own 600ms sleep window, i.e. while
    // it is still running. Relative to the run's wall time so a slow machine scales
    // both sides instead of failing an absolute millisecond budget (this test used
    // to fail on a cold pwsh while passing in-suite).
    expect(firstOutput!.elapsedMs).toBeLessThan(
      Math.max(0, (result.details.wallTimeMs ?? 0) - 400),
    );
    expect(updates.at(-1)?.text).toContain("second");
    expect(result.text).toContain("first");
    expect(result.text).toContain("second");
  } finally {
    pool.disposeAll();
  }
});

test("keeps JSON output as one final document without streaming fragments", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const updates: string[] = [];
    const result = await runPwsh(
      {
        command: "1..2 | ForEach-Object { [pscustomobject]@{ Value = $_ } }",
        cwd: process.cwd(),
        format: "json",
      },
      pool,
      (update) => updates.push(update.content[0]?.text ?? ""),
    );

    expect(updates.some((update) => update.includes("Value"))).toBe(false);
    expect(JSON.parse(result.details.output ?? "null")).toEqual([
      { Value: 1 },
      { Value: 2 },
    ]);
  } finally {
    pool.disposeAll();
  }
});

test("preserves session state after a streamed command", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const session = pool.getOrCreate(
      `stream-state-${Date.now()}`,
      process.cwd(),
    );
    await session.run(
      { code: "$streamState = 42; Write-Output 'ready'", format: "text" },
      { timeoutMs: 10_000 },
    );
    const result = await session.run(
      { code: "$streamState", format: "text" },
      { timeoutMs: 10_000 },
    );

    expect(result.response?.output?.trim()).toBe("42");
  } finally {
    pool.disposeAll();
  }
});

test("restart swaps the process and drops the instance's state", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const instance = `restart-state-${Date.now()}`;
    const key = namedInstanceKey(instance);
    await runPwsh({ command: "$restartMarker = 'kept'", instance, cwd }, pool);
    const oldPid = pool.pidFor(key)[0];
    expect(oldPid).toBeGreaterThan(0);

    const result = await runPwsh(
      {
        command: "if ($restartMarker) { 'kept' } else { 'gone' }",
        instance,
        cwd,
        restart: true,
      },
      pool,
    );

    expect(result.isError).toBe(false);
    expect(result.text).toContain("gone");
    expect(result.text).toContain(
      `Instance '${instance}' restarted (pid ${oldPid} →`,
    );
    const newPid = pool.pidFor(key)[0];
    expect(newPid).toBeGreaterThan(0);
    expect(newPid).not.toBe(oldPid);
  } finally {
    pool.disposeAll();
  }
});

test("a restart with no command only swaps the process", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const instance = `restart-bare-${Date.now()}`;
    const key = namedInstanceKey(instance);
    await runPwsh({ command: "Write-Output 'primed'", instance, cwd }, pool);
    const oldPid = pool.pidFor(key)[0];
    expect(oldPid).toBeGreaterThan(0);

    const result = await runPwsh({ instance, cwd, restart: true }, pool);

    expect(result.isError).toBeUndefined();
    const newPid = pool.pidFor(key)[0];
    expect(newPid).toBeGreaterThan(0);
    expect(newPid).not.toBe(oldPid);
    expect(result.text).toContain(`pid ${oldPid} → ${newPid}`);
  } finally {
    pool.disposeAll();
  }
});

test("restart releases a file the old process still holds open", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pwsh-restart-"));
  const locked = path.join(dir, "locked.bin");
  try {
    const cwd = process.cwd();
    const instance = `restart-lock-${Date.now()}`;
    // A handle opened with FileShare.None keeps the file undeletable for as long
    // as the session lives - the shape of the Add-Type lock that motivated
    // `restart`, minus the assembly compile.
    const opened = await runPwsh(
      {
        command: [
          `$restartLock = [System.IO.File]::Open('${locked}', [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)`,
          `Remove-Item -LiteralPath '${locked}' -Force -ErrorAction SilentlyContinue`,
          `Test-Path -LiteralPath '${locked}'`,
        ].join("; "),
        instance,
        cwd,
      },
      pool,
    );
    expect(opened.text).toContain("True");

    const released = await runPwsh(
      {
        command: `Remove-Item -LiteralPath '${locked}' -Force -ErrorAction SilentlyContinue; Test-Path -LiteralPath '${locked}'`,
        instance,
        cwd,
        restart: true,
      },
      pool,
    );

    expect(released.text).toContain("False");
  } finally {
    pool.disposeAll();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a restart adopts a session created while the old one was dying", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const key = `restart-race-${Date.now()}`;
    pool.getOrCreate(key, cwd);

    // `restart` drops the key and then awaits the kill; a caller arriving in
    // that window installs a session of its own. Overwriting it would orphan
    // its process outside the pool.
    const restarting = pool.restart(key, cwd);
    const raced = pool.getOrCreate(key, cwd);
    const restarted = await restarting;

    expect(restarted).toBe(raced);
    const adoptedPid = restarted.pid ?? 0;
    expect(adoptedPid).toBeGreaterThan(0);
    expect(pool.pidFor(key)).toEqual([adoptedPid]);
  } finally {
    pool.disposeAll();
  }
});

test("a restart fails the command it killed instead of timing it out", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const instance = `restart-inflight-${Date.now()}`;
    const live = pool.named(instance, cwd).session;
    await live.run({ code: "Write-Output 'primed'" }, {});

    // run() registers the request synchronously, so busy is already true here:
    // no timer is needed to know the command is in flight.
    const inflight = live.run(
      { code: "Start-Sleep -Seconds 30" },
      { timeoutMs: 10_000 },
    );
    expect(live.busy).toBe(true);

    await runPwsh({ instance, cwd, restart: true }, pool);

    const killed = await inflight;
    expect(killed.dead).toBe(true);
    expect(killed.timedOut).toBeUndefined();
    expect(killed.error).toContain("session killed");
  } finally {
    pool.disposeAll();
  }
});

test("a restart reports a fresh process that failed to start", async () => {
  const pool = new PwshSessionPool({
    pwshPath: "C:/definitely/not/pwsh.exe",
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const result = await runPwsh(
      {
        instance: `restart-nostart-${Date.now()}`,
        cwd: process.cwd(),
        restart: true,
      },
      pool,
    );

    expect(result.isError).toBe(true);
    expect(result.text).toContain("did not start");
    expect(result.details.state).toBe("dead");
  } finally {
    pool.disposeAll();
  }
});

test("a named instance keeps state across calls; a one-shot call does not", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const instance = `state-${Date.now()}`;
    await runPwsh(
      { command: "$stateValue = 'kept'", instance, cwd },
      pool,
    );
    const firstPid = pool.instance(instance)?.pid;
    expect(firstPid).toBeGreaterThan(0);

    const kept = await runPwsh(
      { command: "if ($stateValue) { 'kept' } else { 'gone' }", instance, cwd },
      pool,
    );
    expect(kept.text).toContain("kept");
    expect(kept.text).toContain(`Instance: ${instance} (pid ${firstPid})`);
    expect(pool.instance(instance)?.pid).toBe(firstPid);

    const oneShot = await runPwsh(
      { command: "$stateValue = 'temp'", cwd },
      pool,
    );
    const gone = await runPwsh(
      { command: "if ($stateValue) { 'kept' } else { 'gone' }", cwd },
      pool,
    );
    expect(gone.text).toContain("gone");
    expect(oneShot.text).toContain("Session: one-shot");
    expect(gone.details.sessionKey).not.toBe(oneShot.details.sessionKey);
    expect(pool.pidFor(oneShot.details.sessionKey)).toEqual([]);
  } finally {
    pool.disposeAll();
  }
});

test("the same instance name from another cwd is rejected until restarted there", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  // An existing directory other than the project root; no cleanup to race.
  const other = os.tmpdir();
  try {
    const cwd = process.cwd();
    const instance = `cwd-${Date.now()}`;
    await runPwsh({ command: "1", instance, cwd }, pool);

    const rejected = await runPwsh(
      { command: "1", instance, cwd: other },
      pool,
    );
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain("was created in");

    // Restarting it in the new directory is the documented way to move it.
    const moved = await runPwsh(
      { command: "1", instance, cwd: other, restart: true },
      pool,
    );
    expect(moved.isError).toBe(false);
    expect(pool.instance(instance)?.cwd).toBe(other);

    // Move it back off the temp directory and await the old process's kill, so
    // no process keeps the directory as its cwd after the test.
    await pool.restartInstance(instance, cwd);
  } finally {
    pool.disposeAll();
  }
});

test("named instances are capped", () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    for (let i = 0; i < MAX_NAMED_INSTANCES; i += 1) {
      pool.named(`cap-${i}`, process.cwd());
    }
    expect(() => pool.named("cap-over", process.cwd())).toThrow(
      "Named instance limit reached",
    );
  } finally {
    pool.disposeAll();
  }
});

test("kill forgets the name; restart replaces the process", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const cwd = process.cwd();
    const instance = `lifecycle-${Date.now()}`;
    await runPwsh({ command: "$life = 1", instance, cwd }, pool);
    const oldPid = pool.instance(instance)?.pid;
    expect(oldPid).toBeGreaterThan(0);

    const killed = pool.killInstance(instance);
    expect(killed?.pid).toBe(oldPid);
    expect(pool.instance(instance)).toBeUndefined();

    const reborn = await runPwsh(
      { command: "if ($life) { 'kept' } else { 'gone' }", instance, cwd },
      pool,
    );
    expect(reborn.text).toContain("gone");
    expect(pool.instance(instance)?.pid).not.toBe(oldPid);

    const beforeRestart = pool.instance(instance)?.pid;
    const restarted = await pool.restartInstance(instance, cwd);
    expect(restarted.previousPid).toBe(beforeRestart);
    expect(restarted.session.pid).not.toBe(beforeRestart);
  } finally {
    pool.disposeAll();
  }
});

test("returns streamed output when a command times out", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  try {
    const session = pool.getOrCreate(
      `stream-timeout-${Date.now()}`,
      process.cwd(),
    );
    const result = await session.run(
      {
        code: "Write-Output 'before-timeout'; Start-Sleep -Seconds 5",
        format: "text",
      },
      // Wide enough that the first chunk has landed even on a cold pwsh start
      // (700ms was racing the spawn when this ran standalone), still well inside
      // the command's own sleep so the kill lands mid-command.
      { timeoutMs: 2000 },
    );

    expect(result.timedOut).toBe(true);
    expect(result.partialOutput).toContain("before-timeout");
  } finally {
    pool.disposeAll();
  }
});

/**
 * Liveness by pid through `tasklist`: a dead pid matches no row. Real OS
 * processes, so this is the one place a bounded wait is unavoidable —
 * `taskkill` reports success once the target is terminated, but nothing exposes
 * an event for a pid the extension no longer owns.
 */
async function pidAlive(pid: number): Promise<boolean> {
  const proc = Bun.spawn(["tasklist", "/FI", `PID eq ${pid}`, "/NH"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.includes(String(pid));
}

async function waitForPid(
  pid: number,
  alive: boolean,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await pidAlive(pid)) === alive) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
}

/** Kill a test-started child so a failing assertion cannot leak a process. */
async function killPid(pid: number): Promise<void> {
  const proc = Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
  await proc.exited;
}

const START_SLEEPER =
  "Start-Process pwsh -ArgumentList '-NoProfile','-Command','Start-Sleep 45' -PassThru -WindowStyle Hidden";

test("disposing without a tree retires the runner and detaches its children", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  let childPid = 0;
  try {
    const session = pool.getOrCreate(
      `detach-dispose-${Date.now()}`,
      process.cwd(),
    );
    const res = await session.run(
      {
        code: `$p = ${START_SLEEPER}; "runner=$PID child=$($p.Id)"`,
      },
      { timeoutMs: 30_000 },
    );
    const [, runnerPid, parsed] =
      /runner=(\d+) child=(\d+)/.exec(res.response?.output ?? "") ?? [];
    childPid = Number(parsed);
    expect(childPid).toBeGreaterThan(0);

    // `dispose` settles the runner, so the runner is checked without a wait;
    // the child is what must still be there afterwards.
    await session.dispose({ tree: false });
    expect(await pidAlive(Number(runnerPid))).toBe(false);
    expect(await pidAlive(childPid)).toBe(true);
  } finally {
    if (childPid > 0) await killPid(childPid);
    pool.disposeAll();
  }
});

test("the default dispose still kills a Start-Process child", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  let childPid = 0;
  try {
    const session = pool.getOrCreate(
      `tree-dispose-${Date.now()}`,
      process.cwd(),
    );
    const res = await session.run(
      { code: `(${START_SLEEPER}).Id` },
      { timeoutMs: 30_000 },
    );
    childPid = Number(res.response?.output?.trim());
    expect(childPid).toBeGreaterThan(0);

    // Cancel, restart, and shutdown all take the tree: the child dies with it.
    await session.dispose();
    expect(await waitForPid(childPid, false)).toBe(true);
  } finally {
    if (childPid > 0) await killPid(childPid);
    pool.disposeAll();
  }
});

test("a timeout cancels the whole tree, detached child included", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  let childPid = 0;
  try {
    const session = pool.getOrCreate(
      `timeout-tree-${Date.now()}`,
      process.cwd(),
    );
    const res = await session.run(
      { code: `$p = ${START_SLEEPER}; "child=$($p.Id)"; Start-Sleep 30` },
      { timeoutMs: 3_000 },
    );
    childPid = Number(/child=(\d+)/.exec(res.partialOutput ?? "")?.[1]);
    expect(res.timedOut).toBe(true);
    expect(childPid).toBeGreaterThan(0);

    // Detachment only applies to commands that finished: a cancel still takes
    // the tree, so nothing a timed-out command started survives it.
    expect(await waitForPid(childPid, false)).toBe(true);
  } finally {
    if (childPid > 0) await killPid(childPid);
    pool.disposeAll();
  }
});

test("a finished one-shot call leaves its Start-Process child running", async () => {
  const pool = new PwshSessionPool({
    runnerPath: `${import.meta.dir}/runner.ps1`,
  });
  let childPid = 0;
  try {
    const result = await runPwsh(
      { command: `$p = ${START_SLEEPER}; "child=$($p.Id)"` },
      pool,
      undefined,
      undefined,
      { enabled: true, thresholdMs: 60_000 },
    );
    childPid = Number(/child=(\d+)/.exec(result.text)?.[1]);
    expect(result.isError ?? false).toBe(false);
    expect(childPid).toBeGreaterThan(0);

    // The call retired its runner (the pool entry is gone) but the detached
    // child is alive — the bash `&` contract.
    expect(pool.pidFor(result.details.sessionKey)).toEqual([]);
    expect(await pidAlive(childPid)).toBe(true);
  } finally {
    if (childPid > 0) await killPid(childPid);
    pool.disposeAll();
  }
});

test("wraps long output without replacing its tail with an ellipsis", () => {
  const output = JSON.stringify({
    Name: "root",
    Icons: { Value: "preserve-me", Padding: "x".repeat(180) },
  });
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      {
        details: {
          state: "completed",
          cwd: ".",
          sessionKey: ".",
          format: "json",
          timeoutSec: 30,
          exitCode: 0,
          output,
          wallTimeMs: 1,
        },
      },
      {},
      theme,
      { command: "Get-Value" },
    )
    .render(80);
  const dividerIndex = rows.findIndex((row) => row.includes("completed"));
  // Everything under the status row is the output, unwrapped back to one line.
  const outputRows = plainRows(rows.slice(dividerIndex + 1));

  expect(rows.join("\n")).not.toContain("…");
  expect(outputRows.join("")).toBe(output);
});

test("highlightPowerShell correctly applies theme colors to PowerShell syntax tokens", async () => {
  await getHighlighterInstance();
  const captured: Array<{ color: string; text: string }> = [];
  const customTheme = {
    fg: (color: string, text: string) => {
      captured.push({ color, text });
      return `[${color}]${text}[/${color}]`;
    },
  };

  const code = `$items = 1..10 | Where-Object { $_ -gt 5 } # filter items`;
  const lines = highlightPowerShell(code, customTheme);

  expect(lines.length).toBe(1);
  expect(
    captured.some(
      (c) => c.color === "syntaxVariable" && c.text.includes("$items"),
    ),
  ).toBe(true);
  expect(
    captured.some(
      (c) => c.color === "syntaxFunction" && c.text.includes("Where-Object"),
    ),
  ).toBe(true);
  expect(
    captured.some(
      (c) => c.color === "syntaxOperator" && c.text.includes("-gt"),
    ),
  ).toBe(true);
  expect(
    captured.some((c) => c.color === "syntaxNumber" && c.text === "5"),
  ).toBe(true);
  expect(
    captured.some(
      (c) => c.color === "syntaxComment" && c.text.includes("# filter items"),
    ),
  ).toBe(true);
});

test("highlightPowerShell preserves line structure across multiline strings and comments", async () => {
  await getHighlighterInstance();
  const customTheme = {
    fg: (color: string, text: string) => `[${color}:${text}]`,
  };

  const multilineCode = `<#\nBlock comment line 1\nBlock comment line 2\n#>\n$msg = "Multi\nline"\nGet-Date`;
  const lines = highlightPowerShell(multilineCode, customTheme);

  expect(lines.length).toBe(7);
  expect(lines[0]).toContain("[syntaxComment:<#]");
  expect(lines[1]).toContain("[syntaxComment:Block comment line 1]");
  expect(lines[2]).toContain("[syntaxComment:Block comment line 2]");
  expect(lines[3]).toContain("[syntaxComment:#>]");
  expect(lines[4]).toContain("[syntaxVariable:$msg]");
  expect(lines[4]).toContain('[syntaxString:"Multi]');
  expect(lines[5]).toContain('[syntaxString:line"]');
  expect(lines[6]).toContain("[syntaxFunction:Get-Date]");
});

test("highlightPowerShell properly handles symbols in code without HTML escaping artifacts", async () => {
  await getHighlighterInstance();
  const customTheme = {
    fg: (_color: string, text: string) => text,
  };

  const codeWithEntities = `if ($a -lt 10 -and $b -gt 20) { Write-Output "A & B: 'test' & \"quotes\"" }`;
  const lines = highlightPowerShell(codeWithEntities, customTheme);

  expect(lines.length).toBe(1);
  expect(lines[0]).toContain(
    `if ($a -lt 10 -and $b -gt 20) { Write-Output "A & B: 'test' & \"quotes\"" }`,
  );
});

test("highlightPowerShell correctly tokenizes git branch commands", async () => {
  await getHighlighterInstance();
  const captured: Array<{ color: string; text: string }> = [];
  const customTheme = {
    fg: (color: string, text: string) => {
      captured.push({ color, text });
      return `[${color}:${text}]`;
    },
  };

  const code = `git checkout -b feat/issue-175-id-verification`;
  const lines = highlightPowerShell(code, customTheme);

  expect(lines.length).toBe(1);
  // Shiki / TextMate treats unquoted words as plain text and operators as syntaxOperator
  expect(lines[0]).toContain("git checkout");
  expect(lines[0]).toContain("verification");
});
test("registers the tool after cold-start highlighter initialization", async () => {
  const indexUrl = new URL("./index.ts", import.meta.url).href;
  const syntaxUrl = new URL("./syntax.ts", import.meta.url).href;
  const childSource = `
import registerPwsh from ${JSON.stringify(indexUrl)};
import { highlightPowerShell } from ${JSON.stringify(syntaxUrl)};

const schema = () => ({
	describe() { return this; },
	optional() { return this; },
});
const zod = { string: schema, number: schema, enum: schema, object: schema, record: schema, boolean: schema };
const theme = { fg: (color, text) => \`[\${color}]\${text}[/\${color}]\` };
let rendered = "";

await registerPwsh({
	setLabel() {},
	zod,
	registerTool() {
		rendered = highlightPowerShell("$value = 1", theme).join("\\n");
	},
});
console.log(JSON.stringify(rendered));
`;
  const proc = Bun.spawn(["bun", "-e", childSource], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const output = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;

  expect(exitCode).toBe(0);
  expect(JSON.parse(output.trim())).toContain("[syntaxVariable]");
});

test("prioritizes partial results over completed status", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rendered = tool
    .renderResult(
      {
        details: {
          state: "running",
          cwd: ".",
          sessionKey: ".",
          format: "text",
          timeoutSec: 10,
          exitCode: 0,
          output: "partial",
          wallTimeMs: 1,
        },
      },
      { expanded: false, isPartial: true },
      theme,
      { command: "Write-Output partial" },
    )
    .render(80)
    .join("\n");
  expect(rendered).toContain("running");
  expect(rendered).not.toContain("completed");
});

test("renders the default timeout while partial details are incomplete", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rendered = tool
    .renderResult(
      {
        details: {
          state: "running",
          wallTimeMs: 1,
        } as never,
      },
      { expanded: false, isPartial: true },
      theme,
      { command: "Start-Sleep 1" },
    )
    .render(80)
    .join("\n");

  expect(rendered).toContain("running");
  expect(rendered).toContain("Timeout: 300s");
  expect(rendered).not.toContain("undefined");
  // A progress frame can arrive before the runner reports a wall time.
  expect(rendered).not.toContain("NaN");
});

test("a progress frame without a wall time reads 0.00s", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rendered = tool
    .renderResult(
      { details: { state: "running" } as never },
      { expanded: false, isPartial: true },
      theme,
      { command: "Start-Sleep 1" },
    )
    .render(80)
    .join("\n");

  expect(rendered).toContain("Wall: 0.00s");
  expect(rendered).not.toContain("NaN");
});

test("renderCall stays an inline pending row while the arguments are still streaming", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const component = tool.renderCall(
    { i: "List large files", command: "Get-Chil" },
    { argsComplete: false },
    theme,
  );
  const rows = component.render(120);

  // One grep/glob-style row; the box around it (padding, tint) is the host's.
  expect(rows).toHaveLength(1);
  expect(plainRows(rows)[0]?.startsWith("⏳")).toBe(true);
  expect(rows[0]).toContain("List large files");
  expect(rows.join("\n")).not.toContain("╭");
  expect(rows.join("\n")).not.toContain("Get-Chil");
});

test("renderCall draws the command rows with the model intent once args are complete", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderCall(
      { i: "List large files", command: "Get-Date" },
      { argsComplete: true },
      theme,
    )
    .render(120);
  const rendered = rows.join("\n");

  expect(rendered).toContain("List large files");
  expect(rendered).toContain("Get-Date");
  // The host band is the only closed container: the card frames itself with a
  // rule under the title, never with corners or vertical bars.
  expect(plainRows(rows)[1]).toMatch(/^─+$/);
  expect(rendered).not.toMatch(/[╭╮╰╯│├┤]/);
  expect(rendered).not.toContain("PowerShell 7");
  // Liveness lives on the status row, not in the title.
  expect(rendered).not.toContain("executing…");
});

test("renderCall falls back to the tool label when the model declared no intent", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rendered = tool
    .renderCall({ command: "Get-Date" }, { argsComplete: true }, theme)
    .render(120)
    .join("\n");

  expect(rendered).toContain("PowerShell 7");
});

test("the command rows carry the theme's PowerShell syntax colors", async () => {
  await getHighlighterInstance();
  const tool = definePwshTool({ zod: zStub } as never);
  // A theme that spells its color keys out, so the row shows what it painted.
  const marked = { fg: (color: string, text: string) => `[${color}]${text}` };
  const command = "$items = 1..10 | Where-Object { $_ -gt 5 } # filter";
  const rows = tool
    .renderCall({ command }, { argsComplete: true }, marked)
    .render(120);
  // The brackets this theme writes are visible text, so the wrapper splits the
  // command across rows; the colors are what the assertion is after.
  const commandRows = rows.slice(1).join("");

  // Shiki's scopes reach the row through `theme.fg`, the card's own gutter apart.
  expect(commandRows).toContain("[syntaxVariable]$items");
  expect(commandRows).toContain("[syntaxFunction]Where-Object");
  expect(commandRows).toContain("[syntaxComment]# filter");
  expect(commandRows).toContain("[dim]");
});

test("a multi-line intent cannot split a card row", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const intent = "List\nlarge files";
  const pending = tool
    .renderCall(
      { i: intent, command: "Get-Chil" },
      { argsComplete: false },
      theme,
    )
    .render(60);
  const settled = tool
    .renderResult(
      {
        details: {
          state: "completed",
          cwd: "D:\\SessionCwd",
          sessionKey: "D:\\SessionCwd\n",
          format: "text" as const,
          timeoutSec: 120,
          wallTimeMs: 12,
          exitCode: 0,
          output: "ok\n",
        },
      },
      { expanded: true },
      theme,
      { i: intent, command: "Get-ChildItem" },
    )
    .render(60);

  // A newline inside a rendered row splits the frame in the terminal, so the
  // intent is flattened the way the host flattens its own status rows.
  expect(pending).toHaveLength(1);
  expect(pending.filter((row) => row.includes("\n"))).toEqual([]);
  expect(settled.filter((row) => row.includes("\n"))).toEqual([]);
  expect(pending.join("\n")).toContain("List large files");
});

test("renderCall shows a working directory only when the call asked for one", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const render = (cwd?: string) =>
    tool
      .renderCall(
        cwd === undefined
          ? { command: "Get-Date" }
          : { command: "Get-Date", cwd },
        { argsComplete: true },
        theme,
      )
      .render(120)
      .join("\n");

  // Same rule as the built-in bash card: the session directory is implied, so
  // asking for it explicitly must render exactly like not asking at all.
  expect(render()).not.toContain(process.cwd());
  expect(render(process.cwd())).toBe(render());
  // Inside the project the title carries the relative path, outside it the
  // shortened absolute one.
  expect(render("dev")).toContain("· dev");
  expect(render("D:\\CustomProject")).toContain("· D:\\CustomProject");
});

test("renderResult before details arrive shows cwd only when the call asked for one", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const withoutCwd = tool
    .renderResult({}, {}, theme, { command: "Get-Date" })
    .render(120)
    .join("\n");
  const customCwd = "D:\\ExplicitDir";
  const withCwd = tool
    .renderResult({}, {}, theme, { command: "Get-Date", cwd: customCwd })
    .render(120)
    .join("\n");

  expect(withoutCwd).not.toContain(process.cwd());
  expect(withCwd).toContain(customCwd);
});

test("renderResult keeps the command when the host coerces an empty-details update", () => {
  // The agent loop's `coerceToolResult` turns an `onUpdate` that carried no
  // details into `{}` (not undefined), which the first frame of every call
  // looks like. That object must draw the pending command rows, not a status
  // row: `OUTCOME_LOOK[undefined]` used to throw and the host replaced the
  // whole result part with an "extension render failed" row.
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      // The host hands this back as `{}` after coercing a details-less update.
      { details: {} as never },
      { expanded: false, isPartial: true },
      theme,
      { i: "Running Get-Date", command: "Get-Date" },
    )
    .render(120);

  const rendered = plainRows(rows).join("\n");
  expect(rendered).toContain("Get-Date");
  expect(rendered).toContain("Running Get-Date");
  expect(rendered).not.toContain("undefined");
});

test("renderResult titles the merged card with the intent and no cwd the call did not ask for", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const details = {
    state: "completed" as const,
    cwd: "D:\\SessionCwd",
    sessionKey: "D:\\SessionCwd\n",
    format: "text" as const,
    timeoutSec: 120,
    wallTimeMs: 42,
    exitCode: 0,
    output: "42\n",
  };
  const rendered = tool
    .renderResult({ details }, { expanded: false }, theme, {
      i: "Read a missing path",
      command: "Get-Date",
    })
    .render(120)
    .join("\n");

  expect(rendered).toContain("Read a missing path");
  expect(rendered).not.toContain("PowerShell 7");
  // Neither the session cwd nor process.cwd() may leak into the title.
  expect(rendered).not.toContain(details.cwd);
  expect(rendered).not.toContain(process.cwd());
});

/** Details of one finished foreground call, for merged-card title assertions. */
const mergedDetails = {
  state: "completed" as const,
  cwd: "D:\\SessionCwd",
  sessionKey: "D:\\SessionCwd\n",
  format: "text" as const,
  timeoutSec: 120,
  wallTimeMs: 12,
  exitCode: 0,
  output: "ok\n",
};

test("keeps the intent after the host strips it from the reconciled args", () => {
  const pi = makePi();
  const tool = definePwshTool(pi as unknown as ExtensionAPI);
  // The host hands each hook its own options object, never a shared one:
  // `RegisteredToolAdapter` passes `renderCall` a fresh Proxy of the render
  // state and `renderResult` a fresh `{expanded,isPartial,spinnerFrame}`
  // literal. So the title has to key on the args object, and the intent of a
  // `tool_execution_start` event is the only copy that outlives intent tracing.
  const options = { expanded: false, argsComplete: false };
  const streamed = tool
    .renderCall(
      { i: "List large files", command: "Get-ChildItem" },
      options,
      theme,
    )
    .render(100);

  const reconciledArgs = { command: "Get-ChildItem" };
  pi.fireStart({
    toolCallId: "call_intent",
    args: reconciledArgs,
    intent: "List large files",
  });
  const merged = tool
    .renderResult(
      { details: mergedDetails },
      { expanded: false, isPartial: false },
      theme,
      reconciledArgs,
    )
    .render(100)
    .join("\n");

  expect(streamed.join("\n")).toContain("List large files");
  expect(merged).toContain("List large files");
  expect(merged).not.toContain("PowerShell 7");
});

test("titles a card the streamed call never saw, from the execution-start intent", () => {
  const pi = makePi();
  const tool = definePwshTool(pi as unknown as ExtensionAPI);
  // A fast model can finish the call before the host paints anything, so the
  // card is created at `tool_execution_start` with args that no longer carry
  // `i`. The intent then exists only on that event.
  const args = { command: "Get-ChildItem -Recurse" };
  pi.fireStart({
    toolCallId: "call_fast",
    args,
    intent: "List every file",
  });
  const merged = tool
    .renderResult({ details: mergedDetails }, { expanded: false }, theme, args)
    .render(100)
    .join("\n");

  expect(merged).toContain("List every file");
  expect(merged).not.toContain("PowerShell 7");
});

test("flattens a host-recorded intent so it cannot split the card row", () => {
  const pi = makePi();
  const tool = definePwshTool(pi as unknown as ExtensionAPI);
  const args = { command: "Get-ChildItem" };
  pi.fireStart({
    toolCallId: "call_multiline",
    args,
    intent: "List\u001b[31m\nlarge files",
  });
  const rows = tool
    .renderResult({ details: mergedDetails }, { expanded: false }, theme, args)
    .render(60);

  expect(rows.filter((row) => row.includes("\n"))).toEqual([]);
  expect(rows.join("\n")).toContain("List large files");
});

test("falls back to the tool label when no intent was ever declared or recorded", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const merged = tool
    .renderResult({ details: mergedDetails }, { expanded: false }, theme, {
      command: "Get-ChildItem",
    })
    .render(100)
    .join("\n");

  expect(merged).toContain("PowerShell 7");
});

test("a completed call frames itself with rules, never a second box", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderCall(
      { i: "List large files", command: "Get-Date" },
      { argsComplete: true },
      theme,
    )
    .render(100);
  const rendered = rows.join("\n");

  // The host boxes every rows renderer (blank tinted row, one cell of padding,
  // state tint); a closed frame of our own would nest one box inside another,
  // so the card only draws horizontal rules.
  expect(rendered).not.toMatch(/[╭╮╰╯│├┤]/);
  expect(plainRows(rows)[1]).toMatch(/^─+$/);
  expect(plainRows(rows)[0]).toContain("List large files");
});

test("a steered call shows the backgrounded-early notice in its card", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      {
        details: {
          ...mergedDetails,
          state: "steered",
          jobId: "pwsh-1",
        },
      },
      { expanded: false, isPartial: false },
      theme,
      { command: "Start-Sleep 60" },
    )
    .render(100)
    .join("\n");

  expect(rows).toContain(
    "Backgrounded early to handle an incoming message; the command keeps running.",
  );
  expect(rows).toContain("running");
  expect(rows).toContain("pwsh-1");
});

test("a cancelled call is an error card, not a completed one", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderResult(
      {
        details: {
          ...mergedDetails,
          output: "partial\n",
          state: "cancelled",
          exitCode: null,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      { command: "Start-Sleep 60" },
    )
    .render(100)
    .join("\n");

  expect(rows).toContain("cancelled");
  expect(rows).not.toContain("completed");
});

test("an absent argsComplete flag still renders the pending row", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const rows = tool
    .renderCall({ i: "List large files", command: "Get-Date" }, {}, theme)
    .render(120);

  expect(rows).toHaveLength(1);
  expect(rows.join("\n")).not.toContain("╭");
});

test("no card row is wider than the width the host handed the renderer", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const payloads = [
    "plain ascii line\nsecond line\n",
    "中文目录名 ✅ 🐈 12.34 2026/9/23\n下一行\n",
    `${"x".repeat(200)}\nemoji 🐈 mid-line ${"y".repeat(40)}\n`,
  ];
  const cases = [
    ...payloads.map((output) => ({
      output,
      intent: undefined as string | undefined,
    })),
    // A model-authored intent longer than the card is the case that used to
    // push a title bar past its right corner.
    {
      output: payloads[0]!,
      intent: "Explain why the deployment script keeps failing ".repeat(3),
    },
  ];
  // 40 columns is narrower than the status row (`✔ completed · Wall: … |
  // Timeout: 300s`), which is what used to overflow it.
  for (const width of [60, 40]) {
    for (const { output, intent } of cases) {
      const rows = tool
        .renderResult(
          {
            details: {
              state: "completed",
              cwd: "D:\\SessionCwd",
              sessionKey: "D:\\SessionCwd\n",
              format: "text",
              timeoutSec: 120,
              wallTimeMs: 12,
              exitCode: 0,
              output,
            },
          },
          { expanded: true },
          theme,
          { i: intent, command: "Get-Date" },
        )
        .render(width);
      const widths = rows.map((row) =>
        Bun.stringWidth(row, { countAnsiEscapeCodes: false }),
      );

      // The host pads rows to the box it draws, so only the upper bound is ours.
      expect(Math.max(...widths)).toBeLessThanOrEqual(width);
    }
  }
});

test("renderCall survives a non-string intent from the streamed args", () => {
  const tool = definePwshTool({ zod: zStub } as never);
  const pending = tool
    .renderCall(
      { i: 1 as never, command: "Get-Da" },
      { argsComplete: false },
      theme,
    )
    .render(60);
  const complete = tool
    .renderCall(
      { i: { text: "x" } as never, command: "Get-Date" },
      { argsComplete: true },
      theme,
    )
    .render(60);

  expect(pending.join("\n")).toContain("PowerShell 7");
  expect(complete.join("\n")).toContain("PowerShell 7");
});

test("rejects an instance name whose control characters could alias another pool key", async () => {
  // Pool keys are built from the instance name; a newline could make distinct
  // names collide onto one process and share its state. The pool owns the rule
  // and rejects before any process is spawned.
  const pool = new PwshSessionPool();
  const result = await runPwsh(
    { command: "Write-Output 1", instance: "a\nb", cwd: process.cwd() },
    pool,
  );

  expect(result.isError).toBe(true);
  expect(result.text).toContain("control characters");
  pool.disposeAll();
});
