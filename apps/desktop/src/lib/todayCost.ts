/**
 * "Cost today", computed only by subtraction from the agent's own cumulative figure.
 *
 * The first time Marsad sees a session on a local date, it records that session's current cost (the agent's
 * cumulative figure, as `shownUsage` decides it) as the day's baseline. The session's cost today is its current
 * figure minus that baseline. Nothing here counts tokens or prices anything.
 *
 * A figure can fall below its baseline (after a reload, before the agent reports again). The baseline is not moved
 * down then: the last non-negative figure is kept instead.
 *
 * The figure is the session's whole-conversation cost, which only grows across process generations. Defensively, a
 * figure that falls below the last one seen but not below the baseline is read as a counter that restarted: what
 * today had counted is kept (`carried`) and the new figure counts from zero.
 */

export interface TodayLedger {
  /** The local date (`YYYY-MM-DD`) the baselines belong to. A ledger from another date is never shown. */
  date: string;
  /** Per session key: the cost recorded when the session was first seen on `date`. */
  baseline: Record<string, number>;
  /** Per session key: its cost today, as of the last observation (never negative). */
  today: Record<string, number>;
  /** Per session key: what today had counted before its counter restarted (absent: nothing). */
  carried?: Record<string, number>;
}

/** The app's clock. Tests replace `now` to move the date. */
export const clock: { now: () => Date } = { now: () => new Date() };

export const TODAY_KEY = "marsad.todayCost";

/** The local calendar date of `now`, as `YYYY-MM-DD`. */
export function localDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function emptyTodayLedger(date: string): TodayLedger {
  return { date, baseline: {}, today: {} };
}

/**
 * Folds the current cost of every listed session into the ledger for `date`. A ledger of another date starts over.
 * Returns `ledger` itself when nothing changed, so callers can tell.
 */
export function observeToday(ledger: TodayLedger, date: string, costs: Record<string, number>): TodayLedger {
  const base = ledger.date === date ? ledger : emptyTodayLedger(date);
  let changed = base !== ledger;
  const baseline = { ...base.baseline };
  const today = { ...base.today };
  const carried = { ...(base.carried ?? {}) };
  for (const [key, cost] of Object.entries(costs)) {
    if (!(key in baseline)) {
      baseline[key] = cost;
      today[key] = 0;
      changed = true;
      continue;
    }
    const kept = carried[key] ?? 0;
    const last = baseline[key] + (today[key] ?? 0) - kept;
    if (cost >= last) {
      const d = kept + cost - baseline[key];
      if (today[key] !== d) {
        today[key] = d;
        changed = true;
      }
    } else if (cost >= baseline[key]) {
      // The counter restarted: keep what today had counted, and count the new figure from zero.
      carried[key] = today[key] ?? 0;
      baseline[key] = 0;
      today[key] = carried[key] + cost;
      changed = true;
    }
    // Below the baseline: keep the last non-negative figure, and do not rebase.
  }
  return changed ? { date, baseline, today, carried } : ledger;
}

/** The session's cost today, or 0 when the ledger is not for `date` or has not seen the session. */
export function todayCostOf(ledger: TodayLedger, date: string, key: string): number {
  return ledger.date === date ? ledger.today[key] ?? 0 : 0;
}

/** The ledger saved for `now`'s date, or an empty one. Storage that is missing or unreadable gives an empty one. */
export function loadTodayLedger(now: Date, storage: Storage | undefined = safeStorage()): TodayLedger {
  const date = localDate(now);
  try {
    const raw = storage?.getItem(TODAY_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<TodayLedger>;
      if (v && v.date === date && isNumberMap(v.baseline) && isNumberMap(v.today)) {
        const carried = isNumberMap(v.carried) ? v.carried : {};
        return { date, baseline: v.baseline, today: v.today, carried };
      }
    }
  } catch {
    /* a damaged record is ignored: the day starts from its first sightings again */
  }
  return emptyTodayLedger(date);
}

export function saveTodayLedger(ledger: TodayLedger, storage: Storage | undefined = safeStorage()): void {
  try {
    storage?.setItem(TODAY_KEY, JSON.stringify(ledger));
  } catch {
    /* storage full or blocked: the figures still show, they just rebase after a restart */
  }
}

function isNumberMap(v: unknown): v is Record<string, number> {
  return !!v && typeof v === "object" && Object.values(v).every((n) => typeof n === "number" && Number.isFinite(n));
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}
