import { describe, it, after, afterEach, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  parseSemver,
  compareSemver,
  bumpSemver,
  decideBump,
  hasFeatCommits,
  setPackageVersion,
  checkBumpDiff,
  bumpBranchName,
  bumpCommitTitle,
  bumpPrBody,
  openBumpPr,
  checkBumpPr,
  mergeBumpPr,
  main,
  ReleaseVersionError,
  COMMIT_TRAILER,
  PR_FOOTER,
  BUMP_PR_MARKER,
  _setExecFileForTests,
} from "../lib/release-version.mjs";

// Tests for the release train's version bumps (ADR-0109). Every gh call goes
// through the injected exec; the openBumpPr tests run real git against a local
// bare "origin" in a temp dir, so nothing reaches GitHub.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "lib", "release-version.mjs");
const execFileP = promisify(execFile);
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

afterEach(() => {
  _setExecFileForTests(null);
});

// A scripted gh (and optionally git): `routes` maps a substring / regex over
// the argv line to a reply — a string / object (→ JSON stdout), an Error to
// throw, or {code, stdout, stderr}. Unmatched gh calls fail loudly; with
// `realGit`, git calls run for real.
function fakeExec(routes, calls = [], { realGit = false } = {}) {
  return async (cmd, args, opts) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    if (cmd === "git" && realGit) return execFileP(cmd, args, opts);
    for (const [match, reply] of routes) {
      if (typeof match === "string" ? line.includes(match) : match.test(line)) {
        const r = typeof reply === "function" ? reply(line, args) : reply;
        if (r instanceof Error) throw r;
        if (r && typeof r === "object" && typeof r.code === "number") return r;
        return { stdout: typeof r === "string" ? r : JSON.stringify(r), stderr: "" };
      }
    }
    throw new Error(`unmocked call: ${line}`);
  };
}

const PKG = `{
  "name": "@drafto/mobile",
  "version": "1.7.0",
  "main": "expo-router/entry",
  "engines": {
    "version": "9.9.9"
  },
  "scripts": {
    "test": "jest"
  }
}
`;

function bumpPatch(file, from, to, { indent = "  ", comma = "," } = {}) {
  return [
    `diff --git a/${file} b/${file}`,
    "index 1111111..2222222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,6 +1,6 @@",
    " {",
    '   "name": "@drafto/mobile",',
    `-${indent}"version": "${from}"${comma}`,
    `+${indent}"version": "${to}"${comma}`,
    '   "main": "expo-router/entry",',
    "",
  ].join("\n");
}
const MOBILE = "apps/mobile/package.json";
const DESKTOP = "apps/desktop/package.json";

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("semver helpers", () => {
  it("parses plain x.y.z", () => {
    assert.deepEqual(parseSemver("1.8.0"), { major: 1, minor: 8, patch: 0 });
    assert.deepEqual(parseSemver(" 0.10.12 "), { major: 0, minor: 10, patch: 12 });
  });

  it("refuses anything that isn't plain x.y.z", () => {
    for (const bad of [
      "1.8",
      "v1.8.0",
      "1.8.0-beta.1",
      "1.8.0+5",
      "01.8.0",
      "1.08.0",
      "",
      null,
      1.8,
      "a.b.c",
    ]) {
      assert.throws(() => parseSemver(bad), ReleaseVersionError, String(bad));
    }
  });

  it("compares numerically, not as strings", () => {
    assert.equal(compareSemver("1.10.0", "1.9.9"), 1);
    assert.equal(compareSemver("1.9.9", "1.10.0"), -1);
    assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
    assert.equal(compareSemver("1.7.0", "1.7.0"), 0);
    assert.equal(compareSemver("1.7.1", "1.7.10"), -1);
  });

  it("bumps patch / minor / major and refuses other kinds", () => {
    assert.equal(bumpSemver("1.7.3", "patch"), "1.7.4");
    assert.equal(bumpSemver("1.7.3", "minor"), "1.8.0");
    assert.equal(bumpSemver("1.7.3", "major"), "2.0.0");
    assert.equal(bumpSemver("0.9.9", "minor"), "0.10.0");
    assert.throws(() => bumpSemver("1.7.3", "prerelease"), ReleaseVersionError);
    assert.throws(() => bumpSemver("1.7.3"), ReleaseVersionError);
    assert.throws(() => bumpSemver("1.7", "patch"), ReleaseVersionError);
  });
});

describe("decideBump", () => {
  it("bumps patch when main still carries the released version", () => {
    assert.equal(decideBump({ current: "1.7.0", released: "1.7.0", feat: false }), "patch");
    assert.equal(decideBump({ current: "1.7.0", released: "1.7.0" }), "patch");
  });

  it("bumps minor when main carries the released version and the train has feat", () => {
    assert.equal(decideBump({ current: "1.7.0", released: "1.7.0", feat: true }), "minor");
  });

  it("raises a post-release patch to the next minor only with feat", () => {
    assert.equal(decideBump({ current: "1.7.1", released: "1.7.0", feat: true }), "minor");
    assert.equal(decideBump({ current: "1.7.1", released: "1.7.0", feat: false }), null);
    assert.equal(decideBump({ current: "1.7.5", released: "1.7.0", feat: true }), "minor");
  });

  it("leaves a version already at or past the next minor alone", () => {
    assert.equal(decideBump({ current: "1.8.0", released: "1.7.0", feat: true }), null);
    assert.equal(decideBump({ current: "1.8.0", released: "1.7.0", feat: false }), null);
    assert.equal(decideBump({ current: "1.9.2", released: "1.7.0", feat: true }), null);
    assert.equal(decideBump({ current: "2.0.0", released: "1.7.4", feat: true }), null);
  });

  it("throws when main is behind production", () => {
    assert.throws(
      () => decideBump({ current: "1.6.9", released: "1.7.0" }),
      /below the released 1\.7\.0/,
    );
    assert.throws(() => decideBump({ current: "1.7.0", released: "2.0.0", feat: true }));
  });

  it("throws on a missing or malformed version", () => {
    assert.throws(() => decideBump({ current: "1.7.0", released: null }), ReleaseVersionError);
    assert.throws(() => decideBump({ current: "1.7", released: "1.7.0" }), ReleaseVersionError);
    assert.throws(() => decideBump(), ReleaseVersionError);
  });

  it("composes with bumpSemver into the target version", () => {
    const cases = [
      [{ current: "1.7.0", released: "1.7.0", feat: false }, "1.7.1"],
      [{ current: "1.7.0", released: "1.7.0", feat: true }, "1.8.0"],
      [{ current: "1.7.1", released: "1.7.0", feat: true }, "1.8.0"],
    ];
    for (const [input, want] of cases) {
      assert.equal(bumpSemver(input.current, decideBump(input)), want);
    }
  });
});

