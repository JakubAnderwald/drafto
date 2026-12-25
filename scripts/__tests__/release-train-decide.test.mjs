import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  KNOB_DEFAULTS,
  parseKnobs,
  parsePlaySteps,
  trainPlatformTriggers,
  trainPlatforms,
  cardScope,
  isVersionBumpCommit,
  trainFilesFromCommits,
  anyPlatform,
  storePlatformsOf,
  lanesOf,
  supportFixesInRange,
  highestBuildTag,
  parseReleaseTag,
  laneCandidatesFromTags,
  candidatesComplete,
  laneLogKey,
  storeLaneSpec,
  formatRollout,
  parseDraftoResult,
  appleStateClass,
  playReleaseFor,
  playRefusal,
  nextRolloutStep,
  platformReleased,
  storesReleased,
  allReleased,
  unmetGates,
  GATE_LABELS,
  gateCoverage,
  configVouchers,
  staleGateComment,
  earlyApprovalComment,
  haltFailedComment,
  rolloutStalledComment,
  driftComment,
  isCutCommand,
  hashText,
  nowLiveKeys,
  nowLiveComment,
  releasedMarker,
  trackLabel,
  releasedComment,
  prodTagNames,
  applyRelease,
  bumpBlockers,
  renderIssueBody,
  fmtTime,
  fmtDate,
  readyComment,
  blockedComment,
  markerFor,
  BODY_MARKER,
  PROGRESS_MARKER,
} from "../lib/release-train-decide.mjs";
import { emptyTrain, emptyTrainState } from "../lib/release-train-state.mjs";

const SHA = "c".repeat(40);

function fullTrain(over = {}) {
  const t = emptyTrain({ issue: 900, openedAt: "2026-11-28T00:00:00.000Z" });
  return {
    ...t,
    state: "releasing",
    cutSha: SHA,
    platforms: { web: true, mobile: true, desktop: true },
    versions: { mobile: "1.8.0", desktop: "0.6.0" },
    candidates: {
      ios: { build: 92, tag: "mobile@1.8.0+ios.92" },
      android: { versionCode: 95, tag: "mobile@1.8.0+android.95" },
      macos: { build: 112, tag: "desktop@0.6.0+112" },
      web: { deploymentId: "dpl_abc", url: "drafto-abc.vercel.app", state: "READY", sha: SHA },
    },
    ...over,
  };
}

describe("parseKnobs", () => {
  it("defaults everything and is off", () => {
    const k = parseKnobs({});
    assert.equal(k.enabled, false);
    assert.equal(k.dryRun, false);
    assert.equal(k.quietMin, 30);
    assert.deepEqual(k.playSteps, [0.2, 0.5, 1]);
    assert.equal(k.playStepH, 24);
    assert.equal(k.laneMaxAttempts, 3);
    assert.equal(k.laneStaleMin, 120);
    assert.equal(k.webWaitMin, 60);
    assert.equal(k.pollMin, 30);
    assert.equal(k.storeMaxAttempts, 3);
    assert.deepEqual(k.warnings, []);
  });

  it("reads FACTORY_TRAIN / FACTORY_TRAIN_DRY_RUN only as a literal 1", () => {
    assert.equal(parseKnobs({ FACTORY_TRAIN: "1" }).enabled, true);
    assert.equal(parseKnobs({ FACTORY_TRAIN: "true" }).enabled, false);
    assert.equal(parseKnobs({ FACTORY_TRAIN_DRY_RUN: "1" }).dryRun, true);
    assert.equal(parseKnobs({ FACTORY_TRAIN: "1" }, { enabled: false }).enabled, false);
  });

  it("falls back to the default with a warning on a bad value", () => {
    const k = parseKnobs({
      FACTORY_TRAIN_QUIET_MIN: "soon",
      FACTORY_TRAIN_PLAY_STEP_H: "0",
      FACTORY_TRAIN_PLAY_STEPS: "0.5,0.2,1",
      FACTORY_TRAIN_POLL_MIN: "15",
    });
    assert.equal(k.quietMin, 30);
    assert.equal(k.playStepH, 24);
    assert.deepEqual(k.playSteps, [0.2, 0.5, 1]);
    assert.equal(k.pollMin, 15);
    assert.equal(k.warnings.length, 3);
  });

  it("parses play steps: increasing fractions in (0,1] ending at 1", () => {
    assert.deepEqual(parsePlaySteps("0.1, 0.25,1"), [0.1, 0.25, 1]);
    assert.deepEqual(parsePlaySteps("1"), [1]);
    assert.deepEqual(parsePlaySteps("0.125,1"), [0.125, 1]);
    for (const bad of [
      "",
      "0,1",
      "0.2,0.5",
      "0.2,1.5",
      "0.2,0.2,1",
      "0.12345,1",
      "0.1234,1",
      ".5,1",
      "x",
    ]) {
      assert.equal(parsePlaySteps(bad), null, bad);
    }
    assert.deepEqual(KNOB_DEFAULTS.playSteps, [0.2, 0.5, 1]);
  });
});

describe("trainPlatformTriggers", () => {
  it("web: apps/web, packages/shared, supabase and the root dependency files", () => {
    const files = [
      "apps/web/src/a.ts",
      "packages/shared/x.ts",
      "supabase/migrations/1_x.sql",
      "supabase/config.toml",
      "pnpm-lock.yaml",
      "patches/x.patch",
      "apps/web/README.md",
      "scripts/factory-agent.sh",
      "docs/x.md",
      "apps/mobile/a.ts",
    ];
    assert.deepEqual(trainPlatformTriggers(files, "web"), [
      "apps/web/src/a.ts",
      "packages/shared/x.ts",
      "supabase/migrations/1_x.sql",
      "supabase/config.toml",
      "pnpm-lock.yaml",
      "patches/x.patch",
    ]);
  });

  it("mobile/desktop: their app, packages/shared and root dependency files, never scripts/", () => {
    const files = [
      "apps/mobile/src/a.ts",
      "apps/desktop/src/b.ts",
      "packages/shared/x.ts",
      "package.json",
      ".npmrc",
      "scripts/lib/release-train.mjs",
      "supabase/config.toml",
      "apps/mobile/README.md",
      ".github/workflows/x.yml",
      "turbo.json",
    ];
    assert.deepEqual(trainPlatformTriggers(files, "mobile"), [
      "apps/mobile/src/a.ts",
      "packages/shared/x.ts",
      "package.json",
      ".npmrc",
    ]);
    assert.deepEqual(trainPlatformTriggers(files, "desktop"), [
      "apps/desktop/src/b.ts",
      "packages/shared/x.ts",
      "package.json",
      ".npmrc",
    ]);
  });

  it("accepts a newline list, and throws on an unknown platform", () => {
    assert.deepEqual(trainPlatformTriggers("apps/mobile/a.ts\n\n", "mobile"), ["apps/mobile/a.ts"]);
    assert.throws(() => trainPlatformTriggers([], "android"), /unknown platform/);
  });

  it("derives the booleans per platform from each platform's own diff", () => {
    assert.deepEqual(
      trainPlatforms({ web: ["scripts/x.sh"], mobile: ["apps/mobile/a.ts"], desktop: [] }),
      { web: false, mobile: true, desktop: false },
    );
    assert.equal(anyPlatform({ web: false, mobile: false, desktop: false }), false);
    assert.equal(anyPlatform({ desktop: true }), true);
    assert.deepEqual(storePlatformsOf({ mobile: true, desktop: true }), [
      "ios",
      "android",
      "macos",
    ]);
    assert.deepEqual(storePlatformsOf({ web: true }), []);
    assert.deepEqual(lanesOf({ mobile: false, desktop: true }), ["desktop"]);
  });
});

