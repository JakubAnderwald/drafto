import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  derivePlatforms,
  deriveVerifyPlatforms,
  platformsToLanes,
  assertBetaOnly,
  resolveLaneRoot,
  assertDesktopDeps,
  laneShellScript,
  laneLogPath,
  dispatchLanes,
  DESKTOP_ROOT_DEFAULT,
  parseReleaseIssues,
  laneNeedsRebuild,
  laneRebuildTriggers,
  assertTrainStoreLane,
  TRAIN_ROLLOUT_RE,
  _setSpawnForTests,
} from "../lib/dispatch-release.mjs";

afterEach(() => _setSpawnForTests(null));

// A throwaway checkout for the desktop dependency check. `react` and `rnm` are
// the installed node_modules versions, `declared` is the react-native-macos pin
// in apps/desktop/package.json. Pass null for any of them to leave that
// package.json out entirely. The defaults are a healthy, freshly installed root.
function fakeCheckout({ react = "19.2.8", rnm = "0.83.0", declared = "0.83.0" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "drafto-desktop-root-"));
  const write = (rel, json) => {
    const dir = join(root, ...rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(json));
  };
  if (react !== null) write(["node_modules", "react"], { name: "react", version: react });
  if (rnm !== null) {
    write(["node_modules", "react-native-macos"], { name: "react-native-macos", version: rnm });
  }
  if (declared !== null) {
    write(["apps", "desktop"], {
      name: "@drafto/desktop",
      dependencies: { react: "19.2.8", "react-native-macos": declared },
    });
  }
  return root;
}

describe("derivePlatforms", () => {
  it("maps apps/* prefixes to platforms", () => {
    assert.deepEqual(derivePlatforms("apps/mobile/src/x.ts"), {
      mobile: true,
      desktop: false,
      web: false,
    });
    assert.deepEqual(derivePlatforms("apps/desktop/src/x.ts"), {
      mobile: false,
      desktop: true,
      web: false,
    });
    assert.deepEqual(derivePlatforms("apps/web/src/x.ts"), {
      mobile: false,
      desktop: false,
      web: true,
    });
  });

  it("treats packages/shared as both native platforms", () => {
    assert.deepEqual(derivePlatforms("packages/shared/src/x.ts"), {
      mobile: true,
      desktop: true,
      web: false,
    });
  });

  it("handles a mixed multi-line diff", () => {
    const diff = "apps/web/a.ts\napps/mobile/b.ts\ndocs/x.md\n";
    assert.deepEqual(derivePlatforms(diff), { mobile: true, desktop: false, web: true });
  });

  it("returns all-false for an empty / non-app diff", () => {
    assert.deepEqual(derivePlatforms(""), { mobile: false, desktop: false, web: false });
    assert.deepEqual(derivePlatforms("scripts/x.mjs\ndocs/y.md"), {
      mobile: false,
      desktop: false,
      web: false,
    });
  });
});

// The verification stage's variant (ADR-0053, 5C): packages/shared/ reaches the
// web app too. derivePlatforms above must stay exactly as it is.
describe("deriveVerifyPlatforms", () => {
  it("counts a packages/shared/-only diff as web, flagged webViaShared", () => {
    assert.deepEqual(deriveVerifyPlatforms("packages/shared/src/x.ts\n"), {
      mobile: true,
      desktop: true,
      web: true,
      webViaShared: true,
    });
    // The plain derivation of the same diff is unchanged.
    assert.deepEqual(derivePlatforms("packages/shared/src/x.ts\n"), {
      mobile: true,
      desktop: true,
      web: false,
    });
  });

  it("is web without webViaShared when apps/web/ changed too (either order)", () => {
    for (const diff of [
      "apps/web/a.ts\npackages/shared/b.ts",
      "packages/shared/b.ts\napps/web/a.ts",
      "apps/web/a.ts",
    ]) {
      assert.equal(deriveVerifyPlatforms(diff).web, true, diff);
      assert.equal(deriveVerifyPlatforms(diff).webViaShared, false, diff);
    }
  });

  it("agrees with derivePlatforms on mobile and desktop, and on web without shared", () => {
    for (const diff of [
      "",
      "scripts/x.mjs\ndocs/y.md",
      "apps/mobile/a.ts",
      "apps/desktop/a.ts",
      "apps/web/a.ts\napps/mobile/b.ts\ndocs/x.md\n",
      "packages/shared/a.ts\napps/mobile/b.ts",
      "  packages/shared/padded.ts  ",
    ]) {
      const plain = derivePlatforms(diff);
      const v = deriveVerifyPlatforms(diff);
      assert.equal(v.mobile, plain.mobile, diff);
      assert.equal(v.desktop, plain.desktop, diff);
      if (!v.webViaShared) assert.equal(v.web, plain.web, diff);
      assert.deepEqual(Object.keys(v), ["mobile", "desktop", "web", "webViaShared"]);
    }
    assert.equal(deriveVerifyPlatforms("  packages/shared/padded.ts  ").webViaShared, true);
  });

  it("is all-false for an empty, missing or unrelated diff", () => {
    const none = { mobile: false, desktop: false, web: false, webViaShared: false };
    assert.deepEqual(deriveVerifyPlatforms(""), none);
    assert.deepEqual(deriveVerifyPlatforms(undefined), none);
    // A path that merely contains the words, not under packages/shared/.
    assert.deepEqual(deriveVerifyPlatforms("docs/packages/shared/x.md\nscripts/x.mjs"), none);
  });
});