describe("hasFeatCommits", () => {
  it("finds feat:, feat(scope):, feat!: and feat(scope)!:", () => {
    assert.equal(hasFeatCommits(["feat: add login"]), true);
    assert.equal(hasFeatCommits(["fix: x", "feat(web): add export (#12)"]), true);
    assert.equal(hasFeatCommits(["feat!: drop v1 api"]), true);
    assert.equal(hasFeatCommits(["feat(mobile)!: new sync"]), true);
    assert.equal(hasFeatCommits(["  feat: leading space"]), true);
  });

  it("ignores other types and lookalikes", () => {
    assert.equal(hasFeatCommits([]), false);
    assert.equal(hasFeatCommits(["fix: feat: not a feat"]), false);
    assert.equal(hasFeatCommits(["feature: nope"]), false);
    assert.equal(hasFeatCommits(["feat add login"]), false);
    assert.equal(hasFeatCommits(["feat():"]), false);
    assert.equal(hasFeatCommits(["feat: "]), false);
    assert.equal(hasFeatCommits(["Feat: capitalised"]), false);
    assert.equal(hasFeatCommits(["chore(release): mobile 1.8.0", "docs: feat notes"]), false);
    assert.equal(hasFeatCommits([null, undefined, 3]), false);
  });

  it("accepts a newline-joined string", () => {
    assert.equal(hasFeatCommits("fix: a\nfeat(desktop): b\n"), true);
    assert.equal(hasFeatCommits("fix: a\nchore: b"), false);
    assert.equal(hasFeatCommits(undefined), false);
  });
});

describe("setPackageVersion", () => {
  it("replaces only the top-level version and keeps formatting byte for byte", () => {
    const out = setPackageVersion(PKG, "1.8.0");
    assert.equal(out, PKG.replace('"version": "1.7.0"', '"version": "1.8.0"'));
    assert.equal(JSON.parse(out).engines.version, "9.9.9");
  });

  it("works when version is the last key and with odd spacing", () => {
    const text = '{"name":"x",\n\t"version" :   "0.5.1"}';
    assert.equal(setPackageVersion(text, "0.5.2"), '{"name":"x",\n\t"version" :   "0.5.2"}');
  });

  it("is not fooled by version text inside strings or arrays", () => {
    const text = `{
  "description": "the \\"version\\": \\"0.0.1\\" key",
  "files": ["version", {"version": "3.0.0"}],
  "version": "1.0.0"
}`;
    const out = JSON.parse(setPackageVersion(text, "1.0.1"));
    assert.equal(out.version, "1.0.1");
    assert.equal(out.description, 'the "version": "0.0.1" key');
    assert.deepEqual(out.files, ["version", { version: "3.0.0" }]);
  });

  it("throws when there is no top-level version", () => {
    assert.throws(
      () => setPackageVersion('{"name":"x","engines":{"version":"1.0.0"}}', "1.0.1"),
      /found 0/,
    );
  });

  it("throws when the top-level version appears twice", () => {
    assert.throws(
      () => setPackageVersion('{"version":"1.0.0","version":"1.0.1"}', "1.0.2"),
      /found 2/,
    );
  });

  it("throws on a non-string version, bad JSON, a non-object and a bad target", () => {
    assert.throws(() => setPackageVersion('{"version": 1}', "1.0.1"), /not a string/);
    assert.throws(() => setPackageVersion('{"version": "1.0.0",', "1.0.1"), /not valid JSON/);
    assert.throws(() => setPackageVersion('["version"]', "1.0.1"), /not a JSON object/);
    assert.throws(() => setPackageVersion(PKG, "1.8"), ReleaseVersionError);
    assert.throws(() => setPackageVersion(PKG, "v1.8.0"), ReleaseVersionError);
  });
});

