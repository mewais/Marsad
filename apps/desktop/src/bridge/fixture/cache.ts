import type { CacheOpened, CachePage, CachePart, CachePut, CacheStats, CacheStored } from "../api";
import type { SessionEvent } from "../wire";
import { err } from "./runtime";

/** `src-tauri/src/cache.rs`'s bounds and answer sizes. */
const OPEN_EVENTS = 500;
const OPEN_BYTES = 1 << 20;
const BOUND: Record<CachePart, number> = { main: 4000, earlier: 2000 };
const LIMIT_BYTES = 512 << 20;

interface Entry {
  epoch: string;
  parts: Record<CachePart, { events: SessionEvent[]; hostHasMore: boolean }>;
}

const size = (e: SessionEvent) => JSON.stringify(e).length + 1;
/** The newest of `events` within `limit` events and `maxBytes` (at least one). */
function newest(events: SessionEvent[], limit: number, maxBytes: number): SessionEvent[] {
  const out: SessionEvent[] = [];
  let bytes = 0;
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    bytes += size(events[i]);
    if (out.length && bytes > maxBytes) break;
    out.unshift(events[i]);
  }
  return out;
}

/**
 * The desktop shell's transcript cache (`desktop.cache.*`) in memory, with the shell's rules: one window per part with no hole,
 * a write that names the wrong edge (`anchor`), goes the wrong way (`order`) or is in another epoch without replacing is refused,
 * and each part keeps its newest events within its bound.
 */
export class FixtureTranscriptCache {
  readonly sessions = new Map<string, Entry>();
  /** Every `put`, in order (tests). */
  readonly puts: CachePut[] = [];

  private static key = (host: string, session: string) => `${host}\0${session}`;

  handle(method: string, p: unknown): unknown {
    const a = (p ?? {}) as Record<string, unknown>;
    switch (method) {
      case "desktop.cache.open":
        return this.open(a.host as string, a.session as string);
      case "desktop.cache.page":
        return this.page(a as unknown as { host: string; session: string; part: CachePart; before: number | null; limit?: number; max_bytes?: number });
      case "desktop.cache.put":
        return this.put(a as unknown as CachePut);
      case "desktop.cache.drop":
        return { dropped: this.drop(a.host as string | undefined, a.session as string | undefined) };
      case "desktop.cache.stats":
        return this.stats();
      default:
        throw err("method_not_found", `unknown method \`${method}\``);
    }
  }

  open(host: string, session: string): CacheOpened {
    const e = this.sessions.get(FixtureTranscriptCache.key(host, session));
    if (!e) return { epoch: null, events: [], has_more_local: false, host_has_more: false, earlier: { count: 0, host_has_more: false } };
    const main = e.parts.main;
    const events = newest(main.events, OPEN_EVENTS, OPEN_BYTES);
    return { epoch: e.epoch, events, has_more_local: events.length < main.events.length, host_has_more: main.hostHasMore, earlier: { count: e.parts.earlier.events.length, host_has_more: e.parts.earlier.hostHasMore } };
  }

  page(r: { host: string; session: string; part: CachePart; before: number | null; limit?: number; max_bytes?: number }): CachePage {
    const e = this.sessions.get(FixtureTranscriptCache.key(r.host, r.session));
    if (!e) return { events: [], has_more_local: false, host_has_more: false };
    const part = e.parts[r.part];
    const pool = r.before == null ? part.events : part.events.filter((x) => x.cursor < r.before!);
    const events = newest(pool, r.limit ?? OPEN_EVENTS, r.max_bytes ?? OPEN_BYTES);
    return { events, has_more_local: events.length < pool.length, host_has_more: part.hostHasMore };
  }

  put(r: CachePut): CacheStored {
    this.puts.push(r);
    const k = FixtureTranscriptCache.key(r.host, r.session);
    let e = this.sessions.get(k);
    const fresh = (): Entry => ({ epoch: r.epoch, parts: { main: { events: [], hostHasMore: false }, earlier: { events: [], hostHasMore: false } } });
    if (e && e.epoch !== r.epoch) {
      if (r.mode !== "replace") return { stored: false, reason: "epoch" };
      e = fresh();
    }
    e ??= fresh();
    const part = e.parts[r.part];
    if (r.mode !== "replace") {
      const edge = r.mode === "prepend" ? part.events[0]?.cursor : part.events[part.events.length - 1]?.cursor;
      if ((edge ?? null) !== r.anchor) return { stored: false, reason: "anchor" };
      if (r.anchor !== null && r.events.length) {
        if (r.mode === "prepend" && r.events[r.events.length - 1].cursor >= r.anchor) return { stored: false, reason: "order" };
        if (r.mode === "append" && r.events[0].cursor <= r.anchor) return { stored: false, reason: "order" };
      }
    }
    const joined = r.mode === "replace" ? [...r.events] : r.mode === "prepend" ? [...r.events, ...part.events] : [...part.events, ...r.events];
    const kept = joined.slice(Math.max(0, joined.length - BOUND[r.part]));
    e.parts[r.part] = { events: kept, hostHasMore: r.host_has_more || kept.length < joined.length };
    this.sessions.set(k, e);
    return { stored: true };
  }

  drop(host?: string, session?: string): number {
    let n = 0;
    for (const k of [...this.sessions.keys()]) {
      const [h, s] = k.split("\0");
      if ((host && h !== host) || (session && s !== session)) continue;
      this.sessions.delete(k);
      n++;
    }
    return n;
  }

  stats(): CacheStats {
    let bytes = 0;
    for (const e of this.sessions.values()) for (const p of Object.values(e.parts)) for (const x of p.events) bytes += size(x);
    return { sessions: this.sessions.size, bytes, limit_bytes: LIMIT_BYTES };
  }
}
