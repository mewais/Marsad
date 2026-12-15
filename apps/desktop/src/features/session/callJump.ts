import type { RowItem } from "./toolRuns";

/**
 * A request to show a tool call in a session's transcript, made from outside the transcript (the background strip). The transcript
 * takes it when it hears of it, or when it mounts (the strip may open it from another section, or from a subagent's transcript).
 * One request per session: a newer one replaces a request nobody has taken yet.
 */
const pending = new Map<string, string>();
const listeners = new Set<(sessionKey: string) => void>();

export function requestCallJump(sessionKey: string, callId: string): void {
  pending.set(sessionKey, callId);
  for (const listener of [...listeners]) listener(sessionKey);
}

/** The call id requested for the session, once: it is taken by the transcript that shows it. */
export function takeCallJump(sessionKey: string): string | undefined {
  const callId = pending.get(sessionKey);
  pending.delete(sessionKey);
  return callId;
}

/** Calls `listener` with the session key of each request made from now on. Returns the function that stops it. */
export function onCallJump(listener: (sessionKey: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The cursor of the tool call `callId` among loaded rows: the call's own first event, which the jump resolves to the row it was
 * folded into (a call inside a tool run is in that run's row). Undefined when none of the rows is that call.
 */
export function callCursor(rows: readonly RowItem[], callId: string): number | undefined {
  for (const row of rows) {
    if (row.kind === "tool" && row.callId === callId) return row.span.from;
    if (row.kind === "toolrun") {
      const call = row.calls.find((c) => c.callId === callId);
      if (call) return call.span.from;
    }
  }
  return undefined;
}
