#!/usr/bin/env node
// The production release train (ADR-0109): the orchestrator and its CLI.
//
// Merged factory cards collect in the board's On Beta column. One open Release
// issue (label `release-train`) carries them, the candidate builds the factory
// cuts from `main`, and the staged Vercel production deployment. The operator
// drags that issue to Approved, which authorises production for every platform
// in the train: Apple promote (automatic + phased release), a Google Play
// staged rollout the factory raises on a timer, and, once every store platform
// has released, the Vercel promote of drafto.eu. Then the factory announces
// "Now live", closes the train and opens the post-release version bump.
//
// `next` is the decision loop. Each call makes at most ONE transition and
// returns {action, log}. The action is null (idle), {type:"continue"} (a
// GitHub-only step happened; call again), or one root-needing step for
// scripts/release-train.sh to run in a beta build root:
//   {type:"dispatch-candidates", issue, sha, lanes:[...], logKeys:{lane: key}}
//   {type:"store-lane", id, op, platform, root, sha, cwd, command, args, commandLine}
// or, needing no root, {type:"draft-texts", issue, key, input}: have "What's
// New" drafted from <input> (ADR-0132) and report with record-draft.
// The runner reports back through record-dispatch / record-store-lane. Every
// store lane is validated by dispatch-release.mjs assertTrainStoreLane here,
// and again by the runner before it runs. Nothing here runs a store lane,
// a build, or an LLM.
//
// Every external effect goes through `deps` (git, GitHub, the board, Vercel,
// the version-bump PRs, main CI, processes), so the tests run offline.
//
// CLI (JSON on stdout; errors as {"error": "..."} on stderr, exit 1). Every
// command takes [--state-file <path>] (default logs/release-train.json):
//   next [--enabled 0|1] [--no-root 0|1]            the decision loop (env FACTORY_TRAIN,
//                                                    FACTORY_TRAIN_DRY_RUN and the knobs)
//   next --ops-only 1                               only the operator's queued halts and
//                                                    phased-release ops, train on or off
//                                                    (release-train.sh run-ops)
//   status                                          the state
//   set-enabled --value 0|1                         mirror FACTORY_TRAIN for the support pipeline
//   bootstrap (--web-sha <sha> | --web-from-vercel)
//             --mobile-version x.y.z --ios-build N --android-version-code N
//             --desktop-version x.y.z --macos-build N
//             [--ios-version x.y.z --android-version x.y.z]  each mobile store's own
//                                                    version, in place of --mobile-version
//                                                    when only one store got a release
//   record-dispatch --lane mobile|desktop --json '<dispatch output>' [--sha <cut sha>]
//   record-store-lane --op <op> --platform ios|android|macos --rc <rc> --log <file> [--id <id>]
//   record-draft --key <key> --rc <rc> --file <out>  the "What's New" drafting call's output
//   retry                                           a blocked train → where it was; stalled rollouts
//                                                    resume; a halt that gave up is tried again
//   reset-train                                     forget the open train (the issue is left)
//   halt-android --version-code N                   halt that Play rollout (next tick runs the lane)
//   pause-apple --platform ios|macos [--version x.y.z]
//   resume-apple --platform ios|macos [--version x.y.z]
//   promote-web [--dry-run]                         operator override: promote the web candidate now
//   unstage-web [--dry-run]                         turning the train off: Vercel auto-assignment on,
//                                                    main's head promoted, then webStaged cleared
//   card-scope --files-file <path|->                one merged card's changed files, one per line
//                                                    → {platforms, appChange} (ADR-0116); no state read

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
  existsSync,
  readFileSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { ghTimeoutMs } from "./gh-timeout.mjs";
import { isPidAlive, processGroupExists } from "./supervisor-proc.mjs";
import { loadFactoryState, isFactoryPaused } from "./factory-state.mjs";
import {
  resolveProjectId,
  queryStatusItems,
  findItemForIssue,
  setItemStatusByName,
  addIssueToProject,
  hasStatusOption,
  DEFAULT_PROJECT_TITLE,
} from "./factory-project.mjs";
import * as vercelRelease from "./vercel-release.mjs";
import {
  openBumpPr,
  checkBumpPr,
  mergeBumpPr,
  decideBump,
  bumpSemver,
  hasFeatCommits,
  parseSemver,
  compareSemver,
  BUMP_FILES,
} from "./release-version.mjs";
import { waitForMainCi } from "./support-release.mjs";
import { ALL_STATUS_LABELS, statusLabelFor } from "./issue-gates.mjs";
import { extractIssueRefs } from "./github-sync.mjs";
import {
  DEFAULT_TRAIN_STATE_PATH,
  emptyTrain,
  emptyCandidates,
  emptyStores,
  loadTrainState,
  saveTrainState,
  withTrainLock,
} from "./release-train-state.mjs";
import {
  APPS,
  PLATFORMS,
  COLUMN,
  RELEASE_TRAIN_LABEL,
  PAUSE_LABEL,
  INTERACTIVE_LABEL,
  markerFor,
  releasedMarker,
  parseKnobs,
  trainPlatforms,
  trainPlatformTriggers,
  cardScope,
  trainFilesFromCommits,
  anyPlatform,
  storePlatformsOf,
  lanesOf,
  supportFixesInRange,
  laneCandidatesFromTags,
  laneHasCandidates,
  candidatesComplete,
  laneLogKey,
  parseReleaseTag,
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
  PROD_MIGRATED_LABEL,
  gateCoverage,
  configVouchers,
  isCutCommand,
  hashText,
  nowLiveComment,
  releasedComment,
  prodTagNames,
  applyRelease,
  bumpBlockers,
  renderIssueBody,
  readyComment,
  gatesComment,
  releasingComment,
  recutComment,
  blockedComment,
  reviewResumedComment,
  reviewWatchPlatform,
  pendingDeveloperReleaseComment,
  driftComment,
  staleGateComment,
  earlyApprovalComment,
  haltFailedComment,
  rolloutStalledComment,
} from "./release-train-decide.mjs";
import {
  approveTexts,
  currentTextsHash,
  heldPlatforms,
  holdRefused,
  noteSavedTexts,
  prepareTexts,
  recordDraftOutput,
  recordTextsRead,
  textsForRecut,
  textsOn,
  writeApproved,
} from "./release-train-texts.mjs";
import {
  heldTextsComment,
  redraftedComment,
  textsMismatchComment,
  textsNotShownComment,
} from "./store-texts.mjs";
import { APPLIED_LABEL, CONFIG_PATH, TEMPLATES_PATH } from "./hosted-config.mjs";

const execFileP = promisify(execFile);

export const REPO = "JakubAnderwald/drafto";
const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_LOG_DIR = path.join(SCRIPT_REPO_ROOT, "logs", "release-train");
const CLI = "node scripts/lib/release-train.mjs";
// The operator's way to run queued halts and phased-release ops at once.
const RUN_OPS = "/bin/bash scripts/release-train.sh run-ops";
const SHA40 = /^[0-9a-f]{40}$/;
// The Vercel drift check runs at most this often (the runner calls `next` up
// to five times a tick).
export const DRIFT_CHECK_MS = 4 * 60_000;
// After a failed rollout step, the next try.
export const ROLLOUT_RETRY_MS = 30 * 60_000;
// How long the cut commit's own Vercel deployment gets to appear before an
// equivalent ancestor's is considered (findWebCandidate).
export const WEB_FALLBACK_AFTER_MS = 10 * 60_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

const sha12 = (s) => (s ? String(s).slice(0, 12) : "—");
const cont = (did) => ({ type: "continue", did });

// ── Default I/O ─────────────────────────────────────────────────────────────

let _execFileForTests = null;
// impl(cmd, args, opts) → like promisified execFile ({stdout, stderr}, or a
// rejection carrying {code, stdout, stderr}).
export function _setExecFileForTests(impl) {
  _execFileForTests = impl;
}

async function run(cmd, args, { cwd, input, allowFail = false } = {}) {
  const fn = _execFileForTests ?? execFileP;
  let r;
  try {
    const out = await fn(cmd, args, {
      cwd,
      input,
      maxBuffer: 64 * 1024 * 1024,
      timeout: cmd === "gh" ? ghTimeoutMs() : 300_000,
    });
    r = { code: 0, stdout: String(out?.stdout ?? ""), stderr: String(out?.stderr ?? "") };
  } catch (err) {
    r = {
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? err?.message ?? ""),
    };
  }
  if (r.code !== 0 && !allowFail) {
    const why = (r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.code}`;
    throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${why}`);
  }
  return r;
}

const lines = (text) =>
  String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

// git, in the factory checkout.
export function createGitRepo({ repoRoot = SCRIPT_REPO_ROOT } = {}) {
  const git = (args, opts = {}) => run("git", args, { cwd: repoRoot, ...opts });
  const out = async (args) => (await git(args)).stdout;
  return {
    async fetchMain() {
      await git(["fetch", "--quiet", "origin", "main"]);
    },
    // Best-effort: a local tag that differs from origin's must not stop the train.
    async fetchTags() {
      await git(["fetch", "--quiet", "--tags", "origin"], { allowFail: true });
    },
    async revParse(ref) {
      const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
        allowFail: true,
      });
      const sha = r.stdout.trim();
      return r.code === 0 && SHA40.test(sha) ? sha : null;
    },
    async commitTime(ref) {
      return Number((await out(["log", "-1", "--format=%ct", ref])).trim());
    },
    async diffNames(base, head) {
      return lines(await out(["diff", "--name-only", "--no-renames", base, head]));
    },
    async diffAddedNames(base, head, pathspec) {
      return lines(
        await out([
          "diff",
          "--name-only",
          "--no-renames",
          "--diff-filter=A",
          base,
          head,
          "--",
          pathspec,
        ]),
      );
    },
    // [{sha, body, files}] for base..head, merges excluded.
    async commits(base, head) {
      const raw = await out([
        "log",
        `${base}..${head}`,
        "--no-merges",
        "--format=%x1e%H%x1f%B%x1f",
        "--name-only",
      ]);
      return raw
        .split("\x1e")
        .filter((r) => r.trim())
        .map((rec) => {
          const [sha, body = "", rest = ""] = rec.split("\x1f");
          return { sha: sha.trim(), body, files: lines(rest) };
        });
    },
    async revListSet(base, head) {
      return new Set(lines(await out(["rev-list", `${base}..${head}`])));
    },
    async subjects(base, head, paths) {
      return lines(await out(["log", "--format=%s", `${base}..${head}`, "--", ...paths]));
    },
    async revList(head, max) {
      return lines(await out(["rev-list", `--max-count=${max}`, head]));
    },
    async showFile(ref, file) {
      return out(["show", `${ref}:${file}`]);
    },
    async fileExists(ref, file) {
      return lines(await out(["ls-tree", "--name-only", ref, "--", file])).length > 0;
    },
    async tagsPointingAt(sha, pattern) {
      return lines(await out(["tag", "--points-at", sha, "--list", pattern]));
    },
    async tagsNewestFirst(pattern) {
      return lines(await out(["tag", "--list", pattern, "--sort=-creatordate"]));
    },
    async tagCommit(tag) {
      const r = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], {
        allowFail: true,
      });
      const sha = r.stdout.trim();
      return r.code === 0 && SHA40.test(sha) ? sha : null;
    },
    async isAncestor(a, b) {
      const r = await git(["merge-base", "--is-ancestor", a, b], { allowFail: true });
      if (r.code === 0) return true;
      if (r.code === 1) return false;
      throw new Error(`git merge-base --is-ancestor failed: ${r.stderr.trim().split("\n")[0]}`);
    },
    // The best common ancestor of <a> and <b>, or null when they share none.
    async mergeBase(a, b) {
      const r = await git(["merge-base", a, b], { allowFail: true });
      const sha = r.stdout.trim();
      return r.code === 0 && SHA40.test(sha) ? sha : null;
    },
    // The commits on main's own line in base..head that changed <paths>, newest
    // first: squash and merge commits alike. git matches the paths, so a rename
    // out of them or a name git would quote counts too.
    async landings(base, head, paths) {
      return lines(
        await out(["log", "--first-parent", "--format=%H", `${base}..${head}`, "--", ...paths]),
      );
    },
    // PR <number>'s head <head>, merged as <merge>: when it last changed <paths>
    // (ms, null for never), and whether <cut> has them as the head does. The
    // head isn't on main, so it is fetched first.
    async prHeadFiles({ number, head, merge, cut, paths }) {
      await git(["fetch", "--quiet", "origin", `refs/pull/${number}/head`]);
      const times = lines(
        await out(["log", "--format=%ct", `${merge}^..${head}`, "--", ...paths]),
      ).map(Number);
      const diff = await out(["diff", "--name-only", "--no-renames", head, cut, "--", ...paths]);
      return {
        changedAt: times.length ? Math.max(...times) * 1000 : null,
        cutMatches: lines(diff).length === 0,
      };
    },
    // A lightweight tag at <sha>; an existing one must already point there.
    async createTag(name, sha) {
      const at = await this.tagCommit(name);
      if (at === sha) return false;
      if (at)
        throw new Error(
          `tag ${name} already points at ${at.slice(0, 12)}, not ${sha.slice(0, 12)}`,
        );
      await git(["tag", name, sha]);
      return true;
    },
    async pushTags(names) {
      if (!names.length) return;
      await git(["push", "--quiet", "origin", ...names.map((n) => `refs/tags/${n}`)]);
    },
  };
}

// GitHub, through gh.
export function createGithub({ repo = REPO } = {}) {
  const gh = async (args, opts) => (await run("gh", args, opts)).stdout;
  return {
    async openIssuesWithLabel(label) {
      const list = JSON.parse(
        (await gh([
          "issue",
          "list",
          "--repo",
          repo,
          "--label",
          label,
          "--state",
          "open",
          "--json",
          "number,title",
          "--limit",
          "20",
        ])) || "[]",
      );
      return (Array.isArray(list) ? list : []).map((i) => ({
        number: i.number,
        title: i.title ?? "",
      }));
    },
    async createIssue({ title, body, labels = [], project }) {
      const args = ["issue", "create", "--repo", repo, "--title", title, "--body", body];
      for (const l of labels) args.push("--label", l);
      if (project) args.push("--project", project);
      const url = (await gh(args)).trim().split("\n").filter(Boolean).pop() ?? "";
      const m = /\/issues\/(\d+)\s*$/.exec(url);
      if (!m) throw new Error(`gh issue create printed no issue URL: ${url.slice(0, 200)}`);
      return Number(m[1]);
    },
    async editBody(number, body) {
      await gh(["issue", "edit", String(number), "--repo", repo, "--body", body]);
    },
    async comment(number, body) {
      await gh(["issue", "comment", String(number), "--repo", repo, "--body", body]);
    },
    async comments(number) {
      const list = JSON.parse(
        (await gh(["api", "--paginate", `repos/${repo}/issues/${number}/comments?per_page=100`])) ||
          "[]",
      );
      return (Array.isArray(list) ? list : []).map((c) => ({
        id: c.id,
        body: String(c.body ?? ""),
        authorAssociation: c.author_association ?? null,
        createdAt: c.created_at ?? null,
      }));
    },
    async issue(number) {
      const v = JSON.parse(
        await gh([
          "issue",
          "view",
          String(number),
          "--repo",
          repo,
          "--json",
          "number,title,state,labels",
        ]),
      );
      return {
        number: v.number,
        title: v.title ?? "",
        state: String(v.state ?? "").toUpperCase(),
        labels: (v.labels ?? []).map((l) => l?.name).filter(Boolean),
      };
    },
    // A card's title and body, for the "What's New" draft. The body is data.
    async issueText(number) {
      const v = JSON.parse(
        await gh(["issue", "view", String(number), "--repo", repo, "--json", "title,body,labels"]),
      );
      return {
        title: v.title ?? "",
        body: v.body ?? "",
        labels: (v.labels ?? []).map((l) => l.name),
      };
    },
    // The PR whose merge into main made commit <sha>, or null.
    async mergedPr(sha) {
      const list = JSON.parse((await gh(["api", `repos/${repo}/commits/${sha}/pulls`])) || "[]");
      const pr = (Array.isArray(list) ? list : []).find(
        (p) => p?.merged_at && p.merge_commit_sha === sha && p.base?.ref === "main",
      );
      if (!pr) return null;
      return {
        number: pr.number,
        headSha: pr.head?.sha ?? null,
        headRef: pr.head?.ref ?? "",
        body: pr.body ?? "",
        labels: (pr.labels ?? []).map((l) => l?.name).filter(Boolean),
      };
    },
    // When <label> was last added to issue or PR <number> (ms), or null.
    async labelledAt(number, label) {
      const list = JSON.parse(
        (await gh(["api", "--paginate", `repos/${repo}/issues/${number}/events?per_page=100`])) ||
          "[]",
      );
      const at = (Array.isArray(list) ? list : [])
        .filter((e) => e?.event === "labeled" && e.label?.name === label)
        .map((e) => Date.parse(e.created_at));
      return at.length ? Math.max(...at) : null;
    },
    async close(number) {
      await gh(["issue", "close", String(number), "--repo", repo, "--reason", "completed"]);
    },
    async removeLabel(number, label) {
      await gh(["issue", "edit", String(number), "--repo", repo, "--remove-label", label]);
    },
    // Adds <add> and removes the <remove> labels in one edit.
    async swapLabels(number, add, remove = []) {
      const args = ["issue", "edit", String(number), "--repo", repo, "--add-label", add];
      for (const l of remove) args.push("--remove-label", l);
      await gh(args);
    },
    // support-labelled issues (PRs excluded): number → {title, state, stateReason}
    async supportIssues() {
      const list = JSON.parse(
        (await gh([
          "api",
          "--paginate",
          `repos/${repo}/issues?labels=support&state=all&per_page=100`,
        ])) || "[]",
      );
      const out = new Map();
      for (const i of Array.isArray(list) ? list : []) {
        if (i?.pull_request != null || !Number.isInteger(i?.number)) continue;
        out.set(i.number, {
          title: i.title ?? "",
          state: i.state ?? null,
          stateReason: i.state_reason ?? null,
        });
      }
      return out;
    },
  };
}

// The factory board (scripts/lib/factory-project.mjs).
export function createBoard() {
  let projectId = null;
  const pid = async () => (projectId ??= await resolveProjectId({ title: DEFAULT_PROJECT_TITLE }));
  return {
    projectId: pid,
    async itemsInStatus(status) {
      return queryStatusItems(await pid(), status);
    },
    async itemFor(issue) {
      return findItemForIssue(await pid(), Number(issue));
    },
    async setStatus(itemId, status) {
      return setItemStatusByName({ projectId: await pid(), itemId, statusName: status });
    },
    async add(contentId) {
      return addIssueToProject(await pid(), contentId);
    },
    async hasStatus(name) {
      return hasStatusOption(await pid(), name);
    },
  };
}

