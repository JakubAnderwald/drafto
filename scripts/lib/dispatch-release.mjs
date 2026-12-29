#!/usr/bin/env node
// Phase-D beta-channel dispatch for the dark factory.
//
// After --release squash-merges an Approved card at Phase D, this module kicks
// off beta builds for the native platforms the PR changed. Per
// docs/operations/builds-and-releases.md, the CI release workflows are
// non-functional and "all builds run locally via Fastlane", so this dispatches
// the SAME local lanes the operator runs by hand, detached (fire-and-forget) on
// the Mac mini — it never blocks the 5-min tick. The Fastlane post-hook
// (comment-released-issues.mjs) posts the "now live" notice when a build lands.
//
// BETA CHANNELS ONLY. Production store lanes (release:prod:* / *:production /
// production-release.yml) and App Review submissions (release:promote* /
// *:promote, which submit an existing TestFlight build without rebuilding) are
// NEVER constructed, and assertBetaOnly() throws if one is ever passed — a code
// invariant, not just a convention.
//
// Functions:
//   derivePlatforms(diffFiles) → {mobile, desktop, web}   (pure)
//        Map a newline-separated `gh pr diff --name-only` list to changed
//        platforms. apps/mobile/→mobile, apps/desktop/→desktop, apps/web/→web,
//        packages/shared/→both native (shared ships to both apps). web is
//        informational only — Vercel auto-deploys main, nothing to dispatch.
//   deriveVerifyPlatforms(diffFiles) → {mobile, desktop, web, webViaShared} (pure)
//        The pre-In-Test verification stage's variant (ADR-0053, 5C): the same
//        mobile and desktop, but web is also true when packages/shared/ changed,
//        because the web app imports it too. webViaShared says web came ONLY
//        through packages/shared/. Verification alone uses it; beta dispatch,
//        the In Test platforms, the parity check and the preview gate keep
//        derivePlatforms.
//   platformsToLanes(platforms) → [{id, cwd, command, args}]   (pure)
//        mobile → apps/mobile `pnpm release:beta:all` (iOS TestFlight + Android
//        internal); desktop → apps/desktop `pnpm release:beta` (macOS TestFlight).
//   laneRebuildTriggers(changedFiles, laneId) → [file]   (pure)
//   laneNeedsRebuild(changedFiles, laneId) → boolean   (pure)
//        Whether a pre-merge beta built at an earlier commit is still current
//        for a later one, given the files that changed between them
//        (ADR-0081). A conservative allowlist: the build is reused only when
//        EVERY changed file is known never to reach that lane's binary. The
//        triggers are the files that force a rebuild.
//   assertBetaOnly(lane)
//        Throws if the lane resolves to a production command. That includes
//        the release train's rollout, halt and phased-release lanes.
//   assertTrainStoreLane({cwd, command, args}) → {app, script}
//        The release train's EXACT allowlist (ADR-0109): the promote, status,
//        rollout, halt and phased-release store lanes with pinned arguments.
//        Throws on anything else, the rebuild/beta/alpha/screenshot lanes
//        always. The beta path never calls it; the train never calls
//        assertBetaOnly.
//   resolveLaneRoot(lane, {repoRoot, desktopRoot, env})   (pure)
//        The checkout a lane builds from. Desktop builds from its own root —
//        see the desktop note below.
//   assertDesktopDeps(root)
//        Throws unless <root>'s installed react-native-macos is the version
//        apps/desktop/package.json declares and <root>/node_modules/react is 19.2.x.
//   dispatchLanes({repoRoot, desktopRoot, diffFiles|platforms, dryRun, only})
//        → {dispatched[], failed[], skipped[], platforms}   (ASYNC)
//        Derive → assert → spawn each lane detached, resolving only once the OS
//        confirms the process started. dryRun records without spawning.
//        dispatched[] = confirmed started (carries pid, logPath, exitPath);
//        failed[] = could not start (must not suppress a retry);
//        skipped[] = a guard refused it. `only` restricts to a subset of lane
//        ids so a caller can re-dispatch just the missing ones.
//
// DESKTOP. react-native-macos 0.83 runs on the monorepo's React 19.2, so desktop
// builds from any checkout after a plain `pnpm install`, like mobile (ADR-0067).
// Desktop lanes still build from their own root: --desktop-root (the factory's
// dedicated build root), else DRAFTO_DESKTOP_BUILD_ROOT, else DESKTOP_ROOT_DEFAULT.
// A root that skipped its install after a pull (or an old fossil checkout still
// on React 19.1) can compile a mixed dependency graph that crashes at runtime, so
// assertDesktopDeps() refuses it at dispatch time. The Fastfile's build_and_submit
// preflight checks the same invariant; this runs it early so the refusal is
// reported on the issue.
//
// CLI (called from scripts/factory-agent.sh --release / --watch, and from
// scripts/nightly-support.sh Phase 4):
//   derive-platforms (--diff-file <path|-> | --diff <str>) [--verify]
//        --verify prints deriveVerifyPlatforms instead (factory-agent.sh's
//        verification stage); without it the output is derivePlatforms'.
//   dispatch (--diff-file <path|-> | --platforms mobile,desktop) [--repo-root <dir>]
//           [--desktop-root <dir>] [--release-issues <n,n,…>]
//        --release-issues becomes DRAFTO_RELEASE_ISSUES in the lane env, so the
//        Fastlane "now live" hook (comment-released-issues.mjs) announces those
//        support issues even when its tag-range walk misses them (ADR-0042).
//   lane-reuse --lane <mobile|desktop> (--files-file <path|-> | --files <str>)
//        Prints {lane, rebuild, files, triggers} for a newline-separated list
//        of changed paths: laneNeedsRebuild, the number of paths, and the
//        first 20 triggers (factory-agent.sh's pre-merge beta reuse).
//   assert-train-lane --cwd <apps/mobile|apps/desktop> --command "<pnpm …>"
//        assertTrainStoreLane on a whitespace-split command line. Prints
//        {ok, app, script, command}; exits 1 when refused (scripts/release-train.sh
//        re-checks every store lane with it before running it).
//
// Prints JSON to stdout and exits 0; errors print {"error": "..."} to stderr and
// exit non-zero — same shape as factory-project.mjs / state-cli.mjs.

