// Pure decisions of the production release train (ADR-0109): knobs, which
// platforms a range of commits ships, candidate builds from tags, the
// approval gates, store states, rollout steps, the store-lane command lines,
// and the Release issue's body and comments. No I/O: scripts/lib/release-train.mjs
// feeds these with what it read from git, GitHub, the board and Vercel.

import { renderTextsSection } from "./store-texts.mjs";
import { createHash } from "node:crypto";
import {
  laneRebuildTriggers,
  TRAIN_ROLLOUT_RE,
  assertTrainStoreLane,
} from "./dispatch-release.mjs";
import { extractIssueRefs } from "./github-sync.mjs";
import { nowLiveFingerprint } from "./now-live.mjs";
import { APPLIED_LABEL as HOSTED_CONFIG_LABEL } from "./hosted-config.mjs";

export const RELEASE_TRAIN_LABEL = "release-train";
export const PROD_MIGRATED_LABEL = "prod-migrated";
export { HOSTED_CONFIG_LABEL };
export const PAUSE_LABEL = "factory-pause";
// An interactive session owns the card (ADR-0091); every factory mode skips it.
export const INTERACTIVE_LABEL = "driver:interactive";
export const BODY_MARKER = "<!-- drafto-release-train -->";
// Every train comment carries a keyed marker. It contains "drafto-factory", so
// the factory's feedback readers treat it as a bot comment, never as operator
// feedback on a card.
export function markerFor(key) {
  return `<!-- drafto-factory-release-train:${key} -->`;
}
export const PROGRESS_MARKER = "<!-- drafto-progress -->";

// Board columns the train uses.
export const COLUMN = Object.freeze({
  onBeta: "On Beta",
  approved: "Approved",
  releasing: "Releasing",
  released: "Released",
  blocked: "Blocked",
});

export const APPS = Object.freeze(["mobile", "desktop"]);
export const PLATFORMS = Object.freeze(["web", "mobile", "desktop"]);

// ── Knobs ───────────────────────────────────────────────────────────────────

export const KNOB_DEFAULTS = Object.freeze({
  quietMin: 30,
  playSteps: Object.freeze([0.2, 0.5, 1]),
  playStepH: 24,
  laneMaxAttempts: 3,
  laneStaleMin: 120,
  laneMaxMin: 240,
  webWaitMin: 60,
  pollMin: 30,
  storeMaxAttempts: 3,
  texts: true,
});

const POSITIVE_INT = /^[1-9]\d*$/;

// A comma-separated list of strictly increasing rollout fractions ending at 1.
export function parsePlaySteps(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every((p) => TRAIN_ROLLOUT_RE.test(p) && Number(p) > 0)) return null;
  const steps = parts.map(Number);
  for (let i = 1; i < steps.length; i++) if (steps[i] <= steps[i - 1]) return null;
  if (steps[steps.length - 1] !== 1) return null;
  return steps;
}

const truthy = (v) => String(v ?? "").trim() === "1";

// The train's knobs from the environment, each with its default when unset or
// invalid (an invalid value adds a warning). `overrides` (CLI flags) win.
export function parseKnobs(env = {}, overrides = {}) {
  const warnings = [];
  const int = (name, fallback) => {
    const raw = env[name];
    if (raw == null || String(raw).trim() === "") return fallback;
    if (!POSITIVE_INT.test(String(raw).trim())) {
      warnings.push(`invalid ${name}=${JSON.stringify(raw)}; using ${fallback}`);
      return fallback;
    }
    return Number(String(raw).trim());
  };
  let playSteps = [...KNOB_DEFAULTS.playSteps];
  if (env.FACTORY_TRAIN_PLAY_STEPS != null && String(env.FACTORY_TRAIN_PLAY_STEPS).trim() !== "") {
    const parsed = parsePlaySteps(env.FACTORY_TRAIN_PLAY_STEPS);
    if (parsed) playSteps = parsed;
    else {
      warnings.push(
        `invalid FACTORY_TRAIN_PLAY_STEPS=${JSON.stringify(env.FACTORY_TRAIN_PLAY_STEPS)} (increasing fractions in (0,1] ending at 1); using ${playSteps.join(",")}`,
      );
    }
  }
  return {
    enabled: overrides.enabled ?? truthy(env.FACTORY_TRAIN),
    dryRun: overrides.dryRun ?? truthy(env.FACTORY_TRAIN_DRY_RUN),
    quietMin: int("FACTORY_TRAIN_QUIET_MIN", KNOB_DEFAULTS.quietMin),
    playSteps,
    playStepH: int("FACTORY_TRAIN_PLAY_STEP_H", KNOB_DEFAULTS.playStepH),
    laneMaxAttempts: int("FACTORY_TRAIN_LANE_MAX_ATTEMPTS", KNOB_DEFAULTS.laneMaxAttempts),
    laneStaleMin: int("FACTORY_TRAIN_LANE_STALE_MIN", KNOB_DEFAULTS.laneStaleMin),
    laneMaxMin: int("FACTORY_TRAIN_LANE_MAX_MIN", KNOB_DEFAULTS.laneMaxMin),
    webWaitMin: int("FACTORY_TRAIN_WEB_WAIT_MIN", KNOB_DEFAULTS.webWaitMin),
    pollMin: int("FACTORY_TRAIN_POLL_MIN", KNOB_DEFAULTS.pollMin),
    storeMaxAttempts: int("FACTORY_TRAIN_STORE_MAX_ATTEMPTS", KNOB_DEFAULTS.storeMaxAttempts),
    // The store texts (ADR-0132) are on unless this is exactly 0.
    texts: String(env.FACTORY_TRAIN_TEXTS ?? "").trim() !== "0",
    warnings,
  };
}

// ── Which platforms a range ships ───────────────────────────────────────────

// Root files that change every app's dependency graph.
const ROOT_DEP_FILE = /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$|^patches\//;
const WEB_PATH = /^(apps\/web\/|packages\/shared\/|supabase\/)/;

function fileList(files) {
  return (Array.isArray(files) ? files : String(files ?? "").split("\n"))
    .map((f) => String(f).trim())
    .filter(Boolean);
}

// The changed files that put <platform> in a train.
//   web:     apps/web/, packages/shared/, supabase/ and the root dependency
//            files (Markdown excluded)
//   mobile / desktop: dispatch-release.mjs laneRebuildTriggers narrowed to
//            the app's own directory, packages/shared/ and the root dependency
//            files. laneRebuildTriggers alone also counts scripts/ and every
//            other root file (it decides whether an old beta is still current,
//            where over-counting is the safe side); a public store release for
//            a factory script change is not.
export function trainPlatformTriggers(files, platform) {
  const list = fileList(files);
  if (platform === "web") {
    return list.filter((f) => !/\.md$/i.test(f) && (WEB_PATH.test(f) || ROOT_DEP_FILE.test(f)));
  }
  if (platform === "mobile" || platform === "desktop") {
    const appDir = `apps/${platform}/`;
    return laneRebuildTriggers(list, platform).filter(
      (f) => f.startsWith(appDir) || f.startsWith("packages/shared/") || ROOT_DEP_FILE.test(f),
    );
  }
  throw new Error(`unknown platform: ${platform}`);
}

// {web, mobile, desktop} booleans from each platform's changed files (each
// platform diffs from its own last production commit).
export function trainPlatforms(filesByPlatform = {}) {
  const out = {};
  for (const p of PLATFORMS) out[p] = trainPlatformTriggers(filesByPlatform[p] ?? [], p).length > 0;
  return out;
}

