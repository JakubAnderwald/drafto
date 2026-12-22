/**
 * Where the native apps are listed. One App Store listing covers iPhone, iPad and Mac
 * (App Store Connect ID 6760675784), so the App Store and Mac App Store badges share it.
 */
export const APP_STORE_URL = "https://apps.apple.com/app/drafto/id6760675784";

export const GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=eu.drafto.mobile";

/**
 * Whether the Android app is public on Google Play. Google's badge must link to a live listing,
 * so set this to `false` if the app is ever taken off Play: the landing page then hides the
 * badge, and the store ratings link the Play Console instead of the listing.
 */
export const GOOGLE_PLAY_PUBLIC = true;
