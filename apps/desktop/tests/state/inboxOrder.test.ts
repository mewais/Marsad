import { describe, expect, it } from "vitest";
import { waitFor } from "@testing-library/react";
import { createApp, selectGroups, NO_FILTERS, type Groups } from "../../src/state";
import type { AppState } from "../../src/state/model";
import type { SessionKey } from "../../src/bridge/wire";
import { quietBackend } from "../helpers";

async function boot(): Promise<AppState> {
  localStorage.clear();
  const app = createApp(quietBackend());
  await waitFor(() => expect(Object.keys(app.store.get().sessions).length).toBe(15));
  return app.store.get();
}

/** A copy of `s` with `edit` applied to the snapshot of each key in `keys`. */
function withSnapshots(s: AppState, keys: SessionKey[], edit: (k: SessionKey, snap: AppState["sessions"][SessionKey]) => void): AppState {
  const sessions = { ...s.sessions };
  for (const k of keys) {
    sessions[k] = { ...sessions[k] };
    edit(k, sessions[k]);
  }
  return { ...s, sessions };
}

/** The first status group with at least three sessions: the group the order rules apply to. */
function pickGroup(g: Groups): SessionKey[] {
  const group = (Object.values(g) as SessionKey[][]).find((keys) => keys.length >= 3);
  if (!group) throw new Error("fixture has no status group with three sessions");
  return group;
}

describe("inbox order within a group", () => {
  it("inbox_order_is_by_start_time_newest_first", async () => {
    const s = await boot();
    const keys = pickGroup(selectGroups(s, NO_FILTERS));
    const started = new Map(keys.map((k, i) => [k, 1_000_000 + i * 1000]));
    // Activity runs in the opposite order to the start times: it must not decide the order.
    const s2 = withSnapshots(s, keys, (k, snap) => {
      snap.created_at_ms = started.get(k)!;
      snap.last_activity_ms = 5_000_000 - started.get(k)!;
    });
    const expected = [...keys].sort((a, b) => started.get(b)! - started.get(a)!);
    const g = selectGroups(s2, NO_FILTERS);
    expect(g[sameStatus(g, keys[0])].filter((k) => keys.includes(k))).toEqual(expected);
  });

  it("activity_does_not_reorder_within_a_group", async () => {
    const s = await boot();
    const keys = pickGroup(selectGroups(s, NO_FILTERS));
    const started = new Map(keys.map((k, i) => [k, 2_000_000 + i * 1000]));
    const base = withSnapshots(s, keys, (k, snap) => {
      snap.created_at_ms = started.get(k)!;
      snap.last_activity_ms = 1_000;
    });
    const before = selectGroups(base, NO_FILTERS);
    const oldest = keys.reduce((a, b) => (started.get(a)! < started.get(b)! ? a : b));
    // The oldest session becomes the most recently active: it still must not move.
    const bumped = withSnapshots(base, [oldest], (_k, snap) => {
      snap.last_activity_ms = 9_999_999;
    });
    expect(selectGroups(bumped, NO_FILTERS)).toEqual(before);
  });

  it("ties_break_by_id", async () => {
    const s = await boot();
    const keys = pickGroup(selectGroups(s, NO_FILTERS));
    const tied = withSnapshots(s, keys, (_k, snap) => {
      snap.created_at_ms = 3_000_000;
    });
    const g = selectGroups(tied, NO_FILTERS);
    const status = sameStatus(g, keys[0]);
    const ordered = g[status].filter((k) => keys.includes(k));
    expect(ordered).toEqual([...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });
});

function sameStatus(g: Groups, key: SessionKey): keyof Groups {
  return (Object.keys(g) as (keyof Groups)[]).find((st) => g[st].includes(key))!;
}
