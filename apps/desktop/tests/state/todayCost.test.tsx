// Today ledger must rebase when a generation resets its cumulative counters.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../../src/App";
import type { SessionSnapshot } from "../../src/bridge/wire";
import { memoryHistory } from "../../src/router";
import { clock, localDate, loadTodayLedger, observeToday, TODAY_KEY, todayCostOf, emptyTodayLedger } from "../../src/lib/todayCost";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const realNow = clock.now;
const day = (d: number, h = 12) => new Date(2026, 0, d, h, 0, 0);
const at = (now: Date) => {
  clock.now = () => now;
};
const statusBar = () => within(screen.getByRole("contentinfo", { name: "Status" }));

/** The app booted without clearing localStorage, as a restart of the desktop app would. */
function restart(backend: ReturnType<typeof quietBackend>) {
  const history = memoryHistory("/inbox");
  return render(<App backend={backend} history={history} />);
}

function costOf(snap: SessionSnapshot): number {
  return snap.usage.cost_usd;
}

describe("cost today: current minus the first sighting today", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    clock.now = realNow;
    localStorage.clear();
  });

  it("today_is_current_minus_first_seen_today: a session's cost today is its figure now less what it was when first seen today", async () => {
    at(day(5));
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");
    const c0 = costOf(backend.snapshot(s.host, s.id));
    await renderApp("/inbox", backend);
    // First sighting today recorded the baseline; nothing has moved yet.
    expect(statusBar().getByText(/^Today \$0\.00 · \d+ sessions$/)).toBeInTheDocument();

    // The agent's cumulative cost goes up by 1.5 today.
    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: c0 + 1.5 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$1\.50 · \d+ sessions$/)).toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem(TODAY_KEY)!)).toMatchObject({ date: localDate(day(5)) });
  });

  it("today_resets_on_new_date: the next local date starts every baseline again, with the date check on update and no timer", async () => {
    at(day(5));
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");
    const c0 = costOf(backend.snapshot(s.host, s.id));
    await renderApp("/inbox", backend);
    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: c0 + 1.5 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$1\.50/)).toBeInTheDocument());

    // Next day: the same figure is now the new baseline, so nothing is counted yet (the old ledger is not shown).
    at(day(6));
    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: c0 + 1.5 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$0\.00/)).toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem(TODAY_KEY)!)).toMatchObject({ date: localDate(day(6)) });
    // Pure form of the same rule: a ledger of another date gives 0 for every session.
    const yesterday = observeToday(emptyTodayLedger(localDate(day(5))), localDate(day(5)), { k: 2 });
    expect(todayCostOf(yesterday, localDate(day(6)), "k")).toBe(0);
  });

  it("today_never_negative_on_reload_dip: after a restart the baseline is kept, and a figure below it keeps the last non-negative value", async () => {
    at(day(5));
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");
    const c0 = costOf(backend.snapshot(s.host, s.id));
    const first = await renderApp("/inbox", backend);
    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: c0 + 2 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$2\.00/)).toBeInTheDocument());
    first.unmount();

    // Restart later the same day, before the agent reports again: its figure is below the baseline.
    at(day(5, 18));
    backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: c0 - 0.5 } });
    restart(backend);
    await waitFor(() => expect(statusBar().getByText(/^Today \$2\.00/)).toBeInTheDocument());
    expect(statusBar().getByText(/^Today/).textContent).not.toMatch(/-/);
    expect(JSON.parse(localStorage.getItem(TODAY_KEY)!).baseline[`${s.host}/${s.id}`]).toBeCloseTo(c0, 6);
  });

  it("today_across_generation_reset_accumulates_continue", async () => {
    at(day(5));
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");

    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: 1 } }));
    await renderApp("/inbox", backend);

    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: 2 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$1\.00/)).toBeInTheDocument());

    act(() => backend.patchSession(s.host, s.id, { usage: { ...backend.snapshot(s.host, s.id).usage, cost_usd: 1.5 } }));
    await waitFor(() => expect(statusBar().getByText(/^Today \$2\.50/)).toBeInTheDocument());
  });

  it("a damaged or other-day saved ledger is not used", () => {
    localStorage.setItem(TODAY_KEY, "{not json");
    expect(loadTodayLedger(day(5)).date).toBe(localDate(day(5)));
    localStorage.setItem(TODAY_KEY, JSON.stringify({ date: localDate(day(4)), baseline: { a: 1 }, today: { a: 1 } }));
    expect(loadTodayLedger(day(5))).toEqual(emptyTodayLedger(localDate(day(5))));
  });
});
