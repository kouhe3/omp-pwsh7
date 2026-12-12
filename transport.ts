/**
 * The runner process a session talks to.
 *
 * One protocol line out, decoded lines in, an exit notification, and a kill
 * that knows whether to take the whole process tree. `PwshSession` speaks the
 * base64-JSON protocol on top of this seam; the Bun adapter is the only place
 * that knows how to spawn `pwsh`, read its pipes, and kill a Windows tree, so
 * the protocol can be tested in memory.
 */

/** SIGKILL grace for a tree kill whose root dies before the walk starts. */
const KILL_GRACE_MS = 1500;

/** One live runner process. */
export interface RunnerProcess {
  readonly pid: number | undefined;
  /** The runner has not been killed or exited. */
  readonly live: boolean;
  /** Write one protocol line (a newline is added). */
  write(line: string): void;
  /** Receive decoded stdout lines; queued lines flush on registration. */
  onLine(handler: (line: string) => void): void;
  /** Receive decoded stderr text. */
  onStderr(handler: (text: string) => void): void;
  /** Resolves when the process exits; never rejects. */
  readonly exited: Promise<void>;
  /**
   * `tree` kills the runner and every child (cancel, restart, shutdown);
   * `false` retires only the runner and leaves detached children alive (a
   * finished one-shot command). Idempotent: a kill already in flight is
   * awaited instead of issued twice.
   */
  kill(tree: boolean): Promise<void>;
}

export interface RunnerTransport {
  start(): RunnerProcess;
}

/** The production adapter: `pwsh -File runner.ps1` over Bun's pipes. */
export function bunRunnerTransport(
  pwshPath: string,
  runnerPath: string,
  cwd?: string,
): RunnerTransport {
  return {
    start: () => {
      const proc = Bun.spawn(
        [pwshPath, "-NoLogo", "-NoProfile", "-NonInteractive", "-File", runnerPath],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          cwd,
        },
      );
      return new BunRunnerProcess(proc);
    },
  };
}

class BunRunnerProcess implements RunnerProcess {
  readonly #proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly #stdoutDecoder = new TextDecoder();
  readonly #stderrDecoder = new TextDecoder();
  #buffer = "";
  #queuedLines: string[] = [];
  #lineHandler?: (line: string) => void;
  #stderrHandler?: (text: string) => void;
  #kill?: Promise<void>;
  readonly exited: Promise<void>;

  constructor(proc: Bun.Subprocess<"pipe", "pipe", "pipe">) {
    this.#proc = proc;
    this.exited = proc.exited.then(
      () => undefined,
      () => undefined,
    );
    // Bun's onStdout/onStderr spawn options never fire (Bun 1.3.14, Windows) —
    // read the piped streams manually instead.
    if (proc.stdout) {
      void this.#pipe(proc.stdout, (chunk) => this.#onStdout(chunk));
    }
    if (proc.stderr) {
      void this.#pipe(proc.stderr, (chunk) => {
        this.#stderrHandler?.(this.#stderrDecoder.decode(chunk, { stream: true }));
      });
    }
  }

  get pid(): number | undefined {
    return this.#proc.killed ? undefined : this.#proc.pid;
  }

  get live(): boolean {
    return !this.#proc.killed;
  }

  write(line: string): void {
    this.#proc.stdin.write(line + "\n");
  }

  onLine(handler: (line: string) => void): void {
    this.#lineHandler = handler;
    for (const line of this.#queuedLines.splice(0)) handler(line);
  }

  onStderr(handler: (text: string) => void): void {
    this.#stderrHandler = handler;
  }

  kill(tree: boolean): Promise<void> {
    this.#kill ??= this.#killNow(tree);
    return this.#kill;
  }

  async #killNow(tree: boolean): Promise<void> {
    const live = this.#proc;
    if (live.killed) {
      await live.exited.catch(() => {});
      return;
    }
    if (!tree) {
      // No `/T`: the runner dies alone, its children are orphaned alive.
      try {
        live.kill();
      } catch {
        /* already gone */
      }
      await live.exited.catch(() => {});
      return;
    }
    const killer = Bun.spawn(
      ["taskkill", "/PID", String(live.pid), "/T", "/F"],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      },
    );
    const { promise, resolve } = Promise.withResolvers<void>();
    killer.exited.finally(resolve);
    setTimeout(resolve, KILL_GRACE_MS).unref();
    await promise;
    // A taskkill that never landed leaves the root alive; a direct kill is the
    // fallback. Children it already detached are out of reach either way.
    setTimeout(() => {
      if (live.killed) return;
      try {
        live.kill();
      } catch {
        /* already gone */
      }
    }, KILL_GRACE_MS).unref();
  }

  /** Pull chunks from a piped Subprocess stream until it closes. */
  async #pipe(
    stream: ReadableStream<Uint8Array>,
    onChunk: (chunk: Uint8Array) => void,
  ): Promise<void> {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(value);
      }
    } catch {
      // Stream aborted by kill — the session handles death via `exited`.
    } finally {
      reader.releaseLock();
    }
  }

  #onStdout(chunk: Uint8Array): void {
    this.#buffer += this.#stdoutDecoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      if (this.#lineHandler) this.#lineHandler(line);
      else this.#queuedLines.push(line);
    }
  }
}