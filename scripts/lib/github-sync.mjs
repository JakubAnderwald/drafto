#!/usr/bin/env node
// Wrappers around the gh CLI for the support agent's GitHub-side flows.
//
// The agent already relies on the gh CLI on the Mac mini (Stage 2 nightly
// auto-implementation, the failure-issue path in support-agent.sh). Reusing
// it here keeps the auth model identical: no new tokens, no new env vars.
//
// Subcommands (called from scripts/support-agent.sh during --comment-sync
// and --state-sync):
//   list-support-issues [--state <open|closed|all>] [--limit <n>]
//        Returns the support-labelled issues, with body + createdAt + labels
//        + state + stateReason (Phase G state-sync needs the latter two).
//
//   list-new-comments <issue-number> --since <iso> [--bot-user <login>]
//        Returns issue comments newer than --since AND not authored by
//        --bot-user. Defaults bot-user to JakubAnderwald (the human auth on
//        the Mac mini — anything *we* post via gh appears as that login,
//        whether by Stage 2's auto-impl Claude session or by manual reply,
//        so we filter all of it out of the customer-facing forward).
//
//   find-linked-thread <issue-number>
//        Reads the issue body and returns the `zoho-thread-id` field from the
//        agent's footer. Empty string if no footer or no field. Operator /
//        debugging aid; the sync modes use `issue-route` instead.
//
//   issue-route <issue-number> [--state-file <path>] [--body-file <path|->]
//        Returns `{threadId, messageId, subject, to, routable}` — where a
//        progress / lifecycle email for the issue should go. Used by both
//        --comment-sync and --state-sync. See resolveIssueRoute below for the
//        precedence rules. `--body-file -` reads the issue body from stdin
//        (the sync modes already hold it from list-support-issues, so this
//        avoids one `gh issue view` per issue per tick); without it the body
//        is fetched via gh.
//
//   state-change-info <issue-number> [--bot-user <login>] [--body-file <path|->]
//                     [--train-state-file <path>]
//        Returns `{zoho_thread_id, platforms, lastComment, webShipsOnMerge,
//        liveNoticeFollows}` for the issue.
//        Used by Phase G --state-sync to enrich a transition into a
//        github_state_change bundle. `platforms` is derived from the
//        closing PR's changed paths; `lastComment` is the most recent
//        non-bot comment body, used as the human-readable reason text on
//        `closed/not_planned` / `duplicate` transitions. `zoho_thread_id`
//        is footer-only and kept for compatibility; routing uses issue-route.
//        `webShipsOnMerge` is false while the factory's production release
//        train is on, or has left Vercel's auto-assignment off (`webStaged`;
//        see "Release train" below): a merged web fix then waits for the
//        train instead of reaching drafto.eu at merge.
//        `liveNoticeFollows` is true only when the train's state file was
//        read and says `enabled: true`: the train is on, so its ship-time
//        "Now live" comment will follow. It is false when the state is off,
//        staged with the train off, corrupt or unverifiable, so the support
//        agent never promises a follow-up email nothing will send.
//
//   release-train-enabled [--train-state-file <path>]
//        Returns `{enabled, webStaged, webShipsOnMerge, liveNoticeFollows,
//        path}` (plus `unverifiable: true` when the state can't be read):
//        whether the release train is on and whether web is still staged, as
//        the support pipeline reads them. Operator / debugging aid.
//
// All subcommands print JSON (or a plain string for find-linked-thread) to
// stdout and exit 0. Errors print `{"error": "..."}` to stderr and exit
// non-zero — same shape as zoho-cli.mjs / state-cli.mjs.

import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { parseIssueFooter } from "./parse-issue-footer.mjs";
import { normaliseRouteValue } from "./route-value.mjs";
import { loadState, DEFAULT_STATE_PATH } from "./state.mjs";

// Re-exported so route callers (and tests) have one import site.
export { normaliseRouteValue };

const execFileP = promisify(execFile);

const REPO = "JakubAnderwald/drafto";
const DEFAULT_BOT_USER = "JakubAnderwald";

