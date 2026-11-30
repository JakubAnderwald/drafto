// Vercel side of the production release train (ADR-0109).
//
// With "Auto-assign Custom Production Domains" turned off, a push to `main`
// still builds a production-target deployment, but drafto.eu keeps pointing at
// the previous one: the new deployment is *staged*. The train finds the staged
// deployment of its cut SHA, lets the operator smoke-test it, and promotes it
// once every store platform in the train has released.
//
// REST endpoints (checked against the Vercel REST docs and `vercel promote status`):
//   GET   /v9/projects/{idOrName}?rollbackInfo=true    project; `autoAssignCustomDomains`,
//                                                      `targets.production` (current prod deployment),
//                                                      `lastAliasRequest` {type, jobStatus,
//                                                      fromDeploymentId, toDeploymentId, requestedAt}
//                                                      (jobStatus pending | in-progress | succeeded |
//                                                      failed | skipped)
//   PATCH /v9/projects/{idOrName}                      body `{ "autoAssignCustomDomains": <bool> }`
//   GET   /v7/deployments?projectId&target&sha&limit   list; items carry `uid`, `url`, `state` /
//                                                      `readyState`, `created`, `target`,
//                                                      `meta.githubCommitSha`; `pagination.next`
//   GET   /v13/deployments/{id}                        one deployment (`id`, `readyState`, `target`…)
//   POST  /v10/projects/{projectId}/promote/{id}       201 / 202: the request is *accepted*. Vercel
//                                                      moves the aliases after it answers (202 says
//                                                      so outright), so neither code means drafto.eu
//                                                      serves the deployment yet
//   GET   /v1/projects/{projectId}/promote/aliases     `failedOnly=true`: the aliases of the last
//                                                      promote that did not move ({alias, status})
// Every request carries `teamId`.
//
// A promote is confirmed, never assumed: `promote()` reports `ok` only once
// the project's production target is the deployment and Vercel's alias job for
// it has succeeded (`promoteStatus`). An accepted request that is still moving
// comes back `ok:false, accepted:true, pending:true`; one whose aliases failed
// comes back `ok:false, accepted:true, pending:false`. A retry promotes the
// same deployment again, and until Vercel registers it the project still
// reports the earlier attempt's alias job: `promote()` reads that record before
// its POST and counts a job as its own only when Vercel requested it later
// (Vercel's `requestedAt`, never the local clock). While the alias job of
// the production target is unfinished, `currentProductionSha()` reports what
// drafto.eu still serves (the deployment it is moving from), not the target.
//
// Hobby-plan caveat: a rollback turns auto-assignment off, and the promote
// that undoes it (`vercel promote`) turns it back on, so the train re-asserts
// it after every promote and checks it on every tick (`ensureStaged`).
//
// Token: VERCEL_RELEASE_TOKEN from the environment, else from
// ~/drafto-secrets/vercel-release.env (mode 600, `VERCEL_RELEASE_TOKEN=…`,
// optional `export`). No message this module produces ever contains it.
//
// CLI (JSON on stdout; errors as {"error": "..."} on stderr, exit 1):
//   node scripts/lib/vercel-release.mjs find --sha <sha>
//   node scripts/lib/vercel-release.mjs status
//   node scripts/lib/vercel-release.mjs promote --deployment <dpl_…> [--dry-run]
//   node scripts/lib/vercel-release.mjs promote-status --deployment <dpl_…>
//   node scripts/lib/vercel-release.mjs ensure-staged [--dry-run]
//   node scripts/lib/vercel-release.mjs current-sha
// `promote` prints its result and exits 1 unless drafto.eu was confirmed to
// serve the deployment; `promote-status` exits 1 unless it is live;
// `ensure-staged` exits 1 when auto-assignment is still on after the PATCH.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseEnvValues } from "./browser-report.mjs";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";

export const VERCEL_PROJECT_ID = "prj_5Llt3Mdkmc72QjJ0F8j6QtCMauwJ";
export const VERCEL_TEAM_ID = "team_1utS89QccF7dqf7W6v1fbS9Q";
export const API = "https://api.vercel.com";
export const TOKEN_KEY = "VERCEL_RELEASE_TOKEN";
export const DEFAULT_TOKEN_FILE = join(homedir(), "drafto-secrets", "vercel-release.env");

