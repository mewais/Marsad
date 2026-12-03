import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { quietBackend, renderApp } from "../helpers";

type FixtureSub = { topic: string; host?: string; onEnd?: (end: { code: string; message: string }) => void; off: () => void };

/**
 * `endSubscriptions` ends a topic for every host at once; the banner must be checked for one host's
 * inventory feed ending alone, so this ends only the given host's `drivers.inventory` subscription,
 * the way the daemon would close it.
 */
function endInventoryOf(backend: ReturnType<typeof quietBackend>, host: string) {
  const subs = (backend as unknown as { openSubs: Set<FixtureSub> }).openSubs;
  const hit = [...subs].filter((r) => r.topic === "drivers.inventory" && r.host === host);
  expect(hit.length).toBe(1);
  for (const r of hit) {
    subs.delete(r);
    r.off();
    r.onEnd?.({ code: "not_hub", message: "this daemon is not a hub" });
  }
}

const banner = () => screen.queryByTestId("connection-banner");

describe("a removed host whose inventory feed had ended", () => {
  it("stops the 'Live updates stopped' banner when the host is removed, and keeps it gone after the hub reconnects", async () => {
    const backend = quietBackend();
    await renderApp("/inbox", backend);
    await waitFor(() => expect(backend.subscriptions.some((s) => s.topic === "drivers.inventory" && s.host === "hz")).toBe(true));
    expect(banner()).toBeNull();

    act(() => endInventoryOf(backend, "hz"));
    const b = await screen.findByTestId("connection-banner");
    expect(b).toHaveAttribute("role", "alert");
    expect(b).toHaveTextContent("Live updates stopped for the agents installed on a host.");

    await backend.request("hosts.remove", { id: "hz" });
    await waitFor(() => expect(banner()).toBeNull());

    // The hub link comes back: every ended feed is started again. A removed host's feed must not be among them.
    act(() => backend.setHubLink({ state: "reconnecting", error: "restarting" }));
    act(() => backend.setHubLink({ state: "connected" }));
    await waitFor(() => expect(backend.subscriptions.some((s) => s.topic === "drivers.inventory" && s.host === "x1")).toBe(true));
    expect(backend.subscriptions.some((s) => s.topic === "drivers.inventory" && s.host === "hz")).toBe(false);
    await waitFor(() => expect(banner()).toBeNull());
  });
});
