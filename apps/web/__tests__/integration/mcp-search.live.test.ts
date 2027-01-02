/**
 * @vitest-environment node
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { searchNotes } from "@/lib/api/mcp-tools";
import type { Database, Json } from "@/lib/supabase/database.types";

/**
 * Live check of the MCP `search_notes` tool (`searchNotes`) and the
 * `search_notes_for_user` RPC behind it against the DEV Supabase project. Two
 * throwaway users get notebooks and notes, then user A's search must:
 *   - find a note by a word only in its body, with the word in the snippet;
 *   - find a notebook's notes by the notebook's name;
 *   - rank a title match above a content match;
 *   - treat `%`, `_` and `\` in the query as literal characters, a trailing
 *     `\` and one that only a note's body holds included;
 *   - match a body's own characters, never the letters of a JSON escape;
 *   - never return user B's notes.
 * The RPC takes a user id and is `security definer`, so it must refuse the
 * anon key and a signed-in user with permission denied (42501).
 *
 * Opt-in: it only runs when `NEXT_PUBLIC_SUPABASE_ANON_KEY` and
 * `SUPABASE_SERVICE_ROLE_KEY` are exported and `NEXT_PUBLIC_SUPABASE_URL`'s
 * origin is exactly the dev project over HTTPS. Vitest does not load
 * `.env.local`, so a plain `pnpm test` skips it. It refuses any other project
 * or a plain-http origin, so it can never touch production or send the key in
 * cleartext.
 *
 * Run it with `pnpm test:live:supabase -- --only mcp-search`, which reads the
 * keys from this machine's files and sets `DRAFTO_LIVE_REQUIRED=1`, so a
 * missing key fails the run instead of skipping it. Both users are deleted in
 * `afterAll`, which cascades their notebooks and notes. A deletion that fails
 * fails the run and names the user ids left on dev, to delete by hand.
 * Creating the users fires the dev project's new-signup webhook, if dev has
 * one configured.
 */

const DEV_PROJECT_REF = "huhzactreblzcogqkbsd";
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

function isDevProject(url: string): boolean {
  try {
    return new URL(url).origin === `https://${DEV_PROJECT_REF}.supabase.co`;
  } catch {
    return false;
  }
}

const canRun = anonKey !== "" && serviceRoleKey !== "" && isDevProject(supabaseUrl);

// `pnpm test:live:supabase` (scripts/run-dev-live-tests.mjs) sets
// DRAFTO_LIVE_REQUIRED=1. There a skip would read as a pass, so a run that
// can't reach dev fails instead, naming the variables (never their values).
const liveRequired = process.env.DRAFTO_LIVE_REQUIRED === "1";

function missingVars(): string[] {
  const missing: string[] = [];
  if (supabaseUrl === "") missing.push("NEXT_PUBLIC_SUPABASE_URL");
  else if (!isDevProject(supabaseUrl))
    missing.push(`NEXT_PUBLIC_SUPABASE_URL (not https://${DEV_PROJECT_REF}.supabase.co)`);
  if (anonKey === "") missing.push("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (serviceRoleKey === "") missing.push("SUPABASE_SERVICE_ROLE_KEY");
  return missing;
}

it.runIf(liveRequired && !canRun)(
  "has what it needs to run against the dev project (DRAFTO_LIVE_REQUIRED=1)",
  () => {
    assert.fail(
      `DRAFTO_LIVE_REQUIRED=1, but the live test can't run. Missing or wrong: ${missingVars().join(", ")}`,
    );
  },
);

/** One row of the tool's JSON answer: the columns `search_notes_for_user` returns. */
interface SearchRow {
  id: string;
  title: string;
  notebook_id: string;
  is_trashed: boolean;
  trashed_at: string | null;
  updated_at: string;
  content_snippet: string | null;
}

interface LiveUser {
  id: string;
  email: string;
  password: string;
}

type RpcResult = { data: unknown; error: { code: string; message: string } | null };

/** A BlockNote document of one paragraph holding <text>. */
function paragraph(text: string): Json {
  return [
    {
      id: randomUUID(),
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text, styles: {} }],
      children: [],
    },
  ];
}