describe("cardScope (one merged card, ADR-0116)", () => {
  const none = { web: false, mobile: false, desktop: false };

  it("finds no app change in scripts/, docs, CI and Claude config", () => {
    for (const files of [
      ["scripts/factory-agent.sh", "scripts/lib/x.mjs"],
      ["docs/adr/0116-x.md", "README.md", "CLAUDE.md"],
      [".github/workflows/ci.yml", ".claude/skills/x/SKILL.md"],
      "scripts/a.sh\ndocs/b.md\n",
    ]) {
      assert.deepEqual(cardScope(files), { platforms: none, appChange: false }, String(files));
    }
  });

  it("puts supabase/ on web, so migrations and config.toml keep their gates", () => {
    for (const f of ["supabase/migrations/20261206_x.sql", "supabase/config.toml"]) {
      assert.deepEqual(cardScope([f, "scripts/a.sh"]), {
        platforms: { ...none, web: true },
        appChange: true,
      });
    }
  });

  it("counts each app, shared code and root dependency files", () => {
    assert.equal(cardScope(["apps/mobile/src/a.ts"]).platforms.mobile, true);
    assert.equal(cardScope(["apps/desktop/src/a.ts"]).platforms.desktop, true);
    assert.equal(cardScope(["apps/web/src/a.ts"]).platforms.web, true);
    for (const f of [
      "packages/shared/src/a.ts",
      "package.json",
      "pnpm-lock.yaml",
      "patches/x.patch",
    ]) {
      assert.equal(cardScope([f]).appChange, true, f);
    }
  });

  it("counts any file outside a known no-app place as an app change", () => {
    for (const f of ["turbo.json", ".nvmrc", "index.js", "app.json", "vercel.json", "tools/x.ts"]) {
      const r = cardScope(["scripts/a.sh", f]);
      assert.deepEqual(r.platforms, none, f);
      assert.equal(r.appChange, true, f);
    }
    for (const f of [
      ".husky/pre-commit",
      "support-attachments/a.png",
      ".prettierrc",
      "server.json",
    ]) {
      assert.equal(cardScope([f]).appChange, false, f);
    }
  });

  it("treats an empty or blank list as unknown, never as no app change", () => {
    for (const files of [[], "", "\n  \n", undefined]) {
      assert.equal(cardScope(files).appChange, true, JSON.stringify(files));
    }
  });
});

describe("supportFixesInRange", () => {
  const support = new Map([
    [10, { title: "crash", state: "closed", stateReason: "completed" }],
    [11, { title: "still open", state: "open" }],
    [12, { title: "won't fix", state: "closed", stateReason: "not_planned" }],
    [13, { title: "web bug", state: "closed" }],
  ]);
  it("keeps closed support issues a commit after that platform's last release fixes", () => {
    const commits = [
      { sha: "a", body: "fix: crash\n\nFixes #10", files: ["apps/mobile/a.ts"] },
      { sha: "b", body: "Closes #11", files: ["apps/mobile/b.ts"] },
      { sha: "c", body: "Resolves #12", files: ["apps/mobile/c.ts"] },
      { sha: "d", body: "Fixes #13 and refs #99", files: ["apps/web/d.ts"] },
      { sha: "e", body: "Fixes #10", files: ["packages/shared/e.ts"] },
    ];
    const inRange = {
      web: new Set(["d"]),
      mobile: new Set(["a", "b", "c"]),
      desktop: new Set(["a", "b", "c", "d", "e"]),
    };
    assert.deepEqual(supportFixesInRange({ commits, inRange, support }), [
      { number: 10, title: "crash", platforms: ["mobile", "desktop"] },
      { number: 13, title: "web bug", platforms: ["web"] },
    ]);
  });

  it("skips a fix that already shipped on its platform, or touches no app", () => {
    const commits = [
      { sha: "a", body: "Fixes #10", files: ["apps/mobile/a.ts"] },
      { sha: "b", body: "Fixes #13", files: ["scripts/x.sh"] },
    ];
    const inRange = { web: new Set(["a", "b"]), mobile: new Set(), desktop: new Set(["a", "b"]) };
    assert.deepEqual(supportFixesInRange({ commits, inRange, support }), []);
  });

  it("ignores an issue URL from another repository that shares a support issue's number", () => {
    const commits = [
      {
        sha: "w",
        body: "fix: bump next\n\nFixes https://github.com/vercel/next.js/issues/42",
        files: ["apps/web/src/app/page.tsx"],
      },
    ];
    const inRange = { web: new Set(["w"]), mobile: new Set(), desktop: new Set() };
    const withFortyTwo = new Map([[42, { title: "unrelated", state: "closed" }]]);
    assert.deepEqual(supportFixesInRange({ commits, inRange, support: withFortyTwo }), []);
  });
});