describe("checkBumpDiff", () => {
  it("accepts a one-line mobile bump", () => {
    const r = checkBumpDiff(bumpPatch(MOBILE, "1.7.0", "1.8.0"));
    assert.deepEqual(r, {
      ok: true,
      reason: null,
      versions: { mobile: { from: "1.7.0", to: "1.8.0" } },
    });
  });

  it("accepts both apps together, and a version with no trailing comma", () => {
    const patch =
      bumpPatch(MOBILE, "1.7.0", "1.7.1") + bumpPatch(DESKTOP, "0.5.1", "0.6.0", { comma: "" });
    const r = checkBumpDiff(patch);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(r.versions, {
      mobile: { from: "1.7.0", to: "1.7.1" },
      desktop: { from: "0.5.1", to: "0.6.0" },
    });
  });

  it("refuses any other file", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0") + bumpPatch("package.json", "0.0.1", "0.0.2");
    const r = checkBumpDiff(patch);
    assert.equal(r.ok, false);
    assert.match(r.reason, /package\.json is not a version file/);
    assert.equal(checkBumpDiff(bumpPatch("apps/web/package.json", "1.0.0", "1.0.1")).ok, false);
  });

  it("refuses extra changed lines alongside the version", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0").replace(
      '   "main": "expo-router/entry",',
      '-  "main": "expo-router/entry",\n+  "main": "evil.js",',
    );
    const r = checkBumpDiff(patch);
    assert.equal(r.ok, false);
    assert.match(r.reason, /-2 \+2/);
  });

  it("refuses an added-only or removed-only line", () => {
    const addOnly = bumpPatch(MOBILE, "1.7.0", "1.8.0").replace(/^-.*"version".*\n/m, "");
    assert.match(checkBumpDiff(addOnly).reason, /-0 \+1/);
  });

  it("refuses a nested version change (wrong indent)", () => {
    const r = checkBumpDiff(bumpPatch(MOBILE, "9.9.9", "9.9.10", { indent: "    " }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /not the top-level "version"/);
  });

  it("refuses a non-version key change of one line", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0")
      .replace('-  "version": "1.7.0",', '-  "name": "a",')
      .replace('+  "version": "1.8.0",', '+  "name": "b",');
    assert.equal(checkBumpDiff(patch).ok, false);
  });

  it("refuses a downgrade, a no-op and a non-semver value", () => {
    assert.match(checkBumpDiff(bumpPatch(MOBILE, "1.8.0", "1.7.9")).reason, /does not raise/);
    assert.match(checkBumpDiff(bumpPatch(MOBILE, "1.8.0", "1.8.0")).reason, /does not raise/);
    assert.match(checkBumpDiff(bumpPatch(MOBILE, "1.8.0", "1.9.0-rc.1")).reason, /plain x\.y\.z/);
  });

  it("refuses renames, mode changes, new / deleted files and binaries", () => {
    const base = bumpPatch(MOBILE, "1.7.0", "1.8.0");
    for (const header of [
      "new file mode 100644",
      "deleted file mode 100644",
      "old mode 100644",
      "new mode 100755",
      "similarity index 90%",
      "Binary files a/x and b/x differ",
    ]) {
      const patch = base.replace("index 1111111..2222222 100644", header);
      assert.equal(checkBumpDiff(patch).ok, false, header);
    }
    const renamed = base.replace(
      `diff --git a/${MOBILE} b/${MOBILE}`,
      `diff --git a/x.json b/${MOBILE}`,
    );
    assert.match(checkBumpDiff(renamed).reason, /renamed/);
  });

  it("refuses a mismatched ---/+++ header", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0").replace(
      `+++ b/${MOBILE}`,
      "+++ b/other.json",
    );
    assert.match(checkBumpDiff(patch).reason, /unexpected file header/);
  });

  it("refuses a file listed twice, an empty diff and text before the first header", () => {
    const dup = bumpPatch(MOBILE, "1.7.0", "1.8.0") + bumpPatch(MOBILE, "1.8.0", "1.9.0");
    assert.match(checkBumpDiff(dup).reason, /twice/);
    assert.match(checkBumpDiff("").reason, /empty/);
    assert.match(checkBumpDiff(undefined).reason, /empty/);
    assert.match(
      checkBumpDiff(`From abc\n${bumpPatch(MOBILE, "1.7.0", "1.8.0")}`).reason,
      /before the first diff header/,
    );
    assert.match(checkBumpDiff("diff --git a/x\n").reason, /unreadable diff header/);
  });

  it("refuses unexpected line types inside a section", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0").replace(" {", "?{");
    assert.match(checkBumpDiff(patch).reason, /unexpected diff line/);
  });

  it("tolerates the no-newline marker", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0") + "\\ No newline at end of file\n";
    assert.equal(checkBumpDiff(patch).ok, true);
  });

  it("checks numstat when given", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0");
    assert.equal(checkBumpDiff({ patch, numstat: `1\t1\t${MOBILE}\n` }).ok, true);
    assert.match(checkBumpDiff({ patch, numstat: `2\t1\t${MOBILE}` }).reason, /changes 2\+\/1-/);
    assert.match(
      checkBumpDiff({ patch, numstat: `1\t1\t${MOBILE}\n1\t1\t${DESKTOP}` }).reason,
      /different files/,
    );
    assert.match(checkBumpDiff({ patch, numstat: `-\t-\t${MOBILE}` }).reason, /changes -\+\/--/);
    assert.match(checkBumpDiff({ patch, numstat: "garbage" }).reason, /unreadable numstat/);
    assert.equal(checkBumpDiff({ patch }).ok, true);
  });

  it("enforces expected files and targets", () => {
    const patch = bumpPatch(MOBILE, "1.7.0", "1.8.0");
    assert.equal(checkBumpDiff(patch, { expect: { mobile: "1.8.0" } }).ok, true);
    assert.match(
      checkBumpDiff(patch, { expect: { mobile: "1.7.1" } }).reason,
      /raises to 1\.8\.0, expected 1\.7\.1/,
    );
    assert.match(
      checkBumpDiff(patch, { expect: { mobile: "1.8.0", desktop: "0.6.0" } }).reason,
      /expected changes to mobile, desktop/,
    );
    assert.match(
      checkBumpDiff(patch, { expect: { desktop: "0.6.0" } }).reason,
      /expected changes to desktop/,
    );
  });
});

