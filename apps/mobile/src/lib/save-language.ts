import * as SecureStore from "expo-secure-store";
import { updateUserData } from "@drafto/shared/auth/update-user-data";
import { createAccountLanguage } from "@drafto/shared/i18n/account-language";

import { supabase, supabaseAnonKey, supabaseUrl } from "@/lib/supabase";

export const { markLanguagePending, saveAccountLanguage } = createAccountLanguage({
  store: {
    get: (key) => SecureStore.getItem(key),
    set: (key, value) => SecureStore.setItem(key, value),
  },
  auth: {
    getSession: () => supabase.auth.getSession(),
    getUser: (accessToken) => supabase.auth.getUser(accessToken),
  },
  updateUserData: (accessToken, data) =>
    updateUserData({ url: supabaseUrl, anonKey: supabaseAnonKey }, accessToken, data),
});
