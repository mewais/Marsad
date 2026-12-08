import { render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Gate } from "../../src/features/gates/Gate";
import type { GateRequest } from "../../src/bridge/wire";
import { claudeChoices } from "../../src/bridge/fixture/sessions";
import { memoryHistory, RouterProvider } from "../../src/router";
import { AppProvider, createApp, selectView } from "../../src/state";
import { quietBackend, sessionByName } from "../helpers";

const permission = (owner?: GateRequest extends infer G ? G extends { owner?: infer O } ? O : never : never): GateRequest => ({
  gate_type: "permission", request_id: `p-owner-${owner ? "sub" : "main"}`, tool_name: "Bash", command: "pnpm test", cwd: "~/src/ledgerline", explanation: "", raw_input: { command: "pnpm test" },
  choices: claudeChoices("allow rule Bash(pnpm test:*) (localSettings)", []),
  ...(owner ? { owner } : {}),
});

async function setup(gate: GateRequest) {
  const backend = quietBackend();
  const app = createApp(backend);
  const s = sessionByName(backend, "migrate-auth-middleware");
  await waitFor(() => expect(app.store.get().sessions[s.key]).toBeDefined());
  backend.raiseGate(s.host, s.id, gate);
  await waitFor(() => expect(app.store.get().sessions[s.key].pending_gates.some((g) => g.gate.request_id === gate.request_id)).toBe(true));
  const view = selectView(app.store.get(), s.key)!;
  const pg = view.gates.find((g) => g.gate.request_id === gate.request_id)!;
  render(
    <AppProvider value={app}>
      <RouterProvider history={memoryHistory()}>
        <Gate view={view} pg={pg} density="full" active expanded />
      </RouterProvider>
    </AppProvider>,
  );
  return { s, snap: s.snap };
}

describe("gate owner badge", () => {
  it("subagent_gate_shows_badge", async () => {
    const probe = sessionByName(quietBackend(), "migrate-auth-middleware");
    const sub = probe.snap.subagents[0];
    expect(sub).toBeDefined();
    const { snap } = await setup(permission({ session: "agent-sub-1", call_id: sub.call_id }));
    const badge = await screen.findByTestId("gate-owner");
    expect(badge).toHaveTextContent(`Subagent · ${sub.name}`);
    expect(within(badge).getByText(sub.name)).toBeInTheDocument();
    expect(snap.subagents.some((x) => x.call_id === sub.call_id)).toBe(true);
  });

  it("main_gate_has_no_badge", async () => {
    await setup(permission());
    expect(await screen.findByRole("button", { name: /^Allow\s*1?$/ })).toBeInTheDocument();
    expect(screen.queryByTestId("gate-owner")).toBeNull();
    expect(screen.queryByText(/^Subagent/)).toBeNull();
  });
});
