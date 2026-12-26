import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import type { Locale } from "@drafto/shared";

import { useTheme } from "@/providers/theme-provider";
import { radii } from "@/theme/tokens";
import type { SemanticColors } from "@/theme/tokens";

// The same drawings as the website's apps/web/src/components/i18n/flag-icon.tsx. The colours are
// the flags' own in both themes, so the outline has to set the white half of the Polish one apart.
const FLAGS: Record<Locale, ReactNode> = {
  en: (
    <>
      <Path fill="#012169" d="M0 0h60v40H0z" />
      <Path stroke="#fff" strokeWidth={8} d="m0 0 60 40M60 0 0 40" />
      <Path stroke="#c8102e" strokeWidth={4} d="m0 0 60 40M60 0 0 40" />
      <Path stroke="#fff" strokeWidth={13} d="M30 0v40M0 20h60" />
      <Path stroke="#c8102e" strokeWidth={8} d="M30 0v40M0 20h60" />
    </>
  ),
  pl: (
    <>
      <Path fill="#fff" d="M0 0h60v20H0z" />
      <Path fill="#dc143c" d="M0 20h60v20H0z" />
    </>
  ),
};

/** The flag shown next to a language's name: the UK's for English. Decorative, never on its own. */
export function FlagIcon({ locale }: { locale: Locale }) {
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);

  return (
    <View style={styles.frame} testID={`flag-${locale}`}>
      <Svg width="100%" height="100%" viewBox="0 0 60 40">
        {FLAGS[locale]}
      </Svg>
    </View>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    frame: {
      width: 30,
      height: 20,
      borderWidth: 1,
      borderColor: semantic.fgSubtle,
      borderRadius: radii.sm,
      overflow: "hidden",
    },
  });
