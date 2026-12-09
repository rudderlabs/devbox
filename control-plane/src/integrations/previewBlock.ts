// The preview links as a block in a pull request's description. Shared by the
// code hosts' integrations. Pure: no I/O.
import type { PreviewRef } from "./types";

// The block a code host's integration puts in a pull request's description.
// The markers are HTML comments, which rendered Markdown does not show; they
// are how the block is found again and replaced. They are never renamed: a
// description written by an earlier version must be updated, not given a
// second block.
export const PREVIEW_BLOCK_START = "<!-- harness-preview:start -->";
export const PREVIEW_BLOCK_END = "<!-- harness-preview:end -->";

// The service name comes from a sandbox. In the block it is plain text: the
// characters that would start Markdown or HTML are dropped.
function plainName(name: string): string {
  return name.replace(/[^A-Za-z0-9 ._-]/g, "").trim() || "service";
}

export function renderPreviewBlock(preview: PreviewRef): string {
  const lines = [PREVIEW_BLOCK_START, "### 🔭 Live preview"];
  if (preview.primary) lines.push(`- ${plainName(preview.primary)}: ${preview.url}`);
  lines.push(`- all services: ${preview.pageUrl}`);
  if (preview.hasNotes) lines.push("- sign-in details and other notes: on the all services page");
  lines.push("", "_Resumable while this task is open._", PREVIEW_BLOCK_END);
  return lines.join("\n");
}

// `body` with the block put in: in place of the block it already has, or at
// its end after a rule. Returns `body` itself when it already holds exactly
// this block, and null when the edit must not be made:
// - the markers are damaged (one is missing, or they are in the wrong order):
//   a range is never guessed, since it could take the author's text with it;
// - the result would be longer than `maxLength`, the host's limit: the edit is
//   skipped, never cut short.
export function splicePreviewBlock(
  body: string | null,
  block: string,
  maxLength: number,
): string | null {
  const current = body ?? "";
  const start = current.indexOf(PREVIEW_BLOCK_START);
  const end = current.indexOf(PREVIEW_BLOCK_END);
  let next: string;
  if (start !== -1 && end > start) {
    next = current.slice(0, start) + block + current.slice(end + PREVIEW_BLOCK_END.length);
  } else if (start === -1 && end === -1) {
    next = current.trim().length === 0 ? block : `${current}\n\n---\n${block}`;
  } else {
    return null;
  }
  if (next.length > maxLength) return null;
  return next === current ? current : next;
}
