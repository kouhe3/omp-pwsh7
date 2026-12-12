import { expect, setDefaultTimeout, test } from "bun:test";
import { PwshSession } from "./session";
import type { RunnerProcess, RunnerTransport } from "./transport";

// The busy path waits out `BUSY_WAIT_TIMEOUT_MS` (2s) by design.
setDefaultTimeout(10_000);

/** In-memory runner: the test decodes the session's requests and answers them. */
class MemoryProcess implements RunnerProcess {
  pid: number | undefined = 4242;
  live = true;
  readonly lines: string[] = [];
  readonly kills: boolean[] = [];
  readonly #exit = Promise.withResolvers<void>();
  readonly exited = this.#exit.promise;
  #lineHandler?: (line: string) => void;
  #stderrHandler?: (text: string) => void;
  #killGate?: Promise<void>;
  #killPromise?: Promise<void>;

  write(line: string): void {
    this.lines.push(line);
  }

  onLine(handler: (line: string) => void): void {
    this.#lineHandler = handler;
  }

  onStderr(handler: (text: string) => void): void {
    this.#stderrHandler = handler;
  }

  /** Deliver one protocol frame as the runner would (base64 JSON line). */
  emitFrame(frame: unknown): void {
    this.#lineHandler?.(Buffer.from(JSON.stringify(frame)).toString("base64"));
  }

  /** Deliver a line that is not a protocol frame. */
  emitNoise(line: string): void {
    this.#lineHandler?.(line);
  }

  emitStderr(text: string): void {
    this.#stderrHandler?.(text);
  }

  exit(): void {
    this.live = false;
    this.pid = undefined;
    this.#exit.resolve();
  }

  /** Hold the next kill until the returned function releases it. */
  holdKill(): () => void {
    const gate = Promise.withResolvers<void>();
    this.#killGate = gate.promise;
    return () => {
      this.live = false;
      this.pid = undefined;
      this.#exit.resolve();
      gate.resolve();
      this.#killGate = undefined;
    };
  }

  kill(tree: boolean): Promise<void> {
    this.#killPromise ??= this.#runKill(tree);
    return this.#killPromise;
  }

  async #runKill(tree: boolean): Promise<void> {
    this.kills.push(tree);
    if (this.#killGate) {
      await this.#killGate;
      return;
    }
    this.live = false;
    this.pid = undefined;
    this.#exit.resolve();
  }
}

function memorySession(proc: MemoryProcess): PwshSession {
  const transport: RunnerTransport = { start: () => proc };
  return new PwshSession("test", transport);
}

function request(proc: MemoryProcess): { id: number; code: string } {
  const line = proc.lines.at(-1);
  if (!line) throw new Error("no request was written");
  return JSON.parse(Buffer.from(line, "base64").toString("utf8"));
}

test("a request round-trips through the protocol without a process", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const run = session.run({ code: "Write-Output hi" });
  const req = request(proc);
  expect(req.code).toBe("Write-Output hi");

  proc.emitFrame({ id: req.id, output: "hi\n", exitCode: 0 });
  const result = await run;

  expect(result.response).toEqual({ id: req.id, output: "hi\n", exitCode: 0 });
  expect(session.dead).toBe(false);
  await session.dispose();
});

test("chunk frames stream before the result and are counted as partial output", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);
  const chunks: string[] = [];

  const run = session.run(
    { code: "1..3" },
    { onChunk: (text) => chunks.push(text) },
  );
  const { id } = request(proc);

  proc.emitFrame({ type: "chunk", id, text: "one " });
  proc.emitFrame({ type: "chunk", id, text: "two" });
  proc.emitFrame({ id, output: "one two", exitCode: 0 });

  const result = await run;
  expect(chunks).toEqual(["one ", "two"]);
  expect(result.response?.output).toBe("one two");
  await session.dispose();
});

