/**
 * pwsh session runtime: spawns `pwsh -File runner.ps1` and speaks the
 * line-based base64-JSON protocol. One process per pool key: a named instance
 * keeps its key for the whole session, while a one-shot call gets a private key
 * dropped when its command settles. State (variables, modules, cwd) survives
 * across requests on the same process.
 */

export interface PwshRequest {
  id: number;
  code: string;
  env?: Record<string, string>;
  width?: number;
  format?: "text" | "json";
}

export interface PwshResponse {
  type?: "result";
  id: number;
  output?: string | null;
  error?: string | null;
  exitCode?: number | null;
}

interface PwshChunk {
  type: "chunk";
  id: number;
  text: string;
}

export interface PwshRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export interface PwshRunResult {
  response?: PwshResponse;
  /** True when the command was killed by its deadline (not a user abort). */
  timedOut?: boolean;
  /** True when killed via abort signal. */
  aborted?: boolean;
  /** Process died mid-request (crash/EOF) - session is dead. */
  dead?: boolean;
  /** Session was busy and the caller gave up waiting for the slot. */
  busy?: boolean;
  /** Diagnostic message when dead (spawn failure, etc.). */
  error?: string;
  /** Partial output captured before the kill. */
  partialOutput?: string;
}

/** The session surface a foreground call drives; `PwshSession` satisfies it. */
export interface PwshSessionLike {
  readonly pid: number | undefined;
  readonly dead: boolean;
  run(
    request: Omit<PwshRequest, "id">,
    options?: PwshRunOptions,
  ): Promise<PwshRunResult>;
}

/** What a caller asks for: a one-shot session, a named instance, or its rebuild. */
export interface SessionAcquisition {
  cwd: string;
  /** Named instance to use; omitted acquires a private one-shot session. */
  instance?: string;
  /** Rebuild the named instance before handing it over. */
  restart?: boolean;
}

/** The session a caller got, plus the facts its result has to report. */
export interface AcquiredSession {
  /** Pool key the session lives under; one-shot keys are private to the call. */
  key: string;
  session: PwshSessionLike;
  /** The named instance did not exist and was created by this acquisition. */
  created: boolean;
  /** Live pid of the process being rebuilt, for a restart. */
  previousPid?: number;
  /** The session is private to this call and must be dropped when it settles. */
  ephemeral: boolean;
}

/**
 * The acquisition seam a foreground call uses. `PwshSessionPool` is the
 * production adapter; tests implement the same three operations without
 * spawning a process.
 */
export interface SessionHost {
  acquire(options: SessionAcquisition): Promise<AcquiredSession>;
  pidFor(key: string): readonly number[];
  dispose(key: string, options?: { tree?: boolean }): void;
}

/** Path to the runner script, cached on disk next to the extension. */
function runnerScriptPath(): string {
  // Resolve relative to this module: extensions/pwsh7/session.ts -> runner.ps1
  return `${import.meta.dir}/runner.ps1`;
}

function resolvePwshExecutable(envPath?: string): string {
  return envPath?.trim() || "pwsh";
}

const KILL_GRACE_MS = 1500;
/** Reason handed to requests still in flight when the session is disposed. */
const DISPOSE_REASON = "session killed - the in-flight command was aborted";
/** Give up waiting for an in-flight command on the same session after this. */
const BUSY_WAIT_TIMEOUT_MS = 2_000;
/** Keep the last N chars of runner stderr for diagnostics. */
const STDERR_TAIL_CHARS = 500;
/** Handle returned by setTimeout; held per-request so it can be cleared on settle. */
type TimerHandle = ReturnType<typeof setTimeout>;