describe("derive-platforms CLI", () => {
  const CLI = fileURLToPath(new URL("../lib/dispatch-release.mjs", import.meta.url));
  const run = (args, input) => spawnSync("node", [CLI, ...args], { encoding: "utf8", input });

  it("prints derivePlatforms, byte for byte as before, without --verify", () => {
    for (const diff of ["packages/shared/a.ts\n", "apps/web/a.ts\napps/mobile/b.ts\n", ""]) {
      const r = run(["derive-platforms", "--diff-file", "-"], diff);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, JSON.stringify(derivePlatforms(diff), null, 2) + "\n");
      assert.doesNotMatch(r.stdout, /webViaShared/);
    }
    const r = run(["derive-platforms", "--diff", "packages/shared/a.ts"]);
    assert.equal(r.stdout, '{\n  "mobile": true,\n  "desktop": true,\n  "web": false\n}\n');
  });

  it("prints the verification variant with --verify, wherever the flag sits", () => {
    for (const args of [
      ["derive-platforms", "--verify", "--diff-file", "-"],
      ["derive-platforms", "--diff-file", "-", "--verify"],
    ]) {
      const r = run(args, "packages/shared/a.ts\n");
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), {
        mobile: true,
        desktop: true,
        web: true,
        webViaShared: true,
      });
    }
  });

  it("refuses --verify on any other subcommand (a dispatch never builds from it)", () => {
    const r = run(["dispatch", "--verify", "--platforms", "mobile", "--dry-run"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--verify is only valid with derive-platforms/);
    assert.equal(r.stdout, "");
  });
});

describe("platformsToLanes", () => {
  it("mobile → apps/mobile pnpm release:beta:all", () => {
    assert.deepEqual(platformsToLanes({ mobile: true }), [
      { id: "mobile", cwd: "apps/mobile", command: "pnpm", args: ["release:beta:all"] },
    ]);
  });
  it("desktop → apps/desktop pnpm release:beta", () => {
    assert.deepEqual(platformsToLanes({ desktop: true }), [
      { id: "desktop", cwd: "apps/desktop", command: "pnpm", args: ["release:beta"] },
    ]);
  });
  it("both native → two lanes", () => {
    assert.equal(platformsToLanes({ mobile: true, desktop: true }).length, 2);
  });
  it("web-only → no lanes (Vercel deploys main)", () => {
    assert.deepEqual(platformsToLanes({ web: true }), []);
    assert.deepEqual(platformsToLanes({}), []);
  });
});

describe("assertBetaOnly (prod-never invariant)", () => {
  it("allows the real beta lanes", () => {
    for (const lane of platformsToLanes({ mobile: true, desktop: true })) {
      assert.doesNotThrow(() => assertBetaOnly(lane));
    }
  });
  it("throws on any production lane", () => {
    assert.throws(
      () => assertBetaOnly({ command: "pnpm", args: ["release:prod:ios"] }),
      /non-beta/,
    );
    assert.throws(
      () => assertBetaOnly({ command: "pnpm", args: ["release:production"] }),
      /non-beta/,
    );
    assert.throws(
      () => assertBetaOnly({ command: "bundle", args: ["exec", "fastlane", "mac", "production"] }),
      /non-beta/,
    );
    // No platform token — both Fastfiles declare a default_platform, so this runs
    // the real lane (apps/desktop defaults to :mac).
    assert.throws(
      () => assertBetaOnly({ command: "bundle", args: ["exec", "fastlane", "production"] }),
      /non-beta/,
    );
  });

  it("PrimeTestLab 11035 release: throws on the Play closed-testing (alpha) lane", () => {
    assert.throws(
      () => assertBetaOnly({ command: "pnpm", args: ["release:alpha:android"] }),
      /non-beta/,
    );
    assert.throws(
      () => assertBetaOnly({ command: "bundle", args: ["exec", "fastlane", "android", "alpha"] }),
      /non-beta/,
    );
    // Android is the mobile Fastfile's default_platform.
    assert.throws(
      () => assertBetaOnly({ command: "bundle", args: ["exec", "fastlane", "alpha"] }),
      /non-beta/,
    );
  });

  // `promote` submits an ALREADY-UPLOADED TestFlight build for App Review. It
  // does not build, so it is fast and cheap to invoke — and it is the single most
  // consequential lane in the repo, because it puts the app in front of Apple's
  // reviewers and (on approval) the public. `/release:prod\b/` does NOT match
  // "release:promote" (there is no `d` in promote), so these spellings needed
  // their own patterns; all four must be refused.
  it("throws on every promote spelling (App Review submission is human-only)", () => {
    for (const lane of [
      { command: "pnpm", args: ["release:promote:ios"] },
      { command: "pnpm", args: ["release:promote"] },
      { command: "bundle", args: ["exec", "fastlane", "ios", "promote"] },
      { command: "bundle", args: ["exec", "fastlane", "mac", "promote"] },
      // With explicit lane options, as an operator would type it by hand.
      { command: "bundle", args: ["exec", "fastlane", "ios", "promote", "build_number:42"] },
      // No platform token: both Fastfiles declare a default_platform, so this is
      // a real submission (apps/desktop defaults to :mac).
      { command: "bundle", args: ["exec", "fastlane", "promote"] },
    ]) {
      assert.throws(
        () => assertBetaOnly(lane),
        /non-beta/,
        `must refuse: ${lane.command} ${lane.args.join(" ")}`,
      );
    }
  });

  it("still allows the beta lanes the promote patterns sit next to", () => {
    for (const lane of [
      { command: "pnpm", args: ["release:beta"] },
      { command: "pnpm", args: ["release:beta:all"] },
      { command: "bundle", args: ["exec", "fastlane", "mac", "beta"] },
    ]) {
      assert.doesNotThrow(() => assertBetaOnly(lane));
    }
  });
  it("throws on the store-screenshot upload lanes", () => {
    for (const args of [["store:screenshots:upload:ios"], ["store:screenshots:upload"]]) {
      assert.throws(() => assertBetaOnly({ command: "pnpm", args }), /non-beta/);
    }
    for (const platform of ["ios", "mac"]) {
      assert.throws(
        () =>
          assertBetaOnly({
            command: "bundle",
            args: ["exec", "fastlane", platform, "upload_screenshots"],
          }),
        /non-beta/,
      );
    }
  });
});

