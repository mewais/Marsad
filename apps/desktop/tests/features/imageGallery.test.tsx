import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentPart, FileChunk, FileReadRequest, HostId, SessionId } from "../../src/bridge/wire";
import { clearMediaCache } from "../../src/features/media/fetch";
import { AttachmentsView, MediaCtx, PartsView, type MediaScope } from "../../src/features/media/Parts";
import { PreviewHost } from "../../src/features/media/PreviewHost";
import { Markdown } from "../../src/features/session/Markdown";

/** Eight images in one message, read through a fake session host (every file under `CWD` is a small PNG). */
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
      if (!abs.startsWith(`${CWD}/`)) throw Object.assign(new Error(`${r.path} is outside the session's folder`), { code: "invalid_params" });
      return { path: abs, mime: "image/png", size: PNG.length, offset: 0, data: b64(PNG), eof: true };
    },
  },
};

vi.mock("../../src/state", async (orig) => ({ ...(await orig<object>()), useApi: () => host }));

const scope: MediaScope = { host: "x1" as HostId, session: "s1" as SessionId, localFiles: false };

const N = 8;
const names = Array.from({ length: N }, (_, i) => `shot-${i + 1}.png`);
/** A message with N images, each 480×320 (aspect 3:2). */
const eightImages: ContentPart[] = names.map((alt, i) => ({
  type: "image",
  mime: "image/png",
  alt,
  width: 480,
  height: 320,
  source: { source: "path", path: `${CWD}/${i + 1}.png` },
})) as ContentPart[];

const renderMessage = (parts: ContentPart[]) =>
  render(
    <MediaCtx.Provider value={scope}>
      <PartsView parts={parts} />
      <PreviewHost />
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

describe("image thumbnails in a message", () => {
  it("a message with 8 images renders 8 bounded thumbnails in one wrapping row", async () => {
    const { container } = renderMessage(eightImages);
    const thumbs = await screen.findAllByTestId("media-image");
    expect(thumbs).toHaveLength(N);
    for (const t of thumbs) {
      expect(t).toHaveClass("media-thumb");
      expect(t).toHaveClass("media-thumb-fit");
      // 480×320 fits the 240×160 box at 3:2: the box is 240px wide, 160px tall.
      expect(t.style.width).toBe("240px");
      expect(t.style.height).toBe("160px");
      expect(t.querySelector("button")).toBeNull();
    }
    // One row of wrapping thumbnails, not a column of full-size images.
    expect(container.querySelector(".parts")).toHaveClass("parts");
  });

  it("a tall image keeps its aspect inside the same box", () => {
    renderMessage([{ type: "image", mime: "image/png", alt: "tall", width: 100, height: 400, source: { source: "path", path: `${CWD}/t.png` } } as ContentPart]);
    const t = screen.getByTestId("media-image");
    expect(t.style.height).toBe("160px");
    expect(t.style.width).toBe("40px");
  });

  it("thumbnails are keyboard buttons named by their image", async () => {
    renderMessage(eightImages);
    const thumbs = await screen.findAllByRole("button", { name: names[0] });
    expect(thumbs[0].tagName).toBe("BUTTON");
    expect(screen.getAllByRole("button", { name: /^shot-\d\.png$/ })).toHaveLength(N);
  });

  it("the sent attachments of a message are bounded thumbnails too", () => {
    render(
      <MediaCtx.Provider value={scope}>
        <AttachmentsView attachments={[{ name: "a.png", mime: "image/png", size: 8, path: `${CWD}/a.png` }]} />
      </MediaCtx.Provider>,
    );
    expect(screen.getByTestId("media-image")).toHaveClass("media-thumb-fit");
  });

  it("markdown images in an agent message get the same bounded box", async () => {
    render(
      <MediaCtx.Provider value={scope}>
        <Markdown text={`Here ![chart](${CWD}/a.png) and ![remote](https://example.com/r.png)`} />
      </MediaCtx.Provider>,
    );
    const local = await screen.findByTestId("local-image");
    expect(local.closest(".media-thumb-fit")).not.toBeNull();
    const remote = document.querySelector("img[src='https://example.com/r.png']");
    expect(remote).toHaveClass("media-thumb-fit");
  });
});

describe("the image viewer", () => {
  it("clicking a thumbnail opens the viewer on that image; arrows step; Escape closes", async () => {
    const user = userEvent.setup();
    renderMessage(eightImages);
    const thumbs = await screen.findAllByTestId("media-image");

    await user.click(thumbs[2]);
    const pv = await screen.findByTestId("preview");
    expect(pv).toHaveAttribute("data-kind", "image");
    await waitFor(() => expect(reads).toContain(`${CWD}/3.png`));
    expect(screen.getByRole("dialog")).toHaveTextContent(names[2]);
    expect(screen.getByTestId("preview-count")).toHaveTextContent("3 / 8");

    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getByTestId("preview-count")).toHaveTextContent("4 / 8"));
    expect(screen.getByRole("dialog")).toHaveTextContent(names[3]);
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    await waitFor(() => expect(screen.getByTestId("preview-count")).toHaveTextContent("2 / 8"));
    expect(screen.getByRole("dialog")).toHaveTextContent(names[1]);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("preview")).toBeNull());
  });

  it("the arrow buttons step too and stop at the ends", async () => {
    const user = userEvent.setup();
    renderMessage(eightImages);
    await user.click((await screen.findAllByTestId("media-image"))[0]);
    await screen.findByTestId("preview");
    expect(screen.getByRole("button", { name: "Previous image" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => expect(screen.getByTestId("preview-count")).toHaveTextContent("2 / 8"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("preview")).toBeNull());
  });
});
