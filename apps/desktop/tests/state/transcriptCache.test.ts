import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, CachePut } from "../../src/bridge/api";
import { FixtureTranscriptCache } from "../../src/bridge/fixture/cache";
import type { HistoryRequest, SessionEvent, SessionSnapshot } from "../../src/bridge/wire";
import { setKeepTranscripts } from "../../src/lib/keepTranscripts";
import { createApp } from "../../src/state";
import type { Feeds } from "../../src/state/feeds";
import { createAppStore } from "../../src/state/model";
import { MAIN } from "../../src/state/scope";
import { createTranscripts } from "../../src/state/transcript";
import { createTranscriptCache } from "../../src/state/transcriptCache";
import { quietBackend } from "../helpers";

/*
 * D9 / M5: the on-device transcript cache. A session opens from what is cached (painted before the host answers), the host's gap
 * page validates it (another epoch replaces it), pages are read from the cache before the host, and writes happen at checkpoints
 * only (never per live event). The device setting turns all of it off and clears it; removing a host drops its sessions.
 */

const HOST = "host1";
const SESSION = "sess1";
const KEY = `${HOST}/${SESSION}`;

const ev = (cursor: number): SessionEvent =>
  ({ cursor, t: 0, kind: "agent", event: { type: "assistant_delta", text: `e${cursor}`, message_id: `m${cursor}` } }) as unknown as SessionEvent;
const turnDone = (cursor: number): SessionEvent =>
  ({ cursor, t: 0, kind: "agent", event: { type: "turn_completed", was_interrupted: false, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 0 } } }) as unknown as SessionEvent;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ev(from + i));
const cursors = (events: readonly SessionEvent[]) => events.map((e) => e.cursor);