const REQUEST_TIMEOUT_MS = 30_000;
// How long `promote()` waits, after Vercel accepts the request, for drafto.eu
// to serve the deployment, and how often it looks. A staged deployment's
// aliases usually move in seconds; past the wait the result is `pending`.
const CONFIRM_TIMEOUT_MS = 60_000;
const CONFIRM_INTERVAL_MS = 3_000;
// Failed aliases named in a result: enough to say what broke.
const FAILED_ALIAS_LIMIT = 20;
// Deployments per list page, and how many pages a SHA lookup walks before it
// gives up. The cut SHA is recent, so the first page nearly always has it.
const LIST_LIMIT = 100;
const LIST_MAX_PAGES = 3;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const DEPLOYMENT_ID_RE = /^dpl_[A-Za-z0-9]+$/;
// Header-safe: no whitespace, quotes or control characters.
const TOKEN_RE = /^[A-Za-z0-9_.-]{16,256}$/;

let fetchOverride = null;

/** Replace fetch for tests; pass null to restore the global fetch. */
export function _setFetchForTests(fn) {
  fetchOverride = fn;
}

function doFetch(url, init) {
  const impl = fetchOverride ?? globalThis.fetch;
  return impl(url, init);
}

// ── token ───────────────────────────────────────────────────────────────────

/**
 * The release token, from `env.VERCEL_RELEASE_TOKEN` or the mode-600 `file`.
 * Throws a message naming the file and the key, never the value.
 */
export function loadToken({ env = process.env, file = DEFAULT_TOKEN_FILE, fs = null } = {}) {
  const io = fs ?? { readFileSync, statSync };
  const fromEnv = env?.[TOKEN_KEY];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") {
    const value = fromEnv.trim();
    if (!TOKEN_RE.test(value)) throw new Error(`${TOKEN_KEY} in the environment is malformed`);
    return value;
  }
  let st;
  try {
    st = io.statSync(file);
  } catch {
    throw new Error(`${TOKEN_KEY} is not set and ${file} is missing`);
  }
  if (!st.isFile()) throw new Error(`token file ${file} is not a regular file`);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `token file ${file} must be mode 600 (is ${(st.mode & 0o777).toString(8)}); chmod 600 it`,
    );
  }
  let text;
  try {
    text = io.readFileSync(file, "utf8");
  } catch {
    throw new Error(`token file ${file} is unreadable`);
  }
  const value = parseEnvValues(text, [TOKEN_KEY])[TOKEN_KEY];
  if (!value) throw new Error(`token file ${file} has no ${TOKEN_KEY}`);
  if (!TOKEN_RE.test(value)) throw new Error(`${TOKEN_KEY} in ${file} is malformed`);
  return value;
}

/** `text` with every occurrence of `token` (and any bearer credential) masked. */
export function redact(text, token) {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("[redacted]");
  return out.replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]");
}

function tokenFor(opts) {
  if (opts?.token) return opts.token;
  return loadToken({ env: opts?.env ?? process.env, file: opts?.file ?? DEFAULT_TOKEN_FILE });
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/** Error thrown for a non-2xx answer (`status` set) or a transport failure (`status` null). */
export class VercelApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "VercelApiError";
    this.status = status;
  }
}

function apiErrorDetail(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const e = parsed?.error;
    if (e && (e.code || e.message)) return [e.code, e.message].filter(Boolean).join(": ");
  } catch {
    // Not JSON; fall back to the raw text.
  }
  return String(bodyText ?? "").trim();
}

