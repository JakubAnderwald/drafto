import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { sanitizeRedirectPath } from "@/lib/auth/redirect-path";
import { requestLocale } from "@/lib/i18n/config";
import { hasSavedLanguage, savedLanguageData } from "@/lib/i18n/saved-language";
import { createClient } from "@/lib/supabase/server";
import { reportError } from "@/lib/report-error";

type ServerClient = Awaited<ReturnType<typeof createClient>>;

// An account made with Google or Apple has no sign-up form to save the language from, so its first
// sign-in saves the browser's. A choice already saved stays. A failure only leaves the account's
// emails in English, so sign-in goes on.
async function saveFirstLanguage(
  { auth }: ServerClient,
  user: User,
  headers: Headers,
): Promise<void> {
  if (hasSavedLanguage(user.user_metadata)) return;
  try {
    const { error } = await auth.updateUser({ data: savedLanguageData(requestLocale(headers)) });
    if (error) throw error;
  } catch (err) {
    reportError(err, "auth:callback:save-language", { level: "warning", throttleMs: 60_000 });
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const next = sanitizeRedirectPath(searchParams.get("next"));

  if (code) {
    const supabase = await createClient();
    try {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);

      if (!error) {
        await saveFirstLanguage(supabase, data.user, request.headers);
        return NextResponse.redirect(new URL(next, request.url));
      }

      // A returned AuthError is usually an expired or reused link: routine, so a warning.
      // This route is public, so anyone (or a link scanner) can send a bad code: throttle, or a
      // loop of requests could use up the Sentry quota.
      reportError(error, "auth:callback", { level: "warning", throttleMs: 60_000 });
    } catch (err) {
      // Its own `where`, so a flood of routine warnings above can't hide this report.
      reportError(err, "auth:callback:exchange-threw", { throttleMs: 60_000 });
    }
  }

  return NextResponse.redirect(new URL("/login?error=auth-callback-error", request.url));
}