// Hidden marker the support pipeline writes onto bot-authored progress
// comments that we DO want forwarded to the customer (Phase G):
//   - nightly-support.sh's "Working on it now" / "Hit a blocker" / "Fix in
//     review" comments.
//   - post-release-notes.mjs's "Now live in <platform> <build>" comments.
// Without this marker, the default bot-author filter (introduced to break
// the customer→GH→Zoho echo loop on "Customer replied via support@..."
// forwards) would also suppress legitimate progress updates. The marker is
// stripped from the customer-facing reply by build-bundle.mjs before the
// model sees it, so it never leaks into outbound mail.
export const PROGRESS_MARKER = "<!-- drafto-progress -->";

let _execFileForTests = null;
let _sleepForTests = null;

export function _setExecFileForTests(impl) {
  _execFileForTests = impl;
}

export function _setSleepForTests(impl) {
  _sleepForTests = impl;
}

// Transient errors we should retry rather than surface to the caller. Real
// case from 2026-05-05: GitHub returned `HTTP 504: 504 Gateway Timeout` to
// `gh issue list`, the support-agent's --state-sync mode exited 1, and the
// failure-issue trap filed issue #376. The next 5-minute tick would have
// succeeded — retrying inline keeps a transient hiccup from spamming
// nightly-failure issues.
function isTransientGhError(err) {
  const text = `${err?.message ?? ""} ${err?.stderr ?? ""} ${err?.stdout ?? ""}`;
  if (/\bHTTP\s+(?:429|500|502|503|504)\b/i.test(text)) return true;
  if (/\bgateway\s+time-?out\b/i.test(text)) return true;
  if (/\b(?:ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED)\b/i.test(text)) {
    return true;
  }
  // gh prints a generic "connection reset"/"i/o timeout" line on flaky
  // networks where the upstream HTTP code is unavailable.
  if (/\b(?:connection reset|i\/o timeout|temporary failure)\b/i.test(text)) return true;
  return false;
}

const RETRY_DELAYS_MS = [1000, 2000, 4000];

