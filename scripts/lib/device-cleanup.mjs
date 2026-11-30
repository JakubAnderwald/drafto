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
//     attachment rows and content history):
//       (a) this run: notebooks and notes with a 10-digit word in their name
//           (the prompt asks for it last) inside the RUN_IDs the run handed
//           out. Only this run's own epochs match, so where the word sits
//           doesn't matter;
//       (b) stale: names ending in " <10–13 digits>" (the E2E timestamp
//           patterns, apps/web/e2e/helpers/e2e-patterns.ts) that nothing
//           touched for 24 h. Matching on the suffix alone is safe only
//           because the account is dedicated to the device lane: no person
//           and no other suite writes to it.
//     Trashed notes count too: trash is a flag on the row (notes.is_trashed),
//     and the select doesn't filter it.
//   - Attachment files first. The cascade removes a note's attachment rows,
//     not its objects in the attachments bucket, and the bucket's DELETE
//     policy only matches objects under a note that still exists. The web
//     app's orphan sweep (migration 20261113000002) runs from a Vercel cron
//     on the production deployment only, so nothing would ever remove them
//     on dev. So the files of every note about to go (its own delete or its
//     notebook's cascade) are removed through the Storage API, by the
//     attachments rows' file_path, while the note is still there. A note
//     whose files can't be removed keeps its row, and so does its notebook,
//     for a later run to retry: deleting the row first would strand them.
//     An object with no attachments row (an upload whose row never synced)
//     isn't seen and stays.
//   - Bounded: keyset pages of 1000 rows, at most 20 pages per table, deletes
//     in chunks of 100 ids, at most 500 rows deleted per call (the rest is
//     counted as `left` for the next run) and a total time cap.
//   - Never prints the password or a token. The password is read from the
//     account file in-process and travels only in the sign-in request's body.
//     Errors are fixed text and HTTP status codes, never a response body.

import { DEV_REF, PROD_REF } from "./device-lane.mjs";
import { parseEnvFile } from "./verify-lane.mjs";

