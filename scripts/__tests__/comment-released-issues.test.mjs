import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  main,
  findLastReleaseTag,
  findClosedIssueNumbers,
  parseReleaseIssuesEnv,
  parseIssuesFlag,
  extractBooleanFlags,
  preMergeIssue,
  unionCandidates,
  _setExecFileForTests,
} from "../comment-released-issues.mjs";
import { hasNowLive } from "../lib/now-live.mjs";

// The Fastlane "now live" hook. Two behaviours pinned here (ADR-0042):
//   - DRAFTO_RELEASE_ISSUES (set by the nightly support runner through
//     dispatch-release.mjs --release-issues) is unioned with the tag-range
//     `Closes #N` refs, so a build announces the fixes it was dispatched for
//     even when the tag walk misses them;
//   - an issue is announced once per platform: any existing
//     `<!-- now-live:<platform>:… -->` since its latest close suppresses a new
//     one, whatever the build number.
// And the tag walk: each platform's range starts at its own previous release
// (`--tag-glob 'mobile@*+<platform>.*'`, then `<tag-prefix>*`), newest by
// creatordate, skipping every tag on HEAD.
// The git / gh calls are injected, except in the real-git case at the end,
// which builds a throwaway repo; nothing touches the network.

afterEach(() => _setExecFileForTests(null));

const ARGV = [
  "--platform",
  "android",
  "--build",
  "120",
  "--track",
  "Google Play internal track (build 120)",
  "--tag-prefix",
  "mobile@",
  "--paths",
  "apps/mobile/,packages/shared/",
];

// `tags` maps a `git tag --list` glob to the tags it lists (newest first, as
// `--sort=-creatordate` would); a glob mapped to an Error makes that call fail.
// `commits` maps a tag to its commit; anything unlisted resolves to a commit of
// its own, and HEAD to "head".
const DEFAULT_TAGS = { "mobile@*": ["mobile@1.0.0+android.119"] };

function harness({
  logBodies = "",
  supportIssues = [],
  comments = {},
  tags = DEFAULT_TAGS,
  commits = {},
  issueInfo = {},
  failComment = new Set(),
}) {
  const posted = [];
  const calls = [];
  const gitCwds = [];
  _setExecFileForTests(async (cmd, args, opts = {}) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    if (cmd === "git") gitCwds.push({ line, cwd: opts.cwd });
    if (cmd === "git" && args[0] === "tag" && args[1] === "--list") {
      const listed = tags[args[2]] ?? [];
      if (listed instanceof Error) throw listed;
      return { stdout: listed.map((t) => `${t}\n`).join("") };
    }
    if (cmd === "git" && args[0] === "rev-parse") {
      if (args[1] === "HEAD") return { stdout: "head\n" };
      if (args[1] === "--show-toplevel") return { stdout: "/repo-root\n" };
      const tag = args[1].replace(/\^\{commit\}$/, "");
      if (commits[tag] instanceof Error) throw commits[tag];
      return { stdout: `${commits[tag] ?? `sha-of-${tag}`}\n` };
    }
    if (line.startsWith("git log")) return { stdout: logBodies };
    if (line.includes("issues?labels=support")) return { stdout: JSON.stringify(supportIssues) };
    const m = /issues\/(\d+)\/comments/.exec(line);
    if (m) {
      if (comments[m[1]] instanceof Error) throw comments[m[1]];
      return { stdout: JSON.stringify(comments[m[1]] ?? []) };
    }
    // --any-label: one `gh api repos/<repo>/issues/<n>` per candidate.
    const single = /^gh api repos\/JakubAnderwald\/drafto\/issues\/(\d+)$/.exec(line);
    if (single) {
      const info = issueInfo[single[1]];
      if (info instanceof Error) throw info;
      if (typeof info === "string") return { stdout: info };
      return { stdout: JSON.stringify(info ?? { number: Number(single[1]), closed_at: null }) };
    }
    if (line.startsWith("gh issue comment")) {
      if (failComment.has(Number(args[2]))) throw new Error("rate limited");
      posted.push({ issue: Number(args[2]), body: args[args.indexOf("--body") + 1] });
      return { stdout: "" };
    }
    throw new Error(`unmocked: ${line}`);
  });
  return { posted, calls, gitCwds };
}

describe("parseReleaseIssuesEnv / unionCandidates", () => {
  it("reads issue numbers and skips anything else", () => {
    assert.deepEqual(parseReleaseIssuesEnv("658, 661,abc,,0,-3"), [658, 661]);
    assert.deepEqual(parseReleaseIssuesEnv(undefined), []);
  });

  it("unions and sorts", () => {
    assert.deepEqual(unionCandidates([661, 12], [658, 661]), [12, 658, 661]);
  });
});