describe("naming", () => {
  it("names the branch and commit from the bumps", () => {
    assert.equal(bumpBranchName({ mobile: "1.8.0", desktop: "0.6.0" }), "release/bump-1.8.0-0.6.0");
    assert.equal(bumpBranchName({ mobile: "1.8.0" }), "release/bump-1.8.0-none");
    assert.equal(bumpBranchName({ desktop: "0.6.0", mobile: null }), "release/bump-none-0.6.0");
    assert.equal(
      bumpCommitTitle({ desktop: "0.6.0", mobile: "1.8.0" }),
      "chore(release): mobile 1.8.0, desktop 0.6.0",
    );
    assert.equal(bumpCommitTitle({ desktop: "0.6.0" }), "chore(release): desktop 0.6.0");
  });

  it("refuses empty, unknown or malformed bumps", () => {
    assert.throws(() => bumpBranchName({}), /no version to bump/);
    assert.throws(() => bumpBranchName({ web: "1.0.0" }), /unknown app/);
    assert.throws(() => bumpBranchName({ mobile: "1.8" }), ReleaseVersionError);
    assert.throws(() => bumpCommitTitle(undefined), /no version to bump/);
  });

  it("writes a PR body with the marker, the train, the files and the footer", () => {
    const body = bumpPrBody({
      bumps: { mobile: "1.8.0" },
      reason: "pre-cut",
      trainIssue: 950,
      from: { mobile: "1.7.1" },
    });
    assert.ok(body.startsWith(BUMP_PR_MARKER));
    assert.match(body, /release train #950 \(pre-cut\)/);
    assert.match(body, /`apps\/mobile\/package\.json`: 1\.7\.1 → 1\.8\.0/);
    assert.ok(body.trimEnd().endsWith(PR_FOOTER));
    assert.doesNotMatch(body, /\b(Closes|Fixes|Resolves) #/i);
    assert.doesNotMatch(body, /\n\n\n/);
    const noTrain = bumpPrBody({ bumps: { desktop: "0.5.2" }, reason: "post-release" });
    assert.match(noTrain, /for the release train \(post-release\)/);
    assert.match(noTrain, /TestFlight/);
  });
});

// ── openBumpPr (real git, local bare origin, fake gh) ──────────────────────

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("openBumpPr", () => {
  let dir;
  let origin;
  let repo;
  // Git plumbing variables that a hook (pre-commit, pre-push, a worktree) sets.
  // The fixture's git, sh() and the code under test (through fakeExec's real
  // git) all inherit process.env. Left in place, `git init` / `config` /
  // `commit` / `push` would act on the real repository, as
  // comment-released-issues.test.mjs notes.
  const PLUMBING = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
  ];
  const scrubbedEnv = () => {
    const env = { ...process.env };
    for (const k of PLUMBING) delete env[k];
    return env;
  };
  let savedEnv;

  // A decoy repository that the planted GIT_DIR / GIT_INDEX_FILE point at, as
  // a hook would. They stay planted in process.env for the whole block, but
  // beforeEach removes every PLUMBING variable before each test and afterEach
  // puts them back. So the fixture's git, sh() and the library's real git
  // (through fakeExec) all run scrubbed. If that scrub missed a variable, those
  // calls would act on the decoy, and `after` would fail. This guards the real
  // repository when this file runs under a hook. It does not test openBumpPr
  // scrubbing its own environment: production runs it from the launchd factory
  // loop, never under a hook.
  let decoy;
  let decoyHead;
  const planted = {};
  before(() => {
    decoy = mkdtempSync(path.join(tmpdir(), "release-version-decoy-"));
    const env = scrubbedEnv();
    const g = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=D",
          "-c",
          "user.email=d@example.com",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd: decoy, env, encoding: "utf8" },
      ).trim();
    g("init", "-q", "-b", "main");
    writeFileSync(path.join(decoy, "decoy.txt"), "decoy\n");
    g("add", "decoy.txt");
    g("commit", "-q", "-m", "decoy");
    decoyHead = g("rev-parse", "HEAD");
    for (const k of ["GIT_DIR", "GIT_INDEX_FILE"]) planted[k] = process.env[k];
    process.env.GIT_DIR = path.join(decoy, ".git");
    process.env.GIT_INDEX_FILE = path.join(decoy, ".git", "index");
  });
  after(() => {
    for (const [k, v] of Object.entries(planted)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const env = scrubbedEnv();
    const g = (...args) =>
      execFileSync("git", ["-C", decoy, ...args], { env, encoding: "utf8" }).trim();
    try {
      assert.equal(g("rev-parse", "HEAD"), decoyHead);
      // --local: the developer's own GIT_CONFIG_GLOBAL is back by now.
      assert.throws(() => g("config", "--local", "--get", "user.name"));
      assert.equal(g("branch", "--list", "release/*"), "");
      assert.equal(
        g("worktree", "list", "--porcelain")
          .split("\n")
          .filter((l) => l.startsWith("worktree ")).length,
        1,
      );
    } finally {
      rmSync(decoy, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(
      ["GIT_CONFIG_GLOBAL", ...PLUMBING].map((k) => [k, process.env[k]]),
    );
    for (const k of PLUMBING) delete process.env[k];
    dir = mkdtempSync(path.join(tmpdir(), "release-version-test-"));
    // A stand-in for a developer's global git config that signs every commit,
    // with a signer that always fails: a fixture checkout that commits without
    // its own `commit.gpgsign false` fails here on every machine, not only on
    // one that signs.
    const globalConfig = path.join(dir, "global.gitconfig");
    writeFileSync(globalConfig, "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    origin = path.join(dir, "origin.git");
    repo = path.join(dir, "repo");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo]);
    sh(repo, "config", "user.name", "Test");
    sh(repo, "config", "user.email", "test@example.com");
    sh(repo, "config", "commit.gpgsign", "false");
    mkdirSync(path.join(repo, "apps", "mobile"), { recursive: true });
    mkdirSync(path.join(repo, "apps", "desktop"), { recursive: true });
    writeFileSync(path.join(repo, MOBILE), PKG);
    writeFileSync(
      path.join(repo, DESKTOP),
      PKG.replace("@drafto/mobile", "@drafto/desktop").replace("1.7.0", "0.5.1"),
    );
    writeFileSync(path.join(repo, ".gitignore"), "logs/\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "--quiet", "-m", "init");
    sh(repo, "remote", "add", "origin", origin);
    sh(repo, "push", "--quiet", "origin", "main");
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs under a global git config whose commit signing always fails", () => {
    // The guard above is live: a checkout without the override cannot commit.
    const bare = path.join(dir, "bare-checkout");
    execFileSync("git", ["clone", "--quiet", origin, bare]);
    sh(bare, "config", "user.name", "Bare");
    sh(bare, "config", "user.email", "b@example.com");
    writeFileSync(path.join(bare, "x.txt"), "x\n");
    sh(bare, "add", "x.txt");
    assert.throws(
      () =>
        execFileSync("git", ["commit", "--quiet", "-m", "x"], {
          cwd: bare,
          encoding: "utf8",
          stdio: "pipe",
        }),
      /gpg|sign/i,
    );
  });

  const ghRoutes = (prNumber = 951) => [
    ["gh pr list", "[]"],
    ["gh pr create", () => `https://github.com/JakubAnderwald/drafto/pull/${prNumber}\n`],
  ];

  it("commits a version-only change on a worktree of origin/main, pushes it and opens the PR", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(ghRoutes(), calls, { realGit: true }));
    const r = await openBumpPr({
      repoRoot: repo,
      bumps: { mobile: "1.8.0", desktop: "0.6.0" },
      reason: "pre-cut",
      trainIssue: 950,
      now: Date.parse("2026-11-28T10:00:00Z"),
    });
    assert.equal(r.number, 951);
    assert.equal(r.url, "https://github.com/JakubAnderwald/drafto/pull/951");
    assert.equal(r.branch, "release/bump-1.8.0-0.6.0");
    assert.equal(r.title, "chore(release): mobile 1.8.0, desktop 0.6.0");
    assert.deepEqual(r.versions, {
      mobile: { from: "1.7.0", to: "1.8.0" },
      desktop: { from: "0.5.1", to: "0.6.0" },
    });
    assert.equal(r.dryRun, false);
    assert.equal(r.existing, false);

    // The pushed branch is exactly the returned head, one commit on main.
    const remoteHead = sh(origin, "rev-parse", "refs/heads/release/bump-1.8.0-0.6.0");
    assert.equal(r.headSha, remoteHead);
    assert.equal(sh(origin, "rev-parse", `${remoteHead}^`), sh(origin, "rev-parse", "main"));
    const msg = sh(origin, "log", "-1", "--format=%B", remoteHead);
    assert.ok(msg.startsWith("chore(release): mobile 1.8.0, desktop 0.6.0\n"));
    assert.ok(msg.trimEnd().endsWith(COMMIT_TRAILER));

    // Its diff passes the same check the merge applies.
    const patch = sh(origin, "diff", "--src-prefix=a/", "--dst-prefix=b/", "main", remoteHead);
    const numstat = sh(origin, "diff", "--numstat", "main", remoteHead);
    const check = checkBumpDiff(
      { patch: `${patch}\n`, numstat },
      { expect: { mobile: "1.8.0", desktop: "0.6.0" } },
    );
    assert.equal(check.ok, true, check.reason);
    const mobileAfter = sh(origin, "show", `${remoteHead}:${MOBILE}`);
    assert.equal(`${mobileAfter}\n`, PKG.replace('"version": "1.7.0"', '"version": "1.8.0"'));

    // The PR: base main, head the branch, body with marker and footer.
    const create = calls.find((c) => c.startsWith("gh pr create"));
    assert.match(
      create,
      /--repo JakubAnderwald\/drafto --base main --head release\/bump-1\.8\.0-0\.6\.0/,
    );
    assert.match(create, /--title chore\(release\): mobile 1\.8\.0, desktop 0\.6\.0/);
    assert.ok(create.includes(BUMP_PR_MARKER));
    assert.ok(create.includes(PR_FOOTER));
    assert.ok(create.includes("release train #950"));

    // Hooks are bypassed (no node_modules in the temp worktree) and the
    // worktree is gone afterwards.
    const commit = calls.find((c) => c.includes(" commit "));
    assert.match(commit, /-c core\.hooksPath=\/dev\/null commit --no-verify/);
    assert.equal(
      sh(repo, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")).length,
      1,
    );
    const wtDir = path.join(repo, "logs", "release-train");
    assert.ok(existsSync(wtDir));
    assert.deepEqual(execFileSync("ls", [wtDir], { encoding: "utf8" }).trim(), "");
    // The main checkout is untouched.
    assert.equal(readFileSync(path.join(repo, MOBILE), "utf8"), PKG);
    assert.equal(sh(repo, "status", "--porcelain"), "");
  });

  it("bumps one app only and names the worktree under the given logDir", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(ghRoutes(960), calls, { realGit: true }));
    const logDir = path.join(dir, "scratch");
    const r = await openBumpPr({
      repoRoot: repo,
      bumps: { desktop: "0.5.2" },
      reason: "post-release",
      logDir,
    });
    assert.equal(r.number, 960);
    assert.equal(r.branch, "release/bump-none-0.5.2");
    const patch = sh(origin, "diff", "--src-prefix=a/", "--dst-prefix=b/", "main", r.headSha);
    assert.deepEqual(checkBumpDiff(`${patch}\n`).versions, {
      desktop: { from: "0.5.1", to: "0.5.2" },
    });
    const add = calls.find((c) => c.includes("worktree add"));
    assert.ok(add.includes(path.join(logDir, "wt-")), add);
    assert.ok(existsSync(logDir));
  });

  it("returns an already-open PR for the same branch without pushing", async () => {
    const calls = [];
    _setExecFileForTests(
      fakeExec(
        [
          [
            "gh pr list",
            [
              { number: 5, url: "u-fork", headRefOid: OTHER, isCrossRepository: true },
              { number: 7, url: "u7", headRefOid: HEAD, isCrossRepository: false },
            ],
          ],
        ],
        calls,
        { realGit: true },
      ),
    );
    const r = await openBumpPr({
      repoRoot: repo,
      bumps: { mobile: "1.7.1" },
      reason: "post-release",
    });
    assert.equal(r.number, 7);
    assert.equal(r.headSha, HEAD);
    assert.equal(r.existing, true);
    assert.ok(!calls.some((c) => c.includes(" push ") || c.includes("worktree add")));
    assert.ok(!calls.some((c) => c.startsWith("gh pr create")));
  });

  it("creates no worktree, commit, branch or PR in a dry run", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec([], calls, { realGit: true }));
    const r = await openBumpPr({
      repoRoot: repo,
      bumps: { mobile: "1.8.0" },
      reason: "pre-cut",
      trainIssue: 950,
      dryRun: true,
    });
    assert.equal(r.dryRun, true);
    assert.equal(r.number, null);
    assert.equal(r.headSha, null);
    assert.equal(r.branch, "release/bump-1.8.0-none");
    assert.deepEqual(r.versions, { mobile: { from: "1.7.0", to: "1.8.0" } });
    assert.ok(r.body.includes("1.7.0 → 1.8.0"));
    assert.ok(!calls.some((c) => c.startsWith("gh ")));
    assert.ok(!calls.some((c) => / (push|commit|worktree) /.test(c)));
    assert.equal(sh(origin, "branch", "--list", "release/*"), "");
  });

  it("refuses a target that doesn't raise main's version", async () => {
    _setExecFileForTests(fakeExec([], [], { realGit: true }));
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { mobile: "1.7.0" }, reason: "pre-cut" }),
      /already at 1\.7\.0/,
    );
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { mobile: "1.6.0" }, reason: "pre-cut" }),
      /refusing/,
    );
  });

  it("bumps against origin/main, not a stale local checkout", async () => {
    // Someone else raised mobile on origin; the local main is behind.
    const other = path.join(dir, "other");
    execFileSync("git", ["clone", "--quiet", origin, other]);
    sh(other, "config", "user.name", "Other");
    sh(other, "config", "user.email", "o@example.com");
    sh(other, "config", "commit.gpgsign", "false");
    writeFileSync(path.join(other, MOBILE), setPackageVersion(PKG, "1.7.5"));
    sh(other, "commit", "--quiet", "-am", "chore: bump");
    sh(other, "push", "--quiet", "origin", "main");
    const calls = [];
    _setExecFileForTests(fakeExec(ghRoutes(), calls, { realGit: true }));
    const r = await openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "pre-cut" });
    assert.deepEqual(r.versions.mobile, { from: "1.7.5", to: "1.8.0" });
    assert.equal(sh(origin, "rev-parse", `${r.headSha}^`), sh(origin, "rev-parse", "main"));
  });

  it("edits the same origin/main commit it read the versions from", async () => {
    sh(repo, "fetch", "--quiet", "origin", "main");
    const base0 = sh(repo, "rev-parse", "origin/main");
    // Between the version read and the worktree, origin/main moves on and a
    // fetch in the same repository picks it up.
    const other = path.join(dir, "other");
    const calls = [];
    _setExecFileForTests(
      fakeExec(
        [
          [
            "gh pr list",
            () => {
              execFileSync("git", ["clone", "--quiet", origin, other]);
              sh(other, "config", "user.name", "Other");
              sh(other, "config", "user.email", "o@example.com");
              sh(other, "config", "commit.gpgsign", "false");
              writeFileSync(path.join(other, MOBILE), setPackageVersion(PKG, "1.7.5"));
              sh(other, "commit", "--quiet", "-am", "chore: bump");
              sh(other, "push", "--quiet", "origin", "main");
              sh(repo, "fetch", "--quiet", "origin", "main");
              return "[]";
            },
          ],
          ["gh pr create", () => "https://github.com/JakubAnderwald/drafto/pull/951\n"],
        ],
        calls,
        { realGit: true },
      ),
    );
    const r = await openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "pre-cut" });
    assert.deepEqual(r.versions.mobile, { from: "1.7.0", to: "1.8.0" });
    assert.equal(sh(origin, "rev-parse", `${r.headSha}^`), base0);
    const patch = sh(
      origin,
      "diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      `${r.headSha}^`,
      r.headSha,
    );
    assert.deepEqual(checkBumpDiff(`${patch}\n`).versions.mobile, { from: "1.7.0", to: "1.8.0" });
    const create = calls.find((c) => c.startsWith("gh pr create"));
    assert.ok(create.includes("1.7.0 → 1.8.0"), create);
  });

  it("commits even when the checkout turns on signing with a failing signer", async () => {
    // The global config planted in beforeEach already sets gpg.program=false.
    sh(repo, "config", "commit.gpgsign", "true");
    const calls = [];
    _setExecFileForTests(fakeExec(ghRoutes(), calls, { realGit: true }));
    const r = await openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "pre-cut" });
    assert.equal(r.number, 951);
    assert.doesNotMatch(sh(origin, "cat-file", "commit", r.headSha), /^gpgsig /m);
    assert.ok(calls.some((c) => c.includes(" commit ") && c.includes("--no-gpg-sign")));
  });

  it("validates its arguments before touching anything", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec([], calls, { realGit: true }));
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: {}, reason: "pre-cut" }),
      /no version/,
    );
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "whenever" }),
      /reason must be/,
    );
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { web: "1.0.0" }, reason: "pre-cut" }),
      /unknown app/,
    );
    await assert.rejects(
      openBumpPr({
        repoRoot: repo,
        bumps: { mobile: "1.8.0" },
        reason: "pre-cut",
        trainIssue: "x",
      }),
      /bad train issue/,
    );
    assert.deepEqual(calls, []);
  });

  it("cleans up the worktree when the push fails, and opens no PR", async () => {
    const calls = [];
    const real = fakeExec([], calls, { realGit: true });
    _setExecFileForTests(async (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push")) {
        const err = new Error("push rejected");
        err.code = 1;
        err.stderr = "remote: denied";
        throw err;
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return { stdout: "[]" };
      return real(cmd, args, opts);
    });
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "pre-cut" }),
      /git -c core\.hooksPath=\/dev\/null failed: remote: denied/,
    );
    assert.ok(!calls.some((c) => c.startsWith("gh pr create")));
    const worktrees = sh(repo, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "));
    assert.equal(worktrees.length, 1);
  });

  it("throws when gh pr create prints no PR URL", async () => {
    const calls = [];
    _setExecFileForTests(
      fakeExec(
        [
          ["gh pr list", "[]"],
          ["gh pr create", "something odd"],
        ],
        calls,
        { realGit: true },
      ),
    );
    await assert.rejects(
      openBumpPr({ repoRoot: repo, bumps: { mobile: "1.8.0" }, reason: "pre-cut" }),
      /printed no PR URL/,
    );
  });
});