// Kill a lane's process group: only while <pid> still leads its own group (a
// recycled pid must not be signalled). TERM, a grace period, then KILL.
async function killLaneGroup(pid, { graceMs = 10_000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const r = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  const pgid = Number.parseInt(String(r.stdout ?? "").trim(), 10);
  if (pgid !== pid || pgid === process.pid) return false;
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    return false;
  }
  await new Promise((res) => setTimeout(res, graceMs));
  if (processGroupExists(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  return true;
}

// The last <max> bytes of a file (a store lane's log can be long; its result
// line is at the end).
function readTail(file, max = 1024 * 1024) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function createDefaultDeps({ repoRoot = SCRIPT_REPO_ROOT, env = process.env } = {}) {
  const vopts = { env };
  return {
    now: () => Date.now(),
    repoRoot,
    repo: createGitRepo({ repoRoot }),
    github: createGithub(),
    board: createBoard(),
    vercel: {
      findProductionDeploymentForSha: (sha) =>
        vercelRelease.findProductionDeploymentForSha(sha, vopts),
      promote: (id, { dryRun = false } = {}) => vercelRelease.promote(id, { ...vopts, dryRun }),
      ensureStaged: ({ dryRun = false } = {}) => vercelRelease.ensureStaged({ ...vopts, dryRun }),
      currentProductionSha: () => vercelRelease.currentProductionSha(vopts),
      currentProduction: () => vercelRelease.currentProduction(vopts),
      getProject: () => vercelRelease.getProject(vopts),
      setAutoAssign: (value) => vercelRelease.setAutoAssign(value, vopts),
    },
    version: { openBumpPr, checkBumpPr, mergeBumpPr },
    // What unstage-web checks before it hands drafto.eu back: a live tick runner
    // (scripts/release-train.sh's lock) and the global factory pause.
    runner: {
      livePid: () => {
        let pid;
        try {
          pid = Number(
            readFileSync(path.join(repoRoot, "logs", "release-train.runner.lock", "pid"), "utf8"),
          );
        } catch {
          return null;
        }
        return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? pid : null;
      },
      factoryPaused: async () =>
        isFactoryPaused(await loadFactoryState(path.join(repoRoot, "logs", "factory-state.json"))),
    },
    // A store link's own HTTP status, 0 when it doesn't answer. A redirect isn't
    // followed. English is asked for because the site sends a Polish browser
    // from an English address to the Polish one.
    linkStatus: async (url) => {
      try {
        const res = await fetch(url, {
          redirect: "manual",
          headers: { "accept-language": "en" },
          signal: AbortSignal.timeout(15_000),
        });
        await res.body?.cancel();
        return res.status;
      } catch {
        return 0;
      }
    },
    writeFile: (file, text) => {
      const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, file);
    },
    // "green" | "failed" | "timeout" (= pending) from one look at main's checks.
    mainCi: async (sha) => (await waitForMainCi({ sha, waitMs: 0, intervalMs: 1 })).result,
    proc: {
      isPidAlive,
      killGroup: (pid) => killLaneGroup(pid),
      exists: (p) => existsSync(p),
      mtimeMs: (p) => {
        try {
          return statSync(p).mtimeMs;
        } catch {
          return null;
        }
      },
      readText: (p) => readFileSync(p, "utf8"),
      readTail: (p) => readTail(p),
    },
  };
}

// ── Context ─────────────────────────────────────────────────────────────────

export function createContext({
  deps,
  knobs,
  noRoot = false,
  opsOnly = false,
  skipRoots = [],
  save = async () => {},
  logDir = DEFAULT_LOG_DIR,
  repoRoot,
} = {}) {
  const logs = [];
  return {
    deps,
    knobs,
    dryRun: Boolean(knobs?.dryRun),
    noRoot: Boolean(noRoot),
    opsOnly: Boolean(opsOnly),
    // Build roots release-train.sh found in use this run-ops pass: their
    // queued ops stay queued so the ops for the other root can still run.
    skipRoots: new Set(skipRoots),
    logDir,
    repoRoot: repoRoot ?? deps?.repoRoot ?? SCRIPT_REPO_ROOT,
    logs,
    log(msg) {
      logs.push(String(msg));
    },
    nowMs() {
      return deps.now();
    },
    iso(ms) {
      return new Date(ms ?? deps.now()).toISOString();
    },
    save,
  };
}

// ── GitHub helpers ──────────────────────────────────────────────────────────

const DRY_BANNER = "> **DRY RUN** — nothing is shipped.";

// Post <body> on <issue> once per <key>: the key is remembered in <markers>,
// and an existing comment carrying the key's marker (markerKey, the key by
// default) counts too (a crash between the post and the state save must not
// post twice).
async function postOnce(ctx, { issue, markers, key, markerKey = key, body }) {
  if (markers[key]) return false;
  const marker = markerFor(markerKey);
  const existing = await ctx.deps.github.comments(issue);
  if (existing.some((c) => String(c.body ?? "").includes(marker))) {
    markers[key] = ctx.iso();
    return false;
  }
  const text = ctx.dryRun ? `${DRY_BANNER}\n\n${body}` : body;
  await ctx.deps.github.comment(issue, `${text}\n\n${marker}`);
  markers[key] = ctx.iso();
  return true;
}

// A train's comment markers carry its id. A train that adopts an open Release
// issue (after reset-train) restarts its counters, so without the id its
// "ready:0", "blocked:1" or "released" comment would match the earlier train's
// and never be posted.
function trainMarkerKey(train, key) {
  return train.id ? `${train.id}:${key}` : key;
}

function commentOnce(train, ctx, key, body) {
  return postOnce(ctx, {
    issue: train.issue,
    markers: train.markers,
    key,
    markerKey: trainMarkerKey(train, key),
    body,
  });
}

// Queues a comment about the store texts. It is saved together with the state
// change it tells about, because a hold nobody hears of would leave the release
// waiting: when the post fails, a later tick posts it (postTextNotices).
function queueTextNotice(train, key, body) {
  train.textNotices.push({ key, body });
}

// Never throws. Posts the queued comments in order, stopping at a failure.
async function postTextNotices(train, ctx) {
  while (train.textNotices.length) {
    const { key, body } = train.textNotices[0];
    try {
      await commentOnce(train, ctx, key, body);
    } catch (err) {
      ctx.log(
        `WARNING: could not comment on #${train.issue} about the store texts (${err.message}); a later tick posts it`,
      );
      return;
    }
    train.textNotices.shift();
  }
}

function newTrainId() {
  return randomBytes(4).toString("hex");
}

// Log a dry-run line once per train and key.
function dryLogOnce(train, ctx, key, msg) {
  if (train) {
    const k = `dry:${key}`;
    if (train.markers[k]) return;
    train.markers[k] = ctx.iso();
  }
  ctx.log(`DRY RUN: ${msg}`);
}

async function moveIssue(train, ctx, status) {
  const { board } = ctx.deps;
  if (!train.itemId) {
    const item = await board.itemFor(train.issue);
    let itemId = item?.itemId ?? null;
    if (!itemId && item?.contentId) itemId = await board.add(item.contentId);
    if (!itemId) throw new Error(`Release issue #${train.issue} is not on the board`);
    train.itemId = itemId;
  }
  await board.setStatus(train.itemId, status);
}

function renderOpts(state, ctx) {
  return {
    lastProd: state.lastProd,
    knobs: ctx.knobs,
    pendingBump: state.pendingBump,
    rollouts: state.rollouts,
  };
}

// Rewrite the Release issue's body when what it shows changed.
async function syncBody(state, ctx) {
  const train = state.train;
  if (!train?.issue) return false;
  const body = renderIssueBody(train, renderOpts(state, ctx));
  const h = hashText(body);
  let edited = false;
  if (h !== train.bodyHash) {
    await ctx.deps.github.editBody(train.issue, body);
    train.bodyHash = h;
    edited = true;
  }
  await noteShownTexts(train, ctx);
  // The published body now shows this train's gate coverage.
  await noteShownCoverage(train, ctx);
  return edited;
}

// Record which store texts the published body shows. When they changed while
// the issue already sat in Approved, that drag was about the texts before, so
// it is disarmed and the next step sends the issue back for a fresh one.
async function noteShownTexts(train, ctx) {
  if (!train.texts) return;
  const hash = currentTextsHash(train);
  if (hash === train.texts.shownHash) return;
  const armed = train.approval ? "heldArmedAt" : "armedAt";
  if (train[armed]) {
    const item = await ctx.deps.board.itemFor(train.issue);
    if (item?.status === COLUMN.approved) {
      train[armed] = null;
      train.texts.unseenDrag = true;
    }
  }
  train.texts.shownHash = hash;
}

// Send an issue whose drag came before the texts it shows now back to <column>.
async function returnUnseenDrag(state, train, ctx, column) {
  ctx.log(
    `#${train.issue} is in Approved, but its store texts changed since the issue showed them`,
  );
  await moveIssue(train, ctx, column);
  train.texts.unseenDrag = false;
  queueTextNotice(train, `texts-not-shown:${ctx.iso()}`, textsNotShownComment(column));
  await ctx.save();
  await syncBody(state, ctx);
  await postTextNotices(train, ctx);
  return null;
}

// Record the gate coverage the published body shows (train.shownCoverage),
// which is all a gate label can vouch for (syncGateLabels). When it changes,
// a gate label already on the issue went on before the operator could see it,
// even one added after this tick read the issue, so it is marked as vouching
// for nothing; syncGateLabels then takes it off. One bound to this same
// coverage stays. A failed read leaves shownCoverage as it was, and the next
// sync tries again; until then no label binds to the new coverage.
async function noteShownCoverage(train, ctx) {
  const covers = gateCoverage(train);
  const shown = train.shownCoverage ?? {};
  const changed = GATE_LABELS.filter((l) => covers[l] != null && covers[l] !== shown[l]);
  if (changed.length) {
    let labels;
    try {
      labels = (await ctx.deps.github.issue(train.issue))?.labels ?? [];
    } catch (err) {
      ctx.log(
        `WARNING: could not read Release issue #${train.issue}'s labels (${err.message}); the gate labels bind once it is read`,
      );
      return;
    }
    for (const label of changed) {
      if (!labels.includes(label) || train.gateLabels[label]) continue;
      train.gateLabels[label] = { covers: null, at: ctx.iso() };
    }
  }
  train.shownCoverage = covers;
}

// syncBody for a caller whose own record matters more than the body: a failed
// edit is logged, and since bodyHash only moves on success, the next tick's
// syncBody sends it again.
async function syncBodyBestEffort(state, ctx) {
  try {
    await syncBody(state, ctx);
  } catch (err) {
    ctx.log(
      `WARNING: could not update Release issue #${state.train?.issue}'s body (${err.message}); the next tick retries it`,
    );
  }
}

async function requireHead(ctx) {
  const head = await ctx.deps.repo.revParse("origin/main");
  if (!head) throw new Error("could not resolve origin/main");
  return head;
}

async function packageVersion(ctx, ref, app) {
  const v = JSON.parse(await ctx.deps.repo.showFile(ref, BUMP_FILES[app])).version;
  parseSemver(v);
  return v;
}

// ── Unreleased work ─────────────────────────────────────────────────────────

// Every unreleased commit, with the set of commits after each platform's own
// last-production commit: {commits, inRange}. The baselines need not lie on one
// line (bootstrap takes them from beta tags; a merge commit on main can join
// diverged history), so the largest range isn't always a superset: a range the
// ones already scanned don't cover is scanned too. On a linear main the largest
// covers the rest, so this stays one `git log`.
export async function unreleasedCommits(state, ctx, head) {
  const { repo } = ctx.deps;
  const lp = state.lastProd;
  const inRange = {};
  for (const p of PLATFORMS) inRange[p] = await repo.revListSet(lp[p].sha, head);
  const order = PLATFORMS.filter((p) => inRange[p].size > 0).sort(
    (a, b) => inRange[b].size - inRange[a].size,
  );
  const covered = new Set();
  const seen = new Set();
  const commits = [];
  for (const p of order) {
    if ([...inRange[p]].every((sha) => covered.has(sha))) continue;
    for (const c of await repo.commits(lp[p].sha, head)) {
      if (seen.has(c.sha)) continue;
      seen.add(c.sha);
      commits.push(c);
    }
    for (const sha of inRange[p]) covered.add(sha);
  }
  return { commits, inRange };
}

async function collectSupport(ctx, { commits, inRange }) {
  if (!commits.some((c) => extractIssueRefs(c.body).length > 0)) return [];
  const support = await ctx.deps.github.supportIssues();
  return supportFixesInRange({ commits, inRange, support });
}

// A card an interactive session still drives (`driver:interactive`, ADR-0091)
// isn't the train's until the session hands it over, so it waits for the next
// collect rather than ship in this train.
// `--skip-roots mobile,desktop` from release-train.sh's run-ops loop.
export function parseSkipRoots(csv) {
  if (csv === undefined) return [];
  const roots = String(csv)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const r of roots) {
    if (r !== "mobile" && r !== "desktop") throw new Error(`--skip-roots: unknown root ${r}`);
  }
  return roots;
}

async function onBetaCards(ctx, train) {
  const items = await ctx.deps.board.itemsInStatus(COLUMN.onBeta);
  return items
    .filter((i) => {
      const labels = i.labels ?? [];
      return (
        !labels.includes(RELEASE_TRAIN_LABEL) &&
        !labels.includes(INTERACTIVE_LABEL) &&
        i.issueNumber !== train?.issue
      );
    })
    .map((i) => ({ number: i.issueNumber, title: i.title ?? "" }))
    .sort((a, b) => a.number - b.number);
}

// The platforms come from the commits, not the tree diff, so the factory's
// own version-bump commits can be left out (isVersionBumpCommit).
async function collectWork(state, ctx, head, train) {
  const range = await unreleasedCommits(state, ctx, head);
  return {
    head,
    platforms: trainPlatforms(trainFilesFromCommits(range.commits, range.inRange)),
    cards: await onBetaCards(ctx, train),
    support: await collectSupport(ctx, range),
  };
}

function applyWork(train, work) {
  train.platforms = { ...work.platforms };
  train.cards = work.cards.map((c) => c.number);
  train.cardTitles = Object.fromEntries(work.cards.map((c) => [c.number, c.title]));
  train.supportIssues = work.support.map((s) => s.number);
  train.supportTitles = Object.fromEntries(work.support.map((s) => [s.number, s.title]));
  train.supportPlatforms = Object.fromEntries(work.support.map((s) => [s.number, s.platforms]));
}

// ── Root actions ────────────────────────────────────────────────────────────

// A store-lane action, or null in a dry run (logged) or when this pass may not
// use a build root.
function emitStoreLane(ctx, spec, { id, sha, train = null }) {
  if (ctx.dryRun) {
    dryLogOnce(
      train,
      ctx,
      id,
      `would run \`${spec.commandLine}\` in apps/${spec.root} at ${sha12(sha)}`,
    );
    return null;
  }
  if (ctx.noRoot) return null;
  if (!SHA40.test(String(sha ?? ""))) throw new Error(`store lane ${id} has no commit to run at`);
  return {
    type: "store-lane",
    id,
    op: spec.op,
    platform: spec.platform,
    root: spec.root,
    sha,
    cwd: spec.cwd,
    command: spec.command,
    args: spec.args,
    commandLine: spec.commandLine,
  };
}

// ── Every tick: Vercel drift, operator ops, Play rollouts, the post-release bump ──

async function driftCheck(state, ctx) {
  if (!state.lastProd.web.sha) return;
  const last = Date.parse(state.driftCheckedAt ?? "") || 0;
  if (ctx.nowMs() - last < DRIFT_CHECK_MS) return;
  state.driftCheckedAt = ctx.iso();
  let r;
  try {
    r = await ctx.deps.vercel.ensureStaged({ dryRun: ctx.dryRun });
  } catch (err) {
    ctx.log(`WARNING: the Vercel auto-assignment check failed: ${err.message}`);
    return;
  }
  // Auto-assignment is off, so a merge no longer reaches drafto.eu by itself.
  // Recorded for the support pipeline (webStaged); only unstage-web clears it.
  if (!ctx.dryRun && r && !r.isOn) state.webStaged = true;
  if (!r?.wasOn) return;
  if (ctx.dryRun) {
    ctx.log(
      "DRY RUN: Vercel auto-assignment is ON, so main deploys straight to drafto.eu; a real run turns it off",
    );
    return;
  }
  ctx.log(
    r.isOn
      ? "ERROR: Vercel auto-assignment is still ON after turning it off"
      : "WARNING: Vercel auto-assignment was ON (a promote after a rollback?); turned it off",
  );
  // Its own marker for each outcome, so neither notice suppresses the other.
  if (state.train?.issue) {
    await commentOnce(
      state.train,
      ctx,
      r.isOn ? "drift-still-on" : "drift",
      driftComment({ stillOn: Boolean(r.isOn) }),
    );
  }
}

// A queued entry whose lane can't be built is logged and skipped, never
// allowed to fail every tick.
function safeSpec(ctx, what, build) {
  try {
    return build();
  } catch (err) {
    ctx.log(`ERROR: skipping ${what}: ${err.message}`);
    return null;
  }
}

// The alerts a rollout's give-up posts on its Release issue: a halt that kept
// failing, and a rollout raise that kept failing. recordStoreLane saves the
// given-up state before it posts one, so a failed post can't undo it.
function haltFailedNotice(r) {
  const code = Number(r.versionCode);
  return {
    key: `halt-failed:${code}:${r.haltRounds ?? 0}`,
    what: `the halt-failed notice for versionCode ${code}`,
    body: haltFailedComment(code, r.haltAttempts),
  };
}

function rolloutStalledNotice(r) {
  const code = Number(r.versionCode);
  return {
    key: `rollout-stalled:${code}:${r.rollout}`,
    what: `the rollout-stalled notice for versionCode ${code}`,
    body: rolloutStalledComment(code, r.rollout, r.attempts),
  };
}

// Never throws: a notice that can't be posted now is posted by a later tick
// (rolloutNotices).
async function postRolloutNotice(ctx, r, notice) {
  if (!r.issue) return;
  r.markers ??= {};
  if (r.markers[notice.key]) return;
  try {
    await postOnce(ctx, { issue: r.issue, markers: r.markers, key: notice.key, body: notice.body });
  } catch (err) {
    ctx.log(
      `WARNING: could not post ${notice.what} on #${r.issue} (${err.message}); a later tick posts it`,
    );
  }
}

// Posts a give-up notice whose post failed. It only comments: it never re-arms
// the halt or the rollout and never takes a root step. A notice already posted
// (its marker set) costs no GitHub call.
async function rolloutNotices(state, ctx) {
  for (const r of state.rollouts) {
    if (!r.issue || r.supersededAt) continue;
    if (r.haltFailed && !r.haltPending) await postRolloutNotice(ctx, r, haltFailedNotice(r));
    if (r.stalled && !r.halted && !r.completedAt) {
      await postRolloutNotice(ctx, r, rolloutStalledNotice(r));
    }
  }
}

async function operatorOpStep(state, ctx) {
  for (const r of state.rollouts) {
    if (!r.haltPending || r.supersededAt) continue;
    const spec = safeSpec(ctx, `the halt of versionCode ${r.versionCode}`, () =>
      storeLaneSpec("halt", "android", { versionCode: r.versionCode }),
    );
    if (!spec || ctx.skipRoots.has(spec.root)) continue;
    const a = emitStoreLane(ctx, spec, {
      id: `halt:${r.versionCode}`,
      sha: r.sha ?? state.lastProd.mobile.sha,
    });
    if (a) return a;
  }
  for (const op of state.ops) {
    const spec = safeSpec(ctx, `queued op ${op.id}`, () =>
      storeLaneSpec("phased", op.platform, { action: op.action, version: op.version }),
    );
    if (!spec || ctx.skipRoots.has(spec.root)) continue;
    const a = emitStoreLane(ctx, spec, { id: `op:${op.id}`, sha: op.sha });
    if (a) return a;
  }
  return null;
}