describe("comment-released-issues main", () => {
  it("announces an env-supplied issue the tag range missed", async () => {
    const h = harness({
      logBodies: "",
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
    });
    const out = await main(ARGV, { DRAFTO_RELEASE_ISSUES: "658" });
    assert.deepEqual(out.commented, [658]);
    assert.equal(h.posted.length, 1);
    assert.match(h.posted[0].body, /^Now live in Google Play internal track \(build 120\)\./);
    assert.match(h.posted[0].body, /<!-- drafto-progress -->/);
    assert.match(h.posted[0].body, /<!-- now-live:android:120 -->/);
  });

  it("still intersects env-supplied issues with the support label", async () => {
    const h = harness({ supportIssues: [{ number: 10, closed_at: null }] });
    const out = await main(ARGV, { DRAFTO_RELEASE_ISSUES: "658" });
    assert.deepEqual(out.skippedNonSupport, [658]);
    assert.equal(h.posted.length, 0);
  });

  it("unions the tag range with the env list", async () => {
    const h = harness({
      logBodies: "fix: a thing\n\nCloses #700\x00",
      supportIssues: [
        { number: 658, closed_at: "2026-10-05T22:25:31Z" },
        { number: 700, closed_at: "2026-10-06T00:00:00Z" },
      ],
    });
    const out = await main(ARGV, { DRAFTO_RELEASE_ISSUES: "658" });
    assert.deepEqual(out.commented, [658, 700]);
    assert.deepEqual(
      h.posted.map((p) => p.issue),
      [658, 700],
    );
  });

  it("skips an issue already announced for the platform by ANY build", async () => {
    const h = harness({
      logBodies: "Closes #658\x00",
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
      comments: {
        658: [
          {
            body: "Now live in Google Play internal track (build 118). <!-- drafto-progress --> <!-- now-live:android:118 -->",
            created_at: "2026-10-06T01:00:00Z",
          },
        ],
      },
    });
    const out = await main(ARGV, {});
    assert.deepEqual(out.skipped, [658]);
    assert.equal(h.posted.length, 0);
  });

  it("does not let another platform's notice suppress this one", async () => {
    const h = harness({
      logBodies: "Closes #658\x00",
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
      comments: {
        658: [{ body: "<!-- now-live:ios:44 -->", created_at: "2026-10-06T01:00:00Z" }],
      },
    });
    const out = await main(ARGV, {});
    assert.deepEqual(out.commented, [658]);
    assert.equal(h.posted.length, 1);
  });

  it("announces again after a reopen + re-fix (old notice predates the latest close)", async () => {
    const h = harness({
      logBodies: "Closes #658\x00",
      supportIssues: [{ number: 658, closed_at: "2026-10-07T12:00:00Z" }],
      comments: {
        658: [{ body: "<!-- now-live:android:110 -->", created_at: "2026-10-01T00:00:00Z" }],
      },
    });
    const out = await main(ARGV, {});
    assert.deepEqual(out.commented, [658]);
    assert.equal(h.posted.length, 1);
  });

  it("does nothing when there are no candidates at all", async () => {
    const h = harness({ supportIssues: [{ number: 658, closed_at: null }] });
    const out = await main(ARGV, {});
    assert.deepEqual(out, { commented: [], skipped: [], skippedNonSupport: [] });
    assert.ok(!h.calls.some((c) => c.includes("issues?labels=support")));
  });
});

