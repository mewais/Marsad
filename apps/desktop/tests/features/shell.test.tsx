import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const SHELL_WITH_FILES = "Shell commands can't take attachments. Remove the files, or remove the !.";

/** Opens a session's view and waits for its composer. */
async function openSession(name: string, backend = quietBackend()) {
  const s = sessionByName(backend, name);
  await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return { backend, s, box: (await screen.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement };
}

/** Attaches one PNG the way a paste does. */
function pastePng(box: HTMLElement) {
  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
  fireEvent.paste(box, { clipboardData: { files: [png], types: ["Files"] } });
}

/** The requests of one method, in order. */
const calls = (backend: FixtureBackend, method: string) => backend.requests.filter((r) => r.method === method);

describe("composer: ! shell mode", () => {
  it("! switches the composer to shell mode; the hint says the agent's shell runs it when the agent can run one", async () => {
    const user = userEvent.setup();
    const { box } = await openSession("ws-reconnect-backoff");
    expect(screen.queryByTestId("shell-mode")).toBeNull();
    await user.type(box, "!");
    expect(screen.getByTestId("shell-mode")).toHaveTextContent("Shell");
    expect(screen.getByTestId("shell-hint")).toHaveTextContent("Runs in the agent's shell");
    await user.clear(box);
    await user.type(box, "/");
    expect(screen.queryByTestId("shell-mode")).toBeNull();
  });

  it("hint_follows_run_shell_mode: native says the agent's shell runs it; runtime names the host, the folder and where the output goes", async () => {
    const user = userEvent.setup();
    const native = await openSession("ws-reconnect-backoff");
    await user.type(native.box, "!");
    expect(screen.getByTestId("shell-hint")).toHaveTextContent(/^Runs in the agent's shell$/);
    cleanup();

    const runtime = await openSession("migrate-auth-middleware");
    await user.type(runtime.box, "!");
    expect(screen.getByTestId("shell-hint")).toHaveTextContent(`Runs on thinkpad-x1 in ${runtime.s.snap.cwd}; the output goes to the agent with your next message`);
    expect(screen.queryByText(/full access/)).toBeNull();
  });

  it("bang_sends_run_shell_for_every_mode: a native and a runtime agent both get the command as RunShell, and the host runs nothing", async () => {
    const user = userEvent.setup();
    const native = await openSession("ws-reconnect-backoff");
    await user.type(native.box, "!git status");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls(native.backend, "session.command")).toHaveLength(1));
    expect(calls(native.backend, "session.command")[0].params).toEqual({ id: expect.any(String), command: { command: "run_shell", line: "git status" }, command_id: expect.any(String) });
    expect(native.box).toHaveValue("");
    cleanup();

    const runtime = await openSession("migrate-auth-middleware");
    await user.type(runtime.box, "!make test");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls(runtime.backend, "session.command")).toHaveLength(1));
    expect(calls(runtime.backend, "session.command")[0].params).toEqual({ id: expect.any(String), command: { command: "run_shell", line: "make test" }, command_id: expect.any(String) });
    expect(runtime.box).toHaveValue("");
    // Wasit journals the host's output as the session's own event (origin host), shown in the conversation.
    expect(await screen.findByText("make test")).toBeInTheDocument();
  });

  it("no_host_exec_for_bang: a ! command never starts a host.exec, in any mode", async () => {
    const user = userEvent.setup();
    const { backend, box } = await openSession("migrate-auth-middleware");
    await user.type(box, "!npm test");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls(backend, "session.command")).toHaveLength(1));
    expect(calls(backend, "host.exec.start")).toEqual([]);
    expect(calls(backend, "session.local_shell")).toEqual([]);
    expect(screen.queryByTestId("shell-run")).toBeNull();
  });

  it("refusal_reason_is_shown: a refused command stays in the box with the reason inline", async () => {
    const user = userEvent.setup();
    const { backend, box, s } = await openSession("upgrade-tauri-2-5");
    await backend.request("sessions.stop", { id: s.id }, { host: s.host });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveAttribute("placeholder", expect.stringContaining("ended")));
    await user.type(box, "!ls");
    await user.keyboard("{Enter}");
    expect(await screen.findByTestId("composer-failure")).toHaveTextContent(/the session is not running: the session is \w+/);
    expect(box).toHaveValue("!ls");
    expect(calls(backend, "session.command")).toHaveLength(1);
    expect(calls(backend, "host.exec.start")).toEqual([]);
  });

  it("attachments are refused in shell mode, both pasted into a command and added before the !", async () => {
    const user = userEvent.setup();
    const { backend, box } = await openSession("migrate-auth-middleware");
    await user.type(box, "!ls");
    pastePng(box);
    expect(await screen.findByTestId("shell-refused")).toHaveTextContent("Shell commands can't take attachments.");
    expect(screen.queryAllByTestId("pending-attachment")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Shell commands take no attachments" })).toBeDisabled();

    await user.clear(box);
    pastePng(box);
    expect(await screen.findAllByTestId("pending-attachment")).toHaveLength(1);
    await user.type(box, "!");
    expect(await screen.findByText(SHELL_WITH_FILES)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(calls(backend, "host.exec.start")).toEqual([]);
    expect(calls(backend, "session.command")).toEqual([]);
  });
});