export const DEV_ORIGIN = `https://${DEV_REF}.supabase.co`;
// packages/shared/src/constants.ts BUCKET_NAME (scripts don't import the TS package).
export const ATTACHMENTS_BUCKET = "attachments";
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const CLEANUP_LIMITS = Object.freeze({
  pageSize: 1000,
  maxPages: 20,
  deleteChunk: 100,
  maxDeletes: 500,
  timeoutMs: 2 * 60 * 1000,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A 10-digit word: whitespace or the name's edge on both sides.
const RUN_WORD_RE = /(?:^|\s)(\d{10})(?=\s|$)/g;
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

/** <name> has a 10-digit word (an epoch) inside [range.first, range.last]. */
export function inRunRange(name, range) {
  if (!range || typeof name !== "string") return false;
  for (const m of name.matchAll(RUN_WORD_RE)) {
    const epoch = Number(m[1]);
    if (epoch >= range.first && epoch <= range.last) return true;
  }
  return false;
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
  rows.truncated = true;
  return rows;
}

/**
 * The attachment files of <noteIds>: [{note, path}] from the attachments rows,
 * only paths in the note's own folder ({user}/{note}/{file}, the bucket's
 * convention). Throws CleanupError when the listing fails.
 */
async function listFiles(c, s, noteIds, errors) {
  if (noteIds.size === 0) return { files: [], complete: true };
  const rows = await listAll(c, s, "attachments", "id,note_id,file_path", errors);
  const files = [];
  for (const r of rows) {
    if (!noteIds.has(r.note_id) || typeof r.file_path !== "string") continue;
    const rest = r.file_path.startsWith(`${s.userId}/${r.note_id}/`)
      ? r.file_path.slice(s.userId.length + r.note_id.length + 2)
      : "";
    if (rest && !rest.includes("/")) files.push({ note: r.note_id, path: r.file_path });
  }
  return { files, complete: !rows.truncated };
}

/**
 * Remove <files> from the attachments bucket in chunks, before their notes'
 * rows go. Returns {removed, failed}: how many objects the Storage API says it
 * removed, and the notes whose files it couldn't (they must stay). A path
 * already gone is no failure.
 */
async function removeFiles(c, s, files, errors) {
  const failed = new Set();
  let removed = 0;
  for (let i = 0; i < files.length; i += c.limits.deleteChunk) {
    const chunk = files.slice(i, i + c.limits.deleteChunk);
    try {
      const data = await call(c, "remove attachment files", {
        method: "DELETE",
        path: `/storage/v1/object/${ATTACHMENTS_BUCKET}`,
        body: JSON.stringify({ prefixes: chunk.map((f) => f.path) }),
        token: s.token,
      });
      removed += Array.isArray(data) ? data.length : 0;
    } catch (err) {
      if (!(err instanceof CleanupError)) throw err;
      errors.push(err.message);
      for (const f of files.slice(i, err.message === "timed out" ? files.length : i + chunk.length))
        failed.add(f.note);
      if (err.message === "timed out") break;
    }
  }
  return { removed, failed };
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
 * @returns {Promise<{notebooks:number, notes:number, files:number, left:number,
 *   errors:string[], dryRun?:boolean, names?:{notebooks:string[], notes:string[]}}>}
 */
export async function cleanDeviceAccount(o, deps = {}) {
  const errors = [];
  const out = { notebooks: 0, notes: 0, files: 0, left: 0, errors };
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
    const notesIn = (notebookIds) => {
      const set = new Set(notebookIds);
      return notes.filter((n) => set.has(n.notebook_id)).map((n) => n.id);
    };
    if (o.dryRun) {
      const notebookIds = [...pick.runNotebooks, ...pick.staleNotebooks];
      const all = new Set([...notesIn(notebookIds), ...pick.runNotes, ...pick.staleNotes]);
      out.notebooks = notebookIds.length;
      out.notes = all.size;
      out.files = (await listFiles(c, session, all, errors)).files.length;
      if (o.names) {
        out.names = {
          notebooks: notebookIds.map((id) => nameOf.get(id)),
          notes: [...all].map((id) => nameOf.get(id)),
        };
      }
      log(
        `dry run: ${out.notebooks} notebooks, ${out.notes} notes and ${out.files} attachment files would go`,
      );
      return out;
    }
    // Budget: at most limits.maxDeletes rows asked for, notebooks first. A
    // chosen notebook's notes go with it (cascade) and aren't asked for.
    let budget = limits.maxDeletes;
    const take = (ids) => {
      const t = ids.slice(0, Math.max(0, budget));
      budget -= t.length;
      out.left += ids.length - t.length;
      return t;
    };
    let runNotebooks = take(pick.runNotebooks);
    let staleNotebooks = take(pick.staleNotebooks);
    // A cut-off notes listing can't say which notes (and files) a notebook
    // would take with it: then no notebook goes this time, and their slots go
    // back to the budget for notes, so a backlog still shrinks.
    if (notes.truncated) {
      out.left += runNotebooks.length + staleNotebooks.length;
      budget += runNotebooks.length + staleNotebooks.length;
      runNotebooks = [];
      staleNotebooks = [];
    }
    const cascading = new Set(notesIn([...runNotebooks, ...staleNotebooks]));
    const own = (ids) => ids.filter((id) => !cascading.has(id));
    let runNotes = take(own(pick.runNotes));
    let staleNotes = take(own(pick.staleNotes));
    // The files of every note about to go, while the notes still exist.
    const going = new Set([...cascading, ...runNotes, ...staleNotes]);
    let stuck = new Set();
    try {
      const { files, complete } = await listFiles(c, session, going, errors);
      const r = await removeFiles(c, session, files, errors);
      out.files = r.removed;
      // A cut-off listing may have missed some files: then nothing goes.
      stuck = complete ? r.failed : going;
    } catch (err) {
      if (!(err instanceof CleanupError)) throw err;
      errors.push(err.message);
      stuck = going;
    }
    if (stuck.size) {
      const held = new Set(notes.filter((n) => stuck.has(n.id)).map((n) => n.notebook_id));
      const keep = (ids) => {
        const kept = ids.filter((id) => !held.has(id) && !stuck.has(id));
        out.left += ids.length - kept.length;
        return kept;
      };
      runNotebooks = keep(runNotebooks);
      staleNotebooks = keep(staleNotebooks);
      runNotes = keep(runNotes);
      staleNotes = keep(staleNotes);
      log(`${stuck.size} notes kept: their attachment files weren't removed`);
    }
    const goneNotebooks = new Set([
      ...(await deleteIds(c, session, "notebooks", runNotebooks, null, errors)),
      ...(await deleteIds(c, session, "notebooks", staleNotebooks, cutoffIso, errors)),
    ]);
    // A deleted notebook took its notes with it (cascade); count them as gone.
    const goneNotes = new Set(notesIn([...goneNotebooks]));
    for (const id of await deleteIds(c, session, "notes", runNotes, null, errors))
      goneNotes.add(id);
    for (const id of await deleteIds(c, session, "notes", staleNotes, cutoffIso, errors))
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
      `removed ${out.notebooks} notebooks, ${out.notes} notes and ${out.files} attachment files` +
        (out.left ? `; ${out.left} left for the next run` : ""),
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