// Where a file changes no app: the factory's own code, docs, CI and repo
// tooling. Anything else, a root build file such as turbo.json, .nvmrc or the
// root index.js / app.json included, counts as an app change at merge.
const NO_APP_DIR = /^(scripts|docs|\.github|\.claude|\.husky|support-attachments)\//;
const NO_APP_ROOT_FILE =
  /^(\.coderabbit\.yaml|\.gitignore|\.prettierignore|\.prettierrc|commitlint\.config\.ts|sonar-project\.properties|server\.json|LICENSE)$/;

function noAppFile(f) {
  return NO_APP_DIR.test(f) || NO_APP_ROOT_FILE.test(f) || /\.md$/i.test(f);
}

// What one merged card's changed files (`gh pr diff --name-only`) put in a
// train: {platforms, appChange} (ADR-0116). A card goes past the train only
// when every file is in a known no-app place (noAppFile): that is stricter
// than trainPlatforms, so such a card is one the train would close out with no
// app changes anyway, and an unknown file sends a card to On Beta as before.
// An empty list is unknown too, never "no app changes".
export function cardScope(files) {
  const list = fileList(files);
  const platforms = trainPlatforms({ web: list, mobile: list, desktop: list });
  const appChange = list.length === 0 || anyPlatform(platforms) || !list.every(noAppFile);
  return { platforms, appChange };
}

const VERSION_FILES = new Set(["apps/mobile/package.json", "apps/desktop/package.json"]);

// One of the factory's own version-bump commits (release-version.mjs
// bumpCommitTitle: "chore(release): mobile 1.8.0, desktop 0.6.0", touching only
// the two package.json files). It changes no app behaviour, so it never puts a
// platform in a train: otherwise every post-release bump would start a
// version-only store release of its own.
export function isVersionBumpCommit(commit) {
  const subject = String(commit?.subject ?? String(commit?.body ?? "").split("\n")[0] ?? "").trim();
  const files = Array.isArray(commit?.files) ? commit.files : [];
  return (
    /^chore\(release\): /.test(subject) &&
    files.length > 0 &&
    files.every((f) => VERSION_FILES.has(f))
  );
}

// {web, mobile, desktop} file lists from commits, each platform counting only
// the commits after its own last production commit (inRange[p], a Set of
// shas) and none of the factory's version-bump commits.
export function trainFilesFromCommits(commits = [], inRange = {}) {
  const out = { web: [], mobile: [], desktop: [] };
  for (const c of commits) {
    if (isVersionBumpCommit(c)) continue;
    for (const p of PLATFORMS) {
      if (inRange[p]?.has?.(c.sha)) out[p].push(...(c.files ?? []));
    }
  }
  for (const p of PLATFORMS) out[p] = [...new Set(out[p])];
  return out;
}

export function anyPlatform(platforms) {
  return PLATFORMS.some((p) => Boolean(platforms?.[p]));
}

// Store platforms a train releases: mobile → iOS + Android, desktop → macOS.
export function storePlatformsOf(platforms) {
  return [
    ...(platforms?.mobile ? ["ios", "android"] : []),
    ...(platforms?.desktop ? ["macos"] : []),
  ];
}

export function lanesOf(platforms) {
  return APPS.filter((a) => Boolean(platforms?.[a]));
}

// ── Support fixes in a range ────────────────────────────────────────────────

// Support issues a range ships, each with the platforms it reaches. A support
// issue is in when a commit referencing it (Closes/Fixes/Resolves #N) is after
// platform p's last production commit and its files put p in the train.
//   commits:  [{sha, body, files}]
//   inRange:  {web, mobile, desktop}: Set of the commit shas after that
//             platform's last production commit
//   support:  Map number → {title, state ("open"|"closed"), stateReason}
// → [{number, title, platforms: [...]}], sorted by number. Open issues and
// ones closed as not planned are left out.
export function supportFixesInRange({ commits = [], inRange = {}, support = new Map() } = {}) {
  const found = new Map();
  for (const c of commits) {
    const refs = extractIssueRefs(String(c?.body ?? ""));
    if (refs.length === 0) continue;
    const plats = PLATFORMS.filter(
      (p) => inRange[p]?.has?.(c.sha) && trainPlatformTriggers(c.files ?? [], p).length > 0,
    );
    if (plats.length === 0) continue;
    for (const n of refs) {
      const info = support.get(n);
      if (!info) continue;
      if (String(info.state ?? "").toLowerCase() !== "closed") continue;
      if (String(info.stateReason ?? "").toLowerCase() === "not_planned") continue;
      const entry = found.get(n) ?? { number: n, title: info.title ?? "", platforms: new Set() };
      for (const p of plats) entry.platforms.add(p);
      found.set(n, entry);
    }
  }
  return [...found.values()]
    .sort((a, b) => a.number - b.number)
    .map((e) => ({ ...e, platforms: PLATFORMS.filter((p) => e.platforms.has(p)) }));
}

// ── Tags and candidates ─────────────────────────────────────────────────────

export function mobileTagPrefix(version, platform) {
  return `mobile@${version}+${platform}.`;
}
export function desktopTagPrefix(version) {
  return `desktop@${version}+`;
}

// The highest `<prefix><digits>` tag: {tag, build} or null.
export function highestBuildTag(tags, prefix) {
  let best = null;
  for (const tag of tags ?? []) {
    if (typeof tag !== "string" || !tag.startsWith(prefix)) continue;
    const rest = tag.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(rest)) continue;
    const build = Number(rest);
    if (!best || build > best.build) best = { tag, build };
  }
  return best;
}

// A release tag's parts: mobile@1.8.0+ios.92, mobile@1.8.0+android.95,
// desktop@0.6.0+112. Null for anything else (mobile-alpha@… included).
export function parseReleaseTag(tag) {
  let m = /^mobile@(\d+\.\d+\.\d+)\+(ios|android)\.([1-9]\d*)$/.exec(String(tag ?? ""));
  if (m) return { app: "mobile", version: m[1], platform: m[2], build: Number(m[3]) };
  m = /^desktop@(\d+\.\d+\.\d+)\+([1-9]\d*)$/.exec(String(tag ?? ""));
  if (m) return { app: "desktop", version: m[1], platform: "macos", build: Number(m[2]) };
  return null;
}

// Candidates a finished lane produced, from the tags pointing at the cut
// commit: {ios, android} for mobile, {macos} for desktop; a missing one is null.
export function laneCandidatesFromTags(lane, version, tags) {
  if (lane === "mobile") {
    const ios = highestBuildTag(tags, mobileTagPrefix(version, "ios"));
    const android = highestBuildTag(tags, mobileTagPrefix(version, "android"));
    return {
      ios: ios ? { build: ios.build, tag: ios.tag } : null,
      android: android ? { versionCode: android.build, tag: android.tag } : null,
    };
  }
  if (lane === "desktop") {
    const macos = highestBuildTag(tags, desktopTagPrefix(version));
    return { macos: macos ? { build: macos.build, tag: macos.tag } : null };
  }
  throw new Error(`unknown lane: ${lane}`);
}

// The candidate keys a lane fills.
export function laneCandidateKeys(lane) {
  if (lane === "mobile") return ["ios", "android"];
  if (lane === "desktop") return ["macos"];
  throw new Error(`unknown lane: ${lane}`);
}

export function laneHasCandidates(train, lane) {
  return laneCandidateKeys(lane).every((k) => Boolean(train?.candidates?.[k]));
}

export function candidatesComplete(train) {
  const p = train?.platforms ?? {};
  for (const lane of lanesOf(p)) if (!laneHasCandidates(train, lane)) return false;
  if (p.web && !train?.candidates?.web) return false;
  return true;
}

