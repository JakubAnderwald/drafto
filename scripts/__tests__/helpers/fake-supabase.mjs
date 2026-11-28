// A fake of the few Supabase endpoints device-cleanup.mjs calls, as an
// injected fetch: GoTrue's password grant and logout, and PostgREST's select
// and delete on notebooks and notes, with the filters the clean-up sends
// (user_id=eq, id=gt, id=in, updated_at=lt, order=id.asc, limit). A notebook's
// delete takes its notes with it, as the schema's `on delete cascade` does.
// Every request is recorded, so a test can check what was sent.

export const FAKE_USER_ID = "00000000-0000-4000-8000-000000000001";
export const FAKE_TOKEN = "fake-access-token-0123456789";

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function filterRows(rows, params) {
  let out = rows;
  for (const [key, value] of params) {
    if (key === "user_id" && value.startsWith("eq.")) {
      out = out.filter((r) => r.user_id === value.slice(3));
    } else if (key === "id" && value.startsWith("gt.")) {
      out = out.filter((r) => r.id > value.slice(3));
    } else if (key === "id" && value.startsWith("in.(")) {
      const ids = new Set(value.slice(4, -1).split(","));
      out = out.filter((r) => ids.has(r.id));
    } else if (key === "updated_at" && value.startsWith("lt.")) {
      const cutoff = Date.parse(value.slice(3));
      out = out.filter((r) => Date.parse(r.updated_at) < cutoff);
    }
  }
  return out;
}

/**
 * @param {object} o
 * @param {object[]} [o.notebooks] rows: {id, name, updated_at, user_id?}
 * @param {object[]} [o.notes] rows: {id, notebook_id, title, updated_at, user_id?, is_trashed?}
 * @param {string} o.email
 * @param {string} o.password
 * @param {(req: {method:string, url:URL}) => object|null} [o.onRequest] a response to send instead
 */
export function fakeSupabase({ notebooks = [], notes = [], email, password, onRequest } = {}) {
  const own = (r) => ({ user_id: FAKE_USER_ID, ...r });
  const db = { notebooks: notebooks.map(own), notes: notes.map(own) };
  const requests = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    requests.push({
      url: String(url),
      method,
      headers: { ...(init.headers ?? {}) },
      body: init.body,
    });
    const injected = onRequest?.({ method, url: u });
    if (injected) return injected;
    if (u.pathname === "/auth/v1/token") {
      const body = JSON.parse(init.body ?? "{}");
      if (body.email !== email || body.password !== password) {
        return response(400, {
          error: "invalid_grant",
          error_description: "Invalid login credentials",
        });
      }
      return response(200, {
        access_token: FAKE_TOKEN,
        refresh_token: "fake-refresh",
        user: { id: FAKE_USER_ID, email },
      });
    }
    if (u.pathname === "/auth/v1/logout") return response(204, null);
    const m = /^\/rest\/v1\/(notebooks|notes)$/.exec(u.pathname);
    if (!m) return response(404, { message: "not found" });
    if (init.headers?.Authorization !== `Bearer ${FAKE_TOKEN}`) return response(401, {});
    const table = m[1];
    const params = [...u.searchParams.entries()];
    if (method === "GET") {
      const limit = Number(u.searchParams.get("limit") ?? 1000);
      const columns = (u.searchParams.get("select") ?? "*").split(",");
      const rows = filterRows(db[table], params)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => Object.fromEntries(columns.map((c) => [c, r[c]])));
      return response(200, rows);
    }
    if (method === "DELETE") {
      const gone = filterRows(db[table], params);
      const ids = new Set(gone.map((r) => r.id));
      db[table] = db[table].filter((r) => !ids.has(r.id));
      if (table === "notebooks") db.notes = db.notes.filter((n) => !ids.has(n.notebook_id));
      return response(
        200,
        gone.map((r) => ({ id: r.id })),
      );
    }
    return response(405, {});
  };
  return { fetch, db, requests };
}

/** A uuid whose order follows <n>, for keyset paging. */
export function uuidFor(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}