// `factory-pause` on a rollout's Release issue holds its steps, as it holds the
// rest of that train. The emergency stops (halt-android, pause-apple) still run.
// An issue that can't be read holds the step too: it is due again next pass.
async function rolloutHeld(ctx, r) {
  if (!r.issue) return false;
  let issue;
  try {
    issue = await ctx.deps.github.issue(r.issue);
  } catch (err) {
    ctx.log(
      `WARNING: could not read Release issue #${r.issue} (${err.message}); the Google Play rollout step of versionCode ${r.versionCode} waits`,
    );
    return true;
  }
  if (!(issue?.labels ?? []).includes(PAUSE_LABEL)) return false;
  ctx.log(
    `the Google Play rollout of versionCode ${r.versionCode} is held (${PAUSE_LABEL} on #${r.issue})`,
  );
  return true;
}

async function rolloutStep(state, ctx) {
  const now = ctx.nowMs();
  for (const r of state.rollouts) {
    if (r.halted || r.haltPending || r.completedAt || r.stalled || r.supersededAt) continue;
    if (Number(r.rollout) >= 1) continue;
    if (now < (Date.parse(r.nextStepAt ?? "") || 0)) continue;
    const next = nextRolloutStep(r.rollout, ctx.knobs.playSteps);
    if (next == null) continue;
    // A pass that may not use a root can't run the step anyway.
    if (ctx.noRoot && !ctx.dryRun) continue;
    if (await rolloutHeld(ctx, r)) continue;
    const spec = safeSpec(ctx, `the rollout step of versionCode ${r.versionCode}`, () =>
      storeLaneSpec("rollout", "android", { versionCode: r.versionCode, rollout: next }),
    );
    if (!spec) continue;
    const a = emitStoreLane(ctx, spec, {
      id: `rollout:${r.versionCode}:${formatRollout(next)}`,
      sha: r.sha ?? state.lastProd.mobile.sha,
    });
    if (a) return a;
  }
  return null;
}

async function pendingBumpStep(state, ctx) {
  const pb = state.pendingBump;
  if (!pb) return null;
  pb.markers ??= {};
  const { version, repo } = ctx.deps;
  if (!pb.pr) {
    if (!pb.targets) {
      await repo.fetchMain();
      const targets = {};
      try {
        for (const app of pb.apps ?? []) {
          const current = await packageVersion(ctx, "origin/main", app);
          const kind = decideBump({ current, released: state.lastProd[app].version, feat: false });
          if (kind) targets[app] = bumpSemver(current, kind);
        }
      } catch (err) {
        ctx.log(
          `ERROR: the post-release version bump can't be worked out (${err.message}); fix package.json by hand`,
        );
        state.pendingBump = null;
        return cont("dropped the post-release bump");
      }
      if (Object.keys(targets).length === 0) {
        ctx.log(
          "the post-release version bump isn't needed: main is already past the released versions",
        );
        state.pendingBump = null;
        return cont("post-release bump not needed");
      }
      pb.targets = targets;
    }
    if (ctx.dryRun) {
      ctx.log(
        `DRY RUN: would open the post-release version bump PR (${describeBumps(pb.targets)})`,
      );
      return null;
    }
    let r;
    try {
      r = await version.openBumpPr({
        repoRoot: ctx.repoRoot,
        bumps: pb.targets,
        reason: "post-release",
        trainIssue: pb.trainIssue ?? null,
        logDir: ctx.logDir,
      });
    } catch (err) {
      pb.openFailures = (pb.openFailures ?? 0) + 1;
      ctx.log(
        `opening the post-release version bump PR failed (${pb.openFailures}×): ${err.message}`,
      );
      if (pb.openFailures < ctx.knobs.storeMaxAttempts) return null;
      if (pb.trainIssue) {
        await postOnce(ctx, {
          issue: pb.trainIssue,
          markers: pb.markers,
          key: "bump-open-failed",
          body: `⚠️ **The post-release version bump PR could not be opened** (${err.message}). Bump by hand (\`pnpm version:mobile patch\` / \`pnpm version:desktop patch\`, in its own PR); the next train's pre-cut bump also covers it.`,
        });
      }
      state.pendingBump = null;
      return cont("gave up on the post-release bump PR");
    }
    pb.pr = r.number;
    pb.headSha = r.headSha;
    pb.openedAt = ctx.iso();
    ctx.log(`opened the post-release version bump PR #${r.number} (${describeBumps(pb.targets)})`);
    return cont("opened the post-release bump PR");
  }
  const chk = await version.checkBumpPr(pb.pr, { expect: pb.targets });
  if (chk.state === "MERGED") {
    ctx.log(`the post-release version bump PR #${pb.pr} is merged`);
    state.pendingBump = null;
    return cont("post-release bump merged");
  }
  if (chk.state === "CLOSED") {
    ctx.log(
      `the post-release version bump PR #${pb.pr} was closed without merging; the next train's pre-cut bump covers it`,
    );
    state.pendingBump = null;
    return cont("post-release bump PR closed");
  }
  if (chk.ready) {
    if (ctx.dryRun) {
      ctx.log(`DRY RUN: would merge the post-release version bump PR #${pb.pr}`);
      return null;
    }
    try {
      await version.mergeBumpPr(pb.pr, chk.headSha, { expect: pb.targets });
    } catch (err) {
      pb.mergeAttempts = (pb.mergeAttempts ?? 0) + 1;
      ctx.log(
        `could not merge the post-release version bump PR #${pb.pr} (${pb.mergeAttempts}×): ${err.message}`,
      );
      // It keeps trying, so a fixed PR still merges on its own; at the cap the
      // operator hears why the next train is waiting. Merged or closed by hand,
      // checkBumpPr above clears it.
      if (pb.mergeAttempts >= ctx.knobs.storeMaxAttempts && pb.trainIssue) {
        await postOnce(ctx, {
          issue: pb.trainIssue,
          markers: pb.markers,
          key: `bump-merge-failed:${pb.pr}`,
          body: `⚠️ **Merging the post-release version bump PR #${pb.pr} failed ${pb.mergeAttempts} times** (${err.message}). Merge it by hand (or close it); the next train waits for it.`,
        });
      }
      return null;
    }
    ctx.log(`merged the post-release version bump PR #${pb.pr}`);
    state.pendingBump = null;
    return cont("merged the post-release bump PR");
  }
  const { hard, soft } = bumpBlockers(chk);
  if (hard.length) {
    ctx.log(`the post-release version bump PR #${pb.pr} needs the operator: ${hard.join("; ")}`);
    if (pb.trainIssue) {
      await postOnce(ctx, {
        issue: pb.trainIssue,
        markers: pb.markers,
        key: `bump-stuck:${pb.pr}:${hashText(hard.join(";"))}`,
        body: `⚠️ **The post-release version bump PR #${pb.pr} can't be merged automatically:** ${hard.join("; ")}. Fix it and merge it by hand (or close it); the next train waits for it.`,
      });
    }
  } else if (soft.length) {
    ctx.log(`waiting for the post-release version bump PR #${pb.pr}: ${soft.join("; ")}`);
  }
  return null;
}

function describeBumps(bumps) {
  return Object.entries(bumps ?? {})
    .map(([a, v]) => `${a} ${v}`)
    .join(", ");
}

// ── The train ───────────────────────────────────────────────────────────────

function resetToCollecting(train) {
  train.state = "collecting";
  train.cutSha = null;
  train.cutAt = null;
  train.cutRequested = false;
  train.readyAt = null;
  train.versions = { mobile: null, desktop: null };
  train.bump = null;
  train.lanes = { mobile: null, desktop: null };
  train.candidates = emptyCandidates();
  train.migrations = [];
  train.migrationsHash = null;
  train.hostedConfig = false;
  train.hostedConfigHash = null;
  train.hostedConfigPrs = null;
  train.shownCoverage = {};
  train.texts = textsForRecut(train.texts);
  train.approvedTexts = {};
  train.textsHeld = {};
  train.heldArmedAt = null;
  train.armedAt = null;
  train.blockedFrom = null;
  train.blockedReason = null;
  train.blockedPlatform = null;
  train.blockedCause = null;
  train.reviewResume = null;
}

const blockMovedKey = (train) => `blocked-moved:${train.blockSeq}`;

async function block(state, train, ctx, { reason, platform = null, cause = null }) {
  if (train.state !== "blocked") train.blockedFrom = train.state;
  train.state = "blocked";
  train.blockedReason = reason;
  train.blockedPlatform = platform;
  train.blockedCause = cause;
  train.blockedAt = ctx.iso();
  train.blockSeq = (train.blockSeq ?? 0) + 1;
  ctx.log(`BLOCKED (#${train.issue}): ${reason}`);
  await ctx.save();
  await announceBlock(state, train, ctx);
  return null;
}

// The Blocked column and the one comment of the current block. The move is
// marked done only once it happened: until then the issue still sits in On
// Beta, and handleBlocked must not read that as the operator's drag back.
async function announceBlock(state, train, ctx) {
  const moved = blockMovedKey(train);
  if (!train.markers[moved]) {
    await moveIssue(train, ctx, COLUMN.blocked);
    train.markers[moved] = ctx.iso();
    await ctx.save();
  }
  await commentOnce(train, ctx, `blocked:${train.blockSeq}`, blockedComment(train));
  await syncBody(state, ctx);
}

async function recut(state, train, ctx, reason, { cutRequested = false } = {}) {
  train.recuts = (train.recuts ?? 0) + 1;
  ctx.log(`re-cutting release train #${train.issue}: ${reason}`);
  resetToCollecting(train);
  train.cutRequested = Boolean(cutRequested);
  await ctx.save();
  await moveIssue(train, ctx, COLUMN.onBeta);
  await commentOnce(train, ctx, `recut:${train.recuts}`, recutComment(reason));
  return cont("re-cut");
}

// Before approval: main moved on with app changes → re-cut; new On Beta cards
// whose code is already in the candidates (no app change since the cut) are
// simply added. Never once the train is approved.
async function recutCheck(state, train, ctx) {
  if (train.approval) return null;
  const { repo } = ctx.deps;
  // Until approval the train's cards are exactly the On Beta column: a card
  // the operator pulls out is not announced with it. Read it before
  // origin/main: a card reaches On Beta only after its PR merged into main
  // (factory --release, drive-issue's merged check), so every card listed here
  // was merged before the fetch below and the app-change check covers it. A
  // card that moves later waits for the next pass.
  const cards = await onBetaCards(ctx, train);
  await repo.fetchMain();
  const head = await requireHead(ctx);
  if (head !== train.cutSha) {
    const ancestor = await repo.isAncestor(train.cutSha, head);
    if (!ancestor)
      return recut(
        state,
        train,
        ctx,
        `\`main\` no longer contains the cut commit ${sha12(train.cutSha)}.`,
      );
    const after = await repo.commits(train.cutSha, head);
    const all = new Set(after.map((c) => c.sha));
    const files = trainFilesFromCommits(after, { web: all, mobile: all, desktop: all });
    const changed = PLATFORMS.filter((p) => trainPlatformTriggers(files[p], p).length > 0);
    if (changed.length) {
      return recut(
        state,
        train,
        ctx,
        `\`main\` moved to ${sha12(head)} with ${changed.join(", ")} changes after the cut.`,
      );
    }
  }
  const fresh = cards.filter((c) => !train.cards.includes(c.number));
  const gone = train.cards.filter((n) => !cards.some((c) => c.number === n));
  if (fresh.length) {
    ctx.log(
      `added #${fresh.map((c) => c.number).join(", #")} to the train (no app change since the cut)`,
    );
  }
  if (gone.length) ctx.log(`#${gone.join(", #")} left On Beta; dropped from the train`);
  train.cards = cards.map((c) => c.number);
  train.cardTitles = Object.fromEntries(cards.map((c) => [c.number, c.title]));
  return null;
}

async function openTrainStep(state, ctx) {
  const { repo, github, board } = ctx.deps;
  await repo.fetchMain();
  const head = await requireHead(ctx);
  const work = await collectWork(state, ctx, head, null);
  if (!work.cards.length && !work.support.length && !anyPlatform(work.platforms)) {
    ctx.log("nothing unreleased; no release train");
    return null;
  }
  for (const col of [COLUMN.onBeta, COLUMN.releasing]) {
    if (!(await board.hasStatus(col))) {
      ctx.log(`the board has no "${col}" column; run scripts/setup-factory-board.sh first`);
      return null;
    }
  }
  const open = (await github.openIssuesWithLabel(RELEASE_TRAIN_LABEL)).sort(
    (a, b) => a.number - b.number,
  );
  // Nothing to build (ADR-0116): close the cards without opening a Release
  // issue just to close it. An open one is adopted below and closes out in
  // handleCollecting. (A support fix always has a platform, so with none there
  // are only cards.)
  if (!open.length && !anyPlatform(work.platforms)) return closeOutCards(state, ctx, work);
  const train = emptyTrain({ id: newTrainId(), openedAt: ctx.iso(), dryRun: ctx.dryRun });
  applyWork(train, work);
  if (open.length) {
    train.issue = open[0].number;
    ctx.log(`adopting the open Release issue #${train.issue}`);
    // A `/cut` an earlier train left on the issue was for that train: replaying
    // it would skip this train's quiet period and its CI check.
    const earlier = (await github.comments(train.issue)).filter((c) => isCutCommand(c));
    for (const c of earlier) train.markers[`cut:${c.id}`] = "earlier train";
    if (earlier.length) {
      ctx.log(
        `ignoring ${earlier.length} /cut comment(s) an earlier train left on #${train.issue}`,
      );
    }
    if (open.length > 1) {
      ctx.log(
        `WARNING: ${open.length} open ${RELEASE_TRAIN_LABEL} issues; close all but #${train.issue}`,
      );
    }
  } else {
    const body = renderIssueBody(train, renderOpts(state, ctx));
    train.issue = await github.createIssue({
      title: `Release train — ${ctx.iso().slice(0, 10)}`,
      body,
      labels: [RELEASE_TRAIN_LABEL],
      project: DEFAULT_PROJECT_TITLE,
    });
    train.bodyHash = hashText(body);
    ctx.log(`opened Release issue #${train.issue}`);
  }
  state.train = train;
  await ctx.save();
  await moveIssue(train, ctx, COLUMN.onBeta);
  return cont(`opened release train #${train.issue}`);
}

// On Beta cards when nothing since the last release changed an app: each gets
// a comment and goes to Released, closed. No Release issue, no approval: there
// is nothing to build or ship, and the factory already runs scripts/, docs and
// CI changes from main (ADR-0116). A card that fails is left in On Beta and
// tried again on the next tick.
async function closeOutCards(state, ctx, work) {
  const nums = work.cards.map((c) => c.number);
  if (!(await stillNoAppChange(state, ctx))) return null;
  if (ctx.dryRun) {
    dryLogOnce(
      null,
      ctx,
      "close-out-cards",
      `no app changes; a real run would close out #${nums.join(", #")} without a release`,
    );
    return null;
  }
  for (const n of nums) {
    try {
      await postOnce(ctx, {
        issue: n,
        markers: {},
        // Per main head: a card reopened and closed out again later gets its own.
        key: `noapp-closeout:${sha12(work.head)}`,
        body: "✅ **Closed out.** No app changes are waiting for a release, so this card moves to **Released** without one. Its change is on `main`.",
      });
      await closeCard(null, ctx, n);
      ctx.log(`#${n} has no app changes to ship; closed out to Released without a release train`);
    } catch (err) {
      ctx.log(`closing out #${n} failed (next tick retries): ${err.message}`);
    }
  }
  return null;
}

// A train with no app changes (ADR-0116): its cards close out and the Release
// issue closes, with no cut builds and no approval drag. finishTrain does the
// work; with no platforms it pushes no tags, leaves lastProd alone and opens no
// version bump. <sha> stands in for the cut.
async function closeOutWithoutRelease(state, train, ctx, sha) {
  const cards = train.cards.length ? ` and #${train.cards.join(", #")}` : "";
  if (!(await stillNoAppChange(state, ctx))) return null;
  if (ctx.dryRun) {
    dryLogOnce(
      train,
      ctx,
      "close-out",
      `no app changes; a real run would close out release train #${train.issue}${cards} without a release`,
    );
    return null;
  }
  train.cutSha ??= sha;
  train.cutAt ??= ctx.iso();
  train.approval = { at: ctx.iso(), sha: train.cutSha, auto: "no-app-changes" };
  train.state = "releasing";
  ctx.log(
    `release train #${train.issue} has no app changes; closing it${cards} out without a release`,
  );
  await ctx.save();
  await commentOnce(
    train,
    ctx,
    "auto-close",
    "🧹 **No app changes.** There is nothing to build or approve, so the factory closes these cards out now, without a release.",
  );
  return finishTrain(state, train, ctx);
}

// The close-outs decide from a main read before the board's On Beta cards
// were. A card merged and moved to On Beta in between would be closed with its
// app change unshipped, so main is read again first: a card's merge comes
// before its move, so every card already read is in this range. If an app
// change turns up, nothing closes; the next tick collects it normally.
async function stillNoAppChange(state, ctx) {
  await ctx.deps.repo.fetchMain();
  const head = await requireHead(ctx);
  const range = await unreleasedCommits(state, ctx, head);
  if (!anyPlatform(trainPlatforms(trainFilesFromCommits(range.commits, range.inRange))))
    return true;
  ctx.log(
    `an app change reached main (${sha12(head)}) while closing out; collecting it on the next tick`,
  );
  return false;
}

async function findCutCommand(train, ctx) {
  const comments = await ctx.deps.github.comments(train.issue);
  return comments.find((c) => isCutCommand(c) && !train.markers[`cut:${c.id}`]) ?? null;
}

async function handleCollecting(state, train, ctx) {
  const { repo } = ctx.deps;
  await repo.fetchMain();
  const head = await requireHead(ctx);
  applyWork(train, await collectWork(state, ctx, head, train));
  await syncBody(state, ctx);
  // Ahead of the post-release bump wait: a bump PR for the last release has
  // nothing to do with cards that ship nothing.
  if (!anyPlatform(train.platforms)) return closeOutWithoutRelease(state, train, ctx, head);
  if (!train.cutRequested) {
    const cmd = await findCutCommand(train, ctx);
    if (cmd) {
      train.cutRequested = true;
      await commentOnce(train, ctx, `cut:${cmd.id}`, "✂️ **Cutting now** (`/cut`).");
      ctx.log(`the operator asked for a cut (/cut, comment ${cmd.id})`);
    }
  }
  if (state.pendingBump) {
    ctx.log(
      `waiting for the post-release version bump${state.pendingBump.pr ? ` PR #${state.pendingBump.pr}` : ""} before cutting`,
    );
    return null;
  }
  if (!train.cutRequested) {
    const ageMin = (ctx.nowMs() - (await repo.commitTime(head)) * 1000) / MIN;
    if (ageMin < ctx.knobs.quietMin) {
      ctx.log(
        `main (${sha12(head)}) is ${Math.floor(ageMin)} min old; cutting once it has been quiet for ${ctx.knobs.quietMin} min`,
      );
      return null;
    }
    const ci = await ctx.deps.mainCi(head);
    if (ci !== "green") {
      ctx.log(`main CI at ${sha12(head)} is ${ci}; not cutting`);
      return null;
    }
  }
  return cutTrain(state, train, ctx, head);
}

