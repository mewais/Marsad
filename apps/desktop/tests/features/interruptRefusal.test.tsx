import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { err } from "../../src/bridge/fixture/runtime";
import { toastStore } from "../../src/ui";
import { quietBackend, renderApp, sessionByName } from "../helpers";

beforeEach(() => toastStore.set([]));

/** The daemon refuses an interrupt with nothing to stop: a typed command error carrying its reason. */
function refuseInterrupts(backend: FixtureBackend) {
  const request = backend.request.bind(backend);
  backend.request = (<T,>(m: string, params?: unknown, opts?: object) => {
    if (m === "session.command" && (params as { command: { command: string } }).command.command === "interrupt") {
      return Promise.reject(err("not_running", "nothing to interrupt", { error: "not_running", reason: "nothing to interrupt" }));
    }
    return request<T>(m, params, opts);
  }) as typeof backend.request;
}

async function open(name: string, backend: FixtureBackend) {
  const s = sessionByName(backend, name);
  await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return s;
}

describe("an interrupt the daemon refuses", () => {
  it("refused_interrupt_shows_reason_and_clears_pending: the reason is shown as an error, the button is not left pending, and nothing says it was sent", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    await open("csv-schema-worker", backend);
    refuseInterrupts(backend);
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Interrupt" }));
    await waitFor(() => expect(toastStore.get()[0]).toMatchObject({ tone: "err", title: "Could not interrupt the session", detail: "nothing to interrupt" }));
    // Pending is cleared: no busy marker, and the button can be used again.
    expect(screen.getByRole("button", { name: "Interrupt" })).not.toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
    expect(toastStore.get().some((t) => /sent/i.test(`${t.title} ${t.detail ?? ""}`))).toBe(false);
  });

  it("Escape on a refused interrupt is handled the same way: an error toast with the reason and no busy state left", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    await open("csv-schema-worker", backend);
    refuseInterrupts(backend);
    await act(async () => { await user.keyboard("{Escape}"); });
    await waitFor(() => expect(toastStore.get()[0]).toMatchObject({ tone: "err", detail: "nothing to interrupt" }));
    expect(screen.getByRole("button", { name: "Interrupt" })).not.toHaveAttribute("aria-busy", "true");
  });

  it("button_follows_can_interrupt: a session the daemon says cannot be interrupted has a disabled Interrupt button", async () => {
    const backend = quietBackend();
    const s = await open("docs-search-index", backend);
    expect(backend.snapshot(s.host, s.id).can_interrupt).toBe(false);
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeDisabled();
  });
});
