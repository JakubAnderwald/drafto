#!/usr/bin/env node
// Phase G: comment "Now live in <platform> <build>." on the support issues
// closed by PRs that landed in the current release.
//
// Walks `git log <last-tag>..HEAD --no-merges --format=%B -- <paths>`,
// extracts `Closes #N` / `Fixes #N` / `Resolves #N` references from each
// squashed commit body, intersects with `gh issue list --label support` so
// we only comment on actual support issues (not internal refactors that
// happen to reference a #N), and posts an idempotent progress comment on
// each match.
//
// Usage (called from apps/{mobile,desktop}/fastlane/Fastfile after
// post-release-notes.mjs uploads the notes):
//
//   node scripts/comment-released-issues.mjs \
//        --platform android|ios|macos \
//        --build <identifier> \
//        --track "<customer-facing label, e.g. 'TestFlight build 145'>" \
//        --tag-prefix mobile@|desktop@ \
//        [--tag-glob 'mobile@*+android.*'] \
//        --paths apps/mobile/,packages/shared/
//
// The range starts at the newest release tag that is not on HEAD, by the rule
// apps/mobile/scripts/generate-release-notes.sh uses: `--tag-glob` first, then
// `<tag-prefix>*`. iOS and Android share the `mobile@` prefix, so the mobile
// Fastfile passes `--tag-glob 'mobile@*+<platform>.*'` and each platform's walk
// starts at that platform's previous release. Desktop has one platform and
// needs no glob.
//
// `--track` is the customer-facing label that appears in the email — it
// should encode both the channel ("TestFlight" vs "App Store" vs "Google
// Play internal") and the build identifier in human-readable form. The
// caller composes it because Fastlane has direct access to the lane
// (beta vs production), the build number, and the marketing version.
//
// `--build` and `--platform` are used ONLY for the idempotency fingerprint
// `<!-- now-live:<platform>:<build> -->`. They never appear in the
// customer-visible message body.
//
// Idempotency: each comment carries the same `<!-- drafto-progress -->`
// marker as the other support-pipeline progress comments, AND a fingerprint
// `<!-- now-live:<platform>:<build> -->`. An issue is announced ONCE per
// platform: any existing fingerprint for the platform — whatever its build —
// posted since the issue's latest close suppresses a new one (see
// lib/now-live.mjs). Keying on the build alone let every later build whose tag
// range still covered the fix announce it again.
//
// Candidates are the tag-range `Closes #N` refs UNIONED with
// $DRAFTO_RELEASE_ISSUES (comma-separated issue numbers), which
// scripts/nightly-support.sh passes through dispatch-release.mjs
// --release-issues for the support fixes a lane was dispatched to ship. That
// is the nightly support runner's dispatch contract (ADR-0042): the lane
// announces what it was sent to ship, whatever the tag range holds. Either
// source is still intersected with the support-labelled issues.
//
// Production release train (the store / drafto.eu "Now live"):
//
//   node scripts/comment-released-issues.mjs \
//        --issues 812,815,820 --any-label \
//        --platform ios-store|macos-store|android-store|web \
//        --build <identifier> \
//        --track "App Store (version 1.8.0, build 92)"
//
//   --issues <csv>  An explicit candidate list, used INSTEAD of the tag-range
//                   walk (so --tag-prefix / --paths are not needed and git is
//                   never run). $DRAFTO_RELEASE_ISSUES is still unioned in.
//                   Strict: every entry must be an issue number.
//   --any-label     Don't intersect with the support-labelled issues: the
//                   train announces on its factory cards too. Each candidate is
//                   looked up on its own for its latest close; a pull request
//                   number is skipped.
//
// The production platform keys (ios-store, macos-store, android-store, web)
// are separate from the beta keys (android, ios, macos) in lib/now-live.mjs,
// so a TestFlight notice never suppresses the App Store one, nor vice versa.
// Any other --platform is refused.
//
// Pre-merge builds: when $DRAFTO_INTEST_ISSUE is set and non-empty (the
// factory's In Test dispatch, ADR-0030), the hook exits 0 without reading or
// posting anything. That build's head is an unmerged branch, which may hold
// support fixes that are not on main; the Fastfiles skip the release tag on
// the same test (`.to_s.empty?`).
//
// Best-effort: any individual comment failure is logged but does not abort
// the run — the rest of the release pipeline shouldn't fail because GitHub
// rate-limited a single comment.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isMainModule } from "./lib/is-main.mjs";
import { parseFlags } from "./lib/parse-flags.mjs";
import { extractIssueRefs } from "./lib/github-sync.mjs";
import {
  nowLiveFingerprint,
  hasNowLive,
  isNowLivePlatform,
  isNowLiveBuild,
  NOW_LIVE_ALL_PLATFORMS,
} from "./lib/now-live.mjs";