// ── checkBumpPr / mergeBumpPr (fake gh) ────────────────────────────────────

function prView(overrides = {}) {
  return {
    number: 951,
    url: "https://github.com/JakubAnderwald/drafto/pull/951",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefName: "release/bump-1.8.0-none",
    headRefOid: HEAD,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    mergeCommit: null,
    ...overrides,
  };
}

const threadsPage = (resolved, { next = null } = {}) => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: Boolean(next), endCursor: next },
          nodes: resolved.map((isResolved) => ({ isResolved })),
        },
      },
    },
  },
});

function prRoutes({
  view = prView(),
  checks = [
    { name: "ci", bucket: "pass" },
    { name: "sonar", bucket: "skipping" },
  ],
  threads = threadsPage([true]),
  diff = bumpPatch(MOBILE, "1.7.0", "1.8.0"),
  merge = { merged: true, sha: "c".repeat(40), message: "Pull Request successfully merged" },
  del = "",
} = {}) {
  return [
    ["gh pr view", view],
    ["gh pr checks", checks],
    ["gh api graphql", threads],
    ["gh pr diff", diff],
    ["--method PUT", merge],
    ["-X DELETE", del],
  ];
}

describe("checkBumpPr", () => {
  it("reports a ready PR", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(prRoutes(), calls));
    const r = await checkBumpPr(951);
    assert.equal(r.state, "OPEN");
    assert.equal(r.mergeable, true);
    assert.equal(r.headSha, HEAD);
    assert.equal(r.requiredChecks, "green");
    assert.equal(r.openThreads, 0);
    assert.equal(r.diffOk, true);
    assert.equal(r.refsOk, true);
    assert.deepEqual(r.versions, { mobile: { from: "1.7.0", to: "1.8.0" } });
    assert.equal(r.ready, true);
    assert.deepEqual(r.blockers, []);
    assert.ok(
      calls.some((c) => c.includes("gh pr checks 951 --repo JakubAnderwald/drafto --required")),
    );
    assert.ok(calls.some((c) => c.includes("gh pr diff 951 --repo JakubAnderwald/drafto")));
  });

  it("reads pending and red required checks, even when gh exits non-zero", async () => {
    const pendingErr = Object.assign(new Error("exit 8"), {
      code: 8,
      stdout: JSON.stringify([
        { name: "ci", bucket: "pending" },
        { name: "e2e", bucket: "pass" },
      ]),
      stderr: "",
    });
    _setExecFileForTests(fakeExec(prRoutes({ checks: pendingErr })));
    let r = await checkBumpPr(951);
    assert.equal(r.requiredChecks, "pending");
    assert.match(r.checksDetail, /ci: pending/);
    assert.equal(r.ready, false);

    _setExecFileForTests(
      fakeExec(
        prRoutes({
          checks: {
            code: 1,
            stdout: JSON.stringify([
              { name: "ci", bucket: "fail" },
              { name: "lint", bucket: "pending" },
            ]),
            stderr: "",
          },
        }),
      ),
    );
    r = await checkBumpPr(951);
    assert.equal(r.requiredChecks, "red");
    assert.match(r.blockers.join(";"), /required checks red \(ci: fail\)/);

    _setExecFileForTests(fakeExec(prRoutes({ checks: [{ name: "ci", bucket: "cancel" }] })));
    assert.equal((await checkBumpPr(951)).requiredChecks, "red");
  });

  it("treats no required checks, or unreadable output, as pending — never green", async () => {
    _setExecFileForTests(
      fakeExec(
        prRoutes({
          checks: { code: 1, stdout: "", stderr: "no required checks reported on the 'x' branch" },
        }),
      ),
    );
    let r = await checkBumpPr(951);
    assert.equal(r.requiredChecks, "pending");
    assert.match(r.checksDetail, /no required checks/);
    _setExecFileForTests(fakeExec(prRoutes({ checks: "[]" })));
    assert.equal((await checkBumpPr(951)).requiredChecks, "pending");
    _setExecFileForTests(
      fakeExec(prRoutes({ checks: { code: 1, stdout: "not json", stderr: "" } })),
    );
    assert.equal((await checkBumpPr(951)).requiredChecks, "pending");
  });

  it("counts unresolved threads across pages", async () => {
    const calls = [];
    let page = 0;
    const threads = () =>
      page++ === 0 ? threadsPage([false, true], { next: "CUR1" }) : threadsPage([false, false]);
    _setExecFileForTests(fakeExec(prRoutes({ threads }), calls));
    const r = await checkBumpPr(951);
    assert.equal(r.openThreads, 3);
    assert.equal(r.ready, false);
    assert.match(r.blockers.join(";"), /3 unresolved review thread/);
    const graphql = calls.filter((c) => c.startsWith("gh api graphql"));
    assert.equal(graphql.length, 2);
    assert.ok(graphql[1].includes("c=CUR1"));
    assert.ok(graphql[0].includes("p=951"));
  });

  it("throws when the threads can't be read", async () => {
    _setExecFileForTests(fakeExec(prRoutes({ threads: { data: null } })));
    await assert.rejects(checkBumpPr(951), /couldn't read PR #951's review threads/);
  });

  it("flags a diff that touches more than the version", async () => {
    const diff =
      bumpPatch(MOBILE, "1.7.0", "1.8.0") + bumpPatch("apps/web/package.json", "1.0.0", "1.0.1");
    _setExecFileForTests(fakeExec(prRoutes({ diff })));
    const r = await checkBumpPr(951);
    assert.equal(r.diffOk, false);
    assert.match(r.diffReason, /apps\/web\/package\.json is not a version file/);
    assert.equal(r.ready, false);
  });

  it("checks the diff against expected targets", async () => {
    _setExecFileForTests(fakeExec(prRoutes()));
    const r = await checkBumpPr(951, { expect: { mobile: "1.7.1" } });
    assert.equal(r.diffOk, false);
    assert.match(r.diffReason, /expected 1\.7\.1/);
  });

  it("maps mergeability: CONFLICTING → false, UNKNOWN → null", async () => {
    _setExecFileForTests(fakeExec(prRoutes({ view: prView({ mergeable: "CONFLICTING" }) })));
    let r = await checkBumpPr(951);
    assert.equal(r.mergeable, false);
    assert.equal(r.mergeableState, "CONFLICTING");
    assert.equal(r.ready, false);
    _setExecFileForTests(fakeExec(prRoutes({ view: prView({ mergeable: "UNKNOWN" }) })));
    r = await checkBumpPr(951);
    assert.equal(r.mergeable, null);
    assert.match(r.blockers.join(";"), /mergeable: UNKNOWN/);
  });

  it("refuses a fork, another base, a non-bump branch and a draft", async () => {
    const cases = [
      [{ isCrossRepository: true }, /fork/],
      [{ baseRefName: "release" }, /base is release/],
      [{ headRefName: "factory/issue-12" }, /not a release\/bump-\* branch/],
      [{ isDraft: true }, /draft/],
    ];
    for (const [over, re] of cases) {
      _setExecFileForTests(fakeExec(prRoutes({ view: prView(over) })));
      const r = await checkBumpPr(951);
      assert.equal(r.refsOk, false);
      assert.match(r.refsReason, re);
      assert.equal(r.ready, false);
    }
  });

  it("reports a merged PR's merge commit without reading checks", async () => {
    const calls = [];
    _setExecFileForTests(
      fakeExec(
        prRoutes({
          view: prView({
            state: "MERGED",
            mergeable: "UNKNOWN",
            mergeCommit: { oid: "d".repeat(40) },
          }),
        }),
        calls,
      ),
    );
    const r = await checkBumpPr("951");
    assert.equal(r.state, "MERGED");
    assert.equal(r.mergeCommitSha, "d".repeat(40));
    assert.equal(r.requiredChecks, null);
    assert.equal(r.openThreads, null);
    assert.equal(r.diffOk, null);
    assert.equal(r.ready, false);
    assert.deepEqual(r.blockers, ["PR is merged"]);
    assert.deepEqual(
      calls.filter((c) => !c.startsWith("gh pr view")),
      [],
    );
  });

  it("reports a closed PR", async () => {
    _setExecFileForTests(fakeExec(prRoutes({ view: prView({ state: "CLOSED" }) })));
    const r = await checkBumpPr(951);
    assert.equal(r.state, "CLOSED");
    assert.deepEqual(r.blockers, ["PR is closed"]);
  });

  it("refuses a bad PR number and surfaces a gh failure", async () => {
    await assert.rejects(checkBumpPr("12; rm"), /bad PR number/);
    await assert.rejects(checkBumpPr(0), /bad PR number/);
    _setExecFileForTests(
      fakeExec([["gh pr view", Object.assign(new Error("x"), { code: 1, stderr: "not found" })]]),
    );
    await assert.rejects(checkBumpPr(951), /gh pr view failed: not found/);
  });
});

