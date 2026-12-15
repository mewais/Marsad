import { describe, expect, it } from "vitest";
import { errorMessage } from "../../src/bridge/api";

describe("errorMessage: the words a failed request shows the user", () => {
  it("is the daemon's reason when the refusal carries one, whatever its code", () => {
    expect(errorMessage({ code: "invalid_state", message: "not possible in the session's current state: the session is still running", data: null })).toBe(
      "not possible in the session's current state: the session is still running",
    );
  });

  it("falls back to the code when the refusal has no reason text, and never to a bare object", () => {
    expect(errorMessage({ code: "invalid_state" })).toBe("invalid_state");
    expect(errorMessage({ code: "invalid_state", message: "", data: null })).toBe("invalid_state");
    expect(errorMessage({ code: "invalid_state" })).not.toBe("[object Object]");
  });

  it("keeps a thrown Error's own message", () => {
    expect(errorMessage(new Error("the link is gone"))).toBe("the link is gone");
  });

  it("gives a plain sentence for a value with neither a message nor a code, and the text of a bare string", () => {
    expect(errorMessage({})).toBe("The request failed.");
    expect(errorMessage(undefined)).toBe("The request failed.");
    expect(errorMessage("plain text")).toBe("plain text");
  });
});