export class PwshSession {
  readonly key: string;
  #proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  #dead = false;
  #buffer = "";
  #pending = new Map<
    number,
    {
      resolve: (r: PwshResponse) => void;
      reject: (e: Error) => void;
      onChunk?: (text: string) => void;
    }
  >();
  /** Per-request "process exited" subscribers (Bun has no event emitter on Subprocess). */
  #exitHandlers = new Set<() => void>();
  /** Persistent decoders: UTF-8 multibyte chars can straddle stream chunks. */
  #stdoutDecoder = new TextDecoder();
  #stderrDecoder = new TextDecoder();
  /**
   * Sequence start is randomized so an in-session script cannot enumerate
   * upcoming request ids and forge protocol responses (a crafted stdout line
   * `base64(JSON { id, output })` would otherwise resolve the pending request
   * with attacker-controlled content).
   */
  #nextId = 1 + ((Math.random() * 0x7ffffffe) | 0);
  #inFlight = false;
  #lastError: string | undefined;
  /** Set by dispose(); reported to requests it settles, cleared on restart. */
  #disposeReason: string | undefined;
  #stderrTail = "";
  /**
   * The `taskkill /T` a cancel (timeout/abort) issued for the live process.
   * A dispose arriving while it runs must wait for it instead of killing the
   * runner itself: killing the root first makes the tree walk find nothing,
   * which would orphan exactly the children the cancel meant to take.
   */
  #treeKill: {
    proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    done: Promise<void>;
  } | undefined;

  constructor(
    key: string,
    private readonly pwshPath: string,
    private readonly runnerPath: string,
    private readonly cwd?: string,
  ) {
    this.key = key;
  }

  get dead(): boolean {
    return this.#dead;
  }

  get busy(): boolean {
    return this.#inFlight;
  }

  /** Start the pwsh subprocess if not already running. */
  start(): void {
    // #dead means the old proc was killed (timeout/abort) and is still
    // dying via taskkill - respawn instead of treating it as alive.
    if (this.#proc && !this.#dead && !this.#proc.killed) return;
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn(
        [
          this.pwshPath,
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-File",
          this.runnerPath,
        ],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          cwd: this.cwd,
        },
      );
    } catch (err) {
      // Spawn failure (e.g. pwsh missing) surfaces as a sync throw.
      this.#dead = true;
      this.#lastError = err instanceof Error ? err.message : String(err);
      this.#rejectAll(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.#proc = proc;
    this.#dead = false;
    this.#disposeReason = undefined;
    // A respawned process has no kill in flight.
    this.#treeKill = undefined;
    // Bun's onStdout/onStderr spawn options never fire (Bun 1.3.14,
    // Windows) - read the piped streams manually instead.
    if (proc.stdout)
      void this.#pipeStream(proc.stdout, (chunk) =>
        this.#onStdout(this.#stdoutDecoder.decode(chunk, { stream: true })),
      );
    if (proc.stderr) {
      void this.#pipeStream(proc.stderr, (chunk) => {
        this.#stderrTail = (
          this.#stderrTail + this.#stderrDecoder.decode(chunk, { stream: true })
        ).slice(-STDERR_TAIL_CHARS);
      });
    }
    const handleExit = (err?: unknown) => {
      if (this.#proc !== proc) return; // superseded by a respawned proc
      this.#emitExit();
      this.#dead = true;
      if (err !== undefined) {
        this.#lastError = err instanceof Error ? err.message : String(err);
      }
      const exitErr =
        err instanceof Error
          ? err
          : new Error(this.#lastError ?? "pwsh process exited");
      this.#rejectAll(exitErr);
    };
    proc.exited.then(() => handleExit(), handleExit);
  }

  /** Pull chunks from a piped Subprocess stream until it closes. */
  async #pipeStream(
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
      // Stream aborted by kill - session death is handled via `exited`.
    } finally {
      reader.releaseLock();
    }
  }

  #addExitHandler(handler: () => void): () => void {
    this.#exitHandlers.add(handler);
    return () => {
      this.#exitHandlers.delete(handler);
    };
  }

  #emitExit(): void {
    for (const handler of [...this.#exitHandlers]) handler();
  }

  /** Run one command. Serialized per session: concurrent callers wait. */
  async run(
    request: Omit<PwshRequest, "id">,
    options: PwshRunOptions = {},
  ): Promise<PwshRunResult> {
    if (this.#inFlight) {
      const waited = await this.#waitForIdle();
      if (!waited) {
        return {
          busy: true,
          error: "session busy (another command is still running); retry later",
        };
      }
    }
    this.#inFlight = true;
    try {
      return await this.#runLocked(request, options);
    } finally {
      this.#inFlight = false;
    }
  }

  async #waitForIdle(): Promise<boolean> {
    const deadline = Date.now() + BUSY_WAIT_TIMEOUT_MS;
    while (this.#inFlight) {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 10));
    }
    return true;
  }

  async #runLocked(
    request: Omit<PwshRequest, "id">,
    options: PwshRunOptions,
  ): Promise<PwshRunResult> {
    if (options.signal?.aborted) {
      return { aborted: true, partialOutput: "" };
    }
    this.start();
    if (this.#dead || !this.#proc) {
      return {
        dead: true,
        error: this.#lastError ?? "pwsh process is not running",
        partialOutput: this.#stderrTail || undefined,
      };
    }

    const id = this.#nextId++;
    const payload: PwshRequest = { id, ...request };
    const line = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64",
    );
    const proc = this.#proc;

    this.#latestOutput = "";
    const response = new Promise<PwshResponse>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onChunk: options.onChunk });
    });

    proc.stdin.write(line + "\n");

    let timeoutTimer: TimerHandle | undefined;
    let settled = false;
    let offExit: () => void = () => {};
    const killAndMark = (kind: "timeout" | "aborted"): void => {
      const live = this.#proc;
      if (!live) return;
      this.#dead = true;
      // Kill the whole process tree: pwsh may have spawned children.
      const killer = Bun.spawn(
        ["taskkill", "/PID", String(live.pid), "/T", "/F"],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        },
      );
      const done = killer.exited.then(() => undefined);
      // Recorded before the walk can finish: a dispose that lands in this window
      // (the one-shot settle path runs the moment the run resolves) waits for
      // this kill instead of preempting it.
      this.#treeKill = { proc: live, done };
      done.finally(() => {
        if (this.#proc === live) this.#proc = null;
      });
      // Fallback: direct kill if taskkill fails to deliver within grace.
      setTimeout(() => {
        if (this.#proc === live) {
          try {
            live.kill();
          } catch {
            /* already gone */
          }
          this.#proc = null;
        }
      }, KILL_GRACE_MS).unref();
      if (kind === "aborted")
        options.signal?.removeEventListener("abort", onAbort);
    };
    let resolveResult = (_r: PwshRunResult): void => {};
    const resultPromise = new Promise<PwshRunResult>((res) => {
      resolveResult = res;
    });

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      killAndMark("aborted");
      this.#pending.delete(id);
      offExit();
      resolveResult({ aborted: true, partialOutput: this.#latestOutput });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // Timeout: kill the tree, then settle with timedOut.
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killAndMark("timeout");
        this.#pending.delete(id);
        offExit();
        resolveResult({ timedOut: true, partialOutput: this.#latestOutput });
      }, options.timeoutMs);
    }

    const onExit = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      this.#pending.delete(id);
      resolveResult({
        dead: true,
        error: this.#disposeReason,
        partialOutput: this.#latestOutput,
      });
    };
    offExit = this.#addExitHandler(onExit);

    response
      .then((r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        offExit();
        resolveResult({ response: r });
      })
      .catch(() => {
        /* handled by exit path */
      });

    return resultPromise;
  }

  #latestOutput = "";
  #onStdout(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      let frame: PwshResponse | PwshChunk;
      try {
        frame = JSON.parse(Buffer.from(line, "base64").toString("utf8")) as
          | PwshResponse
          | PwshChunk;
      } catch {
        continue; // garbage line (e.g. startup noise) - ignore
      }
      const pending = this.#pending.get(frame.id);
      if (frame.type === "chunk") {
        this.#latestOutput += frame.text;
        if (pending?.onChunk) {
          try {
            pending.onChunk(frame.text);
          } catch {
            // A UI update failure must not corrupt the protocol reader.
          }
        }
        continue;
      }
      this.#latestOutput = frame.output ?? frame.error ?? this.#latestOutput;
      if (pending) {
        this.#pending.delete(frame.id);
        pending.resolve(frame);
      }
    }
  }

  #rejectAll(err: Error): void {
    for (const [, p] of this.#pending) p.reject(err);
    this.#pending.clear();
  }

  /** The live pwsh process id, when this session has one running. */
  get pid(): number | undefined {
    const live = this.#proc;
    return live && !live.killed ? live.pid : undefined;
  }

  /**
   * Dispose: retire the runner and drop the session.
   *
   * `tree` (the default) kills the runner's whole live process tree with it —
   * what a cancel, a restart, or shutdown needs. `tree: false` terminates only
   * the runner and leaves its children running: a command that finished has
   * not cancelled anything, and a process it detached (`Start-Process`, the
   * cmdlet Windows hands independence to) must survive the shell, as it does
   * after a bash call.
   */
  async dispose(options: { tree?: boolean } = {}): Promise<void> {
    const live = this.#proc;
    // Settle anything in flight *before* dropping #proc: start()'s exit handler
    // ignores exits from a superseded process, so requests left in #pending
    // would otherwise hang until their own deadline and report a timeout
    // instead of the kill that actually ended them.
    this.#dead = true;
    this.#disposeReason = DISPOSE_REASON;
    this.#emitExit();
    this.#rejectAll(new Error(DISPOSE_REASON));
    this.#proc = null;
    if (live && live.pid != null && !live.killed) {
      const pendingTreeKill =
        this.#treeKill?.proc === live ? this.#treeKill.done : undefined;
      if (pendingTreeKill) {
        // A cancel already issued the `/T` for this process. A second kill from
        // here — even another `/T` — can terminate the root before that walk
        // starts, and the walk then finds nothing; waiting is what keeps a
        // timed-out command's children dead.
        await pendingTreeKill.catch(() => {});
      } else if (options.tree === false) {
        // No `/T`: the runner dies alone, its children are orphaned alive.
        try {
          live.kill();
        } catch {
          /* already gone */
        }
        // Settled, not fire-and-forget: a caller that awaited this dispose can
        // rely on the runner being gone.
        await live.exited.catch(() => {});
      } else {
        const killer = Bun.spawn(
          ["taskkill", "/PID", String(live.pid), "/T", "/F"],
          {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            windowsHide: true,
          },
        );
        const { promise: settled, resolve: settle } =
          Promise.withResolvers<void>();
        killer.exited.finally(settle);
        setTimeout(settle, KILL_GRACE_MS).unref();
        await settled;
      }
    }
    this.#dead = true;
  }
}

