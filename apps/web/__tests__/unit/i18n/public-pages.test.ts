import { describe, expect, it } from "vitest";
import { publicPageAt, publicPageRenderedAt, publicPath } from "@/lib/i18n/public-pages";

describe("public page addresses", () => {
  it("finds the page and language of an address", () => {
    expect(publicPageAt("/")).toEqual({ page: "home", locale: "en" });
    expect(publicPageAt("/pl")).toEqual({ page: "home", locale: "pl" });
    expect(publicPageAt("/pl/pomoc")).toEqual({ page: "support", locale: "pl" });
  });

  it("matches whole addresses only", () => {
    for (const path of ["/login", "/welcome", "/pl/support", "/plus", "/pl/pomoc/x"]) {
      expect(publicPageAt(path)).toBeNull();
    }
  });

  it("knows the landing page by its internal route while rendering", () => {
    expect(publicPageRenderedAt("/welcome")).toBe("home");
    expect(publicPageRenderedAt(publicPath("privacy", "pl"))).toBe("privacy");
    expect(publicPageRenderedAt("/login")).toBeNull();
  });
});
