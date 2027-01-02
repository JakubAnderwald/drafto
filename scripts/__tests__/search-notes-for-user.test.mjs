// Runs supabase/migrations/20270102000001_search_notes_for_user.sql, verbatim,
// in PGlite (Postgres compiled to WASM, in process) over stand-in notes and
// notebooks tables, and checks what public.search_notes_for_user matches. The
// MCP search_notes tool (apps/web/src/lib/api/mcp-tools.ts) calls it with a
// query LIKE-escaped by escapeLikePattern (apps/web/src/lib/search-query.ts);
// `escapeLike` below is the same transform, so these tests pin the SQL side of
// that contract. The dev live test (mcp-search) covers the real tables and
// the API roles.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS = path.join(REPO_ROOT, "supabase", "migrations");
const MIGRATION = path.join(MIGRATIONS, "20270102000001_search_notes_for_user.sql");

const USER_A = "00000000-0000-4000-8000-00000000000a";
const USER_B = "00000000-0000-4000-8000-00000000000b";
const NB_A = "10000000-0000-4000-8000-000000000001";
const NB_B = "10000000-0000-4000-8000-000000000002";
const NB_A_PATHS = "10000000-0000-4000-8000-000000000003";

let db;

const escapeLike = (q) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

const doc = (text) =>
  JSON.stringify([
    { id: "b", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }] },
  ]);

