import { describe, expect, it } from "vitest";

import { escapeLikePattern, MAX_SEARCH_QUERY_LENGTH } from "@/lib/search-query";

describe("escapeLikePattern", () => {
  it("leaves a query without wildcards unchanged", () => {
    expect(escapeLikePattern("meeting notes")).toBe("meeting notes");
  });

  it("escapes a percent sign", () => {
    expect(escapeLikePattern("100%")).toBe("100\\%");
  });

  it("escapes an underscore", () => {
    expect(escapeLikePattern("snake_case")).toBe("snake\\_case");
  });

  it("escapes a backslash once, not twice", () => {
    expect(escapeLikePattern("C:\\tmp")).toBe("C:\\\\tmp");
    expect(escapeLikePattern("\\%")).toBe("\\\\\\%");
  });

  it("escapes a trailing backslash, so the pattern can't end in a lone escape", () => {
    expect(escapeLikePattern("trail\\")).toBe("trail\\\\");
  });

  it("escapes every wildcard in a run of them", () => {
    expect(escapeLikePattern("%%__")).toBe("\\%\\%\\_\\_");
  });

  it("leaves `*`, quotes and non-ASCII text as they are", () => {
    expect(escapeLikePattern(`*'"zażółć 日本`)).toBe(`*'"zażółć 日本`);
  });

  it("returns an empty string for an empty query", () => {
    expect(escapeLikePattern("")).toBe("");
  });
});

describe("MAX_SEARCH_QUERY_LENGTH", () => {
  it("is 200", () => {
    expect(MAX_SEARCH_QUERY_LENGTH).toBe(200);
  });
});
