import { Platform } from "react-native";
import * as AppleAuthentication from "expo-apple-authentication";
import * as WebBrowser from "expo-web-browser";
import {
  GoogleSignin,
  isErrorWithCode,
  statusCodes,
} from "@react-native-google-signin/google-signin";
import Constants from "expo-constants";
import type { NativeTranslator } from "@drafto/shared/i18n/native";

import {
  APPLE_SIGN_IN_FAILED,
  AUTH_CALLBACK_URL,
  takeAuthCallback,
  withBrowserSignIn,
} from "@/lib/auth-callback";
import { supabase } from "@/lib/supabase";
import { userMessageText } from "@/lib/user-message";

/** `error` is ready to show, in the translator's language. Null for success and for a cancel. */
export interface OAuthResult {
  error: string | null;
}

const googleWebClientId = Constants.expoConfig?.extra?.googleWebClientId as string;

/**
 * `String.valueOf(CommonStatusCodes.DEVELOPER_ERROR)` — the code the Android module rejects with
 * when the calling app is not registered as an Android-type OAuth client in the Cloud project
 * (client missing, or its signing-certificate SHA-1 does not match the installed build).
 * `statusCodes` does not expose it, so it has to be matched as a literal.
 */
const DEVELOPER_ERROR_CODE = "10";

/**
 * When `configure()` has not run, the Android module rejects with the native module NAME as the
 * code and this exact message — so this failure can only be recognised by its message.
 */
const UNCONFIGURED_CLIENT_MESSAGE = "apiClient is null - call configure() first";

export function configureGoogleSignIn() {
  if (!googleWebClientId) {
    console.warn("Missing EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID — Google Sign-In will not work");
    return;
  }
  GoogleSignin.configure({
    webClientId: googleWebClientId,
    iosClientId: Constants.expoConfig?.extra?.googleIosClientId as string | undefined,
  });
}

function nativeErrorDetails(err: unknown): { code: string | null; message: string } {
  const code = isErrorWithCode(err) ? err.code : null;
  const message =
    typeof err === "object" && err !== null && "message" in err && typeof err.message === "string"
      ? err.message
      : "";
  return { code, message };
}

/**
 * Turns a native Google Sign-In rejection into a message a user can act on — and that an operator
 * can diagnose from a screenshot. Every message carries the native status code verbatim, because
 * the code is what distinguishes a device problem from a Cloud-Console misconfiguration.
 */
export function describeGoogleSignInError(err: unknown, { t }: NativeTranslator): string {
  const { code, message } = nativeErrorDetails(err);

  if (code === DEVELOPER_ERROR_CODE || message.includes("DEVELOPER_ERROR")) {
    return t("native.auth.googleNotRegistered", { code: code ?? DEVELOPER_ERROR_CODE });
  }

  if (code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) {
    return t("native.auth.googleNoPlayServices", { code });
  }

  if (message === UNCONFIGURED_CLIENT_MESSAGE) {
    return code
      ? t("native.auth.googleNotConfiguredCode", { code })
      : t("native.auth.googleNotConfigured");
  }

  return code ? t("native.auth.googleFailedCode", { code }) : t("native.auth.googleFailed");
}

/** Supabase's own words for a refused sign-in reach English readers only. */
function refusedSignIn(
  detail: string,
  key: "native.auth.googleFailed" | "native.auth.appleFailed",
  i18n: NativeTranslator,
): OAuthResult {
  return { error: userMessageText({ key, detail }, i18n) };
}

