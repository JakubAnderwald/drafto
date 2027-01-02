import { describe, it, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
import {
  normalizeBuilds,
  parseArgs,
  selectTestFlightBuild,
  ascFetch,
} from "../../apps/mobile/scripts/post-release-notes.mjs";

// Newest-builds fixture (the no-build-number query, which now pages client-side
// rather than asking ASC to sort): macOS (desktop) and iOS
// builds coexist under ONE shared App Store Connect app (eu.drafto.mobile). This
// is the exact shape the bug hinged on — a macOS build sorted newest while an iOS
// build was the one actually being released.
const sharedAppBuilds = {
  data: [
    {
      id: "build-mac-47",
      attributes: {
        version: "47",
        uploadedDate: "2026-07-14T14:09:33-07:00",
        computedMinMacOsVersion: "12.0",
      },
      relationships: { preReleaseVersion: { data: { id: "pr-mac" } } },
    },
    {
      id: "build-ios-29",
      attributes: { version: "29", uploadedDate: "2026-07-15T09:41:44-07:00" },
      relationships: { preReleaseVersion: { data: { id: "pr-ios" } } },
    },
    {
      id: "build-ios-28",
      attributes: { version: "28", uploadedDate: "2026-06-30T10:00:00-07:00" },
      relationships: { preReleaseVersion: { data: { id: "pr-ios" } } },
    },
  ],
  included: [
    { type: "preReleaseVersions", id: "pr-mac", attributes: { platform: "MAC_OS" } },
    { type: "preReleaseVersions", id: "pr-ios", attributes: { platform: "IOS" } },
  ],
};

// `filter[version]=29` fixture — mirrors the LIVE ASC response: build number 29
// exists on BOTH platforms (macOS passed through 29 months ago), so an exact
// build-number filter returns two builds and platform must disambiguate.
const buildNumber29 = {
  data: [
    {
      id: "build-ios-29",
      attributes: { version: "29", uploadedDate: "2026-07-15T09:41:44-07:00" },
      relationships: { preReleaseVersion: { data: { id: "pr-ios" } } },
    },
    {
      id: "build-mac-29-old",
      attributes: {
        version: "29",
        uploadedDate: "2026-06-22T13:42:57-07:00",
        computedMinMacOsVersion: "12.0",
      },
      relationships: { preReleaseVersion: { data: { id: "pr-mac" } } },
    },
  ],
  included: [
    { type: "preReleaseVersions", id: "pr-ios", attributes: { platform: "IOS" } },
    { type: "preReleaseVersions", id: "pr-mac", attributes: { platform: "MAC_OS" } },
  ],
};

describe("parseArgs", () => {
  it("parses a full invocation", () => {
    assert.deepEqual(parseArgs(["--platform", "ios", "--notes", "Fixed things", "--build", "29"]), {
      platform: "ios",
      notes: "Fixed things",
      build: "29",
      track: "",
    });
  });

  it("does not consume the next flag as a value", () => {
    // `--notes --build 29` must NOT treat "--build" as the notes text.
    const parsed = parseArgs(["--platform", "ios", "--notes", "--build", "29"]);
    assert.equal(parsed.notes, "");
    assert.equal(parsed.build, "29");
  });

  it("defaults platform to all and leaves notes/build empty when absent", () => {
    assert.deepEqual(parseArgs([]), { platform: "all", notes: "", build: "", track: "" });
  });

  it("treats a trailing flag with no value as empty", () => {
    assert.equal(parseArgs(["--notes"]).notes, "");
  });
});

describe("normalizeBuilds", () => {
  it("reads platform from the preReleaseVersion include", () => {
    const builds = normalizeBuilds(sharedAppBuilds);
    assert.deepEqual(builds, [
      {
        id: "build-mac-47",
        version: "47",
        uploadedDate: "2026-07-14T14:09:33-07:00",
        platform: "MAC_OS",
      },
      {
        id: "build-ios-29",
        version: "29",
        uploadedDate: "2026-07-15T09:41:44-07:00",
        platform: "IOS",
      },
      {
        id: "build-ios-28",
        version: "28",
        uploadedDate: "2026-06-30T10:00:00-07:00",
        platform: "IOS",
      },
    ]);
  });

  it("falls back to macOS-only build fields when the include linkage is absent", () => {
    const builds = normalizeBuilds({
      data: [
        {
          id: "m",
          attributes: { version: "50", lsMinimumSystemVersion: "12.0" },
          relationships: {},
        },
        { id: "i", attributes: { version: "51" }, relationships: {} },
      ],
      included: [],
    });
    assert.equal(builds.find((b) => b.id === "m").platform, "MAC_OS");
    assert.equal(builds.find((b) => b.id === "i").platform, "IOS");
  });

  it("tolerates a missing data/included array", () => {
    assert.deepEqual(normalizeBuilds({}), []);
  });
});

describe("selectTestFlightBuild", () => {
  it("regression: targets the iOS build by number, never the newer macOS build", () => {
    // Before the fix, the script took the newest uploaded build (macOS 47) and
    // wrote the iOS notes onto it, leaving the iOS build with none.
    const target = selectTestFlightBuild(normalizeBuilds(sharedAppBuilds), { buildNumber: "29" });
    assert.equal(target.id, "build-ios-29");
    assert.equal(target.platform, "IOS");
    assert.equal(target.version, "29");
  });

  it("picks the iOS build when the same build number exists on macOS (live-data shape)", () => {
    // filter[version]=29 returns iOS 29 AND an old macOS 29; must pick iOS.
    const target = selectTestFlightBuild(normalizeBuilds(buildNumber29), { buildNumber: "29" });
    assert.equal(target.id, "build-ios-29");
    assert.equal(target.platform, "IOS");
  });

  it("accepts a numeric build number", () => {
    assert.equal(
      selectTestFlightBuild(normalizeBuilds(sharedAppBuilds), { buildNumber: 28 }).id,
      "build-ios-28",
    );
  });

  it("never crosses to a macOS build even when its number matches", () => {
    // "47" is a macOS build number; there is no iOS 47 → no target (safe skip),
    // rather than silently writing to the macOS build.
    assert.equal(
      selectTestFlightBuild(normalizeBuilds(sharedAppBuilds), { buildNumber: "47" }),
      null,
    );
  });

  it("breaks ties on a reused iOS build number by newest upload", () => {
    const dupes = [
      {
        id: "ios-29-old",
        version: "29",
        platform: "IOS",
        uploadedDate: "2026-05-01T00:00:00-07:00",
      },
      {
        id: "ios-29-new",
        version: "29",
        platform: "IOS",
        uploadedDate: "2026-07-15T09:41:44-07:00",
      },
    ];
    assert.equal(selectTestFlightBuild(dupes, { buildNumber: "29" }).id, "ios-29-new");
  });

  it("falls back to the newest iOS build when no number is given", () => {
    // Newest overall is macOS 47; newest IOS is 29 (uploaded after 28).
    assert.equal(selectTestFlightBuild(normalizeBuilds(sharedAppBuilds), {}).id, "build-ios-29");
  });

  it("returns null when there are no iOS builds", () => {
    const macOnly = normalizeBuilds({
      data: [
        {
          id: "build-mac-47",
          attributes: { version: "47", computedMinMacOsVersion: "12.0" },
          relationships: { preReleaseVersion: { data: { id: "pr-mac" } } },
        },
      ],
      included: [{ type: "preReleaseVersions", id: "pr-mac", attributes: { platform: "MAC_OS" } }],
    });
    assert.equal(selectTestFlightBuild(macOnly, { buildNumber: "29" }), null);
  });
});

// --- transient-failure retries ---------------------------------------------
//
// iOS build 32 shipped to a tester with an EMPTY "What to Test". The cause was
// not the "build not indexed yet" poll (which retries a good response lacking
// the build) but a thrown network error, which escaped that loop entirely:
//   [17:54:16] TestFlight error: fetch failed
//   [17:54:28] Release notes posting failed (non-fatal)
// Fastlane rescues that as non-fatal, so nothing failed and the notes were
// simply never written. One dropped socket must not cost a release its notes.

describe("ascFetch (transient-failure retries)", () => {
  const realFetch = globalThis.fetch;
  const realBackoff = process.env.DRAFTO_ASC_RETRY_BASE_MS;
  // Shorten the backoff here rather than relying on the runner's environment,
  // so `node --test` alone exercises the same paths without a ~14s sleep.
  process.env.DRAFTO_ASC_RETRY_BASE_MS = "1";
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  after(() => {
    if (realBackoff === undefined) delete process.env.DRAFTO_ASC_RETRY_BASE_MS;
    else process.env.DRAFTO_ASC_RETRY_BASE_MS = realBackoff;
  });

  const ok = (status = 200) => ({ status, ok: status < 400 });

  it("retries a thrown network error and succeeds — the build-32 failure", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return ok();
    };
    const res = await ascFetch("https://example.test/builds");
    assert.equal(res.status, 200);
    assert.equal(calls, 2, "must retry after a network error, not give up");
  });

  it("retries 5xx / 429 / 408 but NOT a 4xx the caller must see", async () => {
    for (const [status, expectedCalls] of [
      [500, 2],
      [503, 2],
      [429, 2],
      [408, 2],
      [401, 1],
      [404, 1],
      [409, 1],
    ]) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return calls === 1 ? ok(status) : ok(200);
      };
      const res = await ascFetch("https://example.test/builds");
      assert.equal(
        calls,
        expectedCalls,
        `status ${status}: expected ${expectedCalls} call(s), got ${calls}`,
      );
      if (expectedCalls === 1) assert.equal(res.status, status, "a 4xx must reach the caller");
    }
  });

  it("gives up after the attempt cap and rethrows, rather than hanging forever", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new TypeError("fetch failed");
    };
    await assert.rejects(() => ascFetch("https://example.test/builds"), /fetch failed/);
    assert.equal(calls, 4, "a sustained outage must still terminate");
  });

  it("passes caller options through (headers/method must survive the retry wrapper)", async () => {
    let seen = null;
    globalThis.fetch = async (_url, opts) => {
      seen = opts;
      return ok();
    };
    await ascFetch("https://example.test/x", { method: "PATCH", headers: { A: "b" } });
    assert.equal(seen.method, "PATCH");
    assert.deepEqual(seen.headers, { A: "b" });
    assert.ok(seen.signal, "the per-request timeout must still be applied");
  });
});