describe("dispatch-premerge CLI", () => {
  const CLI = fileURLToPath(new URL("../lib/dispatch-release.mjs", import.meta.url));
  const run = (args) => spawnSync("node", [CLI, ...args], { encoding: "utf8" });

  it("requires --issue (the card the build belongs to)", () => {
    const r = run(["dispatch-premerge", "--platforms", "mobile", "--dry-run"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /requires --issue/);
  });

  it("dry-runs a mobile lane without spawning anything", () => {
    const r = run([
      "dispatch-premerge",
      "--platforms",
      "mobile",
      "--issue",
      "463",
      "--pr",
      "591",
      "--sha",
      "abc123",
      "--dry-run",
    ]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.dispatched.map((d) => d.id),
      ["mobile"],
    );
    assert.deepEqual(out.skipped, []);
  });

  it("refuses a desktop lane whose root has a stale install, even in the CLI", () => {
    const stale = fakeCheckout({ react: "19.1.4", rnm: "0.81.9" });
    try {
      const r = run([
        "dispatch-premerge",
        "--platforms",
        "desktop",
        "--desktop-root",
        stale,
        "--issue",
        "463",
        "--dry-run",
      ]);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.deepEqual(out.dispatched, []);
      assert.equal(out.skipped[0].id, "desktop");
    } finally {
      rmSync(stale, { recursive: true, force: true });
    }
  });

  it("keeps the legacy `dispatch` subcommand working", () => {
    const r = run(["dispatch", "--platforms", "mobile", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      JSON.parse(r.stdout).dispatched.map((d) => d.id),
      ["mobile"],
    );
  });
});

describe("dispatch --release-issues (nightly support runner, ADR-0042)", () => {
  const CLI = fileURLToPath(new URL("../lib/dispatch-release.mjs", import.meta.url));
  const run = (args) => spawnSync("node", [CLI, ...args], { encoding: "utf8" });

  it("normalises the CSV: numbers only, de-duplicated, sorted", () => {
    assert.equal(parseReleaseIssues("661, 658,661"), "658,661");
    assert.equal(parseReleaseIssues("7"), "7");
  });

  it("rejects anything that is not a list of issue numbers", () => {
    for (const bad of ["", " , ", "658;rm -rf", "#658", "0", "65a", "658,-1", undefined]) {
      assert.throws(
        () => parseReleaseIssues(bad),
        /comma-separated list of issue numbers/,
        String(bad),
      );
    }
  });

  it("hands the issues to the lane as DRAFTO_RELEASE_ISSUES", () => {
    const r = run([
      "dispatch",
      "--platforms",
      "mobile",
      "--release-issues",
      "661,658",
      "--dry-run",
    ]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.dispatched.map((d) => [d.id, d.releaseIssues]),
      [["mobile", "658,661"]],
    );
  });

  it("passes the env to the real spawn path (not just the dry-run echo)", async () => {
    const seen = [];
    _setSpawnForTests(async (lane, opts) => {
      seen.push([lane.id, opts.laneEnv]);
      return { ok: true, pid: 4242, logPath: "/tmp/x.log", exitPath: "/tmp/x.log.exit" };
    });
    const out = await dispatchLanes({
      platforms: { mobile: true },
      laneEnv: { DRAFTO_RELEASE_ISSUES: "658" },
    });
    assert.deepEqual(seen, [["mobile", { DRAFTO_RELEASE_ISSUES: "658" }]]);
    assert.equal(out.dispatched[0].releaseIssues, "658");
  });

  it("fails the whole dispatch on a malformed list — nothing is spawned", () => {
    const r = run([
      "dispatch",
      "--platforms",
      "mobile",
      "--release-issues",
      "658,abc",
      "--dry-run",
    ]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /comma-separated list of issue numbers/);
    assert.equal(r.stdout, "");
  });

  it("omits the env entirely when the flag is absent (factory --release is unchanged)", () => {
    const r = run(["dispatch", "--platforms", "mobile", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).dispatched[0].releaseIssues, undefined);
  });
});

describe("resolveLaneRoot (desktop builds from its own root)", () => {
  const mobile = { id: "mobile" };
  const desktop = { id: "desktop" };

  it("keeps non-desktop lanes on repoRoot", () => {
    assert.equal(resolveLaneRoot(mobile, { repoRoot: "/repo", env: {} }), "/repo");
  });

  it("sends desktop to the default desktop root, not repoRoot", () => {
    const root = resolveLaneRoot(desktop, { repoRoot: "/factory-checkout", env: {} });
    assert.equal(root, DESKTOP_ROOT_DEFAULT);
    assert.notEqual(root, "/factory-checkout");
  });

  it("prefers an explicit desktopRoot over the env and the default", () => {
    const root = resolveLaneRoot(desktop, {
      repoRoot: "/repo",
      desktopRoot: "/explicit",
      env: { DRAFTO_DESKTOP_BUILD_ROOT: "/from-env" },
    });
    assert.equal(root, "/explicit");
  });

  it("falls back to DRAFTO_DESKTOP_BUILD_ROOT when no explicit root is given", () => {
    const root = resolveLaneRoot(desktop, {
      repoRoot: "/repo",
      env: { DRAFTO_DESKTOP_BUILD_ROOT: "/from-env" },
    });
    assert.equal(root, "/from-env");
  });
});

describe("assertDesktopDeps", () => {
  const withRoot = (opts, fn) => {
    const root = fakeCheckout(opts);
    try {
      fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("accepts the declared react-native-macos with React 19.2.x and returns the versions", () => {
    withRoot({}, (root) =>
      assert.deepEqual(assertDesktopDeps(root), { reactNativeMacos: "0.83.0", react: "19.2.8" }),
    );
  });

  it("refuses the old fossil (react-native-macos 0.81 on React 19.1.4)", () => {
    withRoot({ react: "19.1.4", rnm: "0.81.9" }, (root) =>
      assert.throws(() => assertDesktopDeps(root), /pnpm install/),
    );
  });

  it("refuses React 19.1.4 even when react-native-macos matches", () => {
    withRoot({ react: "19.1.4" }, (root) =>
      assert.throws(() => assertDesktopDeps(root), /React 19\.1\.4 is not 19\.2\.x.*pnpm install/),
    );
  });

  it("refuses an installed react-native-macos that differs from the declared pin", () => {
    withRoot({ rnm: "0.83.1" }, (root) =>
      assert.throws(
        () => assertDesktopDeps(root),
        /react-native-macos 0\.83\.1 does not match the 0\.83\.0.*pnpm install/,
      ),
    );
  });

  it("refuses a range declaration that the installed version only satisfies", () => {
    withRoot({ declared: "^0.83.0" }, (root) =>
      assert.throws(() => assertDesktopDeps(root), /does not match the \^0\.83\.0/),
    );
  });

  it("refuses a root with no installed react", () => {
    withRoot({ react: null }, (root) =>
      assert.throws(
        () => assertDesktopDeps(root),
        /no readable .*node_modules\/react\/package\.json.*pnpm install/,
      ),
    );
  });

  it("refuses a root with no installed react-native-macos", () => {
    withRoot({ rnm: null }, (root) =>
      assert.throws(
        () => assertDesktopDeps(root),
        /no readable .*node_modules\/react-native-macos\/package\.json.*pnpm install/,
      ),
    );
  });

  it("refuses a root with no apps/desktop/package.json", () => {
    withRoot({ declared: null }, (root) =>
      assert.throws(
        () => assertDesktopDeps(root),
        /no readable .*apps\/desktop\/package\.json.*drafto checkout/,
      ),
    );
  });

  it("never mentions the retired fossil in a refusal", () => {
    withRoot({ react: "19.1.4", rnm: "0.81.9" }, (root) =>
      assert.throws(
        () => assertDesktopDeps(root),
        (err) => !/fossil/i.test(err.message),
      ),
    );
  });
});

describe("dispatchLanes (mocked spawn — no real Fastlane)", () => {
  it("spawns the mobile lane in apps/mobile under repoRoot", async () => {
    const calls = [];
    _setSpawnForTests((lane, opts) => calls.push({ lane, opts }));
    const out = await dispatchLanes({ repoRoot: "/repo", diffFiles: "apps/mobile/x.ts" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].lane.id, "mobile");
    assert.deepEqual(calls[0].lane.args, ["release:beta:all"]);
    assert.equal(calls[0].opts.repoRoot, "/repo");
    assert.deepEqual(
      out.dispatched.map((d) => d.id),
      ["mobile"],
    );
  });

  it("dispatches both native lanes for packages/shared changes", async () => {
    const desktopRoot = fakeCheckout();
    try {
      const calls = [];
      _setSpawnForTests((lane) => calls.push(lane.id));
      const out = await dispatchLanes({
        repoRoot: ".",
        desktopRoot,
        diffFiles: "packages/shared/x.ts",
      });
      assert.deepEqual(calls.sort(), ["desktop", "mobile"]);
      assert.equal(out.dispatched.length, 2);
      assert.deepEqual(out.skipped, []);
    } finally {
      rmSync(desktopRoot, { recursive: true, force: true });
    }
  });

  it("builds desktop from the desktop root, mobile from repoRoot", async () => {
    const desktopRoot = fakeCheckout();
    try {
      const roots = {};
      _setSpawnForTests((lane, opts) => (roots[lane.id] = opts.repoRoot));
      await dispatchLanes({
        repoRoot: "/factory-checkout",
        desktopRoot,
        diffFiles: "packages/shared/x.ts",
      });
      assert.equal(roots.mobile, "/factory-checkout");
      assert.equal(roots.desktop, desktopRoot);
    } finally {
      rmSync(desktopRoot, { recursive: true, force: true });
    }
  });

  it("skips only the desktop lane when its root has a stale install", async () => {
    const stale = fakeCheckout({ react: "19.1.4", rnm: "0.81.9" });
    try {
      const calls = [];
      _setSpawnForTests((lane) => calls.push(lane.id));
      const out = await dispatchLanes({
        repoRoot: "/repo",
        desktopRoot: stale,
        diffFiles: "packages/shared/x.ts",
      });
      // The mobile beta still ships; desktop is refused with a reason.
      assert.deepEqual(calls, ["mobile"]);
      assert.deepEqual(
        out.dispatched.map((d) => d.id),
        ["mobile"],
      );
      assert.equal(out.skipped.length, 1);
      assert.equal(out.skipped[0].id, "desktop");
      assert.equal(out.skipped[0].root, stale);
      assert.match(
        out.skipped[0].reason,
        /react-native-macos 0\.81\.9 does not match.*pnpm install/,
      );
    } finally {
      rmSync(stale, { recursive: true, force: true });
    }
  });

  it("dispatches nothing for a web-only change", async () => {
    const calls = [];
    _setSpawnForTests(() => calls.push(1));
    const out = await dispatchLanes({ diffFiles: "apps/web/x.ts" });
    assert.equal(calls.length, 0);
    assert.deepEqual(out.dispatched, []);
  });

  it("dryRun records the lanes without spawning", async () => {
    const calls = [];
    _setSpawnForTests(() => calls.push(1));
    const out = await dispatchLanes({ diffFiles: "apps/mobile/x.ts", dryRun: true });
    assert.equal(calls.length, 0);
    assert.deepEqual(
      out.dispatched.map((d) => d.id),
      ["mobile"],
    );
  });

  it("captures lane output to a log instead of discarding it", async () => {
    // Regression: stdio was "ignore", so a lane that died on startup was
    // indistinguishable from one building for 40 minutes — and since the caller
    // records the SHA key on dispatch, that made the failure permanent and
    // undiagnosable. Observed live on #463.
    let seen = null;
    _setSpawnForTests((lane, opts) => {
      seen = opts;
      return { pid: 4242, logPath: "/tmp/beta-lane-mobile.log" };
    });
    const out = await dispatchLanes({
      repoRoot: "/repo",
      diffFiles: "apps/mobile/x.ts",
      logDir: "/tmp/does-not-matter",
    });
    assert.equal(seen.logDir, "/tmp/does-not-matter", "logDir must reach the spawner");
    assert.equal(out.dispatched[0].pid, 4242);
    assert.equal(out.dispatched[0].logPath, "/tmp/beta-lane-mobile.log");
  });

  it("reports an unstartable lane as failed, NOT dispatched", async () => {
    // The whole point: `dispatched` is what suppresses a retry, so a lane that
    // never started must not appear there. Previously it did — the function
    // returned before the async 'error' could fire — which made the failure
    // permanent. Uses the REAL spawner against a cwd that cannot resolve.
    const dir = mkdtempSync(join(tmpdir(), "drafto-lanelog-"));
    try {
      const out = await dispatchLanes({
        repoRoot: "/definitely/not/a/real/root",
        platforms: { mobile: true },
        logDir: dir,
      });
      assert.deepEqual(out.dispatched, [], "an unstartable lane must not count as dispatched");
      assert.equal(out.failed.length, 1, "it must be reported as failed");
      assert.equal(out.failed[0].id, "mobile");
      assert.match(out.failed[0].reason, /ENOENT|spawn/i);
      // The reason must also reach the lane log. Poll rather than sleep — a
      // fixed delay can lose the race on a loaded CI worker.
      const logPath = out.failed[0].logPath;
      const deadline = Date.now() + 5000;
      let log = "";
      while (Date.now() < deadline) {
        log = readFileSync(logPath, "utf8");
        if (/failed to start/.test(log)) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.match(log, /failed to start/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records a lane's real exit code next to its log", async () => {
    // Previously this passed repoRoot:"/" so the lane's cwd was /apps/mobile,
    // which exists nowhere — spawn failed, the test took an early return and
    // asserted nothing. Use a REAL cwd and a REAL command with a known exit.
    const dir = mkdtempSync(join(tmpdir(), "drafto-laneexit-"));
    const root = mkdtempSync(join(tmpdir(), "drafto-laneroot-"));
    mkdirSync(join(root, "apps", "mobile"), { recursive: true });
    try {
      _setSpawnForTests(null);
      // `pnpm` may be absent (CI); shim it so the lane's exit code is ours.
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "pnpm"), "#!/bin/sh\necho lane ran\nexit 7\n", { mode: 0o755 });
      const out = await dispatchLanes({
        repoRoot: root,
        platforms: { mobile: true },
        logDir: dir,
        logKey: "463-abc123-a1",
        laneEnv: { PATH: `${bin}:${process.env.PATH}` },
      });
      assert.equal(out.failed.length, 0, `lane should start: ${JSON.stringify(out.failed)}`);
      assert.equal(out.dispatched.length, 1);
      const exitPath = out.dispatched[0].exitPath;
      assert.ok(exitPath, "a started lane must report where its exit code lands");
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !existsSync(exitPath)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(exitPath), "the wrapper must write <log>.exit");
      assert.equal(
        readFileSync(exitPath, "utf8").trim(),
        "7",
        "the lane's OWN exit code must be recorded, not the wrapper's",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a logKey that isn't path-safe rather than silently rewriting it", () => {
    // bash reconstructs this path from the same inputs, so a sanitising rewrite
    // (or a tmpdir relocation) would leave it reading a file that never exists.
    assert.throws(
      () => laneLogPath({ id: "mobile" }, { logDir: "/tmp/x", logKey: "463-a/../b" }),
      /unsafe logKey/,
    );
    assert.throws(
      () => laneLogPath({ id: "mobile" }, { logDir: "/tmp/x", logKey: "463 abc" }),
      /unsafe logKey/,
    );
  });

  it("turns an unusable log location into a FAILED lane, never a relocated one", async () => {
    // A relocated log means the outcome check reads a path that will never
    // exist — "still building" for ever. Failing retries instead.
    _setSpawnForTests(null);
    const out = await dispatchLanes({
      repoRoot: "/tmp",
      platforms: { mobile: true },
      logDir: "/dev/null/cannot-mkdir-here",
      logKey: "463-abc123-a1",
    });
    assert.deepEqual(out.dispatched, []);
    assert.equal(out.failed.length, 1);
    assert.match(out.failed[0].reason, /cannot place lane log/);
  });

  it("scopes artefacts per ATTEMPT, so a retry never shares a path", () => {
    // laneLogPath creates logDir, so use a fresh one: a fixed /tmp path breaks on
    // any machine where that path happens to be a file.
    const logDir = mkdtempSync(join(tmpdir(), "drafto-lanelog-"));
    try {
      const a1 = laneLogPath({ id: "mobile" }, { logDir, logKey: "463-abc123-a1" });
      const a2 = laneLogPath({ id: "mobile" }, { logDir, logKey: "463-abc123-a2" });
      assert.notEqual(a1, a2, "a retry of the SAME commit must not reuse the path");
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("laneShellScript captures $? immediately after the lane command", () => {
    const script = laneShellScript(
      { id: "mobile", command: "pnpm", args: ["release:beta:all"] },
      "/tmp/x.log",
    );
    assert.match(script, /^umask 022; pnpm release:beta:all; echo \$\? > '\/tmp\/x\.log\.exit'$/);
  });

  it("laneShellScript relaxes the umask so the build is not owner-only", () => {
    const script = laneShellScript(
      { id: "desktop", command: "pnpm", args: ["release:beta"] },
      "/tmp/d.log",
    );
    // The factory runs at umask 077 for its token-bearing logs. Inherited into a
    // macOS build it yields a mode-700 .app, which productbuild bakes into the
    // pkg and App Store Connect rejects with ITMS-90255. Three uploads on #463
    // died this way, so pin both the value and its position.
    assert.ok(script.startsWith("umask 022; "), "umask must be set BEFORE the lane runs");
  });

  it("umask does not disturb the exit code the .exit file records", () => {
    // `umask` is a prefix statement, not part of the pipeline, so `$?` must still
    // be the LANE's status. If it ever moved after the command, every lane would
    // report success and the whole outcome-tracking mechanism would go blind.
    const script = laneShellScript({ id: "mobile", command: "false", args: [] }, "/tmp/e.log");
    assert.match(script, /false; echo \$\?/);
  });

  it("omits pid/logPath under dryRun (nothing was spawned)", async () => {
    _setSpawnForTests(() => ({ pid: 1, logPath: "/x" }));
    const out = await dispatchLanes({ diffFiles: "apps/mobile/x.ts", dryRun: true });
    assert.equal(out.dispatched[0].pid, undefined);
    assert.equal(out.dispatched[0].logPath, undefined);
  });

  it("injects laneEnv into the spawned lane (pre-merge build identification)", async () => {
    let seen = null;
    _setSpawnForTests((lane, opts) => (seen = opts));
    await dispatchLanes({
      repoRoot: "/repo",
      diffFiles: "apps/mobile/x.ts",
      laneEnv: { DRAFTO_INTEST_ISSUE: "463", DRAFTO_INTEST_PR: "591" },
    });
    assert.equal(seen.laneEnv.DRAFTO_INTEST_ISSUE, "463");
    assert.equal(seen.laneEnv.DRAFTO_INTEST_PR, "591");
  });

  it("never constructs a production command", async () => {
    const desktopRoot = fakeCheckout();
    try {
      const cmds = [];
      _setSpawnForTests((lane) => cmds.push(`${lane.command} ${lane.args.join(" ")}`));
      await dispatchLanes({
        desktopRoot,
        diffFiles: "apps/mobile/x.ts\napps/desktop/y.ts",
      });
      assert.equal(cmds.length, 2);
      for (const c of cmds) assert.doesNotMatch(c, /prod|production/i);
    } finally {
      rmSync(desktopRoot, { recursive: true, force: true });
    }
  });
});

// ADR-0081: a pre-merge beta built at an earlier commit is reused for a later
// head only when every changed file is known never to reach that lane's binary.
describe("laneNeedsRebuild (beta reuse across heads)", () => {
  it("reuses across changes that never reach a native binary", () => {
    for (const lane of ["mobile", "desktop"]) {
      for (const file of [
        "docs/adr/0081-x.md",
        "README.md",
        `apps/${lane}/CLAUDE.md`,
        "supabase/migrations/20261116000001_x.sql",
        "supabase/functions/x/index.ts",
        "apps/web/src/app/page.tsx",
        ".github/workflows/ci.yml",
        ".claude/settings.json",
      ]) {
        assert.equal(laneNeedsRebuild([file], lane), false, `${lane}: ${file}`);
      }
    }
  });

  it("reuses across the other lane's app, and rebuilds its own", () => {
    assert.equal(laneNeedsRebuild("apps/desktop/src/app.tsx", "mobile"), false);
    assert.equal(laneNeedsRebuild("apps/mobile/src/app.tsx", "desktop"), false);
    assert.equal(laneNeedsRebuild("apps/mobile/src/app.tsx", "mobile"), true);
    assert.equal(laneNeedsRebuild("apps/desktop/macos/Podfile.lock", "desktop"), true);
    // Tests and fixtures in the lane's own app still rebuild: conservative.
    assert.equal(laneNeedsRebuild("apps/mobile/__tests__/a.test.ts", "mobile"), true);
  });

  it("rebuilds on root files, patches and packages/shared, which change binaries", () => {
    for (const lane of ["mobile", "desktop"]) {
      for (const file of [
        "pnpm-lock.yaml",
        "package.json",
        "pnpm-workspace.yaml",
        ".npmrc",
        ".nvmrc",
        "app.json",
        "index.js",
        "patches/react-native-macos@0.83.0.patch",
        "packages/shared/src/constants.ts",
        "packages/shared/package.json",
      ]) {
        assert.equal(laneNeedsRebuild([file], lane), true, `${lane}: ${file}`);
      }
    }
  });

  it("rebuilds on supabase/config.toml, so the hosted-config gate (ADR-0065) sees the head", () => {
    for (const lane of ["mobile", "desktop"]) {
      assert.deepEqual(laneRebuildTriggers(["docs/a.md", "supabase/config.toml"], lane), [
        "supabase/config.toml",
      ]);
    }
  });

  it("rebuilds on anything it doesn't know", () => {
    for (const file of ["turbo.json", "support-attachments/x.png", "packages/new/a.ts", "x"]) {
      assert.equal(laneNeedsRebuild([file], "mobile"), true, file);
    }
  });

  it("rebuilds on any change under scripts/, even a brand-new helper or a prompt", () => {
    // The lane runs root scripts whose closure can only be read from the
    // factory's checkout, not the head being built, so none is ever trusted.
    for (const files of [
      ["scripts/lib/brand-new-helper.mjs"],
      ["scripts/comment-intest-build.mjs"],
      ["scripts/factory-agent.sh", "scripts/__tests__/x.test.mjs"],
      ["scripts/factory-intest-prompt.md"],
      ["docs/a.md", "scripts/lib/brand-new-helper.mjs"],
    ]) {
      for (const lane of ["mobile", "desktop"]) {
        assert.equal(laneNeedsRebuild(files, lane), true, `${lane}: ${files}`);
      }
      assert.deepEqual(
        laneRebuildTriggers(files, "mobile"),
        files.filter((f) => f.startsWith("scripts/")),
      );
    }
  });

  it("reuses across an empty list (the same tree)", () => {
    assert.equal(laneNeedsRebuild([], "mobile"), false);
    assert.equal(laneNeedsRebuild("", "desktop"), false);
    assert.equal(laneNeedsRebuild("\n  \n", "desktop"), false);
  });

  it("needs only one trigger, and names every one", () => {
    const files = "docs/a.md\napps/web/b.ts\npnpm-lock.yaml\napps/mobile/c.ts\n";
    assert.deepEqual(laneRebuildTriggers(files, "mobile"), ["pnpm-lock.yaml", "apps/mobile/c.ts"]);
    assert.deepEqual(laneRebuildTriggers(files, "desktop"), ["pnpm-lock.yaml"]);
  });

  it("refuses a lane it doesn't know, so a typo can't reuse a build", () => {
    assert.throws(() => laneNeedsRebuild(["docs/a.md"], "web"), /unknown lane: web/);
    assert.throws(() => laneNeedsRebuild(["docs/a.md"], undefined), /unknown lane/);
  });
});

describe("lane-reuse CLI", () => {
  const CLI = fileURLToPath(new URL("../lib/dispatch-release.mjs", import.meta.url));
  const run = (args, input) => spawnSync("node", [CLI, ...args], { encoding: "utf8", input });

  it("reads paths on stdin and prints the verdict with its triggers", () => {
    const r = run(
      ["lane-reuse", "--lane", "mobile", "--files-file", "-"],
      "docs/a.md\napps/web/b.ts\n",
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      lane: "mobile",
      rebuild: false,
      files: 2,
      triggers: [],
    });
    const again = run(
      ["lane-reuse", "--lane", "desktop", "--files-file", "-"],
      "apps/desktop/a.ts\npnpm-lock.yaml\n",
    );
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), {
      lane: "desktop",
      rebuild: true,
      files: 2,
      triggers: ["apps/desktop/a.ts", "pnpm-lock.yaml"],
    });
  });

  it("caps the triggers it prints at 20", () => {
    const files = Array.from({ length: 30 }, (_, i) => `apps/mobile/f${i}.ts`).join("\n");
    const out = JSON.parse(run(["lane-reuse", "--lane", "mobile", "--files", files]).stdout);
    assert.equal(out.rebuild, true);
    assert.equal(out.files, 30);
    assert.equal(out.triggers.length, 20);
  });

  it("fails on an unknown lane or a missing file list", () => {
    const bad = run(["lane-reuse", "--lane", "web", "--files", "docs/a.md"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown lane: web/);
    const none = run(["lane-reuse", "--lane", "mobile"]);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /requires --files-file/);
  });
});

describe("assertBetaOnly refuses the release train's production-rollout lanes", () => {
  it("throws on the rollout, halt and phased-release lanes in every spelling", () => {
    for (const lane of [
      { command: "pnpm", args: ["release:rollout:android", "version_code:95", "rollout:0.5"] },
      { command: "pnpm", args: ["release:halt:android", "version_code:95"] },
      { command: "pnpm", args: ["release:phased:ios", "action:pause", "version:1.8.0"] },
      { command: "pnpm", args: ["release:phased", "action:resume", "version:0.6.0"] },
      { command: "bundle", args: ["exec", "fastlane", "android", "set_rollout"] },
      { command: "bundle", args: ["exec", "fastlane", "android", "halt"] },
      { command: "bundle", args: ["exec", "fastlane", "ios", "phased_release"] },
      { command: "bundle", args: ["exec", "fastlane", "phased_release"] },
      { command: "pnpm", args: ["release:promote:android", "version_code:95"] },
      { command: "bundle", args: ["exec", "fastlane", "android", "promote"] },
    ]) {
      assert.throws(
        () => assertBetaOnly(lane),
        /non-beta/,
        `${lane.command} ${lane.args.join(" ")}`,
      );
    }
  });

  it("still allows the read-only status lanes and the beta lanes", () => {
    for (const args of [
      ["release:status:android"],
      ["release:status:ios", "version:1.8.0"],
      ["release:status", "version:0.6.0"],
      ["release:beta:all"],
      ["release:beta"],
    ]) {
      assert.doesNotThrow(() => assertBetaOnly({ command: "pnpm", args }));
    }
  });
});

describe("assertTrainStoreLane (the release train's exact allowlist)", () => {
  const ok = (cwd, line) => assertTrainStoreLane({ cwd, command: "pnpm", args: line.split(" ") });
  const refused = (cwd, line, re = /refusing a non-allowlisted train store lane/) =>
    assert.throws(() => ok(cwd, line), re, `${cwd}: ${line}`);
  const APPLE = "require_tag:true submit:true automatic_release:true phased_release:true";

  it("pins the store texts to one sha256, once and in order", () => {
    const sha = "a".repeat(64);
    const android = "release:promote:android version_code:95 rollout:0.2 require_tag:true";
    for (const [cwd, line] of [
      ["apps/mobile", `${android} texts:${"a".repeat(63)}`],
      ["apps/mobile", `${android} texts:${"A".repeat(64)}`],
      ["apps/mobile", `${android} texts:../../x`],
      ["apps/mobile", `${android} dry_run:true texts:${sha}`],
      ["apps/mobile", `${android} texts:${sha} texts:${sha}`],
      ["apps/mobile", `release:texts:ios texts:${sha}`],
      ["apps/mobile", "release:texts:android version_code:95"],
      ["apps/mobile", "release:texts"],
      ["apps/desktop", "release:texts:ios"],
      ["apps/desktop", `release:status version:0.6.0 texts:${sha}`],
    ]) {
      refused(cwd, line);
    }
  });

  it("allows exactly the train's lanes", () => {
    const allowed = [
      ["apps/mobile", `release:promote:ios build_number:92 ${APPLE}`],
      ["apps/mobile", "release:promote:android version_code:95 rollout:0.2 require_tag:true"],
      [
        "apps/mobile",
        "release:promote:android version_code:95 rollout:0.2 require_tag:true dry_run:true",
      ],
      ["apps/mobile", "release:promote:android version_code:95 rollout:1 require_tag:true"],
      ["apps/mobile", "release:rollout:android version_code:95 rollout:0.5"],
      ["apps/mobile", "release:rollout:android version_code:95 rollout:1.0"],
      ["apps/mobile", "release:rollout:android version_code:95 rollout:0.05"],
      ["apps/mobile", "release:halt:android version_code:95"],
      ["apps/mobile", `release:promote:ios build_number:92 ${APPLE} texts:${"a".repeat(64)}`],
      [
        "apps/mobile",
        `release:promote:android version_code:95 rollout:0.2 require_tag:true texts:${"a".repeat(64)}`,
      ],
      [
        "apps/mobile",
        `release:promote:android version_code:95 rollout:0.2 require_tag:true texts:${"a".repeat(64)} dry_run:true`,
      ],
      ["apps/desktop", `release:promote build_number:112 ${APPLE} texts:${"a".repeat(64)}`],
      ["apps/mobile", "release:texts:ios"],
      ["apps/mobile", "release:texts:android"],
      ["apps/desktop", "release:texts"],
      ["apps/mobile", "release:status:android"],
      ["apps/mobile", "release:status:ios version:1.8.0"],
      ["apps/mobile", "release:phased:ios action:pause version:1.8.0"],
      ["apps/mobile", "release:phased:ios action:resume version:1.8.0"],
      ["apps/desktop", `release:promote build_number:112 ${APPLE}`],
      ["apps/desktop", "release:status version:0.6.0"],
      ["apps/desktop", "release:phased action:pause version:0.6.0"],
      ["apps/desktop", "release:phased action:resume version:0.6.0"],
    ];
    for (const [cwd, line] of allowed) {
      assert.doesNotThrow(() => ok(cwd, line), `${cwd}: ${line}`);
    }
    assert.deepEqual(ok("apps/mobile", "release:status:android"), {
      app: "mobile",
      script: "release:status:android",
    });
  });

  it("accepts the app directory in any spelling of a checkout path", () => {
    for (const cwd of [
      "apps/mobile",
      "./apps/mobile/",
      "/Volumes/DraftoFactory/drafto-beta-mobile/apps/mobile",
    ]) {
      assert.doesNotThrow(() => ok(cwd, "release:status:android"));
    }
    for (const cwd of ["apps", "mobile", "apps/web", "apps/mobile/../desktop", "", undefined]) {
      refused(cwd, "release:status:android");
    }
  });

  it("always refuses the rebuild, beta, alpha and screenshot lanes, whatever their arguments", () => {
    for (const script of [
      "release:prod:ios",
      "release:prod:android",
      "release:production",
      "release:beta",
      "release:beta:all",
      "release:beta:ios",
      "release:alpha:android",
      "store:screenshots:upload:ios",
      "store:screenshots",
    ]) {
      for (const cwd of ["apps/mobile", "apps/desktop"]) {
        refused(cwd, `${script} build_number:92 ${APPLE}`, /a build, beta or prod lane/);
        refused(cwd, script, /a build, beta or prod lane/);
      }
    }
  });

  it("pins every argument and their order", () => {
    refused("apps/mobile", "release:promote:ios build_number:92");
    refused(
      "apps/mobile",
      "release:promote:ios build_number:92 require_tag:true submit:true automatic_release:false phased_release:true",
    );
    refused(
      "apps/mobile",
      "release:promote:ios build_number:92 require_tag:false submit:true automatic_release:true phased_release:true",
    );
    refused("apps/mobile", `release:promote:ios ${APPLE} build_number:92`);
    refused("apps/mobile", `release:promote:ios build_number:92 ${APPLE} extra:1`);
    refused("apps/mobile", `release:promote:ios build_number:0 ${APPLE}`);
    refused("apps/mobile", `release:promote:ios build_number:92a ${APPLE}`);
    refused("apps/mobile", `release:promote:ios build_number: ${APPLE}`);
    refused("apps/mobile", "release:promote:android version_code:95 rollout:0.2");
    refused(
      "apps/mobile",
      "release:promote:android version_code:95 rollout:0.2 require_tag:true dry_run:false",
    );
    refused(
      "apps/mobile",
      "release:promote:android version_code:95 rollout:0.2 require_tag:true dry_run:true x:1",
    );
    refused("apps/mobile", "release:status:ios");
    refused("apps/mobile", "release:status:ios version:1.8");
    refused("apps/mobile", "release:status:ios version:v1.8.0");
    refused("apps/mobile", "release:status:android verbose:true");
    refused("apps/mobile", "release:phased:ios action:complete version:1.8.0");
    refused("apps/mobile", "release:halt:android version_code:95 rollout:0");
  });

  it("allows a rollout only in (0, 1] with at most three decimals", () => {
    for (const r of ["0.2", "0.5", "1", "1.0", "1.000", "0.001", "0.999"]) {
      assert.doesNotThrow(
        () => ok("apps/mobile", `release:rollout:android version_code:95 rollout:${r}`),
        r,
      );
    }
    for (const r of [
      "0",
      "0.0",
      "0.000",
      "1.5",
      "2",
      "1.01",
      "0.0001",
      "-0.2",
      ".5",
      "0.5e0",
      "NaN",
    ]) {
      refused("apps/mobile", `release:rollout:android version_code:95 rollout:${r}`);
    }
    assert.ok(TRAIN_ROLLOUT_RE.test("0.25"));
  });

  it("keeps each app's lanes in its own directory", () => {
    refused("apps/desktop", `release:promote:ios build_number:92 ${APPLE}`);
    refused("apps/mobile", `release:promote build_number:112 ${APPLE}`);
    refused("apps/desktop", "release:halt:android version_code:95");
    refused("apps/mobile", "release:status version:0.6.0");
  });

  it("refuses anything that isn't a plain pnpm script with clean arguments", () => {
    assert.throws(
      () =>
        assertTrainStoreLane({
          cwd: "apps/mobile",
          command: "bundle",
          args: ["exec", "fastlane", "android", "halt"],
        }),
      /only pnpm scripts run/,
    );
    assert.throws(
      () => assertTrainStoreLane({ cwd: "apps/mobile", command: "pnpm", args: [] }),
      /no script/,
    );
    assert.throws(
      () =>
        assertTrainStoreLane({
          cwd: "apps/mobile",
          command: "pnpm",
          args: ["release:halt:android", "version_code:95 rollout:1"],
        }),
      /whitespace/,
    );
    assert.throws(
      () =>
        assertTrainStoreLane({
          cwd: "apps/mobile",
          command: "pnpm",
          args: ["release:halt:android version_code:95"],
        }),
      /whitespace/,
    );
    assert.throws(
      () =>
        assertTrainStoreLane({
          cwd: "apps/mobile",
          command: "pnpm",
          args: ["release:halt:android", "version_code:95;rm"],
        }),
      /not allowed/,
    );
    assert.throws(() => assertTrainStoreLane(), /only pnpm scripts run/);
  });
});

describe("assert-train-lane CLI", () => {
  const CLI = fileURLToPath(new URL("../lib/dispatch-release.mjs", import.meta.url));
  const run = (args) => spawnSync("node", [CLI, ...args], { encoding: "utf8" });

  it("prints ok for an allowlisted lane", () => {
    const r = run([
      "assert-train-lane",
      "--cwd",
      "apps/mobile",
      "--command",
      "pnpm release:halt:android version_code:95",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      ok: true,
      app: "mobile",
      script: "release:halt:android",
      command: "pnpm release:halt:android version_code:95",
    });
  });

  it("exits 1 with {error} for a refused lane or missing flags", () => {
    for (const args of [
      ["assert-train-lane", "--cwd", "apps/mobile", "--command", "pnpm release:prod:ios"],
      ["assert-train-lane", "--cwd", "apps/mobile", "--command", "pnpm release:beta:all"],
      ["assert-train-lane", "--cwd", "apps/web", "--command", "pnpm release:status:android"],
      ["assert-train-lane", "--cwd", "apps/mobile", "--command", "bash -c release:status:android"],
    ]) {
      const r = run(args);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(JSON.parse(r.stderr).error, /refusing a non-allowlisted train store lane/);
    }
    assert.match(
      JSON.parse(run(["assert-train-lane", "--command", "pnpm x"]).stderr).error,
      /requires --cwd/,
    );
    assert.match(
      JSON.parse(run(["assert-train-lane", "--cwd", "apps/mobile"]).stderr).error,
      /requires --command/,
    );
  });
});
