import { describe, expect, it } from "vitest";
import type { PluralMessage } from "../../src";
import { en } from "../../src/i18n/messages/en";
import { native as nativeEn } from "../../src/i18n/messages/en/native";
import { pl } from "../../src/i18n/messages/pl";
import { native as nativePl } from "../../src/i18n/messages/pl/native";

// `pnpm typecheck` already fails on a missing key. These cover what the types can't see.

type Message = string | PluralMessage;
type Catalogue = Readonly<Record<string, Message>>;

const CATALOGUES: { name: string; source: Catalogue; translation: Catalogue }[] = [
  { name: "shared", source: en, translation: pl },
  { name: "native", source: nativeEn, translation: nativePl },
];

function forms(message: Message): string[] {
  return typeof message === "string" ? [message] : Object.values(message);
}

function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name))].sort();
}

describe.each(CATALOGUES)("the $name catalogue", ({ source, translation }) => {
  const keys = Object.keys(source);

  it("has the same keys in both languages", () => {
    expect(Object.keys(translation).sort()).toEqual([...keys].sort());
  });

  it.each(keys)("%s has the same placeholders in both languages", (key) => {
    const message = source[key];
    const expected = placeholders(typeof message === "string" ? message : message.other);
    for (const form of forms(translation[key])) {
      // A plural form may spell its number out, so `count` may be missing from it.
      const optional = typeof message === "string" ? [] : ["count"];
      const found = placeholders(form);
      expect(expected).toEqual(expect.arrayContaining(found));
      expect([...found, ...optional]).toEqual(expect.arrayContaining(expected));
    }
  });

  it("has every Polish plural form", () => {
    const incomplete = keys.filter((key) => {
      const message = translation[key];
      return typeof message !== "string" && !(message.few && message.many);
    });
    expect(incomplete).toEqual([]);
  });

  it("has no empty texts", () => {
    const empty = keys.filter((key) =>
      [...forms(source[key]), ...forms(translation[key])].includes(""),
    );
    expect(empty).toEqual([]);
  });
});

it("the native catalogue replaces no shared text", () => {
  expect(Object.keys(nativeEn).filter((key) => key in en)).toEqual([]);
});
