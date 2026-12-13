import type { ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { useReadableLayout } from "@/hooks/use-readable-layout";
import { layout } from "@/theme/layout";

interface ReadableColumnProps {
  children: ReactNode;
  /** The widest the column grows on a wide window. */
  maxWidth?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Holds its children in a centred column on a wide window (an iPad, or an
 * iPhone Duo unfolded), and at full width on a phone. It always renders the
 * same View, so a resize changes only its style and never remounts what is
 * inside it (ADR-0119).
 */
export function ReadableColumn({
  children,
  maxWidth = layout.readableMaxWidth,
  style,
  testID,
}: ReadableColumnProps) {
  const { columnStyle } = useReadableLayout(maxWidth);
  return (
    <View testID={testID} style={[style, columnStyle]}>
      {children}
    </View>
  );
}