describe("mobile/desktop mirror invariant", () => {
  // These two copies had silently diverged: desktop's had no timeout and no
  // retry at all, and its release-notes generator kept a `--grep` classifier
  // that mobile's fix never reached. CLAUDE.md requires the platforms stay in
  // sync; assert the properties rather than trusting a future edit to remember.
  const read = (p) => readFileSync(resolve(HERE, "..", "..", p), "utf8");

  for (const p of [
    "apps/mobile/scripts/post-release-notes.mjs",
    "apps/desktop/scripts/post-release-notes.mjs",
  ]) {
    it(`${p} bounds and retries its App Store Connect requests`, () => {
      const src = read(p);
      assert.match(src, /AbortSignal\.timeout\(ASC_REQUEST_TIMEOUT_MS\)/, "no per-request timeout");
      assert.match(src, /ASC_RETRY_ATTEMPTS/, "no retry cap");
      // Scoped to App Store Connect. The Google Play calls in the mobile copy
      // deliberately use raw fetch: they form an edit/commit transaction, where
      // a blind retry could re-run a step against an already-invalidated edit.
      for (const asc of [
        /await fetch\([^\n]*betaBuildLocalizations/,
        /await fetch\([^\n]*\/builds\?/,
      ]) {
        assert.ok(!asc.test(src), `an ASC request bypasses the retry wrapper: ${asc}`);
      }
      assert.ok(src.includes("await ascFetch("), "ASC requests must go through ascFetch");
    });

    it(`${p} never sends a 'sort' param to App Store Connect`, () => {
      // ASC rejects it outright on List Builds:
      //   400 PARAMETER_ERROR.ILLEGAL "The parameter 'sort' can not be used with
      //   this request"
      // Fastlane rescues the resulting failure as non-fatal, so the only symptom
      // was a shipped build with an empty "What to Test". Build selection is
      // client-side (selectTestFlightBuild / selectMacBuild already order by
      // uploadedDate), so no server-side sort is needed.
      const src = read(p);
      assert.ok(!/[?&]sort=/.test(src), "an App Store Connect URL still carries a sort param");
    });
  }

  for (const p of ["apps/mobile/fastlane/Fastfile", "apps/desktop/fastlane/Fastfile"]) {
    it(`${p} never tags a pre-merge build`, () => {
      const src = read(p);
      // A pre-merge lane builds the PR head. Tagging it publishes a release tag
      // on an unmerged commit that a rebase can orphan, and starts the next real
      // release's range on an abandoned branch. Both happened: desktop@0.3.2+49
      // and +50 were pushed to origin for #463's test builds.
      const tagIdx = src.indexOf('sh("git", "tag"');
      assert.ok(tagIdx !== -1, "expected a release-tagging step");
      const guardIdx = src.indexOf('ENV["DRAFTO_INTEST_ISSUE"].to_s.empty?');
      assert.ok(guardIdx !== -1, "no pre-merge guard on the tagging step");
      assert.ok(guardIdx < tagIdx, "the guard must be evaluated BEFORE the tag is created");
    });
  }

  for (const p of [
    "apps/mobile/scripts/generate-release-notes.sh",
    "apps/desktop/scripts/generate-release-notes.sh",
  ]) {
    it(`${p} classifies from the subject, never via --grep`, () => {
      const src = read(p);
      assert.ok(
        !/--grep="\^(feat|fix)"/.test(src),
        "--grep matches the whole message; a body line starting with 'fix' miscategorises the commit",
      );
      assert.match(src, /sed -nE 's\/\^feat/, "feat must be filtered+stripped in one pass");
      assert.match(src, /sed -nE 's\/\^fix/, "fix must be filtered+stripped in one pass");
    });
  }
});

describe("mobile Fastfile Android JDK selection", () => {
  it("picks a Gradle-compatible JDK before the Android lane runs Gradle", () => {
    // Gradle 9.0.0 can't run on JDK 26; a Homebrew cask upgrade made it the
    // host's only system JDK and every mobile beta died in Gradle (2026-09-12).
    const src = readFileSync(resolve(HERE, "..", "..", "apps/mobile/fastlane/Fastfile"), "utf8");
    assert.match(src, /^GRADLE_MAX_JDK = \d+$/m, "no upper JDK bound for Gradle");
    assert.match(src, /^def use_gradle_compatible_jdk$/m, "JDK selection helper missing");

    const androidIdx = src.indexOf("platform :android do");
    const iosIdx = src.indexOf("platform :ios do");
    assert.ok(
      androidIdx !== -1 && iosIdx > androidIdx,
      "expected android then ios platform blocks",
    );
    const lane = src.slice(src.indexOf("private_lane :build_and_submit", androidIdx), iosIdx);
    const callIdx = lane.search(/^\s*use_gradle_compatible_jdk$/m);
    const gradleIdx = lane.search(/^\s*gradle\(/m);
    assert.ok(callIdx !== -1, "the Android lane never selects a JDK");
    assert.ok(gradleIdx !== -1, "expected a gradle( step in the Android lane");
    assert.ok(callIdx < gradleIdx, "the JDK must be selected BEFORE Gradle runs");
  });
});

describe("desktop post-release-notes build selection", () => {
  // Live shape that broke it: iOS build 42 reports computedMinMacOsVersion
  // (iPhone apps run on Apple Silicon Macs) and was uploaded AFTER macOS 56, so
  // "newest build with macOS fields" picked iOS 42 and overwrote its notes.
  const response = {
    data: [
      {
        id: "build-ios-56-old",
        attributes: {
          version: "56",
          // Uploaded AFTER the macOS build, so a selector that ignored platform
          // and took the newest exact match would pick this one.
          uploadedDate: "2026-09-16T10:00:00-07:00",
          computedMinMacOsVersion: "11.0",
        },
        relationships: { preReleaseVersion: { data: { id: "pr-ios" } } },
      },
      {
        id: "build-mac-56",
        attributes: { version: "56", uploadedDate: "2026-09-15T05:18:13-07:00" },
        relationships: { preReleaseVersion: { data: { id: "pr-mac" } } },
      },
    ],
    included: [
      { type: "preReleaseVersions", id: "pr-mac", attributes: { platform: "MAC_OS" } },
      { type: "preReleaseVersions", id: "pr-ios", attributes: { platform: "IOS" } },
    ],
  };

  it("picks the MAC_OS build with the exact number, never an iOS one", async () => {
    const { normalizeBuilds: norm, selectMacBuild } =
      await import("../../apps/desktop/scripts/post-release-notes.mjs");
    assert.equal(selectMacBuild(norm(response), { buildNumber: 56 })?.id, "build-mac-56");
  });

  it("does not treat macOS-only build fields as proof of a macOS build", async () => {
    const { normalizeBuilds: norm, selectMacBuild } =
      await import("../../apps/desktop/scripts/post-release-notes.mjs");
    const iosOnly = { data: [response.data[0]], included: response.included };
    assert.equal(selectMacBuild(norm(iosOnly), { buildNumber: "56" }), null);
    const noLinkage = { data: [{ ...response.data[0], relationships: {} }] };
    assert.equal(selectMacBuild(norm(noLinkage), { buildNumber: "56" }), null);
  });

  it("parses --notes and --build without swallowing a flag as a value", async () => {
    const { parseArgs: parse } = await import("../../apps/desktop/scripts/post-release-notes.mjs");
    assert.deepEqual(parse(["--platform", "macos", "--notes", "hi", "--build", "56"]), {
      notes: "hi",
      build: "56",
    });
    assert.deepEqual(parse(["--notes", "--build", "56"]), { notes: "", build: "56" });
  });

  it("accepts only CFBundleVersion-shaped build numbers", async () => {
    const { isValidBuildNumber } =
      await import("../../apps/desktop/scripts/post-release-notes.mjs");
    for (const ok of ["0", "56", "1.2", "10.14.1"]) assert.ok(isValidBuildNumber(ok), ok);
    for (const bad of ["abc", "-1", "1.", ".1", "1.2.3.4", "1..2", " 56"]) {
      assert.ok(!isValidBuildNumber(bad), bad);
    }
  });

  it("the desktop lane does not block on App Store processing and passes --build", () => {
    // Blocking on processing hung #623's lane for 3 days after build 56 was
    // already VALID. Mobile has always skipped the wait.
    const src = readFileSync(resolve(HERE, "..", "..", "apps/desktop/fastlane/Fastfile"), "utf8");
    // Require an explicit true: dropping the option restores fastlane's blocking default.
    assert.match(src, /skip_waiting_for_build_processing:\s*true/);
    assert.match(src, /post_release_notes\(max_chars: 4000, build: new_build_number\)/);
    assert.match(src, /"--build", build\.to_s/);
  });
});

// --- App Store / Mac App Store `promote` lanes --------------------------------
//
// `promote` submits an already-uploaded TestFlight build for App Review instead
// of rebuilding. Two properties make it worth asserting from a test rather than
// trusting a reviewer to notice:
//
//   1. It must NOT build. It submits the exact binary TestFlight testers
//      validated — the moment someone adds a `build_mac_app` / CocoaPods / Metro
//      step, the lane silently ships a freshly compiled binary nobody tested.
//   2. Uploading a binary to the App Store is not a release. The build still has
//      to pass App Review and be released by hand, so the "Now live in <track>"
//      customer notice must never fire on an App Store destination.
//
// Neither can be checked by running the lane: submitting to App Review is
// operator-gated, so these are source-level invariants.
describe("App Store promote lanes", () => {
  const read = (p) => readFileSync(resolve(HERE, "..", "..", p), "utf8");

  const FASTFILES = [
    {
      path: "apps/mobile/fastlane/Fastfile",
      ascPlatform: "ios",
      appIdentifier: "PACKAGE_NAME",
      liveClaim: '"the App Store (build',
      script: ["apps/mobile/package.json", "release:promote:ios", "fastlane ios promote"],
    },
    {
      path: "apps/desktop/fastlane/Fastfile",
      ascPlatform: "osx",
      appIdentifier: "BUNDLE_ID",
      liveClaim: '"the macOS App Store (build',
      script: ["apps/desktop/package.json", "release:promote", "fastlane mac promote"],
    },
  ];

  // The promote lane body: from its own `lane :promote do` to the next lane
  // definition, so assertions can't accidentally read the building lane below it.
  function promoteLaneBody(src) {
    const start = src.indexOf("lane :promote do");
    assert.notEqual(start, -1, "no `lane :promote` defined");
    const end = src.indexOf("private_lane ", start);
    assert.notEqual(end, -1, "expected a private_lane after promote");
    return src.slice(start, end);
  }

  for (const f of FASTFILES) {
    it(`${f.path} declares a documented promote lane`, () => {
      const src = read(f.path);
      // `fastlane lanes` only lists a lane when a desc immediately precedes it.
      assert.match(
        src,
        /desc "[^"]+"\r?\n\s*lane :promote do/,
        "the promote lane has no desc on the line above it — `fastlane lanes` would hide it",
      );
    });

    it(`${f.path} promote submits an existing build and never builds one`, () => {
      const lane = promoteLaneBody(read(f.path));
      assert.match(lane, /skip_binary_upload:\s*true/, "promote must not upload a binary");
      assert.match(lane, /submit_for_review:\s*submit\b/, "submit: option not wired through");
      assert.match(
        lane,
        new RegExp(`platform:\\s*"${f.ascPlatform}"`),
        "platform must be explicit — one ASC app record serves iOS and macOS",
      );
      assert.match(
        lane,
        new RegExp(`app_identifier:\\s*${f.appIdentifier}`),
        "app_identifier must be explicit on the shared ASC app record",
      );
      assert.match(lane, /submission_information:\s*APPSTORE_SUBMISSION_INFORMATION/);
      for (const builder of [
        "build_app(",
        "build_mac_app(",
        "cocoapods(",
        "productbuild",
        "expo",
        "gradle(",
        "gym(",
      ]) {
        assert.ok(
          !lane.includes(builder),
          `promote must not build: found ${builder}. A build step ships a freshly compiled binary nobody tested.`,
        );
      }
    });

    // fastlane 2.242.0 reads `phased_release` and `automatic_release` in exactly
    // one place — Deliver::UploadMetadata#upload (releaseType at
    // deliver/lib/deliver/upload_metadata.rb:187-202, the phased release at
    // :319-337) — and that method returns on its first line when `skip_metadata`
    // is set (:94-95). Passing them to `upload_to_app_store` alongside
    // `skip_metadata: true`, which a promote lane must set, therefore applies
    // NOTHING, while the lane prints "Phased release … on" and "Release: manual".
    // App Store Connect preselects "Automatically release this version", so a
    // submission reported as manual would go public the instant Apple approved
    // it. The lane has to patch App Store Connect itself.
    it(`${f.path} applies the release settings deliver drops under skip_metadata`, () => {
      const src = read(f.path);
      const lane = promoteLaneBody(src);

      assert.match(
        lane,
        /if submit\r?\n\s+version = apply_appstore_release_settings\(/,
        "promote must apply the release settings itself, only on a submitting run",
      );

      // Order is load-bearing: PREPARE_FOR_SUBMISSION is unambiguously editable,
      // a version already in review is not. Patch before submitting, never after.
      const applyAt = lane.indexOf("apply_appstore_release_settings(");
      const uploadAt = lane.indexOf("upload_to_app_store(");
      assert.notEqual(uploadAt, -1, "promote has no upload_to_app_store call");
      assert.ok(
        applyAt < uploadAt,
        "release settings must be applied BEFORE the submission, while the version is still editable",
      );

      assert.match(
        src,
        /^def apply_appstore_release_settings\(/m,
        "apply_appstore_release_settings is not defined in this Fastfile",
      );
      for (const bit of [
        /releaseType: release_type/,
        /ReleaseType::AFTER_APPROVAL/,
        /ReleaseType::MANUAL/,
        /create_app_store_version_phased_release\(/,
        /PhasedReleaseState::INACTIVE/,
        /existing\.delete!/,
      ]) {
        assert.match(src, bit, `apply_appstore_release_settings is missing ${bit}`);
      }
    });

    // upload_to_app_store returning normally does not prove deliver submitted:
    // since fastlane 2.242.0 (fastlane#30438) a blocking precheck violation skips
    // SubmitForReview WITHOUT raising. At deliver's default :warn rule level
    // precheck never blocks, so this is defence in depth, not a precheck gate.
    // Both submitting uploads must confirm App Store Connect holds a review
    // submission before the lane reports one.
    it(`${f.path} confirms a review submission exists after every submitting upload`, () => {
      const src = read(f.path);
      const lane = promoteLaneBody(src);

      assert.match(
        lane,
        new RegExp(
          `if submit\\r?\\n\\s+verified = assert_submitted_for_review!\\(asc_platform: "${f.ascPlatform}", ` +
            `app_identifier: ${f.appIdentifier},`,
        ),
        "promote must check the submission happened, only on a submitting run",
      );
      // DRAFTO_RESULT reports a submission the lookup could not see as "unverified".
      assert.match(lane, /submitted = verified \? true : "unverified"/);
      const uploadAt = lane.indexOf("upload_to_app_store(");
      const assertAt = lane.indexOf("assert_submitted_for_review!(");
      const successAt = lane.indexOf("UI.success(");
      assert.ok(
        uploadAt !== -1 && uploadAt < assertAt,
        "the check must follow upload_to_app_store",
      );
      assert.ok(assertAt < successAt, "the check must run before the lane reports success");

      // The production (hotfix) path: build_and_submit's App Store branch.
      const buildStart = src.indexOf(
        "private_lane :build_and_submit do",
        src.indexOf("lane :promote do"),
      );
      assert.notEqual(buildStart, -1, "no build_and_submit lane after promote");
      const build = src.slice(buildStart);
      const prodUploadAt = build.indexOf("upload_to_app_store(");
      assert.notEqual(prodUploadAt, -1, "build_and_submit has no upload_to_app_store call");
      // Anchor on the upload's OWN closing paren (the first `)` line at the
      // call's indentation), then require nothing but comments before the guard.
      const lineStart = build.lastIndexOf("\n", prodUploadAt) + 1;
      const indent = build.slice(lineStart, prodUploadAt);
      assert.match(indent, /^[ \t]+$/, "upload_to_app_store( must start its own line");
      const closeRe = new RegExp(`\\r?\\n${indent}\\)\\r?\\n`);
      const closeMatch = closeRe.exec(build.slice(prodUploadAt));
      assert.ok(closeMatch, "could not find the production upload's closing paren");
      const afterClose = build.slice(prodUploadAt + closeMatch.index + closeMatch[0].length);
      assert.match(
        afterClose,
        new RegExp(
          `^(?:${indent}#.*\\r?\\n)*${indent}if submit_for_review\\r?\\n${indent}  ` +
            `assert_submitted_for_review!\\(asc_platform: "${f.ascPlatform}", app_identifier: ${f.appIdentifier},` +
            `[^\\n]*\\r?\\n${indent}end\\r?\\n`,
        ),
        "the submission check must come right after the production upload, in the same branch",
      );

      assert.match(
        src,
        /^def assert_submitted_for_review!\(asc_platform:, app_identifier:, app_version:\)$/m,
        "assert_submitted_for_review! is not defined in this Fastfile",
      );
      const helper = src.slice(src.indexOf("def assert_submitted_for_review!("));
      const helperBody = helper.slice(0, helper.indexOf("\nend\n"));
      // Polls before deciding, warns (never fails) when it could not look, and
      // fails only when App Store Connect answered without this version.
      assert.match(helperBody, /attempts\.times do \|attempt\|/);
      assert.match(helperBody, /sleep\(interval_seconds\) if attempt\.positive\?/);
      assert.match(
        helperBody,
        /review_submission_for_version\(platform: platform, app_identifier: app_identifier, app_version: app_version\)/,
      );
      assert.match(helperBody, /if lookup\[:error\]\r?\n\s+UI\.important\(/);
      assert.match(helperBody, /UI\.user_error!\(/);
      assert.ok(
        helperBody.indexOf("UI.important(") < helperBody.indexOf("UI.user_error!("),
        "an unverifiable lookup must warn and return before the hard stop",
      );

      // Any in-progress submission is not enough (UNRESOLVED_ISSUES matches a
      // stale rejected one): the lookup must match this version and platform,
      // and count only a submission waiting for or in review.
      const lookupStart = src.indexOf(
        "def review_submission_for_version(platform:, app_identifier:, app_version:)",
      );
      assert.notEqual(lookupStart, -1, "review_submission_for_version is not defined");
      const lookupFn = src.slice(lookupStart);
      const lookupBody = lookupFn.slice(0, lookupFn.indexOf("\nend\n"));
      assert.match(lookupBody, /includes: "appStoreVersionForReview"/);
      assert.match(lookupBody, /submission\.app_store_version_for_review/);
      assert.match(lookupBody, /v\.version_string == app_version && v\.platform == platform/);
      assert.match(
        lookupBody,
        /\[state::WAITING_FOR_REVIEW, state::IN_REVIEW\]\.include\?\(submission\.state\)/,
      );
      assert.match(lookupBody, /submission\.platform == platform/);
      assert.match(lookupBody, /return \{ error: .* \} unless app/);
      assert.match(lookupBody, /rescue StandardError => e/);
      assert.doesNotMatch(lookupBody, /get_in_progress_review_submission/);
    });

    it(`${f.path} answers the IDFA / encryption / content-rights questions`, () => {
      const src = read(f.path);
      assert.match(src, /^APPSTORE_SUBMISSION_INFORMATION = \{$/m);
      for (const key of [
        "add_id_info_uses_idfa: false",
        "export_compliance_uses_encryption: false",
        "content_rights_contains_third_party_content: false",
      ]) {
        assert.ok(src.includes(key), `missing submission answer: ${key}`);
      }
      // Both App Store uploads (promote and the production hotfix path) must pass
      // them, so the submitting path never stalls on the questionnaire. Checked
      // per call: a global count is satisfied by two matches inside ONE call and
      // would hide an omission in the other.
      // The screenshot-only upload (upload_store_screenshots) hard-codes
      // `submit_for_review: false`, so it can never reach the questionnaire and is
      // excluded by that property, not by name.
      const uploads = [...src.matchAll(/^[ \t]*upload_to_app_store\(([\s\S]*?)^[ \t]*\)$/gm)]
        .map(([, call]) => call)
        .filter((call) => !/^\s*submit_for_review:\s*false,?$/m.test(call));
      assert.equal(uploads.length, 2, "expected exactly two submitting upload_to_app_store calls");
      for (const call of uploads) {
        assert.match(
          call,
          /submission_information:\s*APPSTORE_SUBMISSION_INFORMATION/,
          "an upload_to_app_store call omits submission_information",
        );
      }
    });

    it(`${f.path} never tells a customer an App Store upload is live`, () => {
      const src = read(f.path);
      assert.ok(
        !src.includes(f.liveClaim),
        "comment-released-issues.mjs posts 'Now live in <track>' — an App Store upload is not live",
      );
      const lane = promoteLaneBody(src);
      assert.ok(
        !/^\s*comment_released_issues\(/m.test(lane),
        "promote must not post a 'now live' notice: Apple has not approved the build yet",
      );
    });

    it(`${f.path} loads MATCH_PASSWORD without a shell preamble`, () => {
      // `~/drafto-secrets/match-env.sh` holds a bare `MATCH_PASSWORD=…` with no
      // `export`, so `source` alone leaves it invisible to fastlane and `match`
      // bailed with "Neither the MATCH_PASSWORD environment variable nor the local
      // keychain contained a password". Parsed directly now — the `set -a`
      // workaround is gone from the runbook, so it must stay gone from here.
      const src = read(f.path);
      assert.match(src, /LOCAL_SECRET_FILES = \[[^\]]*"match-env\.sh"/);
      assert.ok(
        !/next unless line\.start_with\?\("export "\)/.test(src),
        "an `export `-only filter would skip match-env.sh's bare assignment",
      );
    });

    it(`${f.script[0]} exposes the promote lane as a pnpm script`, () => {
      const pkg = JSON.parse(read(f.script[0]));
      assert.equal(pkg.scripts[f.script[1]], `bundle exec ${f.script[2]}`);
    });
  }
});

// Behavioural tests for the review-submission guard. The structural checks above
// pin where the helpers sit; these run them. A Fastfile cannot be loaded whole
// (it needs fastlane), so each test lifts the two top-level `def ... end`
// helpers out of the source text and runs them in a plain Ruby process with
// Spaceship::ConnectAPI, UI and sleep stubbed.
describe(
  "App Store review-submission guard (behaviour)",
  { skip: spawnSync("ruby", ["-v"], { encoding: "utf8" }).status !== 0 && "no ruby" },
  () => {
    const read = (p) => readFileSync(resolve(HERE, "..", "..", p), "utf8");
    const APP_VERSION = "1.4.0";
    const APP_ID = "eu.drafto.test";

    // A top-level method: from `def <name>(` at column 0 to the first `end` at
    // column 0 after it.
    function extractDef(src, name) {
      const start = src.search(new RegExp(`^def ${name.replace(/[!?]/g, "\\$&")}\\(`, "m"));
      assert.notEqual(start, -1, `def ${name} not found`);
      const endMatch = /\r?\nend\r?\n/.exec(src.slice(start));
      assert.ok(endMatch, `no column-0 end after def ${name}`);
      return src.slice(start, start + endMatch.index + endMatch[0].length);
    }

    const PRELUDE = String.raw`
require "json"
$log = []
module Spaceship
  module ConnectAPI
    module Platform
      def self.map(p)
        { "ios" => "IOS", "osx" => "MAC_OS" }.fetch(p)
      end
    end
    class ReviewSubmission
      module ReviewSubmissionState
        READY_FOR_REVIEW = "READY_FOR_REVIEW"
        WAITING_FOR_REVIEW = "WAITING_FOR_REVIEW"
        IN_REVIEW = "IN_REVIEW"
        UNRESOLVED_ISSUES = "UNRESOLVED_ISSUES"
        CANCELING = "CANCELING"
        COMPLETING = "COMPLETING"
        COMPLETE = "COMPLETE"
      end
    end
    class ReviewSubmissionItem
      def self.all(review_submission_id:, includes:)
        $log << ["items", review_submission_id, includes]
        $items.fetch(review_submission_id, [])
      end
    end
    class App
      def self.find(app_identifier)
        $log << ["find", app_identifier]
        $find.call(app_identifier)
      end
    end
  end
end
Version = Struct.new(:version_string, :platform)
Submission = Struct.new(:id, :state, :platform, :app_store_version_for_review)
Item = Struct.new(:app_store_version)
# get_review_submissions answers one entry of $responses per call, counted
# across lookups (the last one repeats); a Proc entry is called, so it can raise.
$get_calls = 0
class FakeApp
  def get_review_submissions(filter:, includes:)
    $log << ["get", filter, includes]
    r = $responses[[$get_calls, $responses.size - 1].min]
    $get_calls += 1
    r.respond_to?(:call) ? r.call : r
  end
end
class FakeUserError < StandardError; end
module UI
  def self.message(m)
    $log << ["message", m]
  end

  def self.success(m)
    $log << ["success", m]
  end

  def self.important(m)
    $log << ["important", m]
  end

  def self.user_error!(m)
    $log << ["user_error", m]
    raise FakeUserError, m
  end
end
def sleep(seconds)
  $log << ["sleep", seconds]
end
$items = {}
$responses = [[]]
$find = ->(_id) { FakeApp.new }
`;

    // Runs the guard once under `scenario` (Ruby that sets $find / $responses /
    // $items) and returns { outcome: "returned" | "user_error", log }. Any other
    // exception exits non-zero and fails the test.
    function runGuard(f, scenario) {
      const src = read(f.path);
      const script = [
        PRELUDE,
        extractDef(src, "review_submission_for_version"),
        extractDef(src, "assert_submitted_for_review!"),
        `P = Spaceship::ConnectAPI::Platform.map(${JSON.stringify(f.ascPlatform)})`,
        `OTHER_P = P == "IOS" ? "MAC_OS" : "IOS"`,
        `V = ${JSON.stringify(APP_VERSION)}`,
        scenario,
        String.raw`
outcome = begin
  assert_submitted_for_review!(asc_platform: ${JSON.stringify(f.ascPlatform)}, app_identifier: ${JSON.stringify(APP_ID)}, app_version: V)
  "returned"
rescue FakeUserError
  "user_error"
end
puts JSON.generate(outcome: outcome, log: $log)
`,
      ].join("\n");
      const r = spawnSync("ruby", ["-e", script], { encoding: "utf8" });
      assert.equal(r.status, 0, `ruby failed: ${r.stderr}`);
      return JSON.parse(r.stdout);
    }

    const kinds = (log, kind) => log.filter(([k]) => k === kind);

    for (const f of [
      { path: "apps/mobile/fastlane/Fastfile", ascPlatform: "ios", platform: "IOS" },
      { path: "apps/desktop/fastlane/Fastfile", ascPlatform: "osx", platform: "MAC_OS" },
    ]) {
      it(`${f.path}: a lookup that raises warns and returns without failing the lane`, () => {
        const { outcome, log } = runGuard(f, `$find = ->(_id) { raise "503 Service Unavailable" }`);
        assert.equal(outcome, "returned");
        assert.equal(kinds(log, "user_error").length, 0);
        const warnings = kinds(log, "important");
        assert.equal(warnings.length, 1);
        assert.match(warnings[0][1], /Could not verify .*503 Service Unavailable/);
        assert.equal(kinds(log, "find").length, 4, "retries before deciding it cannot verify");
      });

      it(`${f.path}: App.find returning nil warns and returns without failing the lane`, () => {
        const { outcome, log } = runGuard(f, `$find = ->(_id) { nil }`);
        assert.equal(outcome, "returned");
        assert.equal(kinds(log, "user_error").length, 0);
        assert.match(kinds(log, "important")[0][1], /returned no app for eu\.drafto\.test/);
      });

      it(`${f.path}: get_review_submissions raising warns and returns`, () => {
        const { outcome, log } = runGuard(f, `$responses = [-> { raise IOError, "timeout" }]`);
        assert.equal(outcome, "returned");
        assert.equal(kinds(log, "user_error").length, 0);
        assert.match(kinds(log, "important")[0][1], /IOError: timeout/);
      });

      it(`${f.path}: four confirmed absences fail the lane, sleeping between attempts`, () => {
        const { outcome, log } = runGuard(f, `$responses = [[]]`);
        assert.equal(outcome, "user_error");
        const gets = kinds(log, "get");
        assert.equal(gets.length, 4);
        assert.deepEqual(gets[0][1], {
          state: "WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES",
          platform: f.platform,
        });
        assert.equal(gets[0][2], "appStoreVersionForReview");
        assert.deepEqual(kinds(log, "sleep"), [
          ["sleep", 5],
          ["sleep", 5],
          ["sleep", 5],
        ]);
        // The sleeps fall between lookups, never before the first or after the last.
        const order = log.filter(([k]) => k === "get" || k === "sleep").map(([k]) => k);
        assert.deepEqual(order, ["get", "sleep", "get", "sleep", "get", "sleep", "get"]);
        assert.equal(kinds(log, "important").length, 0);
        assert.match(kinds(log, "user_error")[0][1], /was NOT submitted for review.*: none\)/);
      });

      it(`${f.path}: a match on a later attempt returns without failing`, () => {
        const { outcome, log } = runGuard(
          f,
          `$responses = [[], [], [Submission.new("rs-3", "WAITING_FOR_REVIEW", P, Version.new(V, P))]]`,
        );
        assert.equal(outcome, "returned");
        assert.equal(kinds(log, "get").length, 3);
        assert.equal(kinds(log, "sleep").length, 2);
        assert.equal(kinds(log, "user_error").length, 0);
        assert.equal(kinds(log, "important").length, 0);
        assert.match(kinds(log, "success")[0][1], /review submission rs-3 \(WAITING_FOR_REVIEW\)/);
      });

      it(`${f.path}: an IN_REVIEW submission for this version counts`, () => {
        const { outcome, log } = runGuard(
          f,
          `$responses = [[Submission.new("rs-1", "IN_REVIEW", P, Version.new(V, P))]]`,
        );
        assert.equal(outcome, "returned");
        // "returned" alone also fits the could-not-verify path, so pin the success entry.
        assert.equal(kinds(log, "important").length, 0);
        assert.match(kinds(log, "success")[0][1], /review submission rs-1 \(IN_REVIEW\)/);
      });

      it(`${f.path}: falls back to the submission items when appStoreVersionForReview is empty`, () => {
        const { outcome, log } = runGuard(
          f,
          `$responses = [[Submission.new("rs-9", "WAITING_FOR_REVIEW", P, nil)]]
$items = { "rs-9" => [Item.new(nil), Item.new(Version.new(V, P))] }`,
        );
        assert.equal(outcome, "returned");
        assert.deepEqual(kinds(log, "items"), [["items", "rs-9", "appStoreVersion"]]);
        assert.equal(kinds(log, "get").length, 1);
        assert.equal(kinds(log, "important").length, 0);
        assert.match(kinds(log, "success")[0][1], /review submission rs-9 \(WAITING_FOR_REVIEW\)/);
      });

      it(`${f.path}: the item fallback still requires this version on this platform`, () => {
        const { outcome, log } = runGuard(
          f,
          `$responses = [[Submission.new("rs-9", "WAITING_FOR_REVIEW", P, nil)]]
$items = { "rs-9" => [Item.new(Version.new(V, OTHER_P)), Item.new(Version.new("1.3.0", P))] }`,
        );
        assert.equal(outcome, "user_error");
        assert.match(kinds(log, "user_error")[0][1], /: 1\.4\.0\/1\.3\.0 WAITING_FOR_REVIEW\)/);
      });

      it(`${f.path}: a stale submission (another version, or UNRESOLVED_ISSUES) does not count`, () => {
        const { outcome, log } = runGuard(
          f,
          `$responses = [[
  Submission.new("rs-old", "WAITING_FOR_REVIEW", P, Version.new("1.3.0", P)),
  Submission.new("rs-rej", "UNRESOLVED_ISSUES", P, Version.new(V, P))
]]`,
        );
        assert.equal(outcome, "user_error");
        assert.equal(kinds(log, "get").length, 4);
        assert.match(
          kinds(log, "user_error")[0][1],
          /: 1\.3\.0 WAITING_FOR_REVIEW, 1\.4\.0 UNRESOLVED_ISSUES\)/,
        );
      });

      it(`${f.path}: a submission whose own platform differs does not count`, () => {
        const { outcome } = runGuard(
          f,
          `$responses = [[Submission.new("rs-x", "WAITING_FOR_REVIEW", OTHER_P, Version.new(V, P))]]`,
        );
        assert.equal(outcome, "user_error");
      });
    }
  },
);