describe("tags and candidates", () => {
  const tags = [
    "mobile@1.8.0+ios.91",
    "mobile@1.8.0+ios.92",
    "mobile@1.8.0+android.95",
    "mobile@1.7.0+ios.99",
    "mobile-alpha@1.8.0+android.96",
    "mobile@1.8.0+ios.9x",
    "desktop@0.6.0+112",
  ];
  it("picks the highest build of the exact version", () => {
    assert.deepEqual(highestBuildTag(tags, "mobile@1.8.0+ios."), {
      tag: "mobile@1.8.0+ios.92",
      build: 92,
    });
    assert.equal(highestBuildTag(tags, "mobile@2.0.0+ios."), null);
    assert.deepEqual(laneCandidatesFromTags("mobile", "1.8.0", tags), {
      ios: { build: 92, tag: "mobile@1.8.0+ios.92" },
      android: { versionCode: 95, tag: "mobile@1.8.0+android.95" },
    });
    assert.deepEqual(laneCandidatesFromTags("desktop", "0.6.0", tags), {
      macos: { build: 112, tag: "desktop@0.6.0+112" },
    });
    assert.deepEqual(laneCandidatesFromTags("mobile", "1.9.0", tags), { ios: null, android: null });
    assert.throws(() => laneCandidatesFromTags("web", "1", tags));
  });

  it("parses release tags, never a closed-testing one", () => {
    assert.deepEqual(parseReleaseTag("mobile@1.8.0+ios.92"), {
      app: "mobile",
      version: "1.8.0",
      platform: "ios",
      build: 92,
    });
    assert.deepEqual(parseReleaseTag("desktop@0.6.0+112"), {
      app: "desktop",
      version: "0.6.0",
      platform: "macos",
      build: 112,
    });
    assert.equal(parseReleaseTag("mobile-alpha@1.8.0+android.96"), null);
    assert.equal(parseReleaseTag("prod/ios@1.8.0+92"), null);
  });

  it("knows when every candidate is in", () => {
    const t = fullTrain();
    assert.equal(candidatesComplete(t), true);
    assert.equal(
      candidatesComplete({ ...t, candidates: { ...t.candidates, android: null } }),
      false,
    );
    assert.equal(candidatesComplete({ ...t, candidates: { ...t.candidates, web: null } }), false);
    assert.equal(
      candidatesComplete({
        ...t,
        platforms: { web: false, mobile: false, desktop: false },
        candidates: {},
      }),
      true,
    );
    assert.equal(
      laneLogKey({ issue: 900, sha: SHA, lane: "mobile", attempt: 2 }),
      `train-900-${"c".repeat(12)}-mobile-a2`,
    );
  });
});

describe("storeLaneSpec (every lane passes the exact allowlist)", () => {
  const cases = [
    [
      "promote",
      "ios",
      { build: 92 },
      "apps/mobile",
      "pnpm release:promote:ios build_number:92 require_tag:true submit:true automatic_release:true phased_release:true",
    ],
    ["status", "ios", { version: "1.8.0" }, "apps/mobile", "pnpm release:status:ios version:1.8.0"],
    [
      "phased",
      "ios",
      { action: "pause", version: "1.8.0" },
      "apps/mobile",
      "pnpm release:phased:ios action:pause version:1.8.0",
    ],
    [
      "promote",
      "macos",
      { build: 112 },
      "apps/desktop",
      "pnpm release:promote build_number:112 require_tag:true submit:true automatic_release:true phased_release:true",
    ],
    ["status", "macos", { version: "0.6.0" }, "apps/desktop", "pnpm release:status version:0.6.0"],
    [
      "phased",
      "macos",
      { action: "resume", version: "0.6.0" },
      "apps/desktop",
      "pnpm release:phased action:resume version:0.6.0",
    ],
    [
      "promote",
      "android",
      { versionCode: 95, rollout: 0.2 },
      "apps/mobile",
      "pnpm release:promote:android version_code:95 rollout:0.2 require_tag:true",
    ],
    [
      "promote",
      "android",
      { versionCode: 95, rollout: 0.2, dryRun: true },
      "apps/mobile",
      "pnpm release:promote:android version_code:95 rollout:0.2 require_tag:true dry_run:true",
    ],
    [
      "rollout",
      "android",
      { versionCode: 95, rollout: 1 },
      "apps/mobile",
      "pnpm release:rollout:android version_code:95 rollout:1",
    ],
    [
      "halt",
      "android",
      { versionCode: 95 },
      "apps/mobile",
      "pnpm release:halt:android version_code:95",
    ],
    ["status", "android", {}, "apps/mobile", "pnpm release:status:android"],
  ];
  for (const [op, platform, params, cwd, line] of cases) {
    it(`${platform} ${op}`, () => {
      const s = storeLaneSpec(op, platform, params);
      assert.equal(s.cwd, cwd);
      assert.equal(s.command, "pnpm");
      assert.equal(s.commandLine, line);
      assert.equal(s.root, platform === "macos" ? "desktop" : "mobile");
    });
  }

  it("refuses a lane that doesn't exist or a value the allowlist rejects", () => {
    assert.throws(() => storeLaneSpec("halt", "ios", {}), /no halt lane/);
    assert.throws(() => storeLaneSpec("promote", "web", {}), /unknown store platform/);
    assert.throws(() => storeLaneSpec("promote", "ios", { build: null }), /refusing/);
    assert.throws(() => storeLaneSpec("status", "ios", { version: "1.8" }), /refusing/);
    assert.throws(
      () => storeLaneSpec("rollout", "android", { versionCode: 95, rollout: 0 }),
      /refusing/,
    );
    assert.throws(
      () => storeLaneSpec("phased", "ios", { action: "complete", version: "1.8.0" }),
      /refusing/,
    );
    assert.equal(formatRollout(0.5), "0.5");
    assert.equal(formatRollout(1), "1");
    assert.equal(formatRollout(0.2000001), "0.2");
  });
});

describe("parseDraftoResult", () => {
  it("parses the LAST result line, Fastlane prefix and colours allowed", () => {
    const log = [
      'DRAFTO_RESULT {"platform":"ios","build":"1"}',
      "noise",
      '[12:00:01]: \u001b[32mDRAFTO_RESULT {"platform":"ios","build":"92","submitted":true}\u001b[0m',
      "bye",
    ].join("\n");
    assert.deepEqual(parseDraftoResult(log), { platform: "ios", build: "92", submitted: true });
  });

  it("skips a truncated or foreign line, and returns null without one", () => {
    assert.deepEqual(parseDraftoResult('DRAFTO_RESULT {"a":1}\nDRAFTO_RESULT {"a":'), { a: 1 });
    assert.equal(parseDraftoResult('echo DRAFTO_RESULT {"a":1}'), null);
    assert.equal(parseDraftoResult("DRAFTO_RESULT [1]"), null);
    assert.equal(parseDraftoResult(""), null);
    assert.equal(parseDraftoResult(null), null);
  });
});