// <app>'s version at <ref> and the bump it needs before a cut there
// (decideBump: null, "patch" or "minor"). Throws on a version below production's.
async function versionPlan(state, ctx, ref, app) {
  const current = await packageVersion(ctx, ref, app);
  const subjects = await ctx.deps.repo.subjects(state.lastProd[app].sha, ref, [
    `apps/${app}/`,
    "packages/shared/",
  ]);
  const kind = decideBump({
    current,
    released: state.lastProd[app].version,
    feat: hasFeatCommits(subjects),
  });
  return { current, kind };
}

async function cutTrain(state, train, ctx, head) {
  const { version } = ctx.deps;
  const requested = train.cutRequested;
  const versions = { mobile: null, desktop: null };
  const bumps = {};
  const kinds = {};
  try {
    for (const app of lanesOf(train.platforms)) {
      const { current, kind } = await versionPlan(state, ctx, head, app);
      versions[app] = kind ? bumpSemver(current, kind) : current;
      if (kind) {
        bumps[app] = versions[app];
        kinds[app] = kind;
      }
    }
  } catch (err) {
    return block(state, train, ctx, { reason: `the version check failed: ${err.message}` });
  }
  train.cutRequested = false;
  train.versions = versions;
  if (Object.keys(bumps).length) {
    if (ctx.dryRun) {
      const r = await version.openBumpPr({
        repoRoot: ctx.repoRoot,
        bumps,
        reason: "pre-cut",
        trainIssue: train.issue,
        dryRun: true,
        logDir: ctx.logDir,
      });
      ctx.log(
        `DRY RUN: would open the version bump PR "${r.title}" first; cutting at ${sha12(head)} without it`,
      );
      train.simulated = true;
      return startBuilding(state, train, ctx, head);
    }
    let r;
    try {
      r = await version.openBumpPr({
        repoRoot: ctx.repoRoot,
        bumps,
        reason: "pre-cut",
        trainIssue: train.issue,
        logDir: ctx.logDir,
      });
    } catch (err) {
      train.bumpOpenFailures = (train.bumpOpenFailures ?? 0) + 1;
      train.cutRequested = requested; // an operator /cut stays pending for the retry
      if (train.bumpOpenFailures >= ctx.knobs.storeMaxAttempts) {
        train.bumpOpenFailures = 0;
        return block(state, train, ctx, {
          reason: `the version bump PR (${describeBumps(bumps)}) could not be opened: ${err.message}`,
        });
      }
      ctx.log(`opening the version bump PR failed (${train.bumpOpenFailures}×): ${err.message}`);
      return null;
    }
    train.bumpOpenFailures = 0;
    train.bump = {
      kind: kinds,
      targets: bumps,
      reason: "pre-cut",
      pr: r.number,
      headSha: r.headSha,
      openedAt: ctx.iso(),
      mergeAttempts: 0,
      // An operator /cut outlives a re-cut the merge may cause (cutAfterBump).
      cutRequested: Boolean(requested),
    };
    train.state = "bumping";
    ctx.log(`opened the version bump PR #${r.number} (${describeBumps(bumps)}) before the cut`);
    return cont("opened the pre-cut bump PR");
  }
  if (ctx.dryRun) train.simulated = true;
  return startBuilding(state, train, ctx, head);
}

async function startBuilding(state, train, ctx, sha) {
  const { repo } = ctx.deps;
  train.cutSha = sha;
  train.cutAt = ctx.iso();
  train.state = "building";
  train.candidates = emptyCandidates();
  train.lanes = { mobile: null, desktop: null };
  const base = state.lastProd.web.sha;
  train.migrations = (await repo.diffAddedNames(base, sha, "supabase/migrations/")).sort();
  train.migrationsHash = train.migrations.length
    ? await migrationsHash(ctx, sha, train.migrations)
    : null;
  train.hostedConfig = (await repo.diffNames(base, sha)).includes(CONFIG_PATH);
  train.hostedConfigHash = train.hostedConfig ? await configHash(ctx, sha) : null;
  await checkConfigPrs(state, train, ctx);
  ctx.log(
    `cut release train #${train.issue} at ${sha12(sha)}: ${[...lanesOf(train.platforms), ...(train.platforms.web ? ["web"] : [])].join(", ") || "no app changes"}`,
  );
  return cont("cut");
}

// What prod-migrated vouches for: each migration's name and SQL at <sha>, so a
// re-cut that edits a migration's SQL under the same name changes it too.
async function migrationsHash(ctx, sha, files) {
  const parts = [];
  for (const f of files) {
    // Each file was listed as added at <sha>, so a failed read is a git error,
    // never an absence: the cut throws, nothing is saved, and the next tick
    // retries.
    parts.push(`${f}\0${hashText(await ctx.deps.repo.showFile(sha, f))}`);
  }
  return hashText(parts.join("\n"));
}

// What hosted-config-applied vouches for: supabase/config.toml at <sha>.
// "deleted" only once git says the file is absent; a failed read throws, so the
// cut fails and the next tick retries.
async function configHash(ctx, sha) {
  if (!(await ctx.deps.repo.fileExists(sha, CONFIG_PATH))) return "deleted";
  return hashText(await ctx.deps.repo.showFile(sha, CONFIG_PATH));
}

// Whether the PRs in this train already say their hosted config changes are
// applied (configVouchers): at the cut, and again at the drag to Approved. A
// failed read leaves it unchecked for the next tick, and the gate stays closed
// unless the Release issue has the label.
async function checkConfigPrs(state, train, ctx) {
  if (!train.hostedConfig || !train.cutSha || train.approval) return;
  const { repo, github } = ctx.deps;
  const paths = [CONFIG_PATH, TEMPLATES_PATH];
  const before = (train.hostedConfigPrs ?? []).join();
  train.hostedConfigPrs = null;
  try {
    const prs = [];
    let cutMatches = false;
    for (const sha of await repo.landings(state.lastProd.web.sha, train.cutSha, paths)) {
      const pr = await github.mergedPr(sha);
      if (!pr?.labels.includes(APPLIED_LABEL)) {
        prs.push(null);
        break; // one gap is enough: the operator has to say so
      }
      const head = await repo.prHeadFiles({
        number: pr.number,
        head: pr.headSha,
        merge: sha,
        cut: train.cutSha,
        paths,
      });
      if (!prs.length) cutMatches = head.cutMatches; // the newest
      const labelledAt = await github.labelledAt(pr.number, APPLIED_LABEL);
      prs.push({ ...pr, labelledAt, changedAt: head.changedAt });
    }
    train.hostedConfigPrs = configVouchers({ prs, cutMatches });
  } catch (err) {
    ctx.log(
      `WARNING: could not check the PRs behind ${CONFIG_PATH} (${err.message}); the next tick retries it`,
    );
    return;
  }
  const now = train.hostedConfigPrs.join();
  if (now && now !== before) {
    ctx.log(`the hosted config is already applied, per ${APPLIED_LABEL} on PR ${now}`);
  }
}

// The bump PR's squash commit is the cut, and it carries whatever else merged
// to main while the PR waited for its checks. So the train is worked out again
// at that commit: its platforms, cards and support fixes, and every app's
// version, read again there. An app that joined only now never had its version
// checked; one planned at the old head may have gained a feat: commit (a patch
// bump that must now be a minor one) or a version change by another PR. An app
// that needs a bump re-cuts the train, whose next cut opens that bump.
async function cutAfterBump(state, train, ctx, sha) {
  const { repo } = ctx.deps;
  await repo.fetchMain();
  const pr = train.bump?.pr;
  const before = { ...train.platforms };
  applyWork(train, await collectWork(state, ctx, sha, train));
  const joined = PLATFORMS.filter((p) => train.platforms[p] && !before[p]);
  if (joined.length) {
    ctx.log(
      `${joined.join(", ")} changes merged to main while the version bump PR #${pr} waited; the cut ${sha12(sha)} ships them too`,
    );
  }
  const versions = {};
  for (const app of lanesOf(train.platforms)) {
    let plan;
    try {
      plan = await versionPlan(state, ctx, sha, app);
    } catch (err) {
      return block(state, train, ctx, { reason: `the version check failed: ${err.message}` });
    }
    const planned = train.versions[app];
    if (plan.kind) {
      return recut(
        state,
        train,
        ctx,
        planned
          ? `${app} changes merged to \`main\` while the version bump PR #${pr} waited, and ${app} (${plan.current} at ${sha12(sha)}) now needs a further ${plan.kind} version bump.`
          : `${app} changes merged to \`main\` while the version bump PR #${pr} waited, and ${app} needs a version bump of its own.`,
        { cutRequested: Boolean(train.bump?.cutRequested) },
      );
    }
    if (planned && planned !== plan.current) {
      ctx.log(
        `${app} is ${plan.current} at the cut ${sha12(sha)}, not the planned ${planned}; the train ships ${plan.current}`,
      );
    }
    versions[app] = plan.current;
  }
  Object.assign(train.versions, versions);
  return startBuilding(state, train, ctx, sha);
}

async function handleBumping(state, train, ctx) {
  const { version } = ctx.deps;
  const b = train.bump;
  if (!b?.pr) return block(state, train, ctx, { reason: "the train is bumping without a bump PR" });
  const chk = await version.checkBumpPr(b.pr, { expect: b.targets });
  if (chk.state === "MERGED") {
    if (!SHA40.test(String(chk.mergeCommitSha ?? ""))) {
      ctx.log(`the version bump PR #${b.pr} is merged; waiting for its merge commit`);
      return null;
    }
    return cutAfterBump(state, train, ctx, chk.mergeCommitSha);
  }
  if (chk.state === "CLOSED") {
    return block(state, train, ctx, {
      reason: `the version bump PR #${b.pr} was closed without merging`,
    });
  }
  if (chk.ready) {
    if (ctx.dryRun) {
      dryLogOnce(train, ctx, `merge-bump:${b.pr}`, `would merge the version bump PR #${b.pr}`);
      return null;
    }
    let merged;
    try {
      merged = await version.mergeBumpPr(b.pr, chk.headSha, { expect: b.targets });
    } catch (err) {
      b.mergeAttempts = (b.mergeAttempts ?? 0) + 1;
      if (b.mergeAttempts >= ctx.knobs.storeMaxAttempts) {
        return block(state, train, ctx, {
          reason: `the version bump PR #${b.pr} could not be merged (${b.mergeAttempts}×): ${err.message}`,
        });
      }
      ctx.log(
        `merging the version bump PR #${b.pr} failed (attempt ${b.mergeAttempts}): ${err.message}`,
      );
      return null;
    }
    let sha = merged?.mergeSha;
    if (!SHA40.test(String(sha ?? "")))
      sha = (await version.checkBumpPr(b.pr, { expect: b.targets })).mergeCommitSha;
    if (!SHA40.test(String(sha ?? ""))) {
      ctx.log(`merged the version bump PR #${b.pr}; waiting for its merge commit`);
      return cont("merged the bump PR");
    }
    ctx.log(`merged the version bump PR #${b.pr} as ${sha12(sha)}`);
    return cutAfterBump(state, train, ctx, sha);
  }
  const { hard, soft } = bumpBlockers(chk);
  if (hard.length) {
    return block(state, train, ctx, {
      reason: `the version bump PR #${b.pr} can't be merged: ${hard.join("; ")}`,
    });
  }
  ctx.log(`waiting for the version bump PR #${b.pr}: ${soft.join("; ")}`);
  return null;
}

// The outcome of a dispatched candidate lane.
async function laneOutcome(rec, ctx) {
  const { proc } = ctx.deps;
  const readExit = () => {
    if (!rec.exitPath || !proc.exists(rec.exitPath)) return null;
    const digits = String(proc.readText(rec.exitPath) ?? "")
      .replace(/[^0-9]/g, "")
      .slice(0, 4);
    return digits === "" ? -1 : Number(digits);
  };
  let rc = readExit();
  if (rc != null) return { status: "exited", rc };
  if (!proc.isPidAlive(rec.pid)) {
    // The wrapper writes the code before it exits; look once more.
    rc = readExit();
    return rc != null ? { status: "exited", rc } : { status: "died without an exit code" };
  }
  const now = ctx.nowMs();
  const started = Date.parse(rec.startedAt ?? "") || now;
  const activity = (rec.logPath && proc.mtimeMs(rec.logPath)) || started;
  if (now - activity > ctx.knobs.laneStaleMin * MIN) {
    await proc.killGroup(rec.pid, rec.logPath);
    return { status: `logged nothing for ${ctx.knobs.laneStaleMin}+ min (killed)` };
  }
  if (now - started > ctx.knobs.laneMaxMin * MIN) {
    await proc.killGroup(rec.pid, rec.logPath);
    return { status: `ran past ${ctx.knobs.laneMaxMin} min (killed)` };
  }
  return { status: "running" };
}

// The newest READY Vercel production deployment of an ancestor of `sha` whose
// web files are the same (up to 10 back), with `viaSha` naming that ancestor;
// null when there is none. Vercel can skip a commit that leaves apps/web
// alone, like a version bump.
async function webEquivalentAncestorDeployment(sha, ctx) {
  const { vercel, repo } = ctx.deps;
  for (const a of (await repo.revList(sha, 11)).slice(1)) {
    if (trainPlatformTriggers(await repo.diffNames(a, sha), "web").length) break;
    const d = await vercel.findProductionDeploymentForSha(a);
    if (d?.state === "READY") return { ...d, viaSha: a };
  }
  return null;
}

// The Vercel production deployment of the cut commit. When Vercel built none
// for it, the newest READY one of an ancestor whose web files are the same.
async function findWebCandidate(train, ctx) {
  const own = await ctx.deps.vercel.findProductionDeploymentForSha(train.cutSha);
  if (own) return own;
  // Give the cut commit's own deployment time to appear first.
  const since = ctx.nowMs() - (Date.parse(train.cutAt ?? "") || ctx.nowMs());
  if (since < WEB_FALLBACK_AFTER_MS) return null;
  return webEquivalentAncestorDeployment(train.cutSha, ctx);
}

// "found" | "waiting" | "blocked"
async function webCandidateStep(state, train, ctx) {
  let dep = null;
  let error = null;
  try {
    dep = await findWebCandidate(train, ctx);
  } catch (err) {
    error = err.message;
    ctx.log(`WARNING: the Vercel deployment lookup failed: ${err.message}`);
  }
  if (dep?.state === "READY") {
    train.candidates.web = {
      deploymentId: dep.id,
      url: dep.url,
      state: dep.state,
      sha: dep.sha ?? train.cutSha,
    };
    ctx.log(
      `web candidate: ${dep.id} (${dep.url})${dep.viaSha ? ` from ${sha12(dep.viaSha)}` : ""}`,
    );
    return "found";
  }
  if (dep && ["ERROR", "CANCELED"].includes(dep.state)) {
    await block(state, train, ctx, {
      reason: `the Vercel production deployment of ${sha12(train.cutSha)} (${dep.id}) is ${dep.state}`,
      platform: "web",
    });
    return "blocked";
  }
  const waited = (ctx.nowMs() - (Date.parse(train.cutAt ?? "") || ctx.nowMs())) / MIN;
  if (waited > ctx.knobs.webWaitMin) {
    await block(state, train, ctx, {
      reason: `no READY Vercel production deployment for ${sha12(train.cutSha)} after ${ctx.knobs.webWaitMin} min${dep ? ` (it is ${dep.state})` : ""}${error ? ` (last error: ${error})` : ""}`,
      platform: "web",
    });
    return "blocked";
  }
  ctx.log(
    `waiting for the Vercel production deployment of ${sha12(train.cutSha)} (${dep ? dep.state : "not found yet"})`,
  );
  return "waiting";
}

// Dry run: the newest existing tag of each platform stands in for the build.
async function simulateCandidates(state, train, ctx, lanes) {
  const { repo } = ctx.deps;
  const newest = async (pattern) => {
    for (const tag of await repo.tagsNewestFirst(pattern)) {
      const t = parseReleaseTag(tag);
      if (t) return t;
    }
    return null;
  };
  for (const lane of lanes) {
    if (lane === "mobile") {
      const ios = await newest("mobile@*+ios.*");
      const android = await newest("mobile@*+android.*");
      train.candidates.ios = {
        build: ios?.build ?? null,
        tag: ios ? `mobile@${ios.version}+ios.${ios.build}` : null,
        simulated: true,
      };
      train.candidates.android = {
        versionCode: android?.build ?? null,
        tag: android ? `mobile@${android.version}+android.${android.build}` : null,
        simulated: true,
      };
    } else {
      const macos = await newest("desktop@*");
      train.candidates.macos = {
        build: macos?.build ?? null,
        tag: macos ? `desktop@${macos.version}+${macos.build}` : null,
        simulated: true,
      };
    }
    ctx.log(
      `DRY RUN: would dispatch the ${lane} candidate lane at ${sha12(train.cutSha)}; simulated it from the newest tags`,
    );
  }
  train.simulated = true;
  return cont("simulated candidates");
}

// The store-text step (release-train-texts.mjs) with this file's I/O.
function textsStep(state, train, ctx) {
  return prepareTexts(train, ctx, {
    readStore: (platform) =>
      emitStoreLane(ctx, storeLaneSpec("texts", platform), {
        id: `train:${train.issue}:${platform}:texts`,
        sha: train.cutSha,
        train,
      }),
    range: () => unreleasedCommits(state, ctx, train.cutSha),
  });
}

async function becomeReady(state, train, ctx) {
  train.state = "ready";
  train.readyAt = ctx.iso();
  train.armedAt = null;
  ctx.log(`release train #${train.issue}: the candidates are ready`);
  await syncBody(state, ctx);
  // Arm at publication, because this may be the tick's last pass. The body
  // already shows the candidates, so an issue in Approved here was dragged
  // before them, and handleReady still sends it back.
  const item = await ctx.deps.board.itemFor(train.issue);
  if (item?.itemId) train.itemId = item.itemId;
  if (item?.status !== COLUMN.approved) train.armedAt = ctx.iso();
  await commentOnce(train, ctx, `ready:${train.recuts ?? 0}`, readyComment(train));
  return cont("candidates ready");
}

// A finished lane's candidates, from the tags at the cut: {got, missing}.
async function laneTagCandidates(train, ctx, lane) {
  await ctx.deps.repo.fetchTags();
  const tags = await ctx.deps.repo.tagsPointingAt(
    train.cutSha,
    lane === "mobile" ? "mobile@*" : "desktop@*",
  );
  const got = laneCandidatesFromTags(lane, train.versions[lane], tags);
  return { got, missing: Object.keys(got).filter((k) => !got[k]) };
}

