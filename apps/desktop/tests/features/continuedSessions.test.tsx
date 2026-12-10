import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { conversationFacts } from "../../src/bridge/fixture/catalog";
import { MOVED_SPECS, PLACED_SPECS } from "../../src/bridge/fixture/placed";
import { SPECS } from "../../src/bridge/fixture/sessions";
import { notContinuableWords } from "../../src/state/domain";
import { quietBackend, renderApp, sessionByName } from "../helpers";

/** The fixture with the sessions of the host's other nodes and the sessions continued on another node. */
const movedBackend = () => quietBackend({ specs: [...SPECS, ...PLACED_SPECS, ...MOVED_SPECS] });
const row = (key: string) => document.querySelector(`[data-session="${key}"]`) as HTMLElement;

afterEach(() => cleanup());

describe("continued sessions", () => {
  it("moved_session_shows_continued_on_and_link", async () => {
    const user = userEvent.setup();
    const backend = movedBackend();
    const s = sessionByName(backend, "narval-moved-notes");
    const successor = sessionByName(backend, "narval-training-sweep-continued");
    await renderApp("/inbox", backend);
    // Its successor is listed here, so the stub itself is not (it is still reachable by its page).
    expect(row(s.key)).toBeNull();
    expect(row(successor.key)).not.toBeNull();
    cleanup();

    const page = await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-moved-notes" });
    expect(screen.getAllByText("Continued on narval2").length).toBeGreaterThan(0);
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute("placeholder", "Continued on narval2");
    const notice = screen.getByTestId("composer-continued");
    expect(notice).toHaveTextContent("Continued on narval2.");
    expect(screen.queryByTestId("composer-ended")).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    // The successor is listed here (its node runs it), so the link opens it.
    const link = within(notice).getByRole("link", { name: "Open the continued session" });
    expect(link).toHaveAttribute("href", `#/session/${s.host}/${successor.id}`);
    await user.click(link);
    await waitFor(() => expect(screen.getByRole("heading", { name: "narval-training-sweep-continued" })).toBeInTheDocument());
    expect(page.history.store.get()).toBe(`/session/${s.host}/${successor.id}`);
    cleanup();

    // A successor this host does not list: the link switches to the node that runs it.
    const unlisted = sessionByName(backend, "narval-moved-unlisted");
    await renderApp(`/session/${unlisted.host}/${unlisted.id}`, backend);
    await screen.findByRole("heading", { name: "narval-moved-unlisted" });
    expect(screen.getByText("Continued on narval")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open the continued session" })).toBeNull();
    await user.click(within(screen.getByTestId("composer-continued")).getByRole("button", { name: "on narval — switch node" }));
    await waitFor(() => expect(backend.requests.some((q) => q.method === "hosts.pin")).toBe(true));
    expect(backend.requests.find((q) => q.method === "hosts.pin")?.params).toMatchObject({ id: "hz", node: "narval" });
  });

  it("continue_here_navigates_to_new_session", async () => {
    const user = userEvent.setup();
    const backend = movedBackend();
    const s = sessionByName(backend, "narval-bench-notes");
    const r = await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-bench-notes" });

    await user.click(screen.getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(r.history.store.get()).toMatch(/^\/session\/hz\/fxcont\d+$/));
    const newId = decodeURIComponent(r.history.store.get().split("/").pop()!);
    // The reply's `moved_to` named the new session; it runs here, and the stopped one is closed with a pointer to it.
    expect(backend.snapshot(s.host, newId)).toMatchObject({ id: newId });
    expect(backend.snapshot(s.host, s.id)).toMatchObject({ moved_to: { id: newId, hostname: "hetzner-ax41" }, not_continuable: "continued_elsewhere", continuable: false });
    await screen.findByRole("heading", { name: "narval-bench-notes" });
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
  });

  it("not_continuable_continued_elsewhere_wording", async () => {
    const backend = movedBackend();
    const s = sessionByName(backend, "narval-moved-notes");
    const words = "This session was continued on another node, so it is closed here; its successor carries the conversation on.";
    expect(notContinuableWords("continued_elsewhere")).toBe(words);
    expect(conversationFacts(backend.snapshot(s.host, s.id))).toMatchObject({ continuable: false, not_continuable: "continued_elsewhere" });

    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-moved-notes" });
    expect(screen.getByTestId("continue-why")).toHaveTextContent(words);
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Continue" })).toHaveAttribute("title", words);
  });
});
