import {
  blockNoteToMarkdown,
  markdownToBlockNote,
  contentToBlocknote,
  duplicateNotebookNameMessage,
} from "@drafto/shared";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/lib/supabase/database.types";
import { contentQuotaMessageFor } from "@/lib/api/content-quota";
import { findNotebookNameConflict } from "@/lib/api/notebook-name-conflict";
import { escapeLikePattern } from "@/lib/search-query";

/** A row of `search_notes_for_user` (supabase/migrations/20261218000001_search_notes_for_user.sql). */
interface SearchNoteForUserRow {
  id: string;
  title: string;
  notebook_id: string;
  is_trashed: boolean;
  trashed_at: string | null;
  updated_at: string;
  content_snippet: string | null;
}

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function err(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** The URL the sign-in messages point to: the settings page, where a user makes an API key. */
export const MCP_API_KEY_URL = "https://drafto.eu/settings";

/** What a key-less request that needs a key is told: the route's 401 and `signInRequired`. */
export const MCP_SIGN_IN_MESSAGE = `Sign in required: generate an API key at ${MCP_API_KEY_URL} and send it as "Authorization: Bearer <key>".`;

/**
 * What a tool returns when it runs without an API key. The route answers a key-less
 * `tools/call` with a 401 before any tool runs (ADR 0095), so this only guards against a
 * route change that lets one through.
 */
export function signInRequired(): ToolResult {
  return err(`Error: ${MCP_SIGN_IN_MESSAGE}`);
}

/**
 * The error for a notebook name the user already has (ADR-0097), or null when it is free.
 * A notebook never clashes with itself, so pass its id on a rename.
 */
async function notebookNameErr(
  supabase: SupabaseClient<Database>,
  userId: string,
  name: string,
  excludeId?: string,
): Promise<ToolResult | null> {
  const { duplicate, error } = await findNotebookNameConflict(supabase, userId, name, excludeId);
  if (error) return err(`Error: ${error.message}`);
  if (duplicate) return err(`Error: ${duplicateNotebookNameMessage(duplicate.name)}`);
  return null;
}

/** A failed note write: the content quota's own message (ADR 0090), or the database error. */
function writeErr(error: { message: string }): ToolResult {
  return err(`Error: ${contentQuotaMessageFor(error) ?? error.message}`);
}

export async function listNotebooks(
  supabase: SupabaseClient<Database>,
  userId: string,
): Promise<ToolResult> {
  const { data, error } = await supabase
    .from("notebooks")
    .select("id, name, created_at, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false });

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data, null, 2));
}

export async function listNotes(
  supabase: SupabaseClient<Database>,
  userId: string,
  notebookId: string,
): Promise<ToolResult> {
  const { data, error } = await supabase
    .from("notes")
    .select("id, title, created_at, updated_at")
    .eq("notebook_id", notebookId)
    .eq("user_id", userId)
    .eq("is_trashed", false)
    .order("updated_at", { ascending: false });

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data, null, 2));
}

export async function readNote(
  supabase: SupabaseClient<Database>,
  userId: string,
  noteId: string,
): Promise<ToolResult> {
  const { data: note, error } = await supabase
    .from("notes")
    .select("id, title, content, notebook_id, is_trashed, created_at, updated_at")
    .eq("id", noteId)
    .eq("user_id", userId)
    .single();

  if (error || !note) return err("Error: Note not found");

  const { data: notebook } = await supabase
    .from("notebooks")
    .select("name")
    .eq("id", note.notebook_id)
    .single();

  const blocks = contentToBlocknote(note.content);
  const contentMarkdown = blockNoteToMarkdown(blocks);

  const header = [
    `# ${note.title}`,
    ``,
    `- **Notebook**: ${notebook?.name ?? "Unknown"}`,
    `- **Created**: ${note.created_at}`,
    `- **Updated**: ${note.updated_at}`,
    `- **Trashed**: ${note.is_trashed ? "Yes" : "No"}`,
    ``,
    `---`,
    ``,
  ].join("\n");

  return ok(header + contentMarkdown);
}

export async function searchNotes(
  supabase: SupabaseClient<Database>,
  userId: string,
  query: string,
): Promise<ToolResult> {
  // search_notes_for_user mirrors the web's search_notes RPC (title, notebook name and content)
  // for an explicit user id, because this client is the service role and has no auth.uid(). It
  // takes a LIKE-escaped fragment, so `%`, `_` and `\` in the query match only themselves.
  // Not in the generated types — Database.Functions is Record<string, never>.
  const { data, error } = (await supabase.rpc(
    "search_notes_for_user" as never,
    {
      target_user_id: userId,
      search_query: escapeLikePattern(query),
    } as never,
  )) as { data: SearchNoteForUserRow[] | null; error: { message: string } | null };

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data ?? [], null, 2));
}

export async function createNotebook(
  supabase: SupabaseClient<Database>,
  userId: string,
  name: string,
): Promise<ToolResult> {
  const nameError = await notebookNameErr(supabase, userId, name);
  if (nameError) return nameError;

  const { data, error } = await supabase
    .from("notebooks")
    .insert({ user_id: userId, name: name.trim() })
    .select("id, name")
    .single();

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data, null, 2));
}

