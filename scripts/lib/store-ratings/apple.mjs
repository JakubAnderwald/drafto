// Apple half of the weekly store-ratings readout (ADR-0118).
//
// Ratings come from the public iTunes lookup, one storefront at a time, and are
// combined into a count-weighted mean. New reviews come from the App Store
// Connect API with an ES256 JWT signed here with node:crypto (no dependency).
// Only star ratings, dates and review ids are read: review text and reviewer
// names are never requested (fields[customerReviews]=rating,createdDate) and
// never kept.

import crypto from "node:crypto";

import { APP_STORE_STOREFRONTS } from "./storefronts.mjs";

export const ASC_API = "https://api.appstoreconnect.apple.com";
export const ITUNES_LOOKUP = "https://itunes.apple.com/lookup";
/** App Store Connect rejects tokens that live longer than 20 minutes. */
export const ASC_TOKEN_LIFETIME_SECONDS = 20 * 60;
/** The iTunes lookup's documented budget: about 20 calls a minute. */
export const LOOKUP_PER_MINUTE = 20;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// The lookup's `entity` for each store, and the `kind` its result carries. A
// record shared by iPhone, iPad and Mac (as Drafto's is) can answer the Mac
// lookup with `kind: "software"`, so macOS also takes a result of `sharedKind`
// whose supportedDevices names a Mac, after any "mac-software" one.
export const LOOKUP_ENTITIES = Object.freeze({
  ios: { entity: "software", kind: "software" },
  macos: { entity: "macSoftware", kind: "mac-software", sharedKind: "software" },
});
// App Store Connect's platform filter for each store.
export const ASC_PLATFORMS = Object.freeze({ ios: "IOS", macos: "MAC_OS" });

