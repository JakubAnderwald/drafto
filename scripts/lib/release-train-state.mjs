// Persistent state of the production release train (ADR-0109).
//
// File: <repo-root>/logs/release-train.json — gitignored, mode 600. Separate
// from logs/factory-state.json so a wedged train can't corrupt the factory's
// state, and vice versa. The support pipeline reads `enabled` and `webStaged`
// from it (scripts/lib/github-sync.mjs getReleaseTrainStatus), so the path and
// the meaning of both must stay in step with that reader.
//
// Shape (see emptyTrainState / emptyTrain; unknown keys at every level are
// preserved, because the factory self-updates with `git reset --hard` and an
// older copy of this module may load a file a newer one wrote):
//   {
//     version: 1,
//     enabled, bootstrapped,
//     webStaged,            // the train turned Vercel auto-assignment off and
//                           // nothing has turned it back on (unstage-web)
//     lastProd: { web: {sha, deploymentId, at},
//                 mobile: {version, sha, iosBuild, androidVersionCode, at},
//                 desktop: {version, sha, macosBuild, at} },
//     train: null | { id, issue, itemId, openedAt, state, blockedFrom, blockedReason,
//                     cutSha, cutAt, platforms, versions, bump, lanes, candidates,
//                     cards, supportIssues, migrations, hostedConfig, gateLabels,
//                     shownCoverage, armedAt, approval, stores, markers, … },
//     rollouts: [ {versionCode, rollout, nextStepAt, halted, completedAt,
//                  supersededAt, haltPending, haltFailed, …} ],
//     pendingBump: null | {kind, reason, apps, pr, headSha, …},
//     ops: [ {id, op, platform, action, version, requestedAt} ],   // queued operator store ops
//     history: [ {issue, versions, cutSha, platforms, releasedAt, …} ],
//     driftCheckedAt: null | ISO,
//   }
//
// Writers: scripts/lib/release-train.mjs only, always inside withTrainLock, so
// the bash runner's `next` / `record-*` calls and an operator's CLI command
// can't interleave a load → mutate → save.

import { promises as fs, mkdirSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isPidAlive as defaultIsPidAlive } from "./supervisor-proc.mjs";

export const TRAIN_STATE_VERSION = 1;

export const DEFAULT_TRAIN_STATE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "logs",
  "release-train.json",
);

export const TRAIN_STATES = Object.freeze([
  "collecting",
  "bumping",
  "building",
  "ready",
  "releasing",
  "blocked",
]);

// A lock older than this whose holder can't be confirmed alive is reaped. A
// live holder is never robbed: the bash runner bounds every node call with
// run-with-timeout.mjs, so a hung holder dies and its lock goes stale.
export const LOCK_STALE_MS = 30 * 60_000;
export const LOCK_WAIT_MS = 120_000;

function emptyLastProd() {
  return {
    web: { sha: null, deploymentId: null, at: null },
    mobile: { version: null, sha: null, iosBuild: null, androidVersionCode: null, at: null },
    desktop: { version: null, sha: null, macosBuild: null, at: null },
  };
}

export function emptyTrainState() {
  return {
    version: TRAIN_STATE_VERSION,
    enabled: false,
    // True once the train has seen Vercel auto-assignment off (drift check,
    // post-promote re-assert), so a merge doesn't reach drafto.eu by itself.
    // set-enabled never clears it; only unstage-web does.
    webStaged: false,
    bootstrapped: false,
    lastProd: emptyLastProd(),
    train: null,
    rollouts: [],
    pendingBump: null,
    ops: [],
    history: [],
    driftCheckedAt: null,
  };
}

export function emptyCandidates() {
  return { ios: null, android: null, macos: null, web: null };
}

export function emptyStores() {
  return { ios: null, macos: null, android: null, web: null };
}

