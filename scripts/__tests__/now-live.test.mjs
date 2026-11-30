import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NOW_LIVE_PLATFORMS,
  NOW_LIVE_STORE_PLATFORMS,
  NOW_LIVE_STORE_KEY,
  NOW_LIVE_ALL_PLATFORMS,
  isNowLivePlatform,
  isNowLiveBuild,
  nowLiveFingerprint,
  nowLivePrefix,
  hasNowLive,
} from "../lib/now-live.mjs";

// The "Now live" fingerprint shared by scripts/comment-released-issues.mjs and
// scripts/lib/support-release.mjs. The beta keys (android, ios, macos) and the
// production keys (ios-store, macos-store, android-store, web) must never
// match each other: a TestFlight notice is not an App Store release, and the
// nightly support runner reads only the beta keys as "the beta shipped".

const at = (body, created_at = "2026-11-20T00:00:00Z") => ({ body, created_at });

describe("now-live platform keys", () => {
  it("keeps the beta keys unchanged", () => {
    assert.deepEqual([...NOW_LIVE_PLATFORMS], ["android", "ios", "macos"]);
  });

  it("lists the store / web keys, disjoint from the beta keys", () => {
    assert.deepEqual(
      [...NOW_LIVE_STORE_PLATFORMS],
      ["ios-store", "macos-store", "android-store", "web"],
    );
    for (const p of NOW_LIVE_STORE_PLATFORMS) assert.ok(!NOW_LIVE_PLATFORMS.includes(p));
    assert.deepEqual(
      [...NOW_LIVE_ALL_PLATFORMS],
      [...NOW_LIVE_PLATFORMS, ...NOW_LIVE_STORE_PLATFORMS],
    );
  });

  it("maps each store platform to its production key", () => {
    assert.deepEqual(
      { ...NOW_LIVE_STORE_KEY },
      { ios: "ios-store", macos: "macos-store", android: "android-store", web: "web" },
    );
    for (const key of Object.values(NOW_LIVE_STORE_KEY)) {
      assert.ok(NOW_LIVE_STORE_PLATFORMS.includes(key));
    }
  });

  it("freezes the lists", () => {
    assert.ok(Object.isFrozen(NOW_LIVE_PLATFORMS));
    assert.ok(Object.isFrozen(NOW_LIVE_STORE_PLATFORMS));
    assert.ok(Object.isFrozen(NOW_LIVE_STORE_KEY));
    assert.ok(Object.isFrozen(NOW_LIVE_ALL_PLATFORMS));
  });

  it("isNowLivePlatform accepts every key and nothing else", () => {
    for (const p of NOW_LIVE_ALL_PLATFORMS) assert.equal(isNowLivePlatform(p), true, p);
    for (const p of ["", "IOS", "ios_store", "store", "web-store", "drafto.eu", undefined, null]) {
      assert.equal(isNowLivePlatform(p), false, String(p));
    }
  });

  it("isNowLiveBuild accepts build numbers, shas and deployment ids", () => {
    for (const b of ["92", "0123456789ab", "dpl_AbC123", "1.8.0+92", "a-b"]) {
      assert.equal(isNowLiveBuild(b), true, b);
    }
  });

  it("isNowLiveBuild refuses what would break the fingerprint", () => {
    for (const b of ["", "9 2", "92-->", "1--2", "a:b", "<92>", "92\n", 92, null, undefined]) {
      assert.equal(isNowLiveBuild(b), false, String(b));
    }
  });
});

describe("now-live fingerprints", () => {
  it("formats the fingerprint and prefix", () => {
    assert.equal(nowLiveFingerprint("ios-store", "92"), "<!-- now-live:ios-store:92 -->");
    assert.equal(nowLivePrefix("web"), "<!-- now-live:web:");
  });

  it("a store fingerprint does not start with its beta key's prefix", () => {
    for (const [beta, store] of Object.entries(NOW_LIVE_STORE_KEY)) {
      if (beta === store) continue;
      assert.ok(!nowLiveFingerprint(store, "1").startsWith(nowLivePrefix(beta)), store);
      assert.ok(!nowLiveFingerprint(beta, "1").startsWith(nowLivePrefix(store)), beta);
    }
  });
});

describe("hasNowLive across beta and store keys", () => {
  it("treats every key as its own platform", () => {
    for (const posted of NOW_LIVE_ALL_PLATFORMS) {
      const comments = [
        at(`Now live in X. <!-- drafto-progress --> ${nowLiveFingerprint(posted, "7")}`),
      ];
      for (const asked of NOW_LIVE_ALL_PLATFORMS) {
        assert.equal(hasNowLive(comments, asked), asked === posted, `${posted} → ${asked}`);
      }
    }
  });

  it("a beta notice does not suppress the store notice, nor the reverse", () => {
    const beta = [at("<!-- now-live:ios:92 -->")];
    const store = [at("<!-- now-live:ios-store:92 -->")];
    assert.equal(hasNowLive(beta, "ios-store"), false);
    assert.equal(hasNowLive(store, "ios"), false);
    assert.equal(hasNowLive([...beta, ...store], "ios"), true);
    assert.equal(hasNowLive([...beta, ...store], "ios-store"), true);
  });

  it("any build of the store key counts", () => {
    assert.equal(hasNowLive([at("<!-- now-live:android-store:95 -->")], "android-store"), true);
  });

  it("scopes a store notice to the latest close", () => {
    const comments = [at("<!-- now-live:web:abc -->", "2026-10-01T00:00:00Z")];
    assert.equal(hasNowLive(comments, "web", { since: "2026-09-30T00:00:00Z" }), true);
    assert.equal(hasNowLive(comments, "web", { since: "2026-10-02T00:00:00Z" }), false);
  });

  it("counts an undated notice and reads the gh --json createdAt shape", () => {
    assert.equal(
      hasNowLive([{ body: "<!-- now-live:web:abc -->" }], "web", { since: "2026-10-02T00:00:00Z" }),
      true,
    );
    assert.equal(
      hasNowLive(
        [{ body: "<!-- now-live:web:abc -->", createdAt: "2026-10-01T00:00:00Z" }],
        "web",
        {
          since: "2026-10-02T00:00:00Z",
        },
      ),
      false,
    );
  });

  it("tolerates junk input", () => {
    assert.equal(hasNowLive(null, "web"), false);
    assert.equal(hasNowLive([null, { body: 3 }, {}], "web"), false);
  });
});
