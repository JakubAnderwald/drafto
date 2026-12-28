// Google Play half of the weekly store-ratings readout (ADR-0118).
//
// A service-account JWT (RS256, node:crypto) buys two separate access tokens:
// androidpublisher for the reviews API (GET only), and devstorage.read_only for
// the Play Console's monthly exports in its Cloud Storage bucket. The average
// comes from the newest ratings overview export, the count from the review
// exports. Only star ratings, dates and review links are read from any of it:
// review text and reviewer names are never kept or logged.

import crypto from "node:crypto";

import { httpError, WEEK_MS } from "./apple.mjs";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPE_PUBLISHER = "https://www.googleapis.com/auth/androidpublisher";
export const SCOPE_STORAGE = "https://www.googleapis.com/auth/devstorage.read_only";
const PUBLISHER_API = "https://androidpublisher.googleapis.com/androidpublisher/v3";
const STORAGE_API = "https://storage.googleapis.com/storage/v1";

const base64urlJson = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The signed RS256 assertion a service account trades for an access token. */
export function buildServiceAccountJwt({
  clientEmail,
  privateKey,
  privateKeyId,
  scope,
  audience = TOKEN_URL,
  issuedAt = Math.floor(Date.now() / 1000),
}) {
  if (!clientEmail || !privateKey) {
    throw new Error("the Play service account has no client_email or private_key");
  }
  const header = base64urlJson({
    alg: "RS256",
    typ: "JWT",
    ...(privateKeyId ? { kid: privateKeyId } : {}),
  });
  const claims = base64urlJson({
    iss: clientEmail,
    scope,
    aud: audience,
    iat: issuedAt,
    exp: issuedAt + 3600,
  });
  const unsigned = `${header}.${claims}`;
  const signature = crypto.sign("sha256", Buffer.from(unsigned), privateKey).toString("base64url");
  return `${unsigned}.${signature}`;
}

/** An OAuth access token for one scope. */
export async function getAccessToken({
  serviceAccount,
  scope,
  fetchImpl = fetch,
  now = new Date(),
}) {
  const assertion = buildServiceAccountJwt({
    clientEmail: serviceAccount.client_email,
    privateKey: serviceAccount.private_key,
    privateKeyId: serviceAccount.private_key_id,
    scope,
    issuedAt: Math.floor(now.getTime() / 1000),
  });
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw httpError(`Google token (${scope.split("/").at(-1)})`, res);
  const data = await res.json();
  if (typeof data?.access_token !== "string" || !data.access_token) {
    throw new Error("Google token response had no access_token");
  }
  return data.access_token;
}

async function getJson(url, token, fetchImpl, what) {
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw httpError(what, res);
  return res.json();
}

/**
 * Reviews whose user comment was last modified within 7×24 h:
 * { newReviewCount, lowestNewReviewStar }. GET only; follows nextPageToken.
 */
export async function fetchPlayNewReviews({ pkg, token, fetchImpl = fetch, now = new Date() }) {
  const cutoffSeconds = (now.getTime() - WEEK_MS) / 1000;
  const stars = new Map();
  let pageToken = null;
  do {
    const params = new URLSearchParams({ maxResults: "100" });
    if (pageToken) params.set("token", pageToken);
    const url = `${PUBLISHER_API}/applications/${encodeURIComponent(pkg)}/reviews?${params}`;
    const page = await getJson(url, token, fetchImpl, "Play reviews");
    for (const review of page?.reviews ?? []) {
      const user = (review?.comments ?? []).find((c) => c?.userComment)?.userComment;
      const seconds = Number(user?.lastModified?.seconds);
      const star = user?.starRating;
      if (!Number.isFinite(seconds) || seconds < cutoffSeconds) continue;
      if (!Number.isInteger(star) || star < 1 || star > 5) continue;
      stars.set(String(review?.reviewId ?? `${stars.size}`), star);
    }
    pageToken = page?.tokenPagination?.nextPageToken ?? null;
  } while (pageToken);
  const values = [...stars.values()];
  return {
    newReviewCount: values.length,
    lowestNewReviewStar: values.length ? Math.min(...values) : null,
  };
}