const execFileP = promisify(execFile);
const REPO = "JakubAnderwald/drafto";
const PROGRESS_MARKER = "<!-- drafto-progress -->";

let _execFileForTests = null;
export function _setExecFileForTests(impl) {
  _execFileForTests = impl;
}
async function run(cmd, args, { cwd } = {}) {
  const fn = _execFileForTests ?? execFileP;
  const { stdout } = await fn(cmd, args, { maxBuffer: 16 * 1024 * 1024, cwd });
  return stdout;
}

// Runs git and returns its trimmed stdout, or null if git failed.
async function gitOrNull(args, cwd) {
  try {
    return (await run("git", args, { cwd })).trim();
  } catch {
    return null;
  }
}

// The newest release tag that is not on HEAD, trying each glob in order — the
// rule apps/mobile/scripts/generate-release-notes.sh uses:
//   - newest by `-creatordate`, not by version: `mobile@1.7.0+ios.80` and
//     `mobile@1.7.0+android.88` compare "ios" against "android" under a version
//     sort, which says nothing about which shipped last. These are lightweight
//     tags, so creatordate is the tagged commit's date.
//   - every tag on HEAD is skipped, not just one: iOS TestFlight and the Play
//     tracks can all tag one commit, and `<HEAD tag>..HEAD` is empty.
// The first glob that leaves a tag wins. Returns { tag, glob }, or
// { tag: "", glob: null } when none does (the caller then walks all of HEAD).
// Best-effort: a failing git call reads as "no tags for that glob". `cwd` is
// the repository to run git in (default: the process's; the tests pass a
// temporary repo).
export async function findLastReleaseTag({ globs, cwd } = {}) {
  const head = await gitOrNull(["rev-parse", "HEAD"], cwd);
  for (const glob of globs ?? []) {
    const listed = await gitOrNull(["tag", "--list", glob, "--sort=-creatordate"], cwd);
    const tags = (listed ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const tag of tags) {
      // A tag that doesn't resolve to a commit can't start a range (`git log`
      // would fail on it and the walk would quietly find nothing), so skip it.
      const commit = await gitOrNull(["rev-parse", `${tag}^{commit}`], cwd);
      if (commit && commit !== head) return { tag, glob };
    }
  }
  return { tag: "", glob: null };
}

// Collect issue numbers referenced by `Closes #N` etc. in commits between
// `tag..HEAD`, restricted to the given paths so a desktop release doesn't
// claim mobile-only PRs as "now live".
export async function findClosedIssueNumbers({ tag, paths, cwd }) {
  const range = tag ? `${tag}..HEAD` : "HEAD";
  // Use a unique record separator (NUL) so multi-line commit bodies don't
  // confuse parsing.
  const args = ["log", range, "--no-merges", "--format=%B%x00", "--", ...paths];
  let stdout;
  try {
    stdout = await run("git", args, { cwd });
  } catch {
    return [];
  }
  const refs = new Set();
  for (const body of stdout.split("\0")) {
    for (const n of extractIssueRefs(body)) refs.add(n);
  }
  return [...refs].sort((a, b) => a - b);
}

