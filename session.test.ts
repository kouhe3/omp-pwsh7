import { expect, test } from "bun:test";
import { PwshSessionPool } from "./session";

test("a one-shot acquisition gets a private key and an ephemeral session", async () => {
  const sessions = new PwshSessionPool();
  const first = await sessions.acquire({ cwd: process.cwd() });
  const second = await sessions.acquire({ cwd: process.cwd() });

  expect(first.key.startsWith("auto:")).toBe(true);
  expect(second.key.startsWith("auto:")).toBe(true);
  expect(first.key).not.toBe(second.key);
  expect(first.ephemeral).toBe(true);
  expect(first.created).toBe(false);
  expect(first.session).toBeDefined();
  sessions.disposeAll();
});

test("a named acquisition fixes the name and its cwd", async () => {
  const sessions = new PwshSessionPool();
  const cwd = process.cwd();
  const created = await sessions.acquire({ cwd, instance: "build" });
  expect(created.key).toBe("instance:build");
  expect(created.created).toBe(true);
  expect(created.ephemeral).toBe(false);

  const reused = await sessions.acquire({ cwd, instance: "build" });
  expect(reused.key).toBe("instance:build");
  expect(reused.created).toBe(false);
  expect(reused.session).toBe(created.session);

  // A name is at most one directory deep.
  await expect(
    sessions.acquire({ cwd: `${cwd}/nested`, instance: "build" }),
  ).rejects.toThrow("cannot run in");
  sessions.disposeAll();
});

test("the instance cap refuses the next name", async () => {
  const sessions = new PwshSessionPool();
  for (let index = 0; index < 8; index++) {
    await sessions.acquire({ cwd: process.cwd(), instance: `i${index}` });
  }
  await expect(
    sessions.acquire({ cwd: process.cwd(), instance: "overflow" }),
  ).rejects.toThrow("Named instance limit reached (8)");
  sessions.disposeAll();
});

test("control characters can never become a pool key", async () => {
  const sessions = new PwshSessionPool();
  await expect(
    sessions.acquire({ cwd: process.cwd(), instance: "a\nb" }),
  ).rejects.toThrow("instance may not contain control characters");
  await expect(
    sessions.acquire({ cwd: `${process.cwd()}\n`, instance: "clean" }),
  ).rejects.toThrow("cwd may not contain control characters");
  // The same rule holds when a caller reaches the registry directly.
  expect(() => sessions.named("a\nb", process.cwd())).toThrow(
    "instance may not contain control characters",
  );
  sessions.disposeAll();
});