async function runGh(args) {
  const fn = _execFileForTests ?? execFileP;
  const sleep = _sleepForTests ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastError;
  // One initial attempt + up to RETRY_DELAYS_MS.length retries.
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      // 16 MiB output cap — gh api --paginate can return large JSON arrays for
      // long-lived issues; the default 1 MiB cap was hit during dev.
      const { stdout } = await fn("gh", args, { maxBuffer: 16 * 1024 * 1024 });
      return stdout;
    } catch (err) {
      lastError = err;
      if (attempt === RETRY_DELAYS_MS.length || !isTransientGhError(err)) throw err;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

export async function listSupportIssues({ state = "all", limit = 200 } = {}) {
  const stdout = await runGh([
    "issue",
    "list",
    "--repo",
    REPO,
    "--label",
    "support",
    "--state",
    state,
    "--json",
    "number,title,state,stateReason,body,createdAt,labels",
    "--limit",
    String(limit),
  ]);
  return JSON.parse(stdout);
}

export async function listIssueComments(issueNumber) {
  const stdout = await runGh(["api", "--paginate", `repos/${REPO}/issues/${issueNumber}/comments`]);
  // gh api --paginate concatenates pages by emitting the merged array as a
  // single JSON document. Defensive parse: if it ever changes to NDJSON we'd
  // see a parse error and the caller would log + skip.
  return JSON.parse(stdout);
}

export async function getIssueBody(issueNumber) {
  const stdout = await runGh([
    "issue",
    "view",
    String(issueNumber),
    "--repo",
    REPO,
    "--json",
    "body",
  ]);
  const data = JSON.parse(stdout);
  return data?.body ?? "";
}

// Pure (no IO) — kept exported so tests can drive it without the gh shim.
// GitHub usernames are case-insensitive (the API normalises display, but
// JSON payloads can vary in casing across endpoints), so the bot-user match
// lowercases both sides to avoid a silent miss like `jakubanderwald` vs
// `JakubAnderwald` where the customer-side reply would be forwarded back to
// the customer (an echo loop).
//
// Bot-authored comments are filtered out by default — except those carrying
// the progress marker (`<!-- drafto-progress -->`), which the support
// pipeline uses to tag deliberate customer-facing progress updates that
// must reach the customer regardless of who posted them. See PROGRESS_MARKER
// above for the full list of writers.
export function filterNewComments(comments, sinceIso, botUser = DEFAULT_BOT_USER) {
  const since = sinceIso ? Date.parse(sinceIso) : 0;
  if (Number.isNaN(since)) {
    throw new Error(`filterNewComments: --since is not a valid ISO timestamp: ${sinceIso}`);
  }
  const botUserLower = (botUser ?? "").toLowerCase();
  return (Array.isArray(comments) ? comments : []).filter((c) => {
    const author = (c?.user?.login ?? c?.author?.login ?? "").toLowerCase();
    const body = typeof c?.body === "string" ? c.body : "";
    if (author === botUserLower && !body.includes(PROGRESS_MARKER)) return false;
    const t = Date.parse(c?.created_at ?? c?.createdAt ?? "");
    if (Number.isNaN(t)) return false;
    return t > since;
  });
}

export async function findLinkedThread(issueNumber) {
  const body = await getIssueBody(issueNumber);
  const fields = parseIssueFooter(body);
  return fields?.["zoho-thread-id"] ?? "";
}

// Pure: where a progress / lifecycle email for a support issue goes.
//
//   stateEntry — logs/support-state.json `issues[<n>]` (or null)
//   footer     — parseIssueFooter(issue body) (or null)
//
// Precedence: the runner-written state wins over the LLM-written footer. The
// footer's two Zoho ids are used only when state has NEITHER id (issues filed
// before the runner persisted routes) — all or nothing, so a footer thread id
// can never override a message route the runner recorded. Two routes exist:
//   - threadId set  → the prompt fetches the thread and replies to its latest
//                     message (`get-thread` + `reply <latestMessageId>`),
//                     addressed to `to` when known.
//   - messageId set → the prompt replies to the inbound message the issue was
//                     filed from (`reply <messageId> --to <to>`). This is how
//                     a customer's first email ("singleton" — Zoho assigns no
//                     threadId) is reached; it is the same call the filing
//                     acknowledgement used. Issue #658.
// `to` comes ONLY from the runner-recorded reporterEmail: the footer's
// `reporter-email` is LLM-written and could carry an address copied from the
// customer's mail (ADR-0025), so it never chooses a recipient. `subject` is
// the inbound subject from state, or null — the prompt then falls back to the
// issue title (the reply CLI adds "Re:").
//
// `routable` is true when at least one route can actually send: a threadId,
// or a messageId with a recipient.
export function resolveIssueRoute({ stateEntry = null, footer = null } = {}) {
  const entry = stateEntry && typeof stateEntry === "object" ? stateEntry : {};
  const stateThreadId = normaliseRouteValue(entry.zohoThreadId);
  const stateMessageId = normaliseRouteValue(entry.zohoMessageId);
  const fields =
    stateThreadId == null && stateMessageId == null && footer && typeof footer === "object"
      ? footer
      : {};
  const threadId = stateThreadId ?? normaliseRouteValue(fields["zoho-thread-id"]);
  const messageId = stateMessageId ?? normaliseRouteValue(fields["zoho-message-id"]);
  const subject = normaliseRouteValue(entry.zohoSubject);
  const to = normaliseRouteValue(entry.reporterEmail)?.toLowerCase() ?? null;
  return {
    threadId,
    messageId,
    subject,
    to,
    routable: threadId != null || (messageId != null && to != null),
  };
}

// Loads state + the issue footer and resolves the route. Pass `body` when the
// caller already holds the issue body (skips the gh round-trip).
export async function getIssueRoute(issueNumber, { stateFile = DEFAULT_STATE_PATH, body } = {}) {
  const state = await loadState(stateFile);
  const issueBody = typeof body === "string" ? body : await getIssueBody(issueNumber);
  return resolveIssueRoute({
    stateEntry: state.issues?.[String(issueNumber)] ?? null,
    footer: parseIssueFooter(issueBody),
  });
}

async function readBodyFile(bodyFile) {
  if (bodyFile !== "-") return fs.readFile(bodyFile, "utf8");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// Pure: bucket changed file paths into the platform-tag set the prompt
// uses to choose between "live on drafto.eu now" vs "we'll email you when
// it's live". Anything outside `apps/{web,mobile,desktop}/` is ignored
// (shared `packages/`, root configs, etc. don't pin a single platform).
// "live on drafto.eu now" also needs `webShipsOnMerge` (the release train is
// off and web no longer staged); otherwise web waits for the train like the
// store apps.
export function derivePlatforms(files) {
  const set = new Set();
  for (const entry of Array.isArray(files) ? files : []) {
    const path = typeof entry === "string" ? entry : (entry?.path ?? entry?.filename ?? "");
    if (typeof path !== "string") continue;
    if (path.startsWith("apps/web/")) set.add("web");
    else if (path.startsWith("apps/mobile/")) set.add("mobile");
    else if (path.startsWith("apps/desktop/")) set.add("desktop");
  }
  return [...set].sort();
}

// ── Production release train ────────────────────────────────────────────────
// With the factory's production release train on (FACTORY_TRAIN=1), a merged
// web fix no longer reaches drafto.eu at merge: Vercel stages the production
// deployment and the train promotes it once the stores have released. The
// support pipeline must then stop telling customers "live on drafto.eu now"
// when their issue closes, and say it goes out with the next release instead;
// the train's own "Now live" comment (PROGRESS_MARKER) tells them later.
//
// The factory loop mirrors FACTORY_TRAIN into `enabled` of
// logs/release-train.json on every tick (`release-train.mjs set-enabled`), and
// the train sets `webStaged` once it has Vercel's auto-assignment off; only
// `release-train.mjs unstage-web` clears it, after turning auto-assignment on.
// This is a deliberately tiny duplicate of the read in
// scripts/lib/release-train-state.mjs (DEFAULT_TRAIN_STATE_PATH /
// loadTrainState): the support agent only needs one boolean, and must not load
// the train engine's module or take its lock. Keep the path and the meaning of
// `enabled` in step with that file.
const RELEASE_TRAIN_STATE_RELATIVE = path.join("logs", "release-train.json");

// Repo-root relative, like DEFAULT_STATE_PATH / DEFAULT_FACTORY_STATE_PATH.
// Only the default for a bare readReleaseTrainEnabled / readReleaseTrainFlags
// call: resolveReleaseTrainStatePath never picks it (see there).
export const DEFAULT_RELEASE_TRAIN_STATE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  RELEASE_TRAIN_STATE_RELATIVE,
);

// The factory runs from its own checkout on the build volume (the launchd
// plist execs /Volumes/DraftoFactory/drafto-factory/scripts/factory-agent-loop.sh),
// while the support agent runs from the primary checkout. So the file the
// factory keeps current is usually not under this module's repo root.
export const DEFAULT_FACTORY_CHECKOUT = "/Volumes/DraftoFactory/drafto-factory";

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

// Pure (bar the injectable `exists`): which release-train.json to read.
// Precedence: an explicit `file` (the --train-state-file flag), then
// DRAFTO_RELEASE_TRAIN_STATE_FILE, then the factory checkout's file
// (DRAFTO_FACTORY_CHECKOUT, else <DRAFTO_BUILDS_VOLUME_DIR or
// /Volumes/DraftoFactory>/drafto-factory, the same volume knob as
// beta-build-root.sh). There is no fallback to this repo root's
// logs/release-train.json (DEFAULT_RELEASE_TRAIN_STATE_PATH): only the factory
// loop keeps the train's file current, so a copy in the primary checkout can
// only be stale, and must never stand in for a factory file that can't be
// reached. How a missing file reads depends on why:
// resolveReleaseTrainStateSource.
export function resolveReleaseTrainStatePath(options = {}) {
  return resolveReleaseTrainStateSource(options).path;
}

// Pure (bar `exists`): the file resolveReleaseTrainStatePath picks, plus
// `missingMeansOff`: whether a missing file there proves the train never ran,
// and `anchor`: the directory whose presence that proof rests on, which
// readReleaseTrainFlags probes again when the read finds no file. A missing
// file proves "off" for an explicit or env path only when that path's
// directory exists: a pin into the factory checkout on a locked or unmounted
// build volume can't be read either. It does for a factory checkout that is
// there (mounted) without the file. It doesn't when the factory checkout
// itself is missing: the build volume is locked or unmounted (ADR-0060), so
// the file the factory keeps can't be read, and the train may well have
// drafto.eu staged. Only the checkout is probed here, never the file: the
// read itself then tells a genuinely absent file (ENOENT) apart from a broken
// path (ENOTDIR, EACCES), which counts as on.
export function resolveReleaseTrainStateSource({
  file,
  env = process.env,
  exists = existsSync,
} = {}) {
  const explicit = nonEmptyString(file);
  if (explicit) {
    return {
      path: explicit,
      source: "explicit",
      missingMeansOff: Boolean(exists(path.dirname(explicit))),
      anchor: path.dirname(explicit),
    };
  }
  const fromEnv = nonEmptyString(env?.DRAFTO_RELEASE_TRAIN_STATE_FILE);
  if (fromEnv) {
    return {
      path: fromEnv,
      source: "env",
      missingMeansOff: Boolean(exists(path.dirname(fromEnv))),
      anchor: path.dirname(fromEnv),
    };
  }
  const volume = nonEmptyString(env?.DRAFTO_BUILDS_VOLUME_DIR);
  const checkout =
    nonEmptyString(env?.DRAFTO_FACTORY_CHECKOUT) ??
    (volume ? path.join(volume, "drafto-factory") : DEFAULT_FACTORY_CHECKOUT);
  const factoryFile = path.join(checkout, RELEASE_TRAIN_STATE_RELATIVE);
  return {
    path: factoryFile,
    source: "factory",
    missingMeansOff: Boolean(exists(checkout)),
    anchor: checkout,
  };
}

// Pure: `enabled` from the file's text. Only a literal `enabled: true` turns
// the train on. A file that exists but can't be parsed (or isn't an object)
// counts as ON: saying "it goes out with our next release" when web was in
// fact live is harmless, while "live on drafto.eu now" for a fix that is
// still staged sends the customer to a site without it. The train writes the
// file atomically (tmp + rename), so this is a should-never-happen branch.
export function parseReleaseTrainEnabled(text) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch {
    return true;
  }
  if (data == null || typeof data !== "object" || Array.isArray(data)) return true;
  return data.enabled === true;
}