async function handleBuilding(state, train, ctx) {
  const r = await recutCheck(state, train, ctx);
  if (r) return r;
  let progressed = false;
  for (const lane of lanesOf(train.platforms)) {
    if (laneHasCandidates(train, lane)) continue;
    const rec = train.lanes[lane];
    if (rec?.untagged && !rec.pid) {
      // This lane built and uploaded at the cut, but its tags were missing, and
      // the train was retried. The runbook's fix is to push the tags by hand,
      // and a failed tag fetch looks the same: read them again before building
      // and uploading everything twice.
      rec.untagged = false;
      const { got, missing } = await laneTagCandidates(train, ctx, lane);
      if (missing.length) {
        ctx.log(
          `the ${lane} candidate lane's tags at ${sha12(train.cutSha)} are still missing for ${missing.join(", ")}; building it again`,
        );
        continue;
      }
      Object.assign(train.candidates, got);
      rec.result = "ok";
      progressed = true;
      ctx.log(
        `${lane} candidates, tagged after the lane ran: ${Object.values(got)
          .map((c) => c.tag)
          .join(", ")}`,
      );
      continue;
    }
    if (!rec?.pid || rec.result) continue;
    const outcome = await laneOutcome(rec, ctx);
    if (outcome.status === "running") continue;
    progressed = true;
    rec.pid = null;
    rec.finishedAt = ctx.iso();
    if (outcome.status === "exited" && outcome.rc === 0) {
      rec.result = "ok";
      const { got, missing } = await laneTagCandidates(train, ctx, lane);
      if (missing.length) {
        rec.untagged = true;
        return block(state, train, ctx, {
          reason: `the ${lane} candidate lane succeeded but did not tag ${sha12(train.cutSha)} for ${missing.join(", ")} at version ${train.versions[lane]}; log ${rec.logPath}`,
          platform: lane,
        });
      }
      Object.assign(train.candidates, got);
      ctx.log(
        `${lane} candidates: ${Object.values(got)
          .map((c) => c.tag)
          .join(", ")}`,
      );
      continue;
    }
    const why = outcome.status === "exited" ? `exited ${outcome.rc}` : outcome.status;
    rec.result = why;
    if ((rec.attempts ?? 0) >= ctx.knobs.laneMaxAttempts) {
      return block(state, train, ctx, {
        reason: `the ${lane} candidate lane failed ${rec.attempts} time(s) (last: ${why}); log ${rec.logPath}`,
        platform: lane,
      });
    }
    ctx.log(
      `the ${lane} candidate lane ${why} (attempt ${rec.attempts}/${ctx.knobs.laneMaxAttempts}); dispatching it again`,
    );
  }
  if (train.platforms.web && !train.candidates.web) {
    const w = await webCandidateStep(state, train, ctx);
    if (w === "blocked") return null;
    if (w === "found") progressed = true;
  }
  if (candidatesComplete(train)) {
    if (textsOn(train, ctx)) {
      const t = await textsStep(state, train, ctx);
      if (t.waiting) return t.action;
    }
    return becomeReady(state, train, ctx);
  }
  if (progressed) return cont("recorded lane outcomes");
  const missing = lanesOf(train.platforms).filter((l) => {
    if (laneHasCandidates(train, l)) return false;
    const rec = train.lanes[l];
    return !(rec?.pid && !rec.result);
  });
  if (!missing.length) return null;
  if (ctx.dryRun) return simulateCandidates(state, train, ctx, missing);
  if (ctx.noRoot) return null;
  const logKeys = {};
  for (const l of missing) {
    logKeys[l] = laneLogKey({
      issue: train.issue,
      sha: train.cutSha,
      lane: l,
      attempt: (train.lanes[l]?.attempts ?? 0) + 1,
    });
  }
  return {
    type: "dispatch-candidates",
    issue: train.issue,
    sha: train.cutSha,
    lanes: missing,
    logKeys,
  };
}

async function handleReady(state, train, ctx, issue) {
  const r = await recutCheck(state, train, ctx);
  if (r) return r;
  // A train cut with no app changes (an operator /cut) needs no drag either.
  if (!anyPlatform(train.platforms)) return closeOutWithoutRelease(state, train, ctx, train.cutSha);
  const texts = textsOn(train, ctx);
  const shownHash = train.texts?.shownHash ?? null;
  if (texts) {
    const t = await textsStep(state, train, ctx);
    if (t.waiting) return t.action;
  }
  const item = await ctx.deps.board.itemFor(train.issue);
  if (item?.itemId) train.itemId = item.itemId;
  if (item?.status !== COLUMN.approved) {
    // Outside Approved since these candidates were posted: the next drag there
    // is about them.
    train.armedAt ??= ctx.iso();
    if (train.texts) train.texts.unseenDrag = false;
    return null;
  }
  if (
    texts &&
    (train.texts.unseenDrag || (train.armedAt && currentTextsHash(train) !== shownHash))
  ) {
    train.armedAt = ctx.iso();
    return returnUnseenDrag(state, train, ctx, COLUMN.onBeta);
  }
  if (!train.armedAt) {
    // Already in Approved when the candidates were posted: a drag made before
    // them (during a build, or for the candidates of a re-cut train), or a move
    // back to On Beta that failed. Never an approval of these candidates.
    ctx.log(
      `Release issue #${train.issue} was already in Approved when its candidates were posted; moving it back to On Beta for a fresh drag`,
    );
    await moveIssue(train, ctx, COLUMN.onBeta);
    train.armedAt = ctx.iso();
    await commentOnce(train, ctx, `early-approval:${train.recuts ?? 0}`, earlyApprovalComment());
    return null;
  }
  // A gate label must still be on after the train saw Approved. A label added
  // since the tick's read isn't bound by syncGateLabels yet, so only labels
  // present in both reads count. Gate-less trains make no extra call.
  let labels = issue.labels;
  if ((train.migrations ?? []).length || train.hostedConfig) {
    const fresh = (await ctx.deps.github.issue(train.issue))?.labels ?? [];
    labels = labels.filter((l) => fresh.includes(l));
  }
  // The PRs' labels count as they are now, not as they were at the cut.
  if (!labels.includes(APPLIED_LABEL)) await checkConfigPrs(state, train, ctx);
  const unmet = unmetGates({ train, labels });
  if (unmet.length) {
    ctx.log(
      `#${train.issue} is in Approved, but gates are open: ${unmet.map((u) => u.key).join(", ")}`,
    );
    await commentOnce(
      train,
      ctx,
      `gates:${train.recuts ?? 0}:${hashText(unmet.map((u) => u.key).join(","))}`,
      gatesComment(unmet),
    );
    return null;
  }
  const held = texts ? approveTexts(train, ctx).held : [];
  train.approval = { at: ctx.iso(), sha: train.cutSha };
  if (ctx.dryRun) train.simulated = true;
  train.state = "releasing";
  ctx.log(`release train #${train.issue} is approved at ${sha12(train.cutSha)}; releasing`);
  if (held.length) queueHeldNotice(train, ctx, held);
  await ctx.save();
  await moveIssue(train, ctx, COLUMN.releasing);
  await commentOnce(train, ctx, "releasing", releasingComment(train));
  await postTextNotices(train, ctx);
  return cont("approved");
}

function queueHeldNotice(train, ctx, platforms) {
  queueTextNotice(train, `texts-held:${ctx.iso()}`, heldTextsComment(train, platforms));
}

// An approved train with platforms held back over their texts: keep the texts
// on the issue current, and take a fresh drag to Approved as the approval of
// those platforms.
async function heldTextsStep(state, train, ctx) {
  if (!textsOn(train, ctx) || !heldPlatforms(train).length) return null;
  const { shownHash } = train.texts;
  const t = await textsStep(state, train, ctx);
  if (t.waiting) return t.action;
  const item = await ctx.deps.board.itemFor(train.issue);
  if (item?.status !== COLUMN.approved) {
    train.heldArmedAt ??= ctx.iso();
    train.texts.unseenDrag = false;
    return null;
  }
  if (!train.heldArmedAt || currentTextsHash(train) !== shownHash) {
    train.heldArmedAt = ctx.iso();
    return returnUnseenDrag(state, train, ctx, COLUMN.releasing);
  }
  const { approved, held } = approveTexts(train, ctx);
  train.heldArmedAt = null;
  ctx.log(
    `#${train.issue}: texts approved for ${approved.join(", ") || "no platform"}${held.length ? `; still held: ${held.join(", ")}` : ""}`,
  );
  if (held.length) queueHeldNotice(train, ctx, held);
  await ctx.save();
  await moveIssue(train, ctx, COLUMN.releasing);
  await postTextNotices(train, ctx);
  return cont("approved held texts");
}

// The one store-lane action <platform> needs now, or null.
function storeAction(state, train, ctx, platform) {
  const s = (train.stores[platform] ??= { attempts: 0 });
  const emit = (op, params) => {
    let spec;
    try {
      spec = storeLaneSpec(op, platform, params);
    } catch (err) {
      // Only a dry run's simulated candidate can lack a build number.
      if (!ctx.dryRun) throw err;
      dryLogOnce(
        train,
        ctx,
        `${platform}:${op}`,
        `would run the ${platform} ${op} lane (${err.message})`,
      );
      return null;
    }
    return emitStoreLane(ctx, spec, {
      id: `train:${train.issue}:${platform}:${op}`,
      sha: train.cutSha,
      train,
    });
  };
  // The approved texts go with the promote; a held platform isn't promoted. A
  // train approved while the feature was off has neither.
  const texts = ctx.knobs.texts;
  const held = texts && train.textsHeld?.[platform];
  const withTexts = () => {
    if (!texts || !train.approvedTexts?.[platform]) return {};
    // Neither pass runs the lane, so neither writes or records anything.
    if (ctx.dryRun || ctx.noRoot) return { texts: train.approvedTexts[platform].sha256 };
    noteSavedTexts(state, train, platform);
    return { texts: writeApproved(train, ctx, platform) };
  };
  if (platform === "android") {
    if (s.promotedAt) return null;
    if (s.verify) return emit("status", {});
    if (held) return null;
    return emit("promote", {
      versionCode: train.candidates.android?.versionCode,
      rollout: ctx.knobs.playSteps[0],
      ...withTexts(),
    });
  }
  if (s.releasedAt) return null;
  const version = train.versions[platform === "ios" ? "mobile" : "desktop"];
  if (!s.submittedAt) {
    if (s.verify) return emit("status", { version });
    if (held) return null;
    return emit("promote", { build: train.candidates[platform]?.build, ...withTexts() });
  }
  const last = Date.parse(s.lastPollAt ?? s.submittedAt) || 0;
  if (ctx.nowMs() - last < ctx.knobs.pollMin * MIN) return null;
  return emit("status", { version });
}

async function promoteWeb(state, train, ctx, { override = false } = {}) {
  const s = (train.stores.web ??= { attempts: 0 });
  const { vercel } = ctx.deps;
  const id = train.candidates.web?.deploymentId;
  let current = null;
  try {
    current = await vercel.currentProductionSha();
  } catch (err) {
    ctx.log(`WARNING: could not read what drafto.eu serves: ${err.message}`);
  }
  if (current && (current === train.cutSha || current === train.candidates.web?.sha)) {
    s.promotedAt = ctx.iso();
    s.deploymentId = id;
    ctx.log(`drafto.eu already serves ${sha12(current)}`);
    return cont("web already live");
  }
  if (ctx.dryRun) {
    let r;
    try {
      r = await vercel.promote(id, { dryRun: true });
    } catch (err) {
      r = { ok: false, error: err.message };
    }
    dryLogOnce(
      train,
      ctx,
      "promote-web",
      `would promote ${id} to drafto.eu (checks: ${r.ok ? "pass" : r.error})`,
    );
    return null;
  }
  let r;
  try {
    r = await vercel.promote(id);
  } catch (err) {
    r = { ok: false, status: null, error: err.message };
  }
  if (!r.ok) {
    s.attempts = (s.attempts ?? 0) + 1;
    s.lastError = r.error ?? `HTTP ${r.status}`;
    if (s.attempts >= ctx.knobs.storeMaxAttempts) {
      return block(state, train, ctx, {
        reason: `the Vercel promote of ${id} failed ${s.attempts} time(s): ${s.lastError}`,
        platform: "web",
      });
    }
    ctx.log(`the Vercel promote of ${id} failed (attempt ${s.attempts}): ${s.lastError}`);
    return null;
  }
  s.promotedAt = ctx.iso();
  s.deploymentId = id;
  if (override) s.override = true;
  ctx.log(`promoted ${id} to drafto.eu`);
  // A promote can turn auto-assignment back on (after a rollback): turn it off.
  try {
    const st = await vercel.ensureStaged();
    if (st && !st.isOn) state.webStaged = true;
    if (st?.isOn) ctx.log("ERROR: Vercel auto-assignment is still ON after the promote");
  } catch (err) {
    ctx.log(`WARNING: could not re-assert Vercel auto-assignment off: ${err.message}`);
  }
  return cont("promoted web");
}

// Announce one issue's "Now live" (idempotent on the train's marker).
async function announce(train, ctx, n) {
  const { github } = ctx.deps;
  const isSupport = train.supportIssues.includes(n);
  const isCard = train.cards.includes(n);
  const trainPlats = PLATFORMS.filter((p) => train.platforms[p]);
  const appPlatforms = isCard
    ? trainPlats
    : (train.supportPlatforms?.[n] ?? trainPlats).filter((p) => train.platforms[p]);
  const { body, fingerprints } = nowLiveComment({ train, appPlatforms, support: isSupport });
  if (!fingerprints.length && !isCard) return false;
  const marker = releasedMarker(train.issue);
  const comments = await github.comments(n);
  if (comments.some((c) => String(c.body ?? "").includes(marker))) return false;
  await github.comment(n, body);
  return true;
}

async function closeCard(train, ctx, n) {
  const { github, board } = ctx.deps;
  const st = await github.issue(n);
  if (st?.state === "OPEN") await github.close(n);
  const item = await board.itemFor(n);
  if (!item?.itemId) return;
  if (item.status !== COLUMN.released) await board.setStatus(item.itemId, COLUMN.released);
  // Also when the board already shows Released: a retry after a failed swap
  // repairs the label without moving the card again.
  await syncStatusLabel(ctx, n, COLUMN.released, st?.labels ?? []);
}

// The column a train's cards belong in (ADR-0121): Releasing once the train
// is approved, next to its Release issue (a block after approval keeps them
// there), otherwise On Beta.
function cardColumnFor(train) {
  const approved = Boolean(train.approval) && ["releasing", "blocked"].includes(train.state);
  return approved ? COLUMN.releasing : COLUMN.onBeta;
}

// Gives card #<n> the status:* label of board column <column> and takes its
// other status:* labels off, as factory-agent.sh's transition_status does. The
// train's board writes don't go through that, and nothing else mirrors the
// board into labels. No call when the labels already match.
async function syncStatusLabel(ctx, n, column, labels) {
  const want = statusLabelFor(column);
  if (!want) return;
  const stale = labels.filter((l) => ALL_STATUS_LABELS.includes(l) && l !== want);
  if (labels.includes(want) && !stale.length) return;
  await ctx.deps.github.swapLabels(n, want, stale);
}

// Moves the train's cards to cardColumnFor(train), with their status:* label.
// Board calls only for a card
// whose recorded column (train.cardColumns, On Beta when unrecorded) differs,
// so a settled train costs nothing per tick. A card a person moved anywhere
// but On Beta or Releasing is left where it is. A card held with
// factory-pause or claimed by an interactive session (driver:interactive) is
// left alone until the label comes off. A failed move or label swap is logged
// and tried again next tick (a card the board already shows in place gets just
// its label); it never holds the train. A dry run moves no card.
async function syncCardColumns(train, ctx) {
  const want = cardColumnFor(train);
  train.cardColumns ??= {};
  const todo = train.cards.filter((n) => (train.cardColumns[n] ?? COLUMN.onBeta) !== want);
  if (!todo.length) return;
  if (ctx.dryRun) {
    dryLogOnce(
      train,
      ctx,
      `cards:${want}`,
      `a real run would move #${todo.join(", #")} to ${want}`,
    );
    return;
  }
  const { board, github } = ctx.deps;
  for (const n of todo) {
    try {
      const labels = (await github.issue(n))?.labels ?? [];
      const held = labels.find((l) => l === PAUSE_LABEL || l === INTERACTIVE_LABEL);
      if (held) {
        const key = `card-held:${n}:${held}:${want}`;
        if (!train.markers[key]) {
          train.markers[key] = ctx.iso();
          ctx.log(`#${n} has ${held}; not moved to ${want} until it comes off`);
        }
        continue;
      }
      const item = await board.itemFor(n);
      const from = item?.status ?? null;
      const movable = Boolean(item?.itemId) && [COLUMN.onBeta, COLUMN.releasing].includes(from);
      if (!movable) {
        ctx.log(`#${n} is in ${from ?? "no column"}; left there, not moved to ${want}`);
      } else {
        if (from !== want) {
          await board.setStatus(item.itemId, want);
          ctx.log(`moved #${n} to ${want} with release train #${train.issue}`);
        }
        await syncStatusLabel(ctx, n, want, labels);
      }
      train.cardColumns[n] = want;
      await ctx.save();
    } catch (err) {
      ctx.log(`moving #${n} to ${want} failed: ${err.message}; trying again next tick`);
    }
  }
}

const FINISH_MAX_FAILURES = 3;

async function finishTrain(state, train, ctx) {
  if (ctx.dryRun) {
    dryLogOnce(
      train,
      ctx,
      "finish",
      "every platform is released; a real run would announce, tag and close the train",
    );
    return null;
  }
  const { repo, github } = ctx.deps;
  if (!train.markers["finish:tags"]) {
    const tags = prodTagNames(train);
    for (const t of tags) await repo.createTag(t, train.cutSha);
    await repo.pushTags(tags);
    train.markers["finish:tags"] = ctx.iso();
    if (tags.length) ctx.log(`tagged ${tags.join(", ")}`);
    await ctx.save();
  }
  if (!train.markers["finish:lastProd"]) {
    state.lastProd = applyRelease(state.lastProd, train, ctx.iso());
    train.markers["finish:lastProd"] = ctx.iso();
    await ctx.save();
  }
  const issues = [...new Set([...train.cards, ...train.supportIssues])].sort((a, b) => a - b);
  let pending = 0;
  for (const n of issues) {
    const key = `finish:issue:${n}`;
    if (train.markers[key]) continue;
    try {
      await announce(train, ctx, n);
      if (train.cards.includes(n)) await closeCard(train, ctx, n);
      train.markers[key] = ctx.iso();
    } catch (err) {
      const f = (train.finishFailures[n] = (train.finishFailures[n] ?? 0) + 1);
      if (f >= FINISH_MAX_FAILURES) {
        ctx.log(`ERROR: gave up announcing / closing #${n} after ${f} failures: ${err.message}`);
        // No later train looks in Releasing: a card left there would stay.
        if (train.cards.includes(n) && train.cardColumns?.[n] === COLUMN.releasing) {
          try {
            await closeCard(train, ctx, n);
          } catch (e) {
            ctx.log(
              `ERROR: #${n} is left in Releasing; move it to Released by hand (${e.message})`,
            );
          }
        }
        train.markers[key] = "gave-up";
      } else {
        pending++;
        ctx.log(`announcing / closing #${n} failed (${f}/${FINISH_MAX_FAILURES}): ${err.message}`);
      }
    }
    await ctx.save();
  }
  if (pending) return null;
  // The body's end state, before the issue closes: nothing renders it once
  // the train ends, so a failed edit is retried here, not on a later tick.
  if (!train.markers["finish:body"]) {
    try {
      await syncBody(state, ctx);
      train.markers["finish:body"] = ctx.iso();
    } catch (err) {
      const f = (train.finishFailures.body = (train.finishFailures.body ?? 0) + 1);
      if (f < FINISH_MAX_FAILURES) {
        ctx.log(
          `updating Release issue #${train.issue}'s body failed (${f}/${FINISH_MAX_FAILURES}): ${err.message}`,
        );
        await ctx.save();
        return null;
      }
      ctx.log(
        `ERROR: gave up updating Release issue #${train.issue}'s body after ${f} failures: ${err.message}`,
      );
      train.markers["finish:body"] = "gave-up";
    }
    await ctx.save();
  }
  if (!train.markers["finish:issue"]) {
    await commentOnce(train, ctx, "released", releasedComment(train));
    const st = await github.issue(train.issue);
    if (st?.state === "OPEN") await github.close(train.issue);
    await moveIssue(train, ctx, COLUMN.released);
    train.markers["finish:issue"] = ctx.iso();
    await ctx.save();
  }
  const apps = lanesOf(train.platforms);
  state.history.push({
    issue: train.issue,
    versions: { ...train.versions },
    cutSha: train.cutSha,
    platforms: { ...train.platforms },
    candidates: { ...train.candidates },
    releasedAt: ctx.iso(),
  });
  if (apps.length) {
    const prev = state.pendingBump;
    state.pendingBump =
      prev?.pr != null
        ? prev
        : {
            kind: "patch",
            reason: "post-release",
            apps: [...new Set([...(prev?.apps ?? []), ...apps])],
            pr: null,
            headSha: null,
            targets: null,
            trainIssue: train.issue,
            markers: {},
          };
  }
  ctx.log(`release train #${train.issue} is released`);
  state.train = null;
  return cont("train released");
}

