import { describe, expect, it } from "vitest";

import {
  SEARCH_RESULT_LIMIT,
  mergeUntitledNotes,
  untitledNoteResult,
  type SearchNoteResult,
} from "@/lib/search-results";

function row(id: string, title: string, day: number, snippet = ""): SearchNoteResult {
  return {
    id,
    title,
    notebook_id: "nb-1",
    is_trashed: false,
    trashed_at: null,
    updated_at: `2026-03-${String(day).padStart(2, "0")}T00:00:00+00:00`,
    content_snippet: snippet,
  };
}

const ids = (rows: SearchNoteResult[]) => rows.map(({ id }) => id);

describe("mergeUntitledNotes", () => {
  it("ranks untitled notes with the title matches, newest first, above the rest", () => {
    const matches = [
      row("title-new", "Bez cukru", 20),
      row("title-old", "Chleb bez glutenu", 5),
      row("notebook", "Plan", 25),
      row("text", "Lista", 28),
    ];
    const untitled = [row("untitled-new", "Untitled", 10), row("untitled-old", "", 1)];

    expect(ids(mergeUntitledNotes(matches, untitled, "BEZ"))).toEqual([
      "title-new",
      "untitled-new",
      "title-old",
      "untitled-old",
      "notebook",
      "text",
    ]);
  });

  it("lists an untitled note that also matched by its text once, as a title match", () => {
    const matches = [row("text", "Lista", 28), row("both", "Untitled", 3, "kawa bez mleka")];

    const merged = mergeUntitledNotes(matches, [row("both", "Untitled", 3, "kawa")], "bez");

    expect(ids(merged)).toEqual(["both", "text"]);
    expect(merged[0].content_snippet).toBe("kawa bez mleka");
  });

  it("compares times to the microsecond", () => {
    const at = (id: string, time: string) => ({ ...row(id, "Untitled", 1), updated_at: time });
    const untitled = [
      at("whole", "2026-03-01T10:00:00+00:00"),
      at("later", "2026-03-01T10:00:00.123457+00:00"),
      at("earlier", "2026-03-01T10:00:00.123456+00:00"),
    ];

    expect(ids(mergeUntitledNotes([], untitled, "bez"))).toEqual(["later", "earlier", "whole"]);
  });

  it("returns at most SEARCH_RESULT_LIMIT notes, dropping the lowest ranked", () => {
    const matches = Array.from({ length: 50 }, (_, i) => row(`text-${i}`, "Lista", 28));
    const untitled = Array.from({ length: 10 }, (_, i) => row(`untitled-${i}`, "Untitled", 1));

    const merged = mergeUntitledNotes(matches, untitled, "bez");

    expect(merged).toHaveLength(SEARCH_RESULT_LIMIT);
    expect(ids(merged).slice(0, 11)).toEqual([...ids(untitled), "text-0"]);
  });
});

describe("untitledNoteResult", () => {
  const note = { ...row("a", "Untitled", 1), content: null };

  it("cuts the snippet at 100 characters without splitting an emoji", () => {
    const text = `${"a".repeat(99)}😀tail`;
    const { content_snippet } = untitledNoteResult({ ...note, content: [{ text }] });

    expect(content_snippet).toBe(`${"a".repeat(99)}😀`);
  });

  it("has an empty snippet for a note without content", () => {
    expect(untitledNoteResult(note).content_snippet).toBe("");
  });
});