// A missing file (ENOENT) means the train has never run on this machine: off.
// Any other read failure (permissions, a directory in the way, a path through
// a regular file: ENOTDIR) is treated like a corrupt file: on, for the reason
// above.
export async function readReleaseTrainEnabled(file = DEFAULT_RELEASE_TRAIN_STATE_PATH) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    return true;
  }
  return parseReleaseTrainEnabled(text);
}

// Pure: `webStaged` from the file's text: true while the train has Vercel's
// auto-assignment off and nothing has turned it back on (release-train.mjs
// unstage-web). Turning the train off (`enabled: false`) leaves it set, since a
// merge still doesn't reach drafto.eu until auto-assignment is back. A file
// that can't be parsed counts as staged, for the same reason as above.
export function parseReleaseTrainWebStaged(text) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch {
    return true;
  }
  if (data == null || typeof data !== "object" || Array.isArray(data)) return true;
  return data.webStaged === true;
}

// Pure: true only when the file's text is a JSON object with a literal
// `enabled: true`. Unlike parseReleaseTrainEnabled, a corrupt file is false:
// this is what the train's own "Now live" comment needs, and a file the train
// can't have written proves nothing about it running.
function parsedTrainSaysEnabled(text) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch {
    return false;
  }
  return data != null && typeof data === "object" && !Array.isArray(data) && data.enabled === true;
}

