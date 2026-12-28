import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key",
  },
}));

const { mockReportError } = vi.hoisted(() => ({ mockReportError: vi.fn() }));
vi.mock("@/lib/report-error", () => ({ reportError: mockReportError }));

const mockGetUser = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({
    auth: { getUser: mockGetUser },
    from: mockFrom,
    rpc: mockRpc,
  }),
}));

vi.mock("next/headers", () => ({
  cookies: () => ({
    getAll: () => [],
    set: vi.fn(),
  }),
}));

const approvedProfile = {
  select: () => ({
    eq: () => ({
      single: () => Promise.resolve({ data: { is_approved: true }, error: null }),
    }),
  }),
};

function authenticateAs(userId: string) {
  mockGetUser.mockResolvedValue({
    data: { user: { id: userId, email: "test@test.com" } },
    error: null,
  });
  mockFrom.mockImplementation((table: string) => {
    if (table === "profiles") return approvedProfile;
    return {};
  });
}

describe("Search API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  describe("GET /api/notes/search", () => {
    it("returns 401 when not authenticated", async () => {
      mockGetUser.mockResolvedValue({ data: { user: null }, error: { message: "Not auth" } });

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search?q=test");
      const response = await GET(request);
      expect(response.status).toBe(401);
    });

    it("returns 400 when q parameter is missing", async () => {
      authenticateAs("user-1");

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search");
      const response = await GET(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain("required");
    });

    it("returns 400 when q parameter is empty", async () => {
      authenticateAs("user-1");

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search?q=   ");
      const response = await GET(request);
      expect(response.status).toBe(400);
    });

    it("returns 400 when q parameter exceeds 200 characters", async () => {
      authenticateAs("user-1");

      const longQuery = "a".repeat(201);
      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest(`http://localhost:3000/api/notes/search?q=${longQuery}`);
      const response = await GET(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain("200");
    });

    it("returns search results", async () => {
      authenticateAs("user-1");
      const searchResults = [
        {
          id: "note-1",
          title: "Test Note",
          notebook_id: "nb-1",
          is_trashed: false,
          trashed_at: null,
          updated_at: "2026-03-14T00:00:00Z",
          content_snippet: "some matching text",
        },
      ];
      mockRpc.mockResolvedValue({ data: searchResults, error: null });

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search?q=test");
      const response = await GET(request);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toHaveLength(1);
      expect(body[0].title).toBe("Test Note");
      expect(mockRpc).toHaveBeenCalledWith("search_notes", { search_query: "test" });
    });

    it("returns 500 on RPC error", async () => {
      authenticateAs("user-1");
      mockRpc.mockResolvedValue({ data: null, error: { message: "RPC failed" } });

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search?q=test");
      const response = await GET(request);
      expect(response.status).toBe(500);
      // Reported without the search text: no `extra` at all.
      expect(mockReportError).toHaveBeenCalledOnce();
      expect(mockReportError).toHaveBeenCalledWith({ message: "RPC failed" }, "api:notes-search");
    });

    it("does not report a successful search", async () => {
      authenticateAs("user-1");
      mockRpc.mockResolvedValue({ data: [], error: null });

      const { GET } = await import("@/app/api/notes/search/route");
      const request = new NextRequest("http://localhost:3000/api/notes/search?q=test");
      const response = await GET(request);
      expect(response.status).toBe(200);
      expect(mockReportError).not.toHaveBeenCalled();
    });

    describe("for the title an untitled note is shown with", () => {
      const untitledRow = {
        id: "note-untitled",
        title: "Untitled",
        notebook_id: "nb-1",
        is_trashed: false,
        trashed_at: null,
        updated_at: "2026-03-15T00:00:00+00:00",
      };
      const content = [{ type: "paragraph", content: [{ type: "text", text: "milk and eggs" }] }];
      const limit = vi.fn();
      const order = vi.fn(() => ({ limit }));
      const inTitles = vi.fn(() => ({ order }));
      const eqUser = vi.fn(() => ({ in: inTitles }));

      function search(query: string, headers: Record<string, string>) {
        return new NextRequest(
          `http://localhost:3000/api/notes/search?q=${encodeURIComponent(query)}`,
          { headers },
        );
      }

      beforeEach(() => {
        authenticateAs("user-1");
        mockFrom.mockImplementation((table: string) =>
          table === "profiles" ? approvedProfile : { select: () => ({ eq: eqUser }) },
        );
        mockRpc.mockResolvedValue({ data: [], error: null });
        limit.mockResolvedValue({ data: [{ ...untitledRow, content }], error: null });
      });

      it("adds the user's untitled notes in Polish, with a snippet and no content", async () => {
        const { GET } = await import("@/app/api/notes/search/route");
        const response = await GET(search("BEZ TYTUŁU", { cookie: "drafto_lang=pl" }));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual([
          { ...untitledRow, content_snippet: "milk and eggs" },
        ]);
        expect(eqUser).toHaveBeenCalledWith("user_id", "user-1");
        expect(inTitles).toHaveBeenCalledWith("title", ["Untitled", ""]);
        expect(order).toHaveBeenCalledWith("updated_at", { ascending: false });
        expect(limit).toHaveBeenCalledWith(50);
      });

      it("follows the browser's language when none was chosen", async () => {
        const { GET } = await import("@/app/api/notes/search/route");
        const response = await GET(search("bez", { "accept-language": "pl-PL,pl;q=0.9" }));

        expect(await response.json()).toHaveLength(1);
      });

      it("makes no second query in English", async () => {
        const { GET } = await import("@/app/api/notes/search/route");
        const headers = { cookie: "drafto_lang=en", "accept-language": "pl" };

        expect(await (await GET(search("Bez tytułu", headers))).json()).toEqual([]);
        expect(await (await GET(search("Untitled", headers))).json()).toEqual([]);
        expect(mockFrom).not.toHaveBeenCalledWith("notes");
      });

      it("makes no second query in Polish for any other text", async () => {
        const { GET } = await import("@/app/api/notes/search/route");
        const response = await GET(search("zakupy", { cookie: "drafto_lang=pl" }));

        expect(await response.json()).toEqual([]);
        expect(mockFrom).not.toHaveBeenCalledWith("notes");
      });

      it("fails the search when the untitled notes can't be read", async () => {
        limit.mockResolvedValue({ data: null, error: { message: "read failed" } });

        const { GET } = await import("@/app/api/notes/search/route");
        const response = await GET(search("bez", { cookie: "drafto_lang=pl" }));

        expect(response.status).toBe(500);
        expect(mockReportError).toHaveBeenCalledWith(
          { message: "read failed" },
          "api:notes-search",
        );
      });
    });
  });
});