// The log key of one candidate dispatch: one per attempt, so a retry never
// reads the exit code of the attempt it replaces.
export function laneLogKey({ issue, sha, lane, attempt }) {
  return `train-${issue}-${String(sha).slice(0, 12)}-${lane}-a${attempt}`;
}

// ── Store lanes ─────────────────────────────────────────────────────────────

const ROOT_FOR = Object.freeze({ ios: "mobile", android: "mobile", macos: "desktop" });

export function formatRollout(r) {
  return String(Number(Number(r).toFixed(3)));
}

// The pnpm command line of one train store lane, validated against the exact
// allowlist (assertTrainStoreLane). → {platform, op, root, cwd, command, args, commandLine}
export function storeLaneSpec(op, platform, params = {}) {
  const root = ROOT_FOR[platform];
  if (!root) throw new Error(`unknown store platform: ${platform}`);
  const cwd = `apps/${root}`;
  const apple = [
    "require_tag:true",
    "submit:true",
    "automatic_release:true",
    "phased_release:true",
  ];
  const texts = params.texts ? [`texts:${params.texts}`] : [];
  let args;
  if (platform === "ios" || platform === "macos") {
    const prefix = platform === "ios" ? ":ios" : "";
    if (op === "promote") {
      args = [`release:promote${prefix}`, `build_number:${params.build}`, ...apple, ...texts];
    } else if (op === "texts") args = [`release:texts${prefix}`];
    else if (op === "status") args = [`release:status${prefix}`, `version:${params.version}`];
    else if (op === "phased") {
      args = [`release:phased${prefix}`, `action:${params.action}`, `version:${params.version}`];
    }
  } else if (platform === "android") {
    if (op === "promote") {
      args = [
        "release:promote:android",
        `version_code:${params.versionCode}`,
        `rollout:${formatRollout(params.rollout)}`,
        "require_tag:true",
        ...texts,
        ...(params.dryRun ? ["dry_run:true"] : []),
      ];
    } else if (op === "rollout") {
      args = [
        "release:rollout:android",
        `version_code:${params.versionCode}`,
        `rollout:${formatRollout(params.rollout)}`,
      ];
    } else if (op === "halt") args = ["release:halt:android", `version_code:${params.versionCode}`];
    else if (op === "status") args = ["release:status:android"];
    else if (op === "texts") args = ["release:texts:android"];
  }
  if (!args) throw new Error(`no ${op} lane for ${platform}`);
  const spec = { platform, op, root, cwd, command: "pnpm", args };
  assertTrainStoreLane(spec);
  return { ...spec, commandLine: `pnpm ${args.join(" ")}` };
}

// Strip ANSI colour codes Fastlane may wrap a line in.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

// The LAST `DRAFTO_RESULT {json}` line of a lane's output, parsed, or null. The
// line may carry Fastlane's `[HH:MM:SS]: ` prefix.
export function parseDraftoResult(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].replace(ANSI, "").trim();
    const at = line.indexOf("DRAFTO_RESULT ");
    if (at === -1) continue;
    const prefix = line.slice(0, at);
    if (prefix !== "" && !/^\[[^\]]*\]:?\s*$/.test(prefix)) continue;
    try {
      const value = JSON.parse(line.slice(at + "DRAFTO_RESULT ".length));
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // A truncated line: keep looking further up.
    }
  }
  return null;
}

// App Store Connect states (appStoreState or appVersionState).
const APPLE_RELEASED = new Set(["READY_FOR_SALE", "READY_FOR_DISTRIBUTION"]);
const APPLE_REJECTED = new Set([
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
  "DEVELOPER_REJECTED",
  "REPLACED_WITH_NEW_VERSION",
]);
const APPLE_PENDING_DEVELOPER = new Set(["PENDING_DEVELOPER_RELEASE"]);
const APPLE_UNSUBMITTED = new Set(["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW"]);

// "released" | "rejected" | "pending-developer" | "unsubmitted" | "in-flight"
export function appleStateClass(state) {
  if (state == null || state === "") return "unsubmitted";
  const s = String(state).toUpperCase();
  if (APPLE_RELEASED.has(s)) return "released";
  if (APPLE_REJECTED.has(s)) return "rejected";
  if (APPLE_PENDING_DEVELOPER.has(s)) return "pending-developer";
  if (APPLE_UNSUBMITTED.has(s)) return "unsubmitted";
  return "in-flight";
}

// Does a Play status result show <versionCode> on production already?
// → {status, userFraction} of that release, or null.
export function playReleaseFor(result, versionCode) {
  const releases = Array.isArray(result?.releases) ? result.releases : [];
  const code = Number(versionCode);
  const rel = releases.find(
    (r) => Array.isArray(r?.versionCodes) && r.versionCodes.map(Number).includes(code),
  );
  if (!rel) return null;
  const status = String(rel.status ?? "");
  if (!["inProgress", "completed", "halted"].includes(status)) return null;
  const fraction =
    rel.userFraction == null ? (status === "completed" ? 1 : null) : Number(rel.userFraction);
  return { status, userFraction: fraction };
}

// Why Google Play refused a rollout step or a halt of <versionCode>, from the
// lane's log. play_release.rb raises these as the lane's error (fastlane
// prints the message; there is no DRAFTO_RESULT line then):
//   "not-on-track"  the code is no longer on the production track: a later
//                   promote replaced it, or the Play Console changed the track
//   "draft"         only a draft on production, so no user has it
//   "halted"        halted on production, outside the train
//   "completed"     already rolled out to everyone
// → one of those, or null for any other failure (which is retried).
export function playRefusal(text, versionCode) {
  const code = Number(versionCode);
  if (!Number.isInteger(code) || code <= 0) return null;
  const t = String(text ?? "");
  const says = (rest) => new RegExp(`Version code ${code} is ${rest}`).test(t);
  if (says("not on the production track")) return "not-on-track";
  if (says("(only )?a draft on production")) return "draft";
  if (says("halted on production")) return "halted";
  if (says("already rolled out to everyone")) return "completed";
  return null;
}

// The next Play rollout fraction after `current`, or null at the top.
export function nextRolloutStep(current, steps = KNOB_DEFAULTS.playSteps) {
  const c = Number(current);
  return steps.find((s) => s > c + 1e-9) ?? null;
}

// ── Release progress ────────────────────────────────────────────────────────

// Has <platform> released? Apple: READY_FOR_SALE; Android: promoted (its staged
// rollout continues after); web: promoted on Vercel.
export function platformReleased(train, platform) {
  const s = train?.stores?.[platform];
  if (!s) return false;
  if (platform === "android") return Boolean(s.promotedAt);
  if (platform === "web") return Boolean(s.promotedAt);
  return Boolean(s.releasedAt);
}

export function storesReleased(train) {
  return storePlatformsOf(train?.platforms).every((p) => platformReleased(train, p));
}

export function allReleased(train) {
  if (!storesReleased(train)) return false;
  return !train?.platforms?.web || platformReleased(train, "web");
}

// ── Approval gates ──────────────────────────────────────────────────────────

// The labels that open the approval gates. Each vouches only for what the
// train showed when the label was first seen (gateCoverage).
export const GATE_LABELS = Object.freeze([PROD_MIGRATED_LABEL, HOSTED_CONFIG_LABEL]);