export async function signInWithGoogle(i18n: NativeTranslator): Promise<OAuthResult> {
  try {
    await GoogleSignin.hasPlayServices();
    const response = await GoogleSignin.signIn();

    // v16 resolves `{ type: "cancelled", data: null }` rather than throwing when the user dismisses
    // the sheet, so cancellation has to be caught here — never as an error banner.
    if (response.type === "cancelled") {
      return { error: null };
    }

    if (!response.data?.idToken) {
      return { error: i18n.t("native.auth.googleNoToken") };
    }

    const { error } = await supabase.auth.signInWithIdToken({
      provider: "google",
      token: response.data.idToken,
    });

    if (error) {
      return refusedSignIn(error.message, "native.auth.googleFailed", i18n);
    }

    return { error: null };
  } catch (err) {
    if (isErrorWithCode(err)) {
      if (err.code === statusCodes.SIGN_IN_CANCELLED || err.code === statusCodes.IN_PROGRESS) {
        return { error: null };
      }
    }

    // Stable, greppable prefix so `adb logcat -s ReactNativeJS:V` surfaces the native code on a
    // release build without needing a debugger attached.
    const { code, message } = nativeErrorDetails(err);
    console.warn("[oauth][google] sign-in failed", { code, message });

    return { error: describeGoogleSignInError(err, i18n) };
  }
}

/**
 * Ends the native Google Sign-In session on this device, so the next "Continue with Google" opens
 * the account chooser instead of silently reusing the last account (PrimeTestLab 11035 M-03).
 * Supabase's sign-out does not touch it: Google Sign-In keeps its own session in the OS.
 *
 * Best-effort and never throws: a user who never used Google, an unconfigured client or a native
 * failure must not stop a Drafto sign-out or account deletion. Only the native code and message
 * are logged, under the same greppable prefix as sign-in failures.
 */
export async function signOutOfGoogle(): Promise<void> {
  try {
    await GoogleSignin.signOut();
  } catch (err) {
    const { code, message } = nativeErrorDetails(err);
    console.warn("[oauth][google] sign-out failed", { code, message });
  }
}

export async function signInWithApple(i18n: NativeTranslator): Promise<OAuthResult> {
  if (Platform.OS === "ios") {
    return signInWithAppleNative(i18n);
  }
  return signInWithAppleBrowser(i18n);
}

async function signInWithAppleNative(i18n: NativeTranslator): Promise<OAuthResult> {
  try {
    const credential = await AppleAuthentication.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
    });

    if (!credential.identityToken) {
      return { error: i18n.t("native.auth.appleNoToken") };
    }

    const { error } = await supabase.auth.signInWithIdToken({
      provider: "apple",
      token: credential.identityToken,
    });

    if (error) {
      return refusedSignIn(error.message, "native.auth.appleFailed", i18n);
    }

    return { error: null };
  } catch (err) {
    if ((err as { code?: string }).code === "ERR_REQUEST_CANCELED") {
      return { error: null };
    }
    return { error: userMessageText(APPLE_SIGN_IN_FAILED, i18n) };
  }
}

async function signInWithAppleBrowser(i18n: NativeTranslator): Promise<OAuthResult> {
  try {
    const { data, error: oauthError } = await supabase.auth.signInWithOAuth({
      provider: "apple",
      options: {
        redirectTo: AUTH_CALLBACK_URL,
        skipBrowserRedirect: true,
      },
    });

    if (oauthError || !data.url) {
      return {
        error: userMessageText(
          { key: "native.auth.appleStartFailed", detail: oauthError?.message },
          i18n,
        ),
      };
    }

    const authUrl = data.url;
    // The outcome is awaited inside the session, so a router copy of the same
    // redirect waits to see whether this session took it.
    return await withBrowserSignIn(async () => {
      const result = await WebBrowser.openAuthSessionAsync(authUrl, AUTH_CALLBACK_URL);

      // Anything but a completed redirect means the user closed the browser. A
      // redirect that lands after all is signed in from the router's copy.
      if (result.type !== "success" || !result.url) {
        return { error: null };
      }

      // The client runs PKCE (ADR-0045), so the callback carries a one-time `code`.
      // The router saw the same redirect; the code is exchanged once for both.
      const outcome = await takeAuthCallback(result.url);
      const error = outcome ? outcome.error : APPLE_SIGN_IN_FAILED;
      return { error: error && userMessageText(error, i18n) };
    });
  } catch {
    return { error: userMessageText(APPLE_SIGN_IN_FAILED, i18n) };
  }
}