async function handleReleasing(state, train, ctx) {
  await finishReviewResume(train, ctx);
  if (allReleased(train)) {
    // Finishing clears the train, and an unposted comment with it.
    if (!train.textNotices.length) return finishTrain(state, train, ctx);
    ctx.log(`#${train.issue}: finishing once its comments about the store texts are posted`);
    return null;
  }
  if (train.platforms.web && !platformReleased(train, "web") && storesReleased(train)) {
    const r = await promoteWeb(state, train, ctx);
    if (r) return r;
    if (train.state === "blocked") return null;
  }
  // Both Apple submissions first (App Review is the slow part), then Play.
  const inTrain = storePlatformsOf(train.platforms);
  for (const platform of RELEASE_ORDER.filter((p) => inTrain.includes(p))) {
    const a = storeAction(state, train, ctx, platform);
    if (a) return a;
  }
  return heldTextsStep(state, train, ctx);
}

const RELEASE_ORDER = Object.freeze(["ios", "macos", "android"]);

async function handleBlocked(state, train, ctx) {
  // A block whose move to Blocked (or its comment) failed is finished first.
  // Until the move has happened the issue still sits in On Beta, which is not
  // the operator dragging it back.
  const moved = Boolean(train.markers[blockMovedKey(train)]);
  if (!moved) ctx.log(`moving the blocked Release issue #${train.issue} to Blocked`);
  await announceBlock(state, train, ctx);
  if (!moved) return null;
  if (!train.approval) {
    const item = await ctx.deps.board.itemFor(train.issue);
    if (item?.status === COLUMN.onBeta) {
      ctx.log(`Release issue #${train.issue} was dragged back to On Beta; collecting again`);
      resetToCollecting(train);
      return cont("resumed from blocked");
    }
  }
  ctx.log(`release train #${train.issue} is blocked: ${train.blockedReason} (\`${CLI} retry\`)`);
  return reviewWatchAction(train, ctx);
}

// A train blocked by an App Review rejection keeps reading App Store Connect
// (the read-only status lane) every pollMin. A submission pulled from review
// (DEVELOPER_REJECTED), or a rejection fixed in App Store Connect, comes back
// once someone resubmits the same build; recordTrainStoreLane then resumes the
// train as `retry` would.
function reviewWatchAction(train, ctx) {
  const platform = reviewWatchPlatform(train);
  if (!platform) return null;
  const s = train.stores[platform];
  const last = Date.parse(s.lastPollAt ?? s.submittedAt ?? "") || 0;
  if (ctx.nowMs() - last < ctx.knobs.pollMin * MIN) return null;
  const version = train.versions[platform === "ios" ? "mobile" : "desktop"];
  return emitStoreLane(ctx, storeLaneSpec("status", platform, { version }), {
    id: `train:${train.issue}:${platform}:status`,
    sha: train.cutSha,
    train,
  });
}

// The review-watch status result: the same build back in review, approved or
// on sale resumes the train (true); anything else leaves it blocked (false).
async function resumeFromReviewBlock(train, ctx, platform, s, result, candidate) {
  const cls = appleStateClass(result.appStoreState);
  const back = ["in-flight", "pending-developer", "released"].includes(cls);
  if (!back || String(result.build ?? "") !== candidate) {
    // s.state keeps the rejection the block was about.
    ctx.log(
      `${platform}: App Store Connect shows ${result.appStoreState ?? "no version"} (build ${result.build ?? "?"}); still blocked`,
    );
    return false;
  }
  train.reviewResume = {
    platform,
    state: result.appStoreState,
    build: candidate,
    was: train.blockedReason,
    seq: train.blockSeq,
  };
  train.state =
    train.blockedFrom && train.blockedFrom !== "blocked" ? train.blockedFrom : "releasing";
  train.blockedFrom = null;
  train.blockedReason = null;
  train.blockedPlatform = null;
  train.blockedCause = null;
  s.attempts = 0;
  ctx.log(
    `${platform}: build ${candidate} is ${result.appStoreState} again; release train #${train.issue} → ${train.state}`,
  );
  // recordStoreLane saves the whole status result first, then finishes the
  // resume; handleReleasing finishes one whose board move or comment failed.
  return true;
}

// The Release issue back in its column and the resume comment, then the
// pending resume is done.
async function finishReviewResume(train, ctx) {
  const r = train.reviewResume;
  if (!r) return;
  await moveIssue(train, ctx, COLUMN_FOR_STATE[train.state] ?? COLUMN.releasing);
  await commentOnce(train, ctx, `review-resumed:${r.seq}`, reviewResumedComment(r));
  train.reviewResume = null;
  await ctx.save();
}

// prod-migrated and hosted-config-applied vouch for what the train showed when
// it first saw the label: the migrations' names and SQL, and
// supabase/config.toml, at the cut (gateCoverage). A label first seen before the cut vouches for nothing
// listed yet, and a label binds only to coverage the published issue body
// already showed (train.shownCoverage, noteShownCoverage): one added while a
// tick was cutting, before the body listed the new migrations, can't have been
// added for them. When a cut shows something the label didn't cover, the train
// takes the label off with a comment, so an old label never passes new
// migrations or a new config off as applied (ADR-0078's rule for
// migration-approved). Mutates issue.labels to match.
async function syncGateLabels(train, ctx, issue) {
  if (train.approval) return;
  const covers = gateCoverage(train);
  for (const label of GATE_LABELS) {
    const seen = train.gateLabels[label];
    if (!issue.labels.includes(label)) {
      if (seen) delete train.gateLabels[label];
      continue;
    }
    if (!train.cutSha) {
      if (!seen) train.gateLabels[label] = { covers: null, at: ctx.iso() };
      continue;
    }
    const want = covers[label];
    if (want == null || seen?.covers === want) continue;
    if (!seen && train.shownCoverage?.[label] === want) {
      train.gateLabels[label] = { covers: want, at: ctx.iso() };
      continue;
    }
    await ctx.deps.github.removeLabel(train.issue, label);
    issue.labels = issue.labels.filter((l) => l !== label);
    delete train.gateLabels[label];
    const what =
      label === PROD_MIGRATED_LABEL ? "migrations (names and SQL)" : "supabase/config.toml";
    ctx.log(
      seen
        ? `took ${label} off #${train.issue}: it was added for ${seen.covers ? "another" : "no"} ${what} than this cut's`
        : `took ${label} off #${train.issue}: it went on before the issue showed this cut's ${what}`,
    );
    await commentOnce(train, ctx, `gate-stale:${label}:${want}`, staleGateComment(label, train));
  }
}

// A dry run's candidates are the newest existing tags and its approval was a
// rehearsal: a real run never releases them.
async function endSimulation(state, train, ctx) {
  ctx.log(`the dry run is over; re-cutting release train #${train.issue} with real candidates`);
  resetToCollecting(train);
  train.simulated = false;
  train.approval = null;
  train.stores = emptyStores();
  train.recuts = (train.recuts ?? 0) + 1;
  await ctx.save();
  await moveIssue(train, ctx, COLUMN.onBeta);
  await commentOnce(
    train,
    ctx,
    `dry-run-ended:${train.recuts}`,
    "🔁 **The dry run is over.** Its candidates were simulated, so the train re-cuts with real builds. Drag this issue to **Approved** again once the new candidates are posted.",
  );
  return cont("ended the dry run");
}

async function trainStep(state, ctx) {
  if (!state.train) return openTrainStep(state, ctx);
  const train = state.train;
  train.dryRun = ctx.dryRun;
  if (!ctx.dryRun && train.simulated) {
    const action = await endSimulation(state, train, ctx);
    await syncCardColumns(train, ctx);
    return action;
  }
  const issue = await ctx.deps.github.issue(train.issue);
  if (issue.state === "CLOSED" && !train.approval) {
    ctx.log(`Release issue #${train.issue} was closed by hand; abandoning that train`);
    state.train = null;
    return cont("abandoned a closed train");
  }
  if (issue.labels.includes(PAUSE_LABEL)) {
    ctx.log(`release train #${train.issue} is held (${PAUSE_LABEL} label)`);
    return null;
  }
  await postTextNotices(train, ctx);
  if (!train.hostedConfigPrs) await checkConfigPrs(state, train, ctx);
  await syncGateLabels(train, ctx, issue);
  let action;
  switch (train.state) {
    case "collecting":
      action = await handleCollecting(state, train, ctx);
      break;
    case "bumping":
      action = await handleBumping(state, train, ctx);
      break;
    case "building":
      action = await handleBuilding(state, train, ctx);
      break;
    case "ready":
      action = await handleReady(state, train, ctx, issue);
      break;
    case "releasing":
      action = await handleReleasing(state, train, ctx);
      break;
    case "blocked":
      action = await handleBlocked(state, train, ctx);
      break;
    default:
      throw new Error(`unknown train state ${train.state}`);
  }
  // A train that finished this tick has already moved its cards to Released.
  if (state.train === train) await syncCardColumns(train, ctx);
  await syncBody(state, ctx);
  return action;
}

// One decision. Mutates `state`; the caller saves it.
export async function runNext(state, ctx) {
  for (const w of ctx.knobs.warnings ?? []) ctx.log(`WARNING: ${w}`);
  // The operator's emergency path (release-train.sh run-ops): only the halts and
  // phased-release ops they queued, whether the train is on or not.
  if (ctx.opsOnly) {
    const a = await operatorOpStep(state, ctx);
    if (!a) ctx.log("no queued halt or phased-release op to run");
    return a;
  }
  if (!ctx.knobs.enabled) {
    ctx.log("the release train is off (FACTORY_TRAIN is not 1)");
    return null;
  }
  if (!state.bootstrapped) {
    ctx.log(
      `the release train is not bootstrapped: run \`${CLI} bootstrap --web-from-vercel --mobile-version x.y.z --ios-build N --android-version-code N --desktop-version x.y.z --macos-build N\``,
    );
    return null;
  }
  await driftCheck(state, ctx);
  await rolloutNotices(state, ctx);
  return (
    (await operatorOpStep(state, ctx)) ??
    (await rolloutStep(state, ctx)) ??
    (await pendingBumpStep(state, ctx)) ??
    (await trainStep(state, ctx))
  );
}

// ── Recording what the runner did ───────────────────────────────────────────

export async function recordDispatch(state, ctx, { lane, output, sha = null }) {
  if (!APPS.includes(lane)) throw new Error(`unknown lane: ${lane}`);
  const train = state.train;
  if (!train || train.state !== "building") {
    ctx.log(`no building train; ignoring the ${lane} dispatch`);
    return { recorded: false };
  }
  if (sha && sha !== train.cutSha) {
    ctx.log(
      `the ${lane} dispatch was for ${sha12(sha)}, not the cut ${sha12(train.cutSha)}; ignoring it`,
    );
    return { recorded: false };
  }
  const rec = (train.lanes[lane] ??= { attempts: 0 });
  rec.attempts = (rec.attempts ?? 0) + 1;
  rec.startedAt = ctx.iso();
  rec.sha = train.cutSha;
  rec.finishedAt = null;
  const d = (output?.dispatched ?? []).find((x) => x?.id === lane);
  if (Number.isInteger(d?.pid) && d.exitPath) {
    Object.assign(rec, {
      pid: d.pid,
      logPath: d.logPath ?? null,
      exitPath: d.exitPath,
      result: null,
      untagged: false,
    });
    ctx.log(
      `dispatched the ${lane} candidate lane (pid ${d.pid}, attempt ${rec.attempts}); log ${d.logPath}`,
    );
    // The started build is on disk before any GitHub I/O: a failed or hung
    // body edit must not lose its pid, or the next tick dispatches it again.
    await ctx.save();
    await syncBodyBestEffort(state, ctx);
    return { recorded: true, started: true };
  }
  const why =
    [...(output?.failed ?? []), ...(output?.skipped ?? [])]
      .filter((x) => x?.id === lane)
      .map((x) => x.reason)
      .join("; ") || "the dispatcher reported nothing";
  Object.assign(rec, { pid: null, result: `did not start: ${why}` });
  if (rec.attempts >= ctx.knobs.laneMaxAttempts) {
    await block(state, train, ctx, {
      reason: `the ${lane} candidate lane did not start (${rec.attempts}×): ${why}`,
      platform: lane,
    });
    return { recorded: true, started: false, blocked: true };
  }
  ctx.log(`the ${lane} candidate lane did not start (attempt ${rec.attempts}): ${why}`);
  return { recorded: true, started: false };
}

// A rollout the train no longer raises, halts or retries: its version code
// left the production track.
function retireRollout(r, ctx, why, by = null) {
  if (r.supersededAt) return;
  Object.assign(r, {
    supersededAt: ctx.iso(),
    supersededBy: by,
    haltPending: false,
    stalled: false,
  });
  ctx.log(
    `the Google Play rollout of versionCode ${r.versionCode} is over: ${why}; the train no longer raises it`,
  );
}

// Track <train>'s promoted versionCode. A promote replaces the production
// track's releases (play_release.rb writes the new release alone and lists the
// unfinished ones it replaced as `superseded`), so every older rollout the
// train hasn't finished is over. A status read says what is still there
// instead (onTrack: the version codes on the track). status: the Play release
// status the lane saw. A halted release (halted in the Play Console, outside
// the train) is recorded halted, so the train never raises it; a completed one
// is complete whatever its fraction says.
function pushRollout(state, train, ctx, rollout, { onTrack = null, status = null } = {}) {
  const code = train.candidates.android.versionCode;
  state.rollouts = state.rollouts.filter((r) => Number(r.versionCode) !== Number(code));
  for (const r of state.rollouts) {
    if (r.completedAt || onTrack?.has(Number(r.versionCode))) continue;
    retireRollout(r, ctx, `versionCode ${code} replaced it on the production track`, code);
  }
  const halted = status === "halted";
  const full = Number(rollout) >= 1 || status === "completed";
  state.rollouts.push({
    versionCode: code,
    version: train.versions.mobile,
    rollout: status === "completed" ? 1 : Number(rollout),
    nextStepAt: halted || full ? null : ctx.iso(ctx.nowMs() + ctx.knobs.playStepH * HOUR),
    halted,
    haltedAt: halted ? ctx.iso() : null,
    completedAt: full ? ctx.iso() : null,
    startedAt: ctx.iso(),
    sha: train.cutSha,
    issue: train.issue,
    attempts: 0,
  });
}

async function storeFailure(state, train, ctx, platform, s, why) {
  s.attempts = (s.attempts ?? 0) + 1;
  s.lastError = why;
  if (s.attempts >= ctx.knobs.storeMaxAttempts) {
    return block(state, train, ctx, {
      reason: `the ${platform} store lane failed ${s.attempts} time(s): ${why}`,
      platform,
    });
  }
  ctx.log(
    `the ${platform} store lane failed (attempt ${s.attempts}/${ctx.knobs.storeMaxAttempts}): ${why}`,
  );
  return null;
}