describe("mergeBumpPr", () => {
  it("squash-merges pinned to the head and deletes the branch", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(prRoutes(), calls));
    const r = await mergeBumpPr(951, HEAD, { expect: { mobile: "1.8.0" } });
    assert.deepEqual(r, {
      number: 951,
      merged: true,
      mergeSha: "c".repeat(40),
      headSha: HEAD,
      branch: "release/bump-1.8.0-none",
      branchDeleted: true,
    });
    const put = calls.find((c) => c.includes("--method PUT"));
    assert.equal(
      put,
      `gh api --method PUT repos/JakubAnderwald/drafto/pulls/951/merge -f merge_method=squash -f sha=${HEAD}`,
    );
    const del = calls.find((c) => c.includes("-X DELETE"));
    assert.equal(
      del,
      "gh api -X DELETE repos/JakubAnderwald/drafto/git/refs/heads/release/bump-1.8.0-none",
    );
    assert.ok(calls.indexOf(put) < calls.indexOf(del));
  });

  it("reports a failed branch delete without throwing", async () => {
    _setExecFileForTests(
      fakeExec(
        prRoutes({
          del: Object.assign(new Error("x"), { code: 1, stderr: "Reference does not exist" }),
        }),
      ),
    );
    const r = await mergeBumpPr(951, HEAD);
    assert.equal(r.merged, true);
    assert.equal(r.branchDeleted, false);
  });

  for (const [name, opts, re] of [
    [
      "the checks are pending",
      { checks: [{ name: "ci", bucket: "pending" }] },
      /required checks pending/,
    ],
    ["the checks are red", { checks: [{ name: "ci", bucket: "fail" }] }, /required checks red/],
    ["a thread is open", { threads: threadsPage([false]) }, /1 unresolved review thread/],
    [
      "the diff is not version-only",
      { diff: bumpPatch(MOBILE, "1.7.0", "1.8.0").replace(" {", "-{\n+[") },
      /diff:/,
    ],
    ["it conflicts", { view: prView({ mergeable: "CONFLICTING" }) }, /mergeable: CONFLICTING/],
    ["it is already merged", { view: prView({ state: "MERGED" }) }, /PR is merged/],
    ["it is on another branch", { view: prView({ headRefName: "feat/x" }) }, /not a release\/bump/],
  ]) {
    it(`refuses, merging nothing, when ${name}`, async () => {
      const calls = [];
      _setExecFileForTests(fakeExec(prRoutes(opts), calls));
      await assert.rejects(mergeBumpPr(951, HEAD), (err) => {
        assert.ok(err instanceof ReleaseVersionError);
        assert.match(err.message, re);
        assert.match(err.message, /nothing merged/);
        return true;
      });
      assert.ok(!calls.some((c) => c.includes("--method PUT") || c.includes("-X DELETE")));
    });
  }

  it("refuses when the head moved since the caller checked", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(prRoutes({ view: prView({ headRefOid: OTHER }) }), calls));
    await assert.rejects(mergeBumpPr(951, HEAD), /head is bbbbbbbbbbbb, not aaaaaaaaaaaa/);
    assert.ok(!calls.some((c) => c.includes("--method PUT")));
  });

  it("refuses when the expected targets don't match", async () => {
    const calls = [];
    _setExecFileForTests(fakeExec(prRoutes(), calls));
    await assert.rejects(
      mergeBumpPr(951, HEAD, { expect: { desktop: "0.6.0" } }),
      /expected changes to desktop/,
    );
    assert.ok(!calls.some((c) => c.includes("--method PUT")));
  });

  it("needs a full head sha and a valid PR number", async () => {
    _setExecFileForTests(fakeExec([]));
    await assert.rejects(mergeBumpPr(951, "abc123"), /40-hex head sha/);
    await assert.rejects(mergeBumpPr(951), /40-hex head sha/);
    await assert.rejects(mergeBumpPr("x", HEAD), /bad PR number/);
  });

  it("throws when GitHub refuses the merge, and deletes nothing", async () => {
    const calls = [];
    _setExecFileForTests(
      fakeExec(
        prRoutes({
          merge: {
            code: 1,
            stdout: JSON.stringify({ message: "Head branch was modified" }),
            stderr: "HTTP 409",
          },
        }),
        calls,
      ),
    );
    await assert.rejects(
      mergeBumpPr(951, HEAD),
      /GitHub refused the merge of PR #951 at aaaaaaaaaaaa: Head branch was modified/,
    );
    assert.ok(!calls.some((c) => c.includes("-X DELETE")));

    _setExecFileForTests(
      fakeExec(prRoutes({ merge: { merged: false, message: "not mergeable" } })),
    );
    await assert.rejects(mergeBumpPr(951, HEAD), /not mergeable/);
  });
});