// A freshly opened train (state collecting). `id` scopes the train's comment
// markers: a train that adopts an open Release issue must not take an earlier
// train's comments on it for its own.
export function emptyTrain({ id = null, issue, itemId = null, openedAt, dryRun = false } = {}) {
  return {
    id,
    issue: issue ?? null,
    itemId,
    openedAt: openedAt ?? null,
    state: "collecting",
    blockedFrom: null,
    blockedReason: null,
    blockedPlatform: null,
    blockSeq: 0,
    cutSha: null,
    cutAt: null,
    cutRequested: false,
    platforms: { web: false, mobile: false, desktop: false },
    versions: { mobile: null, desktop: null },
    bump: null,
    lanes: { mobile: null, desktop: null },
    candidates: emptyCandidates(),
    cards: [],
    cardTitles: {},
    supportIssues: [],
    supportTitles: {},
    supportPlatforms: {},
    migrations: [],
    // A hash of the migrations' names and SQL at the cut (prod-migrated's coverage).
    migrationsHash: null,
    hostedConfig: false,
    // A hash of supabase/config.toml at the cut, when the train changes it.
    hostedConfigHash: null,
    // Gate label → {covers, at}: what prod-migrated / hosted-config-applied
    // vouched for when the train first saw it (release-train.mjs syncGateLabels).
    gateLabels: {},
    // Gate label → the coverage (gateCoverage) the last published issue body
    // showed. A label binds only to coverage the operator could have seen.
    shownCoverage: {},
    // When the train, ready, first saw its issue outside Approved. Only a drag
    // to Approved after that approves these candidates.
    armedAt: null,
    approval: null,
    stores: emptyStores(),
    markers: {},
    recuts: 0,
    bodyHash: null,
    simulated: false,
    dryRun: Boolean(dryRun),
    finishFailures: {},
  };
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strOrNull = (v) => (typeof v === "string" && v !== "" ? v : null);

function mergeObj(base, value) {
  return isObj(value) ? { ...base, ...value } : base;
}

function normaliseLastProd(value) {
  const base = emptyLastProd();
  const v = isObj(value) ? value : {};
  return {
    ...v,
    web: mergeObj(base.web, v.web),
    mobile: mergeObj(base.mobile, v.mobile),
    desktop: mergeObj(base.desktop, v.desktop),
  };
}

function normaliseTrain(value) {
  if (!isObj(value)) return null;
  const base = emptyTrain({ issue: value.issue, openedAt: value.openedAt });
  const t = { ...base, ...value };
  t.state = TRAIN_STATES.includes(value.state) ? value.state : "collecting";
  t.platforms = mergeObj(base.platforms, value.platforms);
  t.versions = mergeObj(base.versions, value.versions);
  t.lanes = mergeObj(base.lanes, value.lanes);
  t.candidates = mergeObj(base.candidates, value.candidates);
  t.stores = mergeObj(base.stores, value.stores);
  t.markers = mergeObj({}, value.markers);
  t.gateLabels = mergeObj({}, value.gateLabels);
  t.shownCoverage = mergeObj({}, value.shownCoverage);
  t.cardTitles = mergeObj({}, value.cardTitles);
  t.supportTitles = mergeObj({}, value.supportTitles);
  t.supportPlatforms = mergeObj({}, value.supportPlatforms);
  t.finishFailures = mergeObj({}, value.finishFailures);
  t.cards = Array.isArray(value.cards) ? value.cards : [];
  t.supportIssues = Array.isArray(value.supportIssues) ? value.supportIssues : [];
  t.migrations = Array.isArray(value.migrations) ? value.migrations : [];
  t.migrationsHash = strOrNull(value.migrationsHash);
  t.hostedConfig = Boolean(value.hostedConfig);
  return t;
}

// Defaults for every known key; unknown keys pass through untouched.
export function normaliseTrainState(parsed) {
  if (!isObj(parsed)) return emptyTrainState();
  const base = emptyTrainState();
  return {
    ...base,
    ...parsed,
    version: TRAIN_STATE_VERSION,
    enabled: parsed.enabled === true,
    webStaged: parsed.webStaged === true,
    bootstrapped: parsed.bootstrapped === true,
    lastProd: normaliseLastProd(parsed.lastProd),
    train: normaliseTrain(parsed.train),
    rollouts: Array.isArray(parsed.rollouts) ? parsed.rollouts.filter(isObj) : [],
    pendingBump: isObj(parsed.pendingBump) ? parsed.pendingBump : null,
    ops: Array.isArray(parsed.ops) ? parsed.ops.filter(isObj) : [],
    history: Array.isArray(parsed.history) ? parsed.history : [],
    driftCheckedAt: strOrNull(parsed.driftCheckedAt),
  };
}

export async function loadTrainState(filePath = DEFAULT_TRAIN_STATE_PATH) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return emptyTrainState();
    throw err;
  }
  if (!raw.trim()) return emptyTrainState();
  // A corrupt file is an error, not an empty state: silently starting over
  // would forget an approved train mid-release.
  return normaliseTrainState(JSON.parse(raw));
}

