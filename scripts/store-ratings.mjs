#!/usr/bin/env node
// The weekly store-ratings readout (ADR-0118), run on the Mac mini by a launchd
// agent on Sunday evening.
//
// It reads each store's rating, rating count and last week's new reviews
// (scripts/lib/store-ratings/{apple,google}.mjs), each store independently, and
// posts what it could read to Drafto's POST /api/cron/store-ratings with the
// route's bearer secret. Any store it couldn't read, or a failed post, emails
// the operator once through the factory's zoho-cli path (toolchain-health.mjs
// sendEmail) and exits 1. Only numbers leave this script: no review text,
// reviewer name or secret is logged, posted or kept.
//
// CLI:
//   node scripts/store-ratings.mjs [--config <path> | --env-file <path>] [--dry-run] [--to <email>]
//        [--zoho-cli <path>]
//   --dry-run prints the readings JSON and posts nothing, emails nothing.
//   --config is an alias of --env-file. Prefer it: Node 26 also claims a
//   `--env-file` after the script name, and exits 9 before this script runs
//   (so no failure email) when that file is missing.
//   Config: ~/drafto-secrets/store-ratings.env (mode 600), KEY=VALUE lines:
//   STORE_RATINGS_SECRET, STORE_RATINGS_URL, ASC_KEY_ID, ASC_ISSUER_ID,
//   ASC_KEY_PATH, APPLE_APP_ID, PLAY_SERVICE_ACCOUNT_JSON, PLAY_PACKAGE,
//   PLAY_EXPORT_BUCKET.

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { parseEnvValues } from "./lib/browser-report.mjs";
import { isMainModule } from "./lib/is-main.mjs";
import {
  buildAscToken,
  createThrottle,
  fetchAppleNewReviews,
  fetchAppleRatings,
} from "./lib/store-ratings/apple.mjs";
import {
  SCOPE_PUBLISHER,
  SCOPE_STORAGE,
  fetchPlayNewReviews,
  fetchPlayRatings,
  getAccessToken,
} from "./lib/store-ratings/google.mjs";
import { sendEmail as defaultSendEmail } from "./lib/toolchain-health.mjs";

export const DEFAULT_ENV_FILE = path.join(os.homedir(), "drafto-secrets", "store-ratings.env");
export const DEFAULT_POST_URL = "https://drafto.eu/api/cron/store-ratings";
export const DEFAULT_APPLE_APP_ID = "6760675784";
export const DEFAULT_PLAY_PACKAGE = "eu.drafto.mobile";
const DEFAULT_TO = "jakub@anderwald.info";
const DEFAULT_ZOHO_CLI = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "lib",
  "zoho-cli.mjs",
);
export const STORES = Object.freeze(["ios", "android", "macos"]);
export const CONFIG_KEYS = Object.freeze([
  "STORE_RATINGS_SECRET",
  "STORE_RATINGS_URL",
  "ASC_KEY_ID",
  "ASC_ISSUER_ID",
  "ASC_KEY_PATH",
  "APPLE_APP_ID",
  "PLAY_SERVICE_ACCOUNT_JSON",
  "PLAY_PACKAGE",
  "PLAY_EXPORT_BUCKET",
]);

// ── Config ──────────────────────────────────────────────────────────────────

/** The job's config from a mode-600 env file, or throws saying what's wrong (never a value). */
export function readConfig(file, { fs = { readFileSync, statSync } } = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error(`env file ${file} is missing`);
  }
  if (!st.isFile()) throw new Error(`env file ${file} is not a file`);
  if ((st.mode & 0o077) !== 0) throw new Error(`env file ${file} must be mode 600`);
  const values = parseEnvValues(fs.readFileSync(file, "utf8"), [...CONFIG_KEYS]);
  return {
    secret: values.STORE_RATINGS_SECRET || null,
    url: values.STORE_RATINGS_URL || DEFAULT_POST_URL,
    ascKeyId: values.ASC_KEY_ID || null,
    ascIssuerId: values.ASC_ISSUER_ID || null,
    ascKeyPath: values.ASC_KEY_PATH || null,
    appleAppId: values.APPLE_APP_ID || DEFAULT_APPLE_APP_ID,
    playServiceAccountPath: values.PLAY_SERVICE_ACCOUNT_JSON || null,
    playPackage: values.PLAY_PACKAGE || DEFAULT_PLAY_PACKAGE,
    playBucket: values.PLAY_EXPORT_BUCKET || null,
  };
}