/** Named instances alive at once; the next name past this is rejected. */
export const MAX_NAMED_INSTANCES = 8;

/**
 * Control characters must never reach a pool key: a newline in `cwd` or an
 * instance name would let distinct inputs collide onto one process, silently
 * sharing its variables, modules, and location. Reject rather than escape —
 * escaping would mangle every Windows path, and an instance name has no
 * legitimate control characters.
 */
const SESSION_KEY_CONTROL_RE = /[\x00-\x1F\x7F]/;

/** Reason `cwd`/`instance` cannot form a distinct pool key, or undefined when clean. */
function sessionKeyInputError(
  cwd: string,
  instance?: string,
): string | undefined {
  if (SESSION_KEY_CONTROL_RE.test(cwd)) {
    return `cwd may not contain control characters: ${JSON.stringify(cwd)}`;
  }
  if (instance !== undefined && SESSION_KEY_CONTROL_RE.test(instance)) {
    return `instance may not contain control characters: ${JSON.stringify(instance)}`;
  }
  return undefined;
}

/**
 * Counter behind the private session keys of one-shot calls. Each gets its own
 * key — and so its own process, started fresh and dropped when the command
 * settles — so nothing carries over between calls and a backgrounded command
 * cannot block a later one.
 */
let oneShotSessionSeq = 0;

