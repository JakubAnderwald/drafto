// The weekly store-ratings readout (ADR-0118): Apple and Play sources, the
// CLI's run(), and what it posts. Every request goes to a faked fetch; keys
// are throwaway ones generated here.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildAscToken,
  createThrottle,
  fetchAppleNewReviews,
  fetchAppleRatings,
  listsMac,
  pickLookupResult,
  weightedRating,
} from "../lib/store-ratings/apple.mjs";
import {
  buildServiceAccountJwt,
  decodeExport,
  fetchPlayNewReviews,
  fetchPlayRatings,
  parseCsv,
} from "../lib/store-ratings/google.mjs";
import { APP_STORE_STOREFRONTS } from "../lib/store-ratings/storefronts.mjs";
import { main, readConfig, run } from "../store-ratings.mjs";

const NOW = new Date("2026-12-06T19:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "s".repeat(40);
const APP_ID = "6760675784";
const PKG = "eu.drafto.mobile";
const BUCKET = "pubsite_prod_rev_0123456789";
const REVIEW_TEXT = "SECRET-REVIEW-TEXT terrible app";
const REVIEWER = "Reviewer McNamey";

const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const EC_PEM = ec.privateKey.export({ type: "pkcs8", format: "pem" });
const RSA_PEM = rsa.privateKey.export({ type: "pkcs8", format: "pem" });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const decodeJwtPart = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const noSleep = async () => {};

// ── Apple ────────────────────────────────────────────────────────────────────

describe("weightedRating", () => {
  test("weights each storefront's average by its rating count", () => {
    const r = weightedRating([
      { averageUserRating: 5, userRatingCount: 3 },
      { averageUserRating: 4, userRatingCount: 1 },
      null,
    ]);
    assert.deepEqual(r, { averageRating: 4.75, ratingCount: 4 });
  });

  test("skips storefronts without the rating fields or with no ratings", () => {
    const r = weightedRating([
      {},
      { averageUserRating: 1, userRatingCount: 0 },
      { averageUserRating: 3.5, userRatingCount: 2 },
    ]);
    assert.deepEqual(r, { averageRating: 3.5, ratingCount: 2 });
  });

  test("listed but unrated → null average, count 0; not listed → both null", () => {
    assert.deepEqual(weightedRating([{}]), { averageRating: null, ratingCount: 0 });
    assert.deepEqual(weightedRating([null, null]), { averageRating: null, ratingCount: null });
  });
});

describe("fetchAppleRatings", () => {
  test("reads the iOS result per storefront at ≤ 20 calls a minute", async () => {
    const urls = [];
    const sleeps = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      const country = new URL(url).searchParams.get("country");
      const results =
        country === "us"
          ? [
              {
                kind: "software",
                trackId: Number(APP_ID),
                averageUserRating: 4,
                userRatingCount: 10,
              },
              {
                kind: "mac-software",
                trackId: Number(APP_ID),
                averageUserRating: 1,
                userRatingCount: 99,
              },
            ]
          : country === "pl"
            ? [
                {
                  kind: "software",
                  trackId: Number(APP_ID),
                  averageUserRating: 5,
                  userRatingCount: 30,
                },
              ]
            : [{ kind: "software", trackId: Number(APP_ID) }];
      return json({ resultCount: results.length, results });
    };
    const throttle = createThrottle({ sleep: async (ms) => sleeps.push(ms) });
    const r = await fetchAppleRatings({
      store: "ios",
      appId: APP_ID,
      storefronts: ["us", "pl", "de"],
      fetchImpl,
      throttle,
    });
    assert.deepEqual(r, { averageRating: 4.75, ratingCount: 40 });
    assert.equal(urls.length, 3);
    assert.ok(urls.every((u) => new URL(u).searchParams.get("entity") === "software"));
    assert.deepEqual(sleeps, [3000, 3000]);
  });

  test("Mac figures come from macSoftware, null when there is no Mac result", async () => {
    const fetchImpl = async () =>
      json({
        results: [
          {
            kind: "software",
            trackId: Number(APP_ID),
            supportedDevices: ["iPhone15-iPhone15", "iPadPro11M4-iPadPro11M4"],
            averageUserRating: 4,
            userRatingCount: 2,
          },
        ],
      });
    const r = await fetchAppleRatings({
      store: "macos",
      appId: APP_ID,
      storefronts: ["us"],
      fetchImpl,
      throttle: createThrottle({ sleep: noSleep }),
    });
    assert.deepEqual(r, { averageRating: null, ratingCount: null });
  });

  test("Mac takes the shared record's software result when it lists a Mac", async () => {
    const urls = [];
    const shared = {
      kind: "software",
      trackId: Number(APP_ID),
      supportedDevices: ["iPhone15-iPhone15", "MacDesktop-MacDesktop"],
    };
    const fetchImpl = async (url) => {
      urls.push(url);
      const country = new URL(url).searchParams.get("country");
      // us: listed but unrated; pl: rated.
      return json({
        results: [
          country === "pl" ? { ...shared, averageUserRating: 4.5, userRatingCount: 6 } : shared,
        ],
      });
    };
    const r = await fetchAppleRatings({
      store: "macos",
      appId: APP_ID,
      storefronts: ["us", "pl"],
      fetchImpl,
      throttle: createThrottle({ sleep: noSleep }),
    });
    assert.deepEqual(r, { averageRating: 4.5, ratingCount: 6 });
    assert.ok(urls.every((u) => new URL(u).searchParams.get("entity") === "macSoftware"));

    const unrated = await fetchAppleRatings({
      store: "macos",
      appId: APP_ID,
      storefronts: ["us"],
      fetchImpl,
      throttle: createThrottle({ sleep: noSleep }),
    });
    assert.deepEqual(unrated, { averageRating: null, ratingCount: 0 });
  });

  test("pickLookupResult prefers mac-software, and iOS never takes a Mac result", () => {
    const shared = {
      kind: "software",
      trackId: Number(APP_ID),
      supportedDevices: ["MacDesktop-MacDesktop"],
      userRatingCount: 1,
    };
    const mac = { kind: "mac-software", trackId: Number(APP_ID), userRatingCount: 2 };
    const other = { kind: "mac-software", trackId: 1, userRatingCount: 3 };
    assert.equal(pickLookupResult([shared, mac], "macos", APP_ID), mac);
    assert.equal(pickLookupResult([other, shared], "macos", APP_ID), shared);
    assert.equal(pickLookupResult([mac], "ios", APP_ID), undefined);
    assert.equal(pickLookupResult([shared], "ios", APP_ID), shared);
    assert.equal(pickLookupResult(undefined, "macos", APP_ID), undefined);
    assert.equal(listsMac({ supportedDevices: "MacDesktop" }), false);
  });

  test("covers ~175 storefronts", () => {
    assert.ok(APP_STORE_STOREFRONTS.length >= 170);
    assert.ok(APP_STORE_STOREFRONTS.every((c) => /^[a-z]{2}$/.test(c)));
    assert.equal(new Set(APP_STORE_STOREFRONTS).size, APP_STORE_STOREFRONTS.length);
  });
});