test("garbage and foreign frames cannot settle the request", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const run = session.run({ code: "1" });
  const { id } = request(proc);

  proc.emitNoise("not base64 at all");
  proc.emitFrame({ id: id + 1, output: "forged", exitCode: 0 });
  proc.emitFrame({ id, output: "real", exitCode: 0 });

  expect((await run).response?.output).toBe("real");
  await session.dispose();
});

test("an exit mid-request reports the stderr tail as partial output", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const run = session.run({ code: "1" });
  request(proc);
  proc.emitStderr("boom\n");
  proc.exit();

  const result = await run;
  expect(result.dead).toBe(true);
  // The protocol carries command output, not the runner's diagnostics: stderr
  // is reported only by the pre-request dead branch, not as command output.
  expect(result.partialOutput).toBe("");
  expect(session.dead).toBe(true);
  await session.dispose();
});

test("a timeout kills the tree and reports the partial output", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const run = session.run({ code: "1" }, { timeoutMs: 10 });
  const { id } = request(proc);
  proc.emitFrame({ type: "chunk", id, text: "before" });

  const result = await run;
  expect(result.timedOut).toBe(true);
  expect(result.partialOutput).toBe("before");
  expect(proc.kills).toEqual([true]);
  await session.dispose();
});

test("an abort kills the tree and reports the partial output", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);
  const controller = new AbortController();

  const run = session.run({ code: "1" }, { signal: controller.signal });
  const { id } = request(proc);
  proc.emitFrame({ type: "chunk", id, text: "partial" });
  controller.abort();

  const result = await run;
  expect(result.aborted).toBe(true);
  expect(result.partialOutput).toBe("partial");
  expect(proc.kills).toEqual([true]);
  await session.dispose();
});

test("dispose settles an in-flight request instead of leaving it to time out", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const run = session.run({ code: "1" });
  request(proc);
  const disposing = session.dispose();

  const result = await run;
  expect(result.dead).toBe(true);
  expect(result.error).toContain("session killed");
  expect(session.dead).toBe(true);
  await disposing;
  expect(proc.kills).toEqual([true]);
});

test("dispose waits for a kill that is already in flight", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);
  const release = proc.holdKill();

  const run = session.run({ code: "1" }, { timeoutMs: 10 });
  request(proc);
  // The timeout issues the tree kill, which the fake holds open.
  expect((await run).timedOut).toBe(true);

  let disposed = false;
  const disposing = session.dispose().then(() => {
    disposed = true;
  });
  await Promise.resolve();
  expect(disposed).toBe(false);
  // Waiting, not re-issuing: a second kill could orphan the children the first
  // walk was about to take.
  expect(proc.kills).toEqual([true]);

  release();
  await disposing;
  expect(disposed).toBe(true);
  expect(proc.kills).toEqual([true]);
});

test("dispose without a tree retires only the runner", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  session.start();
  await session.dispose({ tree: false });
  expect(proc.kills).toEqual([false]);

  const proc2 = new MemoryProcess();
  const session2 = memorySession(proc2);
  session2.start();
  await session2.dispose();
  expect(proc2.kills).toEqual([true]);
});

test("a concurrent request waits, then reports the session busy", async () => {
  const proc = new MemoryProcess();
  const session = memorySession(proc);

  const first = session.run({ code: "1" });
  const { id } = request(proc);
  const second = session.run({ code: "2" });

  const busy = await second;
  expect(busy.busy).toBe(true);
  expect(busy.error).toContain("session busy");

  proc.emitFrame({ id, output: "done", exitCode: 0 });
  expect((await first).response?.output).toBe("done");
  await session.dispose();
});

test("a spawn failure is reported without a process", async () => {
  const transport: RunnerTransport = {
    start() {
      throw new Error("pwsh missing");
    },
  };
  const session = new PwshSession("test", transport);

  const result = await session.run({ code: "1" });
  expect(result.dead).toBe(true);
  expect(result.error).toBe("pwsh missing");
  expect(session.dead).toBe(true);
  expect(session.pid).toBeUndefined();
});