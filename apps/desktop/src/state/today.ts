import { shownUsage } from "../lib/shownUsage";
import { localDate, observeToday, saveTodayLedger } from "../lib/todayCost";
import type { AppState } from "./model";

/**
 * Folds a fleet update into the day's cost ledger. Only a change of the sessions can move a figure, so any other
 * update returns `next` untouched. The ledger is saved when it changed, so a restart keeps the day's baselines.
 */
export function withToday(prev: AppState, next: AppState, now: Date): AppState {
  if (next.sessions === prev.sessions) return next;
  const costs: Record<string, number> = {};
  for (const [key, snap] of Object.entries(next.sessions)) costs[key] = shownUsage(snap).cost_usd;
  const today = observeToday(next.today, localDate(now), costs);
  if (today === next.today) return next;
  saveTodayLedger(today);
  return { ...next, today };
}