// `{enabled, webStaged}` from the file; read failures as readReleaseTrainEnabled.
// A missing file (ENOENT) reads as off only when `missingMeansOff` and the
// `anchor` directory is still there when the read fails: a volume that
// unmounts between resolveReleaseTrainStateSource's probe and the read must
// not read as off. Every other ENOENT counts as on and staged, with
// `unverifiable: true`, so the caller's diagnostic comes from the same read
// as the flags. No anchor (a bare call with just a file) skips the re-probe.
// `liveNoticeFollows: true` is added only when the file was read, parsed as
// an object and says `enabled: true`; it is never set on a failure path.
export async function readReleaseTrainFlags(
  file = DEFAULT_RELEASE_TRAIN_STATE_PATH,
  { missingMeansOff = true, anchor, exists = existsSync } = {},
) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (missingMeansOff && (anchor == null || exists(anchor))) {
        return { enabled: false, webStaged: false };
      }
      return { enabled: true, webStaged: true, unverifiable: true };
    }
    return { enabled: true, webStaged: true };
  }
  return {
    enabled: parseReleaseTrainEnabled(text),
    webStaged: parseReleaseTrainWebStaged(text),
    ...(parsedTrainSaysEnabled(text) ? { liveNoticeFollows: true } : {}),
  };
}