describe("buildAscToken", () => {
  test("ES256 header, appstoreconnect-v1 audience, ≤ 20 minutes, verifiable", () => {
    const token = buildAscToken({
      privateKey: EC_PEM,
      keyId: "KEY123",
      issuerId: "issuer-uuid",
      issuedAt: 1_000_000,
    });
    const [h, c, s] = token.split(".");
    assert.deepEqual(decodeJwtPart(h), { alg: "ES256", kid: "KEY123", typ: "JWT" });
    const claims = decodeJwtPart(c);
    assert.equal(claims.aud, "appstoreconnect-v1");
    assert.equal(claims.iss, "issuer-uuid");
    assert.ok(claims.exp - claims.iat <= 20 * 60);
    const ok = crypto.verify(
      "sha256",
      Buffer.from(`${h}.${c}`),
      { key: ec.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s, "base64url"),
    );
    assert.ok(ok);
    assert.throws(() =>
      buildAscToken({ privateKey: EC_PEM, keyId: "K", issuerId: "I", lifetimeSeconds: 1201 }),
    );
  });
});

function ascFetch({ calls = [] } = {}) {
  const review = (id, rating, daysAgo) => ({
    type: "customerReviews",
    id,
    attributes: { rating, createdDate: new Date(NOW.getTime() - daysAgo * DAY).toISOString() },
  });
  return async (url, init) => {
    calls.push(url);
    assert.match(init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const u = new URL(url);
    if (u.pathname.endsWith("/appStoreVersions")) {
      if (u.searchParams.get("cursor") === "2") return json({ data: [{ id: "v2" }], links: {} });
      return json({
        data: [{ id: "v1" }],
        links: { next: `${u.origin}${u.pathname}?cursor=2` },
      });
    }
    if (u.pathname === "/v1/appStoreVersions/v1/customerReviews") {
      if (u.searchParams.get("cursor") === "2") {
        return json({
          data: [review("r3", 2, 6.9), review("r4", 1, 8)],
          links: { next: `${url}x` },
        });
      }
      return json({
        data: [review("r1", 5, 1), review("r2", 4, 2)],
        links: { next: `${u.origin}${u.pathname}?cursor=2` },
      });
    }
    if (u.pathname === "/v1/appStoreVersions/v2/customerReviews") {
      // The same review listed under two versions counts once.
      return json({ data: [review("r1", 5, 1), review("r5", 3, 10)], links: {} });
    }
    throw new Error(`unexpected ${url}`);
  };
}

describe("fetchAppleNewReviews", () => {
  test("follows links.next, stops at the 7-day cutoff, dedupes by id", async () => {
    const calls = [];
    const r = await fetchAppleNewReviews({
      store: "ios",
      appId: APP_ID,
      getToken: () => "a.b.c",
      fetchImpl: ascFetch({ calls }),
      now: NOW,
    });
    assert.deepEqual(r, { newReviewCount: 3, lowestNewReviewStar: 2 });
    const first = new URL(calls[0]);
    assert.equal(first.searchParams.get("filter[platform]"), "IOS");
    // The page past the cutoff is never requested.
    assert.ok(!calls.some((c) => c.endsWith("x")));
    const reviewsUrl = calls.find((c) => c.includes("customerReviews"));
    assert.equal(
      new URL(reviewsUrl).searchParams.get("fields[customerReviews]"),
      "rating,createdDate",
    );
  });
});

// ── Google ───────────────────────────────────────────────────────────────────

describe("buildServiceAccountJwt", () => {
  test("RS256 assertion for the token endpoint with the scope, verifiable", () => {
    const jwt = buildServiceAccountJwt({
      clientEmail: "sa@example.iam.gserviceaccount.com",
      privateKey: RSA_PEM,
      privateKeyId: "kid1",
      scope: "https://www.googleapis.com/auth/androidpublisher",
      issuedAt: 1_000_000,
    });
    const [h, c, s] = jwt.split(".");
    assert.deepEqual(decodeJwtPart(h), { alg: "RS256", typ: "JWT", kid: "kid1" });
    assert.deepEqual(decodeJwtPart(c), {
      iss: "sa@example.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_000_000,
      exp: 1_003_600,
    });
    assert.ok(
      crypto.verify("sha256", Buffer.from(`${h}.${c}`), rsa.publicKey, Buffer.from(s, "base64url")),
    );
  });
});

describe("Play exports", () => {
  test("decodes UTF-16LE with BOM and parses quoted CSV", () => {
    const text =
      'Date,Package Name,"Total Average Rating"\r\n2026-12-01,eu.drafto.mobile,4.5\r\n"2026-12-02","a,b","4.6"\r\n';
    const rows = parseCsv(decodeExport(utf16(text)));
    assert.deepEqual(rows, [
      { Date: "2026-12-01", "Package Name": "eu.drafto.mobile", "Total Average Rating": "4.5" },
      { Date: "2026-12-02", "Package Name": "a,b", "Total Average Rating": "4.6" },
    ]);
    assert.deepEqual(parseCsv(decodeExport(Buffer.from("a,b\n1,2\n"))), [{ a: "1", b: "2" }]);
  });
});

function playFetch({
  failReviews = false,
  overview = true,
  reviewExports = true,
  failExports = false,
  newestOverview = "2026-12-01,eu.drafto.mobile,5,4.40\n2026-12-03,eu.drafto.mobile,NA,4.52\n",
  overviewHeader = "Date,Package Name,Daily Average Rating,Total Average Rating",
} = {}) {
  const now = NOW.getTime() / 1000;
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.href === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(init.body).get("assertion");
      const scope = decodeJwtPart(assertion.split(".")[1]).scope;
      return json({ access_token: scope.endsWith("androidpublisher") ? "tok-pub" : "tok-gcs" });
    }
    if (u.hostname === "androidpublisher.googleapis.com") {
      assert.equal(init.headers.Authorization, "Bearer tok-pub");
      assert.ok(!init.method || init.method === "GET");
      if (failReviews) return json({ error: { message: REVIEW_TEXT } }, 500);
      const rv = (id, star, daysAgo) => ({
        reviewId: id,
        authorName: REVIEWER,
        comments: [
          {
            userComment: {
              text: REVIEW_TEXT,
              starRating: star,
              lastModified: { seconds: String(Math.floor(now - daysAgo * 86400)) },
            },
          },
        ],
      });
      if (u.searchParams.get("token") === "p2") return json({ reviews: [rv("g3", 1, 9)] });
      return json({
        reviews: [rv("g1", 4, 1), rv("g2", 2, 3)],
        tokenPagination: { nextPageToken: "p2" },
      });
    }
    if (u.hostname === "storage.googleapis.com") {
      assert.equal(init.headers.Authorization, "Bearer tok-gcs");
      if (u.searchParams.get("alt") === "media") {
        const name = decodeURIComponent(u.pathname.split("/o/")[1]);
        if (name.endsWith("202612_overview.csv")) {
          return new Response(utf16(`${overviewHeader}\n${newestOverview}`));
        }
        if (name.endsWith("202611_overview.csv")) {
          return new Response(utf16(`${overviewHeader}\n2026-11-30,eu.drafto.mobile,5,4.30\n`));
        }
        if (name.startsWith("reviews/")) {
          const link = name.includes("202611") ? "https://play/r1" : "https://play/r2";
          return new Response(
            utf16(
              "Package Name,Star Rating,Review Text,Review Link\n" +
                `eu.drafto.mobile,5,"${REVIEW_TEXT}",${link}\n` +
                "eu.drafto.mobile,4,,\n" +
                `eu.drafto.mobile,5,"${REVIEW_TEXT}",https://play/r1\n`,
            ),
          );
        }
        throw new Error(`unexpected download ${name}`);
      }
      const prefix = u.searchParams.get("prefix");
      if (prefix === "stats/ratings/") {
        return json({
          items: overview
            ? [
                { name: `stats/ratings/ratings_${PKG}_202611_overview.csv` },
                { name: `stats/ratings/ratings_${PKG}_202612_overview.csv` },
                { name: `stats/ratings/ratings_${PKG}_202612_country.csv` },
              ]
            : [],
        });
      }
      if (prefix === `reviews/reviews_${PKG}_`) {
        if (failExports) return json({ error: { message: "denied" } }, 403);
        if (!reviewExports) return json({});
        return json({
          items: [
            { name: `reviews/reviews_${PKG}_202611.csv` },
            { name: `reviews/reviews_${PKG}_202612.csv` },
          ],
        });
      }
    }
    throw new Error(`unexpected ${url}`);
  };
}