// Atomic: a temp file in the same directory, then rename. Mode 600.
export async function saveTrainState(state, filePath = DEFAULT_TRAIN_STATE_PATH) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function trainLockPath(filePath = DEFAULT_TRAIN_STATE_PATH) {
  return `${filePath}.lock`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A reap guard (<lock>.reap) older than this belongs to a reaper that died
// inside its few synchronous steps; it is removed so it can't wedge the lock.
export const REAP_GUARD_STALE_MS = 60_000;

// What the lock at <dir> looks like now: {exists, stale, pid, ino, mtimeMs}.
// Stale: its holder's pid is dead, or there is no readable pid and the
// directory is older than staleMs (a crash between mkdir and the pid write).
function inspectLock(dir, { staleMs, isPidAlive, now }) {
  let st;
  try {
    st = statSync(dir);
  } catch {
    return { exists: false, stale: true, pid: null, ino: null, mtimeMs: null };
  }
  let pid = null;
  try {
    pid = Number.parseInt(readFileSync(path.join(dir, "pid"), "utf8").trim(), 10);
  } catch {
    pid = null;
  }
  if (!(Number.isInteger(pid) && pid > 0)) pid = null;
  const stale = pid !== null ? !isPidAlive(pid) : now() - st.mtimeMs > staleMs;
  return { exists: true, stale, pid, ino: st.ino, mtimeMs: st.mtimeMs };
}

// The lock still shows what was judged stale: the same dead pid, or still no
// pid in the same directory with the same mtime.
function sameLock(seen, again) {
  if (seen.pid !== null) return again.pid === seen.pid;
  return again.pid === null && again.ino === seen.ino && again.mtimeMs === seen.mtimeMs;
}

// Remove the stale lock <seen> described, serialised by a mkdir guard and
// checked again under it, so a contender acting on an earlier "stale" verdict
// can never delete a lock another process took in between (only reapers
// remove a lock they don't hold, and reapers are exclusive). True when the
// lock is gone; false when another reaper is at it or the lock is live again.
function reapStaleLock(dir, seen, opts) {
  const guard = `${dir}.reap`;
  try {
    if (opts.now() - statSync(guard).mtimeMs > REAP_GUARD_STALE_MS) {
      rmSync(guard, { recursive: true, force: true });
    }
  } catch {
    /* no guard */
  }
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
  try {
    const again = inspectLock(dir, opts);
    if (!again.exists) return true;
    if (!again.stale || !sameLock(seen, again)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}

// Run fn() holding the train lock: an mkdir lockdir beside the state file with
// the holder's pid inside. Waits up to waitMs for a live holder, reaps a stale
// one (reapStaleLock), and always releases a lock it took.
export async function withTrainLock(
  fn,
  {
    file = DEFAULT_TRAIN_STATE_PATH,
    staleMs = LOCK_STALE_MS,
    waitMs = LOCK_WAIT_MS,
    pollMs = 250,
    isPidAlive = defaultIsPidAlive,
    now = () => Date.now(),
    pid = process.pid,
  } = {},
) {
  const dir = trainLockPath(file);
  mkdirSync(path.dirname(dir), { recursive: true });
  const deadline = now() + waitMs;
  for (;;) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(dir, "pid"), `${pid}\n`, { mode: 0o600 });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const opts = { staleMs, isPidAlive, now };
      const seen = inspectLock(dir, opts);
      if (seen.stale && reapStaleLock(dir, seen, opts)) continue;
      if (now() >= deadline) {
        throw new Error(`the release train is busy (lock ${dir} held); try again shortly`);
      }
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    let holder = null;
    try {
      holder = readFileSync(path.join(dir, "pid"), "utf8").trim();
    } catch {
      holder = null;
    }
    if (holder === String(pid)) rmSync(dir, { recursive: true, force: true });
  }
}
