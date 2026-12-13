import type { ViewStyle } from "react-native";

import { layout } from "@/theme/layout";

/** The window's left and right safe-area insets, in points. */
export interface SideInsets {
  left: number;
  right: number;
}

const NO_SIDE_INSETS: SideInsets = { left: 0, right: 0 };

/** Whether a window this wide (in points) gets the wide layout. */
export function isWideWidth(width: number): boolean {
  return width >= layout.wideBreakpoint;
}

/**
 * The style that holds content in a centred column at most `maxWidth` wide,
 * for a wide window. A narrow window gets no style, so the phone layout is
 * exactly what it was, unless the window has side safe-area insets: the
 * iPhone Duo's displays keep an 84 pt strip on one side for the status
 * pill, and content moves out of it with margins.
 *
 * On a wide window the cap shrinks, when it has to, so that the centred
 * column clears the larger side inset on both sides. The cap is relative to
 * the column's parent, so a column inside a full-width bar lines up with one
 * inside a list, and with the editor's `.ProseMirror` column
 * (`EDITOR_COLUMN_CSS`), at any parent width.
 *
 * Only style values change with the width, never the element tree, so a
 * window resize (an iPhone Duo folding or unfolding) re-flows a screen in
 * place instead of remounting it.
 */
export function readableColumnStyle(
  width: number,
  maxWidth: number,
  insets: SideInsets = NO_SIDE_INSETS,
): ViewStyle {
  if (!isWideWidth(width)) return sideMargins(insets);
  const clearance = Math.max(insets.left, insets.right);
  const cap = clearance > 0 ? Math.min(maxWidth, width - 2 * clearance) : maxWidth;
  return { width: "100%", maxWidth: cap, alignSelf: "center" };
}

/**
 * Padding that keeps full-bleed content (the editor's WebView) out of the
 * side safe-area insets, matching `readableColumnStyle`: the insets as they
 * are on a narrow window, and the larger of them on both sides on a wide
 * one, where the content centres itself. No style without insets.
 */
export function sideInsetPadding(width: number, insets: SideInsets = NO_SIDE_INSETS): ViewStyle {
  const { left, right } = insets;
  if (left === 0 && right === 0) return {};
  if (!isWideWidth(width)) return { paddingLeft: left, paddingRight: right };
  return { paddingHorizontal: Math.max(left, right) };
}

function sideMargins({ left, right }: SideInsets): ViewStyle {
  if (left === 0 && right === 0) return {};
  return { marginLeft: left, marginRight: right };
}