async function request(method, path, { query = {}, body, token, bodyOptional = false }) {
  const url = new URL(path, API);
  url.searchParams.set("teamId", VERCEL_TEAM_ID);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const label = `${method} ${url.pathname}`;
  const init = {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await doFetch(url.toString(), init);
  } catch (err) {
    throw new VercelApiError(
      `Vercel ${label} failed: ${redact(err?.message ?? err, token).slice(0, 300)}`,
      null,
    );
  }
  // A 2xx whose body can't be read is not an empty success: a caller that
  // reads the body (the project) would take a lost body for "nothing on
  // record". Only a write whose body is optional (`bodyOptional`) reads it as
  // empty. A non-2xx keeps its HTTP-status error.
  let text;
  try {
    text = await res.text();
  } catch (err) {
    if (res.ok && !bodyOptional) {
      throw new VercelApiError(
        `Vercel ${label} → HTTP ${res.status}, but its body could not be read: ${redact(err?.message ?? err, token).slice(0, 300)}`,
        null,
      );
    }
    text = "";
  }
  if (!res.ok) {
    const detail = redact(apiErrorDetail(text), token).slice(0, 300);
    throw new VercelApiError(
      `Vercel ${label} → HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      res.status,
    );
  }
  if (text.trim() === "") return { status: res.status, data: {} };
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    throw new VercelApiError(`Vercel ${label} → HTTP ${res.status}: response is not JSON`, null);
  }
}

// ── shapes ──────────────────────────────────────────────────────────────────

/** A deployment from either the list or the single-deployment endpoint, in one shape. */
export function normalizeDeployment(d) {
  if (!d || typeof d !== "object") return null;
  const rawState = d.readyState ?? d.state ?? null;
  return {
    id: d.uid ?? d.id ?? null,
    url: d.url ?? null,
    state: rawState ? String(rawState).toUpperCase() : "UNKNOWN",
    createdAt: d.created ?? d.createdAt ?? null,
    sha: d.meta?.githubCommitSha ?? null,
    target: d.target ?? null,
    projectId: d.projectId ?? null,
  };
}

/**
 * The project's `lastAliasRequest` (the last promote or rollback) in one
 * shape, `jobStatus` lower-cased; null when Vercel reports none.
 */
export function normalizeAliasRequest(r) {
  if (!r || typeof r !== "object") return null;
  return {
    type: r.type ?? null,
    jobStatus: r.jobStatus ? String(r.jobStatus).toLowerCase() : null,
    fromDeploymentId: r.fromDeploymentId ?? null,
    toDeploymentId: r.toDeploymentId ?? null,
    requestedAt: r.requestedAt ?? null,
  };
}

// The alias job of a promote is done, and every alias moved (or there was
// nothing to move).
const ALIAS_JOB_DONE = new Set(["succeeded", "skipped"]);

// When Vercel took an alias request, in ms, or null when it can't be told.
// Vercel sends epoch ms; a numeric or ISO-date string is read too.
function requestTime(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const s = value.trim();
  const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * Whether alias request `req` is one Vercel took after `prior`, the project's
 * `lastAliasRequest` as read before a promote's POST. `prior` undefined (not
 * given) or null (there was none) counts every record. Otherwise only a record
 * with a later `requestedAt` counts; when either time is unknown, it does not.
 */
function requestedAfter(req, prior) {
  if (prior === undefined || prior === null) return true;
  const t = requestTime(req?.requestedAt);
  const p = requestTime(prior?.requestedAt);
  return t !== null && p !== null && t > p;
}

function assertSha(sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) {
    throw new Error(`not a commit SHA: ${JSON.stringify(sha)}`);
  }
}

function assertDeploymentId(id) {
  if (typeof id !== "string" || !DEPLOYMENT_ID_RE.test(id)) {
    throw new Error(`not a Vercel deployment id (dpl_…): ${JSON.stringify(id)}`);
  }
}

function shaMatches(deploymentSha, sha) {
  if (!deploymentSha) return false;
  const a = String(deploymentSha).toLowerCase();
  const b = sha.toLowerCase();
  return b.length === 40 ? a === b : a.startsWith(b);
}

/**
 * Pick the deployment for `sha` from list items: the newest READY one, else
 * the newest of any state. Only production-target items of this project count.
 */
export function pickDeploymentForSha(items, sha) {
  const matches = (items ?? [])
    .map(normalizeDeployment)
    .filter(
      (d) =>
        d &&
        d.id &&
        shaMatches(d.sha, sha) &&
        (d.target === null || d.target === "production") &&
        (d.projectId === null || d.projectId === VERCEL_PROJECT_ID),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  if (matches.length === 0) return null;
  return matches.find((d) => d.state === "READY") ?? matches[0];
}

// ── API ─────────────────────────────────────────────────────────────────────

/**
 * `{autoAssignCustomDomains, productionDeploymentId, productionSha,
 * lastAliasRequest}`. Vercel defaults auto-assignment to on, so a project
 * without the field reads as on. `lastAliasRequest` (normalizeAliasRequest)
 * needs `rollbackInfo=true`, as `vercel promote status` asks for it.
 */
export async function getProject(opts = {}) {
  const token = tokenFor(opts);
  const { data } = await request("GET", `/v9/projects/${VERCEL_PROJECT_ID}`, {
    token,
    query: { rollbackInfo: "true" },
  });
  const prod = data?.targets?.production ?? null;
  return {
    autoAssignCustomDomains: data?.autoAssignCustomDomains !== false,
    productionDeploymentId: prod?.id ?? null,
    productionSha: prod?.meta?.githubCommitSha ?? null,
    lastAliasRequest: normalizeAliasRequest(data?.lastAliasRequest),
  };
}

/** The production-target deployment built from `sha` (see pickDeploymentForSha), or null. */
export async function findProductionDeploymentForSha(sha, opts = {}) {
  assertSha(sha);
  const token = tokenFor(opts);
  let until;
  for (let page = 0; page < LIST_MAX_PAGES; page++) {
    const { data } = await request("GET", "/v7/deployments", {
      token,
      query: {
        projectId: VERCEL_PROJECT_ID,
        target: "production",
        // Vercel filters by SHA server-side; the client-side match below still
        // decides, so an API that ignored it can't hand back another commit.
        ...(sha.length === 40 ? { sha } : {}),
        limit: LIST_LIMIT,
        until,
      },
    });
    const found = pickDeploymentForSha(data?.deployments, sha);
    if (found) return found;
    const next = data?.pagination?.next;
    if (!next || (data?.deployments ?? []).length === 0) break;
    until = next;
  }
  return null;
}

/** One deployment by id, normalised. */
export async function getDeployment(id, opts = {}) {
  assertDeploymentId(id);
  const token = tokenFor(opts);
  const { data } = await request("GET", `/v13/deployments/${id}`, { token });
  return normalizeDeployment(data);
}

/**
 * The aliases of the last promote that did not move, `[{alias, status}]`, or
 * null when Vercel would not say. Only informs an error message: never throws.
 */
async function failedPromoteAliases(token) {
  try {
    const { data } = await request("GET", `/v1/projects/${VERCEL_PROJECT_ID}/promote/aliases`, {
      token,
      query: { failedOnly: "true", limit: FAILED_ALIAS_LIMIT },
    });
    return (Array.isArray(data?.aliases) ? data.aliases : [])
      .map((a) => ({
        // `alias` is a hostname, or (as `vercel promote status` reads it) an
        // object carrying one.
        alias: typeof a?.alias === "string" ? a.alias : (a?.alias?.alias ?? a?.id ?? null),
        status: a?.status ? String(a.status).toLowerCase() : null,
      }))
      .filter((a) => a.status !== "completed")
      .slice(0, FAILED_ALIAS_LIMIT);
  } catch {
    return null;
  }
}

/**
 * Whether drafto.eu serves `deploymentId`, after a promote request. Resolves
 * `{deploymentId, state, productionDeploymentId, jobStatus, reason?, failedAliases?}`
 * (`jobStatus` is that of Vercel's alias job for `deploymentId`, null when the
 * last one is for another deployment or Vercel reports none):
 *   live     the production target is `deploymentId`, and its alias job, when
 *            Vercel reports one, succeeded (or had nothing to move)
 *   failed   its alias job failed, or was skipped while production stayed
 *            elsewhere; `failedAliases` names what did not move (null when
 *            Vercel would not say)
 *   pending  anything else: the job is pending or in progress, Vercel has not
 *            registered the request yet, or reports a status this module
 *            does not know. Never read as live.
 * `opts.prior` is the project's `lastAliasRequest` as read before the promote's
 * POST (null: there was none). Given, only a job for `deploymentId` that Vercel
 * requested after it is this request's: an earlier one (a retry's previous
 * attempt, still reported until Vercel registers the retry) is never read as
 * failed. Its status comes back as `priorJobStatus`, and `jobStatus` is null.
 * It still reads as live when production is `deploymentId` and that earlier
 * job is done, since drafto.eu serves the deployment either way. Without
 * `prior` (the CLI's `promote-status`), every job for `deploymentId` counts.
 * Throws (VercelApiError) only when the project can't be read.
 */
export async function promoteStatus(deploymentId, opts = {}) {
  assertDeploymentId(deploymentId);
  const token = tokenFor(opts);
  const project = await getProject({ token });
  const req = project.lastAliasRequest;
  const forThis = req?.toDeploymentId === deploymentId;
  const current = forThis && requestedAfter(req, opts.prior);
  const jobStatus = current ? req.jobStatus : null;
  const prodIsThis = project.productionDeploymentId === deploymentId;
  const base = {
    deploymentId,
    productionDeploymentId: project.productionDeploymentId,
    jobStatus,
    ...(forThis && !current ? { priorJobStatus: req.jobStatus } : {}),
  };
  if (current && (jobStatus === "failed" || (jobStatus === "skipped" && !prodIsThis))) {
    return {
      ...base,
      state: "failed",
      reason:
        jobStatus === "failed"
          ? `Vercel could not move every alias to ${deploymentId}`
          : `Vercel skipped the promote of ${deploymentId}; production is ${project.productionDeploymentId ?? "unset"}`,
      failedAliases: await failedPromoteAliases(token),
    };
  }
  if (prodIsThis && (!forThis || ALIAS_JOB_DONE.has(req.jobStatus))) {
    return { ...base, state: "live" };
  }
  return { ...base, state: "pending" };
}

function nonNegative(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Reads promoteStatus (with `prior`, the alias request on record before the
// POST) until it is not pending or `timeoutMs` has passed (one read at least).
// A failed read counts as pending. `{last, readError}`.
async function awaitPromotion(deploymentId, token, { prior, timeoutMs, intervalMs, now, sleep }) {
  const deadline = now() + timeoutMs;
  let last = null;
  let readError = null;
  for (;;) {
    try {
      last = await promoteStatus(deploymentId, { token, prior });
      readError = null;
      if (last.state !== "pending") return { last, readError };
    } catch (err) {
      readError = err.message;
    }
    if (now() >= deadline) return { last, readError };
    await sleep(intervalMs);
  }
}

/**
 * Point drafto.eu at `deploymentId`, and confirm it. Refuses (ok:false,
 * nothing sent) unless Vercel names this project as the deployment's project
 * (a missing projectId is refused too) and it is production-target and READY. After Vercel accepts the request (201 / 202), reads promoteStatus
 * until it is live, failed, or `confirmTimeoutMs` (60 s) has passed:
 *   `{ok:true, status, confirmed:true}`                     drafto.eu serves it
 *   `{ok:false, accepted:true, pending:true, status, error}`  still moving: look
 *                                                            again with promoteStatus;
 *                                                            don't announce it
 *   `{ok:false, accepted:true, pending:false, status, error, failedAliases}`
 *                                                            Vercel's alias job failed
 * plus `jobStatus` and `productionDeploymentId` as last read. A request Vercel
 * refused is `{ok:false, status, error}`. Never throws for a remote failure.
 * Just before the POST it reads the project's last alias request, so a job an
 * earlier promote of the same deployment left on record (a retry's failed
 * first attempt) is never taken for this request's (promoteStatus `prior`).
 * When that read fails, no job for the deployment can be told apart from an
 * earlier one, so none is read as failed: the result is live or pending. An
 * unreadable project body counts as an unreadable project.
 * `dryRun` runs the checks only. `now` / `sleep` / `confirmIntervalMs` are for tests.
 */
export async function promote(deploymentId, opts = {}) {
  assertDeploymentId(deploymentId);
  const token = tokenFor(opts);
  const dryRun = Boolean(opts.dryRun);
  let dep;
  try {
    dep = await getDeployment(deploymentId, { token });
  } catch (err) {
    return { ok: false, status: err.status ?? null, error: err.message, dryRun };
  }
  const refusal =
    dep.projectId !== VERCEL_PROJECT_ID
      ? dep.projectId
        ? `deployment ${deploymentId} belongs to another project`
        : `Vercel did not say which project deployment ${deploymentId} belongs to (no projectId; the token's team may not own it)`
      : dep.target !== "production"
        ? `deployment ${deploymentId} is not a production-target deployment (target ${dep.target ?? "preview"})`
        : dep.state !== "READY"
          ? `deployment ${deploymentId} is ${dep.state}, not READY`
          : null;
  if (refusal) return { ok: false, status: null, error: refusal, dryRun };
  if (dryRun) return { ok: true, status: null, dryRun: true, deployment: dep };
  // The alias request on record before this one, by Vercel's own clock. An
  // unreadable project leaves its time unknown, so requestedAfter() counts no
  // job as this request's and a stale failure is never reported.
  let prior;
  let priorError = null;
  try {
    prior = (await getProject({ token })).lastAliasRequest;
  } catch (err) {
    prior = { requestedAt: null };
    priorError = err.message;
  }
  let status;
  try {
    ({ status } = await request(
      "POST",
      `/v10/projects/${VERCEL_PROJECT_ID}/promote/${deploymentId}`,
      { token, bodyOptional: true },
    ));
  } catch (err) {
    return { ok: false, status: err.status ?? null, error: err.message, dryRun: false };
  }
  const timeoutMs = nonNegative(opts.confirmTimeoutMs, CONFIRM_TIMEOUT_MS);
  const { last, readError } = await awaitPromotion(deploymentId, token, {
    prior,
    timeoutMs,
    intervalMs: nonNegative(opts.confirmIntervalMs, CONFIRM_INTERVAL_MS),
    now: opts.now ?? Date.now,
    sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  });
  if (last?.state === "live") return { ok: true, status, dryRun: false, confirmed: true };
  const accepted = `Vercel accepted the promote of ${deploymentId} (HTTP ${status})`;
  const seen = {
    jobStatus: last?.jobStatus ?? null,
    productionDeploymentId: last?.productionDeploymentId ?? null,
  };
  if (last?.state === "failed") {
    const names = last.failedAliases?.length
      ? `: ${last.failedAliases.map((a) => `${a.alias ?? "?"} (${a.status ?? "failed"})`).join(", ")}`
      : "";
    return {
      ok: false,
      accepted: true,
      pending: false,
      status,
      dryRun: false,
      ...seen,
      failedAliases: last.failedAliases,
      error: `${accepted}, but ${last.reason}${names}`,
    };
  }
  const priorNote = !last?.priorJobStatus
    ? ""
    : priorError
      ? `; Vercel reports alias job ${last.priorJobStatus} for it, which may be an earlier request's (the project could not be read before this one: ${priorError})`
      : `; Vercel still reports an earlier request's alias job for it (${last.priorJobStatus})`;
  const why =
    readError && !last
      ? `the project could not be read (${readError})`
      : `production is ${seen.productionDeploymentId ?? "unset"}, alias job ${seen.jobStatus ?? "not reported"}` +
        priorNote +
        (readError ? `; the last read failed (${readError})` : "");
  return {
    ok: false,
    accepted: true,
    pending: true,
    status,
    dryRun: false,
    ...seen,
    error: `${accepted}, but drafto.eu was not confirmed to serve it within ${Math.round(timeoutMs / 1000)}s: ${why}`,
  };
}

/** PATCH the project's auto-assignment. Returns `{autoAssignCustomDomains}` as Vercel echoes it. */
export async function setAutoAssign(value, opts = {}) {
  if (typeof value !== "boolean") throw new Error("setAutoAssign needs a boolean");
  const token = tokenFor(opts);
  const { data } = await request("PATCH", `/v9/projects/${VERCEL_PROJECT_ID}`, {
    token,
    body: { autoAssignCustomDomains: value },
    bodyOptional: true,
  });
  return {
    autoAssignCustomDomains:
      typeof data?.autoAssignCustomDomains === "boolean" ? data.autoAssignCustomDomains : value,
  };
}

/**
 * Make sure new production deployments stay staged. Reads the project; when
 * auto-assignment is on, turns it off and reads it back. `{wasOn, isOn}`;
 * with `dryRun` it only reports (`isOn` stays as read).
 */
export async function ensureStaged(opts = {}) {
  const token = tokenFor(opts);
  const before = await getProject({ token });
  if (!before.autoAssignCustomDomains) return { wasOn: false, isOn: false };
  if (opts.dryRun) return { wasOn: true, isOn: true, dryRun: true };
  await setAutoAssign(false, { token });
  const after = await getProject({ token });
  return { wasOn: true, isOn: after.autoAssignCustomDomains };
}

/**
 * The deployment drafto.eu serves now: `{sha, deploymentId}`, each null when
 * Vercel reports none or it can't be told. While Vercel's alias job for the
 * production target is still running, drafto.eu serves the deployment it moves
 * from, so that one is reported; after a failed job, which deployment serves
 * is unknown (both null).
 */
export async function currentProduction(opts = {}) {
  const token = tokenFor(opts);
  const project = await getProject({ token });
  const req = project.lastAliasRequest;
  const unknown = { sha: null, deploymentId: null };
  if (
    project.productionDeploymentId &&
    req?.toDeploymentId === project.productionDeploymentId &&
    !ALIAS_JOB_DONE.has(req.jobStatus)
  ) {
    if (req.jobStatus === "failed") return unknown;
    const from = req.fromDeploymentId;
    if (typeof from !== "string" || !DEPLOYMENT_ID_RE.test(from)) return unknown;
    const dep = await getDeployment(from, { token });
    return { sha: dep?.sha ?? null, deploymentId: from };
  }
  const deploymentId = project.productionDeploymentId ?? null;
  if (project.productionSha) return { sha: project.productionSha, deploymentId };
  if (!deploymentId) return unknown;
  const dep = await getDeployment(deploymentId, { token });
  return { sha: dep?.sha ?? null, deploymentId };
}

/** The commit SHA drafto.eu serves now, or null (see `currentProduction`). */
export async function currentProductionSha(opts = {}) {
  return (await currentProduction(opts)).sha;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const USAGE =
  "Usage: vercel-release.mjs <find --sha <sha>|status|promote --deployment <dpl_…> [--dry-run]|" +
  "promote-status --deployment <dpl_…>|ensure-staged [--dry-run]|current-sha>\n";

/** Runs one CLI subcommand. Resolves `{out, exitCode}`; throws on a usage or API error. */
export async function runCli(argv, opts = {}) {
  const [sub, ...rawRest] = argv;
  // parseFlags requires a value for every flag, so pull the bare boolean out.
  const dryRun = rawRest.includes("--dry-run");
  const rest = rawRest.filter((a) => a !== "--dry-run");
  const { flags, positional } = parseFlags(rest);
  if (positional.length > 0) throw new Error(`unexpected argument: ${positional[0]}`);
  if (dryRun && sub !== "promote" && sub !== "ensure-staged") {
    throw new Error("--dry-run is only valid with promote and ensure-staged");
  }
  switch (sub) {
    case "find": {
      if (!flags.sha) throw new Error("find requires --sha <sha>");
      const deployment = await findProductionDeploymentForSha(flags.sha, opts);
      return { out: { sha: flags.sha, deployment }, exitCode: 0 };
    }
    case "status": {
      const project = await getProject(opts);
      return {
        out: { projectId: VERCEL_PROJECT_ID, teamId: VERCEL_TEAM_ID, ...project },
        exitCode: 0,
      };
    }
    case "promote": {
      if (!flags.deployment) throw new Error("promote requires --deployment <dpl_…>");
      const result = await promote(flags.deployment, { ...opts, dryRun });
      return { out: { deploymentId: flags.deployment, ...result }, exitCode: result.ok ? 0 : 1 };
    }
    case "promote-status": {
      if (!flags.deployment) throw new Error("promote-status requires --deployment <dpl_…>");
      const result = await promoteStatus(flags.deployment, opts);
      return { out: result, exitCode: result.state === "live" ? 0 : 1 };
    }
    case "ensure-staged": {
      const result = await ensureStaged({ ...opts, dryRun });
      return { out: result, exitCode: !dryRun && result.isOn ? 1 : 0 };
    }
    case "current-sha":
      return { out: { sha: await currentProductionSha(opts) }, exitCode: 0 };
    case "--help":
    case "-h":
    case undefined:
      return { out: null, usage: USAGE, exitCode: 0 };
    default:
      throw new Error(`Unknown subcommand: ${sub}`);
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    ({ out, usage, exitCode }) => {
      if (usage) process.stdout.write(usage);
      if (out !== null && out !== undefined) {
        process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      }
      process.exitCode = exitCode;
    },
    (err) => {
      process.stderr.write(JSON.stringify({ error: redact(err.message) }) + "\n");
      process.exit(1);
    },
  );
}