// `{enabled, webStaged, webShipsOnMerge, liveNoticeFollows, path}` for the
// resolved file. Web ships on merge only when the train is off AND its hold on
// Vercel is undone: an operator who sets FACTORY_TRAIN=0 still has
// auto-assignment off until unstage-web runs. `liveNoticeFollows` is true only
// when the file was read and says the train is on, so its "Now live" comment
// will follow. Options as resolveReleaseTrainStatePath. When the factory
// checkout is missing (its volume locked or unmounted), whatever the primary
// checkout holds, or its directory vanishes before the read, the state is
// unverifiable: reported as on and staged, with `unverifiable: true` taken
// from the same read, so the support agent never says "live on drafto.eu now"
// for a fix it can't confirm is live, nor promises a follow-up email.
export async function getReleaseTrainStatus(options = {}) {
  const { path: file, missingMeansOff, anchor } = resolveReleaseTrainStateSource(options);
  const flags = await readReleaseTrainFlags(file, {
    missingMeansOff,
    anchor,
    exists: options.exists ?? existsSync,
  });
  const { enabled, webStaged } = flags;
  return {
    enabled,
    webStaged,
    webShipsOnMerge: !(enabled || webStaged),
    liveNoticeFollows: flags.liveNoticeFollows === true,
    path: file,
    ...(flags.unverifiable === true ? { unverifiable: true } : {}),
  };
}

function normaliseStateReason(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  return s === "" || s === "null" ? null : s;
}

// Pure: compare current support-issue states against the persisted
// `lastKnownState` map and return one entry per issue that needs handling.
// Bootstrap entries (no prior state) are flagged so the runner can record
// them without firing a customer email — otherwise the first run after this
// PR lands would email every closed support issue retroactively.
export function diffStateChanges(issues, lastKnownState = {}) {
  const changes = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    const number = issue?.number;
    if (number == null) continue;
    const newState = {
      state: String(issue?.state ?? "").toLowerCase(),
      state_reason: normaliseStateReason(issue?.stateReason),
    };
    const known = lastKnownState?.[String(number)] ?? null;
    if (!known || typeof known !== "object" || !known.state) {
      changes.push({ issueNumber: number, oldState: null, newState, isBootstrap: true });
      continue;
    }
    const oldState = {
      state: String(known.state ?? "").toLowerCase(),
      state_reason: normaliseStateReason(known.state_reason),
    };
    if (oldState.state !== newState.state || oldState.state_reason !== newState.state_reason) {
      changes.push({ issueNumber: number, oldState, newState, isBootstrap: false });
    }
  }
  return changes;
}

