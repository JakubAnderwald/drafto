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
 * jsonb, given with its serialized form. Only an editor document goes through
 * `extractTextFromContent`. Any other JSON (a bare value such as `42`, `null` or
 * `"text"`, or an object or array of another shape) is shown by desktop's note
 * loader as its raw text, so that text is kept, as it is for content that isn't
 * JSON.
 */
export function contentTextOfParsed(parsed: unknown, serialized: string): string {
  if (!isEditorDocument(parsed)) return serialized;
  return extractTextFromContent(parsed);
}

/**
 * Whether parsed content is an editor document, by the rules of desktop's note
 * loader (`classifyNoteContent`): an empty array (an empty BlockNote document),
 * a BlockNote array whose first block has a string `type`, or a TipTap doc.
 */
function isEditorDocument(parsed: unknown): boolean {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return true;
    const first: unknown = parsed[0];
    return (
      typeof first === "object" &&
      first !== null &&
      typeof (first as { type?: unknown }).type === "string"
    );
  }
  return (
    typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "doc"
  );
}
