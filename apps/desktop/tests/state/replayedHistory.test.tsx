import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EARLIER_SPECS } from "../../src/bridge/fixture/earlier";
import { SPECS } from "../../src/bridge/fixture/sessions";
import type { SessionEvent } from "../../src/bridge/wire";
import { buildItems, type Item } from "../../src/features/session/transcript";
import { createApp, MAIN, scopeKey, type TranscriptSlice } from "../../src/state";
import { quietBackend, sessionByName } from "../helpers";

const COMPLETE = "resumed-invoice-rounding";
const GATE_ID = "q-earlier-plan";

/** A conversation's earlier history with a question the agent asked long ago (answered by nobody), its withdrawal, and an ordinary message. */
const OUTSIDE = [
  { at: 1_000, event: { type: "user_message" as const, text: "Outside item: keep the old plan for the rollout" } },
  {
    at: 2_000,
    event: {
      type: "gate_requested" as const,
      gate: {
        gate_type: "question" as const,
        request_id: GATE_ID,
        questions: [{ id: "Which plan?", header: "Plan", multi_select: false, allow_other: false, question: "Which plan?", options: [{ label: "Old", description: "" }] }],
      },
    },
  },
  { at: 3_000, event: { type: "gate_resolved" as const, request_id: GATE_ID, reason: { code: "withdrawn" as const } } },
];

const noticesOf = (items: readonly Item[]) => items.filter((i) => i.kind === "notice");

describe("replayed history: a continue reloads the conversation without raising its old gates or notices", () => {
  it("the earlier page is not replay-marked, but still shows the outside items with no live gate or notice", async () => {
    localStorage.clear();
    const backend = quietBackend({ specs: [...SPECS, ...EARLIER_SPECS] });
    const app = createApp(backend);
    const s = sessionByName(backend, COMPLETE);
    await waitFor(() => expect(app.store.get().sessions[s.key]).toBeDefined());
    backend.earlier(s.host, s.id).add(OUTSIDE);
    await backend.request("sessions.stop", { id: s.id }, { host: s.host });

    // The wire: the earlier page's events are not replay-marked; the session's own events are not either.
    const page = (await backend.request("session.history", { id: s.id, earlier: true, limit: 500, scope: { kind: "all" } }, { host: s.host })) as { events: SessionEvent[] };
    const outside = page.events.filter((e) => e.kind === "agent" && e.event.type === "history");
    expect(outside.length).toBeGreaterThanOrEqual(OUTSIDE.length);
    expect(outside.some((e) => e.replayed)).toBe(false);
    const own = (await backend.request("session.history", { id: s.id, limit: 500, scope: { kind: "all" } }, { host: s.host })) as { events: SessionEvent[] };
    expect(own.events.some((e) => e.replayed)).toBe(false);

    app.transcripts.open(s.key);
    const earlierOf = () => app.store.get().transcripts[scopeKey(s.key, MAIN)] as TranscriptSlice | undefined;
    await waitFor(() => expect(earlierOf()?.earlier.events.some((e) => e.kind === "agent" && e.event.type === "history" && e.event.event.type === "user_message")).toBe(true));

    // The control: the same gate events delivered as live ones would raise the withdrawal as a notice; the earlier part keeps it quiet.
    const liveFold = buildItems(
      outside.map((e) => ({ ...e, event: (e as any).event.event, replayed: undefined } as SessionEvent)),
      MAIN,
      "live",
    );
    expect(noticesOf(liveFold).length).toBeGreaterThan(0);

    // The continue: a new process starts, and the conversation's gate is not live again.
    await backend.request("sessions.continue", { id: s.id }, { host: s.host });
    await waitFor(() => expect(backend.snapshot(s.host, s.id).generation).toBe(2));
    expect(backend.snapshot(s.host, s.id).pending_gates.some((g) => g.gate.request_id === GATE_ID)).toBe(false);

    const slice = earlierOf();
    expect(slice).toBeDefined();
    // The outside items still show, and none of the replayed withdrawal became a notice.
    const earlierItems = buildItems(slice!.earlier.events, MAIN, "earlier");
    expect(JSON.stringify(earlierItems)).toContain("Outside item: keep the old plan");
    // Baseline: the same history without the gate's own items (the scripted history has notices of its own).
    const gateItem = (e: SessionEvent) => e.kind === "agent" && e.event.type === "history" && (e.event.event.type === "gate_requested" || e.event.event.type === "gate_resolved");
    const without = buildItems(slice!.earlier.events.filter((e) => !gateItem(e)), MAIN, "earlier");
    expect(noticesOf(earlierItems).length).toBe(noticesOf(without).length);
    expect(noticesOf(buildItems(slice!.events, MAIN, "live")).filter((n) => n.text.includes("Which plan"))).toEqual([]);
    backend.dispose();
  });
});
