import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { toastStore } from "../src/ui/toast";

afterEach(() => {
  cleanup();
  // The toast store is module-global and sticky error toasts (ttl 0) never auto-dismiss,
  // so one test's toasts would leak into the next test's DOM and duplicate its text.
  toastStore.set([]);
});

// Sandbox-only: Node's undici fires a Wasm OOM rejection under RLIMIT_AS; unrelated to the code.
if (typeof process !== "undefined") {
  process.on("unhandledRejection", (reason) => {
    const msg = String(reason);
    if (msg.includes("lazyllhttp") || msg.includes("WebAssembly.instantiate")) return;
    throw reason;
  });
}
