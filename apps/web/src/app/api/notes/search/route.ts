import { type NextRequest } from "next/server";

import { UNTITLED_STORED_TITLES, queryMatchesUntitled } from "@drafto/shared";

import { getAuthenticatedUserFast, errorResponse, successResponse } from "@/lib/api/utils";
import { requestLocale } from "@/lib/i18n/config";
import { translatorFor } from "@/lib/i18n/server";
import { reportError } from "@/lib/report-error";
import { MAX_SEARCH_QUERY_LENGTH } from "@/lib/search-query";
import {
  SEARCH_RESULT_LIMIT,
  UNTITLED_NOTE_COLUMNS,
  mergeUntitledNotes,
  untitledNoteResult,
  type SearchNoteResult,
} from "@/lib/search-results";

export async function GET(request: NextRequest) {
  const { data: auth, error: authError } = await getAuthenticatedUserFast(request);
  if (authError) return authError;
  const { supabase, user } = auth;

  const q = request.nextUrl.searchParams.get("q")?.trim() ?? "";

  if (!q) {
    return errorResponse("Query parameter 'q' is required", 400);
  }

  if (q.length > MAX_SEARCH_QUERY_LENGTH) {
    return errorResponse(
      `Query parameter 'q' must be ${MAX_SEARCH_QUERY_LENGTH} characters or less`,
      400,
    );
  }

  // search_notes RPC not in generated types — Database.Functions is Record<string, never>
  const search = supabase.rpc(
    "search_notes" as never,
    {
      search_query: q,
    } as never,
  ) as unknown as PromiseLike<{
    data: SearchNoteResult[] | null;
    error: { message: string } | null;
  }>;

  // `search_notes` compares the stored title, so a query for the title an untitled note is shown
  // with in another language needs those notes added.
  const withUntitled = queryMatchesUntitled(q, translatorFor(requestLocale(request.headers)));
  const [{ data, error }, untitled] = await Promise.all([
    search,
    withUntitled
      ? supabase
          .from("notes")
          .select(UNTITLED_NOTE_COLUMNS)
          .eq("user_id", user.id)
          .in("title", UNTITLED_STORED_TITLES)
          .order("updated_at", { ascending: false })
          .limit(SEARCH_RESULT_LIMIT)
      : null,
  ]);

  const failure = error ?? untitled?.error;
  if (failure) {
    // No `extra`: the query is the user's search text, so the report doesn't add it. The server
    // SDK attaches the request URL to the event; `beforeSend` drops its query string
    // (`scrubSearchQuery`).
    reportError(failure, "api:notes-search");
    return errorResponse("Failed to search notes", 500);
  }

  if (!untitled?.data) return successResponse(data);
  return successResponse(mergeUntitledNotes(data ?? [], untitled.data.map(untitledNoteResult), q));
}