describe("comment-released-issues tag walk", () => {
  const ANDROID = [...ARGV, "--tag-glob", "mobile@*+android.*"];
  const tagLists = (calls) => calls.filter((c) => c.startsWith("git tag --list"));
  const logRange = (calls) => calls.find((c) => c.startsWith("git log")).split(" ")[2];

  it("starts the Android walk at the last Android tag, even when an iOS tag sorts higher", async () => {
    const h = harness({
      tags: {
        "mobile@*+android.*": ["mobile@1.7.0+android.88"],
        "mobile@*": ["mobile@1.7.0+ios.80", "mobile@1.7.0+android.88"],
      },
    });
    await main(ANDROID, {});
    assert.deepEqual(tagLists(h.calls), ["git tag --list mobile@*+android.* --sort=-creatordate"]);
    assert.equal(logRange(h.calls), "mobile@1.7.0+android.88..HEAD");
  });

  it("skips every tag on HEAD, not just the newest", async () => {
    const h = harness({
      tags: {
        "mobile@*+android.*": [
          "mobile@1.7.0+android.90",
          "mobile@1.7.0+android.89",
          "mobile@1.7.0+android.88",
        ],
      },
      commits: { "mobile@1.7.0+android.90": "head", "mobile@1.7.0+android.89": "head" },
    });
    await main(ANDROID, {});
    assert.ok(h.calls.includes("git rev-parse mobile@1.7.0+android.89^{commit}"));
    assert.equal(logRange(h.calls), "mobile@1.7.0+android.88..HEAD");
  });

  it("falls back to <tag-prefix>* when the platform has no tag off HEAD", async () => {
    const h = harness({
      tags: {
        "mobile@*+android.*": ["mobile@1.7.0+android.88"],
        "mobile@*": ["mobile@1.7.0+android.88", "mobile@1.7.0+ios.80"],
      },
      commits: { "mobile@1.7.0+android.88": "head" },
    });
    await main(ANDROID, {});
    assert.deepEqual(tagLists(h.calls), [
      "git tag --list mobile@*+android.* --sort=-creatordate",
      "git tag --list mobile@* --sort=-creatordate",
    ]);
    assert.equal(logRange(h.calls), "mobile@1.7.0+ios.80..HEAD");
  });

  it("falls back to <tag-prefix>* when the platform has never been tagged", async () => {
    const h = harness({ tags: { "mobile@*": ["mobile@1.6.0+ios.70"] } });
    await main(ANDROID, {});
    assert.equal(logRange(h.calls), "mobile@1.6.0+ios.70..HEAD");
  });

  it("treats a failing tag listing as no tags for that glob", async () => {
    const h = harness({
      tags: {
        "mobile@*+android.*": new Error("git exploded"),
        "mobile@*": ["mobile@1.6.0+ios.70"],
      },
    });
    await main(ANDROID, {});
    assert.equal(logRange(h.calls), "mobile@1.6.0+ios.70..HEAD");
  });

  it("skips a tag that does not resolve to a commit", async () => {
    const h = harness({
      tags: { "mobile@*+android.*": ["mobile@1.7.0+android.89", "mobile@1.7.0+android.88"] },
      commits: { "mobile@1.7.0+android.89": new Error("not a commit") },
    });
    await main(ANDROID, {});
    assert.equal(logRange(h.calls), "mobile@1.7.0+android.88..HEAD");
  });

  it("runs every git call after --show-toplevel from the repository root", async () => {
    const h = harness({ tags: { "mobile@*+android.*": ["mobile@1.7.0+android.88"] } });
    await main(ANDROID, {});
    assert.equal(h.gitCwds[0].line, "git rev-parse --show-toplevel");
    const rest = h.gitCwds.slice(1);
    assert.ok(rest.some((c) => c.line.startsWith("git log")));
    for (const c of rest) assert.equal(c.cwd, "/repo-root", c.line);
  });

  it("warns when the --tag-glob falls through to <tag-prefix>*", async () => {
    harness({ tags: { "mobile@*": ["mobile@1.6.0+ios.70"] } });
    const written = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    try {
      await main(ANDROID, {});
    } finally {
      process.stderr.write = original;
    }
    assert.ok(
      written.some((w) =>
        w.includes("warning: no mobile@*+android.* tag off HEAD, fell back to mobile@*"),
      ),
      written.join(""),
    );
  });

  it("walks all of HEAD when no glob leaves a tag", async () => {
    const h = harness({ tags: {} });
    await main(ANDROID, {});
    assert.equal(logRange(h.calls), "HEAD");
  });

  it("lists only <tag-prefix>* without --tag-glob (desktop)", async () => {
    const desktop = ARGV.map((a) => (a === "mobile@" ? "desktop@" : a));
    const h = harness({ tags: { "desktop@*": ["desktop@0.5.0+105"] } });
    await main(desktop, {});
    assert.deepEqual(tagLists(h.calls), ["git tag --list desktop@* --sort=-creatordate"]);
    assert.equal(logRange(h.calls), "desktop@0.5.0+105..HEAD");
  });

  it("lists a --tag-glob equal to <tag-prefix>* once", async () => {
    const h = harness({ tags: {} });
    await main([...ARGV, "--tag-glob", "mobile@*"], {});
    assert.deepEqual(tagLists(h.calls), ["git tag --list mobile@* --sort=-creatordate"]);
  });

  it("logs the range and the glob that picked its tag", async () => {
    harness({ tags: { "mobile@*": ["mobile@1.6.0+ios.70"] } });
    const written = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    try {
      await main(ANDROID, {});
    } finally {
      process.stderr.write = original;
    }
    assert.ok(
      written.includes(
        "comment-released-issues: range mobile@1.6.0+ios.70..HEAD (from mobile@*)\n",
      ),
      written.join(""),
    );
  });

  it("findLastReleaseTag reports which glob picked the tag", async () => {
    harness({
      tags: { "mobile@*+ios.*": [], "mobile@*": ["mobile@1.7.0+android.88"] },
    });
    assert.deepEqual(await findLastReleaseTag({ globs: ["mobile@*+ios.*", "mobile@*"] }), {
      tag: "mobile@1.7.0+android.88",
      glob: "mobile@*",
    });
    assert.deepEqual(await findLastReleaseTag({ globs: ["mobile@*+ios.*"] }), {
      tag: "",
      glob: null,
    });
  });
});