// Issue numbers from $DRAFTO_RELEASE_ISSUES. Lenient: dispatch-release.mjs
// already validated the list, and a stray token must not cost the release its
// announcements, so anything that isn't an issue number is skipped.
export function parseReleaseIssuesEnv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[1-9][0-9]*$/.test(s))
    .map(Number);
}

// Issue numbers from --issues. Strict, unlike the env list: the caller (the
// release train) composed it, so a stray token is a bug to surface, not skip.
// An empty list is allowed and announces nothing.
export function parseIssuesFlag(raw) {
  const tokens = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const t of tokens) {
    if (!/^[1-9][0-9]*$/.test(t)) {
      throw new Error(`--issues: "${t}" is not an issue number (expected e.g. --issues 812,815)`);
    }
  }
  return [...new Set(tokens.map(Number))].sort((a, b) => a - b);
}

// Pull the bare boolean flags out of argv before parseFlags, which requires a
// value for every flag. Walks argv with parseFlags' own rules, so a flag's
// value that happens to read "--any-label" stays that flag's value. Accepts
// `--name` and `--name=true|1|false|0`.
export function extractBooleanFlags(argv, names) {
  const wanted = new Set(names);
  const bools = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const eq = key.indexOf("=");
    const name = eq === -1 ? key : key.slice(0, eq);
    if (wanted.has(name)) {
      if (eq === -1) {
        bools[name] = true;
      } else {
        const v = key.slice(eq + 1).toLowerCase();
        if (v === "true" || v === "1") bools[name] = true;
        else if (v === "false" || v === "0") bools[name] = false;
        else throw new Error(`--${name}: expected no value, true or false, got "${v}"`);
      }
      continue;
    }
    rest.push(arg);
    // `--key value`: the value is consumed with its flag, as parseFlags does.
    if (eq === -1 && i + 1 < argv.length) {
      rest.push(argv[i + 1]);
      i++;
    }
  }
  return { bools, rest };
}

// Is this a pre-merge (In Test) build? Same test as the Fastfiles' tag skip.
export function preMergeIssue(env) {
  const raw = env?.DRAFTO_INTEST_ISSUE;
  return raw === undefined || raw === null || String(raw) === "" ? null : String(raw);
}

// Tag-range refs ∪ explicitly-released issues, sorted and de-duplicated.
export function unionCandidates(rangeRefs, envRefs) {
  return [...new Set([...(rangeRefs ?? []), ...(envRefs ?? [])])].sort((a, b) => a - b);
}

// Support-labelled issues → their latest close time (null while open). The
// close time scopes the "already announced" check to the current fix.
async function getSupportIssues() {
  let stdout;
  try {
    // Paginate via the underlying API rather than `gh issue list --limit N`:
    // the CLI caps `--limit` and silently truncates beyond 500, which would
    // mean older support issues stop receiving "Now live" notifications once
    // the project crosses that threshold. `gh api --paginate` follows the
    // Link header to fetch every page and emits the concatenated JSON array.
    stdout = await run("gh", [
      "api",
      "--paginate",
      `repos/${REPO}/issues?labels=support&state=all&per_page=100`,
    ]);
  } catch {
    return new Map();
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return new Map();
  }
  // The `/issues` endpoint includes PRs (each PR is also an issue). We only
  // label issues with `support`, but filter defensively by the absence of
  // `.pull_request` so a future labelled PR doesn't slip into the candidate
  // set and confuse the per-issue comment posting below.
  const out = new Map();
  for (const entry of Array.isArray(data) ? data : []) {
    if (entry?.pull_request != null) continue;
    const n = Number(entry?.number);
    if (!Number.isInteger(n) || n <= 0) continue;
    out.set(n, typeof entry.closed_at === "string" ? entry.closed_at : null);
  }
  return out;
}

