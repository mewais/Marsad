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
});
