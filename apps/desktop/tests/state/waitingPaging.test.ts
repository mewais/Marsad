import { describe, expect, it } from "vitest";
import type { Api } from "../../src/bridge/api";
import type { HistoryRequest, SessionEvent, SessionSnapshot } from "../../src/bridge/wire";
import type { Feeds } from "../../src/state/feeds";
import { createAppStore } from "../../src/state/model";
import { createTranscripts } from "../../src/state/transcript";

/*
 * C5: while a session's snapshot is not loaded (the prefix/waiting phase) the transcript shows one read-only newest page and has
 * no subscription. Backward paging of the durable prefix is allowed meanwhile, with the same `history(before)` call the pager uses:
 * still read-only, no subscription, and no gate on the snapshot. When the snapshot loads, the held window (paged included) is
 * kept and the gap from its newest event up to the snapshot's cursor is filled.
 */

const KEY = "host1/sess1";

const ev = (cursor: number): SessionEvent =>
  ({ cursor, t: 0, kind: "agent", event: { type: "assistant_delta", text: `e${cursor}`, message_id: `m${cursor}` } }) as unknown as SessionEvent;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ev(from + i));
const cursors = (events: readonly SessionEvent[]) => events.map((e) => e.cursor);

/** A fake daemon over `log` (mutable: the test appends to it) honouring `before`, `after`, `limit`; `epoch` is served with every page. */
function fakeDaemon(log: SessionEvent[]) {
  const calls: HistoryRequest[] = [];
  const subs: { from: number; cb: (e: SessionEvent) => void; closed: boolean }[] = [];
  const page = (r: HistoryRequest) => {
    const pool = log.filter((e) => (r.before == null || e.cursor < r.before) && (r.after == null || e.cursor > r.after));
    const events = r.after != null ? pool.slice(0, r.limit) : pool.slice(Math.max(0, pool.length - r.limit));
    return { events, has_more: pool.length > events.length, epoch: "e1" };
  };
  const api = {
    history: async (_host: string, r: HistoryRequest) => {
      calls.push(r);
      return page(r);
    },
    subscribe: {
      sessionEvents: (_host: string, _id: string, from: number, cb: (e: SessionEvent) => void) => {
        const s = { from, cb, closed: false };
        subs.push(s);
        return () => {
          s.closed = true;
        };
      },
    },
  };
  return { api: api as unknown as Api, calls, subs, open: () => subs.filter((s) => !s.closed) };
}

async function settle() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

/** A session whose snapshot is not loaded yet (cursor where it is so far). */
function setup(log: SessionEvent[], snap: { cursor: number; loaded: boolean }) {
  const daemon = fakeDaemon(log);
  const store = createAppStore({ sessions: { [KEY]: { ...snap, earlier: { state: { kind: "none" }, items: 0 } } as unknown as SessionSnapshot } });
  const feeds = { open: (_n: string, start: (onEnd: () => void) => () => void) => start(() => undefined) } as unknown as Feeds;
  const t = createTranscripts(store, daemon.api, feeds);
  const slice = () => store.get().transcripts[KEY];
  const snapshot = (p: { cursor?: number; loaded?: boolean }) =>
    store.set((s) => ({ ...s, sessions: { ...s.sessions, [KEY]: { ...s.sessions[KEY]!, ...p } } }));
  return { store, t, daemon, slice, snapshot };
}

describe("paging the durable prefix while the session loads (C5)", () => {
  it("paging_earlier_works_while_waiting", async () => {
    // 1000 durable events; the snapshot is not loaded, so the transcript shows the newest page (941..1000) read-only.
    const { t, daemon, slice } = setup(range(1, 1000), { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();
    expect(cursors(slice()!.events)).toEqual(cursors(range(941, 1000)));
    expect(slice()!.hasMore).toBe(true);

    // The reader pages up: the page before the oldest held event, through the same history call the pager uses.
    await t.loadEarlier(KEY);
    await settle();
    expect(daemon.calls[daemon.calls.length - 1]).toMatchObject({ before: 941, limit: 500, max_bytes: 1024 * 1024 });
    expect(cursors(slice()!.events)).toEqual(cursors(range(441, 1000)));
    expect(slice()!.hasMore).toBe(true);
    expect(slice()!.loading).toBe(false);
    expect(slice()!.error).toBeUndefined();
  });

  it("no_subscription_and_no_gates_until_loaded_while_paging", async () => {
    const { t, daemon, slice, store } = setup(range(1, 1000), { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();

    // Two pages up while the session still loads: nothing is subscribed, and no request reads after a cursor (no gap fill,
    // no earlier-list fetch) — the paging is not held back by the snapshot.
    await t.loadEarlier(KEY);
    await settle();
    await t.loadEarlier(KEY);
    await settle();
    expect(daemon.subs).toHaveLength(0);
    expect(daemon.calls.every((r) => r.after == null && r.earlier !== true)).toBe(true);
    // The first call is the newest page of the prefix (no `before`); then the two pages up.
    expect(daemon.calls.map((r) => r.before)).toEqual([undefined, 941, 441]);
    // The second page reaches the start of the durable prefix: the whole of it is held, and the snapshot is still not loaded.
    expect(cursors(slice()!.events)).toEqual(cursors(range(1, 1000)));
    expect(slice()!.hasMore).toBe(false);
    expect(store.get().sessions[KEY]!.loaded).toBe(false);
  });

  it("loaded_after_paging_keeps_window_and_fills_gap", async () => {
    const log = range(1, 1000);
    const { t, daemon, slice, snapshot } = setup(log, { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();
    await t.loadEarlier(KEY);
    await settle();
    expect(cursors(slice()!.events)[0]).toBe(441);

    // The session finishes loading meanwhile: 10 more events, the snapshot's cursor moves to 1010.
    log.push(...range(1001, 1010));
    snapshot({ cursor: 1010, loaded: true });
    await settle();

    expect(daemon.subs).toHaveLength(1);
    expect(daemon.subs[0].from).toBe(1010);
    // The gap is filled forward from the newest held event; the paged window is not replaced.
    expect(daemon.calls.filter((r) => r.after != null)).toEqual([expect.objectContaining({ after: 1000, before: 1011 })]);
    // Nothing paged is dropped: every cursor from the paged window's oldest (441) to the snapshot's (1010) is held, in order.
    // (The background pager then goes on up to its resident bound, so the window may start earlier than 441.)
    const got = cursors(slice()!.events);
    expect(got[got.length - 1]).toBe(1010);
    expect(got.filter((c) => c >= 441)).toEqual(Array.from({ length: 1010 - 441 + 1 }, (_, i) => 441 + i));
    expect(got.every((c, i) => i === 0 || c === got[i - 1] + 1)).toBe(true);
  });
});