let seq = 0;
async function note(userId, notebookId, title, body, updatedAt) {
  seq += 1;
  const id = `20000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  await db.query(
    `insert into public.notes (id, user_id, notebook_id, title, content, updated_at)
     values ($1, $2, $3, $4, $5::jsonb, $6)`,
    [id, userId, notebookId, title, doc(body), updatedAt],
  );
  return id;
}

async function search(userId, query) {
  const res = await db.query(
    "select id, title, content_snippet from public.search_notes_for_user($1, $2)",
    [userId, escapeLike(query)],
  );
  return res.rows;
}

describe("search_notes_for_user (PGlite)", () => {
  const ids = {};

  before(async () => {
    db = new PGlite();
    // The Supabase API roles the migration revokes from and grants to.
    await db.exec("create role anon; create role authenticated; create role service_role;");
    await db.exec(`
      create table public.notebooks (id uuid primary key, user_id uuid not null, name text not null);
      create table public.notes (
        id uuid primary key,
        user_id uuid not null,
        notebook_id uuid not null references public.notebooks (id),
        title text not null,
        content jsonb,
        is_trashed boolean not null default false,
        trashed_at timestamptz,
        updated_at timestamptz not null default now()
      );
    `);
    await db.exec(readFileSync(MIGRATION, "utf8"));

    await db.query(
      "insert into public.notebooks (id, user_id, name) values ($1, $2, 'Recipes'), ($3, $4, 'Recipes')",
      [NB_A, USER_A, NB_B, USER_B],
    );
    ids.pancakes = await note(
      USER_A,
      NB_A,
      "Pancakes",
      `${"x".repeat(200)} mix flour and 100% butter then bake`,
      "2026-01-03",
    );
    ids.count = await note(USER_A, NB_A, "Count", "there are 1000 items and axb", "2026-01-04");
    ids.butterTitle = await note(USER_A, NB_A, "Butter list", "nothing here", "2020-01-01");
    ids.snake = await note(USER_A, NB_A, "Naming", "use a_b naming", "2026-01-02");
    ids.trail = await note(USER_A, NB_A, "path trail\\", "nothing", "2026-01-01");
    ids.other = await note(USER_B, NB_B, "Butter for B", "butter 100% a_b", "2026-02-01");

    // Bodies with characters that JSON escapes: a match must see the characters, not the escapes.
    await db.query("insert into public.notebooks (id, user_id, name) values ($1, $2, 'Paths')", [
      NB_A_PATHS,
      USER_A,
    ]);
    ids.winPath = await note(USER_A, NB_A_PATHS, "Windows", "open C:\\tmp\\logs now", "2025-06-01");
    ids.quoted = await note(USER_A, NB_A_PATHS, "Quote", 'she said "hi" there', "2025-06-02");
    ids.endSlash = await note(USER_A, NB_A_PATHS, "Folder", "saved in C:\\dir\\", "2025-05-01");
    ids.breaks = await note(USER_A, NB_A_PATHS, "Breaks", "one\nozzle\tarp\u000bend", "2025-04-01");
  });

  after(async () => {
    await db?.close();
  });

  it("matches body text and centres the snippet on the match", async () => {
    const rows = await search(USER_A, "flour");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.pancakes],
    );
    assert.match(rows[0].content_snippet, /mix flour and 100% butter/);
    // The snippet starts 40 characters before the match, not at the start of the text.
    assert.equal(rows[0].content_snippet.indexOf("flour"), 40);
  });

  it("ranks a title match above a newer content match", async () => {
    const rows = await search(USER_A, "butter");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.butterTitle, ids.pancakes],
    );
  });

  it("returns every note in a notebook whose name matches, newest first", async () => {
    const rows = await search(USER_A, "recipes");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.count, ids.pancakes, ids.snake, ids.trail, ids.butterTitle],
    );
  });

  it("treats % as a literal character", async () => {
    const rows = await search(USER_A, "100%");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.pancakes],
    );
    // The snippet un-escapes the query, so it still centres on "100%".
    assert.match(rows[0].content_snippet, /100% butter/);
    assert.deepEqual(
      (await search(USER_A, "%")).map((r) => r.id),
      [ids.pancakes],
    );
  });

  it("treats _ as a literal character", async () => {
    assert.deepEqual(
      (await search(USER_A, "a_b")).map((r) => r.id),
      [ids.snake],
    );
  });

  it("treats \\ as a literal character, a trailing one included", async () => {
    assert.deepEqual(
      (await search(USER_A, "trail\\")).map((r) => r.id),
      [ids.trail],
    );
    assert.deepEqual(await search(USER_A, "no such\\"), []);
  });

  it("matches a backslash that only the body holds, and centres the snippet on it", async () => {
    const rows = await search(USER_A, "C:\\tmp");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.winPath],
    );
    // The snippet shows the note's own text, not its JSON form.
    assert.equal(rows[0].content_snippet, "open C:\\tmp\\logs now");
  });

  it("matches a backslash or quote only where the body itself has one", async () => {
    // "trail\\" matches by title.
    assert.deepEqual(
      (await search(USER_A, "\\")).map((r) => r.id),
      [ids.trail, ids.winPath, ids.endSlash],
    );
    assert.deepEqual(
      (await search(USER_A, '"hi"')).map((r) => r.id),
      [ids.quoted],
    );
    // A body ending in `\` holds no quote, and nor do the ends of a text node.
    assert.deepEqual(
      (await search(USER_A, '"')).map((r) => r.id),
      [ids.quoted],
    );
    assert.deepEqual(await search(USER_A, 'now"'), []);
    const rows = await search(USER_A, "dir\\");
    assert.deepEqual(
      rows.map((r) => r.id),
      [ids.endSlash],
    );
    assert.equal(rows[0].content_snippet, "saved in C:\\dir\\");
  });

  it("doesn't match the letters of a JSON escape", async () => {
    // The body's JSON form reads `one\nozzle\tarp\u000bend`, which contains all of these.
    for (const q of ["nozzle", "tarp", "u000b", "000bend", "\\n"]) {
      assert.deepEqual(await search(USER_A, q), [], `query ${JSON.stringify(q)}`);
    }
    // `C:\tmp` holds a backslash and a "t", not a tab.
    assert.deepEqual(await search(USER_A, "\tmp"), []);
  });

  it("matches a line break, tab or other control character in the query", async () => {
    for (const q of ["one\nozzle", "\n", "ozzle\tarp", "\u000bend"]) {
      const rows = await search(USER_A, q);
      assert.deepEqual(
        rows.map((r) => r.id),
        [ids.breaks],
        `query ${JSON.stringify(q)}`,
      );
      assert.equal(rows[0].content_snippet, "one\nozzle\tarp\u000bend");
    }
  });

  it("finds no content in a note without any, and still matches its title", async () => {
    await db.query(
      `insert into public.notes (id, user_id, notebook_id, title, content)
       values ('30000000-0000-4000-8000-000000000001', $1, $2, 'Blank sheet', null)`,
      [USER_A, NB_A_PATHS],
    );
    const rows = await search(USER_A, "blank sheet");
    assert.deepEqual(
      rows.map((r) => r.content_snippet),
      [""],
    );
  });

  it("never returns another user's notes", async () => {
    for (const q of ["butter", "100%", "a_b", "recipes"]) {
      const rows = await search(USER_A, q);
      assert.ok(!rows.some((r) => r.id === ids.other), `query ${q} leaked user B's note`);
    }
    assert.deepEqual(
      (await search(USER_B, "butter")).map((r) => r.id),
      [ids.other],
    );
  });

  it("is executable by service_role and not by PUBLIC, anon or authenticated", async () => {
    const res = await db.query(
      `select r.rolname,
              has_function_privilege(r.rolname, 'public.search_notes_for_user(uuid, text)', 'execute') as can
         from pg_roles r
        where r.rolname in ('anon', 'authenticated', 'service_role')
        order by r.rolname`,
    );
    assert.deepEqual(
      res.rows.map((r) => [r.rolname, r.can]),
      [
        ["anon", false],
        ["authenticated", false],
        ["service_role", true],
      ],
    );
    const pub = await db.query(
      `select count(*)::int as n
         from pg_proc p, aclexplode(p.proacl) a
        where p.proname = 'search_notes_for_user' and a.grantee = 0`,
    );
    assert.equal(pub.rows[0].n, 0);
  });

  it("is security definer with a pinned search_path", async () => {
    const res = await db.query(
      "select prosecdef, proconfig from pg_proc where proname = 'search_notes_for_user'",
    );
    assert.equal(res.rows[0].prosecdef, true);
    assert.deepEqual(res.rows[0].proconfig, ["search_path=public, pg_catalog"]);
  });
});
