// The device lane's clean-up of its dev account (ADR-0106, update 2026-11-28).
//
// Device runs sign in to a dev account of their own (FACTORY_DEVICE_ACCOUNT_FILE,
// ADR-0106 decision 5), and their flows leave notebooks and notes behind: a
// flow that fails before its own clean-up, or one whose clean-up only trashes
// its note. The web E2E purge (apps/web/e2e/purge.setup.ts) signs in as the web
// E2E user, so nothing ever cleaned this account. After a run, with its
// devices down, the supervisor (device-lane.mjs cleanUpRunData) calls
// cleanDeviceAccount; `device-lane.mjs cleanup --stale` does the stale half by
// hand.
//
//   - Dev only. The Supabase URL and anon key come from the build's dev
//     apps/mobile/.env. The URL must be exactly the dev project's
//     (huhzactreblzcogqkbsd.supabase.co), and nothing in the URL or the key may
//     name the prod project or drafto.eu. Anything else is refused before a
//     request is made.
//   - As the device account, never the service role: a GoTrue password grant,
//     then PostgREST calls with the account's own JWT, so RLS scopes every
//     read and delete to that account. Each query also filters user_id.
//   - What goes, mirroring apps/web/e2e/helpers/cleanup.ts (which relies on the
//     schema's `on delete cascade`: a notebook takes its notes, a note its
//     attachment rows and content history; their storage objects are removed
//     by the web app's daily orphan sweep, migration 20261113000002):
//       (a) this run: notebooks and notes named "<anything> <10-digit epoch>"
//           with the epoch inside the RUN_IDs the run handed out;
//       (b) stale: names ending in " <10–13 digits>" (the E2E timestamp
//           patterns, apps/web/e2e/helpers/e2e-patterns.ts) that nothing
//           touched for 24 h. Matching on the suffix alone is safe only
//           because the account is dedicated to the device lane: no person
//           and no other suite writes to it.
//     Trashed notes count too: trash is a flag on the row (notes.is_trashed),
//     and the select doesn't filter it.
//   - Bounded: keyset pages of 1000 rows, at most 20 pages per table, deletes
//     in chunks of 100 ids, at most 500 rows deleted per call (the rest is
//     counted as `left` for the next run) and a total time cap.
//   - Never prints the password or a token. The password is read from the
//     account file in-process and travels only in the sign-in request's body.
//     Errors are fixed text and HTTP status codes, never a response body.

import { DEV_REF, PROD_REF } from "./device-lane.mjs";
import { parseEnvFile } from "./verify-lane.mjs";