describe("Play sources", () => {
  test("new reviews: paginates and applies the 7-day cutoff", async () => {
    const r = await fetchPlayNewReviews({
      pkg: PKG,
      token: "tok-pub",
      fetchImpl: playFetch(),
      now: NOW,
    });
    assert.deepEqual(r, { newReviewCount: 2, lowestNewReviewStar: 2 });
  });

  test("average from the newest overview row; count from review exports", async () => {
    const r = await fetchPlayRatings({
      bucket: BUCKET,
      pkg: PKG,
      token: "tok-gcs",
      fetchImpl: playFetch(),
    });
    // r1 (deduped across months), r2, and one unlinked row per file.
    assert.deepEqual(r, { averageRating: 4.52, ratingCount: 4 });
  });

  test("no overview export means no ratings yet", async () => {
    const r = await fetchPlayRatings({
      bucket: BUCKET,
      pkg: PKG,
      token: "tok-gcs",
      fetchImpl: playFetch({ overview: false }),
    });
    assert.equal(r.averageRating, null);
  });

  test("no review export and no average means 0 ratings", async () => {
    const r = await fetchPlayRatings({
      bucket: BUCKET,
      pkg: PKG,
      token: "tok-gcs",
      fetchImpl: playFetch({ overview: false, reviewExports: false }),
    });
    assert.deepEqual(r, { averageRating: null, ratingCount: 0 });
  });

  test("an average without a review export leaves the count unknown", async () => {
    const r = await fetchPlayRatings({
      bucket: BUCKET,
      pkg: PKG,
      token: "tok-gcs",
      fetchImpl: playFetch({ reviewExports: false }),
    });
    assert.deepEqual(r, { averageRating: 4.52, ratingCount: null });
  });

  test("a newest overview with no rated row falls back to the month before", async () => {
    for (const newestOverview of ["", "2026-12-01,eu.drafto.mobile,NA,NA\n"]) {
      const r = await fetchPlayRatings({
        bucket: BUCKET,
        pkg: PKG,
        token: "tok-gcs",
        fetchImpl: playFetch({ reviewExports: false, newestOverview }),
      });
      assert.deepEqual(r, { averageRating: 4.3, ratingCount: null });
    }
  });

  test("an overview without its average column is an error, not an unrated app", async () => {
    await assert.rejects(
      fetchPlayRatings({
        bucket: BUCKET,
        pkg: PKG,
        token: "tok-gcs",
        fetchImpl: playFetch({ overviewHeader: "Date,Package Name,Daily Average Rating,Renamed" }),
      }),
      /no Total Average Rating column/,
    );
  });

  test("an export listing that fails is an error, never 0 ratings", async () => {
    await assert.rejects(
      fetchPlayRatings({
        bucket: BUCKET,
        pkg: PKG,
        token: "tok-gcs",
        fetchImpl: playFetch({ overview: false, failExports: true }),
      }),
      /Play export listing: HTTP 403/,
    );
  });
});

