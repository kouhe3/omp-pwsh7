import { expect, test } from "bun:test";
import { lookupIntent, oneLineIntent, recordIntent } from "./intent";

test("an intent is readable by call id and by its args object", () => {
  const args = { command: "Get-ChildItem" };
  recordIntent({ toolCallId: "call_1", args, intent: "List files" });

  expect(lookupIntent({ toolCallId: "call_1" })).toBe("List files");
  expect(lookupIntent({ args })).toBe("List files");
  expect(lookupIntent({ toolCallId: "missing" })).toBeUndefined();
  expect(lookupIntent({ args: { command: "other" } })).toBeUndefined();
  expect(lookupIntent({})).toBeUndefined();
});

test("an intent is flattened and stripped before storage", () => {
  recordIntent({ toolCallId: "call_2", intent: "List\u001b[31m\nlarge\tfiles" });
  expect(lookupIntent({ toolCallId: "call_2" })).toBe("List large files");
  expect(oneLineIntent("Do\u001b[31mthing")).toBe("Dothing");
  expect(oneLineIntent("a\n\n b")).toBe("a b");
});

test("a later record updates the same key", () => {
  recordIntent({ toolCallId: "call_3", intent: "First" });
  recordIntent({ toolCallId: "call_3", intent: "Second" });
  expect(lookupIntent({ toolCallId: "call_3" })).toBe("Second");
});

test("args win when both keys resolve", () => {
  const args = {};
  recordIntent({ toolCallId: "call_4", intent: "By id" });
  recordIntent({ args, intent: "By args" });
  expect(lookupIntent({ toolCallId: "call_4", args })).toBe("By args");
});

test("only the newest 64 call ids stay addressable", () => {
  for (let index = 0; index <= 64; index += 1) {
    recordIntent({ toolCallId: `call_${index}`, intent: `Job ${index}` });
  }
  expect(lookupIntent({ toolCallId: "call_0" })).toBeUndefined();
  expect(lookupIntent({ toolCallId: "call_1" })).toBe("Job 1");
  expect(lookupIntent({ toolCallId: "call_64" })).toBe("Job 64");
});

test("a missing or non-string intent records nothing", () => {
  recordIntent({ toolCallId: "call_empty", intent: undefined });
  recordIntent({ toolCallId: "call_number", intent: 7 });
  recordIntent({ toolCallId: "call_blank", intent: "   " });
  expect(lookupIntent({ toolCallId: "call_empty" })).toBeUndefined();
  expect(lookupIntent({ toolCallId: "call_number" })).toBeUndefined();
  expect(lookupIntent({ toolCallId: "call_blank" })).toBeUndefined();

  // A non-object args value is ignored rather than crashing the recorder.
  recordIntent({ args: "not an object", intent: "Ignored key" });
  expect(lookupIntent({ args: "not an object" })).toBeUndefined();
});