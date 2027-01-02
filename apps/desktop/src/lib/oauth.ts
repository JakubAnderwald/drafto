import { Linking } from "react-native";

import { isAppleRevocationDeepLink, oauthQueryParams } from "@drafto/shared";
import type { NativeTranslator } from "@drafto/shared/i18n/native";
import { userMessageText } from "@drafto/shared/i18n/user-message";

import { isRecoveryUrl } from "@/lib/auth-recovery";
import { apiUrl } from "@/lib/config";
import { cryptoReady, supabase } from "@/lib/supabase";

/**
 * Supabase ends the OAuth redirect on this drafto.eu hand-off page, not on the
 * app's scheme: a redirect straight to `eu.drafto.desktop://` leaves the browser
 * tab frozen mid-navigation. The page forwards the code to
 * `eu.drafto.desktop://auth/callback`, which `handleOAuthCallback` consumes.
 * Must be allowlisted in Supabase Auth (ADR-0044).
 */
export const OAUTH_REDIRECT_URL = `${apiUrl}/auth/desktop/callback`;

type OAuthProvider = "google" | "apple";

/** `error` is ready to show, in the translator's language. */
export async function signInWithOAuthBrowser(
  provider: OAuthProvider,
  i18n: NativeTranslator,
): Promise<{ error: string | null }> {
  try {
    // A click right after launch would otherwise get a plain PKCE challenge.
    await cryptoReady;
    // Google always shows its account chooser: the browser keeps its Google session after the
    // user signs out of Drafto, and would otherwise sign the same account straight back in
    // (PrimeTestLab 11035 M-03).
    const queryParams = oauthQueryParams(provider);
    const { data, error: oauthError } = await supabase.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: OAUTH_REDIRECT_URL,
        skipBrowserRedirect: true,
        ...(queryParams ? { queryParams } : {}),
      },
    });

    if (oauthError || !data.url) {
      return {
        error: userMessageText(
          { key: "native.mac.signInStartFailed", detail: oauthError?.message },
          i18n,
        ),
      };
    }

    await Linking.openURL(data.url);
    return { error: null };
  } catch {
    return { error: i18n.t("native.mac.signInOpenFailed") };
  }
}

/**
 * Codes this app run has already handed to `exchangeCodeForSession`. A code is
 * single-use, and the drafto.eu hand-off page sends the same link twice in the
 * normal case: once automatically and again from its "Open Drafto" button. A
 * second exchange would only fail ("PKCE code verifier not found").
 *
 * A code stays remembered even when its exchange fails: supabase-js deletes the
 * stored verifier after every exchange attempt, success or failure (auth-js
 * 2.101.1, shipped by desktop builds before #558, and 2.116), so no retry of the same link
 * can succeed. The user signs in again from the app.
 */
const exchangedCodes = new Set<string>();

/** The app's own scheme. Must agree with `splitAppUrl` in `auth-recovery.ts`. */
const APP_SCHEME_PREFIX = "eu.drafto.desktop://";

/**
 * Finishes OAuth sign-in from an `eu.drafto.desktop://auth/callback` deep link.
 *
 * Only a PKCE `code` is accepted. The client runs `flowType: "pkce"`, so only
 * this install holds the `code_verifier` that redeems it. Implicit-flow
 * `access_token`/`refresh_token` params are deliberately ignored. Any website can
 * open `eu.drafto.desktop://auth/callback#access_token=…&refresh_token=…`, and
 * honouring those tokens with `setSession` would sign the app into an attacker's
 * account.
 */
export function handleOAuthCallback(url: string): void {
  try {
    // URL schemes are case-insensitive per RFC 3986 — normalize before match.
    // Same prefix as the recovery parser: a slash-less `eu.drafto.desktop:auth/recovery`
    // must not slip past `isRecoveryUrl` and have its code exchanged here.
    if (!url.toLowerCase().startsWith(APP_SCHEME_PREFIX)) {
      return;
    }

    // Password-recovery callbacks arrive over the same scheme but belong to
    // `auth-recovery.ts`. Exchanging the code here as well would burn it and
    // drop the user into a plain signed-in session instead of the reset screen.
    if (isRecoveryUrl(url)) {
      return;
    }

    // Sign in with Apple revocation links carry Apple's code for the account-deletion
    // step (`apple-revocation.ts`). It is not a Supabase code: exchanging it would only
    // fail and log, so it must never reach `exchangeCodeForSession`.
    if (isAppleRevocationDeepLink(url)) {
      return;
    }

    const parsed = new URL(url);

    // WHATWG URL parses `auth` as the host for non-special schemes, so do not
    // gate on pathname — gate on scheme above and on the code below.
    const searchParams = new URLSearchParams(parsed.search);
    const hashParams = new URLSearchParams(
      parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash,
    );

    // Log only non-sensitive metadata — never the raw URL, which carries the code.
    console.info("[oauth] handling callback", {
      hasQuery: !!parsed.search,
      hasHash: !!parsed.hash,
    });

    const code = searchParams.get("code") ?? hashParams.get("code");
    if (!code || exchangedCodes.has(code)) {
      return;
    }

    exchangedCodes.add(code);
    supabase.auth
      .exchangeCodeForSession(code)
      .then(({ error }) => {
        if (error) console.error("[oauth] Failed to exchange code for session:", error.message);
      })
      .catch((err) => {
        console.error("[oauth] Failed to exchange code for session:", err);
      });
  } catch (err) {
    console.error("[oauth] Failed to parse callback URL:", err);
  }
}