// --any-label: each candidate's own latest close (null while open), looked up
// one by one since there is no label to list by. Returns { kind, closedAt }:
//   kind "issue"  — announce it (closedAt scopes the duplicate check);
//   kind "pr"     — a pull request number, never announced;
//   kind "unknown"— the lookup failed. Announced anyway (best-effort, as the
//                   comment lookup below): with no close time, ANY earlier
//                   notice for the platform suppresses it, which errs toward
//                   silence only for an issue reopened and fixed again.
async function getIssueInfo(issueNumber) {
  let stdout;
  try {
    stdout = await run("gh", ["api", `repos/${REPO}/issues/${issueNumber}`]);
  } catch {
    return { kind: "unknown", closedAt: null };
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { kind: "unknown", closedAt: null };
  }
  if (data?.pull_request != null) return { kind: "pr", closedAt: null };
  return { kind: "issue", closedAt: typeof data?.closed_at === "string" ? data.closed_at : null };
}

// Has <platform> already been announced for this issue's current fix? A
// failed lookup reads as "no" (best-effort, as before): a duplicate notice is
// better than a fix nobody is told about.
async function alreadyAnnounced(issueNumber, platform, closedAt) {
  let stdout;
  try {
    // No --jq: `gh api --paginate` merges the pages of an array response into
    // one array, which a per-page --jq would not.
    stdout = await run("gh", ["api", "--paginate", `repos/${REPO}/issues/${issueNumber}/comments`]);
  } catch {
    return false;
  }
  let comments;
  try {
    comments = JSON.parse(stdout);
  } catch {
    return false;
  }
  return hasNowLive(comments, platform, { since: closedAt ?? undefined });
}

async function postNowLiveComment({ issueNumber, platform, build, track }) {
  const fp = nowLiveFingerprint(platform, build);
  const body = `Now live in ${track}. ${PROGRESS_MARKER} ${fp}`;
  await run("gh", ["issue", "comment", String(issueNumber), "--repo", REPO, "--body", body]);
}

const USAGE =
  'comment-released-issues.mjs requires --platform <p> --build <id> --track "<label>" and either --tag-prefix <p> --paths <a,b,c> or --issues <n,n,…> [--any-label]';