// ── run() ────────────────────────────────────────────────────────────────────

function setup({ mode = 0o600, extra = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "store-ratings-"));
  const keyPath = join(dir, "AuthKey.p8");
  const saPath = join(dir, "sa.json");
  writeFileSync(keyPath, EC_PEM);
  writeFileSync(
    saPath,
    JSON.stringify({ client_email: "sa@example.com", private_key: RSA_PEM, private_key_id: "k" }),
  );
  const envFile = join(dir, "store-ratings.env");
  writeFileSync(
    envFile,
    [
      `STORE_RATINGS_SECRET=${SECRET}`,
      "STORE_RATINGS_URL=https://example.test/api/cron/store-ratings",
      "ASC_KEY_ID=KEY123",
      "ASC_ISSUER_ID=issuer",
      `ASC_KEY_PATH=${keyPath}`,
      `PLAY_SERVICE_ACCOUNT_JSON=${saPath}`,
      `PLAY_EXPORT_BUCKET=${BUCKET}`,
      extra,
    ].join("\n"),
  );
  chmodSync(envFile, mode);
  return { dir, envFile, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fullFetch({ failReviews = false, posts = [], play: playOptions = {} } = {}) {
  const apple = ascFetch();
  const play = playFetch({ failReviews, ...playOptions });
  return async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "example.test") {
      posts.push({ url, init });
      return json({ inserted: 1 }, 201);
    }
    if (u.hostname === "itunes.apple.com") {
      const entity = u.searchParams.get("entity");
      return json({
        results: [
          {
            kind: entity === "software" ? "software" : "mac-software",
            trackId: Number(APP_ID),
            averageUserRating: entity === "software" ? 4.5 : 5,
            userRatingCount: 2,
          },
        ],
      });
    }
    if (u.hostname === "api.appstoreconnect.apple.com") return apple(url, init);
    return play(url, init);
  };
}

