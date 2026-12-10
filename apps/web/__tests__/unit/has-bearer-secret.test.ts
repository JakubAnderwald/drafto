import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { hasBearerSecret } from "@/lib/cron/has-bearer-secret";

const SECRET = "b".repeat(40);

function request(auth: string | null) {
  return new NextRequest("http://localhost:3000/api/cron/store-ratings", {
    method: "POST",
    headers: auth === null ? {} : { Authorization: auth },
  });
}

describe("hasBearerSecret", () => {
  it("accepts exactly `Bearer <secret>`", () => {
    expect(hasBearerSecret(request(`Bearer ${SECRET}`), SECRET)).toBe(true);
  });

  it.each([
    ["no Authorization header", null],
    ["a wrong secret of the same length", `Bearer ${"x".repeat(40)}`],
    ["a longer secret", `Bearer ${SECRET}x`],
    ["a shorter secret", `Bearer ${SECRET.slice(1)}`],
    ["the secret without Bearer", SECRET],
    ["a lowercase scheme", `bearer ${SECRET}`],
    ["an empty header", ""],
  ])("refuses %s", (_name, auth) => {
    expect(hasBearerSecret(request(auth), SECRET)).toBe(false);
  });

  it("refuses everything when the secret is empty", () => {
    expect(hasBearerSecret(request("Bearer "), "")).toBe(false);
    expect(hasBearerSecret(request(null), "")).toBe(false);
  });

  it("handles multi-byte characters without throwing", () => {
    expect(hasBearerSecret(request(`Bearer ${"é".repeat(20)}`), "e".repeat(40))).toBe(false);
  });
});
