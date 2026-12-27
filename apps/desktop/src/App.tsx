import React from "react";

import { LanguageProvider } from "@/providers/language-provider";
import { ThemeProvider } from "@/providers/theme-provider";
import { MenuProvider } from "@/providers/menu-provider";
import { AuthProvider } from "@/providers/auth-provider";
import { DatabaseProvider } from "@/providers/database-provider";
import { useAccountLanguageSync } from "@/hooks/use-save-language";
import { RootNavigator } from "@/navigation/app-navigator";

/** Keeps the account's language, which its emails use, in line with the app's. */
function AccountLanguageSync() {
  useAccountLanguageSync();
  return null;
}

export function App() {
  return (
    <LanguageProvider>
      <ThemeProvider>
        <MenuProvider>
          <AuthProvider>
            <AccountLanguageSync />
            <DatabaseProvider>
              <RootNavigator />
            </DatabaseProvider>
          </AuthProvider>
        </MenuProvider>
      </ThemeProvider>
    </LanguageProvider>
  );
}