describe("run", () => {
  test("posts all three stores with only numbers, no review text", async () => {
    const env = setup();
    const posts = [];
    const emails = [];
    try {
      const r = await run(
        { envFile: env.envFile },
        {
          fetchImpl: fullFetch({ posts }),
          now: NOW,
          sleep: noSleep,
          sendEmail: (m) => (emails.push(m), { ok: true }),
        },
      );
      assert.equal(r.posted, true);
      assert.deepEqual(r.failures, []);
      assert.equal(emails.length, 0);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].init.headers.Authorization, `Bearer ${SECRET}`);
      const body = posts[0].init.body;
      assert.ok(!body.includes("SECRET-REVIEW-TEXT"));
      assert.ok(!body.includes(REVIEWER));
      const { readings } = JSON.parse(body);
      assert.deepEqual(
        readings.map((x) => x.store),
        ["ios", "android", "macos"],
      );
      for (const reading of readings) {
        assert.deepEqual(Object.keys(reading).sort(), [
          "averageRating",
          "lowestNewReviewStar",
          "newReviewCount",
          "ratingCount",
          "store",
        ]);
      }
      const android = readings.find((x) => x.store === "android");
      assert.deepEqual(android, {
        store: "android",
        averageRating: 4.52,
        ratingCount: 4,
        newReviewCount: 2,
        lowestNewReviewStar: 2,
      });
    } finally {
      env.cleanup();
    }
  });

  test("a new Android review the exports don't show yet leaves the count unknown", async () => {
    const env = setup();
    const posts = [];
    try {
      await run(
        { envFile: env.envFile },
        {
          fetchImpl: fullFetch({ posts, play: { overview: false, reviewExports: false } }),
          now: NOW,
          sleep: noSleep,
          sendEmail: () => ({ ok: true }),
        },
      );
      const { readings } = JSON.parse(posts[0].init.body);
      assert.deepEqual(
        readings.find((x) => x.store === "android"),
        {
          store: "android",
          averageRating: null,
          ratingCount: null,
          newReviewCount: 2,
          lowestNewReviewStar: 2,
        },
      );
    } finally {
      env.cleanup();
    }
  });

  test("a failed source still posts the other stores and sends one email", async () => {
    const env = setup();
    const posts = [];
    const emails = [];
    try {
      const r = await run(
        { envFile: env.envFile, to: "ops@example.com" },
        {
          fetchImpl: fullFetch({ failReviews: true, posts }),
          now: NOW,
          sleep: noSleep,
          sendEmail: (m, opts) => (emails.push({ m, opts }), { ok: true }),
        },
      );
      assert.equal(r.posted, true);
      assert.deepEqual(
        r.failures.map((f) => f.source),
        ["android"],
      );
      assert.deepEqual(
        JSON.parse(posts[0].init.body).readings.map((x) => x.store),
        ["ios", "macos"],
      );
      assert.equal(emails.length, 1);
      assert.equal(emails[0].opts.to, "ops@example.com");
      assert.match(emails[0].m.body, /android: Play reviews: HTTP 500/);
      // The error body (which could quote a review) never reaches the email.
      assert.ok(!emails[0].m.body.includes("SECRET-REVIEW-TEXT"));
      assert.ok(!emails[0].m.body.includes(SECRET));
    } finally {
      env.cleanup();
    }
  });

  test("--dry-run prints the readings, posts nothing and sends no email", async () => {
    const env = setup();
    const posts = [];
    let emailed = 0;
    let out = "";
    try {
      const code = await main(["--dry-run", "--config", env.envFile], {
        stdout: { write: (s) => (out += s) },
        stderr: { write: () => {} },
        deps: {
          fetchImpl: fullFetch({ failReviews: true, posts }),
          now: NOW,
          sleep: noSleep,
          sendEmail: () => (emailed++, { ok: true }),
        },
      });
      assert.equal(posts.length, 0);
      assert.equal(emailed, 0);
      // A source failed, so even a dry run exits non-zero.
      assert.equal(code, 1);
      assert.deepEqual(
        JSON.parse(out).readings.map((x) => x.store),
        ["ios", "macos"],
      );
    } finally {
      env.cleanup();
    }
  });

  test("refuses an env file that isn't mode 600", async () => {
    const env = setup({ mode: 0o644 });
    const posts = [];
    const emails = [];
    try {
      assert.throws(() => readConfig(env.envFile), /must be mode 600/);
      const code = await main(["--env-file", env.envFile], {
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        deps: {
          fetchImpl: fullFetch({ posts }),
          now: NOW,
          sleep: noSleep,
          sendEmail: (m) => (emails.push(m), { ok: true }),
        },
      });
      assert.equal(code, 1);
      assert.equal(posts.length, 0);
      assert.equal(emails.length, 1);
      assert.match(emails[0].body, /must be mode 600/);
    } finally {
      env.cleanup();
    }
  });
});
