import type { Api, CacheOpened, CachePart } from "../bridge/api";
import type { SessionEvent, SessionKey } from "../bridge/wire";
import { splitKey } from "../bridge/wire";

/** What the shell keeps of each part at most (`Limits::default` in `src-tauri/src/cache.rs`): a save sends no more than this. */
const BOUND: Record<CachePart, number> = { main: 4000, earlier: 2000 };

/**
 * What this window believes the cache holds of one part of a session: one window with no hole, from `first` to `last`. `first` is
 * null when older events are cached but their cursors are not known here (only the newest were read), or when a prepend at it was
 * refused (the shell trimmed it): nothing is prepended then.
 */
interface Held {
  epoch: string;
  first: number | null;
  last: number;
}

export interface CachedPage {
  events: SessionEvent[];
  /** Older events exist, cached or on the host. */
  hasMore: boolean;
}

/**
 * The app's side of the transcript cache (design D9). Every call is best effort and never throws: a failed read is "nothing
 * cached", a failed write is dropped (the cache is disposable). While `enabled()` is false nothing is read or written.
 *
 * Writes are diffs against what is known to be cached (`Held`): events newer than its last are appended, older than its first
 * prepended, each anchored at that edge, so the shell can refuse a write that would leave a hole; a window that no longer joins
 * what is cached (another epoch, or trimmed past it) replaces it. Writes of one part of one session run one at a time.
 */
export function createTranscriptCache(api: Api, enabled: () => boolean) {
  const held = new Map<string, Held>();
  const chains = new Map<string, Promise<void>>();
  const id = (key: SessionKey, part: CachePart) => `${part}:${key}`;
  // A test's fake api may have no shell at all: that is a cache that is off.
  const shell = () => (enabled() ? (api.desktop?.cache ?? null) : null);

  async function write(key: SessionKey, part: CachePart, epoch: string, all: readonly SessionEvent[], hostHasMore: boolean) {
    const c = shell();
    if (!c || !all.length) return;
    const { host, id: session } = splitKey(key);
    const events = all.length > BOUND[part] ? all.slice(all.length - BOUND[part]) : all;
    const hasMore = hostHasMore || events.length < all.length;
    const k = id(key, part);
    const h = held.get(k);
    const put = (mode: "replace" | "prepend" | "append", anchor: number | null, evs: SessionEvent[]) =>
      c.put({ host, session, epoch, part, mode, anchor, events: evs, host_has_more: hasMore });
    const replace = async () => {
      const r = await put("replace", null, [...events]);
      if (r.stored) held.set(k, { epoch, first: events[0].cursor, last: events[events.length - 1].cursor });
      else held.delete(k);
    };
    // No overlap with what is cached (or none is known): the window starts over.
    if (!h || h.epoch !== epoch || events[0].cursor > h.last) return replace();
    const newer = events.filter((e) => e.cursor > h.last);
    if (newer.length) {
      const r = await put("append", h.last, newer);
      if (!r.stored) return replace();
      h.last = newer[newer.length - 1].cursor;
    }
    const older = h.first === null ? [] : events.filter((e) => e.cursor < h.first!);
    if (older.length) {
      const r = await put("prepend", h.first, older);
      // The shell trimmed the old end (its bounds): stop prepending rather than rewrite the window on every save.
      if (r.stored) h.first = older[0].cursor;
      else h.first = null;
    }
  }

  return {
    enabled: () => shell() !== null,
    /** The newest cached main events of a session, or null (nothing cached, the setting is off, or the read failed). */
    async open(key: SessionKey): Promise<CacheOpened | null> {
      const c = shell();
      if (!c) return null;
      const { host, id: session } = splitKey(key);
      try {
        const o = await c.open(host, session);
        if (!o.epoch || !o.events.length) return null;
        held.set(id(key, "main"), { epoch: o.epoch, first: o.has_more_local ? null : o.events[0].cursor, last: o.events[o.events.length - 1].cursor });
        return o;
      } catch {
        return null;
      }
    },
    /**
     * The cached events of `part` before `before` (null: the newest), or null when the cache cannot answer for that bound: the page
     * is served only from inside the window known to be cached, so it always joins what the caller holds without a hole.
     */
    async page(key: SessionKey, part: CachePart, epoch: string | undefined, before: number | null, limit: number, maxBytes: number): Promise<CachedPage | null> {
      const c = shell();
      const k = id(key, part);
      const h = held.get(k);
      if (!c || !epoch) return null;
      if (before !== null && (!h || h.epoch !== epoch || before > h.last + 1 || (h.first !== null && before <= h.first))) return null;
      const { host, id: session } = splitKey(key);
      try {
        const p = await c.page({ host, session, part, before, limit, max_bytes: maxBytes });
        if (!p.events.length) return null;
        const first = p.has_more_local ? null : p.events[0].cursor;
        const cur = held.get(k);
        if (before === null) held.set(k, { epoch, first, last: p.events[p.events.length - 1].cursor });
        else if (cur && first !== null) cur.first = first;
        return { events: p.events, hasMore: p.has_more_local || p.host_has_more };
      } catch {
        return null;
      }
    },
    /** Bring the cached `part` of a session up to `events` (the window held now). Queued behind this part's earlier saves. */
    save(key: SessionKey, part: CachePart, epoch: string | undefined, events: readonly SessionEvent[], hostHasMore: boolean): Promise<void> {
      if (!epoch || !events.length || !shell()) return Promise.resolve();
      const k = id(key, part);
      const next = (chains.get(k) ?? Promise.resolve()).then(() => write(key, part, epoch, events, hostHasMore)).catch(() => held.delete(k)).then(() => undefined);
      chains.set(k, next);
      void next.then(() => chains.get(k) === next && chains.delete(k));
      return next;
    },
    /** Forget a session's cache (its window did not validate against the host). */
    drop(key: SessionKey) {
      held.delete(id(key, "main"));
      held.delete(id(key, "earlier"));
      const c = api.desktop?.cache;
      if (!c) return;
      const { host, id: session } = splitKey(key);
      void c.drop({ host, session }).catch(() => undefined);
    },
    /** Every save queued so far has run. */
    settled: () => Promise.all([...chains.values()]).then(() => undefined),
  };
}
export type TranscriptCache = ReturnType<typeof createTranscriptCache>;