function expandHome(p) {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

// ── One store's reading ─────────────────────────────────────────────────────

/** Mint an App Store Connect token per request, so a slow run never outlives one. */
function ascTokenSource(config, readFile) {
  if (!config.ascKeyId || !config.ascIssuerId || !config.ascKeyPath) {
    throw new Error("ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH must all be set");
  }
  let privateKey;
  try {
    privateKey = readFile(expandHome(config.ascKeyPath), "utf8");
  } catch {
    throw new Error("the App Store Connect key at ASC_KEY_PATH can't be read");
  }
  return () => buildAscToken({ privateKey, keyId: config.ascKeyId, issuerId: config.ascIssuerId });
}

async function readAppleStore(store, { config, fetchImpl, throttle, now, readFile }) {
  const getToken = ascTokenSource(config, readFile);
  // Reviews first: they need the API key, so a missing key fails fast instead of
  // after the storefront sweep.
  const reviews = await fetchAppleNewReviews({
    store,
    appId: config.appleAppId,
    getToken,
    fetchImpl,
    now,
  });
  const rating = await fetchAppleRatings({ store, appId: config.appleAppId, fetchImpl, throttle });
  return { ...rating, ...reviews };
}

async function readAndroid({ config, fetchImpl, now, readFile }) {
  if (!config.playServiceAccountPath || !config.playBucket) {
    throw new Error("PLAY_SERVICE_ACCOUNT_JSON and PLAY_EXPORT_BUCKET must both be set");
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(readFile(expandHome(config.playServiceAccountPath), "utf8"));
  } catch {
    throw new Error("the Play service account at PLAY_SERVICE_ACCOUNT_JSON can't be read");
  }
  const reviewsToken = await getAccessToken({
    serviceAccount,
    scope: SCOPE_PUBLISHER,
    fetchImpl,
    now,
  });
  const reviews = await fetchPlayNewReviews({
    pkg: config.playPackage,
    token: reviewsToken,
    fetchImpl,
    now,
  });
  const storageToken = await getAccessToken({
    serviceAccount,
    scope: SCOPE_STORAGE,
    fetchImpl,
    now,
  });
  const rating = await fetchPlayRatings({
    bucket: config.playBucket,
    pkg: config.playPackage,
    token: storageToken,
    fetchImpl,
  });
  // The exports lag the live reviews API: a new review they don't show yet means
  // there are ratings the job can't count, not 0.
  const uncounted = rating.ratingCount === 0 && reviews.newReviewCount > 0;
  return { ...rating, ...(uncounted ? { ratingCount: null } : {}), ...reviews };
}

/** The route's reading for a store (contract §3): only these five keys. */
export function toReading(store, r) {
  return {
    store,
    averageRating: r.averageRating ?? null,
    ratingCount: r.ratingCount ?? null,
    newReviewCount: r.newReviewCount,
    lowestNewReviewStar: r.newReviewCount > 0 ? r.lowestNewReviewStar : null,
  };
}

// ── Posting and email ───────────────────────────────────────────────────────

/** Strip anything secret-shaped from text that may reach a log or an email. */
function scrub(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) if (s) out = out.split(s).join("[redacted]");
  return out.slice(0, 300);
}

/** POST the readings. Resolves { ok, status, error }; never quotes the secret or the body. */
export async function postReadings({ url, secret, readings, fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ readings }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return { ok: true, status: res.status, error: null };
    const body = scrub(await res.text().catch(() => ""), [secret]);
    return { ok: false, status: res.status, error: `HTTP ${res.status} ${body}`.trim() };
  } catch (err) {
    return { ok: false, status: null, error: scrub(err?.message ?? err, [secret]) };
  }
}

export function failureEmail({ failures, posted, postedStores }) {
  const lines = [
    posted
      ? `The Mac mini's weekly store-ratings readout (ADR-0118) posted ${postedStores.join(", ")}, but not everything was read.`
      : "The Mac mini's weekly store-ratings readout (ADR-0118) didn't post anything.",
    "",
    ...failures.map((f) => `- ${f.source}: ${f.reason}`),
    "",
    "Until the next good run, the Monday email and /admin/stats keep the last readings,",
    "marked stale and listed under Needs attention once they are over 7 days 6 hours old.",
    "Check App Store Connect and the Play Console by hand in the meantime.",
    "",
    "Common causes: an expired or revoked App Store Connect key or Play service account,",
    "a wrong PLAY_EXPORT_BUCKET, or STORE_RATINGS_SECRET out of step with Vercel.",
    "Config: ~/drafto-secrets/store-ratings.env (mode 600). Rerun by hand with",
    "`node scripts/store-ratings.mjs --dry-run` to see the readings without posting.",
  ];
  return {
    subject: `Drafto: weekly store-ratings readout ${posted ? "incomplete" : "failed"}`,
    body: `${lines.join("\n")}\n`,
  };
}

