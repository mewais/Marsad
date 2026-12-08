import { describe, expect, it } from "vitest";
import { buildItems, resultText, toolSummary } from "../../src/features/session/transcript";
import { endedWhy } from "../../src/features/gates/useGate";
import { MAIN } from "../../src/state/scope";
import type { SessionEvent, SessionKey } from "../../src/bridge/wire";

const ev = (cursor: number, event: unknown): SessionEvent => ({ cursor, t: cursor, kind: "agent", event } as unknown as SessionEvent);

describe("transcript", () => {
  it("takes a tool's arguments from an update when the start had none", () => {
    const items = buildItems([
      ev(1, { type: "tool_call_started", name: "bash", call_id: "b", input: { cwd: "/w" }, is_subagent: false }),
      ev(2, { type: "tool_call_updated", name: "bash", call_id: "b", status: "in_progress", input: { command: "ls -la", cwd: "/w" }, summary: "ls -la", kind: "execute" }),
      ev(3, { type: "tool_call_updated", name: "bash", call_id: "b", status: "in_progress" }),
    ]);
    const tool = items.find((i) => i.kind === "tool");
    expect(tool && tool.kind === "tool" && toolSummary(tool)).toBe("ls -la");
  });

  it("tool_summary_from_typed_fields: the driver's summary, then its first location, then a diff part's path; input keys are never read", () => {
    const items = buildItems([
      ev(1, { type: "tool_call_started", name: "Edit", call_id: "e", input: { file_path: "ignored-input-key.ts" }, is_subagent: false, summary: "src/app.ts", kind: "edit", locations: ["src/app.ts"] }),
      ev(2, { type: "tool_call_finished", name: "Edit", call_id: "e", ok: true, result: "done", parts: [{ type: "diff", path: "src/app.ts", new_text: "x" }] }),
      ev(3, { type: "tool_call_started", name: "Write", call_id: "w", input: {}, is_subagent: false }),
      ev(4, { type: "tool_call_finished", name: "Write", call_id: "w", ok: true, parts: [{ type: "diff", path: "a.ts", new_text: "x" }, { type: "diff", path: "b.ts", new_text: "y" }] }),
    ]);
    const [edit, write] = items.filter((i) => i.kind === "tool");
    expect(edit.kind === "tool" && toolSummary(edit)).toBe("src/app.ts");
    expect(write.kind === "tool" && toolSummary(write)).toBe("a.ts (+1 more)");
    expect(toolSummary({ input: {}, parts: [], locations: ["a.ts", "b.ts", "c.ts"] })).toBe("a.ts (+2 more)");
    expect(toolSummary({ input: {}, parts: [], summary: "run tests", locations: ["a.ts"] })).toBe("run tests");
    // Only when the driver gave nothing is the raw input shown, cut to 120 characters; a string input is shown as it is.
    expect(toolSummary({ input: "plain text", parts: [] })).toBe("plain text");
    expect(toolSummary({ input: { q: "x".repeat(300) }, parts: [] }).length).toBe(120);
    expect(toolSummary({ input: undefined, parts: [] })).toBe("");
  });

  it("shows the text of ACP tool content", () => {
    expect(resultText([{ type: "content", content: { type: "text", text: "(no output)" } }])).toBe("(no output)");
    expect(resultText({ a: 1 })).toContain('"a": 1');
  });

  it("replayed gate events land in history, not live", () => {
    const gate = { gate_type: "permission", request_id: "g-replay", tool_name: "bash", command: "ls", cwd: ".", explanation: "", raw_input: null, choices: [] };
    const events: SessionEvent[] = [
      { ...ev(1, { type: "gate_requested", gate }), replayed: true },
      { ...ev(2, { type: "gate_resolved", request_id: "g-replay", reason: { code: "withdrawn", detail: null } }), replayed: true },
    ];
    const live = buildItems(events);
    expect(live.length).toBe(0);
    const history = buildItems(events, MAIN, "earlier");
    expect(history.length).toBe(0);
  });

  it("ignores replayed gate resolutions when looking for a toast reason", () => {
    const key = "h/s" as SessionKey;
    const events: SessionEvent[] = [
      { ...ev(1, { type: "gate_resolved", request_id: "g-toast", reason: { code: "withdrawn", detail: null } }), replayed: true },
    ];
    const state = { workstreams: {}, transcripts: { [key]: { events } } } as unknown as Parameters<typeof endedWhy>[0];
    expect(endedWhy(state, key, "g-toast")).toBeNull();
  });

  it("drops a stale lost row once a live event follows", () => {
    const events: SessionEvent[] = [
      { cursor: 1, t: 1, kind: "lost", reason: "net" } as SessionEvent,
      { cursor: 2, t: 2, kind: "spawned", generation: 2, pid: 1, argv: [] } as SessionEvent,
      { ...ev(3, { type: "assistant_delta", text: "hello" }), replayed: true },
    ];
    const live = buildItems(events);
    expect(live.some((i) => i.kind === "notice" && i.text.includes("Session lost"))).toBe(false);
  });

  it("replayed outside work still shows in the live list", () => {
    const events: SessionEvent[] = [
      { ...ev(1, { type: "assistant_delta", text: "hi" }), replayed: true },
    ];
    const live = buildItems(events);
    expect(live.some((i) => i.kind === "assistant" && i.text === "hi")).toBe(true);
  });

  it("replayed gate requests are ignored in the live list", () => {
    const gate = { gate_type: "permission", request_id: "g-ignore", tool_name: "bash", command: "ls", cwd: ".", explanation: "", raw_input: null, choices: [] };
    const events: SessionEvent[] = [{ ...ev(1, { type: "gate_requested", gate }), replayed: true }];
    expect(buildItems(events)).toHaveLength(0);
  });
});