import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, openSync, appendFileSync, rmSync, closeSync } from "node:fs";
import { join } from "node:path";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";

export const DEFAULT_REPO_ROOT = ".";

// The desktop root when neither --desktop-root nor DRAFTO_DESKTOP_BUILD_ROOT is
// set: the operator's primary checkout. The factory and the nightly runner always
// pass their own dedicated root.
export const DESKTOP_ROOT_DEFAULT = "/Users/jakub/code/drafto";

// The React line react-native-macos 0.83 needs (its peer is react ^19.2.0). It
// matches the root package.json's pnpm.overrides pin and the Fastfile preflight.
// Bump all three together when React moves to a new minor.
const DESKTOP_REACT_LINE = /^19\.2\./;

// Production lanes the factory must NEVER auto-invoke (beta channels only —
// production store submission stays a manual, explicitly-approved step per
// CLAUDE.md "Release Authorization").
//
// The `promote` entries are not redundant with the `prod` ones: `release:promote`
// does not contain "prod" (no `d`), so without them a lane that submits the app
// to App Review — `pnpm release:promote:ios`, `pnpm release:promote`,
// `bundle exec fastlane ios promote`, `bundle exec fastlane mac promote` — would
// sail past the guard. Promote never builds, which makes it cheap to invoke and
// all the more important that only a human does.
//
// The platform token is optional in the fastlane patterns because both Fastfiles
// set a `default_platform` — `bundle exec fastlane promote` in apps/desktop is a
// real Mac App Store submission (`default_platform(:mac)`), and the same holds for
// `production`. Defence in depth: every lane spec `platformsToLanes` builds is a
// hardcoded `pnpm release:beta*` literal, so nothing reaches this today.
const PROD_DENYLIST = [
  /release:prod\b/i,
  /release:production\b/i,
  /release:promote\b/i,
  /production-release\.yml/i,
  /fastlane\s+(\w+\s+)?production/i,
  /fastlane\s+(\w+\s+)?promote\b/i,
  // Store-listing screenshots replace what App Store Connect shows publicly.
  /store:screenshots:upload\b/i,
  /fastlane\s+\w+\s+upload_screenshots\b/i,
  // Google Play closed testing goes through Google's review and reaches a wider
  // tester list than the internal track. It is not a pre-authorized beta lane,
  // so only an operator who asked for it runs it.
  /release:alpha\b/i,
  /fastlane\s+(\w+\s+)?alpha\b/i,
  // The release train's production-rollout lanes (ADR-0109): they change what
  // the public stores serve (the Play staged rollout, an App Store phased
  // release), so the beta path never runs them. Only assertTrainStoreLane's
  // exact allowlist lets them through, and only on the train path. The
  // read-only `release:status*` lanes stay allowed here.
  /release:rollout\b/i,
  /release:halt\b/i,
  /release:phased\b/i,
  /fastlane\s+(\w+\s+)?(set_rollout|halt|phased_release)\b/i,
];

let _spawnForTests = null;
export function _setSpawnForTests(impl) {
  _spawnForTests = impl;
}

