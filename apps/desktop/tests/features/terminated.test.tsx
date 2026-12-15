import { act, cleanup, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PLACED_SPECS } from "../../src/bridge/fixture/placed";
import { SPECS } from "../../src/bridge/fixture/sessions";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const row = (key: string) => document.querySelector(`[data-session="${key}"]`) as HTMLElement;

afterEach(() => cleanup());

/** A session whose CLI ended with `code` after the stop was not requested: its phase and exit as the runtime writes them. */
const endedWith = (code: number, phase: "failed" | "exited") => ({
  phase: phase === "failed" ? { state: "failed" as const, reason: `the CLI exited with code ${code}`, stderr_tail: [] } : { state: "exited" as const, code },
  exit: { code, signal: null, at_ms: Date.now(), requested: false },
});

describe("ended by a termination signal", () => {
  it("exit_143_is_terminated_not_failed", async () => {
    const backend = quietBackend({ specs: SPECS });
    const s = sessionByName(backend, "ci-triage-lead");
    act(() => backend.patchSession(s.host, s.id, endedWith(143, "failed")));
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByText("Terminated (SIGTERM)")).toBeInTheDocument();
    expect(within(r).queryByRole("button", { name: "Ask agent to fix" })).toBeNull();
    expect(r.textContent).not.toMatch(/exited with code 143/);
  });
});

describe("failed session actions", () => {
  it("exit_1_failed_local_offers_ask_to_fix", async () => {
    const backend = quietBackend({ specs: SPECS });
    const s = sessionByName(backend, "ci-triage-lead");
    act(() => backend.patchSession(s.host, s.id, endedWith(1, "failed")));
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByText("the CLI exited with code 1")).toBeInTheDocument();
    expect(within(r).getByRole("button", { name: "Ask agent to fix" })).toBeInTheDocument();
  });

  it("stopped_elsewhere_failed_has_no_ask_to_fix_and_offers_continue_here", async () => {
    const backend = quietBackend({ specs: [...SPECS, ...PLACED_SPECS] });
    const s = sessionByName(backend, "narval-bench-notes");
    act(() => backend.patchSession(s.host, s.id, endedWith(1, "failed")));
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByTestId("placement-note")).toHaveTextContent("Stopped on narval");
    expect(within(r).queryByRole("button", { name: "Ask agent to fix" })).toBeNull();
    expect(within(r).getByRole("button", { name: "Continue here" })).toBeInTheDocument();
    expect(within(r).getByRole("button", { name: "Open log" })).toBeInTheDocument();
  });
});