/** Pool key for a named instance; one-shot keys use `auto:` and jobs `async:`. */
export function namedInstanceKey(name: string): string {
  return `instance:${name}`;
}

/** Public state of one named instance, for listings and `info`. */
export interface PwshInstanceSnapshot {
  name: string;
  key: string;
  cwd: string;
  pid?: number;
  /** A command (foreground call or background job) currently holds the process. */
  state: "idle" | "running";
  /** The runner is dead; the next call rebuilds it empty under the same name. */
  dead: boolean;
  createdAt: number;
  lastUsedAt: number;
}

/** Pool of sessions keyed by pool key, plus the named-instance registry. */
export class PwshSessionPool implements SessionHost {
  #sessions = new Map<string, PwshSession>();
  #named = new Map<
    string,
    { key: string; cwd: string; createdAt: number; lastUsedAt: number }
  >();
  #pwshPath: string;
  #runnerPath: string;

  constructor(options: { pwshPath?: string; runnerPath?: string } = {}) {
    this.#pwshPath = resolvePwshExecutable(options.pwshPath);
    this.#runnerPath = options.runnerPath ?? runnerScriptPath();
  }

  /**
   * Resolve the session for one foreground call: a private one-shot session, a
   * named instance, or a named instance rebuilt in place. The rules — key
   * shape, cwd pinning, the instance cap — live here, not at each call site.
   */
  async acquire({
    cwd,
    instance,
    restart,
  }: SessionAcquisition): Promise<AcquiredSession> {
    const inputError = sessionKeyInputError(cwd, instance);
    if (inputError) throw new Error(inputError);
    if (instance === undefined) {
      const key = `auto:${++oneShotSessionSeq}`;
      return {
        key,
        session: this.getOrCreate(key, cwd),
        created: false,
        ephemeral: true,
      };
    }
    if (restart) {
      const restarted = await this.restartInstance(instance, cwd);
      return {
        key: namedInstanceKey(instance),
        session: restarted.session,
        created: restarted.created,
        previousPid: restarted.previousPid,
        ephemeral: false,
      };
    }
    const named = this.named(instance, cwd);
    return {
      key: named.key,
      session: named.session,
      created: named.created,
      ephemeral: false,
    };
  }