// Real git, to pin what `--sort=-creatordate` and `^{commit}` actually do. The
// history: Android 88 ships, a support fix lands, iOS 81 ships, one more commit
// is HEAD. The Android build must start at android.88 — starting at the newer
// iOS tag would hide #700, which Android never shipped.
describe("findLastReleaseTag against a real repo", () => {
  let d;
  let n = 0;
  // The code under test runs git with the inherited process.env, so the git
  // plumbing variables a hook sets (GIT_DIR, …) are cleared there for this
  // block, or `git init` / `commit` / `tag` would act on the real repository.
  // Global and system config are ignored too, so a global hooksPath or signing
  // setting can't change the result.
  const ISOLATE = {
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const saved = {};
  const g = (args, env = {}) => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd: d, encoding: "utf8", env: { ...process.env, ...env } },
    );
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  // One commit per day, so creatordate ordering never depends on timing.
  const commit = (msg) => {
    n += 1;
    const date = `2026-01-${String(n).padStart(2, "0")}T12:00:00Z`;
    mkdirSync(join(d, "apps/mobile"), { recursive: true });
    writeFileSync(join(d, "apps/mobile/f.txt"), msg);
    g(["add", "-A"]);
    g(["commit", "-q", "--no-verify", "-m", msg], {
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
  };
  const PATHS = ["apps/mobile/"];

  before(() => {
    for (const [key, value] of Object.entries(ISOLATE)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    _setExecFileForTests(null);
    d = mkdtempSync(join(tmpdir(), "drafto-now-live-"));
    g(["init", "-q", "-b", "main"]);
    commit("feat: shipped in android 88");
    g(["tag", "mobile@1.7.0+android.88"]);
    commit("fix: the support fix\n\nCloses #700");
    commit("chore: shipped in ios 81");
    g(["tag", "mobile@1.7.0+ios.81"]);
    commit("feat: this release");
  });

  after(() => {
    if (d) rmSync(d, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("starts the Android walk at android.88, so #700 is announced", async () => {
    const out = await findLastReleaseTag({ globs: ["mobile@*+android.*", "mobile@*"], cwd: d });
    assert.deepEqual(out, { tag: "mobile@1.7.0+android.88", glob: "mobile@*+android.*" });
    assert.deepEqual(await findClosedIssueNumbers({ tag: out.tag, paths: PATHS, cwd: d }), [700]);
  });

  it("starts the iOS walk at ios.81, which already shipped #700", async () => {
    const out = await findLastReleaseTag({ globs: ["mobile@*+ios.*", "mobile@*"], cwd: d });
    assert.deepEqual(out, { tag: "mobile@1.7.0+ios.81", glob: "mobile@*+ios.*" });
    assert.deepEqual(await findClosedIssueNumbers({ tag: out.tag, paths: PATHS, cwd: d }), []);
  });

  it("main finds #700 when started inside apps/mobile, as Fastlane runs it", async () => {
    // Real git, run from the subdirectory unless main passes a cwd; gh mocked.
    const sub = join(d, "apps/mobile");
    const posted = [];
    _setExecFileForTests(async (cmd, args, opts = {}) => {
      if (cmd === "git") {
        const r = spawnSync(cmd, args, { cwd: opts.cwd ?? sub, encoding: "utf8" });
        if (r.status !== 0) throw new Error(r.stderr);
        return { stdout: r.stdout };
      }
      const line = `${cmd} ${args.join(" ")}`;
      if (line.includes("issues?labels=support")) {
        return { stdout: JSON.stringify([{ number: 700, closed_at: "2026-01-02T12:00:00Z" }]) };
      }
      if (/issues\/700\/comments/.test(line)) return { stdout: "[]" };
      if (line.startsWith("gh issue comment")) {
        posted.push(Number(args[2]));
        return { stdout: "" };
      }
      throw new Error(`unmocked: ${line}`);
    });
    try {
      const out = await main([...ARGV, "--tag-glob", "mobile@*+android.*"], {});
      assert.deepEqual(out.commented, [700]);
      assert.deepEqual(posted, [700]);
    } finally {
      _setExecFileForTests(null);
    }
  });

  it("skips tags on HEAD and orders by date, not version", async () => {
    g(["tag", "mobile@1.7.0+android.89"]);
    g(["tag", "mobile@1.8.0+ios.99", "HEAD~2"]);
    // An annotated tag on HEAD, dated after everything else so it lists first.
    // Its own object id is not HEAD's; only `^{commit}` peels it to HEAD.
    g(["tag", "-a", "-m", "annotated", "mobile@1.7.0+android.90"], {
      GIT_COMMITTER_DATE: "2026-02-01T12:00:00Z",
    });
    try {
      // android.90 and android.89 are on HEAD, so android.88 still wins.
      assert.equal(
        (await findLastReleaseTag({ globs: ["mobile@*+android.*"], cwd: d })).tag,
        "mobile@1.7.0+android.88",
      );
      // ios.99 sorts first by version (1.8.0) but sits on older history; by
      // date, ios.81 is still the newest iOS release off HEAD.
      assert.equal(
        (await findLastReleaseTag({ globs: ["mobile@*+ios.*"], cwd: d })).tag,
        "mobile@1.7.0+ios.81",
      );
    } finally {
      g(["tag", "-d", "mobile@1.7.0+android.89", "mobile@1.8.0+ios.99", "mobile@1.7.0+android.90"]);
    }
  });

  it("never picks a closed-testing tag (mobile-alpha@, mobile-beta@)", async () => {
    // On a newer commit than android.88, so either would win if git matched it.
    g(["tag", "mobile-alpha@1.7.0+android.95", "HEAD~1"]);
    g(["tag", "mobile-beta@1.7.0+android.96", "HEAD~1"]);
    try {
      assert.equal(
        (await findLastReleaseTag({ globs: ["mobile@*+android.*", "mobile@*"], cwd: d })).tag,
        "mobile@1.7.0+android.88",
      );
      const listed = g(["tag", "--list", "mobile@*"]).split("\n").filter(Boolean);
      assert.deepEqual(listed.sort(), ["mobile@1.7.0+android.88", "mobile@1.7.0+ios.81"]);
    } finally {
      g(["tag", "-d", "mobile-alpha@1.7.0+android.95", "mobile-beta@1.7.0+android.96"]);
    }
  });
});

// Captures stderr for one call.
async function withStderr(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    return { value: await fn(), stderr: written.join("") };
  } finally {
    process.stderr.write = original;
  }
}

// The release train's production calls: an explicit candidate list, any
// label, and a store/web platform key.
const STORE_ARGV = [
  "--issues",
  "812,815",
  "--any-label",
  "--platform",
  "ios-store",
  "--build",
  "92",
  "--track",
  "App Store (version 1.8.0, build 92)",
];

describe("parseIssuesFlag / extractBooleanFlags / preMergeIssue", () => {
  it("parses, de-duplicates and sorts --issues", () => {
    assert.deepEqual(parseIssuesFlag("815, 812,812,"), [812, 815]);
    assert.deepEqual(parseIssuesFlag(""), []);
    assert.deepEqual(parseIssuesFlag(" , "), []);
  });

  it("refuses anything in --issues that is not an issue number", () => {
    for (const bad of ["812,abc", "0", "-3", "#812", "8.1", "812 815"]) {
      assert.throws(() => parseIssuesFlag(bad), /--issues: .* is not an issue number/, bad);
    }
  });

  it("pulls out a bare --any-label and leaves the rest for parseFlags", () => {
    const { bools, rest } = extractBooleanFlags(
      ["--any-label", "--platform", "web", "--build=abc", "pos"],
      ["any-label"],
    );
    assert.deepEqual(bools, { "any-label": true });
    assert.deepEqual(rest, ["--platform", "web", "--build=abc", "pos"]);
  });

  it("accepts --any-label=true|1|false|0 and refuses other values", () => {
    assert.deepEqual(extractBooleanFlags(["--any-label=1"], ["any-label"]).bools, {
      "any-label": true,
    });
    assert.deepEqual(extractBooleanFlags(["--any-label=FALSE"], ["any-label"]).bools, {
      "any-label": false,
    });
    assert.deepEqual(extractBooleanFlags(["--any-label=0"], ["any-label"]).bools, {
      "any-label": false,
    });
    assert.throws(
      () => extractBooleanFlags(["--any-label=maybe"], ["any-label"]),
      /--any-label: expected no value, true or false/,
    );
  });

  it("leaves a flag value that reads --any-label as that flag's value", () => {
    const { bools, rest } = extractBooleanFlags(["--track", "--any-label"], ["any-label"]);
    assert.deepEqual(bools, {});
    assert.deepEqual(rest, ["--track", "--any-label"]);
  });

  it("leaves a trailing value-less flag for parseFlags to refuse", () => {
    const { rest } = extractBooleanFlags(["--any-label", "--track"], ["any-label"]);
    assert.deepEqual(rest, ["--track"]);
  });

  it("reads DRAFTO_INTEST_ISSUE as the Fastfiles do (set and non-empty)", () => {
    assert.equal(preMergeIssue({ DRAFTO_INTEST_ISSUE: "901" }), "901");
    assert.equal(preMergeIssue({ DRAFTO_INTEST_ISSUE: "" }), null);
    assert.equal(preMergeIssue({}), null);
    assert.equal(preMergeIssue(undefined), null);
  });
});

describe("comment-released-issues argument guards", () => {
  it("still requires --platform, --build and --track", async () => {
    harness({});
    for (const drop of ["--platform", "--build", "--track"]) {
      const i = STORE_ARGV.indexOf(drop);
      const argv = [...STORE_ARGV.slice(0, i), ...STORE_ARGV.slice(i + 2)];
      await assert.rejects(main(argv, {}), /requires --platform/, drop);
    }
  });

  it("requires --tag-prefix and --paths without --issues", async () => {
    harness({});
    await assert.rejects(
      main(["--platform", "ios", "--build", "1", "--track", "T", "--paths", "apps/mobile/"], {}),
      /--tag-prefix <p> --paths <a,b,c> or --issues/,
    );
    await assert.rejects(
      main(["--platform", "ios", "--build", "1", "--track", "T", "--tag-prefix", "mobile@"], {}),
      /requires --platform/,
    );
  });

  it("refuses --paths with no paths in it", async () => {
    harness({});
    await assert.rejects(main([...ARGV.slice(0, -1), " , "], {}), /--paths must list/);
  });

  it("refuses an unknown platform key, so a typo can't mint an unseen fingerprint", async () => {
    const h = harness({});
    for (const bad of ["ios_store", "appstore", "IOS", "web-store"]) {
      const argv = STORE_ARGV.map((a) => (a === "ios-store" ? bad : a));
      await assert.rejects(main(argv, {}), /--platform must be one of/, bad);
    }
    assert.equal(h.calls.length, 0);
  });

  it("refuses a build that would break the fingerprint", async () => {
    const h = harness({});
    for (const bad of ["9 2", "92-->", "a:b", "1--2", "<92>"]) {
      const argv = STORE_ARGV.map((a) => (a === "92" ? bad : a));
      await assert.rejects(main(argv, {}), /--build must be/, bad);
    }
    assert.equal(h.calls.length, 0);
  });

  it("accepts a sha or a deployment id as the web build", async () => {
    harness({});
    for (const build of ["0123456789ab", "dpl_AbC123", "1.8.0+92"]) {
      const argv = STORE_ARGV.map((a) => (a === "ios-store" ? "web" : a === "92" ? build : a));
      const out = await main(argv, {});
      assert.deepEqual(out.commented, [812, 815], build);
    }
  });

  it("refuses a malformed --issues before touching git or gh", async () => {
    const h = harness({});
    const argv = STORE_ARGV.map((a) => (a === "812,815" ? "812,#815" : a));
    await assert.rejects(main(argv, {}), /--issues: "#815" is not an issue number/);
    assert.equal(h.calls.length, 0);
  });

  it("still refuses a value-less flag", async () => {
    harness({});
    await assert.rejects(main([...STORE_ARGV, "--track"], {}), /Missing value for --track/);
  });
});

describe("comment-released-issues pre-merge skip (DRAFTO_INTEST_ISSUE)", () => {
  it("posts nothing and calls neither git nor gh on a pre-merge build", async () => {
    const h = harness({
      logBodies: "Closes #658\x00",
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
    });
    const { value, stderr } = await withStderr(() =>
      main(ARGV, { DRAFTO_INTEST_ISSUE: "901", DRAFTO_RELEASE_ISSUES: "658" }),
    );
    assert.deepEqual(value, {
      commented: [],
      skipped: [],
      skippedNonSupport: [],
      skippedPreMerge: "901",
    });
    assert.equal(h.posted.length, 0);
    assert.equal(h.calls.length, 0);
    assert.match(stderr, /pre-merge build \(DRAFTO_INTEST_ISSUE=901\), not announcing/);
  });

  it("skips the explicit-list path too", async () => {
    const h = harness({});
    const out = await main(STORE_ARGV, { DRAFTO_INTEST_ISSUE: "7" });
    assert.equal(out.skippedPreMerge, "7");
    assert.equal(h.calls.length, 0);
  });

  it("announces as before when DRAFTO_INTEST_ISSUE is empty", async () => {
    const h = harness({
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
    });
    const out = await main(ARGV, { DRAFTO_INTEST_ISSUE: "", DRAFTO_RELEASE_ISSUES: "658" });
    assert.deepEqual(out.commented, [658]);
    assert.equal(out.skippedPreMerge, undefined);
    assert.equal(h.posted.length, 1);
  });

  it("still validates arguments on a pre-merge build", async () => {
    harness({});
    await assert.rejects(main(["--platform", "ios"], { DRAFTO_INTEST_ISSUE: "7" }), /requires/);
  });
});

describe("comment-released-issues --issues", () => {
  // Support mode (no --any-label), explicit list.
  const SUPPORT_ISSUES_ARGV = [
    "--issues",
    "658,700",
    "--platform",
    "android-store",
    "--build",
    "95",
    "--track",
    "Google Play (build 95)",
  ];

  it("uses the list instead of the tag walk and never runs git", async () => {
    const h = harness({
      logBodies: "Closes #999\x00",
      supportIssues: [
        { number: 658, closed_at: "2026-10-05T22:25:31Z" },
        { number: 700, closed_at: null },
        { number: 999, closed_at: null },
      ],
    });
    const out = await main(SUPPORT_ISSUES_ARGV, {});
    assert.deepEqual(out, { commented: [658, 700], skipped: [], skippedNonSupport: [] });
    assert.ok(!h.calls.some((c) => c.startsWith("git ")), h.calls.join("\n"));
    assert.deepEqual(
      h.posted.map((p) => p.issue),
      [658, 700],
    );
  });

  it("ignores --tag-prefix / --paths when --issues is given", async () => {
    const h = harness({ supportIssues: [{ number: 658, closed_at: null }] });
    const out = await main(
      [...SUPPORT_ISSUES_ARGV, "--tag-prefix", "mobile@", "--paths", "apps/mobile/"],
      {},
    );
    assert.deepEqual(out.commented, [658]);
    assert.ok(!h.calls.some((c) => c.startsWith("git ")));
  });

  it("still unions DRAFTO_RELEASE_ISSUES", async () => {
    const h = harness({
      supportIssues: [
        { number: 658, closed_at: null },
        { number: 661, closed_at: null },
      ],
    });
    const out = await main(SUPPORT_ISSUES_ARGV, { DRAFTO_RELEASE_ISSUES: "661,658" });
    assert.deepEqual(out.commented, [658, 661]);
    assert.deepEqual(out.skippedNonSupport, [700]);
    assert.equal(h.posted.length, 2);
  });

  it("still intersects with the support label without --any-label", async () => {
    const h = harness({ supportIssues: [{ number: 700, closed_at: null }] });
    const out = await main(SUPPORT_ISSUES_ARGV, {});
    assert.deepEqual(out.skippedNonSupport, [658]);
    assert.deepEqual(out.commented, [700]);
    assert.ok(!h.calls.some((c) => /^gh api repos\/JakubAnderwald\/drafto\/issues\/\d+$/.test(c)));
  });

  it("does nothing for an empty list", async () => {
    const h = harness({});
    const argv = SUPPORT_ISSUES_ARGV.map((a) => (a === "658,700" ? "" : a));
    const { value, stderr } = await withStderr(() => main(argv, {}));
    assert.deepEqual(value, { commented: [], skipped: [], skippedNonSupport: [] });
    assert.equal(h.calls.length, 0);
    assert.match(stderr, /--issues \(empty\) \(tag walk skipped\)/);
    assert.match(stderr, /no candidate issues/);
  });

  it("accepts the --issues=<csv> form", async () => {
    harness({ supportIssues: [{ number: 658, closed_at: null }] });
    const argv = ["--issues=658", ...SUPPORT_ISSUES_ARGV.slice(2)];
    assert.deepEqual((await main(argv, {})).commented, [658]);
  });

  it("logs the explicit list", async () => {
    harness({ supportIssues: [] });
    const { stderr } = await withStderr(() => main(SUPPORT_ISSUES_ARGV, {}));
    assert.match(stderr, /--issues #658, #700 \(tag walk skipped\)/);
  });
});

describe("comment-released-issues --any-label", () => {
  it("announces on any issue, labelled or not, without listing support issues", async () => {
    const h = harness({
      issueInfo: {
        812: { number: 812, closed_at: null },
        815: { number: 815, closed_at: "2026-11-20T10:00:00Z" },
      },
    });
    const out = await main(STORE_ARGV, {});
    assert.deepEqual(out, {
      commented: [812, 815],
      skipped: [],
      skippedNonSupport: [],
      skippedPullRequests: [],
    });
    assert.ok(!h.calls.some((c) => c.includes("issues?labels=support")));
    assert.equal(h.posted.length, 2);
    assert.equal(
      h.posted[0].body,
      "Now live in App Store (version 1.8.0, build 92). <!-- drafto-progress --> <!-- now-live:ios-store:92 -->",
    );
  });

  it("skips a pull request number", async () => {
    const h = harness({
      issueInfo: {
        812: { number: 812, pull_request: { url: "x" }, closed_at: null },
        815: { number: 815, closed_at: null },
      },
    });
    const out = await main(STORE_ARGV, {});
    assert.deepEqual(out.skippedPullRequests, [812]);
    assert.deepEqual(out.commented, [815]);
    assert.ok(!h.calls.some((c) => c.includes("issues/812/comments")));
  });

  it("skips an issue already announced for the store platform", async () => {
    const h = harness({
      comments: {
        812: [{ body: "<!-- now-live:ios-store:91 -->", created_at: "2026-11-21T00:00:00Z" }],
      },
    });
    const out = await main(STORE_ARGV, {});
    assert.deepEqual(out.skipped, [812]);
    assert.deepEqual(out.commented, [815]);
    assert.equal(h.posted.length, 1);
  });

  it("is not suppressed by a beta notice for the same platform", async () => {
    const h = harness({
      comments: {
        812: [
          {
            body: "Now live in TestFlight build 92. <!-- drafto-progress --> <!-- now-live:ios:92 -->",
            created_at: "2026-11-21T00:00:00Z",
          },
        ],
      },
    });
    const out = await main(STORE_ARGV, {});
    assert.deepEqual(out.commented, [812, 815]);
    assert.equal(h.posted.length, 2);
  });

  it("scopes the duplicate check to the issue's latest close", async () => {
    const h = harness({
      issueInfo: { 812: { number: 812, closed_at: "2026-11-25T00:00:00Z" } },
      comments: {
        812: [{ body: "<!-- now-live:ios-store:80 -->", created_at: "2026-10-01T00:00:00Z" }],
        815: [{ body: "<!-- now-live:ios-store:80 -->", created_at: "2026-10-01T00:00:00Z" }],
      },
    });
    const out = await main(STORE_ARGV, {});
    // #812 was reopened and re-fixed after its old notice; #815 is still open,
    // so any notice counts.
    assert.deepEqual(out.commented, [812]);
    assert.deepEqual(out.skipped, [815]);
    assert.equal(h.posted.length, 1);
  });

  it("announces when the issue lookup fails, unless any notice exists", async () => {
    const h = harness({
      issueInfo: { 812: new Error("HTTP 502"), 815: "not json" },
      comments: {
        815: [{ body: "<!-- now-live:ios-store:80 -->", created_at: "2026-10-01T00:00:00Z" }],
      },
    });
    const { value, stderr } = await withStderr(() => main(STORE_ARGV, {}));
    assert.deepEqual(value.commented, [812]);
    assert.deepEqual(value.skipped, [815]);
    assert.equal(h.posted.length, 1);
    assert.match(stderr, /could not read issue #812/);
  });

  it("works with the tag-range walk too", async () => {
    const h = harness({ logBodies: "fix: x\n\nCloses #658\x00" });
    const out = await main([...ARGV, "--any-label"], {});
    assert.deepEqual(out.commented, [658]);
    assert.ok(h.calls.some((c) => c.startsWith("git log")));
    assert.ok(!h.calls.some((c) => c.includes("issues?labels=support")));
  });

  it("--any-label=false keeps the support intersection", async () => {
    const h = harness({ supportIssues: [] });
    const argv = STORE_ARGV.map((a) => (a === "--any-label" ? "--any-label=false" : a));
    const out = await main(argv, {});
    assert.deepEqual(out, { commented: [], skipped: [], skippedNonSupport: [812, 815] });
    assert.ok(h.calls.some((c) => c.includes("issues?labels=support")));
  });

  it("unions DRAFTO_RELEASE_ISSUES into the explicit list", async () => {
    const h = harness({});
    const out = await main(STORE_ARGV, { DRAFTO_RELEASE_ISSUES: "700" });
    assert.deepEqual(out.commented, [700, 812, 815]);
    assert.equal(h.posted.length, 3);
  });

  it("keeps going past a failed comment", async () => {
    const h = harness({ failComment: new Set([812]) });
    const { value, stderr } = await withStderr(() => main(STORE_ARGV, {}));
    assert.deepEqual(value.commented, [815]);
    assert.equal(h.posted.length, 1);
    assert.match(stderr, /failed on issue #812: rate limited/);
  });

  it("returns the any-label shape for an empty candidate list", async () => {
    harness({});
    const argv = STORE_ARGV.map((a) => (a === "812,815" ? "" : a));
    assert.deepEqual(await main(argv, {}), {
      commented: [],
      skipped: [],
      skippedNonSupport: [],
      skippedPullRequests: [],
    });
  });
});

describe("comment-released-issues store / web platform keys", () => {
  const cases = [
    ["ios-store", "92", "App Store (version 1.8.0, build 92)"],
    ["macos-store", "112", "Mac App Store (version 0.6.0, build 112)"],
    ["android-store", "95", "Google Play (build 95)"],
    ["web", "0123456789ab", "drafto.eu"],
  ];
  for (const [platform, build, track] of cases) {
    it(`posts the ${platform} fingerprint with the customer-facing track`, async () => {
      const h = harness({});
      const argv = ["--issues", "812", "--any-label", "--platform", platform];
      await main([...argv, "--build", build, "--track", track], {});
      assert.equal(h.posted.length, 1);
      assert.equal(
        h.posted[0].body,
        `Now live in ${track}. <!-- drafto-progress --> <!-- now-live:${platform}:${build} -->`,
      );
      // The beta key of the same store never sees it, and it sees itself.
      const comments = [{ body: h.posted[0].body, created_at: "2026-11-28T00:00:00Z" }];
      assert.equal(hasNowLive(comments, platform), true);
      for (const beta of ["ios", "macos", "android"]) {
        assert.equal(hasNowLive(comments, beta), false, `${platform} vs ${beta}`);
      }
    });
  }

  it("a store notice on one store does not suppress another store", async () => {
    const h = harness({
      comments: {
        812: [{ body: "<!-- now-live:android-store:95 -->", created_at: "2026-11-21T00:00:00Z" }],
      },
    });
    const out = await main(STORE_ARGV, {});
    assert.deepEqual(out.commented, [812, 815]);
    assert.equal(h.posted.length, 2);
  });

  it("a beta call is not suppressed by a store notice", async () => {
    const h = harness({
      logBodies: "Closes #658\x00",
      supportIssues: [{ number: 658, closed_at: "2026-10-05T22:25:31Z" }],
      comments: {
        658: [{ body: "<!-- now-live:android-store:120 -->", created_at: "2026-10-06T01:00:00Z" }],
      },
    });
    const out = await main(ARGV, {});
    assert.deepEqual(out.commented, [658]);
    assert.equal(h.posted.length, 1);
  });
});
