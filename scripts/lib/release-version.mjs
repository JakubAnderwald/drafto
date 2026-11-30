#!/usr/bin/env node
// Version bumps for the production release train (ADR-0109).
//
// App Store Connect closes a released version's train to new TestFlight
// builds, so after every production release the factory raises the released
// apps to the next patch version. At cut time it raises a train with `feat:`
// commits to the next minor. Both go through a version-only PR that the factory
// opens and auto-merges, and a mechanical diff check makes sure nothing but the
// two `"version"` fields can ride along on that auto-merge.
//
// Pure helpers:
//   parseSemver, compareSemver, bumpSemver, decideBump, hasFeatCommits,
//   setPackageVersion, checkBumpDiff, bumpBranchName, bumpCommitTitle
// I/O (every git / gh call goes through the injectable exec):
//   openBumpPr   temp worktree from origin/main → edit → commit → push → PR
//   checkBumpPr  state, mergeability, required checks, review threads, diff
//   mergeBumpPr  squash-merge pinned to the head that checkBumpPr passed
//
// The required-check and review-thread reads mirror `requiredChecks` /
// `unresolvedThreads` in scripts/drive-issue.mjs (the --release merge gates).
// Those are closures inside createDriver and tied to factory/issue-<n> PRs, so
// they can't be imported; these are the same gh calls with the same meaning.
//
// CLI (JSON on stdout; errors as {"error": …} on stderr, exit 1):
//   decide --current <x.y.z> --released <x.y.z> [--feat 0|1]
//   check-pr --pr <n> [--expect-mobile <x.y.z>] [--expect-desktop <x.y.z>]

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { ghTimeoutMs } from "./gh-timeout.mjs";

const execFileP = promisify(execFile);

export const REPO = "JakubAnderwald/drafto";
export const BUMP_BRANCH_PREFIX = "release/bump-";
export const COMMIT_TRAILER = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
export const PR_FOOTER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
export const BUMP_PR_MARKER = "<!-- drafto-release-bump -->";
// The only files a bump PR may touch, keyed by app.
export const BUMP_FILES = Object.freeze({
  mobile: "apps/mobile/package.json",
  desktop: "apps/desktop/package.json",
});
const APPS = Object.freeze(["mobile", "desktop"]);
const NETWORK_TIMEOUT_MS = 180_000;
const SHA40 = /^[0-9a-f]{40}$/;

const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export class ReleaseVersionError extends Error {}

// ── Exec injection ──────────────────────────────────────────────────────────

let _execFileForTests = null;
// `impl(cmd, args, opts)` behaves like promisified execFile: resolve
// {stdout, stderr} or reject with an error carrying {code, stdout, stderr}. It
// may also resolve {code, stdout, stderr} with a non-zero code.
export function _setExecFileForTests(impl) {
  _execFileForTests = impl;
}

// {code, stdout, stderr}; throws unless allowFail when the command failed.
async function run(cmd, args, { cwd, allowFail = false, timeout } = {}) {
  const fn = _execFileForTests ?? execFileP;
  let r;
  try {
    const out = await fn(cmd, args, {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeout ?? (cmd === "gh" ? ghTimeoutMs() : NETWORK_TIMEOUT_MS),
    });
    r = {
      code: typeof out?.code === "number" ? out.code : 0,
      stdout: String(out?.stdout ?? ""),
      stderr: String(out?.stderr ?? ""),
    };
  } catch (err) {
    r = {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? err?.message ?? ""),
    };
  }
  if (r.code !== 0 && !allowFail) {
    const why = (r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.code}`;
    throw new ReleaseVersionError(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${why}`);
  }
  return r;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// "1.8.0" → {major, minor, patch}. Plain x.y.z only: app versions carry no