  getOrCreate(key: string, cwd?: string): PwshSession {
    let session = this.#sessions.get(key);
    if (!session || session.dead) {
      session = new PwshSession(key, this.#pwshPath, this.#runnerPath, cwd);
      this.#sessions.set(key, session);
    }
    return session;
  }

  /**
   * Get or create the named instance `name` rooted at `cwd`.
   *
   * The name is the identity: the first call fixes `cwd`, and a later call from
   * another directory is an error (a restart can move it). A dead process under
   * the name is rebuilt empty; the name survives, its state does not.
   */
  named(
    name: string,
    cwd: string,
  ): { session: PwshSession; created: boolean; key: string } {
    const inputError = sessionKeyInputError(cwd, name);
    if (inputError) throw new Error(inputError);
    const key = namedInstanceKey(name);
    let entry = this.#named.get(name);
    if (!entry) {
      if (this.#named.size >= MAX_NAMED_INSTANCES) {
        const live = this.listInstances()
          .map((instance) => instance.name)
          .join(", ");
        throw new Error(
          `Named instance limit reached (${MAX_NAMED_INSTANCES}); live instances: ${live}. Kill one with { action: "kill", instance: "<name>" }.`,
        );
      }
      entry = { key, cwd, createdAt: Date.now(), lastUsedAt: Date.now() };
      this.#named.set(name, entry);
      return { session: this.getOrCreate(key, cwd), created: true, key };
    }
    if (entry.cwd !== cwd) {
      throw new Error(
        `Instance '${name}' was created in ${entry.cwd}; it cannot run in ${cwd}. Restart it there (restart: true with that cwd) or use another instance name.`,
      );
    }
    entry.lastUsedAt = Date.now();
    return { session: this.getOrCreate(key, cwd), created: false, key };
  }

  /** Snapshot of one named instance, or undefined when the name is unknown. */
  instance(name: string): PwshInstanceSnapshot | undefined {
    const entry = this.#named.get(name);
    return entry ? this.#snapshot(name, entry) : undefined;
  }

  /** Every named instance, oldest first. */
  listInstances(): PwshInstanceSnapshot[] {
    return Array.from(this.#named.entries())
      .map(([name, entry]) => this.#snapshot(name, entry))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Kill a named instance's process tree and forget the name. Callers that
   * want to refuse a running instance check its snapshot first; the pool only
   * performs the kill.
   */
  killInstance(name: string): PwshInstanceSnapshot | undefined {
    const entry = this.#named.get(name);
    if (!entry) return undefined;
    const snapshot = this.#snapshot(name, entry);
    this.#named.delete(name);
    this.dispose(entry.key);
    return snapshot;
  }

  /**
   * Restart a named instance, optionally moving it to `cwd` (the escape hatch
   * for a cwd mismatch). An unknown name is created on first use.
   */
  async restartInstance(
    name: string,
    cwd: string,
  ): Promise<{ session: PwshSession; previousPid?: number; created: boolean }> {
    const inputError = sessionKeyInputError(cwd, name);
    if (inputError) throw new Error(inputError);
    const key = namedInstanceKey(name);
    const entry = this.#named.get(name);
    if (!entry) {
      const created = this.named(name, cwd);
      return { session: created.session, created: true };
    }
    const previousPid = this.#sessions.get(key)?.pid;
    entry.cwd = cwd;
    entry.lastUsedAt = Date.now();
    const session = await this.restart(key, cwd);
    return { session, previousPid, created: false };
  }

  #snapshot(
    name: string,
    entry: { key: string; cwd: string; createdAt: number; lastUsedAt: number },
  ): PwshInstanceSnapshot {
    const session = this.#sessions.get(entry.key);
    return {
      name,
      key: entry.key,
      cwd: entry.cwd,
      pid: session?.pid,
      state: session?.busy ? "running" : "idle",
      dead: session ? session.dead : true,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
    };
  }

  /**
   * Kill the pooled session for `key` and install a started, empty one under
   * the same key. The old process tree dies first (awaited), so anything it
   * held - most visibly a file lock from an assembly `Add-Type` loaded - is
   * released before the caller's next command runs.
   */
  async restart(key: string, cwd?: string): Promise<PwshSession> {
    const previous = this.#sessions.get(key);
    if (previous) {
      // Drop it from the pool before the await: a command arriving mid-restart
      // must not grab the dying session.
      this.#sessions.delete(key);
      await previous.dispose();
    }
    // A caller that arrived during the kill awaited above installs a fresh
    // session of its own; adopt that one instead of overwriting it, which would
    // orphan its process outside the pool (nothing left to dispose it).
    const raced = this.#sessions.get(key);
    if (raced && !raced.dead) {
      raced.start();
      return raced;
    }
    const session = new PwshSession(key, this.#pwshPath, this.#runnerPath, cwd);
    this.#sessions.set(key, session);
    session.start();
    return session;
  }
  dispose(key: string, options?: { tree?: boolean }): void {
    const s = this.#sessions.get(key);
    if (s) {
      this.#sessions.delete(key);
      void s.dispose(options);
    }
  }

  /** Live pids for a pooled session, for job inspectors (empty once it is gone). */
  pidFor(key: string): readonly number[] {
    const pid = this.#sessions.get(key)?.pid;
    return pid == null ? [] : [pid];
  }

  disposeAll(): void {
    for (const s of this.#sessions.values()) void s.dispose();
    this.#sessions.clear();
    this.#named.clear();
  }
}
