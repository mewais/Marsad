import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../../src/bridge/wire";
import { modelChip } from "../../src/state/domain";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const LONG: ModelInfo = {
  id: "gw-gateway/claude-opus-5.5",
  display_name: "Example Gateway (Anthropic native)/Claude Opus 5.5",
  short_name: "Claude Opus 5.5",
  description: "Long Kilo-style name with a short form",
  is_default: false,
};
const PLAIN: ModelInfo = { id: "claude-sonnet-4.5", display_name: "claude-sonnet-4.5", description: "Balanced", is_default: true };

/** A running session whose current model is the long Kilo-style one, so the composer shows its chip. */
async function openWithLongModel() {
  const backend = quietBackend();
  const s = sessionByName(backend, "migrate-auth-middleware");
  backend.patchSession(s.host, s.id, { model: LONG.id, available_models: [PLAIN, LONG] });
  const r = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name: "migrate-auth-middleware" });
  return { ...r, chip: () => screen.getByRole("button", { name: /^Model:/ }) };
}

describe("Composer model chip", () => {
  it("chip_shows_short_name: the closed chip shows the CLI short name, not the long display name", async () => {
    const { chip } = await openWithLongModel();
    expect(chip().querySelector("span")?.textContent).toBe("Claude Opus 5.5");
    expect(chip().textContent).not.toContain("Example Gateway");
  });

  it("list_shows_full_names: opening the picker lists every model under its full name", async () => {
    const user = userEvent.setup();
    const { chip } = await openWithLongModel();
    await user.click(chip());
    const list = screen.getByRole("listbox", { name: "Model" });
    expect(within(list).getByRole("option", { name: /Example Gateway \(Anthropic native\)\/Claude Opus 5\.5/ })).toBeInTheDocument();
    expect(within(list).getByRole("option", { name: /claude-sonnet-4\.5/ })).toBeInTheDocument();
    expect(within(list).queryByRole("option", { name: /^Claude Opus 5\.5$/ })).toBeNull();
  });

  it("chip_tooltip_has_full_name: the chip's hover text is the full name", async () => {
    const { chip } = await openWithLongModel();
    expect(chip()).toHaveAttribute("title", LONG.display_name);
  });

  it("falls back to the display name when the CLI gives no short name", () => {
    const snap = { model: PLAIN.id, available_models: [PLAIN] } as Parameters<typeof modelChip>[0];
    expect(modelChip(snap)).toEqual({ label: "claude-sonnet-4.5", full: "claude-sonnet-4.5" });
    expect(modelChip({ model: null, available_models: [PLAIN] })).toBeNull();
  });
});
