/**
 * The intent declared for one call, recorded once and read by both surfaces.
 *
 * The host hands two views of the same call: the live args object to the card
 * renderers, and the call id to `execute` and every job record. A job's label
 * is read long after its call returned, so it asks by call id; a card may be
 * painted from an args object whose `i` was stripped, so it asks by args.
 */
import { sanitizeTerminalText } from "./sanitize";

/** Call ids whose intent stays addressable; a label is read within a job's life. */
const MAX_REMEMBERED_CALLS = 64;

/**
 * Flatten a model-authored intent to one control-free line.
 *
 * Whitespace runs collapse to one space: a newline inside a rendered row splits
 * the card in the terminal. Control sequences are stripped because `i` and
 * `jobId` are model-authored, so a raw ESC here reaches the terminal unfiltered
 * (see `sanitizeTerminalText`).
 */
export function oneLineIntent(intent: unknown): string {
  return typeof intent === "string"
    ? sanitizeTerminalText(intent).replace(/\s+/g, " ").trim()
    : "";
}

/** What a caller records: the declared intent plus the keys it can be read by. */
export interface IntentRecord {
  toolCallId?: string;
  args?: unknown;
  intent: unknown;
}

/** How a reader asks for a recorded intent. */
export interface IntentQuery {
  toolCallId?: string;
  args?: unknown;
}

const byCallId = new Map<string, string>();
const byArgs = new WeakMap<object, string>();

/**
 * Record one call's intent under its call id and/or its live args object.
 * Re-recording an id keeps it most-recently-used, so eviction stays LRU.
 */
export function recordIntent({ toolCallId, args, intent }: IntentRecord): void {
  const clean = oneLineIntent(intent);
  if (clean.length === 0) return;
  if (toolCallId !== undefined && toolCallId.length > 0) {
    byCallId.delete(toolCallId);
    byCallId.set(toolCallId, clean);
    while (byCallId.size > MAX_REMEMBERED_CALLS) {
      const oldest = byCallId.keys().next();
      if (oldest.done) break;
      byCallId.delete(oldest.value);
    }
  }
  if (typeof args === "object" && args !== null) byArgs.set(args, clean);
}

/** The intent recorded for this call, by args object first, then by call id. */
export function lookupIntent({ toolCallId, args }: IntentQuery): string | undefined {
  if (typeof args === "object" && args !== null) {
    const fromArgs = byArgs.get(args);
    if (fromArgs !== undefined) return fromArgs;
  }
  return toolCallId === undefined ? undefined : byCallId.get(toolCallId);
}