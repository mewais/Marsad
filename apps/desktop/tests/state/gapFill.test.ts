import { describe, expect, it } from "vitest";
import type { Api } from "../../src/bridge/api";
import type { HistoryRequest, SessionEvent, SessionSnapshot } from "../../src/bridge/wire";
import type { Feeds } from "../../src/state/feeds";
import { createAppStore } from "../../src/state/model";
import { CLOSED_KEEP, createTranscripts } from "../../src/state/transcript";

/*
 * D5: a transcript opens only at a loaded snapshot. While the session loads it shows its durable prefix read-only (no subscription);
 * once loaded, and on every reopen of a held window, it subscribes at the snapshot's cursor C and fills the gap between the newest
 * event held and C with one forward page (`after`). A gap too wide for that page, or one in a new epoch, replaces the window.
 */

const KEY = "host1/sess1";

const ev = (cursor: number): SessionEvent =>
  ({ cursor, t: 0, kind: "agent", event: { type: "assistant_delta", text: `e${cursor}`, message_id: `m${cursor}` } }) as unknown as SessionEvent;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ev(from + i));
const cursors = (events: readonly SessionEvent[]) => events.map((e) => e.cursor);

/** A fake daemon over `log` (mutable: the test appends to it) honouring `before`, `after`, `limit`, and serving `epoch`. */
function fakeDaemon(log: SessionEvent[]) {
  const calls: HistoryRequest[] = [];
  const subs: { from: number; cb: (e: SessionEvent) => void; closed: boolean }[] = [];
  const state = { epoch: "e1" };
  const page = (r: HistoryRequest) => {
    const pool = log.filter((e) => (r.before == null || e.cursor < r.before) && (r.after == null || e.cursor > r.after));
    const events = r.after != null ? pool.slice(0, r.limit) : pool.slice(Math.max(0, pool.length - r.limit));
    return { events, has_more: pool.length > events.length, epoch: state.epoch };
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
  return { api: api as unknown as Api, calls, subs, state, open: () => subs.filter((s) => !s.closed) };
}

async function settle() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

function setup(log: SessionEvent[], snap: { cursor: number; loaded: boolean }) {
  const daemon = fakeDaemon(log);
  const store = createAppStore({ sessions: { [KEY]: { ...snap, earlier: { state: { kind: "none" }, items: 0 } } as unknown as SessionSnapshot } });
  const feeds = { open: (_n: string, start: (onEnd: () => void) => () => void) => start(() => undefined) } as unknown as Feeds;
  const t = createTranscripts(store, daemon.api, feeds);
  const slice = () => store.get().transcripts[KEY];
  /** The daemon's snapshot moves (the store is fed by the fleet subscription in the app). */
  const snapshot = (p: { cursor?: number; loaded?: boolean }) =>
    store.set((s) => ({ ...s, sessions: { ...s.sessions, [KEY]: { ...s.sessions[KEY]!, ...p } } }));
  return { store, t, daemon, slice, snapshot };
}

/** Close KEY and evict it by opening and closing CLOSED_KEEP others after it. */
async function evict(t: ReturnType<typeof createTranscripts>, store: ReturnType<typeof createAppStore>, close: () => void) {
  close();
  for (let i = 0; i < CLOSED_KEEP; i++) {
    const other = `host1/other${i}`;
    store.set((s) => ({ ...s, transcripts: { ...s.transcripts, [other]: { events: [ev(1)], hasMore: false, loading: false, earlier: { events: [], hasMore: false, loading: false } } } }));
    t.open(other)();
    await settle();
  }
}

describe("a transcript opens only at a loaded snapshot (D5)", () => {
  it("unloaded_session_opens_with_one_history_call_and_no_subscription", async () => {
    const { t, daemon, slice } = setup(range(1, 100), { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.calls[0].after ?? undefined).toBeUndefined();
    expect(daemon.calls[0].before ?? undefined).toBeUndefined();
    expect(daemon.subs).toHaveLength(0);
    // The prefix is shown, read-only, with the epoch it was read in.
    expect(cursors(slice()!.events)).toEqual(cursors(range(41, 100)));
    expect(slice()!.epoch).toBe("e1");
    expect(slice()!.loading).toBe(false);
  });

  it("on_loaded_one_subscribe_at_C_and_one_gap_request", async () => {
    const log = range(1, 100);
    const { t, daemon, snapshot } = setup(log, { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();
    // The actor finishes loading: the log grew past the prefix.
    log.push(...range(101, 130));
    snapshot({ cursor: 130, loaded: true });
    await settle();
    expect(daemon.subs).toHaveLength(1);
    expect(daemon.subs[0].from).toBe(130);
    const gaps = daemon.calls.filter((r) => r.after != null);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ after: 100, before: 131, limit: 2000, max_bytes: 4 * 1024 * 1024 });
    // A later snapshot change does not open it again.
    snapshot({ cursor: 131 });
    await settle();
    expect(daemon.subs).toHaveLength(1);
    expect(daemon.calls.filter((r) => r.after != null)).toHaveLength(1);
  });

  it("no_duplicate_or_missing_cursor_across_gap", async () => {
    const log = range(1, 100);
    const { t, daemon, slice, snapshot } = setup(log, { cursor: 0, loaded: false });
    t.open(KEY);
    await settle();
    log.push(...range(101, 130));
    snapshot({ cursor: 130, loaded: true });
    // Live events (and a repeat of C) arrive before the gap page does: they are held and joined to it.
    await Promise.resolve();
    await Promise.resolve();
    const sub = daemon.open()[0];
    expect(sub).toBeDefined();
    for (const c of [130, 131, 132]) sub.cb(ev(c));
    await settle();
    sub.cb(ev(133));
    await settle();
    const got = cursors(slice()!.events);
    const first = got[0];
    expect(got).toEqual(Array.from({ length: 133 - first + 1 }, (_, i) => first + i));
  });

  it("too_large_gap_or_new_epoch_replaces_window", async () => {
    // Too large: more than one gap page between the newest held and C.
    {
      const log = range(1, 50);
      const { t, daemon, slice, snapshot } = setup(log, { cursor: 0, loaded: false });
      t.open(KEY);
      await settle();
      log.push(...range(51, 5000));
      snapshot({ cursor: 5000, loaded: true });
      await settle();
      const after = daemon.calls.findIndex((r) => r.after != null);
      expect(after).toBeGreaterThanOrEqual(0);
      // The window is the newest page before C+1, not the prefix plus a partial gap.
      expect(daemon.calls[after + 1]).toMatchObject({ before: 5001, limit: 60 });
      const got = cursors(slice()!.events);
      expect(got[got.length - 1]).toBe(5000);
      expect(got.every((c, i) => i === 0 || c === got[i - 1] + 1)).toBe(true);
      expect(got).not.toContain(50);
    }
    // New epoch: the held cursors do not line up with the log's any more.
    {
      const log = range(1, 100);
      const { t, daemon, slice, snapshot } = setup(log, { cursor: 0, loaded: false });
      t.open(KEY);
      await settle();
      daemon.state.epoch = "e2";
      log.splice(0, log.length, ...range(1, 20));
      snapshot({ cursor: 20, loaded: true });
      await settle();
      expect(cursors(slice()!.events)).toEqual(cursors(range(1, 20)));
      expect(slice()!.epoch).toBe("e2");
    }
  });

  it("reopen_fills_gap_forward", async () => {
    const log = range(1, 300);
    const { t, daemon, slice, snapshot, store } = setup(log, { cursor: 300, loaded: true });
    const close = t.open(KEY);
    await settle();
    expect(cursors(slice()!.events).pop()).toBe(300);
    await evict(t, store, close);
    const held = cursors(slice()!.events);
    expect(held[held.length - 1]).toBe(300);
    // Meanwhile the session went on.
    log.push(...range(301, 340));
    snapshot({ cursor: 340 });
    daemon.calls.length = 0;
    daemon.subs.length = 0;
    t.open(KEY);
    await settle();
    expect(daemon.subs).toHaveLength(1);
    expect(daemon.subs[0].from).toBe(340);
    // One forward page from the newest held; never the newest page read afresh.
    expect(daemon.calls[0]).toMatchObject({ after: 300, before: 341 });
    expect(daemon.calls.some((r) => r.after == null && r.before === 341)).toBe(false);
    const got = cursors(slice()!.events);
    expect(got[got.length - 1]).toBe(340);
    expect(got.every((c, i) => i === 0 || c === got[i - 1] + 1)).toBe(true);
  });
});