// pre-release or build suffix (the build number lives in the store).
export function parseSemver(v) {
  const m = SEMVER.exec(typeof v === "string" ? v.trim() : "");
  if (!m) throw new ReleaseVersionError(`not a plain x.y.z version: ${JSON.stringify(v)}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function formatSemver({ major, minor, patch }) {
  return `${major}.${minor}.${patch}`;
}

// -1 / 0 / 1.
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  for (const k of ["major", "minor", "patch"]) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  return 0;
}

export function bumpSemver(v, kind) {
  const s = parseSemver(v);
  if (kind === "patch") return formatSemver({ ...s, patch: s.patch + 1 });
  if (kind === "minor") return formatSemver({ major: s.major, minor: s.minor + 1, patch: 0 });
  if (kind === "major") return formatSemver({ major: s.major + 1, minor: 0, patch: 0 });
  throw new ReleaseVersionError(`unknown bump kind: ${JSON.stringify(kind)}`);
}

// The bump the train needs before it can build `current`, given what is live
// (`released`) and whether the train carries a `feat:` commit for that app:
//   current == released               → "patch" ("minor" with feat): ASC has
//                                       closed the released version's train
//   released < current < next minor   → "minor" with feat, else null (the
//                                       post-release patch bump already landed)
//   current ≥ released's next minor   → null (someone already raised it)
//   current < released                → throws: main is behind production
export function decideBump({ current, released, feat = false } = {}) {
  const cmp = compareSemver(current, released);
  if (cmp < 0) {
    throw new ReleaseVersionError(
      `main's version ${current} is below the released ${released}; fix package.json by hand`,
    );
  }
  if (cmp === 0) return feat ? "minor" : "patch";
  if (compareSemver(current, bumpSemver(released, "minor")) >= 0) return null;
  return feat ? "minor" : null;
}

// A conventional `feat` subject: `feat:`, `feat(scope):`, `feat!:`,
// `feat(scope)!:`.
const FEAT_SUBJECT = /^feat(\([^()\s][^()]*\))?!?:\s*\S/;
export function hasFeatCommits(subjects) {
  const list = Array.isArray(subjects) ? subjects : String(subjects ?? "").split("\n");
  return list.some((s) => FEAT_SUBJECT.test(String(s ?? "").trimStart()));
}

// Spans of every top-level `"version": <value>` in a JSON object text:
// [{valueStart, valueEnd, isString}] (valueEnd exclusive). A small scanner, so
// a nested "version" (an `engines` or `overrides` entry, say) is never touched
// and the file's formatting is kept byte for byte.
function topLevelVersionSpans(text) {
  const spans = [];
  let depth = 0;
  let i = 0;
  const n = text.length;
  const readString = (start) => {
    let j = start + 1;
    while (j < n) {
      const c = text[j];
      if (c === "\\") j += 2;
      else if (c === '"') return j + 1;
      else j += 1;
    }
    throw new ReleaseVersionError("package.json has an unterminated string");
  };
  const skipWs = (j) => {
    while (j < n && /\s/.test(text[j])) j += 1;
    return j;
  };
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      const end = readString(i);
      const after = skipWs(end);
      if (depth === 1 && text[after] === ":") {
        let key;
        try {
          key = JSON.parse(text.slice(i, end));
        } catch {
          key = null;
        }
        if (key === "version") {
          const vStart = skipWs(after + 1);
          if (text[vStart] === '"') {
            spans.push({ valueStart: vStart, valueEnd: readString(vStart), isString: true });
          } else {
            spans.push({ valueStart: vStart, valueEnd: vStart, isString: false });
          }
        }
      }
      i = end;
      continue;
    }
    if (c === "{" || c === "[") depth += 1;
    else if (c === "}" || c === "]") depth -= 1;
    i += 1;
  }
  return spans;
}

