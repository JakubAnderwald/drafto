import React from "react";
import { render, type RenderOptions } from "@testing-library/react-native";

import { useLocales } from "expo-localization";

import { LanguageProvider } from "@/providers/language-provider";
import { ThemeProvider } from "@/providers/theme-provider";

function AllProviders({ children }: { children: React.ReactNode }) {
  return (
    <LanguageProvider>
      <ThemeProvider>{children}</ThemeProvider>
    </LanguageProvider>
  );
}

function customRender(ui: React.ReactElement, options?: Omit<RenderOptions, "wrapper">) {
  return render(ui, { wrapper: AllProviders, ...options });
}

/** Sets the device's languages, in order of preference. Undo it with `setDeviceLanguages("en-US")`. */
export function setDeviceLanguages(...tags: string[]) {
  jest
    .mocked(useLocales)
    .mockReturnValue(tags.map((languageTag) => ({ languageTag })) as ReturnType<typeof useLocales>);
}

export * from "@testing-library/react-native";
export { customRender as render };