describe("store states", () => {
  it("classifies App Store Connect states", () => {
    assert.equal(appleStateClass("READY_FOR_SALE"), "released");
    assert.equal(appleStateClass("READY_FOR_DISTRIBUTION"), "released");
    for (const s of ["REJECTED", "METADATA_REJECTED", "INVALID_BINARY", "DEVELOPER_REJECTED"]) {
      assert.equal(appleStateClass(s), "rejected");
    }
    assert.equal(appleStateClass("PENDING_DEVELOPER_RELEASE"), "pending-developer");
    assert.equal(appleStateClass("PREPARE_FOR_SUBMISSION"), "unsubmitted");
    assert.equal(appleStateClass(null), "unsubmitted");
    assert.equal(appleStateClass("WAITING_FOR_REVIEW"), "in-flight");
    assert.equal(appleStateClass("in_review"), "in-flight");
  });

  it("finds a version code on the Play production track", () => {
    const r = {
      releases: [
        { versionCodes: [90], status: "completed", userFraction: null },
        { versionCodes: ["95"], status: "inProgress", userFraction: 0.2 },
      ],
    };
    assert.deepEqual(playReleaseFor(r, 95), { status: "inProgress", userFraction: 0.2 });
    assert.deepEqual(playReleaseFor(r, 90), { status: "completed", userFraction: 1 });
    assert.equal(playReleaseFor(r, 96), null);
    assert.equal(playReleaseFor({ releases: [{ versionCodes: [95], status: "draft" }] }, 95), null);
    assert.equal(playReleaseFor(null, 95), null);
  });

  it("steps the Play rollout", () => {
    assert.equal(nextRolloutStep(0.2), 0.5);
    assert.equal(nextRolloutStep(0.5), 1);
    assert.equal(nextRolloutStep(1), null);
    assert.equal(nextRolloutStep(0.3, [0.2, 0.5, 1]), 0.5);
    assert.equal(nextRolloutStep(0.2, [0.2, 1]), 1);
  });

  it("releases web only after every store platform", () => {
    const t = fullTrain();
    assert.equal(storesReleased(t), false);
    t.stores.ios = { releasedAt: "x" };
    t.stores.macos = { submittedAt: "x" };
    t.stores.android = { promotedAt: "x" };
    assert.equal(platformReleased(t, "macos"), false);
    assert.equal(storesReleased(t), false);
    t.stores.macos.releasedAt = "y";
    assert.equal(storesReleased(t), true);
    assert.equal(allReleased(t), false);
    t.stores.web = { promotedAt: "z" };
    assert.equal(allReleased(t), true);
    const webOnly = fullTrain({ platforms: { web: true, mobile: false, desktop: false } });
    assert.equal(storesReleased(webOnly), true, "a web-only train has no store to wait for");
  });
});

describe("approval gates", () => {
  it("needs complete candidates, prod-migrated for migrations and hosted-config-applied for config.toml", () => {
    const t = fullTrain({ migrations: ["supabase/migrations/2026_x.sql"], hostedConfig: true });
    assert.deepEqual(
      unmetGates({ train: t, labels: [] }).map((g) => g.key),
      ["migrations", "hosted-config"],
    );
    assert.deepEqual(
      unmetGates({ train: t, labels: ["prod-migrated", "hosted-config-applied"] }),
      [],
    );
    const incomplete = fullTrain({ candidates: { ...t.candidates, ios: null } });
    assert.deepEqual(
      unmetGates({ train: incomplete, labels: [] }).map((g) => g.key),
      ["candidates"],
    );
  });

  it("recognises the OWNER's /cut and nothing else", () => {
    assert.equal(isCutCommand({ body: "/cut", authorAssociation: "OWNER" }), true);
    assert.equal(isCutCommand({ body: "\n  /cut please\n", author_association: "OWNER" }), true);
    assert.equal(isCutCommand({ body: "/cut", authorAssociation: "CONTRIBUTOR" }), false);
    assert.equal(isCutCommand({ body: "/cutting", authorAssociation: "OWNER" }), false);
    assert.equal(isCutCommand({ body: "please /cut", authorAssociation: "OWNER" }), false);
    assert.equal(
      isCutCommand({ body: `/cut\n${markerFor("x")}`, authorAssociation: "OWNER" }),
      false,
      "never one of the train's own comments",
    );
  });

  it("summarises bump PR blockers into wait vs needs-the-operator", () => {
    assert.deepEqual(
      bumpBlockers({
        refsOk: true,
        diffOk: true,
        requiredChecks: "pending",
        openThreads: 0,
        mergeable: null,
      }).hard,
      [],
    );
    assert.equal(bumpBlockers({ requiredChecks: "pending", mergeable: null }).soft.length, 2);
    const hard = bumpBlockers({
      refsOk: false,
      refsReason: "fork",
      diffOk: false,
      diffReason: "x",
      requiredChecks: "red",
      openThreads: 2,
      mergeable: false,
      mergeableState: "CONFLICTING",
    }).hard;
    assert.equal(hard.length, 5);
    assert.deepEqual(
      bumpBlockers({
        refsOk: true,
        diffOk: true,
        requiredChecks: "green",
        openThreads: 0,
        mergeable: true,
      }),
      { hard: [], soft: [] },
    );
  });
});

