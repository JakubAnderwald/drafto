import React from "react";
import { Settings } from "react-native";
import { render, type RenderOptions } from "@testing-library/react-native";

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

/** Sets the Mac's languages, in order of preference. Every test starts with English. */
export function setMacLanguages(...tags: string[]) {
  Settings.set({ AppleLanguages: tags });
}

export * from "@testing-library/react-native";
export { customRender as render };
