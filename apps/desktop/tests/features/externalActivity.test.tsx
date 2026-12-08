import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ExternalActivityBanner } from "../../src/features/session/ExternalActivityBanner";
import type { SessionSnapshot } from "../../src/bridge/wire";
import { quietBackend, sessionByName } from "../helpers";

const snapWith = (base: SessionSnapshot, at: number | null | undefined): SessionSnapshot =>
  ({ ...base, external_activity_at: at }) as SessionSnapshot;

describe("outside-activity banner", () => {
  it("banner_shows_when_external_activity_at_set", () => {
    const { snap, key } = sessionByName(quietBackend(), "migrate-auth-middleware");
    const { rerender } = render(<ExternalActivityBanner sessionKey={key} snap={snapWith(snap, null)} />);
    expect(screen.queryByTestId("external-activity")).toBeNull();

    rerender(<ExternalActivityBanner sessionKey={key} snap={snapWith(snap, Date.now() - 5 * 60_000)} />);
    const banner = screen.getByTestId("external-activity");
    expect(banner).toHaveTextContent("This conversation was continued outside Marsad (5m ago). The new work is shown below.");
    expect(banner).toHaveAttribute("role", "status");
  });

  it("banner_dismiss_hides_until_value_changes", async () => {
    const user = userEvent.setup();
    const { snap, key } = sessionByName(quietBackend(), "migrate-auth-middleware");
    const first = Date.now() - 60_000;
    const { rerender } = render(<ExternalActivityBanner sessionKey={key} snap={snapWith(snap, first)} />);
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("external-activity")).toBeNull();

    // Same value again (e.g. another snapshot update): stays hidden.
    rerender(<ExternalActivityBanner sessionKey={key} snap={snapWith(snap, first)} />);
    expect(screen.queryByTestId("external-activity")).toBeNull();

    // New outside work: the banner comes back.
    rerender(<ExternalActivityBanner sessionKey={key} snap={snapWith(snap, first + 10_000)} />);
    expect(screen.getByTestId("external-activity")).toBeInTheDocument();
  });
});
