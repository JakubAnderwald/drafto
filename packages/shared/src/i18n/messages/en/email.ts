/** Emails the server sends to users. The Supabase Auth emails are in `supabase/templates/`. */
export const email = {
  "email.accountActiveSubject": "Your Drafto account is active",
  "email.accountActiveTitle": "You’re in 🎉",
  "email.greeting": "Hi {name},",
  "email.greetingNoName": "Hi there,",
  "email.accountActiveBody":
    "Your Drafto account is active. You can sign in now and pick up your notes.",
  "email.openDrafto": "Open Drafto",
  "email.accountActiveApps":
    "Drafto runs on the web (drafto.eu), iOS, Android, and macOS. Download the app from the App Store or Google Play with the same account.",
  "email.accountActiveTextBody": "Your Drafto account is active. Sign in and pick up your notes:",
  "email.accountActiveTextApps":
    "Drafto runs on the web, iOS, Android, and macOS — sign in with the same account from any platform.",
} as const;