// What each gate label covers on this cut: a hash of the migrations' names and
// SQL (train.migrationsHash), and of supabase/config.toml, at the cut. A train
// cut before migrationsHash existed falls back to a hash of the names. Null
// where the gate doesn't apply (no migrations; no config change).
export function gateCoverage(train) {
  const migrations = [...(train?.migrations ?? [])].map(String).sort();
  return {
    [PROD_MIGRATED_LABEL]: migrations.length
      ? String(train.migrationsHash ?? hashText(migrations.join("\n")))
      : null,
    [HOSTED_CONFIG_LABEL]: train?.hostedConfig ? String(train.hostedConfigHash ?? "changed") : null,
  };
}

// The PRs whose own hosted-config-applied label (ADR-0065) vouches for this
// cut's hosted config (config.toml and the email templates), so the Release
// issue needs no second one: their numbers, or [] when the operator still has
// to say so (ADR-0128). <prs> has one entry per commit in the train that touched
// those files: the PR it merged, or null. Each needs the label now, added
// (labelledAt) after the PR's last change to those files (changedAt), both in
// ms. <cutMatches>: the cut has those files as at the newest PR's head; a PR
// merged while behind main can land a combination nobody vouched for.
export function configVouchers({ prs = [], cutMatches = false }) {
  const vouches = (pr) =>
    Boolean(pr?.labels?.includes(HOSTED_CONFIG_LABEL)) &&
    Number.isFinite(pr.changedAt) &&
    pr.labelledAt > pr.changedAt;
  if (!prs.length || !cutMatches || !prs.every(vouches)) return [];
  return [...new Set(prs.map((pr) => pr.number))].sort((a, b) => a - b);
}

const configPrsOf = (train) => (train?.hostedConfig ? (train.hostedConfigPrs ?? []) : []);
const prList = (prs) => prs.map((n) => `#${n}`).join(", ");

// What still blocks a drag to Approved: [{key, text}], empty when it can ship.
export function unmetGates({ train, labels = [] }) {
  const have = new Set(labels.map((l) => String(l)));
  const unmet = [];
  if (!candidatesComplete(train)) {
    unmet.push({ key: "candidates", text: "the candidate builds aren't all ready yet" });
  }
  if ((train?.migrations ?? []).length > 0 && !have.has(PROD_MIGRATED_LABEL)) {
    unmet.push({
      key: "migrations",
      text: `this train has ${train.migrations.length} migration(s): push them to production, then add the \`${PROD_MIGRATED_LABEL}\` label`,
    });
  }
  if (train?.hostedConfig && !have.has(HOSTED_CONFIG_LABEL) && !configPrsOf(train).length) {
    unmet.push({
      key: "hosted-config",
      text: `\`supabase/config.toml\` changed: apply it to both hosted Supabase projects, then add the \`${HOSTED_CONFIG_LABEL}\` label`,
    });
  }
  return unmet;
}

// ── Operator comments ───────────────────────────────────────────────────────

// Is this comment the operator's `/cut`? The first non-empty line starts with
// `/cut`, the author is the repo OWNER, and it isn't one of our own comments.
export function isCutCommand(comment) {
  const body = String(comment?.body ?? "");
  if (body.includes("drafto-factory") || body.includes("drafto-release-train")) return false;
  const assoc = String(comment?.authorAssociation ?? comment?.author_association ?? "");
  if (assoc !== "OWNER") return false;
  const first = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  return /^\/cut(\s|$)/i.test(first ?? "");
}

