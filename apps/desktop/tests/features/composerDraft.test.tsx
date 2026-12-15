import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { hold, quietBackend, renderApp, sessionByName } from "../helpers";

// upgrade-tauri-2-5 is running (its composer takes a prompt); docs-search-index is another session, idle.
const A = "upgrade-tauri-2-5";
const B = "docs-search-index";

const box = () => screen.findByRole("textbox", { name: "Message" }) as Promise<HTMLTextAreaElement>;

/** The prompts the composer sent to the session, in order. */
const sentPrompts = (backend: FixtureBackend) =>
  backend.requests
    .filter((r) => r.method === "session.command")
    .map((r) => (r.params as { command: { command: string; text?: string } }).command)
    .filter((c) => c.command === "prompt")
    .map((c) => c.text);

async function openSession(name: string, backend = quietBackend()) {
  const s = sessionByName(backend, name);
  const mounted = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return { ...mounted, s, key: `${s.host}/${s.id}` };
}

describe("composer draft survives leaving the composer", () => {
  it("text typed in a session survives switching to another tab of that session and back", async () => {
    const user = userEvent.setup();
    await openSession(A);
    await user.type(await box(), "half-written thought");

    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull());
    await user.click(screen.getByRole("tab", { name: "Activity" }));

    expect(await box()).toHaveValue("half-written thought");
  });

  it("text survives navigating to another session and back, and the other session's composer is empty", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    const { history, s: a } = await openSession(A, backend);
    await user.type(await box(), "draft for A");

    const b = sessionByName(backend, B);
    history.push(`/session/${b.host}/${b.id}`);
    await screen.findByRole("heading", { name: B });
    expect(await box()).toHaveValue("");

    history.push(`/session/${a.host}/${a.id}`);
    await screen.findByRole("heading", { name: A });
    expect(await box()).toHaveValue("draft for A");
  });

  it("a successful send clears the draft: it is empty when the session is opened again", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    const { history, s } = await openSession(A, backend);
    await user.type(await box(), "ship it");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(sentPrompts(backend)).toEqual(["ship it"]));
    await waitFor(async () => expect(await box()).toHaveValue(""));

    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    expect(await box()).toHaveValue("");

    history.push(`/session/${s.host}/${s.id}`);
    expect(await box()).toHaveValue("");
  });

  it("a failed send keeps the text, and the text is still there after switching tabs", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    await openSession(A, backend);
    const cmd = hold(backend, "session.command");
    cmd.failAll({ code: "io", message: "the daemon is busy" });
    await user.type(await box(), "keep me");
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("composer-failure")).toBeInTheDocument();
    expect(await box()).toHaveValue("keep me");

    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await user.click(screen.getByRole("tab", { name: "Activity" }));
    expect(await box()).toHaveValue("keep me");
  });
});