const base64urlJson = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The App Store Connect API token (ES256, aud appstoreconnect-v1, ≤ 20 min). */
export function buildAscToken({
  privateKey,
  keyId,
  issuerId,
  issuedAt = Math.floor(Date.now() / 1000),
  lifetimeSeconds = ASC_TOKEN_LIFETIME_SECONDS,
}) {
  if (!privateKey || !keyId || !issuerId) {
    throw new Error("App Store Connect key, key id and issuer id are all required");
  }
  if (lifetimeSeconds <= 0 || lifetimeSeconds > ASC_TOKEN_LIFETIME_SECONDS) {
    throw new Error(`App Store Connect tokens live at most ${ASC_TOKEN_LIFETIME_SECONDS}s`);
  }
  const header = base64urlJson({ alg: "ES256", kid: keyId, typ: "JWT" });
  const claims = base64urlJson({
    iss: issuerId,
    iat: issuedAt,
    exp: issuedAt + lifetimeSeconds,
    aud: "appstoreconnect-v1",
  });
  const unsigned = `${header}.${claims}`;
  // JWS wants the raw r||s signature, not Node's default DER encoding.
  const signature = crypto
    .sign("sha256", Buffer.from(unsigned), { key: privateKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `${unsigned}.${signature}`;
}

/**
 * A shared pacer: each call resolves once the caller may make one more request,
 * spacing requests 60s / perMinute apart across every caller that shares it.
 */
export function createThrottle({ perMinute = LOOKUP_PER_MINUTE, sleep }) {
  const gapMs = Math.ceil(60_000 / perMinute);
  let chain = Promise.resolve();
  let first = true;
  return () => {
    const turn = chain.then(async () => {
      if (!first) await sleep(gapMs);
      first = false;
    });
    chain = turn;
    return turn;
  };
}

/** Whether a lookup result's supportedDevices names a Mac (e.g. "MacDesktop-MacDesktop"). */
export function listsMac(result) {
  return (
    Array.isArray(result?.supportedDevices) &&
    result.supportedDevices.some((d) => typeof d === "string" && /^mac/i.test(d))
  );
}

/**
 * The app's own result for `store` among one lookup's `results`, or undefined:
 * the result of the store's kind, else (macOS) the shared record's result when
 * it lists a Mac. A result without Mac support never counts for macOS.
 */
export function pickLookupResult(results, store, appId) {
  const { kind, sharedKind } = LOOKUP_ENTITIES[store];
  const own = Array.isArray(results)
    ? results.filter((r) => String(r?.trackId) === String(appId))
    : [];
  return (
    own.find((r) => r.kind === kind) ??
    (sharedKind ? own.find((r) => r.kind === sharedKind && listsMac(r)) : undefined)
  );
}

/** A failed request, described without its body (which could quote user content). */
export function httpError(what, res) {
  return new Error(`${what}: HTTP ${res.status}`);
}

/**
 * Count-weighted mean over storefront results. Each entry is
 * { averageUserRating, userRatingCount } or null (no listing there); entries
 * without both fields, or with no ratings, are skipped. Returns
 * { averageRating, ratingCount }: both null when no storefront listed the app,
 * averageRating null and ratingCount 0 when it is listed but unrated.
 */
export function weightedRating(results) {
  let listed = false;
  let total = 0;
  let weighted = 0;
  for (const r of results) {
    if (!r) continue;
    listed = true;
    const avg = r.averageUserRating;
    const count = r.userRatingCount;
    if (typeof avg !== "number" || !Number.isFinite(avg)) continue;
    if (!Number.isInteger(count) || count <= 0) continue;
    total += count;
    weighted += avg * count;
  }
  if (!listed) return { averageRating: null, ratingCount: null };
  if (total === 0) return { averageRating: null, ratingCount: 0 };
  const mean = Math.round((weighted / total) * 10_000) / 10_000;
  return { averageRating: Math.min(5, Math.max(1, mean)), ratingCount: total };
}

/**
 * The app's rating on one store ("ios" or "macos") across `storefronts`. Every
 * lookup waits its turn on `throttle`. A failed lookup fails the store: a mean
 * that silently dropped a storefront would read as a rating change.
 */
export async function fetchAppleRatings({
  store,
  appId,
  storefronts = APP_STORE_STOREFRONTS,
  fetchImpl = fetch,
  throttle,
}) {
  const { entity } = LOOKUP_ENTITIES[store];
  const results = [];
  for (const country of storefronts) {
    await throttle();
    const url = `${ITUNES_LOOKUP}?${new URLSearchParams({ id: String(appId), country, entity })}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw httpError(`iTunes lookup (${store}, ${country})`, res);
    const data = await res.json();
    const match = pickLookupResult(data?.results, store, appId);
    results.push(
      match
        ? { averageUserRating: match.averageUserRating, userRatingCount: match.userRatingCount }
        : null,
    );
  }
  return weightedRating(results);
}

async function ascGet(url, { getToken, fetchImpl, what }) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${getToken()}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw httpError(what, res);
  return res.json();
}

/**
 * Reviews created in the last 7×24 h on one store's versions: { newReviewCount,
 * lowestNewReviewStar }. Reviews come newest first, so a version's pages stop at
 * the first one older than the cutoff. Deduped by review id.
 */
export async function fetchAppleNewReviews({
  store,
  appId,
  getToken,
  fetchImpl = fetch,
  now = new Date(),
}) {
  const cutoff = now.getTime() - WEEK_MS;
  const versionIds = [];
  let next =
    `${ASC_API}/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?` +
    new URLSearchParams({
      "filter[platform]": ASC_PLATFORMS[store],
      "fields[appStoreVersions]": "platform",
      limit: "200",
    });
  while (next) {
    const page = await ascGet(next, { getToken, fetchImpl, what: `App Store versions (${store})` });
    for (const v of page?.data ?? []) if (v?.id) versionIds.push(String(v.id));
    next = page?.links?.next ?? null;
  }
  const ratings = new Map();
  for (const vid of versionIds) {
    next =
      `${ASC_API}/v1/appStoreVersions/${encodeURIComponent(vid)}/customerReviews?` +
      new URLSearchParams({
        "fields[customerReviews]": "rating,createdDate",
        sort: "-createdDate",
        limit: "200",
      });
    while (next) {
      const page = await ascGet(next, {
        getToken,
        fetchImpl,
        what: `App Store reviews (${store})`,
      });
      let reachedCutoff = false;
      for (const review of page?.data ?? []) {
        const created = Date.parse(review?.attributes?.createdDate ?? "");
        if (!Number.isFinite(created) || created < cutoff) {
          reachedCutoff = true;
          break;
        }
        const rating = review?.attributes?.rating;
        if (review?.id && Number.isInteger(rating) && rating >= 1 && rating <= 5) {
          ratings.set(String(review.id), rating);
        }
      }
      next = reachedCutoff ? null : (page?.links?.next ?? null);
    }
  }
  const stars = [...ratings.values()];
  return {
    newReviewCount: stars.length,
    lowestNewReviewStar: stars.length ? Math.min(...stars) : null,
  };
}
