import { extractTextFromContent } from "@drafto/shared";

/**
 * The searchable plain text of a note's serialized BlockNote content, for the
 * local-only `notes.content_text` column (ADR-0110). Search matches this column
 * instead of the raw JSON, whose structural tokens ("paragraph", "default",
 * "textColor", URLs) would otherwise match nearly every note.
 *
 * Every local write of `content` sets `contentText` from this helper in the
 * same update. Content that isn't valid JSON is kept as-is, so a malformed note
 * stays findable by its raw text.
 */
export function contentTextFor(content: string | null | undefined): string | null {
  if (content === null || content === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  return extractTextFromContent(parsed);
}
