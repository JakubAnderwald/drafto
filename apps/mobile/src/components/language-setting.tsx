import { FlagIcon } from "@/components/ui/flag-icon";
import { OptionTiles } from "@/components/ui/option-tiles";
import { useChooseLanguage } from "@/hooks/use-save-language";
import { useTranslation } from "@/hooks/use-translation";
import { useLanguage } from "@/providers/language-provider";

/** The app's language. Each language is named in itself, so its speakers can find it. */
export function LanguageSetting() {
  const { t } = useTranslation();
  const { preference } = useLanguage();
  const chooseLanguage = useChooseLanguage();
  const options = [
    { value: "system", label: t("settings.languageSystem"), icon: "phone-portrait-outline" },
    { value: "en", label: "English", icon: <FlagIcon locale="en" /> },
    { value: "pl", label: "Polski", icon: <FlagIcon locale="pl" /> },
  ] as const;

  return (
    <OptionTiles
      options={options.map((option) => ({
        ...option,
        accessibilityLabel: t("native.settings.languageLabel", { language: option.label }),
      }))}
      selected={preference}
      onSelect={chooseLanguage}
      testIDPrefix="language-option"
    />
  );
}
