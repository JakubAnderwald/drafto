import { describe, expect, it } from "vitest";
import { secureCompare } from "@/lib/api/secure-compare";

const SECRET = "s".repeat(32);

describe("secureCompare", () => {
  it("accepts an identical string", () => {
    expect(secureCompare(SECRET, SECRET)).toBe(true);
  });

  it("accepts identical multi-byte strings", () => {
    expect(secureCompare("sécret-ü", "sécret-ü")).toBe(true);
  });

  it("refuses a different string of the same length", () => {
    expect(secureCompare("x".repeat(32), SECRET)).toBe(false);
  });

  it.each([
    ["a shorter string", SECRET.slice(1)],
    ["a longer string", `${SECRET}x`],
    ["a prefix of the secret", SECRET.slice(0, 8)],
  ])("refuses %s without throwing", (_name, provided) => {
    expect(() => secureCompare(provided, SECRET)).not.toThrow();
    expect(secureCompare(provided, SECRET)).toBe(false);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["an empty string", ""],
  ])("refuses %s as the provided value without throwing", (_name, provided) => {
    expect(() => secureCompare(provided, SECRET)).not.toThrow();
    expect(secureCompare(provided, SECRET)).toBe(false);
  });

  it("refuses everything when the expected value is empty", () => {
    expect(secureCompare("", "")).toBe(false);
    expect(secureCompare("anything", "")).toBe(false);
  });

  it("refuses a string of the same character count but a different byte length without throwing", () => {
    // "é" is 2 bytes in UTF-8, "e" is 1: equal `.length`, unequal buffers.
    expect("é".length).toBe("e".length);
    expect(() => secureCompare("é", "e")).not.toThrow();
    expect(secureCompare("é", "e")).toBe(false);
    expect(secureCompare("e", "é")).toBe(false);
  });
});