async function settle() {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

const seed = (c: FixtureTranscriptCache, epoch: string, events: SessionEvent[], host = HOST, session = SESSION) =>
  c.put({ host, session, epoch, part: "main", mode: "replace", anchor: null, events, host_has_more: false });

/** A fake daemon over `log` with `epoch`, and the fixture's in-memory shell cache. `hold`: history requests never answer. */
function setup(log: SessionEvent[], o: { epoch?: string; cursor?: number; hold?: boolean } = {}) {
  const calls: HistoryRequest[] = [];
  const subs: { from: number; cb: (e: SessionEvent) => void }[] = [];
  const shell = new FixtureTranscriptCache();
  const page = (r: HistoryRequest) => {
    const pool = log.filter((e) => (r.before == null || e.cursor < r.before) && (r.after == null || e.cursor > r.after));
    const events = r.after != null ? pool.slice(0, r.limit) : pool.slice(Math.max(0, pool.length - r.limit));
    return { events, has_more: pool.length > events.length, epoch: o.epoch ?? "e1" };
  };
  const api = {
    history: (_h: string, r: HistoryRequest) => {
      calls.push(r);
      return o.hold ? new Promise(() => undefined) : Promise.resolve(page(r));
    },
    subscribe: {
      sessionEvents: (_h: string, _id: string, from: number, cb: (e: SessionEvent) => void) => {
        subs.push({ from, cb });
        return () => undefined;
      },
    },
    desktop: {
      cache: {
        open: async (host: string, session: string) => shell.open(host, session),
        page: async (r: Parameters<FixtureTranscriptCache["page"]>[0]) => shell.page(r),
        put: async (r: CachePut) => shell.put(r),
        drop: async (r: { host?: string; session?: string } = {}) => ({ dropped: shell.drop(r.host, r.session) }),
        stats: async () => shell.stats(),
      },
    },
  } as unknown as Api;
  const cursor = o.cursor ?? lastOf(log);
  const store = createAppStore({ sessions: { [KEY]: { cursor, loaded: true, earlier: { state: { kind: "none" }, items: 0 } } as unknown as SessionSnapshot } });
  const feeds = { open: (_n: string, start: (onEnd: () => void) => () => void) => start(() => undefined) } as unknown as Feeds;
  const cache = createTranscriptCache(api, () => true);
  const t = createTranscripts(store, api, feeds, cache);
  const slice = () => store.get().transcripts[KEY];
  return { t, shell, calls, subs, slice, cache };
}
const lastOf = (log: SessionEvent[]) => log[log.length - 1]?.cursor ?? 0;

describe("the transcript cache on this device (M5)", () => {
  it("open_paints_from_cache_before_any_host_answer", async () => {
    const { t, shell, calls, slice } = setup(range(1, 120), { hold: true });
    seed(shell, "e1", range(1, 100));
    t.open(KEY);
    await settle();
    // The host has answered nothing (every history request hangs), yet the cached window is on screen.
    expect(cursors(slice()!.events)).toEqual(cursors(range(1, 100)));
    expect(slice()!.epoch).toBe("e1");
    // Case (b): one forward gap request from the newest cached event, which is what validates it.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ after: 100, before: 121 });
  });

  it("epoch_mismatch_replaces_window", async () => {
    const { t, shell, slice, cache } = setup(range(1, 150), { epoch: "e2" });
    seed(shell, "e1", range(1, 100).map((e) => ({ ...e, event: { type: "assistant_delta", text: "stale", message_id: "s" } }) as unknown as SessionEvent));
    t.open(KEY);
    await settle();
    await cache.settled();
    // The host's log is another epoch: the cached window is gone, replaced by the host's.
    expect(slice()!.epoch).toBe("e2");
    expect(cursors(slice()!.events)).toEqual(cursors(range(1, 150)));
    expect(slice()!.events.some((e) => (e as unknown as { event: { text?: string } }).event.text === "stale")).toBe(false);
    // And so is the cache: rewritten (replace) in the new epoch, nothing of the old one kept.
    const reopened = shell.open(HOST, SESSION);
    expect(reopened.epoch).toBe("e2");
    expect(shell.puts.slice(1).every((p) => p.epoch === "e2")).toBe(true);
    expect(shell.puts[1]).toMatchObject({ mode: "replace", anchor: null });
  });

  it("nothing_written_per_live_event", async () => {
    const log = range(1, 50);
    const { t, shell, subs, cache } = setup(log);
    const close = t.open(KEY);
    await settle();
    await cache.settled();
    const before = shell.puts.length;
    expect(before).toBeGreaterThan(0);
    for (const e of range(51, 120)) subs[0].cb(e);
    await settle();
    await cache.settled();
    expect(shell.puts.length).toBe(before);
    // A turn's end is a checkpoint: one append, anchored at what was cached, with everything since.
    subs[0].cb(turnDone(121));
    await settle();
    await cache.settled();
    expect(shell.puts.length).toBe(before + 1);
    expect(shell.puts[before]).toMatchObject({ mode: "append", anchor: 50, part: "main" });
    expect(cursors(shell.puts[before].events)).toEqual([...cursors(range(51, 120)), 121]);
    // Releasing the transcript is one too (nothing new: nothing written).
    close();
    await cache.settled();
    expect(shell.puts.length).toBe(before + 1);
    expect(cursors(shell.open(HOST, SESSION).events).pop()).toBe(121);
  });

  it("pager_reads_cache_before_host", async () => {
    const { t, shell, calls, slice } = setup(range(1, 1000));
    seed(shell, "e1", range(1, 1000));
    t.open(KEY);
    await settle();
    // Open: the newest 500 from the cache, no gap (cached up to C); the background pager reads the rest from the cache too.
    expect(cursors(slice()!.events)).toEqual(cursors(range(1, 1000)));
    expect(slice()!.hasMore).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("loadEarlier_reads_cache_before_host", async () => {
    const { t, shell, calls, slice } = setup(range(1, 6000));
    // Cached: the newest 4000 (the shell's bound); the host has more before them.
    shell.put({ host: HOST, session: SESSION, epoch: "e1", part: "main", mode: "replace", anchor: null, events: range(2001, 6000), host_has_more: true });
    t.open(KEY);
    await settle();
    expect(calls).toHaveLength(0);
    expect(slice()!.events[0].cursor).toBe(2001);
    expect(slice()!.hasMore).toBe(true);
    // Past what the cache holds: the host.
    await t.loadEarlier(KEY, MAIN);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ before: 2001 });
    expect(slice()!.events[0].cursor).toBe(1501);
  });
});

describe("the device setting and the cache's lifetime", () => {
  afterEach(() => setKeepTranscripts(true));

  it("setting_off_disables_and_clears", async () => {
    const backend = quietBackend();
    const app = createApp(backend);
    await waitFor(() => expect(Object.keys(app.store.get().sessions).length).toBeGreaterThan(0));
    const key = Object.keys(app.store.get().sessions)[0];
    const [host, session] = key.split("/");
    seed(backend.transcriptCache, "e1", range(1, 10), host, session);
    setKeepTranscripts(false);
    await waitFor(() => expect(backend.transcriptCache.sessions.size).toBe(0));
    const opened = backend.transcriptCache.puts.length;
    const close = app.transcripts.open(key);
    await waitFor(() => expect(app.store.get().transcripts[key]?.events.length).toBeGreaterThan(0));
    close();
    app.transcripts.persistAll();
    await settle();
    // Nothing read, nothing written.
    expect(backend.requests.filter((r) => r.method === "desktop.cache.open" || r.method === "desktop.cache.page")).toHaveLength(0);
    expect(backend.transcriptCache.puts.length).toBe(opened);
    expect(backend.transcriptCache.sessions.size).toBe(0);
    app.dispose();
  });

  it("host_removal_drops_cache", async () => {
    const backend = quietBackend();
    const app = createApp(backend);
    await waitFor(() => expect(Object.keys(app.store.get().sessions).length).toBeGreaterThan(0));
    seed(backend.transcriptCache, "e1", range(1, 10), "hz", "a");
    seed(backend.transcriptCache, "e1", range(1, 10), "hz", "b");
    seed(backend.transcriptCache, "e1", range(1, 10), "x1", "c");
    await app.api.hosts.remove("hz");
    await waitFor(() => expect(backend.transcriptCache.open("hz", "a").epoch).toBeNull());
    expect(backend.transcriptCache.open("hz", "b").epoch).toBeNull();
    expect(backend.transcriptCache.open("x1", "c").epoch).toBe("e1");
    app.dispose();
  });

  it("session_delete_drops_its_cache", async () => {
    const backend = quietBackend();
    const app = createApp(backend);
    await waitFor(() => expect(Object.keys(app.store.get().sessions).length).toBeGreaterThan(0));
    const key = Object.keys(app.store.get().sessions)[0];
    const [host, session] = key.split("/");
    seed(backend.transcriptCache, "e1", range(1, 10), host, session);
    seed(backend.transcriptCache, "e1", range(1, 10), host, "other");
    await app.api.deleteSession(host, session);
    await waitFor(() => expect(backend.transcriptCache.open(host, session).epoch).toBeNull());
    expect(backend.transcriptCache.open(host, "other").epoch).toBe("e1");
    app.dispose();
  });
});
