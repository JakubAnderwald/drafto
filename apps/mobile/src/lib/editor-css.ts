import { buildAttachmentCardCss } from "@drafto/shared";

import { layout, spacing } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

// The note body uses the same font stack as the desktop editor. Without it the
// WebView falls back to its default serif (Times).
export const EDITOR_FONT_CSS = `body, .ProseMirror { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.6; }`;

/**
 * Horizontal gutter for the note body, matching the title field's
 * `paddingHorizontal: spacing.lg` so the body lines up with the title. TenTap's
 * page CSS sets `body { padding: 0 }` and nothing else adds a gutter, so
 * without this the text and images run edge to edge. Horizontal only: TenTap
 * owns `padding-bottom` (it sets it inline to keep the caret clear of the
 * keyboard).
 */
export const EDITOR_LAYOUT_CSS = `.ProseMirror { padding-left: ${spacing.lg}px; padding-right: ${spacing.lg}px; }`;

/**
 * Holds the note body in a centred column no wider than
 * `layout.readableMaxWidth` (ADR-0119), so lines stay readable on a wide
 * window: an iPad, or an iPhone Duo unfolded and held sideways. It is inert on
 * a phone, where the WebView is narrower than the cap. The cap leaves room for
 * the `EDITOR_LAYOUT_CSS` gutter, so the column with its gutter is exactly
 * `readableMaxWidth` wide and the text lines up with the title field, which
 * the screen holds in a column of that width. Only the width is set: the box
 * model is left alone, since TenTap owns `padding-bottom`. A WebView resize (a
 * fold or an unfold) re-flows the column with no reload.
 */
export const EDITOR_COLUMN_CSS = `.ProseMirror { max-width: ${layout.readableMaxWidth - 2 * spacing.lg}px; margin-left: auto; margin-right: auto; }`;

/**
 * Colour rules for the TenTap WebView. The WebView's default stylesheet renders
 * black text, so in dark mode the body must be told to use the light
 * foreground — otherwise it reads as dark text on the dark background.
 *
 * File links are drawn as a card in the theme's colours (PrimeTestLab 11035
 * S-04). They live here rather than in the static rules so a theme switch,
 * which re-injects this stylesheet, recolours them too.
 */
export function buildEditorColorCss(semantic: SemanticColors, isDark: boolean): string {
  const base = `* { background-color: ${semantic.bg}; color: ${semantic.fg}; }
${buildAttachmentCardCss(semantic)}`;
  if (!isDark) return base;
  return `${base}
blockquote { border-left: 3px solid ${semantic.borderStrong}; padding-left: 1rem; }
.highlight-background { background-color: ${semantic.bgMuted}; }`;
}

/**
 * Full stylesheet shipped with the editor's initial load (via
 * `CoreBridge.configureCSS`). TenTap re-applies it on every WebView load, so
 * the colours survive a WebView reload — a post-load `injectCSS` alone does not.
 */
export function buildEditorCss(semantic: SemanticColors, isDark: boolean): string {
  return `${EDITOR_FONT_CSS}\n${EDITOR_LAYOUT_CSS}\n${EDITOR_COLUMN_CSS}\n${buildEditorColorCss(semantic, isDark)}`;
}
