import { cssString } from "./attachment-link-css";

/** Its own tag: TenTap's placeholder stylesheet, which this adds to, is tagged "placeholder". */
export const PLACEHOLDER_CSS_TAG = "placeholder-text";

/**
 * The text an empty note shows in the native editors, which TenTap writes in English. TenTap's
 * `setPlaceholder` changes the attribute its stylesheet reads, but WebKit keeps drawing the old
 * text, so the text is set in a stylesheet instead.
 */
export function buildPlaceholderCss(text: string): string {
  return `.is-editor-empty:first-child::before { content: ${cssString(text)}; }`;
}
