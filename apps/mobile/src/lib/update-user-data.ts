import { supabaseAnonKey, supabaseUrl } from "@/lib/supabase";

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Merges `data` into the signed-in user's metadata, and throws when Supabase doesn't confirm.
 *
 * For a save in the background, instead of `supabase.auth.updateUser()`: that one ends by storing
 * the session it started with, so a reply arriving after a sign-out would sign the user back in.
 * This one leaves the stored session alone, so the session's copy of the metadata stays as it was
 * until the next token refresh.
 */
export async function updateUserData(
  accessToken: string,
  data: Record<string, string>,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "PUT",
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ data }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Updating the user failed (HTTP ${response.status})`);
  } finally {
    clearTimeout(timeout);
  }
}