export async function createNote(
  supabase: SupabaseClient<Database>,
  userId: string,
  notebookId: string,
  title: string,
  contentMarkdown?: string,
): Promise<ToolResult> {
  const { data: notebook, error: nbError } = await supabase
    .from("notebooks")
    .select("id")
    .eq("id", notebookId)
    .eq("user_id", userId)
    .single();

  if (nbError || !notebook) return err("Error: Notebook not found");

  const content = contentMarkdown
    ? (markdownToBlockNote(contentMarkdown) as unknown as Json)
    : null;

  const { data: note, error } = await supabase
    .from("notes")
    .insert({ notebook_id: notebookId, user_id: userId, title: title.trim(), content })
    .select("id, title")
    .single();

  if (error) return writeErr(error);
  return ok(JSON.stringify(note, null, 2));
}

export async function updateNote(
  supabase: SupabaseClient<Database>,
  userId: string,
  noteId: string,
  title?: string,
  contentMarkdown?: string,
): Promise<ToolResult> {
  const update: Record<string, unknown> = {};
  if (title !== undefined) update.title = title.trim();
  if (contentMarkdown !== undefined)
    update.content = markdownToBlockNote(contentMarkdown) as unknown as Json;

  if (Object.keys(update).length === 0) return err("Error: No fields to update");

  const { data, error } = await supabase
    .from("notes")
    .update(update as Database["public"]["Tables"]["notes"]["Update"])
    .eq("id", noteId)
    .eq("user_id", userId)
    .select("id, title, updated_at")
    .single();

  if (error) return writeErr(error);
  return ok(JSON.stringify(data, null, 2));
}

export async function moveNote(
  supabase: SupabaseClient<Database>,
  userId: string,
  noteId: string,
  notebookId: string,
): Promise<ToolResult> {
  const { data: notebook, error: nbError } = await supabase
    .from("notebooks")
    .select("id")
    .eq("id", notebookId)
    .eq("user_id", userId)
    .single();

  if (nbError || !notebook) return err("Error: Target notebook not found");

  const { data, error } = await supabase
    .from("notes")
    .update({ notebook_id: notebookId })
    .eq("id", noteId)
    .eq("user_id", userId)
    .select("id, title, notebook_id")
    .single();

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data, null, 2));
}

export async function trashNote(
  supabase: SupabaseClient<Database>,
  userId: string,
  noteId: string,
): Promise<ToolResult> {
  const { data, error } = await supabase
    .from("notes")
    .update({ is_trashed: true, trashed_at: new Date().toISOString() })
    .eq("id", noteId)
    .eq("user_id", userId)
    .select("id, title")
    .single();

  if (error) return err(`Error: ${error.message}`);
  return ok(`Note "${data.title}" moved to trash.`);
}

export async function renameNotebook(
  supabase: SupabaseClient<Database>,
  userId: string,
  notebookId: string,
  name: string,
): Promise<ToolResult> {
  const trimmed = name.trim();
  if (trimmed.length === 0) return err("Error: Notebook name cannot be empty");

  // Owner-scoped existence check first: an UPDATE on a missing/not-owned row
  // affects 0 rows without raising a Supabase error, so check explicitly to
  // return a clear structured error rather than a misleading success.
  const { data: existing, error: lookupError } = await supabase
    .from("notebooks")
    .select("id")
    .eq("id", notebookId)
    .eq("user_id", userId)
    .single();

  if (lookupError || !existing) return err("Error: Notebook not found");

  const nameError = await notebookNameErr(supabase, userId, trimmed, notebookId);
  if (nameError) return nameError;

  const { data, error } = await supabase
    .from("notebooks")
    .update({ name: trimmed })
    .eq("id", notebookId)
    .eq("user_id", userId)
    .select("id, name")
    .single();

  if (error) return err(`Error: ${error.message}`);
  return ok(JSON.stringify(data, null, 2));
}

export async function deleteNotebook(
  supabase: SupabaseClient<Database>,
  userId: string,
  notebookId: string,
): Promise<ToolResult> {
  // Owner-scoped existence check first: a DELETE on a missing/not-owned row
  // affects 0 rows without raising a Supabase error, so check explicitly to
  // return a clear structured error rather than a misleading success.
  const { data: existing, error: lookupError } = await supabase
    .from("notebooks")
    .select("id, name")
    .eq("id", notebookId)
    .eq("user_id", userId)
    .single();

  if (lookupError || !existing) return err("Error: Notebook not found");

  // Mirror DELETE /api/notebooks/[id]: refuse if the notebook still holds
  // non-trashed notes, so an agent gets a clear refusal instead of a 500.
  const { count, error: countError } = await supabase
    .from("notes")
    .select("id", { count: "exact", head: true })
    .eq("notebook_id", notebookId)
    .eq("user_id", userId)
    .eq("is_trashed", false);

  if (countError) return err(`Error: ${countError.message}`);
  if (count && count > 0)
    return err("Error: Cannot delete notebook with notes. Move or trash its notes first.");

  const { error } = await supabase
    .from("notebooks")
    .delete()
    .eq("id", notebookId)
    .eq("user_id", userId);

  if (error) return err(`Error: ${error.message}`);
  return ok(`Notebook "${existing.name}" deleted.`);
}