// Replace only the top-level "version" value of a package.json text.
export function setPackageVersion(text, newVersion) {
  parseSemver(newVersion);
  const src = String(text ?? "");
  let parsed;
  try {
    parsed = JSON.parse(src);
  } catch (err) {
    throw new ReleaseVersionError(`package.json is not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ReleaseVersionError("package.json is not a JSON object");
  }
  const spans = topLevelVersionSpans(src);
  if (spans.length !== 1) {
    throw new ReleaseVersionError(
      `expected exactly one top-level "version" in package.json, found ${spans.length}`,
    );
  }
  const [span] = spans;
  if (!span.isString) throw new ReleaseVersionError('package.json "version" is not a string');
  const out = `${src.slice(0, span.valueStart)}${JSON.stringify(newVersion)}${src.slice(span.valueEnd)}`;
  if (JSON.parse(out).version !== newVersion) {
    throw new ReleaseVersionError("package.json version edit did not take");
  }
  return out;
}

// The exact line pair a bump may change: the top-level key at Prettier's
// two-space indent (a nested "version" sits deeper).
const REMOVED_VERSION = /^- {2}"version": "([^"]+)",?$/;
const ADDED_VERSION = /^\+ {2}"version": "([^"]+)",?$/;
// File-level changes a version bump never has.
const FORBIDDEN_HEADERS =
  /^(new file mode|deleted file mode|old mode|new mode|rename from|rename to|copy from|copy to|similarity index|dissimilarity index|Binary files|GIT binary patch)/;

function appForFile(file) {
  return APPS.find((a) => BUMP_FILES[a] === file) ?? null;
}

function fail(reason) {
  return { ok: false, reason, versions: {} };
}

// Is this diff a version-only bump? `input` is a unified diff (`git diff` /
// `gh pr diff`), or {patch, numstat} where the optional `git diff --numstat`
// must agree with the patch. The diff may touch only apps/mobile/package.json
// and/or apps/desktop/package.json, each with exactly one `-  "version": …` /
// `+  "version": …` pair that raises the version. With `expect`
// ({mobile?, desktop?}), the files and target versions must match it exactly.
// → {ok, reason (null when ok), versions: {mobile?: {from, to}, desktop?: …}}
export function checkBumpDiff(input, { expect } = {}) {
  const patch = typeof input === "string" ? input : String(input?.patch ?? "");
  const numstat = typeof input === "string" ? null : (input?.numstat ?? null);
  const lines = patch.split("\n");
  const sections = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
      if (!m) return fail(`unreadable diff header: ${line}`);
      if (m[1] !== m[2]) return fail(`${m[1]} is renamed to ${m[2]}`);
      cur = { file: m[1], removed: [], added: [], other: [] };
      sections.push(cur);
      continue;
    }
    if (!cur) {
      if (line.trim() === "") continue;
      return fail(`text before the first diff header: ${line.slice(0, 80)}`);
    }
    if (FORBIDDEN_HEADERS.test(line)) return fail(`${cur.file}: ${line}`);
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const m = /^(?:---|\+\+\+) (?:a|b)\/(\S+)$/.exec(line);
      if (!m || m[1] !== cur.file) return fail(`${cur.file}: unexpected file header ${line}`);
      continue;
    }
    if (line.startsWith("index ") || line.startsWith("@@") || line.startsWith("\\")) continue;
    if (line.startsWith("-")) cur.removed.push(line);
    else if (line.startsWith("+")) cur.added.push(line);
    else if (line.startsWith(" ") || line === "") continue;
    else return fail(`${cur.file}: unexpected diff line ${line.slice(0, 80)}`);
  }
  if (sections.length === 0) return fail("the diff is empty");
  const versions = {};
  const seen = new Set();
  for (const s of sections) {
    const app = appForFile(s.file);
    if (!app)
      return fail(`${s.file} is not a version file (only ${Object.values(BUMP_FILES).join(", ")})`);
    if (seen.has(s.file)) return fail(`${s.file} appears twice in the diff`);
    seen.add(s.file);
    if (s.removed.length !== 1 || s.added.length !== 1) {
      return fail(
        `${s.file}: expected one removed and one added line, got -${s.removed.length} +${s.added.length}`,
      );
    }
    const from = REMOVED_VERSION.exec(s.removed[0])?.[1];
    const to = ADDED_VERSION.exec(s.added[0])?.[1];
    if (!from || !to) return fail(`${s.file}: the changed line is not the top-level "version"`);
    if (!SEMVER.test(from) || !SEMVER.test(to)) {
      return fail(`${s.file}: ${from} → ${to} is not a plain x.y.z version change`);
    }
    if (compareSemver(to, from) <= 0) return fail(`${s.file}: ${from} → ${to} does not raise it`);
    versions[app] = { from, to };
  }
  if (numstat != null) {
    const rows = String(numstat)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const files = new Set();
    for (const row of rows) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(row);
      if (!m) return fail(`unreadable numstat row: ${row}`);
      if (m[1] !== "1" || m[2] !== "1") return fail(`numstat: ${m[3]} changes ${m[1]}+/${m[2]}-`);
      files.add(m[3]);
    }
    const same = files.size === seen.size && [...files].every((f) => seen.has(f));
    if (!same) return fail("numstat and the patch list different files");
  }
  if (expect) {
    const want = APPS.filter((a) => expect[a] != null);
    const got = APPS.filter((a) => versions[a]);
    if (want.join(",") !== got.join(",")) {
      return fail(`expected changes to ${want.join(", ") || "nothing"}, got ${got.join(", ")}`);
    }
    for (const a of want) {
      if (versions[a].to !== expect[a]) {
        return fail(`${BUMP_FILES[a]}: raises to ${versions[a].to}, expected ${expect[a]}`);
      }
    }
  }
  return { ok: true, reason: null, versions };
}

function normaliseBumps(bumps) {
  const out = {};
  for (const key of Object.keys(bumps ?? {})) {
    if (!APPS.includes(key)) throw new ReleaseVersionError(`unknown app in bumps: ${key}`);
    if (bumps[key] == null) continue;
    parseSemver(bumps[key]);
    out[key] = bumps[key];
  }
  if (Object.keys(out).length === 0) throw new ReleaseVersionError("no version to bump");
  return out;
}

// release/bump-<mobile>-<desktop>; an app not in the bump reads "none".
export function bumpBranchName(bumps) {
  const b = normaliseBumps(bumps);
  return `${BUMP_BRANCH_PREFIX}${b.mobile ?? "none"}-${b.desktop ?? "none"}`;
}

// chore(release): mobile 1.8.0, desktop 0.6.0
export function bumpCommitTitle(bumps) {
  const b = normaliseBumps(bumps);
  return `chore(release): ${APPS.filter((a) => b[a])
    .map((a) => `${a} ${b[a]}`)
    .join(", ")}`;
}

const REASON_TEXT = Object.freeze({
  "pre-cut":
    "The release train is about to cut its candidates, and this raises the version they are built at.",
  "post-release":
    "These versions just shipped to production, and App Store Connect closes a released version to new TestFlight builds, so main moves to the next version.",
});

export function bumpPrBody({ bumps, reason, trainIssue, from = {} }) {
  const b = normaliseBumps(bumps);
  const rows = APPS.filter((a) => b[a]).map(
    (a) => `- \`${BUMP_FILES[a]}\`: ${from[a] ? `${from[a]} → ` : ""}${b[a]}`,
  );
  const train = trainIssue ? `release train #${trainIssue}` : "the release train";
  return [
    BUMP_PR_MARKER,
    `Factory version bump for ${train} (${reason}).`,
    "",
    REASON_TEXT[reason] ?? "",
    "",
    ...rows,
    "",
    'The diff changes only the top-level `"version"` field of each file above. The factory merges this PR once its required checks are green, it has no open review threads, and that diff check still passes.',
    "",
    PR_FOOTER,
  ]
    .filter((l, i, all) => !(l === "" && all[i - 1] === ""))
    .join("\n");
}

// ── I/O ─────────────────────────────────────────────────────────────────────

function git(args, opts) {
  return run("git", ["-c", "core.hooksPath=/dev/null", ...args], opts);
}

function gh(args, opts) {
  return run("gh", args, opts);
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}

async function originPackageVersion(repoRoot, base, app) {
  const r = await git(["show", `${base}:${BUMP_FILES[app]}`], { cwd: repoRoot });
  return { text: r.stdout, version: JSON.parse(r.stdout).version };
}

async function openPrForBranch(branch) {
  const r = await gh([
    "pr",
    "list",
    "--repo",
    REPO,
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number,url,headRefOid,isCrossRepository",
  ]);
  const list = JSON.parse(r.stdout || "[]");
  return (Array.isArray(list) ? list : []).find((p) => p && p.isCrossRepository !== true) ?? null;
}

// Open the version-only PR. bumps: {mobile?: "x.y.z", desktop?: "x.y.z"};
// reason: "pre-cut" | "post-release". Each target must be above origin/main's
// version. Idempotent per branch: an open PR on the bump branch is returned
// as-is. The versions it reads and the worktree it edits both come from the
// one origin/main commit fetched at the start, so the PR body's "from" is the
// base of the commit it opens. With dryRun it still fetches origin main
// (updating FETCH_HEAD and refs/remotes/origin/main in repoRoot) and reads the
// manifests from it, but creates no worktree, commit, remote branch or PR.
// → {number, url, headSha, branch, title, body, versions: {app: {from, to}},
//    dryRun, existing}
export async function openBumpPr({
  repoRoot = SCRIPT_REPO_ROOT,
  bumps,
  reason,
  trainIssue = null,
  dryRun = false,
  logDir,
  now = Date.now(),
} = {}) {
  const b = normaliseBumps(bumps);
  if (!Object.hasOwn(REASON_TEXT, reason)) {
    throw new ReleaseVersionError(`reason must be pre-cut or post-release, got ${reason}`);
  }
  if (trainIssue != null && !/^[1-9]\d*$/.test(String(trainIssue))) {
    throw new ReleaseVersionError(`bad train issue: ${trainIssue}`);
  }
  const branch = bumpBranchName(b);
  const title = bumpCommitTitle(b);
  await git(["fetch", "--quiet", "origin", "main"], { cwd: repoRoot });
  const base = (
    await git(["rev-parse", "--verify", "--quiet", "origin/main^{commit}"], { cwd: repoRoot })
  ).stdout.trim();
  if (!SHA40.test(base)) {
    throw new ReleaseVersionError(`couldn't resolve origin/main after the fetch: ${base}`);
  }
  const versions = {};
  for (const app of APPS.filter((a) => b[a])) {
    const { text, version } = await originPackageVersion(repoRoot, base, app);
    if (compareSemver(b[app], version) <= 0) {
      throw new ReleaseVersionError(
        `${app}: main is already at ${version}; refusing to "bump" it to ${b[app]}`,
      );
    }
    setPackageVersion(text, b[app]); // throws early on an unexpected file
    versions[app] = { from: version, to: b[app] };
  }
  const from = Object.fromEntries(Object.entries(versions).map(([a, v]) => [a, v.from]));
  const body = bumpPrBody({ bumps: b, reason, trainIssue, from });
  if (dryRun) {
    return {
      number: null,
      url: null,
      headSha: null,
      branch,
      title,
      body,
      versions,
      dryRun: true,
      existing: false,
    };
  }
  const existing = await openPrForBranch(branch);
  if (existing) {
    return {
      number: existing.number,
      url: existing.url,
      headSha: existing.headRefOid,
      branch,
      title,
      body,
      versions,
      dryRun: false,
      existing: true,
    };
  }

  const parent = logDir ?? path.join(repoRoot, "logs", "release-train");
  const wt = path.join(parent, `wt-${stamp(now)}-${process.pid}`);
  await fs.mkdir(parent, { recursive: true });
  let headSha;
  try {
    await git(["worktree", "add", "--detach", wt, base], { cwd: repoRoot });
    for (const app of Object.keys(versions)) {
      const file = path.join(wt, BUMP_FILES[app]);
      const text = await fs.readFile(file, "utf8");
      await fs.writeFile(file, setPackageVersion(text, b[app]));
    }
    await git(["add", "--", ...Object.keys(versions).map((a) => BUMP_FILES[a])], { cwd: wt });
    // Check our own commit before it leaves the machine: the same rule the
    // merge applies.
    const staged = await git(
      ["diff", "--cached", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"],
      { cwd: wt },
    );
    const check = checkBumpDiff(staged.stdout, { expect: b });
    if (!check.ok) throw new ReleaseVersionError(`bump diff refused: ${check.reason}`);
    // --no-verify: the temp worktree has no node_modules for the hooks.
    // --no-gpg-sign: an unattended commit can't rely on a signer, so a checkout
    // that turns on commit.gpgsign must not stop the bump (as the automated
    // commit in migration-renumber.mjs does).
    await git(
      ["commit", "--no-verify", "--no-gpg-sign", "--quiet", "-m", title, "-m", COMMIT_TRAILER],
      { cwd: wt },
    );
    headSha = (await git(["rev-parse", "HEAD"], { cwd: wt })).stdout.trim();
    // Forced: the branch is factory-owned, and a leftover from an attempt that
    // pushed but never opened its PR must not wedge the bump.
    await git(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`], { cwd: wt });
  } finally {
    await git(["worktree", "remove", "--force", wt], { cwd: repoRoot, allowFail: true });
    await git(["worktree", "prune"], { cwd: repoRoot, allowFail: true });
  }
  const created = await gh([
    "pr",
    "create",
    "--repo",
    REPO,
    "--base",
    "main",
    "--head",
    branch,
    "--title",
    title,
    "--body",
    body,
  ]);
  const url = created.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  const m = /\/pull\/(\d+)\s*$/.exec(url);
  if (!m) throw new ReleaseVersionError(`gh pr create printed no PR URL: ${url.slice(0, 200)}`);
  return {
    number: Number(m[1]),
    url,
    headSha,
    branch,
    title,
    body,
    versions,
    dryRun: false,
    existing: false,
  };
}

// Required checks of a PR: "green" | "pending" | "red", with the detail. Same
// call and reading as drive-issue.mjs `requiredChecks`: `gh pr checks
// --required` exits non-zero on a pending or failing check but still prints
// the JSON. No required check reported yet is pending, never green.
async function requiredChecks(number) {
  const r = await gh(
    ["pr", "checks", String(number), "--repo", REPO, "--required", "--json", "name,bucket"],
    { allowFail: true },
  );
  let list;
  try {
    list = JSON.parse(r.stdout || "[]");
  } catch {
    return { state: "pending", detail: (r.stderr || r.stdout).trim() || "couldn't read checks" };
  }
  if (!Array.isArray(list) || list.length === 0) {
    return { state: "pending", detail: (r.stderr || "no required checks reported yet").trim() };
  }
  const red = list.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
  if (red.length) {
    return { state: "red", detail: red.map((c) => `${c.name}: ${c.bucket}`).join(", ") };
  }
  const waiting = list.filter((c) => c.bucket !== "pass" && c.bucket !== "skipping");
  if (waiting.length) {
    return { state: "pending", detail: waiting.map((c) => `${c.name}: ${c.bucket}`).join(", ") };
  }
  return { state: "green", detail: `${list.length} required check(s) green` };
}

// Unresolved review threads across every page (drive-issue.mjs
// `unresolvedThreads`). A page that can't be read throws.
async function unresolvedThreads(number) {
  const [owner, name] = REPO.split("/");
  let open = 0;
  let cursor = null;
  for (let page = 0; page < 50; page++) {
    const args = [
      "api",
      "graphql",
      "-f",
      "query=query($o:String!,$n:String!,$p:Int!,$c:String){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}nodes{isResolved}}}}}",
      "-f",
      `o=${owner}`,
      "-f",
      `n=${name}`,
      "-F",
      `p=${number}`,
    ];
    if (cursor) args.push("-f", `c=${cursor}`);
    const conn = JSON.parse((await gh(args)).stdout)?.data?.repository?.pullRequest?.reviewThreads;
    if (!conn) throw new ReleaseVersionError(`couldn't read PR #${number}'s review threads`);
    open += (conn.nodes ?? []).filter((t) => !t.isResolved).length;
    if (!conn.pageInfo?.hasNextPage) return open;
    cursor = conn.pageInfo.endCursor;
  }
  throw new ReleaseVersionError(`PR #${number} has more review threads than this check reads`);
}

function assertPrNumber(number) {
  if (!/^[1-9]\d*$/.test(String(number ?? ""))) {
    throw new ReleaseVersionError(`bad PR number: ${number}`);
  }
  return Number(number);
}

const MERGEABLE = Object.freeze({ MERGEABLE: true, CONFLICTING: false });

// The bump PR's merge readiness, all read at one head.
// → {number, url, state: "OPEN"|"MERGED"|"CLOSED", mergeable: true|false|null
//    (null = GitHub hasn't computed it), mergeableState, mergeStateStatus,
//    headSha, headRefName, mergeCommitSha, requiredChecks: "green"|"pending"|"red"|null,
//    checksDetail, openThreads, diffOk, diffReason, versions, refsOk, refsReason,
//    ready, blockers: [string]}
// The checks, threads and diff are read only for an OPEN PR (null otherwise).
export async function checkBumpPr(number, { expect } = {}) {
  const n = assertPrNumber(number);
  const view = JSON.parse(
    (
      await gh([
        "pr",
        "view",
        String(n),
        "--repo",
        REPO,
        "--json",
        "number,url,state,isDraft,isCrossRepository,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,mergeCommit",
      ])
    ).stdout,
  );
  const out = {
    number: n,
    url: view.url ?? null,
    state: view.state ?? null,
    mergeable: Object.hasOwn(MERGEABLE, view.mergeable) ? MERGEABLE[view.mergeable] : null,
    mergeableState: view.mergeable ?? null,
    mergeStateStatus: view.mergeStateStatus ?? null,
    headSha: view.headRefOid ?? null,
    headRefName: view.headRefName ?? null,
    mergeCommitSha: view.mergeCommit?.oid ?? null,
    requiredChecks: null,
    checksDetail: null,
    openThreads: null,
    diffOk: null,
    diffReason: null,
    versions: {},
    refsOk: null,
    refsReason: null,
    ready: false,
    blockers: [],
  };
  const refsReason =
    view.isCrossRepository === true
      ? "the PR comes from a fork"
      : view.baseRefName !== "main"
        ? `base is ${view.baseRefName}, not main`
        : !String(view.headRefName ?? "").startsWith(BUMP_BRANCH_PREFIX)
          ? `head branch ${view.headRefName} is not a ${BUMP_BRANCH_PREFIX}* branch`
          : view.isDraft === true
            ? "the PR is a draft"
            : null;
  out.refsOk = refsReason === null;
  out.refsReason = refsReason;
  if (out.state !== "OPEN") {
    out.blockers.push(`PR is ${String(out.state ?? "unknown").toLowerCase()}`);
    return out;
  }
  const ci = await requiredChecks(n);
  out.requiredChecks = ci.state;
  out.checksDetail = ci.detail;
  out.openThreads = await unresolvedThreads(n);
  const diff = await gh(["pr", "diff", String(n), "--repo", REPO, "--color", "never"]);
  const check = checkBumpDiff(diff.stdout, { expect });
  out.diffOk = check.ok;
  out.diffReason = check.reason;
  out.versions = check.versions;

  if (!out.refsOk) out.blockers.push(out.refsReason);
  if (!out.diffOk) out.blockers.push(`diff: ${out.diffReason}`);
  if (out.requiredChecks !== "green") {
    out.blockers.push(`required checks ${out.requiredChecks} (${out.checksDetail})`);
  }
  if (out.openThreads !== 0) out.blockers.push(`${out.openThreads} unresolved review thread(s)`);
  if (out.mergeable !== true) out.blockers.push(`mergeable: ${out.mergeableState}`);
  out.ready = out.blockers.length === 0;
  return out;
}

// Squash-merge the bump PR at `headSha`, only when checkBumpPr passes at that
// very head (version-only diff, required checks green, no open threads,
// mergeable). GitHub's `sha` parameter refuses the merge if the head moved
// after the check. Then deletes the branch (a failure there is reported, not
// thrown: the merge already happened). Throws ReleaseVersionError when refused.
// → {number, merged: true, mergeSha, headSha, branch, branchDeleted}
export async function mergeBumpPr(number, headSha, { expect } = {}) {
  const n = assertPrNumber(number);
  if (!SHA40.test(String(headSha ?? ""))) {
    throw new ReleaseVersionError(`mergeBumpPr needs the 40-hex head sha, got ${headSha}`);
  }
  const check = await checkBumpPr(n, { expect });
  if (check.headSha !== headSha) {
    throw new ReleaseVersionError(
      `PR #${n}'s head is ${String(check.headSha).slice(0, 12)}, not ${headSha.slice(0, 12)}; nothing merged`,
    );
  }
  if (!check.ready) {
    throw new ReleaseVersionError(
      `PR #${n} isn't ready to merge (${check.blockers.join("; ")}); nothing merged`,
    );
  }
  const r = await gh(
    [
      "api",
      "--method",
      "PUT",
      `repos/${REPO}/pulls/${n}/merge`,
      "-f",
      "merge_method=squash",
      "-f",
      `sha=${headSha}`,
    ],
    { allowFail: true },
  );
  let body = {};
  try {
    body = JSON.parse(r.stdout || "{}");
  } catch {
    body = {};
  }
  if (r.code !== 0 || body.merged !== true) {
    throw new ReleaseVersionError(
      `GitHub refused the merge of PR #${n} at ${headSha.slice(0, 12)}: ${body.message || r.stderr.trim() || "unknown error"}`,
    );
  }
  const del = await gh(
    ["api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${check.headRefName}`],
    { allowFail: true },
  );
  return {
    number: n,
    merged: true,
    mergeSha: body.sha ?? null,
    headSha,
    branch: check.headRefName,
    branchDeleted: del.code === 0,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function required(flags, name) {
  const v = flags[name];
  if (v == null || v === "") throw new ReleaseVersionError(`--${name} is required`);
  return v;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const { flags } = parseFlags(rest);
  if (cmd === "decide") {
    const current = required(flags, "current");
    const released = required(flags, "released");
    const feat = flags.feat === "1" || flags.feat === "true";
    const kind = decideBump({ current, released, feat });
    return { kind, target: kind ? bumpSemver(current, kind) : null };
  }
  if (cmd === "check-pr") {
    const expect = {};
    if (flags["expect-mobile"]) expect.mobile = flags["expect-mobile"];
    if (flags["expect-desktop"]) expect.desktop = flags["expect-desktop"];
    return checkBumpPr(required(flags, "pr"), {
      expect: Object.keys(expect).length ? expect : undefined,
    });
  }
  throw new ReleaseVersionError(
    "usage: release-version.mjs decide --current <v> --released <v> [--feat 0|1] | check-pr --pr <n>",
  );
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (out) => {
      process.stdout.write(`${JSON.stringify(out)}\n`);
    },
    (err) => {
      process.stderr.write(`${JSON.stringify({ error: err.message })}\n`);
      process.exit(1);
    },
  );
}