// Pure: pull `Closes #N` / `Fixes #N` / `Resolves #N` style refs out of a
// commit message or PR body. Used by scripts/comment-released-issues.mjs to
// map merged PRs back to the support issues they closed.
export function extractIssueRefs(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const refs = new Set();
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) refs.add(Number(m[1]));
  // Also match the long-form GitHub URL — Dependabot and a few external
  // tools write that instead of the shorthand. Only this repository's issue
  // URLs count: `Fixes https://github.com/other/repo/issues/42` closes that
  // repository's #42, never Drafto's (GitHub names are case-insensitive).
  const repoRe = REPO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const urlRe = new RegExp(
    String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+https?:\/\/github\.com\/` +
      repoRe +
      String.raw`\/issues\/(\d+)\b`,
    "gi",
  );
  while ((m = urlRe.exec(text)) !== null) refs.add(Number(m[1]));
  return [...refs].sort((a, b) => a - b);
}

export async function getClosingPrFiles(issueNumber) {
  let raw;
  try {
    raw = await runGh([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      REPO,
      "--json",
      "closedByPullRequestsReferences",
    ]);
  } catch {
    return [];
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const refs = data?.closedByPullRequestsReferences ?? [];
  if (!Array.isArray(refs) || refs.length === 0) return [];
  // The latest PR (highest number) is the actual fix in the rare case there
  // were multiple — duplicates / superseded PRs come earlier. GitHub's
  // GraphQL `closedByPullRequestsReferences` doesn't document an ordering
  // guarantee, so sort explicitly by number rather than trusting array
  // position.
  const pr = refs
    .map((ref) => Number(ref?.number))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b)
    .at(-1);
  if (!pr) return [];
  let prRaw;
  try {
    prRaw = await runGh(["pr", "view", String(pr), "--repo", REPO, "--json", "files"]);
  } catch {
    return [];
  }
  let prData;
  try {
    prData = JSON.parse(prRaw);
  } catch {
    return [];
  }
  return Array.isArray(prData?.files) ? prData.files : [];
}

// Window inside which a non-bot comment is plausibly the closing rationale.
// Picked to cover both `gh issue close --comment "..."` (which posts the
// comment seconds before/after the close event) and the GitHub web UI
// "Close with comment" affordance.
const CLOSING_COMMENT_WINDOW_MS = 60_000;

// Returns the comment body that explains the most recent close event, or
// `null` if no comment can be tied to the closure. We match by (a) the
// actor who closed the issue, and (b) a temporal window around the close
// event. Without these correlations, the "last non-bot comment" heuristic
// would surface unrelated reporter chatter as a "Reason: ..." in the
// customer-facing not_planned/duplicate email, which is worse than
// silence — see PR #352 / CodeRabbit review.
export async function getClosingComment(issueNumber, botUser = DEFAULT_BOT_USER) {
  let eventsRaw;
  try {
    eventsRaw = await runGh(["api", "--paginate", `repos/${REPO}/issues/${issueNumber}/events`]);
  } catch {
    return null;
  }
  let events;
  try {
    events = JSON.parse(eventsRaw);
  } catch {
    return null;
  }
  if (!Array.isArray(events) || events.length === 0) return null;
  // GitHub returns events oldest-first; the most recent close is the one
  // we care about (an issue may be closed→reopened→closed multiple times).
  let closeEvent = null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.event === "closed") {
      closeEvent = events[i];
      break;
    }
  }
  if (!closeEvent) return null;
  const closeTime = Date.parse(closeEvent.created_at ?? "");
  const closer = (closeEvent.actor?.login ?? "").toLowerCase();
  if (Number.isNaN(closeTime) || !closer) return null;

  let commentsRaw;
  try {
    commentsRaw = await runGh([
      "api",
      "--paginate",
      `repos/${REPO}/issues/${issueNumber}/comments`,
    ]);
  } catch {
    return null;
  }
  let comments;
  try {
    comments = JSON.parse(commentsRaw);
  } catch {
    return null;
  }
  if (!Array.isArray(comments) || comments.length === 0) return null;

  const botUserLower = (botUser ?? "").toLowerCase();
  let best = null;
  for (const c of comments) {
    const author = (c?.user?.login ?? c?.author?.login ?? "").toLowerCase();
    if (!author || author === botUserLower) continue;
    if (author !== closer) continue;
    const t = Date.parse(c?.created_at ?? c?.createdAt ?? "");
    if (Number.isNaN(t)) continue;
    if (Math.abs(t - closeTime) > CLOSING_COMMENT_WINDOW_MS) continue;
    const body = c?.body;
    if (typeof body !== "string" || body.length === 0) continue;
    if (!best || t > Date.parse(best.created_at ?? best.createdAt ?? "")) best = c;
  }
  return best?.body ?? null;
}

// Pass `body` when the caller already holds the issue body (skips one gh call;
// it is only needed for the legacy footer-derived `zoho_thread_id`).
// `trainStateFile` / `env` / `exists` pick the release-train state file (see
// resolveReleaseTrainStatePath); tests pass them to stay hermetic.
export async function getStateChangeInfo(
  issueNumber,
  { botUser = DEFAULT_BOT_USER, body: knownBody, trainStateFile, env, exists } = {},
) {
  const [body, files, lastComment, train] = await Promise.all([
    typeof knownBody === "string" ? knownBody : getIssueBody(issueNumber),
    getClosingPrFiles(issueNumber),
    getClosingComment(issueNumber, botUser),
    getReleaseTrainStatus({ file: trainStateFile, env, exists }),
  ]);
  const fields = parseIssueFooter(body);
  return {
    zoho_thread_id: normaliseRouteValue(fields?.["zoho-thread-id"]) ?? "",
    platforms: derivePlatforms(files),
    lastComment,
    webShipsOnMerge: train.webShipsOnMerge,
    liveNoticeFollows: train.liveNoticeFollows === true,
  };
}

async function main(argv) {
  const [sub, ...rest] = argv;
  const { flags, positional } = parseFlags(rest);
  switch (sub) {
    case "list-support-issues":
      return listSupportIssues({
        state: flags.state ?? "all",
        limit: Number(flags.limit ?? 200),
      });
    case "list-new-comments": {
      const issueNumber = positional[0];
      if (!issueNumber) throw new Error("list-new-comments requires <issue-number>");
      if (!flags.since) throw new Error("list-new-comments requires --since <iso>");
      const comments = await listIssueComments(issueNumber);
      return filterNewComments(comments, flags.since, flags["bot-user"] ?? DEFAULT_BOT_USER);
    }
    case "find-linked-thread": {
      const issueNumber = positional[0];
      if (!issueNumber) throw new Error("find-linked-thread requires <issue-number>");
      return findLinkedThread(issueNumber);
    }
    case "issue-route": {
      const issueNumber = positional[0];
      if (!issueNumber) throw new Error("issue-route requires <issue-number>");
      const body = flags["body-file"] == null ? undefined : await readBodyFile(flags["body-file"]);
      return getIssueRoute(issueNumber, {
        stateFile: flags["state-file"] ?? DEFAULT_STATE_PATH,
        body,
      });
    }
    case "state-change-info": {
      const issueNumber = positional[0];
      if (!issueNumber) throw new Error("state-change-info requires <issue-number>");
      const body = flags["body-file"] == null ? undefined : await readBodyFile(flags["body-file"]);
      return getStateChangeInfo(issueNumber, {
        botUser: flags["bot-user"] ?? DEFAULT_BOT_USER,
        body,
        trainStateFile: flags["train-state-file"],
      });
    }
    case "release-train-enabled":
      return getReleaseTrainStatus({ file: flags["train-state-file"] });
    case "--help":
    case "-h":
    case undefined:
      process.stdout.write(
        "Usage: github-sync.mjs <list-support-issues [--state <s>] [--limit <n>]|" +
          "list-new-comments <issue-number> --since <iso> [--bot-user <login>]|" +
          "find-linked-thread <issue-number>|" +
          "issue-route <issue-number> [--state-file <path>] [--body-file <path|->]|" +
          "state-change-info <issue-number> [--bot-user <login>] [--body-file <path|->] " +
          "[--train-state-file <path>]|" +
          "release-train-enabled [--train-state-file <path>]>\n",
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
      // find-linked-thread returns a bare string; everything else is JSON.
      // Bash callers parse JSON for arrays / objects, so emit the canonical
      // pretty-printed form, but leave plain strings raw (the bash side
      // captures them as `$(node github-sync.mjs find-linked-thread N)` and
      // expects a value, not `"value"`).
      if (typeof out === "string") process.stdout.write(out);
      else process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    },
    (err) => {
      process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
      process.exit(1);
    },
  );
}
