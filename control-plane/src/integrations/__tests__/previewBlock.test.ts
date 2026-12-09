import { describe, expect, it } from "bun:test";
import {
  PREVIEW_BLOCK_END,
  PREVIEW_BLOCK_START,
  renderPreviewBlock,
  splicePreviewBlock,
} from "../previewBlock";

const preview = {
  url: "https://devbox.example/preview/t-1/svc/web",
  pageUrl: "https://devbox.example/preview/t-1",
  primary: "web" as string | null,
  hasNotes: true,
};
const block = renderPreviewBlock(preview);
const MAX = 65_536;

describe("renderPreviewBlock", () => {
  it("names the primary service, the page and the notes, between the markers", () => {
    expect(block).toBe(
      [
        "<!-- harness-preview:start -->",
        "### 🔭 Live preview",
        "- web: https://devbox.example/preview/t-1/svc/web",
        "- all services: https://devbox.example/preview/t-1",
        "- sign-in details and other notes: on the all services page",
        "",
        "_Resumable while this task is open._",
        "<!-- harness-preview:end -->",
      ].join("\n"),
    );
  });

  it("has only the page line when there is no primary service and no note", () => {
    const plain = renderPreviewBlock({
      ...preview,
      url: preview.pageUrl,
      primary: null,
      hasNotes: false,
    });
    expect(plain.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- all services: https://devbox.example/preview/t-1",
    ]);
  });

  it("writes a service name from a sandbox as plain text", () => {
    const html = renderPreviewBlock({
      ...preview,
      primary: "web](https://evil.example) <!-- harness-preview:end --> <img src=x>",
    });
    expect(html).toContain("- webhttpsevil.example -- harness-previewend -- img srcx: ");
    expect(html.match(/harness-preview:end/g)).toHaveLength(1);
    expect(renderPreviewBlock({ ...preview, primary: "<>" })).toContain("- service: ");
  });
});

describe("splicePreviewBlock", () => {
  it("is the block alone for an empty description", () => {
    expect(splicePreviewBlock(null, block, MAX)).toBe(block);
    expect(splicePreviewBlock("  \n", block, MAX)).toBe(block);
  });

  it("goes after the author's text, behind a rule", () => {
    expect(splicePreviewBlock("## Summary\n\nFixes it.", block, MAX)).toBe(
      `## Summary\n\nFixes it.\n\n---\n${block}`,
    );
  });

  it("replaces the block it finds and keeps the text on both sides", () => {
    const old = `${PREVIEW_BLOCK_START}\nold links\n${PREVIEW_BLOCK_END}`;
    expect(splicePreviewBlock(`before\n${old}\nafter`, block, MAX)).toBe(`before\n${block}\nafter`);
  });

  it("returns the same description when it already holds this block", () => {
    const body = `text\n\n---\n${block}`;
    expect(splicePreviewBlock(body, block, MAX)).toBe(body);
  });

  it("refuses damaged markers: one missing, or in the wrong order", () => {
    expect(splicePreviewBlock(`x ${PREVIEW_BLOCK_START} y`, block, MAX)).toBeNull();
    expect(splicePreviewBlock(`x ${PREVIEW_BLOCK_END} y`, block, MAX)).toBeNull();
    expect(
      splicePreviewBlock(`${PREVIEW_BLOCK_END} x ${PREVIEW_BLOCK_START}`, block, MAX),
    ).toBeNull();
  });

  it("refuses a result past the host's limit, and never cuts", () => {
    const body = "x".repeat(100);
    expect(splicePreviewBlock(body, block, 100 + 6 + block.length)).not.toBeNull();
    expect(splicePreviewBlock(body, block, 100 + 6 + block.length - 1)).toBeNull();
  });
});