// Exported (with its `env`) for the tests; the CLI below calls it with argv.
export async function main(argv, env = process.env) {
  const { bools, rest } = extractBooleanFlags(argv, ["any-label"]);
  const { flags } = parseFlags(rest);
  const anyLabel = bools["any-label"] === true;
  const platform = flags.platform;
  const build = flags.build;
  // `--track` is required and is what the customer reads. `--platform` and
  // `--build` are kept for the idempotency fingerprint only; falling back to
  // the raw "android 145" wording would be a regression.
  const track = flags.track;
  const tagPrefix = flags["tag-prefix"];
  const pathsCsv = flags.paths;
  // `--issues=` (empty) is a valid, empty list, so test for presence.
  const explicit = flags.issues !== undefined;
  if (!platform || !build || !track || (!explicit && (!tagPrefix || !pathsCsv))) {
    throw new Error(USAGE);
  }
  if (!isNowLivePlatform(platform)) {
    throw new Error(
      `--platform must be one of ${NOW_LIVE_ALL_PLATFORMS.join(", ")} (got "${platform}")`,
    );
  }
  if (!isNowLiveBuild(build)) {
    throw new Error(
      `--build must be letters, digits, ".", "_", "+" or "-" with no "--" (got "${build}")`,
    );
  }
  const issuesFlag = explicit ? parseIssuesFlag(flags.issues) : null;
  let paths = [];
  if (!explicit) {
    paths = pathsCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (paths.length === 0) throw new Error("--paths must list at least one path");
  }

  // A pre-merge build announces nothing: its head is an unmerged branch.
  const preMerge = preMergeIssue(env);
  if (preMerge !== null) {
    process.stderr.write(
      `comment-released-issues: pre-merge build (DRAFTO_INTEST_ISSUE=${preMerge}), not announcing\n`,
    );
    return { commented: [], skipped: [], skippedNonSupport: [], skippedPreMerge: preMerge };
  }

  const envRefs = parseReleaseIssuesEnv(env.DRAFTO_RELEASE_ISSUES);
  let sourceRefs;
  if (explicit) {
    // The caller named the candidates; the tag range (and git) is not consulted.
    process.stderr.write(
      `comment-released-issues: --issues ${issuesFlag.length > 0 ? `#${issuesFlag.join(", #")}` : "(empty)"} (tag walk skipped)\n`,
    );
    sourceRefs = issuesFlag;
  } else {
    // Run git from the repository root. Fastlane starts this script inside
    // apps/mobile or apps/desktop, where `git log -- apps/mobile/` looks for
    // apps/mobile/apps/mobile/ and matches no commit at all: the tag range then
    // announced nothing, and only $DRAFTO_RELEASE_ISSUES produced notices.
    const root = (await gitOrNull(["rev-parse", "--show-toplevel"])) || undefined;

    // The platform glob first, then the whole prefix (e.g. the first release of
    // a platform). De-duplicated so a glob equal to `<prefix>*` is listed once.
    const globs = [...new Set([flags["tag-glob"], `${tagPrefix}*`].filter(Boolean))];
    const { tag, glob } = await findLastReleaseTag({ globs, cwd: root });
    process.stderr.write(
      `comment-released-issues: range ${tag ? `${tag}..HEAD (from ${glob})` : "(no tag)..HEAD"}\n`,
    );
    if (flags["tag-glob"] && tag && glob !== flags["tag-glob"]) {
      // Expected before a platform's first release; otherwise this platform's
      // tags are missing from this checkout (fetch them), and the range may start
      // at another platform's release and skip fixes this one never shipped.
      process.stderr.write(
        `comment-released-issues: warning: no ${flags["tag-glob"]} tag off HEAD, fell back to ${glob}\n`,
      );
    }
    sourceRefs = await findClosedIssueNumbers({ tag, paths, cwd: root });
  }

  if (envRefs.length > 0) {
    process.stderr.write(
      `comment-released-issues: DRAFTO_RELEASE_ISSUES adds #${envRefs.join(", #")}\n`,
    );
  }
  const candidates = unionCandidates(sourceRefs, envRefs);
  const commented = [];
  const skipped = [];
  const skippedNonSupport = [];
  const skippedPullRequests = [];
  const result = () =>
    anyLabel
      ? { commented, skipped, skippedNonSupport, skippedPullRequests }
      : { commented, skipped, skippedNonSupport };
  if (candidates.length === 0) {
    process.stderr.write(
      explicit
        ? "comment-released-issues: no candidate issues\n"
        : "comment-released-issues: no Closes #N refs in this range\n",
    );
    return result();
  }

  // Each candidate's latest close: from the support list, or (--any-label)
  // from the issue itself.
  const supportIssues = anyLabel ? null : await getSupportIssues();

  for (const issueNumber of candidates) {
    let closedAt;
    if (anyLabel) {
      const info = await getIssueInfo(issueNumber);
      if (info.kind === "pr") {
        skippedPullRequests.push(issueNumber);
        continue;
      }
      if (info.kind === "unknown") {
        process.stderr.write(
          `comment-released-issues: could not read issue #${issueNumber}; announcing unless any notice exists\n`,
        );
      }
      closedAt = info.closedAt;
    } else {
      if (!supportIssues.has(issueNumber)) {
        skippedNonSupport.push(issueNumber);
        continue;
      }
      closedAt = supportIssues.get(issueNumber);
    }
    if (await alreadyAnnounced(issueNumber, platform, closedAt)) {
      skipped.push(issueNumber);
      continue;
    }
    try {
      await postNowLiveComment({ issueNumber, platform, build, track });
      commented.push(issueNumber);
    } catch (err) {
      process.stderr.write(
        `comment-released-issues: failed on issue #${issueNumber}: ${err?.message ?? err}\n`,
      );
    }
  }
  return result();
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (out) => {
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    },
    (err) => {
      process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
      process.exit(1);
    },
  );
}