// ── run ─────────────────────────────────────────────────────────────────────

/**
 * One readout. Returns { posted, dryRun, readings, failures, emailed }. A store
 * that can't be read is left out and reported; the others still post.
 */
export async function run(
  { envFile = DEFAULT_ENV_FILE, dryRun = false, to = DEFAULT_TO, zohoCli = DEFAULT_ZOHO_CLI } = {},
  {
    fetchImpl = fetch,
    now = new Date(),
    sleep = (ms) => delay(ms),
    sendEmail = defaultSendEmail,
    spawn = spawnSync,
    readFile = readFileSync,
    fs,
    log = () => {},
  } = {},
) {
  const failures = [];
  const notify = (posted, postedStores) => {
    if (dryRun) return null;
    try {
      const mail = sendEmail(failureEmail({ failures, posted, postedStores }), {
        to,
        zohoCli,
        spawn,
      });
      return Boolean(mail?.ok);
    } catch (err) {
      log(`failure email not sent (${String(err?.message ?? err).slice(0, 200)})`);
      return false;
    }
  };

  let config;
  try {
    config = readConfig(envFile, fs ? { fs } : undefined);
  } catch (err) {
    failures.push({ source: "config", reason: err.message });
    return { posted: false, dryRun, readings: [], failures, emailed: notify(false, []) };
  }
  if (!dryRun && (!config.secret || config.secret.length < 32)) {
    failures.push({ source: "config", reason: "STORE_RATINGS_SECRET is missing or too short" });
    return { posted: false, dryRun, readings: [], failures, emailed: notify(false, []) };
  }

  const secrets = [config.secret];
  const throttle = createThrottle({ sleep });
  const ctx = { config, fetchImpl, throttle, now, readFile };
  const readers = {
    ios: () => readAppleStore("ios", ctx),
    android: () => readAndroid(ctx),
    macos: () => readAppleStore("macos", ctx),
  };
  const settled = await Promise.allSettled(STORES.map((store) => readers[store]()));
  const readings = [];
  settled.forEach((outcome, i) => {
    const store = STORES[i];
    if (outcome.status === "fulfilled") {
      readings.push(toReading(store, outcome.value));
      log(`${store}: read`);
    } else {
      const reason = scrub(outcome.reason?.message ?? outcome.reason, secrets);
      failures.push({ source: store, reason });
      log(`${store}: failed (${reason})`);
    }
  });

  if (dryRun) return { posted: false, dryRun: true, readings, failures, emailed: null };
  if (readings.length === 0) {
    return { posted: false, dryRun, readings, failures, emailed: notify(false, []) };
  }
  const res = await postReadings({ url: config.url, secret: config.secret, readings, fetchImpl });
  if (!res.ok) {
    failures.push({ source: "post", reason: res.error });
    return { posted: false, dryRun, readings, failures, emailed: notify(false, []) };
  }
  const postedStores = readings.map((r) => r.store);
  const emailed = failures.length ? notify(true, postedStores) : null;
  return { posted: true, dryRun, readings, failures, emailed };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, deps } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "env-file": { type: "string" },
        config: { type: "string" },
        "dry-run": { type: "boolean" },
        to: { type: "string" },
        "zoho-cli": { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    stderr.write(
      `${err.message}\nUsage: store-ratings.mjs [--config <path> | --env-file <path>] [--dry-run] [--to <email>] [--zoho-cli <path>]\n`,
    );
    return 2;
  }
  const dryRun = Boolean(values["dry-run"]);
  const summary = await run(
    {
      envFile: values.config ?? values["env-file"] ?? DEFAULT_ENV_FILE,
      dryRun,
      to: values.to || process.env.SUPPORT_ADMIN_EMAIL || DEFAULT_TO,
      ...(values["zoho-cli"] ? { zohoCli: values["zoho-cli"] } : {}),
    },
    { log: (line) => stderr.write(`store-ratings: ${line}\n`), ...deps },
  );
  if (dryRun) {
    stdout.write(`${JSON.stringify({ readings: summary.readings }, null, 2)}\n`);
    for (const f of summary.failures) stderr.write(`store-ratings: ${f.source}: ${f.reason}\n`);
  } else {
    stdout.write(
      `${JSON.stringify({
        posted: summary.posted,
        stores: summary.readings.map((r) => r.store),
        failures: summary.failures,
        ...(summary.emailed === null ? {} : { emailed: summary.emailed }),
      })}\n`,
    );
  }
  return summary.failures.length === 0 && (summary.posted || dryRun) ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`store-ratings: ${err?.message ?? err}\n`);
      process.exit(1);
    },
  );
}
