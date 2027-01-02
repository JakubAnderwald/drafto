import { useMemo } from "react";
import { StyleSheet, Text } from "react-native";

import { AppMenuItem } from "@/components/sidebar/app-menu-item";
import { FlagIcon } from "@/components/ui/flag-icon";
import { useChooseLanguage } from "@/hooks/use-save-language";
import { useTranslation } from "@/hooks/use-translation";
import { useLanguage } from "@/providers/language-provider";
import { useTheme } from "@/providers/theme-provider";
import { fontFamily, fontSizes, spacing, type SemanticColors } from "@/theme/tokens";

interface LanguageMenuProps {
  /** Called once a language has been picked, to close the menu. */
  onChosen: () => void;
}

/** The app menu's Language section. Each language is named in itself, so its speakers can find it. */
export function LanguageMenu({ onChosen }: LanguageMenuProps) {
  const { t } = useTranslation();
  const { semantic } = useTheme();
  const styles = useMemo(() => createStyles(semantic), [semantic]);
  const { preference } = useLanguage();
  const chooseLanguage = useChooseLanguage();
  const options = [
    { value: "system", label: t("settings.languageSystem"), icon: <Text>💻</Text> },
    { value: "en", label: "English", icon: <FlagIcon locale="en" /> },
    { value: "pl", label: "Polski", icon: <FlagIcon locale="pl" /> },
  ] as const;

  return (
    <>
      <Text style={styles.heading}>{t("settings.language")}</Text>
      {options.map(({ value, label, icon }) => (
        <AppMenuItem
          key={value}
          testID={`language-option-${value}`}
          label={label}
          accessibilityLabel={t("native.settings.languageLabel", { language: label })}
          icon={icon}
          selected={preference === value}
          onPress={() => {
            onChosen();
            chooseLanguage(value);
          }}
        />
      ))}
    </>
  );
}

const createStyles = (semantic: SemanticColors) =>
  StyleSheet.create({
    heading: {
      fontSize: fontSizes.xs,
      color: semantic.fgMuted,
      fontFamily: fontFamily.sans,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
  });