async function recordTrainStoreLane(state, ctx, { op, platform, rc, result, logPath }) {
  const train = state.train;
  if (op === "texts") {
    // The store may be read before the approval, and again for a held platform.
    if (!train?.texts) return { recorded: false };
    recordTextsRead(train, ctx, {
      platform,
      rc,
      result,
      where: logPath ? `; log ${logPath}` : "",
      saved: state.savedTexts[platform],
    });
    return { recorded: true };
  }
  // A blocked train takes only the status reads of its App Review watch.
  const watched =
    train?.state === "blocked" && op === "status" && reviewWatchPlatform(train) === platform;
  if (!train || (train.state !== "releasing" && !watched) || !train.approval) {
    ctx.log(`no releasing train; ignoring the ${platform} ${op} result`);
    return { recorded: false };
  }
  const s = (train.stores[platform] ??= { attempts: 0 });
  const now = ctx.iso();
  const ok = rc === 0 && result != null;
  const why = rc === 0 ? "no DRAFTO_RESULT line" : `exit ${rc}`;
  const where = logPath ? `; log ${logPath}` : "";
  if (op === "promote" && Array.isArray(result?.textsRefused) && train.approvedTexts[platform]) {
    // The lane checked the texts before it submitted anything.
    holdRefused(train, platform, result.textsRefused);
    s.verify = false;
    ctx.log(`${platform}: not submitted, its texts were refused${where}`);
    queueHeldNotice(train, ctx, [platform]);
    await ctx.save();
    await postTextNotices(train, ctx);
    return { recorded: true };
  }
  if (platform === "android") {
    const code = train.candidates.android?.versionCode;
    if (op === "promote") {
      if (!ok || Number(result.versionCode) !== Number(code)) {
        s.verify = true;
        await storeFailure(
          state,
          train,
          ctx,
          platform,
          s,
          `${ok ? `promoted versionCode ${result.versionCode}, not ${code}` : why}${where}`,
        );
        return { recorded: true };
      }
      const rollout = Number(result.rollout ?? ctx.knobs.playSteps[0]);
      Object.assign(s, {
        promotedAt: now,
        rollout,
        attempts: 0,
        verify: false,
        status: result.status ?? null,
      });
      pushRollout(state, train, ctx, rollout, { status: result.status ?? null });
      ctx.log(`Google Play production: versionCode ${code} at ${Math.round(rollout * 100)}%`);
      if (Array.isArray(result.textsMismatch) && result.textsMismatch.length) {
        queueTextNotice(
          train,
          `texts-mismatch:${platform}`,
          textsMismatchComment(platform, result.textsMismatch.map(String)),
        );
        await ctx.save();
        await postTextNotices(train, ctx);
      }
      return { recorded: true };
    }
    if (op === "status") {
      if (!ok) {
        await storeFailure(state, train, ctx, platform, s, `status: ${why}${where}`);
        return { recorded: true };
      }
      const rel = playReleaseFor(result, code);
      if (rel) {
        const rollout = rel.userFraction ?? ctx.knobs.playSteps[0];
        Object.assign(s, {
          promotedAt: now,
          rollout,
          attempts: 0,
          verify: false,
          status: rel.status,
        });
        const onTrack = new Set(
          (Array.isArray(result.releases) ? result.releases : []).flatMap((x) =>
            (Array.isArray(x?.versionCodes) ? x.versionCodes : []).map(Number),
          ),
        );
        pushRollout(state, train, ctx, rollout, { onTrack, status: rel.status });
        ctx.log(
          `Google Play already has versionCode ${code} on production (${rel.status}); recorded it`,
        );
        if (rel.status === "halted") {
          ctx.log(
            `versionCode ${code} is halted on Google Play (outside the train); the train no longer raises it`,
          );
        }
      } else {
        s.verify = false;
        ctx.log(`versionCode ${code} is not on Google Play production; promoting it again`);
      }
      return { recorded: true };
    }
    throw new Error(`no train ${op} lane for android`);
  }
  const candidate = String(train.candidates[platform]?.build ?? "");
  if (op === "promote") {
    if (!ok || result.submitted !== true || String(result.build) !== candidate) {
      s.verify = true;
      // `submitted: "unverified"` (the store lanes, #948): deliver returned
      // cleanly but App Store Connect couldn't be read back. verify=true makes
      // the next step read the version's state before any second promote.
      const detail = ok
        ? result.submitted === "unverified"
          ? "the lane could not verify the submission; App Store Connect is checked next"
          : result.submitted !== true
            ? "the lane did not submit"
            : `submitted build ${result.build}, not ${candidate}`
        : why;
      await storeFailure(state, train, ctx, platform, s, `${detail}${where}`);
      return { recorded: true };
    }
    Object.assign(s, {
      submittedAt: now,
      state: "WAITING_FOR_REVIEW",
      lastPollAt: now,
      attempts: 0,
      verify: false,
      pendingPolls: 0,
    });
    ctx.log(`${platform}: submitted build ${candidate} for App Review (automatic, phased release)`);
    return { recorded: true };
  }
  if (op === "status") {
    s.lastPollAt = now;
    const watching = train.state === "blocked" && reviewWatchPlatform(train) === platform;
    if (!ok) {
      // A failed read while blocked is tried again at the next poll; it must
      // not count as a store failure, which would block the train again.
      if (watching) {
        ctx.log(`${platform}: could not read App Store Connect while blocked: ${why}${where}`);
        return { recorded: true };
      }
      await storeFailure(state, train, ctx, platform, s, `status: ${why}${where}`);
      return { recorded: true };
    }
    if (watching && !(await resumeFromReviewBlock(train, ctx, platform, s, result, candidate))) {
      return { recorded: true };
    }
    if (train.state === "blocked") return { recorded: true };
    const cls = appleStateClass(result.appStoreState);
    if (result.build != null && String(result.build) !== candidate && cls !== "unsubmitted") {
      await block(state, train, ctx, {
        reason: `App Store Connect version ${train.versions[platform === "ios" ? "mobile" : "desktop"]} (${platform}) carries build ${result.build}, not the candidate ${candidate} (${result.appStoreState})`,
        platform,
      });
      return { recorded: true };
    }
    s.state = result.appStoreState ?? null;
    s.phasedRelease = result.phasedRelease ?? null;
    // Attempts reset only on progress: a version that is still unsubmitted
    // after a failed promote must not reset the promote's count, or a promote
    // that always fails would retry for ever.
    if (cls !== "unsubmitted") s.attempts = 0;
    if (cls === "released") {
      s.submittedAt ??= now;
      s.releasedAt = now;
      s.verify = false;
      ctx.log(`${platform}: on sale (${result.appStoreState})`);
    } else if (cls === "rejected") {
      // A rejection of the candidate is proof it was submitted, even when the
      // promote's receipt never said so.
      s.submittedAt ??= now;
      s.verify = false;
      await block(state, train, ctx, {
        reason: `App Review: ${platform} is ${result.appStoreState}`,
        platform,
        cause: "app-review",
      });
    } else if (cls === "pending-developer") {
      s.submittedAt ??= now;
      s.verify = false;
      s.pendingPolls = (s.pendingPolls ?? 0) + 1;
      if (s.pendingPolls > 2) {
        await commentOnce(
          train,
          ctx,
          `pending-release:${platform}`,
          pendingDeveloperReleaseComment(platform),
        );
      }
    } else if (cls === "in-flight") {
      if (!s.submittedAt)
        ctx.log(`${platform}: already submitted (${result.appStoreState}); recorded it`);
      s.submittedAt ??= now;
      s.verify = false;
    } else {
      // Not submitted: after a failed promote, promote again; a version we
      // thought submitted that is back in preparation counts as a failure.
      if (s.submittedAt && !s.verify) {
        s.submittedAt = null;
        await storeFailure(
          state,
          train,
          ctx,
          platform,
          s,
          `App Store Connect shows ${result.appStoreState ?? "no version"} after the submission`,
        );
      } else {
        ctx.log(
          `${platform}: not submitted yet (${result.appStoreState ?? "no version"}); promoting`,
        );
      }
      s.verify = false;
    }
    return { recorded: true };
  }
  throw new Error(`no train ${op} lane for ${platform}`);
}

export async function recordStoreLane(
  state,
  ctx,
  { op, platform, rc, logText = "", logPath = null, id = null },
) {
  const result = parseDraftoResult(logText);
  const ok = rc === 0 && result != null;
  const key = id ?? `train:${state.train?.issue ?? "?"}:${platform}:${op}`;
  const where = logPath ? ` (log ${logPath})` : "";
  if (key.startsWith("halt:")) {
    const code = Number(key.slice(5));
    const r = state.rollouts.find((x) => Number(x.versionCode) === code);
    if (!r) return { recorded: false };
    if (ok) {
      Object.assign(r, {
        haltPending: false,
        halted: true,
        haltedAt: ctx.iso(),
        haltAttempts: 0,
        haltFailed: false,
      });
      ctx.log(`halted the Google Play rollout of versionCode ${code}`);
      return { recorded: true };
    }
    // Play's refusal for a code that no user can get any more is final.
    const refusal = playRefusal(logText, code);
    if (refusal === "not-on-track" || refusal === "draft") {
      Object.assign(r, { haltPending: false, haltAttempts: 0 });
      ctx.log(
        `versionCode ${code} is ${refusal === "draft" ? "only a draft" : "not"} on the Google Play production track: there is nothing to halt${where}`,
      );
      if (refusal === "not-on-track")
        retireRollout(r, ctx, "it is no longer on the production track");
      return { recorded: true };
    }
    // A halt that keeps failing must not take every tick's one root step for
    // ever: after the cap it stops (the rollout stays held back) and the
    // operator is told to halt it in the Play Console. `retry` re-arms it.
    r.haltAttempts = (r.haltAttempts ?? 0) + 1;
    if (r.haltAttempts < ctx.knobs.storeMaxAttempts) {
      ctx.log(
        `ERROR: halting the Google Play rollout of versionCode ${code} failed (exit ${rc}, attempt ${r.haltAttempts}/${ctx.knobs.storeMaxAttempts})${where}; retrying`,
      );
      return { recorded: true };
    }
    r.haltPending = false;
    r.haltFailed = true;
    r.haltRounds = (r.haltRounds ?? 0) + 1;
    ctx.log(
      `ERROR: gave up halting the Google Play rollout of versionCode ${code} after ${r.haltAttempts} failures${where}; halt it in the Play Console (\`${CLI} retry\` tries again)`,
    );
    // The given-up halt is on disk before any GitHub I/O: a failed post must
    // not leave haltPending set, or every tick dispatches the halt again.
    await ctx.save();
    await postRolloutNotice(ctx, r, haltFailedNotice(r));
    return { recorded: true };
  }
  if (key.startsWith("op:")) {
    const opId = key.slice(3);
    const queued = state.ops.find((o) => String(o.id) === opId);
    if (!queued) return { recorded: false };
    if (ok) {
      state.ops = state.ops.filter((o) => o !== queued);
      ctx.log(
        `${queued.platform} phased release: ${queued.action} done (version ${queued.version})`,
      );
      // The train stops polling a store once it is on sale, so the body's
      // phased-release state would otherwise stay what it was at release.
      const t = state.train;
      const s = t?.stores?.[queued.platform];
      const app = queued.platform === "ios" ? "mobile" : "desktop";
      if (s?.releasedAt && t.versions?.[app] === queued.version) {
        const paused = queued.action === "pause";
        // Apple resumes from the day it paused, so a paused release no longer
        // finishes on the 7-day schedule (wasPaused drops the date).
        s.phasedRelease = {
          ...(s.phasedRelease ?? {}),
          state: paused ? "PAUSED" : "ACTIVE",
          ...(paused ? { wasPaused: true } : {}),
        };
        // run-ops never reaches trainStep's body sync, and a hold stops it.
        await ctx.save();
        await syncBodyBestEffort(state, ctx);
      }
    } else {
      queued.attempts = (queued.attempts ?? 0) + 1;
      if (queued.attempts >= ctx.knobs.storeMaxAttempts) {
        state.ops = state.ops.filter((o) => o !== queued);
        ctx.log(
          `ERROR: gave up on the ${queued.platform} phased-release ${queued.action} after ${queued.attempts} failures${where}; do it in App Store Connect`,
        );
      } else {
        ctx.log(
          `the ${queued.platform} phased-release ${queued.action} failed (exit ${rc})${where}; retrying`,
        );
      }
    }
    return { recorded: true };
  }
  if (key.startsWith("rollout:")) {
    const [, codeRaw, wantRaw] = key.split(":");
    const r = state.rollouts.find((x) => Number(x.versionCode) === Number(codeRaw));
    if (!r) return { recorded: false };
    if (ok && Number(result.versionCode ?? codeRaw) === Number(codeRaw)) {
      const rollout = Number(result.rollout ?? wantRaw);
      Object.assign(r, {
        rollout,
        attempts: 0,
        nextStepAt: ctx.iso(ctx.nowMs() + ctx.knobs.playStepH * HOUR),
        lastStepAt: ctx.iso(),
      });
      if (rollout >= 1 || result.status === "completed") r.completedAt = ctx.iso();
      ctx.log(`Google Play rollout of versionCode ${codeRaw}: ${Math.round(rollout * 100)}%`);
      return { recorded: true };
    }
    // Refusals that end the rollout for the train: retrying them can't succeed,
    // and a "stuck" alert would send the operator after a release that is gone.
    const refusal = playRefusal(logText, codeRaw);
    if (refusal === "not-on-track") {
      retireRollout(r, ctx, `it is no longer on the production track${where}`);
      return { recorded: true };
    }
    if (refusal === "halted") {
      Object.assign(r, { halted: true, haltedAt: r.haltedAt ?? ctx.iso() });
      ctx.log(
        `versionCode ${codeRaw} is halted on Google Play (outside the train); the train no longer raises it${where}`,
      );
      return { recorded: true };
    }
    if (refusal === "completed") {
      Object.assign(r, { rollout: 1, completedAt: ctx.iso() });
      ctx.log(`versionCode ${codeRaw} is already rolled out to everyone on Google Play${where}`);
      return { recorded: true };
    }
    r.attempts = (r.attempts ?? 0) + 1;
    r.nextStepAt = ctx.iso(ctx.nowMs() + ROLLOUT_RETRY_MS);
    if (r.attempts < ctx.knobs.storeMaxAttempts) {
      ctx.log(
        `raising the Google Play rollout of versionCode ${codeRaw} failed (exit ${rc})${where}; retrying in 30 min`,
      );
      return { recorded: true };
    }
    r.stalled = true;
    ctx.log(
      `ERROR: the Google Play rollout of versionCode ${codeRaw} stalled after ${r.attempts} failed steps${where}`,
    );
    // The stall is on disk before any GitHub I/O: a failed post must not lose
    // it, or the next due step raises the rollout again.
    await ctx.save();
    await postRolloutNotice(ctx, r, rolloutStalledNotice(r));
    return { recorded: true };
  }
  if (key.startsWith("train:")) {
    const [, issueRaw, idPlatform, idOp] = key.split(":");
    if ((idPlatform && idPlatform !== platform) || (idOp && idOp !== op)) {
      throw new Error(`--id ${key} does not match --platform ${platform} --op ${op}`);
    }
    if (!state.train || String(state.train.issue) !== issueRaw) {
      ctx.log(
        `the ${platform} ${op} result is for train #${issueRaw}, which is not open; ignoring it`,
      );
      return { recorded: false };
    }
    const r = await recordTrainStoreLane(state, ctx, { op, platform, rc, result, logPath });
    // The store result is on disk before any GitHub I/O: a failed or hung body
    // edit must not lose a submission, or the next tick submits it again.
    await ctx.save();
    if (state.train?.reviewResume) await finishReviewResume(state.train, ctx);
    if (state.train) await syncBodyBestEffort(state, ctx);
    return r;
  }
  throw new Error(`unknown store-lane id: ${key}`);
}

// The "What's New" drafting call's output (a draft-texts action).
export async function recordDraft(state, ctx, { key, rc, output = "" }) {
  const train = state.train;
  const { recorded, changed = [] } = recordDraftOutput(train, ctx, { key, rc, output });
  if (!recorded) {
    ctx.log(`no train waits for the draft ${key}; ignoring it`);
    return { recorded: false };
  }
  if (changed.length) queueTextNotice(train, `redrafted:${key}`, redraftedComment(changed));
  await ctx.save();
  await postTextNotices(train, ctx);
  return { recorded: true };
}

// ── Operator commands ───────────────────────────────────────────────────────

const NUM = /^[1-9]\d{0,9}$/;

