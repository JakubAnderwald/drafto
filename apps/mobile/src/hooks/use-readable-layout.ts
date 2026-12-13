import { useMemo } from "react";
import type { ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLayoutWidth } from "@/hooks/use-layout-width";
import { readableColumnStyle, sideInsetPadding } from "@/lib/readable-layout";
import { layout } from "@/theme/layout";

export interface ReadableLayout {
  /** Whether the window gets the wide layout. */
  isWide: boolean;
  /**
   * Holds content in a centred column on a wide window, and out of the side
   * safe-area insets on any window; empty on a phone.
   */
  columnStyle: ViewStyle;
  /** Keeps full-bleed content (the editor's WebView) out of the side insets. */
  sideInsetStyle: ViewStyle;
}

/**
 * The centred-column layout for the current window (ADR-0119). Lists, the
 * note editor and settings use `layout.readableMaxWidth`; auth forms pass
 * `layout.formMaxWidth`.
 */
export function useReadableLayout(maxWidth: number = layout.readableMaxWidth): ReadableLayout {
  const { width, isWide } = useLayoutWidth();
  const { left, right } = useSafeAreaInsets();
  return useMemo(
    () => ({
      isWide,
      columnStyle: readableColumnStyle(width, maxWidth, { left, right }),
      sideInsetStyle: sideInsetPadding(width, { left, right }),
    }),
    [isWide, width, maxWidth, left, right],
  );
}
