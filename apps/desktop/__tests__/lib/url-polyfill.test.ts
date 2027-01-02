/**
 * The polyfill replaces `globalThis.URL` when it is imported, so each test
 * loads it in an isolated module registry and the original `URL` is put back
 * afterwards.
 */

interface PatchedUrl {
  protocol: string;
  pathname: string;
  href: string;
  host: string;
  origin: string;
  hash: string;
  search: string;
  searchParams: URLSearchParams;
  toString(): string;
  toJSON(): string;
}

type PatchedUrlConstructor = new (url: string | URL, base?: string | URL) => PatchedUrl;

const OriginalURL = globalThis.URL;

function loadPatchedUrl(): PatchedUrlConstructor {
  jest.isolateModules(() => {
    require("@/lib/url-polyfill");
  });
  return (globalThis as unknown as { URL: PatchedUrlConstructor }).URL;
}

afterEach(() => {
  globalThis.URL = OriginalURL;
});

describe("url-polyfill", () => {
  it("replaces the global URL", () => {
    const PatchedURL = loadPatchedUrl();
    expect(PatchedURL).not.toBe(OriginalURL);
  });

  it("drops a trailing slash from pathname but keeps the root", () => {
    const PatchedURL = loadPatchedUrl();
    expect(new PatchedURL("https://example.com/rest/v1/notes/").pathname).toBe("/rest/v1/notes");
    expect(new PatchedURL("https://example.com/").pathname).toBe("/");
  });

  it("drops a trailing slash from href before the query, the hash and the end", () => {
    const PatchedURL = loadPatchedUrl();
    expect(new PatchedURL("https://example.com/rest/v1/notes/?select=id").href).toBe(
      "https://example.com/rest/v1/notes?select=id",
    );
    expect(new PatchedURL("https://example.com/a/b/#frag").href).toBe(
      "https://example.com/a/b#frag",
    );
    expect(new PatchedURL("https://example.com/a/b/").href).toBe("https://example.com/a/b");
    // The regex only spares a slash that follows ":" or "/", so the root slash after the host
    // goes too; `pathname` still reports "/".
    expect(new PatchedURL("https://example.com/").href).toBe("https://example.com");
  });

  it("resolves a relative URL against a base", () => {
    const PatchedURL = loadPatchedUrl();
    const url = new PatchedURL("notes/", "https://example.com/rest/v1/");
    expect(url.href).toBe("https://example.com/rest/v1/notes");
  });

  it("accepts a URL instance as input", () => {
    const PatchedURL = loadPatchedUrl();
    const url = new PatchedURL(new OriginalURL("https://example.com/x/"));
    expect(url.pathname).toBe("/x");
  });

  it("applies an assigned protocol to protocol and href", () => {
    const PatchedURL = loadPatchedUrl();
    const url = new PatchedURL("https://example.com/realtime/v1/websocket?apikey=k");
    expect(url.protocol).toBe("https:");
    url.protocol = "wss:";
    expect(url.protocol).toBe("wss:");
    expect(url.href).toBe("wss://example.com/realtime/v1/websocket?apikey=k");
    expect(url.toString()).toBe(url.href);
    expect(url.toJSON()).toBe(url.href);
  });

  it("passes host, origin, search, searchParams and hash through", () => {
    const PatchedURL = loadPatchedUrl();
    const url = new PatchedURL("https://example.com:8443/a?x=1&y=two#top");
    expect(url.host).toBe("example.com:8443");
    expect(url.origin).toBe("https://example.com:8443");
    expect(url.search).toBe("?x=1&y=two");
    expect(url.searchParams.get("y")).toBe("two");
    expect(url.hash).toBe("#top");

    url.hash = "#bottom";
    url.search = "?z=3";
    expect(url.href).toBe("https://example.com:8443/a?z=3#bottom");
  });
});
