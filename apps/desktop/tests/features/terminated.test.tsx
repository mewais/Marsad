import { act, cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/bridge/wire";
import { PLACED_SPECS } from "../../src/bridge/fixture/placed";
import { SPECS } from "../../src/bridge/fixture/sessions";
import { buildItems } from "../../src/features/session/transcript";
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

describe("session page: the controls match where the process runs", () => {
  it("stopped_elsewhere_ended_session_offers_continue_here_and_no_stop", async () => {
    // A session of another node with no verdict of its own (the runtime seals none for it): not running here, so no End session.
    const backend = quietBackend({ specs: [...SPECS, ...PLACED_SPECS] });
    const s = sessionByName(backend, "narval-bench-notes");
    act(() => backend.patchSession(s.host, s.id, { phase: { state: "exited", code: null }, continuable: false, not_continuable: null }));
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-bench-notes" });
    expect(screen.getByTestId("placement-note")).toHaveTextContent("Stopped on narval");
    expect(screen.queryByRole("button", { name: "End session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
    // No verdict: only the forced, confirmed continue is offered (see continueAnyway.test.tsx).
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue anyway…" })).toBeEnabled();
  });

  it("local_running_session_offers_stop_session", async () => {
    const backend = quietBackend({ specs: SPECS });
    const s = sessionByName(backend, "csv-schema-worker");
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "csv-schema-worker" });
    expect(screen.getByRole("button", { name: "End session" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
  });
});

describe("transcript: a termination by signal is not a failure", () => {
  it("exit_143_folds_to_terminated_and_exit_1_still_fails", () => {
    const events: SessionEvent[] = [
      { cursor: 1, t: 1, kind: "phase", phase: { state: "failed", reason: "the CLI exited with code 143" }, cause: { kind: "exited", code: 143, signal: null, requested: false, handshake_timeout: false } } as SessionEvent,
      { cursor: 2, t: 2, kind: "phase", phase: { state: "failed", reason: "the CLI exited with code 1" }, cause: { kind: "exited", code: 1, signal: null, requested: false, handshake_timeout: false } } as SessionEvent,
    ];
    const texts = buildItems(events).filter((i) => i.kind === "notice").map((i) => i.text);
    expect(texts).toContain("Terminated (SIGTERM)");
    expect(texts).toContain("Failed: the CLI exited with code 1");
    expect(texts.some((t) => t.startsWith("Failed: the CLI exited with code 143"))).toBe(false);
  });
});
