// API required for these tests (implementation must provide): SessionSnapshot carries both
// conversation-lifetime and current-generation usage figures:
//   usage / usage_by_model — lifetime totals (including subagents);
//   run_usage / run_usage_by_model — this process generation only (delta since the last Continue);
// invariant Σ usage_by_model.cost == usage.cost and Σ run_usage_by_model.cost == run_usage.cost.
// The session sidebar shows both as “Total” and “This run”, with model breakdowns; codex shows
// tokens only (no $). Tests reference these fields even if the implementation has not added them yet.
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionSnapshot } from "../../src/bridge/wire";
import { money } from "../../src/lib/format";
import { shortModelId } from "../../src/features/session/SessionFacts";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const LONG = "amd-openai/gpt-5.1-codex-max";

describe("shortModelId", () => {
  it("is the part after the last slash, and the whole id when there is no slash", () => {
    expect(shortModelId(LONG)).toBe("gpt-5.1-codex-max");
    expect(shortModelId("a/b/c")).toBe("c");
    expect(shortModelId("claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
  });
});

describe("session sidebar: cost by model rows", () => {
  it("show a long provider/model id as its short name, with the full id in the tooltip and the cost still shown", async () => {
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");
    const usage = { input_tokens: 12_000, output_tokens: 3_400, cost_usd: 1.25, estimated: false };
    backend.patchSession(s.host, s.id, { usage_by_model: { [LONG]: usage } } as Partial<SessionSnapshot>);

    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "migrate-auth-middleware" });
    const per = within(screen.getByRole("complementary", { name: "Session details" }).querySelector("[data-testid=side-per-model]") as HTMLElement);

    const name = per.getByTestId("side-model-name");
    expect(name).toHaveTextContent(/^gpt-5\.1-codex-max$/);
    expect(name.textContent).not.toContain("amd-openai");
    expect(name).toHaveAttribute("title", expect.stringContaining(LONG));
    expect(name).toHaveAttribute("title", expect.stringContaining("12k in / 3k out"));
    expect(per.getByText(money(usage.cost_usd))).toBeInTheDocument();
  });

  it("shows total and this run costs with per-model rows", async () => {
    const backend = quietBackend();
    const s = sessionByName(backend, "migrate-auth-middleware");
    backend.patchSession(s.host, s.id, {
      usage: { cost_usd: 3.0, input_tokens: 3000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 },
      usage_by_model: {
        "anthropic/claude-3-sonnet": { cost_usd: 2.5, input_tokens: 2000, output_tokens: 400, estimated: false },
        "anthropic/claude-3-haiku": { cost_usd: 0.5, input_tokens: 1000, output_tokens: 100, estimated: false },
      },
      run_usage: { cost_usd: 1.0, input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_creation_tokens: 0 },
      run_usage_by_model: {
        "anthropic/claude-3-sonnet": { cost_usd: 1.0, input_tokens: 1000, output_tokens: 200, estimated: false },
      },
    } as Partial<SessionSnapshot>);

    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "migrate-auth-middleware" });
    const aside = within(screen.getByRole("complementary", { name: "Session details" }));

    const total = aside.getByRole("region", { name: /Total/i });
    expect(within(total).getByText("$3.00")).toBeInTheDocument();
    expect(within(total).getByText(/2.5/)).toBeInTheDocument();
    expect(within(total).getByText(/0.5/)).toBeInTheDocument();

    const run = aside.getByRole("region", { name: /This run/i });
    expect(within(run).getByText("$1.00")).toBeInTheDocument();
    expect(within(run).getByText(/1.0/)).toBeInTheDocument();
    expect(within(run).queryByText(/haiku/)).not.toBeInTheDocument();
  });

  it("codex shows tokens only (no dollars) for total and run", async () => {
    const backend = quietBackend();
    const s = sessionByName(backend, "ws-reconnect-backoff");
    backend.patchSession(s.host, s.id, {
      driver: "codex",
      model: "gpt-4.1-mini",
      usage: { input_tokens: 800, output_tokens: 200, cost_usd: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      usage_by_model: { "gpt-4.1-mini": { input_tokens: 800, output_tokens: 200, cost_usd: 0, estimated: false } },
      run_usage: { input_tokens: 200, output_tokens: 50, cost_usd: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      run_usage_by_model: { "gpt-4.1-mini": { input_tokens: 200, output_tokens: 50, cost_usd: 0, estimated: false } },
    } as Partial<SessionSnapshot>);

    await renderApp(`/session/${s.host}/${s.id}`, backend);
    const aside = within(screen.getByRole("complementary", { name: "Session details" }));

    expect(aside.getAllByText(/800 .*200/).length).toBeGreaterThan(0);
    expect(aside.getAllByText(/200 .*50/).length).toBeGreaterThan(0);
    expect(aside.queryByText(/\$/)).toBeNull();
  });
});