// ── CLI ─────────────────────────────────────────────────────────────────────

describe("CLI", () => {
  it("decide prints the kind and target", async () => {
    assert.deepEqual(
      await main(["decide", "--current", "1.7.0", "--released", "1.7.0", "--feat", "1"]),
      {
        kind: "minor",
        target: "1.8.0",
      },
    );
    assert.deepEqual(await main(["decide", "--current", "1.7.1", "--released", "1.7.0"]), {
      kind: null,
      target: null,
    });
  });

  it("check-pr passes the expectations through", async () => {
    _setExecFileForTests(fakeExec(prRoutes()));
    const r = await main(["check-pr", "--pr", "951", "--expect-mobile", "1.8.0"]);
    assert.equal(r.ready, true);
    _setExecFileForTests(fakeExec(prRoutes()));
    const bad = await main(["check-pr", "--pr", "951", "--expect-desktop", "0.6.0"]);
    assert.equal(bad.diffOk, false);
  });

  it("refuses unknown commands and missing flags", async () => {
    await assert.rejects(main(["nope"]), /usage/);
    await assert.rejects(main(["decide", "--current", "1.7.0"]), /--released is required/);
  });

  it("prints JSON on stdout, and {error} on stderr with exit 1", () => {
    const ok = spawnSync(
      process.execPath,
      [CLI, "decide", "--current", "1.7.0", "--released", "1.7.0"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { kind: "patch", target: "1.7.1" });
    const bad = spawnSync(
      process.execPath,
      [CLI, "decide", "--current", "1.6.0", "--released", "1.7.0"],
      {
        encoding: "utf8",
      },
    );
    assert.equal(bad.status, 1);
    assert.match(JSON.parse(bad.stderr).error, /below the released/);
  });
});