describe("Now live", () => {
  it("uses the production fingerprint keys, never the beta ones", () => {
    const keys = nowLiveKeys(fullTrain());
    assert.deepEqual(keys, {
      ios: { platform: "ios-store", build: "92" },
      android: { platform: "android-store", build: "95" },
      macos: { platform: "macos-store", build: "112" },
      web: { platform: "web", build: "c".repeat(12) },
    });
  });

  it("tells a support reporter only about the platforms their fix reached", () => {
    const { body, fingerprints, platforms } = nowLiveComment({
      train: fullTrain(),
      appPlatforms: ["web"],
      support: true,
    });
    assert.deepEqual(platforms, ["web"]);
    assert.match(body, /^Now live: drafto\.eu\. /);
    assert.ok(body.includes(PROGRESS_MARKER));
    assert.ok(body.includes(releasedMarker(900)));
    assert.deepEqual(fingerprints, [`<!-- now-live:web:${"c".repeat(12)} -->`]);
    assert.doesNotMatch(body, /train #900/, "the customer text never names the train");
  });

  it("gives a card every platform, without the progress marker", () => {
    const { body } = nowLiveComment({
      train: fullTrain(),
      appPlatforms: ["web", "mobile", "desktop"],
    });
    assert.match(body, /Released to production\*\* with release train #900/);
    assert.match(body, /App Store \(version 1\.8\.0, build 92\)/);
    assert.match(body, /Google Play \(version 1\.8\.0, build 95; rolling out/);
    assert.match(body, /Mac App Store \(version 0\.6\.0, build 112\)/);
    assert.match(body, /and drafto\.eu\./);
    assert.ok(!body.includes(PROGRESS_MARKER));
    assert.ok(body.includes("<!-- now-live:ios-store:92 -->"));
    assert.ok(body.includes("<!-- now-live:android-store:95 -->"));
    assert.ok(body.includes("<!-- now-live:macos-store:112 -->"));
  });

  it("drops the gradual-rollout wording when Google Play went straight to 100%", () => {
    const cardAndReleased = (android) => {
      const t = fullTrain({ stores: { ios: null, macos: null, web: null, android } });
      return {
        card: nowLiveComment({ train: t, appPlatforms: ["mobile"] }).body,
        released: releasedComment(t),
      };
    };
    const full = cardAndReleased({ rollout: 1 });
    assert.match(full.card, /Google Play \(version 1\.8\.0, build 95\)/);
    assert.doesNotMatch(full.card, /gradually/);
    assert.doesNotMatch(full.released, /keeps rising/);
    const partial = cardAndReleased({ rollout: 0.2, status: "inProgress" });
    assert.match(partial.card, /build 95; rolling out gradually/);
    assert.match(partial.released, /keeps rising/);
    const completed = cardAndReleased({ rollout: 0.2, status: "completed" });
    assert.match(completed.card, /Google Play \(version 1\.8\.0, build 95\)/);
    assert.doesNotMatch(completed.card, /gradually/);
    assert.doesNotMatch(completed.released, /keeps rising/);
  });

  it("closes out a card of an empty train", () => {
    const t = fullTrain({ platforms: { web: false, mobile: false, desktop: false } });
    const { body, fingerprints } = nowLiveComment({ train: t, appPlatforms: [] });
    assert.deepEqual(fingerprints, []);
    assert.match(body, /no app changes in this card/);
    assert.throws(() => trackLabel(t, "linux"));
  });
});

describe("finishing", () => {
  it("names the production tags", () => {
    assert.deepEqual(prodTagNames(fullTrain()), [
      `prod/web@${"c".repeat(12)}`,
      "prod/ios@1.8.0+92",
      "prod/android@1.8.0+95",
      "prod/macos@0.6.0+112",
    ]);
    assert.deepEqual(
      prodTagNames(fullTrain({ platforms: { web: false, mobile: false, desktop: true } })),
      ["prod/macos@0.6.0+112"],
    );
  });

  it("moves only the released apps' lastProd to the cut", () => {
    const lp = emptyTrainState().lastProd;
    lp.web.sha = "old";
    const out = applyRelease(
      lp,
      fullTrain({ platforms: { web: false, mobile: true, desktop: false } }),
      "T",
    );
    assert.equal(out.web.sha, "old");
    assert.deepEqual(out.mobile, {
      version: "1.8.0",
      iosVersion: "1.8.0",
      androidVersion: "1.8.0",
      sha: SHA,
      iosBuild: 92,
      androidVersionCode: 95,
      at: "T",
    });
    assert.equal(out.desktop.version, null);
    const all = applyRelease(lp, fullTrain(), "T");
    assert.deepEqual(all.web, { sha: SHA, deploymentId: "dpl_abc", at: "T" });
    assert.equal(all.desktop.macosBuild, 112);
  });

  it("keeps lastProd entries it doesn't know about", () => {
    const lp = emptyTrainState().lastProd;
    lp.newApp = { sha: "x", at: "Y" };
    const out = applyRelease(
      lp,
      fullTrain({ platforms: { web: false, mobile: true, desktop: false } }),
      "T",
    );
    assert.deepEqual(out.newApp, { sha: "x", at: "Y" });
    assert.equal(out.mobile.sha, SHA);
  });
});

describe("renderIssueBody", () => {
  it("carries the marker, the cards, candidates, gates and how to ship", () => {
    const t = fullTrain({
      state: "ready",
      cards: [12, 34],
      cardTitles: { 12: "feat: x", 34: "fix: y" },
      supportIssues: [56],
      supportTitles: { 56: "crash" },
      supportPlatforms: { 56: ["mobile"] },
      migrations: ["supabase/migrations/2026_x.sql"],
    });
    const body = renderIssueBody(t, {
      lastProd: emptyTrainState().lastProd,
      knobs: parseKnobs({}),
    });
    assert.ok(body.startsWith(BODY_MARKER));
    assert.match(body, /- #12 feat: x/);
    assert.match(body, /- #56 crash \(mobile\)/);
    assert.match(body, /\| iOS \| build 92 \| TestFlight \|/);
    assert.match(body, /https:\/\/drafto-abc\.vercel\.app/);
    assert.match(body, /`supabase\/migrations\/2026_x\.sql`/);
    assert.match(body, /prod-migrated/);
    assert.match(body, /drag this issue to \*\*Approved\*\*/i);
    assert.doesNotMatch(body, /DRY RUN/);
  });

  it("says 'closing out', not 'releasing', for a train closing with no app changes", () => {
    const t = fullTrain({
      state: "releasing",
      platforms: { web: false, mobile: false, desktop: false },
      approval: { at: "x", sha: "y", auto: "no-app-changes" },
    });
    const body = renderIssueBody(t, {
      lastProd: emptyTrainState().lastProd,
      knobs: parseKnobs({}),
    });
    assert.match(body, /\*\*State:\*\* closing out — no app changes/);
    assert.doesNotMatch(body, /the stores and drafto\.eu are being released/);
  });

  it("is deterministic, shows the dry-run banner and the empty-train hint", () => {
    const t = fullTrain({
      state: "collecting",
      platforms: { web: false, mobile: false, desktop: false },
    });
    const opts = {
      lastProd: emptyTrainState().lastProd,
      knobs: parseKnobs({ FACTORY_TRAIN_DRY_RUN: "1" }),
    };
    const a = renderIssueBody(t, opts);
    assert.equal(hashText(a), hashText(renderIssueBody(t, opts)));
    assert.match(a, /> \*\*DRY RUN\*\* — nothing is shipped/);
    assert.match(a, /The factory closes these cards out on its next tick, without a release/);
    assert.doesNotMatch(a, /close these cards out with an empty train/);
  });

  it("shows each mobile store's version when a bootstrap left them apart", () => {
    const t = fullTrain({ state: "collecting" });
    const lastProd = emptyTrainState().lastProd;
    lastProd.mobile = {
      ...lastProd.mobile,
      version: "1.7.1",
      iosVersion: "1.7.1",
      androidVersion: "1.7.0",
      iosBuild: 92,
      androidVersionCode: 88,
    };
    const split = renderIssueBody(t, { lastProd, knobs: parseKnobs({}) });
    assert.match(split, /\| iOS 1\.7\.1 \(92\), Android 1\.7\.0 \(88\) \|/);
    lastProd.mobile.androidVersion = "1.7.1";
    const same = renderIssueBody(t, { lastProd, knobs: parseKnobs({}) });
    assert.match(same, /\| 1\.7\.1 \(iOS 92, Android 88\) \|/);
  });

  it("shows an approved train's release status in CET, with what it waits on", () => {
    // The shape of train #974 on 13 Dec 2026.
    const t = fullTrain({
      approval: { at: "2026-12-12T23:03:32Z", sha: SHA },
      cutAt: "2026-12-12T22:45:12Z",
      migrations: ["supabase/migrations/2026_x.sql"],
      versions: { mobile: "1.8.1", desktop: "0.6.1" },
      candidates: {
        ios: { build: 93 },
        android: { versionCode: 101 },
        macos: { build: 117 },
        web: { deploymentId: "dpl_D1", url: "drafto-x.vercel.app" },
      },
      stores: {
        ios: {
          submittedAt: "2026-12-12T23:04:33Z",
          state: "READY_FOR_SALE",
          releasedAt: "2026-12-13T17:27:54Z",
          lastPollAt: "2026-12-13T17:27:54Z",
          phasedRelease: { state: "ACTIVE", currentDayNumber: 1 },
        },
        macos: { submittedAt: "2026-12-12T23:11:11Z", state: "IN_REVIEW" },
        android: { promotedAt: "2026-12-12T23:17:16Z", rollout: 0.2 },
        web: null,
      },
    });
    const rollouts = [
      {
        versionCode: 101,
        rollout: 0.2,
        startedAt: "2026-12-12T23:17:16Z",
        nextStepAt: "2026-12-13T23:17:16Z",
      },
    ];
    const opts = { lastProd: emptyTrainState().lastProd, knobs: parseKnobs({}), rollouts };
    const body = renderIssueBody(t, opts);
    assert.match(body, /\*\*Cut:\*\* `[0-9a-f]+` at 12 Dec 23:45 CET/);
    assert.match(body, /### Release status\n\n\| Platform \| Status \| Next \|/);
    assert.match(
      body,
      /\| iOS 1\.8\.1 \(build 93\) \| ✅ Live since 13 Dec 18:27 CET \(phased release\) \| Apple's 7-day phased release reaches every user about 19 Dec\. \|/,
    );
    assert.match(
      body,
      /\| Android 1\.8\.1 \(versionCode 101\) \| 🟡 20% of users since 13 Dec 00:17 CET \| 50% at 14 Dec 00:17 CET, then 100% at 15 Dec 00:17 CET/,
    );
    assert.match(
      body,
      /\| macOS 0\.6\.1 \(build 117\) \| 🔎 In App Review \(submitted 13 Dec 00:11 CET\) \| Apple decides; the factory checks every 30 min\. \|/,
    );
    assert.match(
      body,
      /\| Web \(drafto\.eu\) \| ⏸ Staged \(`dpl_D1`\) \| Promoted to drafto\.eu once macOS is live\. \|/,
    );
    assert.match(body, /\*\*Waiting on:\*\* Apple's review of macOS\./);
    assert.match(body, /\*\*State:\*\* releasing/);
    // The steps to approve are gone; the gates read as done.
    assert.doesNotMatch(body, /### How to ship/);
    assert.doesNotMatch(body, /\/cut/);
    assert.doesNotMatch(body, /### Rollout/);
    assert.match(body, /Migrations in this train \(pushed to production before approval\)/);
    assert.doesNotMatch(body, /prod-migrated/);
    // A poll that changes nothing shown leaves the body (and its hash) alone.
    const polled = structuredClone(t);
    polled.stores.macos.lastPollAt = "2026-12-13T19:55:02Z";
    assert.equal(hashText(renderIssueBody(polled, opts)), hashText(body));
  });

  it("words each App Store state and what comes next", () => {
    const row = (store, over = {}) =>
      renderIssueBody(fullTrain({ approval: { at: "a" }, stores: { ios: store }, ...over }), {
        knobs: parseKnobs({}),
      })
        .split("\n")
        .find((l) => l.startsWith("| iOS 1.8.0"));
    assert.match(
      row({ submittedAt: "2026-12-12T23:04:33Z", state: "WAITING_FOR_REVIEW" }),
      /⏳ Waiting for App Review \(submitted 13 Dec 00:04 CET\)/,
    );
    assert.match(
      row(undefined),
      /\| Not submitted yet \| The factory submits it for App Review\. \|/,
    );
    assert.match(row({ attempts: 2 }), /Submit failed 2×, retrying/);
    assert.match(
      row({ submittedAt: "x", state: "REJECTED" }, { state: "blocked", blockedPlatform: "ios" }),
      /❌ Rejected \(`REJECTED`\) \| See the \*\*Blocked\*\* comment below\./,
    );
    assert.match(
      row({ submittedAt: "x", state: "PENDING_DEVELOPER_RELEASE" }),
      /waiting for a manual release \| Press \*\*Release this version\*\* in App Store Connect\./,
    );
    assert.match(
      row({
        state: "READY_FOR_SALE",
        releasedAt: "2026-07-01T10:00:00Z",
        phasedRelease: { state: "PAUSED" },
      }),
      /Live since 1 Jul 12:00 CEST; phased release \*\*paused\*\* \| Resume it in App Store Connect, or with `resume-apple`\./,
    );
    const resumed = row({
      state: "READY_FOR_SALE",
      releasedAt: "2026-12-13T17:27:54Z",
      phasedRelease: { state: "ACTIVE", wasPaused: true },
    });
    assert.match(
      resumed,
      /resumed after a pause\) \| Apple's phased release continues from the day it paused/,
    );
    assert.doesNotMatch(resumed, /about \d+ Dec/);
    assert.match(
      row({ state: "READY_FOR_SALE", releasedAt: "2026-12-13T17:27:54Z", phasedRelease: null }),
      /✅ Live for every user since 13 Dec 18:27 CET \| — \|/,
    );
    assert.match(
      row({ submittedAt: "x", state: "PROCESSING_FOR_APP_STORE" }),
      /🔎 App Store Connect: `PROCESSING_FOR_APP_STORE` \|/,
    );
  });

  it("words each Play rollout state", () => {
    const row = (store, r) =>
      renderIssueBody(fullTrain({ approval: { at: "a" }, stores: { android: store } }), {
        knobs: parseKnobs({}),
        rollouts: r ? [{ versionCode: 95, ...r }] : [],
      })
        .split("\n")
        .find((l) => l.startsWith("| Android"));
    const promoted = { promotedAt: "2026-12-12T23:17:16Z", rollout: 0.2 };
    assert.match(row(undefined), /\| Not started \|/);
    assert.match(row({ attempts: 1 }), /Promote failed 1×, retrying/);
    assert.match(
      row(promoted, { rollout: 0.2, halted: true }),
      /⛔ Halted at 20% \| Resume it in the Play Console\./,
    );
    assert.match(
      row(promoted, { rollout: 0.2, supersededAt: "x", nextStepAt: "y" }),
      /Replaced on the production track at 20% \| — \|/,
    );
    assert.match(
      row(promoted, { rollout: 1, completedAt: "x", lastStepAt: "2026-12-15T00:00:00Z" }),
      /✅ 100% of users since 15 Dec 01:00 CET/,
    );
    assert.match(
      row(promoted, {
        rollout: 0.5,
        lastStepAt: "2026-12-13T23:20:00Z",
        nextStepAt: "2026-12-14T23:20:00Z",
      }),
      /🟡 50% of users since 14 Dec 00:20 CET \| 100% at 15 Dec 00:20 CET \(each on the first tick after that time\)\. \|/,
    );
    // halt-android sets halted and haltPending together; until the lane runs
    // (or after it gives up) users still get the rollout.
    assert.match(
      row(promoted, { rollout: 0.2, halted: true, haltPending: true }),
      /🟡 20% of users; halt queued \| The factory halts it on the next tick\./,
    );
    assert.match(
      row(promoted, { rollout: 0.2, halted: true, haltPending: false, haltFailed: true }),
      /⚠️ 20% of users; \*\*the halt failed\*\* \| Halt it in the Play Console/,
    );
    assert.match(row(promoted, { rollout: 0.2, stalled: true }), /keeps failing/);
  });

  it("shows the web promote, then the released train", () => {
    const live = {
      ios: { state: "READY_FOR_SALE", releasedAt: "2026-12-14T08:00:00Z" },
      macos: { state: "READY_FOR_SALE", releasedAt: "2026-12-14T09:00:00Z" },
      android: { promotedAt: "2026-12-12T23:17:16Z", rollout: 0.5 },
    };
    const opts = {
      knobs: parseKnobs({}),
      rollouts: [{ versionCode: 95, rollout: 0.5, nextStepAt: "2026-12-14T23:17:16Z" }],
    };
    const promoting = renderIssueBody(fullTrain({ approval: { at: "a" }, stores: live }), opts);
    assert.match(
      promoting,
      /\| Web \(drafto\.eu\) \| Promoting to drafto\.eu \| On the next tick\. \|/,
    );
    assert.match(promoting, /\*\*Waiting on:\*\* the drafto\.eu promote\./);
    assert.match(promoting, /\*\*State:\*\* releasing/);

    const done = renderIssueBody(
      fullTrain({
        approval: { at: "a" },
        stores: { ...live, web: { promotedAt: "2026-12-14T09:05:00Z" } },
      }),
      opts,
    );
    assert.match(done, /\*\*State:\*\* released — every platform is live/);
    assert.match(done, /✅ Live on drafto\.eu since 14 Dec 10:05 CET/);
    assert.match(
      done,
      /\*\*Waiting on:\*\* nothing: every platform is live; Google Play keeps rolling out on its schedule\./,
    );

    const stalled = renderIssueBody(
      fullTrain({
        approval: { at: "a" },
        stores: { ...live, web: { promotedAt: "2026-12-14T09:05:00Z" } },
      }),
      { ...opts, rollouts: [{ versionCode: 95, rollout: 0.5, stalled: true }] },
    );
    assert.match(
      stalled,
      /\*\*Waiting on:\*\* nothing: every platform is live; the Google Play rollout is stalled \(`retry` steps it again\)\./,
    );
    assert.doesNotMatch(stalled, /keeps rolling out/);

    const failed = renderIssueBody(
      fullTrain({ approval: { at: "a" }, stores: live, state: "blocked", blockedPlatform: "web" }),
      opts,
    );
    assert.match(failed, /❌ The promote failed \| See the \*\*Blocked\*\* comment below\./);
    assert.match(failed, /\*\*State:\*\* blocked/);
  });

  it("formats times in the operator's zone, CET or CEST", () => {
    assert.equal(fmtTime("2026-12-13T17:27:54Z"), "13 Dec 18:27 CET");
    assert.equal(fmtTime("2026-07-13T17:27:54Z"), "13 Jul 19:27 CEST");
    assert.equal(fmtTime(null), "?");
    assert.equal(fmtTime("garbage"), "?");
    assert.equal(fmtDate("2026-12-19T17:27:54Z"), "19 Dec");
  });

  it("writes the ready and blocked comments with the recovery commands", () => {
    const t = fullTrain({ state: "ready", migrations: ["m.sql"] });
    const ready = readyComment(t);
    assert.match(ready, /TestFlight build 92/);
    assert.match(ready, /versionCode 95/);
    assert.match(ready, /production database/);
    assert.match(ready, /prod-migrated/);
    assert.match(ready, /drag this issue to \*\*Approved\*\*/);
    const blocked = blockedComment({
      ...t,
      state: "blocked",
      blockedFrom: "building",
      blockedReason: "boom",
    });
    assert.match(blocked, /blocked\*\* \(in `building`\): boom/);
    assert.match(blocked, /release-train\.mjs retry/);
    assert.match(blocked, /drag this issue back to \*\*On Beta\*\*/);
    assert.match(blocked, /reset-train`, then close this issue/);
    const approvedBlocked = blockedComment({
      ...t,
      blockedFrom: "releasing",
      blockedReason: "x",
      approval: { at: "a" },
    });
    assert.match(approvedBlocked, /can't be re-cut/);
    assert.match(
      approvedBlocked,
      /factory:pause`\), run `[^`]*reset-train`, then `[^`]*bootstrap`/,
    );
    assert.match(approvedBlocked, /factory:resume/);
  });
});

describe("Play refusals", () => {
  it("reads play_release.rb's final refusals for exactly that version code", () => {
    const log = (msg) => `[12:00:00]: Driving the lane\n[12:00:01]: [!] ${msg}\n`;
    assert.equal(
      playRefusal(
        log("Version code 95 is not on the production track — there is nothing to halt"),
        95,
      ),
      "not-on-track",
    );
    assert.equal(
      playRefusal(log("Version code 95 is not on the production track — promote it first"), "95"),
      "not-on-track",
    );
    assert.equal(
      playRefusal(log("Version code 95 is only a draft on production — no user has it"), 95),
      "draft",
    );
    assert.equal(
      playRefusal(log("Version code 95 is a draft on production — promote it"), 95),
      "draft",
    );
    assert.equal(
      playRefusal(log("Version code 95 is halted on production. Resuming"), 95),
      "halted",
    );
    assert.equal(
      playRefusal(log("Version code 95 is already rolled out to everyone (completed)"), 95),
      "completed",
    );
  });

  it("is null for another version code, any other failure, or no code", () => {
    const notOnTrack = "Version code 95 is not on the production track";
    assert.equal(playRefusal(notOnTrack, 9), null);
    assert.equal(playRefusal(notOnTrack, 950), null);
    assert.equal(playRefusal("Google Api Error: 503 backendError", 95), null);
    assert.equal(playRefusal("", 95), null);
    assert.equal(playRefusal(notOnTrack, "x"), null);
  });
});

describe("gate labels", () => {
  it("cover the migrations and the config.toml at the cut, or nothing when the gate doesn't apply", () => {
    assert.deepEqual(GATE_LABELS, ["prod-migrated", "hosted-config-applied"]);
    const none = gateCoverage(fullTrain());
    assert.deepEqual(none, { "prod-migrated": null, "hosted-config-applied": null });
    const one = gateCoverage(fullTrain({ migrations: ["supabase/migrations/1_a.sql"] }));
    const same = gateCoverage(fullTrain({ migrations: ["supabase/migrations/1_a.sql"] }));
    const two = gateCoverage(
      fullTrain({ migrations: ["supabase/migrations/2_b.sql", "supabase/migrations/1_a.sql"] }),
    );
    assert.equal(one["prod-migrated"], same["prod-migrated"]);
    assert.notEqual(one["prod-migrated"], two["prod-migrated"]);
    const twoSorted = gateCoverage(
      fullTrain({ migrations: ["supabase/migrations/1_a.sql", "supabase/migrations/2_b.sql"] }),
    );
    assert.equal(two["prod-migrated"], twoSorted["prod-migrated"], "the order doesn't matter");
    assert.equal(
      gateCoverage(fullTrain({ hostedConfig: true, hostedConfigHash: "abc" }))[
        "hosted-config-applied"
      ],
      "abc",
    );
  });

  it("cover the migrations' SQL, not only their names, when the cut recorded it", () => {
    const names = ["supabase/migrations/1_a.sql"];
    const v1 = gateCoverage(fullTrain({ migrations: names, migrationsHash: "sql-v1" }));
    const v2 = gateCoverage(fullTrain({ migrations: names, migrationsHash: "sql-v2" }));
    assert.equal(v1["prod-migrated"], "sql-v1");
    assert.notEqual(v1["prod-migrated"], v2["prod-migrated"], "same name, edited SQL");
    // A train saved before migrationsHash existed still gets a names hash.
    assert.equal(
      gateCoverage(fullTrain({ migrations: names }))["prod-migrated"],
      gateCoverage(fullTrain({ migrations: names, migrationsHash: null }))["prod-migrated"],
    );
    assert.equal(gateCoverage(fullTrain({ migrationsHash: "stale" }))["prod-migrated"], null);
  });

  it("take the PRs' own hosted-config-applied, only when each is current and the cut matches", () => {
    const pr = (number, o = {}) => ({
      number,
      labels: ["hosted-config-applied"],
      labelledAt: 2,
      changedAt: 1,
      ...o,
    });
    const vouch = (...prs) => configVouchers({ prs, cutMatches: true });
    assert.deepEqual(vouch(pr(42), pr(41), pr(42)), [41, 42]);
    assert.deepEqual(vouch(pr(42), pr(41, { labels: [] })), []);
    assert.deepEqual(vouch(pr(42), null), []);
    assert.deepEqual(vouch(pr(42, { changedAt: 3 })), [], "labelled before the last change");
    assert.deepEqual(vouch(pr(42, { labelledAt: null })), []);
    assert.deepEqual(vouch(pr(42, { changedAt: null })), []);
    assert.deepEqual(vouch(), []);
    assert.deepEqual(configVouchers({ prs: [pr(42)], cutMatches: false }), []);
  });

  it("don't ask for hosted-config-applied again once the PRs vouch for the cut", () => {
    const t = fullTrain({ hostedConfig: true, hostedConfigPrs: [41] });
    assert.deepEqual(unmetGates({ train: t, labels: [] }), []);
    assert.equal(unmetGates({ train: { ...t, hostedConfigPrs: [] }, labels: [] }).length, 1);
    assert.equal(unmetGates({ train: { ...t, hostedConfigPrs: null }, labels: [] }).length, 1);
    assert.match(staleGateComment("hosted-config-applied", t), /Nothing to do: .* on #41/);
  });

  it("explain a label the train took off, and an issue moved back from Approved", () => {
    const t = fullTrain({
      migrations: ["supabase/migrations/1_a.sql", "supabase/migrations/2_b.sql"],
    });
    const mig = staleGateComment("prod-migrated", t);
    assert.match(mig, /Removed `prod-migrated`/);
    assert.match(mig, /- `supabase\/migrations\/2_b\.sql`/);
    assert.match(mig, /then add `prod-migrated` again/);
    assert.match(staleGateComment("hosted-config-applied", t), /supabase\/config\.toml/);
    assert.match(earlyApprovalComment(), /Moved back to On Beta/);
    assert.match(haltFailedComment(95, 3), /versionCode 95 failed 3 times.*Play Console/s);
    assert.match(haltFailedComment(95, 3), /release-train\.mjs retry/);
    const stuck = rolloutStalledComment(95, 0.2, 3);
    assert.match(stuck, /versionCode 95 is stuck at 20%:\*\* raising it failed 3 times/);
    assert.match(stuck, /Play Console.*release-train\.mjs retry/s);
  });

  it("say auto-assignment was turned off only when it was", () => {
    const off = driftComment();
    assert.equal(driftComment({ stillOn: false }), off);
    assert.match(off, /was back on/);
    assert.match(off, /turned it off again/);
    const on = driftComment({ stillOn: true });
    assert.match(on, /auto-assignment is ON, and the factory could not turn it off/);
    assert.match(on, /may go to drafto\.eu without approval/);
    assert.match(on, /vercel-release\.mjs ensure-staged/);
    assert.doesNotMatch(on, /turned it off again/);
  });
});

describe("the factory's version-bump commits never ship a platform", () => {
  const bump = {
    sha: "b",
    body: "chore(release): mobile 1.7.2, desktop 0.5.2\n\nCo-Authored-By: x",
    files: ["apps/mobile/package.json", "apps/desktop/package.json"],
  };
  it("recognises a bump commit by its title and its files", () => {
    assert.equal(isVersionBumpCommit(bump), true);
    assert.equal(
      isVersionBumpCommit({
        subject: "chore(release): mobile 1.8.0",
        files: ["apps/mobile/package.json"],
      }),
      true,
    );
    assert.equal(
      isVersionBumpCommit({ ...bump, files: [...bump.files, "apps/mobile/src/a.ts"] }),
      false,
    );
    assert.equal(isVersionBumpCommit({ ...bump, body: "chore: bump deps" }), false);
    assert.equal(isVersionBumpCommit({ ...bump, files: [] }), false);
    assert.equal(isVersionBumpCommit(null), false);
  });

  it("leaves bump commits out of the train's files, per platform range", () => {
    const commits = [
      bump,
      { sha: "m", body: "fix: m", files: ["apps/mobile/a.ts"] },
      { sha: "w", body: "fix: w", files: ["apps/web/b.ts", "apps/mobile/a.ts"] },
    ];
    const files = trainFilesFromCommits(commits, {
      web: new Set(["b", "m", "w"]),
      mobile: new Set(["b", "m"]),
      desktop: new Set(["b"]),
    });
    assert.deepEqual(files, {
      web: ["apps/mobile/a.ts", "apps/web/b.ts"],
      mobile: ["apps/mobile/a.ts"],
      desktop: [],
    });
    assert.deepEqual(trainPlatforms(files), { web: true, mobile: true, desktop: false });
  });
});
