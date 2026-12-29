import { Settings } from "react-native";
import { updateUserData } from "@drafto/shared/auth/update-user-data";
import { createAccountLanguage } from "@drafto/shared/i18n/account-language";

import { supabaseAnonKey, supabaseUrl } from "@/lib/config";
import { supabase } from "@/lib/supabase";

export const { markLanguagePending, saveAccountLanguage } = createAccountLanguage({
  store: {
    get: (key): unknown => Settings.get(key),
    set: (key, value) => Settings.set({ [key]: value }),
  },
  auth: {
    getSession: () => supabase.auth.getSession(),
    getUser: (accessToken) => supabase.auth.getUser(accessToken),
  },
  updateUserData: (accessToken, data) =>
    updateUserData({ url: supabaseUrl, anonKey: supabaseAnonKey }, accessToken, data),
});