export function hashText(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

// ── Customer-facing labels and "Now live" ───────────────────────────────────

// The fingerprint key and build of each production platform.
export function nowLiveKeys(train) {
  const c = train?.candidates ?? {};
  const out = {};
  if (train?.platforms?.mobile) {
    if (c.ios) out.ios = { platform: "ios-store", build: String(c.ios.build) };
    if (c.android)
      out.android = { platform: "android-store", build: String(c.android.versionCode) };
  }
  if (train?.platforms?.desktop && c.macos) {
    out.macos = { platform: "macos-store", build: String(c.macos.build) };
  }
  if (train?.platforms?.web) {
    out.web = { platform: "web", build: String(train.cutSha ?? "").slice(0, 12) };
  }
  return out;
}

// Did the train's Google Play promote go straight to 100% (a single-step
// FACTORY_TRAIN_PLAY_STEPS, or a release Play reports completed)? The same
// test as pushRollout's `full` (release-train.mjs).
function playRolloutFull(train) {
  const s = train?.stores?.android;
  return Number(s?.rollout) >= 1 || s?.status === "completed";
}

export function trackLabel(train, platform) {
  const c = train?.candidates ?? {};
  const v = train?.versions ?? {};
  if (platform === "ios") return `App Store (version ${v.mobile}, build ${c.ios?.build})`;
  if (platform === "android") {
    if (playRolloutFull(train)) {
      return `Google Play (version ${v.mobile}, build ${c.android?.versionCode})`;
    }
    return `Google Play (version ${v.mobile}, build ${c.android?.versionCode}; rolling out gradually over the next few days)`;
  }
  if (platform === "macos") return `Mac App Store (version ${v.desktop}, build ${c.macos?.build})`;
  if (platform === "web") return "drafto.eu";
  throw new Error(`unknown platform: ${platform}`);
}

// The production platforms an issue's "Now live" names: ios/android for
// mobile, macos for desktop, web for web.
export function releasePlatformsFor(appPlatforms) {
  const out = [];
  if (appPlatforms.includes("mobile")) out.push("ios", "android");
  if (appPlatforms.includes("desktop")) out.push("macos");
  if (appPlatforms.includes("web")) out.push("web");
  return out;
}

function joinList(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// The marker one train's "Now live" comment carries on every issue: its
// presence means that issue was already announced for this train.
export function releasedMarker(trainIssue) {
  return markerFor(`released:${trainIssue}`);
}

// One "Now live" comment for an issue. `appPlatforms`: the train platforms
// (web/mobile/desktop) this issue reaches. Support issues get the customer-
// facing text the support agent forwards (PROGRESS_MARKER); cards get the
// factory wording. Every announced platform carries its now-live fingerprint
// (lib/now-live.mjs, with the production keys ios-store, android-store,
// macos-store and web, so it never collides with a beta's).
export function nowLiveComment({ train, appPlatforms, support = false }) {
  const keys = nowLiveKeys(train);
  const plats = releasePlatformsFor(appPlatforms).filter((p) => keys[p]);
  const tracks = plats.map((p) => trackLabel(train, p));
  const fps = plats.map((p) => nowLiveFingerprint(keys[p].platform, keys[p].build));
  const head = support
    ? `Now live: ${joinList(tracks)}.`
    : tracks.length
      ? `🚀 **Released to production** with release train #${train.issue}: ${joinList(tracks)}.`
      : `✅ **Closed out** with release train #${train.issue}: no app changes in this card, so nothing was built or shipped.`;
  const markers = [support ? PROGRESS_MARKER : null, releasedMarker(train.issue), ...fps].filter(
    Boolean,
  );
  return { body: `${head} ${markers.join(" ")}`, fingerprints: fps, platforms: plats };
}

export function releasedComment(train) {
  const plats = [...storePlatformsOf(train.platforms), ...(train.platforms?.web ? ["web"] : [])];
  if (!plats.length) {
    return "✅ **Closed out.** No app changes, so nothing was built or shipped. The cards above are in **Released**.";
  }
  const lines = [
    `✅ **Released.** \`${sha12(train.cutSha)}\` is live: ${plats.map((p) => trackLabel(train, p)).join("; ")}.`,
  ];
  if (train.platforms?.mobile && !playRolloutFull(train)) {
    lines.push(
      "",
      "The Google Play staged rollout keeps rising on its timer after this issue closes.",
    );
  }
  return lines.join("\n");
}

// ── Finishing ───────────────────────────────────────────────────────────────

// The lightweight production tags a released train pushes at its cut commit.
export function prodTagNames(train) {
  const p = train?.platforms ?? {};
  const v = train?.versions ?? {};
  const c = train?.candidates ?? {};
  const tags = [];
  if (p.web) tags.push(`prod/web@${String(train.cutSha).slice(0, 12)}`);
  if (p.mobile) {
    tags.push(
      `prod/ios@${v.mobile}+${c.ios?.build}`,
      `prod/android@${v.mobile}+${c.android?.versionCode}`,
    );
  }
  if (p.desktop) tags.push(`prod/macos@${v.desktop}+${c.macos?.build}`);
  return tags;
}

// lastProd after a train released: each released app moves to the cut commit.
export function applyRelease(lastProd, train, at) {
  const p = train?.platforms ?? {};
  const v = train?.versions ?? {};
  const c = train?.candidates ?? {};
  const out = {
    ...lastProd,
    web: { ...lastProd.web },
    mobile: { ...lastProd.mobile },
    desktop: { ...lastProd.desktop },
  };
  if (p.web) {
    out.web = { ...out.web, sha: train.cutSha, deploymentId: c.web?.deploymentId ?? null, at };
  }
  if (p.mobile) {
    out.mobile = {
      ...out.mobile,
      version: v.mobile,
      iosVersion: v.mobile,
      androidVersion: v.mobile,
      sha: train.cutSha,
      iosBuild: c.ios?.build ?? null,
      androidVersionCode: c.android?.versionCode ?? null,
      at,
    };
  }
  if (p.desktop) {
    out.desktop = {
      ...out.desktop,
      version: v.desktop,
      sha: train.cutSha,
      macosBuild: c.macos?.build ?? null,
      at,
    };
  }
  return out;
}

// What keeps a bump PR from merging. hard: needs the operator (red checks,
// review threads, a diff that isn't version-only, wrong refs, a conflict);
// soft: wait (checks pending, mergeability not computed yet).
export function bumpBlockers(check) {
  const hard = [];
  const soft = [];
  if (check?.refsOk === false) hard.push(check.refsReason ?? "the PR's refs are wrong");
  if (check?.diffOk === false) hard.push(`diff: ${check.diffReason ?? "not version-only"}`);
  if (check?.requiredChecks === "red")
    hard.push(`required checks red (${check.checksDetail ?? "?"})`);
  else if (check?.requiredChecks !== "green") {
    soft.push(
      `required checks ${check?.requiredChecks ?? "unknown"} (${check?.checksDetail ?? "?"})`,
    );
  }
  if (Number(check?.openThreads ?? 0) > 0)
    hard.push(`${check.openThreads} unresolved review thread(s)`);
  if (check?.mergeable === false) hard.push(`mergeable: ${check.mergeableState ?? "CONFLICTING"}`);
  else if (check?.mergeable !== true) soft.push("GitHub hasn't computed mergeability yet");
  return { hard, soft };
}

// ── Release issue body ──────────────────────────────────────────────────────

const STATE_TEXT = Object.freeze({
  collecting:
    "collecting — merged cards wait here. The factory cuts candidates once `main` has been quiet and green.",
  bumping: "bumping — a version-only PR raises the app versions before the candidates are built.",
  building: "building — candidate builds are being made from the cut commit.",
  ready: "ready — smoke-test the candidates, then drag this issue to **Approved** to release.",
  releasing: "releasing — approved; the stores and drafto.eu are being released.",
  closingOut:
    "closing out — no app changes, so nothing to build or approve; the cards move to Released.",
  blocked: "blocked — see the comment below for the reason and the recovery commands.",
  released:
    "released — every platform is live; the factory moves the cards to **Released** and closes this issue.",
});

const sha12 = (s) => (s ? String(s).slice(0, 12) : "—");

function lastProdText(lastProd, app) {
  const lp = lastProd?.[app] ?? {};
  if (app === "mobile") {
    // A bootstrap after a partial release can leave the stores on different
    // versions; the recorded version is then the higher of the two.
    if (lp.iosVersion && lp.androidVersion && lp.iosVersion !== lp.androidVersion) {
      return `iOS ${lp.iosVersion} (${lp.iosBuild}), Android ${lp.androidVersion} (${lp.androidVersionCode})`;
    }
    return lp.version
      ? `${lp.version} (iOS ${lp.iosBuild}, Android ${lp.androidVersionCode})`
      : "—";
  }
  if (app === "desktop") return lp.version ? `${lp.version} (build ${lp.macosBuild})` : "—";
  return lp.sha ? `\`${sha12(lp.sha)}\`` : "—";
}

// ── Release status table (an approved train) ────────────────────────────────

// The operator's zone. The body shows times in it, formatted from the
// recorded timestamps only, so the body stays deterministic (no clock).
const BODY_TIME_ZONE = "Europe/Warsaw";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// Apple's phased release reaches every user on its 7th day.
const APPLE_PHASED_DAYS = 7;

function zonedParts(iso) {
  const d = new Date(iso ?? "");
  if (iso == null || iso === "" || Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: BODY_TIME_ZONE,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(d);
  return Object.fromEntries(parts.map((x) => [x.type, x.value]));
}

// "13 Dec 18:27 CET" (CEST in summer), or "?" for a missing or bad time.
export function fmtTime(iso) {
  const p = zonedParts(iso);
  return p ? `${p.day} ${p.month} ${p.hour}:${p.minute} ${p.timeZoneName}` : "?";
}

// "19 Dec", or "?".
export function fmtDate(iso) {
  const p = zonedParts(iso);
  return p ? `${p.day} ${p.month}` : "?";
}

const PLATFORM_NAME = Object.freeze({
  ios: "iOS",
  android: "Android",
  macos: "macOS",
  web: "Web (drafto.eu)",
});

const pct = (f) => `${Math.round(Number(f ?? 0) * 100)}%`;

function blockedHere(t, platform) {
  return t.state === "blocked" && t.blockedPlatform === platform;
}

// The live Play rollout record of this train's Android candidate, if any.
function trainRollout(t, rollouts) {
  const code = t.candidates?.android?.versionCode;
  if (code == null) return null;
  return (rollouts ?? []).find((r) => r.versionCode === code) ?? null;
}

function appleRow(t, platform, knobs) {
  const s = t.stores?.[platform];
  const cls = appleStateClass(s?.state);
  const blocked = blockedHere(t, platform) ? "See the **Blocked** comment below." : null;
  if (!s || (!s.submittedAt && cls === "unsubmitted")) {
    return {
      status: s?.attempts ? `Submit failed ${s.attempts}×, retrying` : "Not submitted yet",
      next: blocked ?? "The factory submits it for App Review.",
    };
  }
  if (cls === "released" || s.releasedAt) {
    const since = fmtTime(s.releasedAt);
    const ph = String(s.phasedRelease?.state ?? "").toUpperCase();
    if (ph === "PAUSED") {
      return {
        status: `✅ Live since ${since}; phased release **paused**`,
        next: "Resume it in App Store Connect, or with `resume-apple`.",
      };
    }
    if (ph === "ACTIVE" && s.phasedRelease?.wasPaused) {
      return {
        status: `✅ Live since ${since} (phased release, resumed after a pause)`,
        next: "Apple's phased release continues from the day it paused, so it reaches every user later than 7 days after release.",
      };
    }
    if (ph === "ACTIVE" && s.releasedAt) {
      const all = new Date(Date.parse(s.releasedAt) + (APPLE_PHASED_DAYS - 1) * DAY_MS);
      return {
        status: `✅ Live since ${since} (phased release)`,
        next: `Apple's ${APPLE_PHASED_DAYS}-day phased release reaches every user about ${fmtDate(all.toISOString())}.`,
      };
    }
    return { status: `✅ Live for every user since ${since}`, next: "—" };
  }
  if (cls === "rejected") {
    return {
      status: `❌ Rejected (\`${s.state}\`)`,
      next: blocked ?? "See the **Blocked** comment below.",
    };
  }
  if (cls === "pending-developer") {
    return {
      status: "⏸ Approved by Apple, waiting for a manual release",
      next: "Press **Release this version** in App Store Connect.",
    };
  }
  const at = fmtTime(s.submittedAt);
  const submitted = at === "?" ? "" : ` (submitted ${at})`;
  const st = String(s.state ?? "").toUpperCase();
  const status =
    st === "WAITING_FOR_REVIEW"
      ? `⏳ Waiting for App Review${submitted}`
      : st === "IN_REVIEW"
        ? `🔎 In App Review${submitted}`
        : `🔎 App Store Connect: \`${s.state ?? "submitted"}\`${submitted}`;
  return {
    status,
    next: blocked ?? `Apple decides; the factory checks every ${knobs.pollMin} min.`,
  };
}

function androidRow(t, knobs, rollouts) {
  const s = t.stores?.android;
  const blocked = blockedHere(t, "android") ? "See the **Blocked** comment below." : null;
  if (!s?.promotedAt) {
    return {
      status: s?.attempts ? `Promote failed ${s.attempts}×, retrying` : "Not started",
      next: blocked ?? "The factory promotes it to production with a staged rollout.",
    };
  }
  const r = trainRollout(t, rollouts);
  const fraction = r?.rollout ?? s.rollout;
  const since = fmtTime(r?.lastStepAt ?? r?.startedAt ?? s.promotedAt);
  if (r?.supersededAt) {
    return { status: `Replaced on the production track at ${pct(fraction)}`, next: "—" };
  }
  // A halt that was asked for but has not run (or gave up) leaves the
  // rollout serving users: say so, never "halted".
  if (r?.haltFailed) {
    return {
      status: `⚠️ ${pct(fraction)} of users; **the halt failed**`,
      next: "Halt it in the Play Console (`retry` tries again).",
    };
  }
  if (r?.haltPending) {
    return {
      status: `🟡 ${pct(fraction)} of users; halt queued`,
      next: "The factory halts it on the next tick.",
    };
  }
  if (r?.halted) {
    return {
      status: `⛔ Halted at ${pct(fraction)}`,
      next: "Resume it in the Play Console.",
    };
  }
  if (r?.completedAt || Number(fraction) >= 1) {
    return { status: `✅ 100% of users since ${since}`, next: "—" };
  }
  const status = `🟡 ${pct(fraction)} of users since ${since}`;
  if (r?.stalled) return { status, next: "The rollout step keeps failing; see the comment below." };
  const steps = (knobs.playSteps ?? []).filter((x) => x > Number(fraction) + 1e-9);
  const start = Date.parse(r?.nextStepAt ?? "");
  if (!steps.length || Number.isNaN(start)) return { status, next: "—" };
  const at = steps.map(
    (x, i) =>
      `${pct(x)} at ${fmtTime(new Date(start + i * knobs.playStepH * HOUR_MS).toISOString())}`,
  );
  return {
    status,
    next: `${at.join(", then ")} (each on the first tick after that time).`,
  };
}

function webRow(t) {
  const s = t.stores?.web;
  if (s?.promotedAt)
    return { status: `✅ Live on drafto.eu since ${fmtTime(s.promotedAt)}`, next: "—" };
  const waitingFor = storePlatformsOf(t.platforms)
    .filter((sp) => !platformReleased(t, sp))
    .map((sp) => PLATFORM_NAME[sp]);
  if (blockedHere(t, "web")) {
    return { status: "❌ The promote failed", next: "See the **Blocked** comment below." };
  }
  if (!waitingFor.length) {
    return { status: "Promoting to drafto.eu", next: "On the next tick." };
  }
  const dpl = t.candidates?.web?.deploymentId;
  return {
    status: `⏸ Staged${dpl ? ` (\`${dpl}\`)` : ""}`,
    next: `Promoted to drafto.eu once ${waitingFor.join(" and ")} ${waitingFor.length > 1 ? "are" : "is"} live.`,
  };
}

// What the train waits on, in one line.
function waitingOn(t, rollouts) {
  const waits = [];
  for (const sp of storePlatformsOf(t.platforms)) {
    if (platformReleased(t, sp)) continue;
    const name = PLATFORM_NAME[sp];
    if (sp === "android") {
      waits.push("the Google Play promote");
      continue;
    }
    const cls = appleStateClass(t.stores?.[sp]?.state);
    if (cls === "rejected") waits.push(`a fix for ${name}'s App Review rejection`);
    else if (cls === "pending-developer")
      waits.push(`the manual release of ${name} in App Store Connect`);
    else if (!t.stores?.[sp]?.submittedAt) waits.push(`the App Review submission of ${name}`);
    else waits.push(`Apple's review of ${name}`);
  }
  if (waits.length) return waits.join("; ");
  if (t.platforms?.web && !platformReleased(t, "web")) return "the drafto.eu promote";
  const r = trainRollout(t, rollouts);
  const open = r && !r.completedAt && !r.halted && !r.supersededAt && Number(r.rollout) < 1;
  const tail = !open
    ? ""
    : r.stalled
      ? "; the Google Play rollout is stalled (`retry` steps it again)"
      : "; Google Play keeps rolling out on its schedule";
  return `nothing: every platform is live${tail}`;
}

function releaseStatusLines(t, knobs, rollouts) {
  const p = t.platforms ?? {};
  const v = t.versions ?? {};
  const c = t.candidates ?? {};
  const ver = (x) => (x ? ` ${x}` : "");
  const rows = [];
  if (p.mobile) {
    rows.push([`iOS${ver(v.mobile)} (build ${c.ios?.build ?? "?"})`, appleRow(t, "ios", knobs)]);
    rows.push([
      `Android${ver(v.mobile)} (versionCode ${c.android?.versionCode ?? "?"})`,
      androidRow(t, knobs, rollouts),
    ]);
  }
  if (p.desktop) {
    rows.push([
      `macOS${ver(v.desktop)} (build ${c.macos?.build ?? "?"})`,
      appleRow(t, "macos", knobs),
    ]);
  }
  if (p.web) rows.push(["Web (drafto.eu)", webRow(t)]);
  const out = ["### Release status", "", "| Platform | Status | Next |", "| --- | --- | --- |"];
  for (const [name, row] of rows) {
    out.push(`| ${name} | ${row.status} | ${row.next} |`);
  }
  out.push("", `**Waiting on:** ${waitingOn(t, rollouts)}.`);
  return out;
}

// The Release issue's body. Deterministic in its inputs (no clock), so an
// unchanged train renders the same text and its hash says "no edit needed".
export function renderIssueBody(
  train,
  { lastProd = {}, knobs = KNOB_DEFAULTS, pendingBump = null, rollouts = [] } = {},
) {
  const t = train ?? {};
  const p = t.platforms ?? {};
  const v = t.versions ?? {};
  const c = t.candidates ?? {};
  const lines = [BODY_MARKER];
  if (t.dryRun || knobs.dryRun) {
    lines.push("", "> **DRY RUN** — nothing is shipped. The factory only shows what it would do.");
  }
  const closingOut = t.approval?.auto === "no-app-changes";
  // After approval the body reports progress instead of the steps to approve.
  const approved = Boolean(t.approval) && !closingOut;
  const stateKey = closingOut
    ? "closingOut"
    : approved && t.state !== "blocked" && allReleased(t)
      ? "released"
      : t.state;
  lines.push("", `**State:** ${STATE_TEXT[stateKey] ?? t.state}`);
  if (t.state === "blocked" && t.blockedReason) {
    lines.push("", `**Blocked:** ${t.blockedReason} (from \`${t.blockedFrom}\`)`);
  }
  if (t.cutSha) lines.push("", `**Cut:** \`${t.cutSha}\` at ${fmtTime(t.cutAt)}`);
  if (pendingBump?.pr) {
    lines.push(
      "",
      `**Waiting for:** the post-release version bump PR #${pendingBump.pr} to merge before the next cut.`,
    );
  }
  if (t.bump?.pr) lines.push("", `**Version bump:** PR #${t.bump.pr} (${t.bump.reason}).`);
  if (approved && anyPlatform(t.platforms)) {
    lines.push("", ...releaseStatusLines(t, knobs, rollouts));
  }

  lines.push(
    "",
    "### Platforms",
    "",
    "| Platform | In this train | Version | Live now |",
    "| --- | --- | --- | --- |",
    `| iOS + Android (\`apps/mobile\`) | ${p.mobile ? "yes" : "no"} | ${p.mobile ? (v.mobile ?? "at cut") : "—"} | ${lastProdText(lastProd, "mobile")} |`,
    `| macOS (\`apps/desktop\`) | ${p.desktop ? "yes" : "no"} | ${p.desktop ? (v.desktop ?? "at cut") : "—"} | ${lastProdText(lastProd, "desktop")} |`,
    `| Web (drafto.eu) | ${p.web ? "yes" : "no"} | ${p.web && t.cutSha ? `\`${sha12(t.cutSha)}\`` : "—"} | ${lastProdText(lastProd, "web")} |`,
  );

  lines.push("", "### Cards");
  if ((t.cards ?? []).length === 0) lines.push("", "_No On Beta cards._");
  else {
    lines.push("");
    for (const n of t.cards) lines.push(`- #${n} ${t.cardTitles?.[n] ?? ""}`.trimEnd());
  }
  lines.push("", "### Support fixes");
  if ((t.supportIssues ?? []).length === 0) lines.push("", "_None._");
  else {
    lines.push("");
    for (const n of t.supportIssues) {
      const plats = t.supportPlatforms?.[n] ?? [];
      lines.push(
        `- #${n} ${t.supportTitles?.[n] ?? ""}${plats.length ? ` (${plats.join(", ")})` : ""}`.trimEnd(),
      );
    }
  }

  if (!anyPlatform(p)) {
    lines.push(
      "",
      "_No app changes since the last release: there is nothing to build or approve. The factory closes these cards out on its next tick, without a release._",
    );
  }

  lines.push(
    "",
    "### Candidates",
    "",
    "| Platform | Build | Where to get it |",
    "| --- | --- | --- |",
  );
  const sim = (x) => (x?.simulated ? " _(dry run: newest existing tag)_" : "");
  if (p.mobile) {
    lines.push(
      `| iOS | ${c.ios ? `build ${c.ios.build ?? "?"}${sim(c.ios)}` : "pending"} | TestFlight |`,
    );
    lines.push(
      `| Android | ${c.android ? `versionCode ${c.android.versionCode ?? "?"}${sim(c.android)}` : "pending"} | Google Play internal testing |`,
    );
  }
  if (p.desktop) {
    lines.push(
      `| macOS | ${c.macos ? `build ${c.macos.build ?? "?"}${sim(c.macos)}` : "pending"} | TestFlight (Mac) |`,
    );
  }
  if (p.web) {
    lines.push(
      `| Web | ${c.web ? `\`${c.web.deploymentId}\`` : "pending"} | ${c.web?.url ? `https://${c.web.url} (staged production deployment: Vercel SSO, production database)` : "the staged Vercel production deployment"} |`,
    );
  }
  if (!p.mobile && !p.desktop && !p.web) lines.push("| — | — | — |");

  if (knobs.texts && !closingOut) {
    lines.push(
      ...renderTextsSection(t.texts, storePlatformsOf(p), {
        approved: Object.fromEntries(
          Object.entries(t.approvedTexts ?? {}).map(([k, x]) => [k, x.payload]),
        ),
        held: t.textsHeld ?? {},
        compare: !(t.dryRun || knobs.dryRun),
      }),
    );
  }

  lines.push("", "### Gates");
  const migs = t.migrations ?? [];
  if (migs.length) {
    lines.push(
      "",
      approved
        ? "Migrations in this train (pushed to production before approval):"
        : `Migrations in this train (push them to production first, then add \`${PROD_MIGRATED_LABEL}\`):`,
      "",
    );
    for (const m of migs) lines.push(`- \`${m}\``);
  } else lines.push("", "- No migrations.");
  lines.push(
    !t.hostedConfig
      ? "- No `supabase/config.toml` change."
      : approved
        ? "- `supabase/config.toml` changed (applied to both hosted projects before approval)."
        : configPrsOf(t).length
          ? `- \`supabase/config.toml\` changed, and is already applied to both hosted projects (\`${HOSTED_CONFIG_LABEL}\` on ${prList(configPrsOf(t))}).`
          : `- \`supabase/config.toml\` changed: apply it to both hosted projects, then add \`${HOSTED_CONFIG_LABEL}\`.`,
  );

  if (!approved) {
    lines.push(
      "",
      "### How to ship",
      "",
      "1. Smoke-test every candidate above. They use the **production** database, the same as users.",
      knobs.texts && storePlatformsOf(p).length
        ? "2. Read the store texts above, then drag this issue to **Approved**. That is the production approval for every platform in the train and for its texts."
        : "2. Drag this issue to **Approved**. That is the production approval for every platform in the train.",
      "3. The factory submits iOS and macOS (automatic release, phased), starts the Google Play staged rollout, and promotes drafto.eu once every store has released.",
      "",
      "Comment `/cut` to cut the candidates now instead of waiting for `main` to go quiet.",
    );
  }

  lines.push(
    "",
    "### Knobs",
    "",
    `\`FACTORY_TRAIN_QUIET_MIN=${knobs.quietMin}\` · \`FACTORY_TRAIN_PLAY_STEPS=${(knobs.playSteps ?? []).join(",")}\` · \`FACTORY_TRAIN_PLAY_STEP_H=${knobs.playStepH}\` · \`FACTORY_TRAIN_POLL_MIN=${knobs.pollMin}\` · \`FACTORY_TRAIN_DRY_RUN=${knobs.dryRun ? 1 : 0}\``,
  );
  return lines.join("\n");
}

// ── Comments ────────────────────────────────────────────────────────────────

const CLI = "node scripts/lib/release-train.mjs";

export function readyComment(train) {
  const c = train.candidates ?? {};
  const p = train.platforms ?? {};
  const lines = ["🚂 **Release candidates are ready.**", ""];
  if (p.mobile) {
    lines.push(`- iOS: TestFlight build ${c.ios?.build} (version ${train.versions?.mobile})`);
    lines.push(`- Android: Google Play internal testing, versionCode ${c.android?.versionCode}`);
  }
  if (p.desktop)
    lines.push(`- macOS: TestFlight build ${c.macos?.build} (version ${train.versions?.desktop})`);
  if (p.web) {
    lines.push(
      `- Web: ${c.web?.url ? `https://${c.web.url}` : c.web?.deploymentId} — the staged production deployment (Vercel SSO; it uses the production database)`,
    );
  }
  if (!anyPlatform(p))
    lines.push("- No app changes: approving closes the cards out without a release.");
  lines.push("", "**Smoke test** (production database):", "");
  if (p.mobile || p.desktop) {
    lines.push("- [ ] Each app opens, signs in, syncs, and opens and edits a note.");
  }
  if (p.web) lines.push("- [ ] The staged web deployment signs in and opens and edits a note.");
  lines.push("- [ ] The changes of the cards above work as described.");
  const gates = unmetGates({ train, labels: [] }).filter((g) => g.key !== "candidates");
  if (gates.length) {
    lines.push("", "**Before approving:**", "");
    for (const g of gates) lines.push(`- ${g.text}.`);
  }
  lines.push("", "Then drag this issue to **Approved** to release.");
  return lines.join("\n");
}

export function gatesComment(unmet) {
  return [
    "⏸️ **Approved, but not released yet.** These gates are still open:",
    "",
    ...unmet.map((g) => `- ${g.text}.`),
    "",
    "The factory checks again every tick and releases as soon as they're met; the issue can stay in **Approved**.",
  ].join("\n");
}

export function releasingComment(train) {
  const plats = [...storePlatformsOf(train.platforms), ...(train.platforms?.web ? ["web"] : [])];
  return [
    `🚀 **Releasing** \`${sha12(train.cutSha)}\` to production: ${plats.join(", ") || "nothing (no app changes)"}.`,
    "",
    "iOS and macOS are submitted with automatic, phased release; Google Play starts a staged rollout; drafto.eu is promoted once every store platform has released.",
    "",
    `Emergency stops: \`${CLI} halt-android --version-code <N>\`, \`${CLI} pause-apple --platform ios|macos\`.`,
  ].join("\n");
}

export function recutComment(reason) {
  return `🔁 **Re-cutting.** ${reason} The candidates are rebuilt from the new \`main\`; drag this issue to **Approved** again once the new candidates are posted.`;
}

// The Apple platform (ios | macos) an App Review rejection blocked the
// releasing train on, or null. Only that cause is watched: a build mismatch or
// a failed lane keeps its manual recovery.
export function reviewWatchPlatform(train) {
  if (train?.state !== "blocked" || train.blockedFrom !== "releasing") return null;
  if (train.blockedCause !== "app-review") return null;
  const p = train.blockedPlatform;
  if (p !== "ios" && p !== "macos") return null;
  return train.stores?.[p]?.releasedAt ? null : p;
}

export function blockedComment(train) {
  const watching = reviewWatchPlatform(train);
  return [
    `🛑 **Release train blocked** (in \`${train.blockedFrom}\`): ${train.blockedReason}`,
    "",
    "Recovery:",
    "",
    ...(watching
      ? [
          `- The train keeps checking App Store Connect. Once ${watching} build ${train.candidates?.[watching]?.build ?? "?"} is back in review (fixed and resubmitted in App Store Connect), the train resumes by itself.`,
        ]
      : []),
    `- Fix the cause, then \`${CLI} retry\` on the Mac mini (factory checkout). It returns the train to \`${train.blockedFrom}\` with fresh attempts.`,
    train.approval
      ? "- The train is approved, so it can't be re-cut; a rejected build needs a fix card, a new train and a new approval."
      : "- Or drag this issue back to **On Beta**: the train restarts collecting and cuts fresh candidates.",
    train.approval
      ? `- To abandon it: pause the factory (\`node scripts/lib/state-cli.mjs factory:pause\`), run \`${CLI} reset-train\`, then \`${CLI} bootstrap\` with what went live (runbook: Release train, setup step 4), close this issue and run \`node scripts/lib/state-cli.mjs factory:resume\`.`
      : `- To abandon it: \`${CLI} reset-train\`, then close this issue.`,
  ].join("\n");
}

// Posted when the review watch sees the candidate back in App Review.
export function reviewResumedComment({ platform, state, build, was }) {
  return [
    `▶️ **Release train resumed.** App Store Connect shows ${platform} build ${build} as \`${state}\`, so the block (${was}) is over. The train is releasing again.`,
  ].join("\n");
}

// A gate label the train took off again: it vouched for other migrations (names
// or SQL) or another config.toml than this cut's (or went on before the cut
// listed them).
export function staleGateComment(label, train) {
  if (label === PROD_MIGRATED_LABEL) {
    const migrations = train?.migrations ?? [];
    return [
      `🏷️ **Removed \`${label}\`.** It covers the migrations, names and SQL, that the train showed when the label was added, and this cut's are different (a migration was added or its SQL changed), or the label went on before the cut listed any. The migrations in this train now:`,
      "",
      ...migrations.map((m) => `- \`${m}\``),
      "",
      `Push the ones production doesn't have yet (an edited migration that production already recorded needs a new migration, since \`supabase db push\` won't re-apply it), then add \`${label}\` again.`,
    ].join("\n");
  }
  return `🏷️ **Removed \`${label}\`.** It covers \`supabase/config.toml\` as it was at the cut when the label was added, and this cut's file is different (or the label went on before the cut). ${
    configPrsOf(train).length
      ? `Nothing to do: \`${label}\` on ${prList(configPrsOf(train))} covers this cut's file.`
      : `Apply it to both hosted Supabase projects, then add \`${label}\` again.`
  }`;
}

// The Release issue sat in Approved before its candidates were posted.
export function earlyApprovalComment() {
  return "↩️ **Moved back to On Beta.** This issue was already in **Approved** when the candidates above were posted, so that drag can't have been about them. Smoke-test them, then drag it to **Approved** again.";
}

// A halt that kept failing.
export function haltFailedComment(versionCode, attempts) {
  return `🛑 **Halting the Google Play rollout of versionCode ${versionCode} failed ${attempts} times.** The train stopped trying, and it still won't raise that rollout. Halt it in the Play Console now. To have the train try again, fix the cause and run \`${CLI} retry\`.`;
}

export function rolloutStalledComment(versionCode, rollout, attempts) {
  return `⚠️ **The Google Play rollout of versionCode ${versionCode} is stuck at ${Math.round(Number(rollout) * 100)}%:** raising it failed ${attempts} times. Raise it in the Play Console, or fix the cause and run \`${CLI} retry\`.`;
}

export function pendingDeveloperReleaseComment(platform) {
  return `⏳ **${platform === "macos" ? "macOS" : "iOS"} is approved by App Review but waiting for a manual release.** Press **Release this version** in App Store Connect; the train continues once it is on sale.`;
}

// Vercel auto-assignment was found on. stillOn: turning it off didn't take
// (the read-back after the PATCH still shows it on).
export function driftComment({ stillOn = false } = {}) {
  if (stillOn) {
    return "🚨 **Vercel auto-assignment is ON, and the factory could not turn it off** (`autoAssignCustomDomains` still reads true after the PATCH). New `main` deployments may go to drafto.eu without approval until it is off. Turn it off by hand in the Vercel project's production domain settings, or run `node scripts/lib/vercel-release.mjs ensure-staged` on the Mac mini, then check what drafto.eu serves now.";
  }
  return "⚠️ **Vercel auto-assignment was back on**, so new `main` deployments went straight to drafto.eu. The factory turned it off again (`autoAssignCustomDomains=false`). A promote after a rollback turns it on; check what drafto.eu serves now.";
}