export async function bootstrap(state, ctx, opts) {
  if (state.train)
    throw new Error(`release train #${state.train.issue} is open; run reset-train first`);
  const { repo, vercel } = ctx.deps;
  const need = (name) => {
    const v = opts[name];
    if (v == null || v === "")
      throw new Error(
        `bootstrap requires --${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
      );
    return String(v);
  };
  // After a partial release the two mobile stores can be on different
  // versions: --ios-version / --android-version name each store's, and
  // --mobile-version is the default for both.
  const given = (v) => (v == null || v === "" ? null : String(v));
  const iosVersion = given(opts.iosVersion) ?? given(opts.mobileVersion);
  const androidVersion = given(opts.androidVersion) ?? given(opts.mobileVersion);
  if (!iosVersion || !androidVersion) {
    throw new Error("bootstrap requires --mobile-version (or --ios-version and --android-version)");
  }
  const desktopVersion = need("desktopVersion");
  parseSemver(iosVersion);
  parseSemver(androidVersion);
  parseSemver(desktopVersion);
  // The higher of the two counts as released, so the next train's version
  // goes past both stores.
  const mobileVersion =
    compareSemver(iosVersion, androidVersion) >= 0 ? iosVersion : androidVersion;
  const iosBuild = need("iosBuild");
  const androidVersionCode = need("androidVersionCode");
  const macosBuild = need("macosBuild");
  for (const [k, v] of Object.entries({ iosBuild, androidVersionCode, macosBuild })) {
    if (!NUM.test(v)) throw new Error(`--${k} must be a build number, got ${v}`);
  }
  await repo.fetchMain();
  await repo.fetchTags();
  let webSha = opts.webSha ?? null;
  let deploymentId = null;
  if (opts.webFromVercel) {
    if (webSha) throw new Error("pass --web-sha or --web-from-vercel, not both");
    // The deployment that still serves drafto.eu: during a pending promote
    // Vercel already names the target, which isn't live yet.
    const cur = await vercel.currentProduction();
    webSha = cur.sha;
    deploymentId = cur.deploymentId ?? null;
    if (!webSha) throw new Error("Vercel reports no production commit");
  }
  if (!webSha) throw new Error("bootstrap requires --web-sha <sha> or --web-from-vercel");
  const web = await repo.revParse(webSha);
  if (!web) throw new Error(`unknown commit ${webSha}; fetch it first`);
  const tags = {
    ios: `mobile@${iosVersion}+ios.${iosBuild}`,
    android: `mobile@${androidVersion}+android.${androidVersionCode}`,
    macos: `desktop@${desktopVersion}+${macosBuild}`,
  };
  const shas = {};
  for (const [k, t] of Object.entries(tags)) {
    shas[k] = await repo.tagCommit(t);
    if (!shas[k]) throw new Error(`no tag ${t}; check the version and build`);
  }
  // A mobile commit is released only once both stores have it, so the mobile
  // baseline is the older of the two builds' commits: everything after it is
  // unreleased on at least one store, and a train ships it to both (an Android
  // rebuild of commits Android already has is harmless; a fix iOS never got
  // left out of every train is not). Builds on diverged commits share their
  // merge base.
  let mobileSha;
  if (shas.ios === shas.android || (await repo.isAncestor(shas.ios, shas.android))) {
    mobileSha = shas.ios;
  } else if (await repo.isAncestor(shas.android, shas.ios)) {
    mobileSha = shas.android;
  } else {
    mobileSha = await repo.mergeBase(shas.ios, shas.android);
    if (!mobileSha) {
      throw new Error(
        `the iOS tag ${tags.ios} (${sha12(shas.ios)}) and the Android tag ${tags.android} (${sha12(shas.android)}) share no history; bootstrap from builds on main`,
      );
    }
    ctx.log(
      `WARNING: the iOS tag ${tags.ios} (${sha12(shas.ios)}) and the Android tag ${tags.android} (${sha12(shas.android)}) are on diverged commits; the mobile baseline is their merge base ${sha12(mobileSha)}`,
    );
  }
  const at = ctx.iso();
  state.lastProd = {
    ...state.lastProd,
    web: { sha: web, deploymentId, at },
    mobile: {
      version: mobileVersion,
      iosVersion,
      androidVersion,
      sha: mobileSha,
      iosBuild: Number(iosBuild),
      androidVersionCode: Number(androidVersionCode),
      at,
    },
    desktop: { version: desktopVersion, sha: shas.macos, macosBuild: Number(macosBuild), at },
  };
  state.bootstrapped = true;
  return { bootstrapped: true, lastProd: state.lastProd, tags };
}

const COLUMN_FOR_STATE = Object.freeze({
  collecting: COLUMN.onBeta,
  bumping: COLUMN.onBeta,
  building: COLUMN.onBeta,
  ready: COLUMN.onBeta,
  releasing: COLUMN.releasing,
});

export async function retryTrain(state, ctx) {
  const did = [];
  const train = state.train;
  if (train?.state === "blocked") {
    const to =
      train.blockedFrom && train.blockedFrom !== "blocked" ? train.blockedFrom : "collecting";
    const only = train.blockedPlatform;
    const affected = !only
      ? ["mobile", "desktop", "ios", "android", "macos", "web"]
      : only === "mobile"
        ? ["mobile", "ios", "android"]
        : only === "desktop"
          ? ["desktop", "macos"]
          : [only];
    for (const lane of APPS) {
      const rec = train.lanes[lane];
      if (!rec || !affected.includes(lane)) continue;
      rec.attempts = 0;
      if (rec.result && !laneHasCandidates(train, lane)) rec.result = "retry";
    }
    for (const p of ["ios", "android", "macos", "web"]) {
      if (train.stores[p] && affected.includes(p)) train.stores[p].attempts = 0;
    }
    if (train.bump) train.bump.mergeAttempts = 0;
    // A web deployment that never showed up gets a fresh wait.
    if (to === "building" && train.platforms.web && !train.candidates.web) train.cutAt = ctx.iso();
    train.state = to;
    train.blockedFrom = null;
    train.blockedReason = null;
    train.blockedPlatform = null;
    train.blockedCause = null;
    did.push(`release train #${train.issue} → ${to}`);
    await moveIssue(train, ctx, COLUMN_FOR_STATE[to] ?? COLUMN.onBeta);
    await syncBody(state, ctx);
  }
  for (const r of state.rollouts) {
    if (r.supersededAt) continue;
    if (r.haltFailed) {
      Object.assign(r, { haltFailed: false, haltPending: true, haltAttempts: 0 });
      did.push(
        `the halt of the Google Play rollout of versionCode ${r.versionCode} is tried again`,
      );
    }
    if (!r.stalled) continue;
    Object.assign(r, { stalled: false, attempts: 0, nextStepAt: ctx.iso() });
    did.push(`Google Play rollout of versionCode ${r.versionCode} resumes`);
  }
  if (!did.length) {
    did.push("nothing to retry: no blocked train, no stalled rollout and no failed halt");
  }
  return { retried: did };
}

// Forgets the open train. Its cards in Releasing go back to On Beta first,
// where the next train collects them. Every card of the train is checked on
// the board, not just the ones train.cardColumns records: a move whose record
// wasn't saved counts too. A card a person moved elsewhere stays there. With
// no ctx (no board), or when a move fails, `next` says which to drag by hand.
export async function resetTrain(state, ctx = null) {
  const t = state.train;
  if (!t) return { reset: false, next: ["no release train is open"] };
  const recorded = Object.entries(t.cardColumns ?? {})
    .filter(([, col]) => col === COLUMN.releasing)
    .map(([n]) => Number(n));
  const stuck = [];
  const back = [];
  const staleLabel = [];
  if (!ctx) stuck.push(...recorded);
  else {
    const cards = [...new Set([...(t.cards ?? []), ...recorded])].sort((a, b) => a - b);
    for (const n of cards) {
      try {
        const item = await ctx.deps.board.itemFor(n);
        if (!item?.itemId || item.status !== COLUMN.releasing) continue;
        await ctx.deps.board.setStatus(item.itemId, COLUMN.onBeta);
        back.push(n);
        const labels = (await ctx.deps.github.issue(n))?.labels ?? [];
        await syncStatusLabel(ctx, n, COLUMN.onBeta, labels);
      } catch {
        if (back.includes(n)) staleLabel.push(n);
        else stuck.push(n);
      }
    }
  }
  state.train = null;
  return {
    reset: true,
    issue: t.issue,
    was: t.state,
    cardsBack: back,
    next: [
      `Release issue #${t.issue} is left open: the next tick adopts it as a new train (collecting). Close it to start over with a fresh issue.`,
      "Candidate lanes still running keep running; store steps already taken are not undone.",
      t.approval
        ? "The train was approved: check App Store Connect, the Play Console and drafto.eu for what already went out."
        : "Nothing was released.",
      ...(stuck.length
        ? [
            `Drag #${stuck.join(", #")} from Releasing back to On Beta: the next train collects cards from On Beta only.`,
          ]
        : []),
      ...(staleLabel.length
        ? [
            `Give #${staleLabel.join(", #")} the status:on-beta label in place of status:releasing: the label swap failed.`,
          ]
        : []),
    ],
  };
}

export function haltAndroid(state, ctx, versionCode) {
  if (!NUM.test(String(versionCode ?? "")))
    throw new Error("halt-android requires --version-code <N>");
  const r = state.rollouts.find((x) => Number(x.versionCode) === Number(versionCode));
  if (!r) {
    throw new Error(
      `no tracked Google Play rollout of versionCode ${versionCode}; halt it in the Play Console`,
    );
  }
  if (r.supersededAt) {
    throw new Error(
      `versionCode ${versionCode} is no longer on the Google Play production track${r.supersededBy ? ` (versionCode ${r.supersededBy} replaced it)` : ""}, so there is nothing to halt${r.supersededBy ? `; to stop the release users get now, halt ${r.supersededBy}` : ""}`,
    );
  }
  Object.assign(r, {
    halted: true,
    haltPending: true,
    haltFailed: false,
    haltAttempts: 0,
    haltRequestedAt: ctx.iso(),
  });
  return {
    versionCode: Number(versionCode),
    haltPending: true,
    ...opOutlook(state, ctx, `\`pnpm release:halt:android version_code:${versionCode}\``),
  };
}

// When a queued operator op runs: `next`, plus `warnings` when no tick will
// run it (the train off in the loop, or a dry run). run-ops runs it either way.
function opOutlook(state, ctx, what) {
  const now = `run it now with \`${RUN_OPS}\` in the factory checkout`;
  const warnings = [];
  if (!state.enabled) {
    warnings.push(
      `the release train is off (the loop's FACTORY_TRAIN is not 1), so no tick runs it: ${now}`,
    );
  }
  if (ctx.dryRun || state.train?.dryRun) {
    warnings.push(
      `FACTORY_TRAIN_DRY_RUN is on, and a dry-run tick never runs a store lane: ${now}, with FACTORY_TRAIN_DRY_RUN unset`,
    );
  }
  return {
    next: warnings.length
      ? `no tick will run ${what}: ${now}`
      : `the next release-train tick runs ${what}; to ${now} (it runs only the queued halts and phased-release ops)`,
    ...(warnings.length ? { warnings } : {}),
  };
}

export function queueApplePhased(state, ctx, { platform, action, version = null }) {
  if (platform !== "ios" && platform !== "macos")
    throw new Error("--platform must be ios or macos");
  if (action !== "pause" && action !== "resume")
    throw new Error(`unknown phased-release action ${action}`);
  const app = platform === "ios" ? "mobile" : "desktop";
  const train = state.train;
  const lastVersion =
    platform === "ios"
      ? (state.lastProd.mobile.iosVersion ?? state.lastProd.mobile.version)
      : state.lastProd[app].version;
  const v = version ?? (train?.approval && train.versions[app]) ?? lastVersion;
  if (!v) throw new Error(`no ${platform} version known; pass --version x.y.z`);
  const sha = train?.approval && train.versions[app] === v ? train.cutSha : state.lastProd[app].sha;
  if (!SHA40.test(String(sha ?? "")))
    throw new Error(`no released ${app} commit known to run the lane at`);
  storeLaneSpec("phased", platform, { action, version: v });
  const id = String((state.ops.reduce((m, o) => Math.max(m, Number(o.id) || 0), 0) || 0) + 1);
  state.ops.push({ id, op: "phased", platform, action, version: v, sha, requestedAt: ctx.iso() });
  return {
    queued: { id, platform, action, version: v },
    ...opOutlook(state, ctx, `the ${platform} phased-release ${action}`),
  };
}

export async function promoteWebNow(state, ctx) {
  const train = state.train;
  if (!train?.approval) {
    throw new Error(
      "promote-web needs an approved release train (drag its Release issue to Approved)",
    );
  }
  // A dry run's approval was a rehearsal (endSimulation): a real promote never
  // acts on it, even once FACTORY_TRAIN_DRY_RUN is unset and before a real tick
  // has ended the simulation. A dry-run promote-web still only checks.
  if (train.simulated && !ctx.dryRun) {
    throw new Error(
      `release train #${train.issue} was approved in a dry run; that approval was a rehearsal and its candidates are not releasable. The next real tick re-cuts it (or run \`${CLI} next\` with FACTORY_TRAIN_DRY_RUN unset); drag the issue to Approved again once the new candidates are posted, then promote-web`,
    );
  }
  if (train.approval.sha !== train.cutSha) {
    throw new Error(
      `release train #${train.issue}'s approval is for ${sha12(train.approval.sha)}, not its cut ${sha12(train.cutSha)}; drag the issue to Approved again once the candidates of the cut are posted`,
    );
  }
  if (!train.platforms.web || !train.candidates.web?.deploymentId) {
    throw new Error(`release train #${train.issue} has no web candidate`);
  }
  if (train.stores.web?.promotedAt)
    return { promoted: false, already: true, at: train.stores.web.promotedAt };
  const before = train.state;
  const r = await promoteWeb(state, train, ctx, { override: true });
  if (ctx.dryRun) return { promoted: false, dryRun: true, log: ctx.logs };
  if (!train.stores.web?.promotedAt) {
    // The CLI saves only after a normal return, so keep this attempt's count
    // and error on disk, or manual retries never reach storeMaxAttempts.
    await ctx.save();
    throw new Error(
      `the Vercel promote failed: ${train.stores.web?.lastError ?? "see the log"}${train.state !== before ? " (the train is blocked)" : ""}`,
    );
  }
  await syncBody(state, ctx);
  return {
    promoted: Boolean(r),
    deploymentId: train.candidates.web.deploymentId,
    at: train.stores.web.promotedAt,
  };
}

// Hand drafto.eu back to Vercel's auto-assignment, the step that ends the
// train's hold on web (runbook "Turning the train off"): auto-assignment on,
// main's newest production deployment promoted and confirmed live, the project
// read back, and only then webStaged cleared. Until then the support pipeline
// never says "live on drafto.eu now" (github-sync.mjs getReleaseTrainStatus),
// even once the loop writes enabled: false. Run it with the factory paused and
// no tick running: while the train is still on, every `next` starts with the
// drift check, which turns auto-assignment off again and sets webStaged back.
// A paused factory starts no tick, and a running tick stops before its next
// `next` (release-train.sh), but a tick already in flight can still be inside
// one when the pause lands, so this refuses while the runner's lock names a
// live process, and while the train is on with the factory not paused.
export async function unstageWeb(state, ctx) {
  const { vercel, repo, runner } = ctx.deps;
  if (!ctx.dryRun) {
    const pid = runner?.livePid ? runner.livePid() : null;
    if (pid) {
      throw new Error(
        `a release-train tick is running (pid ${pid}); wait for it to exit and run unstage-web again`,
      );
    }
    if (state.enabled && runner?.factoryPaused && !(await runner.factoryPaused())) {
      throw new Error(
        "the train is still on (enabled: true) and the factory isn't paused, so the next tick's drift check would turn auto-assignment off again: run `node scripts/lib/state-cli.mjs factory:pause` first",
      );
    }
  }
  await repo.fetchMain();
  const head = await requireHead(ctx);
  let dep = await vercel.findProductionDeploymentForSha(head);
  // Vercel can skip a head that leaves apps/web alone (the post-release version
  // bump): then the newest READY deployment of an ancestor with the same web
  // files is what main serves, as for a train's cut.
  if (!dep?.id || dep.state === "CANCELED") {
    dep = (await webEquivalentAncestorDeployment(head, ctx)) ?? dep;
  }
  if (!dep?.id) {
    throw new Error(
      `main's head ${sha12(head)} has no Vercel production deployment yet, and no READY deployment of an ancestor with the same web files; run unstage-web again once it is built`,
    );
  }
  if (dep.state && dep.state !== "READY") {
    throw new Error(
      `main's production deployment ${dep.id} is ${dep.state}, not READY; run unstage-web again once it is`,
    );
  }
  const warnings = [];
  if (state.enabled) {
    warnings.push(
      "the train is still on (enabled: true): keep the factory paused until FACTORY_TRAIN=0 is loaded, or its drift check turns auto-assignment off again",
    );
  }
  if (state.train?.approval) {
    warnings.push(
      `release train #${state.train.issue} is approved and not finished: promoting main's head ships whatever merged since its cut`,
    );
  }
  const servedSha = dep.viaSha ?? head;
  const via = dep.viaSha ? `, from ancestor ${sha12(dep.viaSha)}, same web files` : "";
  if (ctx.dryRun) {
    return {
      dryRun: true,
      would: `turn Vercel auto-assignment on, promote ${dep.id} (main ${sha12(head)}${via}) and clear webStaged`,
      ...(warnings.length ? { warnings } : {}),
    };
  }
  await vercel.setAutoAssign(true);
  let current = null;
  try {
    current = await vercel.currentProductionSha();
  } catch (err) {
    ctx.log(`WARNING: could not read what drafto.eu serves: ${err.message}`);
  }
  if (current !== servedSha) {
    const r = await vercel.promote(dep.id);
    if (!r?.ok) {
      throw new Error(
        `auto-assignment is on, but the promote of ${dep.id} (main ${sha12(head)}) was not confirmed: ${r?.error ?? `HTTP ${r?.status}`}; webStaged stays set, so run unstage-web again`,
      );
    }
  }
  const project = await vercel.getProject();
  if (project?.autoAssignCustomDomains !== true) {
    throw new Error(
      "Vercel still reports auto-assignment off; webStaged stays set. Turn it on in the project's settings and run unstage-web again",
    );
  }
  state.webStaged = false;
  ctx.log(
    `drafto.eu serves main ${sha12(head)}${via} again, with auto-assignment on; cleared webStaged`,
  );
  return {
    webStaged: false,
    autoAssignCustomDomains: true,
    deploymentId: dep.id,
    sha: head,
    ...(dep.viaSha ? { viaSha: dep.viaSha } : {}),
    promoted: current !== servedSha,
    ...(warnings.length ? { warnings } : {}),
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const BARE_FLAGS = ["--web-from-vercel", "--dry-run"];

function statePathFrom(flags, env) {
  return flags["state-file"] ?? env.DRAFTO_RELEASE_TRAIN_STATE_FILE ?? DEFAULT_TRAIN_STATE_PATH;
}

function flag01(v, name) {
  if (v === undefined) return undefined;
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  throw new Error(`--${name} must be 0 or 1`);
}

// Runs one subcommand → the JSON to print. `deps` defaults to the real I/O.
export async function main(argv, { env = process.env, deps } = {}) {
  const [sub, ...raw] = argv;
  const bare = new Set(raw.filter((a) => BARE_FLAGS.includes(a)));
  const { flags, positional } = parseFlags(raw.filter((a) => !BARE_FLAGS.includes(a)));
  if (positional.length) throw new Error(`unexpected argument: ${positional[0]}`);
  // Pure: no state file, no lock, no I/O but the file list.
  if (sub === "card-scope") {
    const src = flags["files-file"];
    if (!src) throw new Error("card-scope requires --files-file <path|->");
    return cardScope(readFileSync(src === "-" ? 0 : src, "utf8"));
  }
  const file = statePathFrom(flags, env);
  const io = deps ?? createDefaultDeps({ env });
  const knobs = parseKnobs(env, {
    enabled: flag01(flags.enabled, "enabled"),
    ...(bare.has("--dry-run") ? { dryRun: true } : {}),
  });
  const locked = (fn) =>
    withTrainLock(
      async () => {
        const state = await loadTrainState(file);
        const ctx = createContext({
          deps: io,
          knobs,
          noRoot: flag01(flags["no-root"], "no-root") ?? false,
          opsOnly: flag01(flags["ops-only"], "ops-only") ?? false,
          skipRoots: parseSkipRoots(flags["skip-roots"]),
          save: () => saveTrainState(state, file),
          logDir: flags["log-dir"] ?? DEFAULT_LOG_DIR,
        });
        const out = await fn(state, ctx);
        await saveTrainState(state, file);
        return out;
      },
      { file },
    );
  switch (sub) {
    case "next":
      return locked(async (state, ctx) => ({ action: await runNext(state, ctx), log: ctx.logs }));
    case "status": {
      const state = await loadTrainState(file);
      return { file, ...state };
    }
    case "set-enabled": {
      const value = flag01(flags.value, "value");
      if (value === undefined) throw new Error("set-enabled requires --value 0|1");
      return locked(async (state) => {
        state.enabled = value;
        return { enabled: value };
      });
    }
    case "bootstrap":
      return locked((state, ctx) =>
        bootstrap(state, ctx, {
          webSha: flags["web-sha"],
          webFromVercel: bare.has("--web-from-vercel"),
          mobileVersion: flags["mobile-version"],
          iosVersion: flags["ios-version"],
          androidVersion: flags["android-version"],
          iosBuild: flags["ios-build"],
          androidVersionCode: flags["android-version-code"],
          desktopVersion: flags["desktop-version"],
          macosBuild: flags["macos-build"],
        }),
      );
    case "record-dispatch": {
      if (!flags.lane) throw new Error("record-dispatch requires --lane mobile|desktop");
      if (flags.json === undefined)
        throw new Error("record-dispatch requires --json '<dispatch output>'");
      let output;
      try {
        output = JSON.parse(flags.json || "{}");
      } catch {
        output = {};
      }
      return locked(async (state, ctx) => ({
        ...(await recordDispatch(state, ctx, { lane: flags.lane, output, sha: flags.sha ?? null })),
        log: ctx.logs,
      }));
    }
    case "record-store-lane": {
      for (const f of ["op", "platform", "rc"]) {
        if (flags[f] === undefined) throw new Error(`record-store-lane requires --${f}`);
      }
      if (!/^-?\d+$/.test(String(flags.rc)))
        throw new Error(`--rc must be an exit code, got ${flags.rc}`);
      let logText = "";
      if (flags.log) {
        try {
          logText = io.proc.readTail(flags.log);
        } catch {
          logText = "";
        }
      }
      return locked(async (state, ctx) => ({
        ...(await recordStoreLane(state, ctx, {
          op: flags.op,
          platform: flags.platform,
          rc: Number(flags.rc),
          logText,
          logPath: flags.log ?? null,
          id: flags.id ?? null,
        })),
        log: ctx.logs,
      }));
    }
    case "record-draft": {
      for (const f of ["key", "rc", "file"]) {
        if (flags[f] === undefined) throw new Error(`record-draft requires --${f}`);
      }
      if (!/^\d+$/.test(String(flags.rc)))
        throw new Error(`--rc must be an exit code, got ${flags.rc}`);
      const output = io.proc.readTail(flags.file);
      return locked(async (state, ctx) => ({
        ...(await recordDraft(state, ctx, { key: flags.key, rc: Number(flags.rc), output })),
        log: ctx.logs,
      }));
    }
    case "retry":
      return locked((state, ctx) => retryTrain(state, ctx));
    case "reset-train":
      return locked((state, ctx) => resetTrain(state, ctx));
    case "halt-android":
      return locked(async (state, ctx) => haltAndroid(state, ctx, flags["version-code"]));
    case "pause-apple":
    case "resume-apple":
      return locked(async (state, ctx) =>
        queueApplePhased(state, ctx, {
          platform: flags.platform,
          action: sub === "pause-apple" ? "pause" : "resume",
          version: flags.version ?? null,
        }),
      );
    case "promote-web":
      return locked((state, ctx) => promoteWebNow(state, ctx));
    case "unstage-web":
      return locked((state, ctx) => unstageWeb(state, ctx));
    case undefined:
    case "--help":
    case "-h":
      return {
        usage:
          "release-train.mjs <next|status|set-enabled|bootstrap|record-dispatch|record-store-lane|record-draft|retry|reset-train|halt-android|pause-apple|resume-apple|promote-web|unstage-web|card-scope> [flags]; see the header of scripts/lib/release-train.mjs",
      };
    default:
      throw new Error(`Unknown subcommand: ${sub}`);
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (out) => {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    },
    (err) => {
      process.stderr.write(`${JSON.stringify({ error: vercelRelease.redact(err.message) })}\n`);
      process.exit(1);
    },
  );
}
