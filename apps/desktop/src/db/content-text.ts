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
  return contentTextOfParsed(parsed, content);
}

/**
 * `contentTextFor` for content that is already parsed, such as a pulled row's
 * jsonb, given with its serialized form. A bare JSON value (`42`, `true`,
 * `null`, `"text"`) isn't an editor document: desktop's note loader shows it as
 * its raw text, so that text is kept, as it is for content that isn't JSON.
 * Arrays and objects go through `extractTextFromContent`.
 */
export function contentTextOfParsed(parsed: unknown, serialized: string): string {
  if (parsed === null || typeof parsed !== "object") return serialized;
  return extractTextFromContent(parsed);
}