describe.skipIf(!canRun)("searchNotes (live, dev project)", () => {
  // Unique per run, so every search below matches only the notes made here.
  const tag = randomBytes(4).toString("hex");
  const bodyWord = `body${tag}`;
  const notebookWord = `nbk${tag}`;
  const rankWord = `rank${tag}`;

  let admin: SupabaseClient<Database>;
  const createdUserIds: string[] = [];
  let userA: LiveUser;
  let userB: LiveUser;

  const a = {
    bodyNote: "",
    notebookId: "",
    inNotebook: [] as string[],
    titleMatch: "",
    contentMatch: "",
    percent: "",
    thousand: "",
    underscore: "",
    lookalike: "",
    backslash: "",
    windowsPath: "",
    quoted: "",
    endsInBackslash: "",
    lineBreak: "",
  };
  const bNoteIds: string[] = [];

  async function createUser(label: string): Promise<LiveUser> {
    const email = `mcp-search-live+${label}-${Date.now()}-${randomUUID().slice(0, 8)}@example.com`;
    const password = randomUUID();
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(error).toBeNull();
    const id = data.user!.id;
    createdUserIds.push(id);

    const { error: approveError } = await admin
      .from("profiles")
      .update({ is_approved: true })
      .eq("id", id);
    expect(approveError).toBeNull();
    return { id, email, password };
  }

  async function createNotebook(userId: string, name: string): Promise<string> {
    const { data, error } = await admin
      .from("notebooks")
      .insert({ user_id: userId, name })
      .select("id")
      .single();
    expect(error).toBeNull();
    return data!.id;
  }

  async function createNote(
    userId: string,
    notebookId: string,
    title: string,
    body: string,
    updatedAt?: string,
  ): Promise<string> {
    const { data, error } = await admin
      .from("notes")
      .insert({
        user_id: userId,
        notebook_id: notebookId,
        title,
        content: paragraph(body),
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      })
      .select("id")
      .single();
    expect(error).toBeNull();
    return data!.id;
  }

  /** User A's results for <query>, through the MCP tool. */
  async function searchAsA(query: string): Promise<SearchRow[]> {
    const result = await searchNotes(admin, userA.id, query);
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    const rows: unknown = JSON.parse(result.content[0].text);
    expect(Array.isArray(rows)).toBe(true);
    return rows as SearchRow[];
  }

  const idsOf = (rows: SearchRow[]) => rows.map((row) => row.id);

  beforeAll(async () => {
    admin = createClient<Database>(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { "x-drafto-client": "web-mcp" } },
    });

    userA = await createUser("a");
    userB = await createUser("b");

    const general = await createNotebook(userA.id, `MCP search live ${tag}`);
    a.bodyNote = await createNote(userA.id, general, "Plain title", `The quick ${bodyWord} fox`);

    a.notebookId = await createNotebook(userA.id, `Projects ${notebookWord}`);
    a.inNotebook = [
      await createNote(userA.id, a.notebookId, "First in notebook", "Nothing to see"),
      await createNote(userA.id, a.notebookId, "Second in notebook", "Nothing here either"),
    ];

    // The title match is older, so updated_at alone would put it last.
    a.titleMatch = await createNote(
      userA.id,
      general,
      `${rankWord} in the title`,
      "No token in this body",
      "2020-01-01T00:00:00Z",
    );
    a.contentMatch = await createNote(
      userA.id,
      general,
      "Token only in the body",
      `Mentions ${rankWord} in passing`,
    );

    a.percent = await createNote(userA.id, general, "Percent", "Scored 100% on the test");
    a.thousand = await createNote(userA.id, general, "Thousand", "Scored 1000 on the test");
    a.underscore = await createNote(userA.id, general, "Underscore", "The a_b variable");
    a.lookalike = await createNote(userA.id, general, "Lookalike", "The axb variable");
    a.backslash = await createNote(userA.id, general, "Backslash", "A path ending trail\\ here");
    // A text node's JSON form doubles a backslash and escapes a quote or a line
    // break; the search must match the note's own text.
    a.windowsPath = await createNote(
      userA.id,
      general,
      "Windows path",
      "Logs live in C:\\tmp\\logs today",
    );
    a.quoted = await createNote(userA.id, general, "Quoted", 'She said "hi" and left');
    a.endsInBackslash = await createNote(userA.id, general, "Folder", "Saved in C:\\dir\\");
    a.lineBreak = await createNote(userA.id, general, "Line break", "First line\nozzle second");

    // User B matches every token query A runs; none of it may reach A's results.
    const bNotebook = await createNotebook(userB.id, `Projects ${notebookWord}`);
    bNoteIds.push(
      await createNote(userB.id, bNotebook, `${rankWord} of user B`, `B's ${bodyWord} note`),
      await createNote(userB.id, bNotebook, "B percent", "Scored 100% with a_b and trail\\ too"),
    );
  }, 120_000);

  afterAll(async () => {
    if (!admin) return;
    // Try every user, then fail the run if any is left on dev.
    const leftOver: string[] = [];
    for (const id of createdUserIds) {
      try {
        const { error } = await admin.auth.admin.deleteUser(id);
        if (error) throw error;
      } catch (error) {
        console.warn(`[mcp-search.live] cleanup of ${id} failed:`, error);
        leftOver.push(id);
      }
    }
    if (leftOver.length > 0) {
      throw new Error(
        `[mcp-search.live] could not delete dev user(s) ${leftOver.join(", ")}; delete them by hand`,
      );
    }
  }, 60_000);

  it("finds a note by a word only in its body, with the word in the snippet", async () => {
    const rows = await searchAsA(bodyWord);
    const hit = rows.find((row) => row.id === a.bodyNote);
    expect(hit, `no ${bodyWord} hit in ${JSON.stringify(rows)}`).toBeDefined();
    expect(hit!.content_snippet).toContain(bodyWord);
  }, 30_000);

  it("finds a notebook's notes by the notebook's name", async () => {
    const rows = await searchAsA(notebookWord);
    expect(idsOf(rows).sort()).toEqual([...a.inNotebook].sort());
    for (const row of rows) expect(row.notebook_id).toBe(a.notebookId);
  }, 30_000);

  it("ranks a title match above a newer content match", async () => {
    const ids = idsOf(await searchAsA(rankWord));
    expect(ids).toContain(a.titleMatch);
    expect(ids).toContain(a.contentMatch);
    expect(ids.indexOf(a.titleMatch)).toBeLessThan(ids.indexOf(a.contentMatch));
  }, 30_000);

  it("treats % and _ in the query as literal characters", async () => {
    const percent = idsOf(await searchAsA("100%"));
    expect(percent).toContain(a.percent);
    expect(percent).not.toContain(a.thousand);

    const underscore = idsOf(await searchAsA("a_b"));
    expect(underscore).toContain(a.underscore);
    expect(underscore).not.toContain(a.lookalike);
  }, 30_000);

  it("answers a query ending in a backslash without an error", async () => {
    const ids = idsOf(await searchAsA("trail\\"));
    expect(ids).toContain(a.backslash);
  }, 30_000);

  it("finds a backslash that only a note's body holds", async () => {
    const rows = await searchAsA("C:\\tmp");
    expect(idsOf(rows)).toEqual([a.windowsPath]);
  }, 30_000);

  it("matches a backslash or quote only where the body itself has one", async () => {
    const ids = idsOf(await searchAsA("\\"));
    expect(ids).toContain(a.backslash);
    expect(ids).toContain(a.windowsPath);
    expect(ids).not.toContain(a.quoted);
    expect(idsOf(await searchAsA('"hi"'))).toEqual([a.quoted]);
  }, 30_000);

  it("doesn't match a quote in a body that only ends in a backslash", async () => {
    expect(idsOf(await searchAsA('"'))).toEqual([a.quoted]);
    expect(idsOf(await searchAsA("dir\\"))).toEqual([a.endsInBackslash]);
  }, 30_000);

  it("matches a line break, and not the letters of its JSON escape", async () => {
    expect(idsOf(await searchAsA("nozzle"))).toEqual([]);
    const rows = await searchAsA("line\nozzle");
    expect(idsOf(rows)).toEqual([a.lineBreak]);
    expect(rows[0].content_snippet).toBe("First line\nozzle second");
  }, 30_000);

  it("never returns another user's notes", async () => {
    for (const query of [bodyWord, notebookWord, rankWord, "100%", "a_b", "trail\\", "\\"]) {
      const ids = idsOf(await searchAsA(query));
      for (const id of bNoteIds) expect(ids, `user B's note in A's "${query}"`).not.toContain(id);
    }
  }, 60_000);

  it("refuses the RPC to the anon key and to a signed-in user", async () => {
    const args = { target_user_id: userA.id, search_query: bodyWord };

    const anon = createClient<Database>(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    // search_notes_for_user isn't in the generated types: Database.Functions lacks it.
    const asAnon = (await anon.rpc("search_notes_for_user" as never, args as never)) as RpcResult;
    expect(asAnon.error?.code, JSON.stringify(asAnon)).toBe("42501");
    expect(asAnon.data).toBeNull();

    const signedIn = createClient<Database>(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: session, error: signInError } = await signedIn.auth.signInWithPassword({
      email: userA.email,
      password: userA.password,
    });
    expect(signInError).toBeNull();
    expect(session.session).not.toBeNull();
    const asUser = (await signedIn.rpc(
      "search_notes_for_user" as never,
      args as never,
    )) as RpcResult;
    expect(asUser.error?.code, JSON.stringify(asUser)).toBe("42501");
    expect(asUser.data).toBeNull();
  }, 30_000);
});
