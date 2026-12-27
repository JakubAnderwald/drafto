import { describe, expect, it } from "vitest";

import { buildPlaceholderCss } from "../src/editor/placeholder-css";

describe("buildPlaceholderCss", () => {
  it("sets the empty editor's text, with its Polish letters escaped", () => {
    expect(buildPlaceholderCss("Napisz coś…")).toBe(
      '.is-editor-empty:first-child::before { content: "Napisz co\\15b \\2026 "; }',
    );
  });

  it("escapes quotes, so the text can't end the rule", () => {
    expect(buildPlaceholderCss('a"b')).toContain('"a\\22 b"');
  });
});
