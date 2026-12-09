import { render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileChunk, FileReadRequest, HostId, SessionId } from "../../src/bridge/wire";
import { clearMediaCache } from "../../src/features/media/fetch";
import { MediaCtx, type MediaScope } from "../../src/features/media/Parts";
import { Markdown } from "../../src/features/session/Markdown";

/** A fake session host: files under `cwd`, reads of other paths refused (as the host does outside the session's roots). */
const CWD = "/home/you/proj";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const reads: string[] = [];

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

const host = {
  media: {
    read: async (_h: HostId, r: FileReadRequest): Promise<FileChunk> => {
      reads.push(r.path ?? "");
      const abs = (r.path ?? "").startsWith("/") ? (r.path ?? "") : `${CWD}/${r.path}`;
      const inside = abs === CWD || abs.startsWith(`${CWD}/`);
      if (!inside && !r.outside) throw Object.assign(new Error(`${r.path} is outside the session's folder`), { code: "invalid_params" });
      if (abs !== `${CWD}/a.png` && abs !== `${CWD}/img/b.png`) throw Object.assign(new Error(`no such file: ${r.path}`), { code: "invalid_params" });
      return { path: abs, mime: "image/png", size: PNG.length, offset: 0, data: b64(PNG), eof: true };
    },
  },
};

vi.mock("../../src/state", async (orig) => ({ ...(await orig<object>()), useApi: () => host }));

const scope: MediaScope = { host: "x1" as HostId, session: "s1" as SessionId, localFiles: false };

const renderChat = (text: string) =>
  render(
    <MediaCtx.Provider value={scope}>
      <Markdown text={text} />
    </MediaCtx.Provider>,
  );

beforeAll(() => {
  let n = 0;
  if (!URL.createObjectURL) URL.createObjectURL = () => `blob:fixture/${n++}`;
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => undefined;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
});
beforeEach(() => {
  clearMediaCache();
  reads.length = 0;
});

describe("markdown images in agent messages", () => {
  it("local_markdown_image_loads_through_session_files", async () => {
    const { container } = renderChat(`Here: ![chart](${CWD}/a.png)`);
    expect(screen.getByTestId("local-image-loading")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("local-image")).toBeTruthy());
    const img = container.querySelector("img[data-testid='local-image']") as HTMLImageElement;
    expect(img.getAttribute("src")).toMatch(/^blob:/);
    expect(img.getAttribute("alt")).toBe("chart");
    expect(reads).toEqual([`${CWD}/a.png`]);
  });

  it("relative_path_resolves_against_cwd", async () => {
    renderChat("![b](img/b.png)");
    await waitFor(() => expect(screen.getByTestId("local-image")).toBeTruthy());
    // The relative path goes to the host unchanged; the host resolves it against the session's cwd.
    expect(reads).toEqual(["img/b.png"]);
  });

  it("missing_local_image_shows_fallback", async () => {
    renderChat("![x](/etc/secret.png) and ![y](missing.png)");
    expect(await screen.findByText("image not available: secret.png")).toBeTruthy();
    expect(await screen.findByText("image not available: missing.png")).toBeTruthy();
    expect(screen.queryByTestId("local-image")).toBeNull();
  });

  it("http_image_unchanged", () => {
    const { container } = renderChat("![remote](https://example.com/a.png)");
    const img = container.querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://example.com/a.png");
    expect(img.getAttribute("alt")).toBe("remote");
    expect(screen.queryByTestId("local-image-loading")).toBeNull();
    expect(reads).toEqual([]);
  });
});