/** Decode a Play export: UTF-16LE with a BOM (as Google ships them), or UTF-8. */
export function decodeExport(buffer) {
  const buf = Buffer.from(buffer);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE: swap to LE first.
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  const text = buf.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** RFC 4180 CSV → rows of objects keyed by the header row. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => r.some((v) => v.trim() !== ""));
  if (nonEmpty.length === 0) return [];
  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

async function listObjects({ bucket, prefix, token, fetchImpl }) {
  const names = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({ prefix, fields: "items(name),nextPageToken" });
    if (pageToken) params.set("pageToken", pageToken);
    const url = `${STORAGE_API}/b/${encodeURIComponent(bucket)}/o?${params}`;
    const page = await getJson(url, token, fetchImpl, "Play export listing");
    for (const item of page?.items ?? []) if (item?.name) names.push(String(item.name));
    pageToken = page?.nextPageToken ?? null;
  } while (pageToken);
  return names;
}

async function downloadCsv({ bucket, name, token, fetchImpl }) {
  const url = `${STORAGE_API}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw httpError("Play export download", res);
  return parseCsv(decodeExport(Buffer.from(await res.arrayBuffer())));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A rating 1..5 from an export cell, or null ("NA", blank, out of range). */
function ratingCell(value) {
  const n = Number(String(value ?? "").trim());
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : null;
}

/**
 * The Play average and count from the bucket's exports: { averageRating,
 * ratingCount }. The average is the newest rated row across the monthly ratings
 * overviews ("Total Average Rating"); none in any month means no ratings yet
 * (null). The count sums the rated rows of every monthly review export, deduped
 * by review link. Google writes no review export for an app without reviews, so
 * no counted rows and no average means 0 ratings. No counted rows beside an
 * average means there are ratings the exports don't show: the count is unknown
 * (null). A listing that fails throws, so an unreadable bucket is never a 0.
 */
export async function fetchPlayRatings({ bucket, pkg, token, fetchImpl = fetch }) {
  const overviewRe = new RegExp(`^stats/ratings/ratings_${escapeRe(pkg)}_(\\d{6})_overview\\.csv$`);
  const overviews = (await listObjects({ bucket, prefix: "stats/ratings/", token, fetchImpl }))
    .map((name) => ({ name, month: overviewRe.exec(name)?.[1] }))
    .filter((o) => o.month)
    .sort((a, b) => a.month.localeCompare(b.month));
  let averageRating = null;
  // Newest month first: early in a month its export can have no rated row yet.
  for (let m = overviews.length - 1; m >= 0 && averageRating === null; m--) {
    const rows = await downloadCsv({ bucket, name: overviews[m].name, token, fetchImpl });
    if (rows.length > 0 && !("Total Average Rating" in rows[0])) {
      throw new Error("Play ratings overview export has no Total Average Rating column");
    }
    const dated = rows
      .map((r, i) => ({ r, i, t: Date.parse(r.Date ?? "") }))
      .sort((a, b) => (Number.isFinite(a.t) && Number.isFinite(b.t) ? a.t - b.t : a.i - b.i));
    for (let k = dated.length - 1; k >= 0 && averageRating === null; k--) {
      averageRating = ratingCell(dated[k].r["Total Average Rating"]);
    }
  }

  const reviewRe = new RegExp(`^reviews/reviews_${escapeRe(pkg)}_\\d{6}\\.csv$`);
  const reviewFiles = (
    await listObjects({ bucket, prefix: `reviews/reviews_${pkg}_`, token, fetchImpl })
  ).filter((name) => reviewRe.test(name));
  const links = new Set();
  let unlinked = 0;
  for (const name of reviewFiles) {
    for (const row of await downloadCsv({ bucket, name, token, fetchImpl })) {
      if (ratingCell(row["Star Rating"]) === null) continue;
      const link = String(row["Review Link"] ?? "").trim();
      if (link) links.add(link);
      else unlinked += 1;
    }
  }
  const counted = links.size + unlinked;
  return { averageRating, ratingCount: counted === 0 && averageRating !== null ? null : counted };
}