export const DEV_ORIGIN = `https://${DEV_REF}.supabase.co`;
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const CLEANUP_LIMITS = Object.freeze({
  pageSize: 1000,
  maxPages: 20,
  deleteChunk: 100,
  maxDeletes: 500,
  timeoutMs: 2 * 60 * 1000,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_NAME_RE = /^.+ (\d{10})$/s;
const STALE_NAME_RE = /^.+ \d{10,13}$/s;

// ── target ──────────────────────────────────────────────────────────────────

/** The `ref` claim of a JWT-shaped key, or null when it isn't one. */
function jwtRef(key) {
  const parts = String(key).split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof claims?.ref === "string" ? claims.ref : null;
  } catch {
    return null;
  }
}

/**
 * The dev project's origin and anon key from <envText> (apps/mobile/.env), or
 * {problem}. Only the dev project's own https origin passes; a prod ref or
 * drafto.eu in the URL, or a key issued for another project, is refused.
 */
export function supabaseTarget(envText) {
  const values = parseEnvFile(envText);
  const raw = String(values.EXPO_PUBLIC_SUPABASE_URL ?? "").trim();
  const anonKey = String(values.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();
  if (!raw) return { problem: "no-url" };
  if (!anonKey) return { problem: "no-anon-key" };
  if (raw.includes(PROD_REF) || /drafto\.eu/i.test(raw) || anonKey.includes(PROD_REF)) {
    return { problem: "prod" };
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { problem: "bad-url" };
  }
  if (
    u.protocol !== "https:" ||
    u.hostname !== `${DEV_REF}.supabase.co` ||
    u.port ||
    u.username ||
    u.password ||
    (u.pathname && u.pathname !== "/") ||
    u.search
  ) {
    return { problem: "not-dev" };
  }
  const ref = jwtRef(anonKey);
  if (ref !== null && ref !== DEV_REF) return { problem: "key-not-dev" };
  return { url: DEV_ORIGIN, anonKey };
}

// ── selection (pure) ────────────────────────────────────────────────────────

/** <name> ends with " <10-digit epoch>" inside [range.first, range.last]. */
export function inRunRange(name, range) {
  if (!range || typeof name !== "string") return false;
  const m = RUN_NAME_RE.exec(name);
  if (!m) return false;
  const epoch = Number(m[1]);
  return epoch >= range.first && epoch <= range.last;
}

/** <name> ends with " <10–13 digits>", an E2E timestamp (seconds or milliseconds). */
export function staleName(name) {
  return typeof name === "string" && STALE_NAME_RE.test(name);
}

function olderThan(iso, cutoffMs) {
  const t = Date.parse(String(iso ?? ""));
  return Number.isFinite(t) && t < cutoffMs;
}

/**
 * Which listed rows go. <range>: this run's RUN_IDs, or null; <stale>: also the
 * stale set, untouched since <cutoffMs>. A stale notebook with a note touched
 * since the cutoff stays, as in the web purge. Returns id lists; the run's ids
 * are deleted as they are, the stale ones again only if still past the cutoff.
 */
export function selectCleanup({ notebooks, notes }, { range, stale, cutoffMs }) {
  const runNotebooks = notebooks.filter((n) => inRunRange(n.name, range)).map((n) => n.id);
  const run = new Set(runNotebooks);
  const liveNotebooks = new Set(
    notes.filter((n) => !olderThan(n.updated_at, cutoffMs)).map((n) => n.notebook_id),
  );
  const staleNotebooks = stale
    ? notebooks
        .filter(
          (n) =>
            !run.has(n.id) &&
            staleName(n.name) &&
            olderThan(n.updated_at, cutoffMs) &&
            !liveNotebooks.has(n.id),
        )
        .map((n) => n.id)
    : [];
  const runNotes = notes.filter((n) => inRunRange(n.title, range)).map((n) => n.id);
  const runNoteSet = new Set(runNotes);
  const staleNotes = stale
    ? notes
        .filter(
          (n) => !runNoteSet.has(n.id) && staleName(n.title) && olderThan(n.updated_at, cutoffMs),
        )
        .map((n) => n.id)
    : [];
  return { runNotebooks, staleNotebooks, runNotes, staleNotes };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

class CleanupError extends Error {}

async function call(c, what, { method = "GET", path, body = undefined, token = null }) {
  if (c.nowMs() > c.deadline) throw new CleanupError("timed out");
  const headers = { apikey: c.anonKey, Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method === "DELETE") headers.Prefer = "return=representation";
  let res;
  try {
    res = await c.fetch(`${c.url}${path}`, { method, headers, body, signal: c.signal });
  } catch {
    throw new CleanupError(`${what}: ${c.signal?.aborted ? "timed out" : "network error"}`);
  }
  if (!res || !res.ok) throw new CleanupError(`${what}: HTTP ${res?.status ?? "?"}`);
  try {
    return await res.json();
  } catch {
    throw new CleanupError(`${what}: unreadable response`);
  }
}

async function signIn(c, account) {
  const r = await call(c, "sign-in", {
    method: "POST",
    path: "/auth/v1/token?grant_type=password",
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  const token = typeof r?.access_token === "string" ? r.access_token : "";
  const userId = typeof r?.user?.id === "string" ? r.user.id : "";
  if (!token || !UUID_RE.test(userId)) throw new CleanupError("sign-in: no session in the answer");
  return { token, userId };
}

/** Keyset pages by id, as the web purge does: rows written meanwhile can't shift a page. */
async function listAll(c, s, table, columns, errors) {
  const rows = [];
  let after = null;
  for (let page = 0; page < c.limits.maxPages; page++) {
    const q =
      `/rest/v1/${table}?select=${columns}&user_id=eq.${s.userId}` +
      `&order=id.asc&limit=${c.limits.pageSize}${after ? `&id=gt.${after}` : ""}`;
    const data = await call(c, `list ${table}`, { path: q, token: s.token });
    if (!Array.isArray(data)) throw new CleanupError(`list ${table}: unreadable response`);
    if (data.length === 0) return rows;
    const ok = data.filter((r) => r && typeof r === "object" && UUID_RE.test(String(r.id)));
    rows.push(...ok);
    if (ok.length !== data.length) throw new CleanupError(`list ${table}: unreadable row`);
    after = data[data.length - 1].id;
  }
  errors.push(`list ${table}: stopped after ${rows.length} rows`);
  return rows;
}

/** DELETE by id in chunks; returns the ids PostgREST says it deleted. Errors are collected. */
async function deleteIds(c, s, table, ids, cutoffIso, errors) {
  const deleted = [];
  for (let i = 0; i < ids.length; i += c.limits.deleteChunk) {
    const chunk = ids.slice(i, i + c.limits.deleteChunk);
    const past = cutoffIso ? `&updated_at=lt.${encodeURIComponent(cutoffIso)}` : "";
    const q = `/rest/v1/${table}?user_id=eq.${s.userId}&id=in.(${chunk.join(",")})${past}&select=id`;
    try {
      const data = await call(c, `delete ${table}`, { method: "DELETE", path: q, token: s.token });
      for (const r of Array.isArray(data) ? data : []) {
        if (UUID_RE.test(String(r?.id))) deleted.push(r.id);
      }
    } catch (err) {
      if (!(err instanceof CleanupError)) throw err;
      errors.push(err.message);
      if (err.message === "timed out") break;
    }
  }
  return deleted;
}

// ── the clean-up ────────────────────────────────────────────────────────────

/**
 * Remove the device account's test data (see the header).
 *
 * @param {object} o
 * @param {{email:string,password:string}} o.account the dedicated device account
 * @param {string} o.envText the build's dev apps/mobile/.env
 * @param {{first:number,last:number}|null} [o.range] this run's RUN_IDs
 * @param {boolean} [o.stale] also the stale set (older than 24 h)
 * @param {boolean} [o.dryRun] list, delete nothing
 * @param {boolean} [o.names] return the names of what goes (the CLI)
 * @param {number} [o.timeoutMs]
 * @param {object} [o.limits] CLEANUP_LIMITS overrides (tests)
 * @param {{fetch:Function, nowMs?:() => number, log?:(line:string) => void}} deps
 * @returns {Promise<{notebooks:number, notes:number, left:number, errors:string[],
 *   dryRun?:boolean, names?:{notebooks:string[], notes:string[]}}>}
 */
export async function cleanDeviceAccount(o, deps = {}) {
  const errors = [];
  const out = { notebooks: 0, notes: 0, left: 0, errors };
  if (o.dryRun) out.dryRun = true;
  const target = supabaseTarget(o.envText);
  if (target.problem) {
    errors.push(`refused: the env's Supabase target is not dev (${target.problem})`);
    return out;
  }
  if (!o.account?.email || !o.account?.password) {
    errors.push("no device account");
    return out;
  }
  if (typeof deps.fetch !== "function") {
    errors.push("no fetch");
    return out;
  }
  const nowMs = deps.nowMs ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const limits = { ...CLEANUP_LIMITS, ...(o.limits ?? {}) };
  const timeoutMs = o.timeoutMs ?? limits.timeoutMs;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  const c = {
    fetch: deps.fetch,
    nowMs,
    url: target.url,
    anonKey: target.anonKey,
    signal: abort.signal,
    deadline: nowMs() + timeoutMs,
    limits,
  };
  const cutoffMs = nowMs() - STALE_AFTER_MS;
  const cutoffIso = new Date(cutoffMs).toISOString();
  let session = null;
  try {
    session = await signIn(c, o.account);
    const notebooks = await listAll(c, session, "notebooks", "id,name,updated_at", errors);
    const notes = await listAll(c, session, "notes", "id,notebook_id,title,updated_at", errors);
    const pick = selectCleanup(
      { notebooks, notes },
      { range: o.range ?? null, stale: Boolean(o.stale), cutoffMs },
    );
    const nameOf = new Map([
      ...notebooks.map((n) => [n.id, String(n.name ?? "")]),
      ...notes.map((n) => [n.id, String(n.title ?? "")]),
    ]);
    const notebookIds = [...pick.runNotebooks, ...pick.staleNotebooks];
    if (o.dryRun) {
      const gone = new Set(notebookIds);
      const noteIds = [...pick.runNotes, ...pick.staleNotes];
      const cascaded = notes.filter((n) => gone.has(n.notebook_id)).map((n) => n.id);
      const all = new Set([...cascaded, ...noteIds]);
      out.notebooks = notebookIds.length;
      out.notes = all.size;
      if (o.names) {
        out.names = {
          notebooks: notebookIds.map((id) => nameOf.get(id)),
          notes: [...all].map((id) => nameOf.get(id)),
        };
      }
      log(`dry run: ${out.notebooks} notebooks and ${out.notes} notes would go`);
      return out;
    }
    // Budget: at most limits.maxDeletes rows asked for, notebooks first.
    let budget = limits.maxDeletes;
    const take = (ids) => {
      const t = ids.slice(0, Math.max(0, budget));
      budget -= t.length;
      out.left += ids.length - t.length;
      return t;
    };
    const goneNotebooks = new Set([
      ...(await deleteIds(c, session, "notebooks", take(pick.runNotebooks), null, errors)),
      ...(await deleteIds(c, session, "notebooks", take(pick.staleNotebooks), cutoffIso, errors)),
    ]);
    // A deleted notebook took its notes with it (cascade); count them as gone.
    const goneNotes = new Set(
      notes.filter((n) => goneNotebooks.has(n.notebook_id)).map((n) => n.id),
    );
    const still = (ids) => ids.filter((id) => !goneNotes.has(id));
    for (const id of await deleteIds(c, session, "notes", take(still(pick.runNotes)), null, errors))
      goneNotes.add(id);
    for (const id of await deleteIds(
      c,
      session,
      "notes",
      take(still(pick.staleNotes)),
      cutoffIso,
      errors,
    ))
      goneNotes.add(id);
    out.notebooks = goneNotebooks.size;
    out.notes = goneNotes.size;
    if (o.names) {
      out.names = {
        notebooks: [...goneNotebooks].map((id) => nameOf.get(id) ?? "(unnamed)"),
        notes: [...goneNotes].map((id) => nameOf.get(id) ?? "(untitled)"),
      };
    }
    log(
      `removed ${out.notebooks} notebooks and ${out.notes} notes` +
        (out.left ? `; ${out.left} left for the next run (the per-run cap)` : ""),
    );
  } catch (err) {
    if (!(err instanceof CleanupError)) throw err;
    errors.push(err.message);
    log(`stopped: ${err.message}`);
  } finally {
    clearTimeout(timer);
    // Revoke only this sign-in's refresh token (scope=local). Best effort.
    if (session) {
      try {
        await c.fetch(`${c.url}/auth/v1/logout?scope=local`, {
          method: "POST",
          headers: { apikey: c.anonKey, Authorization: `Bearer ${session.token}` },
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // The session expires on its own.
      }
    }
  }
  // A timeout repeats in every later step: say it once.
  out.errors = [...new Set(errors)];
  return out;
}
