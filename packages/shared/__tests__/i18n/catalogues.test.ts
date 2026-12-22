import { describe, expect, it } from "vitest";
import type { MessageKey, PluralMessage } from "../../src";
import { en } from "../../src/i18n/messages/en";
import { pl } from "../../src/i18n/messages/pl";

// `pnpm typecheck` already fails on a missing key. These cover what the types can't see.

type Message = string | PluralMessage;

const KEYS = Object.keys(en) as MessageKey[];

function forms(message: Message): string[] {
  return typeof message === "string" ? [message] : Object.values(message);
}

function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name))].sort();
}

describe("message catalogues", () => {
  it("have the same keys", () => {
    expect(Object.keys(pl).sort()).toEqual([...KEYS].sort());
  });

  it.each(KEYS)("%s has the same placeholders in both languages", (key) => {
    const source: Message = en[key];
    const expected = placeholders(typeof source === "string" ? source : source.other);
    for (const form of forms(pl[key])) {
      // A plural form may spell its number out, so `count` may be missing from it.
      const optional = typeof source === "string" ? [] : ["count"];
      const found = placeholders(form);
      expect(expected).toEqual(expect.arrayContaining(found));
      expect([...found, ...optional]).toEqual(expect.arrayContaining(expected));
    }
  });

  it("have every Polish plural form", () => {
    const incomplete = KEYS.filter((key) => {
      const message: Message = pl[key];
      return typeof message !== "string" && !(message.few && message.many);
    });
    expect(incomplete).toEqual([]);
  });

  it("have no empty texts", () => {
    const empty = KEYS.filter((key) => [...forms(en[key]), ...forms(pl[key])].includes(""));
    expect(empty).toEqual([]);
  });
});
