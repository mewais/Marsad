import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChoiceButtons } from "../../src/features/gates/parts";
import type { GateChoice } from "../../src/features/gates/choices";

const choice = (id: string, label: string, kind: GateChoice["kind"]): GateChoice => ({
  id,
  label: [{ text: label }],
  kind,
  description: "",
  effects: [],
  text: "none",
  decision: () => ({ choice: id }),
});

describe("gate choice buttons", () => {
  it("choice_button_name_excludes_shortcut_digit", () => {
    const choices = [choice("allow", "Allow", "allow"), choice("deny", "Deny", "deny")];
    render(<ChoiceButtons choices={choices} busy={false} onChoose={() => {}} keys />);

    // The name is the label alone: the digit is hidden from the accessible name...
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    // ...but the shortcut is still announced on the button.
    expect(allow.getAttribute("aria-keyshortcuts")).toBe("Alt+1");
    expect(screen.getByRole("button", { name: "Deny" }).getAttribute("aria-keyshortcuts")).toBe("Alt+2");
    // And the digit is still shown to sighted users.
    expect(allow.textContent).toContain("1");
  });

  it("has no shortcut attributes when the keys are off", () => {
    render(<ChoiceButtons choices={[choice("allow", "Allow", "allow")]} busy={false} onChoose={() => {}} />);
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(allow.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(allow.textContent).toBe("Allow");
  });
});