// Pure: changed native platforms from a `gh pr diff --name-only` list.
export function derivePlatforms(diffFiles) {
  const lines = String(diffFiles ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  let mobile = false;
  let desktop = false;
  let web = false;
  for (const f of lines) {
    if (/^apps\/mobile\//.test(f)) mobile = true;
    else if (/^apps\/desktop\//.test(f)) desktop = true;
    else if (/^apps\/web\//.test(f)) web = true;
    else if (/^packages\/shared\//.test(f)) {
      mobile = true;
      desktop = true;
    }
  }
  return { mobile, desktop, web };
}

// Pure: the verification stage's platforms (ADR-0053, 5C). derivePlatforms
// maps packages/shared/ to the two native apps only, because nothing is
// dispatched for web; but the web app imports packages/shared/ too, so a
// shared-only PR does change what the Vercel preview runs, and the browser
// lane should walk it. web is true when apps/web/ OR packages/shared/ changed;
// webViaShared is true when only packages/shared/ brought it in, so the
// scenario writer and the report can say why a browser run happened on a PR
// with no apps/web/ files.
export function deriveVerifyPlatforms(diffFiles) {
  const plain = derivePlatforms(diffFiles);
  const shared = String(diffFiles ?? "")
    .split("\n")
    .some((l) => /^packages\/shared\//.test(l.trim()));
  return {
    mobile: plain.mobile,
    desktop: plain.desktop,
    web: plain.web || shared,
    webViaShared: shared && !plain.web,
  };
}

// Pure: beta lanes for the changed native platforms. web is intentionally absent
// (no dispatch — Vercel auto-deploys main on merge).
export function platformsToLanes(platforms) {
  const lanes = [];
  if (platforms?.mobile) {
    lanes.push({ id: "mobile", cwd: "apps/mobile", command: "pnpm", args: ["release:beta:all"] });
  }
  if (platforms?.desktop) {
    lanes.push({ id: "desktop", cwd: "apps/desktop", command: "pnpm", args: ["release:beta"] });
  }
  return lanes;
}

// ── Reusing a pre-merge beta across PR heads (ADR-0081) ─────────────────────
// Paths that never reach a native binary. Everything else, including every
// root file (pnpm-lock.yaml, package.json, pnpm-workspace.yaml, .npmrc,
// patches/, app.json, index.js), packages/shared/ and the lane's own app,
// rebuilds: derivePlatforms ignores the root files, but they change binaries.
// So does all of scripts/, *.md files included: a lane runs root scripts (the
// Fastfiles' hooks, the build-root preparation) whose closure can only be read
// from the factory's own checkout, not from the head being built, so a helper
// the PR adds or changes there could be missed.
const NEVER_NATIVE = [
  /^docs\//,
  /\.md$/,
  /^supabase\//,
  /^apps\/web\//,
  /^\.github\//,
  /^\.claude\//,
];
// Not in any binary either, but a head that changes it must go through the
// hosted-config gate (ADR-0065) before a tester is sent to a beta, and only a
// dispatch reaches that gate.
const ALWAYS_REBUILD = ["supabase/config.toml"];
const LANE_APP_DIRS = Object.freeze({ mobile: "apps/mobile/", desktop: "apps/desktop/" });

function outsideLane(file, laneId) {
  if (ALWAYS_REBUILD.includes(file) || file.startsWith("scripts/")) return false;
  if (NEVER_NATIVE.some((re) => re.test(file))) return true;
  // The other lane's app: each app builds only from its own directory, the
  // root and packages/shared/.
  return Object.entries(LANE_APP_DIRS).some(([id, dir]) => id !== laneId && file.startsWith(dir));
}

// Pure: the changed files that force <laneId> to rebuild. `changedFiles` is an
// array or a newline-separated list. An empty list (the same tree) forces
// nothing. Throws on a lane it doesn't know, so a typo can't reuse a build.
export function laneRebuildTriggers(changedFiles, laneId) {
  if (!Object.hasOwn(LANE_APP_DIRS, laneId)) throw new Error(`unknown lane: ${laneId}`);
  const files = (
    Array.isArray(changedFiles) ? changedFiles : String(changedFiles ?? "").split("\n")
  )
    .map((f) => String(f).trim())
    .filter(Boolean);
  return files.filter((f) => !outsideLane(f, laneId));
}

export function laneNeedsRebuild(changedFiles, laneId) {
  return laneRebuildTriggers(changedFiles, laneId).length > 0;
}

export function assertBetaOnly(lane) {
  const s = `${lane.command} ${(lane.args ?? []).join(" ")}`;
  for (const re of PROD_DENYLIST) {
    if (re.test(s)) throw new Error(`refusing to dispatch a non-beta lane: ${s}`);
  }
}

// ── The release train's store lanes (ADR-0109) ──────────────────────────────
// The train promotes ALREADY-UPLOADED, tagged candidate builds to production
// (scripts/lib/release-train.mjs). It runs them through this exact allowlist,
// never assertBetaOnly's denylist: every argument is pinned, so nothing but
// the shapes below can reach a store from the train path. The rebuild-and-
// upload production lanes stay human-only and are refused whatever their
// arguments.

// A Play rollout fraction: 0 < R <= 1, at most three decimals.
export const TRAIN_ROLLOUT_RE = /^(0(\.\d{1,3})?|1(\.0{1,3})?)$/;
const TRAIN_NUM_RE = /^[1-9]\d{0,9}$/;
const TRAIN_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TRAIN_NEVER = [
  /^release:prod(:|$)/i,
  /^release:production(:|$)/i,
  /^release:beta/i,
  /^release:alpha/i,
  /^store:screenshots/i,
];

const N = (prefix) => (a) => a.startsWith(prefix) && TRAIN_NUM_RE.test(a.slice(prefix.length));
const V = (prefix) => (a) => a.startsWith(prefix) && TRAIN_SEMVER_RE.test(a.slice(prefix.length));
const R = (prefix) => (a) => {
  if (!a.startsWith(prefix)) return false;
  const r = a.slice(prefix.length);
  return TRAIN_ROLLOUT_RE.test(r) && Number(r) > 0;
};
const lit = (s) => (a) => a === s;
// The approved store texts, named by their sha256 (scripts/lib/store-texts.mjs).
const TEXTS = (a) => /^texts:[0-9a-f]{64}$/.test(a);
const oneOf = (prefix, values) => (a) => values.some((v) => a === `${prefix}${v}`);

const APPLE_SUBMIT = [
  lit("require_tag:true"),
  lit("submit:true"),
  lit("automatic_release:true"),
  lit("phased_release:true"),
];

// [app dir, script, ...arg matchers]; any of the `optional` matchers may follow,
// each once and in order.
const TRAIN_LANES = [
  {
    app: "mobile",
    script: "release:promote:ios",
    args: [N("build_number:"), ...APPLE_SUBMIT],
    optional: [TEXTS],
  },
  {
    app: "mobile",
    script: "release:promote:android",
    args: [N("version_code:"), R("rollout:"), lit("require_tag:true")],
    optional: [TEXTS, lit("dry_run:true")],
  },
  { app: "mobile", script: "release:rollout:android", args: [N("version_code:"), R("rollout:")] },
  { app: "mobile", script: "release:halt:android", args: [N("version_code:")] },
  { app: "mobile", script: "release:texts:ios", args: [] },
  { app: "mobile", script: "release:texts:android", args: [] },
  { app: "mobile", script: "release:status:android", args: [] },
  { app: "mobile", script: "release:status:ios", args: [V("version:")] },
  {
    app: "mobile",
    script: "release:phased:ios",
    args: [oneOf("action:", ["pause", "resume"]), V("version:")],
  },
  {
    app: "desktop",
    script: "release:promote",
    args: [N("build_number:"), ...APPLE_SUBMIT],
    optional: [TEXTS],
  },
  { app: "desktop", script: "release:texts", args: [] },
  { app: "desktop", script: "release:status", args: [V("version:")] },
  {
    app: "desktop",
    script: "release:phased",
    args: [oneOf("action:", ["pause", "resume"]), V("version:")],
  },
];

// "apps/mobile", "./apps/mobile/", "/abs/root/apps/mobile" → "mobile"; else null.
function trainLaneApp(cwd) {
  const parts = String(cwd ?? "")
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  if (parts.length < 2 || parts[parts.length - 2] !== "apps") return null;
  if (parts.includes("..")) return null;
  const app = parts[parts.length - 1];
  return app === "mobile" || app === "desktop" ? app : null;
}

// Throws unless {cwd, command, args} is exactly one of TRAIN_LANES. Returns
// {app, script} for the caller's log.
export function assertTrainStoreLane({ cwd, command, args } = {}) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const shown = `${command} ${list.join(" ")}`.trim();
  const refuse = (why) => {
    throw new Error(`refusing a non-allowlisted train store lane (${why}): ${shown}`);
  };
  if (command !== "pnpm") refuse("only pnpm scripts run");
  const [script, ...rest] = list;
  if (!script) refuse("no script");
  if (TRAIN_NEVER.some((re) => re.test(script))) refuse("a build, beta or prod lane");
  if (list.some((a) => /\s/.test(a) || a === "")) refuse("an argument holds whitespace");
  const app = trainLaneApp(cwd);
  if (!app) refuse(`cwd ${JSON.stringify(cwd ?? null)} is not apps/mobile or apps/desktop`);
  const spec = TRAIN_LANES.find((l) => l.app === app && l.script === script);
  if (!spec) refuse(`${script} is not a train lane in apps/${app}`);
  const optional = spec.optional ?? [];
  if (rest.length < spec.args.length || rest.length > spec.args.length + optional.length) {
    refuse("wrong number of arguments");
  }
  spec.args.forEach((m, i) => {
    if (!m(rest[i])) refuse(`argument ${i + 1} (${rest[i]}) is not allowed`);
  });
  let next = 0;
  for (const a of rest.slice(spec.args.length)) {
    while (next < optional.length && !optional[next](a)) next++;
    if (next === optional.length) refuse(`optional argument ${a} is not allowed`);
    next++;
  }
  return { app, script };
}

// Pure: which checkout a lane builds from. Everything builds from repoRoot
// except desktop, which has its own root (see the header note).
export function resolveLaneRoot(lane, { repoRoot = DEFAULT_REPO_ROOT, desktopRoot, env } = {}) {
  if (lane?.id !== "desktop") return repoRoot;
  const e = env ?? process.env;
  return desktopRoot || e.DRAFTO_DESKTOP_BUILD_ROOT || DESKTOP_ROOT_DEFAULT;
}

// Throw unless `root`'s installed dependencies match what it declares: the
// installed react-native-macos is exactly the version apps/desktop/package.json
// pins, and the hoisted React is 19.2.x. A root that was pulled but not
// reinstalled (or an old fossil checkout on React 19.1) fails this, and a build
// from it can compile green and crash at runtime. Refuse loudly instead of
// shipping it. Returns the installed versions.
export function assertDesktopDeps(root, { readFile = readFileSync } = {}) {
  const readJson = (rel, hint) => {
    const path = join(root, ...rel);
    try {
      return JSON.parse(readFile(path, "utf8"));
    } catch (err) {
      throw new Error(
        `desktop build root ${root} has no readable ${path} (${err.message}); ${hint}`,
      );
    }
  };
  const install = `run 'pnpm install' in ${root}`;
  const desktopPkg = readJson(["apps", "desktop", "package.json"], "is it a drafto checkout?");
  const declared =
    desktopPkg.dependencies?.["react-native-macos"] ??
    desktopPkg.devDependencies?.["react-native-macos"];
  if (!declared) {
    throw new Error(
      `refusing to build desktop from ${root}: apps/desktop/package.json declares no react-native-macos.`,
    );
  }
  const rnm = readJson(["node_modules", "react-native-macos", "package.json"], install).version;
  if (String(rnm) !== String(declared)) {
    throw new Error(
      `refusing to build desktop from ${root}: installed react-native-macos ${rnm} does not ` +
        `match the ${declared} apps/desktop/package.json declares — ${install}.`,
    );
  }
  const react = readJson(["node_modules", "react", "package.json"], install).version;
  if (!DESKTOP_REACT_LINE.test(String(react))) {
    throw new Error(
      `refusing to build desktop from ${root}: React ${react} is not 19.2.x, which ` +
        `react-native-macos ${rnm} needs — ${install}.`,
    );
  }
  return { reactNativeMacos: String(rnm), react: String(react) };
}

// Where a lane's combined stdout/stderr goes. Overridable so tests don't write
// into the repo. Falls back to the system temp dir if the log dir is unusable —
// losing the log is bad, but failing the dispatch over it is worse.
// `logKey` scopes the file to ONE dispatch. Keying on lane.id alone made every
// dispatch of a platform share one path, so: a re-dispatch after a new commit
// read the still-running old lane's exit code as its own; two In Test cards in
// the same tick clobbered each other; and the post-merge --release lane wrote
// the very file a pre-merge card was waiting on. Callers pass
// `<issue>-<sha12>` (pre-merge) or `release-<sha12>` (post-merge).
export function laneLogPath(lane, { logDir, logKey } = {}) {
  const dir = logDir || join(process.cwd(), "logs", "factory");
  const key = String(logKey ?? "");
  // The consumer (intest_check_lane_outcomes, in bash) reconstructs this path
  // from the same inputs rather than reading it back, so BOTH transformations
  // that used to live here were invisible to it: a silent tmpdir() relocation
  // and a character-sanitising rewrite. Neither is tolerable in a path that two
  // programs must agree on. The key is now REJECTED if it isn't already
  // path-safe, and a missing log dir is a hard failure — the caller turns both
  // into a failed lane, which retries, instead of a lane whose outcome file
  // nobody can find.
  if (key && !/^[A-Za-z0-9._-]+$/.test(key)) {
    throw new Error(`laneLogPath: unsafe logKey ${JSON.stringify(key)}`);
  }
  const name = `beta-lane-${lane.id}${key ? `-${key}` : ""}.log`;
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

// The parent's copy of the log fd: spawn() dups it into the child, so nothing
// else ever closes ours. Leaked once per lane on every path without this.
function closeLaneFd(fd) {
  if (typeof fd !== "number") return;
  try {
    closeSync(fd);
  } catch {
    /* already closed / never opened */
  }
}

// Single-quote a string for `sh -c`. The lane command is built in code (never
// from user input), but the log path comes from a caller-supplied directory.
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// Pure: the `sh -c` script for a lane. The lane's own exit code is written to
// <logPath>.exit the moment it finishes.
//
// Why a shell wrapper rather than an 'exit' listener: the dispatcher exits
// within milliseconds of spawning, and the lane runs detached for 20-40 minutes
// after that — there is no parent left to observe the exit. Without this file,
// a lane that fails at minute 20 is indistinguishable from one that succeeded,
// which is exactly how #463's iOS lane failed silently on an Apple HTTP 500.
// The `umask 022` is load-bearing, not hygiene. factory-agent.sh sets `umask
// 077` so its own logs (which carry GitHub tokens) stay owner-only — but that
// umask is inherited all the way down into the build, where xcodebuild then
// emits an .app whose every file is mode 700/600. productbuild copies those
// modes verbatim into the pkg payload, and App Store Connect rejects it:
//   ERROR ITMS-90255: "The installer package includes files that are only
//   readable by the root user. This will prevent verification of the
//   application's code signature when your app is run."
// Observed on #463: three consecutive macOS uploads rejected, while the
// byte-identical build made by hand at umask 022 shipped fine.
export function laneShellScript(lane, logPath) {
  const cmd = [lane.command, ...(lane.args ?? [])].join(" ");
  return `umask 022; ${cmd}; echo $? > ${shQuote(`${logPath}.exit`)}`;
}

// Spawn a lane detached so a ~20-40 min Fastlane build never blocks the tick,
// and RESOLVE ONLY once the OS confirms the process actually started.
//
// Two failure modes this closes, both observed on #463:
//   - Output was `stdio: "ignore"`, so a lane that died on startup looked
//     identical to one building for 40 minutes.
//   - The function returned before the async 'error' event could fire, so an
//     unstartable lane was still reported as dispatched — and since the caller
//     records a retry-suppressing SHA off that report, the failure became
//     permanent.
// Now: 'spawn' → {ok:true}; 'error' → {ok:false, reason}. The caller can tell
// the difference, and only a confirmed start suppresses a retry.
async function realSpawnDetached(lane, { repoRoot, laneEnv, logDir, logKey }) {
  let logPath;
  try {
    logPath = laneLogPath(lane, { logDir, logKey });
  } catch (err) {
    // Unusable log dir or an unsafe key: fail the lane loudly. Relocating the
    // file would leave the bash-side outcome check reading a path that will
    // never exist, i.e. "still building" for ever.
    return { ok: false, reason: `cannot place lane log: ${err.message}` };
  }
  const exitPath = `${logPath}.exit`;
  // A stale .exit from a previous run would be read as this run's outcome.
  try {
    rmSync(exitPath, { force: true });
  } catch {
    // Best-effort. Callers include an ATTEMPT number in logKey precisely so a
    // retry never shares a path with the attempt it replaces — a lane declared
    // stale may still be alive (the check is a timeout, not a death
    // certificate) and would otherwise write its exit code over the retry's.
  }
  let out;
  try {
    out = openSync(logPath, "a");
  } catch {
    out = "ignore";
  }
  // Node converts only a SUBSET of uv_spawn errnos (ENOENT, EACCES, EAGAIN,
  // EMFILE, ENFILE, ENOSYS, EPERM) into the async 'error' event; the rest
  // (ENOTDIR, ELOOP, ENAMETOOLONG, EIO) are THROWN from spawn() itself. Unguarded
  // that escapes dispatchLanes, discarding lanes already confirmed started and
  // emitting no JSON at all — the caller sees a crash rather than a failed lane.
  let child;
  try {
    child = spawn("sh", ["-c", laneShellScript(lane, logPath)], {
      cwd: join(repoRoot, lane.cwd),
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, ...(laneEnv ?? {}) },
    });
  } catch (err) {
    closeLaneFd(out);
    try {
      appendFileSync(logPath, `lane ${lane.id} failed to start: ${err.message}\n`);
    } catch {
      process.stderr.write(`lane ${lane.id} failed to start: ${err.message}\n`);
    }
    return { ok: false, reason: err.message, logPath };
  }

  const outcome = await new Promise((resolve) => {
    child.once("spawn", () => resolve({ ok: true }));
    child.once("error", (err) => resolve({ ok: false, reason: err.message }));
  });

  // Keep a listener attached for the rest of the child's life: an 'error' after
  // a successful spawn would otherwise be rethrown and kill the dispatcher.
  child.on("error", (err) => {
    try {
      appendFileSync(logPath, `lane ${lane.id} error after start: ${err.message}\n`);
    } catch {
      process.stderr.write(`lane ${lane.id} error after start: ${err.message}\n`);
    }
  });

  if (!outcome.ok) {
    closeLaneFd(out);
    try {
      appendFileSync(logPath, `lane ${lane.id} failed to start: ${outcome.reason}\n`);
    } catch {
      process.stderr.write(`lane ${lane.id} failed to start: ${outcome.reason}\n`);
    }
    return { ok: false, reason: outcome.reason, logPath };
  }
  closeLaneFd(out);
  child.unref();
  return { ok: true, pid: child.pid, logPath, exitPath };
}

// Async because a lane is only counted as dispatched once the OS confirms it
// started. Returns three disjoint buckets:
//
//   dispatched — 'spawn' fired; the process exists and its exit code will land
//                in <logPath>.exit
//   failed     — the lane could not start at all; it must NOT suppress a retry
//   skipped    — a guard refused it before any spawn (desktop dependency check)
//
// `only` restricts the run to a subset of lane ids, so a caller can re-dispatch
// just the lanes that are missing rather than re-running a successful one.
export async function dispatchLanes({
  repoRoot = DEFAULT_REPO_ROOT,
  desktopRoot,
  diffFiles,
  platforms,
  dryRun = false,
  env,
  laneEnv,
  logDir,
  logKey,
  only,
} = {}) {
  const plats = platforms ?? derivePlatforms(diffFiles);
  const onlySet = only ? new Set(only) : null;
  const lanes = platformsToLanes(plats).filter((l) => !onlySet || onlySet.has(l.id));
  const spawnFn = _spawnForTests ?? realSpawnDetached;
  const dispatched = [];
  const failed = [];
  const skipped = [];
  for (const lane of lanes) {
    assertBetaOnly(lane);
    const laneRoot = resolveLaneRoot(lane, { repoRoot, desktopRoot, env });
    // A failed guard skips only its own lane: a desktop root with a stale
    // install must not stop the mobile beta from shipping.
    if (lane.id === "desktop") {
      try {
        assertDesktopDeps(laneRoot);
      } catch (err) {
        skipped.push({ id: lane.id, root: laneRoot, reason: err.message });
        continue;
      }
    }
    const spawned = dryRun
      ? null
      : await spawnFn(lane, { repoRoot: laneRoot, laneEnv, logDir, logKey });
    // A spawn helper that reports {ok:false} did not start the lane. Anything
    // else — including a legacy test mock returning nothing — counts as started.
    if (spawned && spawned.ok === false) {
      failed.push({
        id: lane.id,
        root: laneRoot,
        reason: spawned.reason ?? "failed to start",
        ...(spawned.logPath ? { logPath: spawned.logPath } : {}),
      });
      continue;
    }
    dispatched.push({
      id: lane.id,
      cwd: lane.cwd,
      root: laneRoot,
      command: `${lane.command} ${lane.args.join(" ")}`,
      // Present when the spawn helper reports them — the log path is what makes
      // a dead lane diagnosable, and .exit is how its outcome is learned later.
      ...(spawned?.pid ? { pid: spawned.pid } : {}),
      ...(spawned?.logPath ? { logPath: spawned.logPath } : {}),
      ...(spawned?.exitPath ? { exitPath: spawned.exitPath } : {}),
      // Which support issues this build will announce (dispatch --release-issues),
      // echoed so the caller's log shows it and a dry run can be checked.
      ...(laneEnv?.DRAFTO_RELEASE_ISSUES ? { releaseIssues: laneEnv.DRAFTO_RELEASE_ISSUES } : {}),
    });
  }
  return { dispatched, failed, skipped, platforms: plats };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function readDiff(flags) {
  if (flags.diff !== undefined) return flags.diff;
  const src = flags["diff-file"];
  if (!src) throw new Error("requires --diff-file <path|-> or --diff <str>");
  if (src === "-") return readStdin();
  return readFileSync(src, "utf8");
}

// Validate + normalise the --release-issues CSV: issue numbers only, so the
// value is safe to hand to a lane's environment and the hook can trust it.
// Throws on anything else (including an empty list) — a typo must fail the
// dispatch loudly rather than ship a build that announces nothing.
export function parseReleaseIssues(csv) {
  const parts = String(csv ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0 || !parts.every((p) => /^[1-9][0-9]*$/.test(p))) {
    throw new Error(
      `--release-issues must be a comma-separated list of issue numbers (got ${JSON.stringify(String(csv ?? ""))})`,
    );
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b).join(",");
}

function parsePlatforms(csv) {
  const set = new Set(
    String(csv)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return { mobile: set.has("mobile"), desktop: set.has("desktop"), web: set.has("web") };
}

async function main(argv) {
  const [sub, ...rawRest] = argv;
  // parseFlags requires a value for every flag by design, so pull the bare
  // booleans out before handing it the rest.
  const dryRun = rawRest.includes("--dry-run");
  const verify = rawRest.includes("--verify");
  const rest = rawRest.filter((a) => a !== "--dry-run" && a !== "--verify");
  const { flags } = parseFlags(rest);
  // Only derive-platforms has a verification variant: a dispatch must never
  // build from it (web is never dispatched, but a typo should fail loudly).
  if (verify && sub !== "derive-platforms") {
    throw new Error("--verify is only valid with derive-platforms");
  }
  switch (sub) {
    case "derive-platforms": {
      const diff = await readDiff(flags);
      return verify ? deriveVerifyPlatforms(diff) : derivePlatforms(diff);
    }
    case "dispatch": {
      const platforms = flags.platforms ? parsePlatforms(flags.platforms) : undefined;
      const diffFiles = platforms ? undefined : await readDiff(flags);
      const releaseIssues =
        flags["release-issues"] === undefined
          ? undefined
          : parseReleaseIssues(flags["release-issues"]);
      return dispatchLanes({
        repoRoot: flags["repo-root"] ?? DEFAULT_REPO_ROOT,
        desktopRoot: flags["desktop-root"],
        diffFiles,
        platforms,
        dryRun,
        logDir: flags["log-dir"],
        logKey: flags["log-key"],
        ...(releaseIssues ? { laneEnv: { DRAFTO_RELEASE_ISSUES: releaseIssues } } : {}),
      });
    }
    // Pre-merge dispatch from an In Test card's PR head. Same lanes and the same
    // beta-only invariant; the extra flags become env vars for the Fastlane
    // hooks so the resulting build is identifiable as a pre-merge test build
    // (release-notes prefix + the "build N is up" comment on the issue).
    case "dispatch-premerge": {
      const platforms = flags.platforms ? parsePlatforms(flags.platforms) : undefined;
      const diffFiles = platforms ? undefined : await readDiff(flags);
      const issue = flags.issue;
      if (!issue) throw new Error("dispatch-premerge requires --issue <n>");
      return dispatchLanes({
        repoRoot: flags["repo-root"] ?? DEFAULT_REPO_ROOT,
        desktopRoot: flags["desktop-root"],
        diffFiles,
        platforms,
        dryRun,
        logDir: flags["log-dir"],
        logKey: flags["log-key"],
        only: flags.only
          ? flags.only
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
        laneEnv: {
          DRAFTO_INTEST_ISSUE: String(issue),
          DRAFTO_INTEST_PR: String(flags.pr ?? ""),
          DRAFTO_INTEST_SHA: String(flags.sha ?? ""),
        },
      });
    }
    // ADR-0081: is a lane's earlier pre-merge beta still current, given the
    // files changed since it was built? Reads paths, never touches anything.
    case "lane-reuse": {
      const lane = flags.lane;
      if (!lane) throw new Error("lane-reuse requires --lane <mobile|desktop>");
      let files;
      if (flags.files !== undefined) files = flags.files;
      else if (flags["files-file"] === "-") files = await readStdin();
      else if (flags["files-file"]) files = readFileSync(flags["files-file"], "utf8");
      else throw new Error("lane-reuse requires --files-file <path|-> or --files <str>");
      const triggers = laneRebuildTriggers(files, lane);
      const count = String(files)
        .split("\n")
        .filter((f) => f.trim()).length;
      return { lane, rebuild: triggers.length > 0, files: count, triggers: triggers.slice(0, 20) };
    }
    // The release train runner's second check of a store lane before it runs
    // it (scripts/release-train.sh). Exits non-zero (the thrown refusal) for
    // anything assertTrainStoreLane rejects.
    case "assert-train-lane": {
      if (flags.cwd === undefined) throw new Error("assert-train-lane requires --cwd <dir>");
      if (flags.command === undefined) {
        throw new Error('assert-train-lane requires --command "<pnpm …>"');
      }
      const [command, ...args] = String(flags.command).trim().split(/\s+/);
      const ok = assertTrainStoreLane({ cwd: flags.cwd, command, args });
      return { ok: true, ...ok, command: [command, ...args].join(" ") };
    }
    case "--help":
    case "-h":
    case undefined:
      process.stdout.write(
        "Usage: dispatch-release.mjs <derive-platforms (--diff-file <path|-> | --diff <str>) [--verify]|" +
          "dispatch (--diff-file <path|-> | --platforms mobile,desktop) [--repo-root <dir>] " +
          "[--desktop-root <dir>] [--log-dir <dir>] [--log-key <key>] [--release-issues <n,n>] [--dry-run]|" +
          "dispatch-premerge (same flags) --issue <n> [--pr <n>] [--sha <sha>] [--only <ids>]|" +
          "lane-reuse --lane <mobile|desktop> (--files-file <path|-> | --files <str>)|" +
          'assert-train-lane --cwd <apps/mobile|apps/desktop> --command "<pnpm …>">\n',
      );
      return null;
    default:
      throw new Error(`Unknown subcommand: ${sub}`);
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (out) => {
      if (out === null || out === undefined) return;
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    },
    (err) => {
      process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
      process.exit(1);
    },
  );
}
