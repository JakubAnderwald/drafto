import { useSafeAreaFrame } from "react-native-safe-area-context";

import { isWideWidth } from "@/lib/readable-layout";

/**
 * The window's width, and whether it gets the wide layout.
 *
 * Read from the safe-area frame, which follows the native root view's layout,
 * rather than from `Dimensions` / `useWindowDimensions`. React Native's
 * `Dimensions` watches the key window from the moment its device-info module
 * starts, and with the app's UIScene lifecycle (ADR-0046) that window is made
 * later, so `Dimensions` can miss a window resize such as an iPhone Duo
 * folding or unfolding (ADR-0119).
 */
export function useLayoutWidth(): { width: number; isWide: boolean } {
  const { width } = useSafeAreaFrame();
  return { width, isWide: isWideWidth(width) };
}
