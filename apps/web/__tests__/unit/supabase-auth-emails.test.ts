import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EMAIL_COLORS } from "@/lib/email/layout";
import { SAVED_LANGUAGE_KEY } from "@/lib/i18n/saved-language";

// The auth emails are Go templates Supabase renders, so the app's own tests never run them. This
// checks what a mistake would break without a word: a language condition that no longer matches
// the key the app saves, or a link or code missing in one language.
const SUPABASE_DIR = path.resolve(__dirname, "../../../../supabase");
const CONDITION = `eq (printf "%v" .Data.${SAVED_LANGUAGE_KEY}) "pl"`;
// Only these two conditions count as a choice. Any other one stays in the text and fails the tests.
const CHOICE = new RegExp(
  String.raw`\{\{ if (?:\$pl|${CONDITION.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}) \}\}([\s\S]*?)\{\{ else \}\}([\s\S]*?)\{\{ end \}\}`,
  "g",
);

function render(template: string, language: "en" | "pl"): string {
  return template.replace(CHOICE, (_match, polish: string, english: string) =>
    language === "pl" ? polish : english,
  );
}

const config = readFileSync(path.join(SUPABASE_DIR, "config.toml"), "utf8");

describe.each([
  ["confirmation", [".ConfirmationURL"], "Confirm your Drafto account"],
  ["recovery", [".ConfirmationURL"], "Reset your Drafto password"],
  ["magic-link", [".ConfirmationURL", ".Token"], "Your Drafto sign-in link"],
  ["reauthentication", [".Token"], "Confirm your Drafto identity"],
])("the %s email", (name, variables, englishSubject) => {
  const template = readFileSync(path.join(SUPABASE_DIR, "templates", `${name}.html`), "utf8");
  const subject = config
    .split("\n")
    .find((line) => line.startsWith("subject = '") && line.includes(englishSubject));

  it("chooses the language by the key the app saves", () => {
    expect(template.startsWith(`{{- $pl := ${CONDITION} -}}`)).toBe(true);
    expect(subject).toContain(`{{ if ${CONDITION} }}`);
  });

  it.each(["en", "pl"] as const)("is complete in %s", (language) => {
    const html = render(template, language).replace(/^\{\{-.*-\}\}/, "");
    expect(html).toContain(`<html lang="${language}">`);
    const used = [...html.matchAll(/\{\{ (.*?) \}\}/g)].map((match) => match[1]);
    expect([...new Set(used)].sort()).toEqual([...variables].sort());
  });

  it("says everything twice, once per language", () => {
    const choices = [...template.matchAll(CHOICE)];
    expect(choices.length).toBeGreaterThan(3);
    for (const [, polish, english] of choices) expect(polish.trim()).not.toBe(english.trim());
    // No sentence is left outside a choice: only the footer's brand and address.
    const shared = template
      .replace(CHOICE, "")
      .replace(/<[^>]+>|\{\{.*?\}\}/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    expect(shared).toBe("Drafto · drafto.eu");
  });

  it("uses the palette of Drafto's other emails", () => {
    const palette = new Set(Object.values(EMAIL_COLORS).map((color) => color.toLowerCase()));
    palette.add("#ffffff");
    const colors = template.match(/#[0-9a-f]{6}\b/gi) ?? [];
    expect(colors.filter((color) => !palette.has(color.toLowerCase()))).toEqual([]);
  });
});
