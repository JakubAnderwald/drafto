import { describe, expect, it } from "vitest";
import { createTranslator, englishTranslator, formatNoteCount, pluralCategory } from "../../src";
import { pl } from "../../src/i18n/messages/pl";

const polish = createTranslator("pl", pl);

describe("plural forms", () => {
  it.each([
    [0, "0 notatek"],
    [1, "1 notatka"],
    [2, "2 notatki"],
    [4, "4 notatki"],
    [5, "5 notatek"],
    [11, "11 notatek"],
    [12, "12 notatek"],
    [14, "14 notatek"],
    [21, "21 notatek"],
    [22, "22 notatki"],
    [25, "25 notatek"],
    [101, "101 notatek"],
    [112, "112 notatek"],
    [122, "122 notatki"],
  ])("Polish: %i → %s", (count, text) => {
    expect(formatNoteCount(count, polish)).toBe(text);
  });

  it("Polish uses `other` for a fraction", () => {
    expect(pluralCategory("pl", 1.5)).toBe("other");
  });

  it.each([
    [0, "0 notes"],
    [1, "1 note"],
    [2, "2 notes"],
    [21, "21 notes"],
  ])("English: %i → %s", (count, text) => {
    expect(formatNoteCount(count)).toBe(text);
    expect(formatNoteCount(count, englishTranslator)).toBe(text);
  });
});
