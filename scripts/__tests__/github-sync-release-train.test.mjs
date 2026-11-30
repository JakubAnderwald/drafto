import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The support pipeline's read of the release train's on/off switch.
// With logs/release-train.json `enabled: true`, a merged web fix waits for the
// train, so state-change-info reports `webShipsOnMerge: false` and the support
// agent stops promising "live on drafto.eu now". Every test passes an explicit
// file / env / exists, so none reads the machine's real release-train.json:
// the reader never falls back to this checkout's logs/release-train.json, so a
// DRAFTO_FACTORY_CHECKOUT under tmpDir isolates a read completely.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "lib", "github-sync.mjs");
const REPO_ROOT = path.resolve(HERE, "..", "..");

let lib;
let tmpDir;

beforeEach(async () => {
  lib = await import(`../lib/github-sync.mjs?t=${Date.now()}-${Math.random()}`);
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gh-sync-train-"));
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

async function writeTrain(contents, name = "release-train.json") {
  const file = path.join(tmpDir, name);
  await fsp.writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return file;
}

const never = () => false;

describe("DEFAULT_RELEASE_TRAIN_STATE_PATH", () => {
  it("is logs/release-train.json under the repo root, like the other state files", () => {
    assert.equal(
      lib.DEFAULT_RELEASE_TRAIN_STATE_PATH,
      path.join(REPO_ROOT, "logs", "release-train.json"),
    );
  });

  it("names the factory checkout the launchd plist runs", () => {
    assert.equal(lib.DEFAULT_FACTORY_CHECKOUT, "/Volumes/DraftoFactory/drafto-factory");
  });
});

describe("resolveReleaseTrainStatePath (pure)", () => {
  it("an explicit file wins over everything", () => {
    const out = lib.resolveReleaseTrainStatePath({
      file: "/x/flag.json",
      env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "/x/env.json" },
      exists: () => true,
    });
    assert.equal(out, "/x/flag.json");
  });

  it("DRAFTO_RELEASE_TRAIN_STATE_FILE wins over the factory checkout", () => {
    const out = lib.resolveReleaseTrainStatePath({
      env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: " /x/env.json " },
      exists: () => true,
    });
    assert.equal(out, "/x/env.json");
  });

  it("blank file / env values are ignored", () => {
    const seen = [];
    const out = lib.resolveReleaseTrainStatePath({
      file: "  ",
      env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "" },
      exists: (p) => {
        seen.push(p);
        return false;
      },
    });
    assert.equal(out, "/Volumes/DraftoFactory/drafto-factory/logs/release-train.json");
    // Only the checkout is probed, never the file: the read tells ENOENT from
    // a broken path.
    assert.deepEqual(seen, ["/Volumes/DraftoFactory/drafto-factory"]);
  });

  it("picks the factory checkout's file", () => {
    const out = lib.resolveReleaseTrainStatePath({
      env: {},
      exists: (p) => p === "/Volumes/DraftoFactory/drafto-factory",
    });
    assert.equal(out, "/Volumes/DraftoFactory/drafto-factory/logs/release-train.json");
  });

  it("follows DRAFTO_BUILDS_VOLUME_DIR, the beta-build-root.sh volume knob", () => {
    const out = lib.resolveReleaseTrainStatePath({
      env: { DRAFTO_BUILDS_VOLUME_DIR: "/Volumes/Other" },
      exists: (p) => p === "/Volumes/Other/drafto-factory",
    });
    assert.equal(out, "/Volumes/Other/drafto-factory/logs/release-train.json");
  });

  it("DRAFTO_FACTORY_CHECKOUT wins over the volume knob", () => {
    const out = lib.resolveReleaseTrainStatePath({
      env: { DRAFTO_FACTORY_CHECKOUT: "/srv/factory", DRAFTO_BUILDS_VOLUME_DIR: "/Volumes/Other" },
      exists: (p) => p === "/srv/factory",
    });
    assert.equal(out, "/srv/factory/logs/release-train.json");
  });

  it("keeps the factory checkout's path when the checkout is missing", () => {
    const out = lib.resolveReleaseTrainStatePath({ env: {}, exists: never });
    assert.equal(out, "/Volumes/DraftoFactory/drafto-factory/logs/release-train.json");
  });

  it("never picks this checkout's own logs/release-train.json, even when it exists", () => {
    for (const exists of [never, (p) => p === lib.DEFAULT_RELEASE_TRAIN_STATE_PATH]) {
      assert.notEqual(
        lib.resolveReleaseTrainStatePath({ env: {}, exists }),
        lib.DEFAULT_RELEASE_TRAIN_STATE_PATH,
      );
    }
  });

  it("says whether a missing file proves the train is off", () => {
    const checkout = "/Volumes/DraftoFactory/drafto-factory";
    // A named file proves "off" by its absence only when its directory is
    // there: a pin onto a locked build volume can't be read.
    for (const [exists, missingMeansOff] of [
      [never, false],
      [(p) => p === "/x", true],
    ]) {
      assert.deepEqual(lib.resolveReleaseTrainStateSource({ file: "/x/f.json", exists }), {
        path: "/x/f.json",
        source: "explicit",
        missingMeansOff,
        anchor: "/x",
      });
      assert.deepEqual(
        lib.resolveReleaseTrainStateSource({
          env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "/x/e.json" },
          exists,
        }),
        { path: "/x/e.json", source: "env", missingMeansOff, anchor: "/x" },
      );
    }
    const factoryFile = path.join(checkout, "logs", "release-train.json");
    assert.deepEqual(
      lib.resolveReleaseTrainStateSource({ env: {}, exists: (p) => p === checkout }),
      { path: factoryFile, source: "factory", missingMeansOff: true, anchor: checkout },
    );
    assert.deepEqual(lib.resolveReleaseTrainStateSource({ env: {}, exists: never }), {
      path: factoryFile,
      source: "factory",
      missingMeansOff: false,
      anchor: checkout,
    });
  });

  it("tolerates no options and a null env", () => {
    assert.equal(typeof lib.resolveReleaseTrainStatePath(), "string");
    assert.equal(
      lib.resolveReleaseTrainStatePath({ env: null, exists: never }),
      "/Volumes/DraftoFactory/drafto-factory/logs/release-train.json",
    );
  });
});

describe("parseReleaseTrainEnabled (pure)", () => {
  it("is on only for a literal enabled: true", () => {
    assert.equal(lib.parseReleaseTrainEnabled(JSON.stringify({ version: 1, enabled: true })), true);
    assert.equal(
      lib.parseReleaseTrainEnabled(JSON.stringify({ version: 1, enabled: false })),
      false,
    );
    assert.equal(lib.parseReleaseTrainEnabled(JSON.stringify({ version: 1 })), false);
    assert.equal(lib.parseReleaseTrainEnabled(JSON.stringify({ enabled: "true" })), false);
    assert.equal(lib.parseReleaseTrainEnabled(JSON.stringify({ enabled: 1 })), false);
  });

  it("ignores the rest of the train state", () => {
    const state = {
      version: 1,
      enabled: true,
      bootstrapped: true,
      train: { issue: 900, state: "releasing" },
      unknownKey: { kept: true },
    };
    assert.equal(lib.parseReleaseTrainEnabled(JSON.stringify(state)), true);
  });

  it("counts a corrupt or non-object file as ON (never claim a staged fix is live)", () => {
    assert.equal(lib.parseReleaseTrainEnabled("{not json"), true);
    assert.equal(lib.parseReleaseTrainEnabled(""), true);
    assert.equal(lib.parseReleaseTrainEnabled("null"), true);
    assert.equal(lib.parseReleaseTrainEnabled("[]"), true);
    assert.equal(lib.parseReleaseTrainEnabled("42"), true);
    assert.equal(lib.parseReleaseTrainEnabled('"enabled"'), true);
  });
});

describe("readReleaseTrainEnabled (fs)", () => {
  it("a missing file means the train is off", async () => {
    assert.equal(await lib.readReleaseTrainEnabled(path.join(tmpDir, "absent.json")), false);
  });

  it("a path through a regular file (ENOTDIR) is a broken path, not proof of off: on", async () => {
    const file = await writeTrain({ enabled: true });
    assert.equal(await lib.readReleaseTrainEnabled(path.join(file, "nested.json")), true);
    assert.deepEqual(await lib.readReleaseTrainFlags(path.join(file, "nested.json")), {
      enabled: true,
      webStaged: true,
    });
  });

  it("reads enabled true / false", async () => {
    assert.equal(await lib.readReleaseTrainEnabled(await writeTrain({ enabled: true })), true);
    assert.equal(
      await lib.readReleaseTrainEnabled(await writeTrain({ enabled: false }, "off.json")),
      false,
    );
  });

  it("a corrupt file means on", async () => {
    assert.equal(await lib.readReleaseTrainEnabled(await writeTrain('{"enabled": tr')), true);
  });

  it("any other read failure (a directory in the way) means on", async () => {
    const dir = path.join(tmpDir, "release-train.json");
    await fsp.mkdir(dir);
    assert.equal(await lib.readReleaseTrainEnabled(dir), true);
  });
});

describe("getReleaseTrainStatus", () => {
  it("reports enabled, webShipsOnMerge and the path it read", async () => {
    const file = await writeTrain({ enabled: true });
    assert.deepEqual(await lib.getReleaseTrainStatus({ file }), {
      enabled: true,
      webStaged: false,
      webShipsOnMerge: false,
      liveNoticeFollows: true,
      path: file,
    });
  });

  it("train off: web ships on merge", async () => {
    const file = await writeTrain({ enabled: false });
    assert.deepEqual(await lib.getReleaseTrainStatus({ file }), {
      enabled: false,
      webStaged: false,
      webShipsOnMerge: true,
      liveNoticeFollows: false,
      path: file,
    });
  });

  it("train off but web still staged: web does not ship on merge", async () => {
    const file = await writeTrain({ enabled: false, webStaged: true });
    assert.deepEqual(await lib.getReleaseTrainStatus({ file }), {
      enabled: false,
      webStaged: true,
      webShipsOnMerge: false,
      liveNoticeFollows: false,
      path: file,
    });
  });

  it("train off and web unstaged again: web ships on merge", async () => {
    const file = await writeTrain({ enabled: false, webStaged: false });
    const out = await lib.getReleaseTrainStatus({ file });
    assert.equal(out.webShipsOnMerge, true);
  });

  it("only a literal webStaged: true counts; a corrupt or unreadable file counts as staged", async () => {
    assert.equal(lib.parseReleaseTrainWebStaged(JSON.stringify({ webStaged: true })), true);
    assert.equal(lib.parseReleaseTrainWebStaged(JSON.stringify({ webStaged: "true" })), false);
    assert.equal(lib.parseReleaseTrainWebStaged(JSON.stringify({ enabled: true })), false);
    assert.equal(lib.parseReleaseTrainWebStaged("{nope"), true);
    assert.equal(lib.parseReleaseTrainWebStaged("[]"), true);
    assert.deepEqual(await lib.readReleaseTrainFlags(path.join(tmpDir, "absent.json")), {
      enabled: false,
      webStaged: false,
    });
    const dir = path.join(tmpDir, "staged-dir.json");
    await fsp.mkdir(dir);
    assert.deepEqual(await lib.readReleaseTrainFlags(dir), { enabled: true, webStaged: true });
  });

  it("factory checkout missing (volume locked): unverifiable, never ships", async () => {
    const checkout = path.join(tmpDir, "absent-checkout");
    const out = await lib.getReleaseTrainStatus({
      env: { DRAFTO_FACTORY_CHECKOUT: checkout },
      exists: never,
    });
    assert.deepEqual(out, {
      enabled: true,
      webStaged: true,
      webShipsOnMerge: false,
      liveNoticeFollows: false,
      path: path.join(checkout, "logs", "release-train.json"),
      unverifiable: true,
    });
  });

  it("a stale primary-checkout copy saying off never stands in for a missing factory checkout", async () => {
    // The old reader fell back to this checkout's logs/release-train.json when
    // the factory checkout was missing. A stale {enabled:false, webStaged:false}
    // there must not read as off: stub `exists` to claim it exists, and the
    // state is still unverifiable, from the factory path.
    const stale = await writeTrain({ enabled: false, webStaged: false }, "local-copy.json");
    const checkout = path.join(tmpDir, "absent-checkout");
    const out = await lib.getReleaseTrainStatus({
      env: { DRAFTO_FACTORY_CHECKOUT: checkout },
      exists: (p) => p === lib.DEFAULT_RELEASE_TRAIN_STATE_PATH || p === stale,
    });
    assert.equal(out.path, path.join(checkout, "logs", "release-train.json"));
    assert.equal(out.unverifiable, true);
    assert.equal(out.webShipsOnMerge, false);
    assert.equal(out.liveNoticeFollows, false);
  });

  it("factory checkout mounted without the file: the train never ran, web ships", async () => {
    const checkout = path.join(tmpDir, "drafto-factory");
    await fsp.mkdir(checkout, { recursive: true });
    const out = await lib.getReleaseTrainStatus({
      env: { DRAFTO_FACTORY_CHECKOUT: checkout },
      exists: (p) => p === checkout,
    });
    assert.equal(out.unverifiable, undefined);
    assert.equal(out.path, path.join(checkout, "logs", "release-train.json"));
    assert.equal(out.webShipsOnMerge, true);
    assert.equal(out.liveNoticeFollows, false);
  });

  it("factory checkout whose logs path is a regular file (ENOTDIR): on and staged, not unverifiable", async () => {
    const checkout = path.join(tmpDir, "drafto-factory");
    await fsp.mkdir(checkout, { recursive: true });
    await fsp.writeFile(path.join(checkout, "logs"), "not a directory");
    const out = await lib.getReleaseTrainStatus({ env: { DRAFTO_FACTORY_CHECKOUT: checkout } });
    assert.equal(out.enabled, true);
    assert.equal(out.webStaged, true);
    assert.equal(out.webShipsOnMerge, false);
    assert.equal(out.liveNoticeFollows, false);
    assert.equal(Object.hasOwn(out, "unverifiable"), false);
  });

  it("checkout gone between the probe and the read: unverifiable, never off", async () => {
    // The resolver sees the checkout (first probe), then the volume unmounts:
    // the read's ENOENT re-probes the anchor and finds it gone.
    let calls = 0;
    const exists = () => calls++ === 0;
    const out = await lib.getReleaseTrainStatus({
      env: { DRAFTO_FACTORY_CHECKOUT: path.join(tmpDir, "unmounting", "drafto-factory") },
      exists,
    });
    assert.equal(calls, 2, "resolver probe plus the re-probe after ENOENT");
    assert.equal(out.enabled, true);
    assert.equal(out.webStaged, true);
    assert.equal(out.webShipsOnMerge, false);
    assert.equal(out.liveNoticeFollows, false);
    assert.equal(out.unverifiable, true);
  });

  it("unverifiable comes from the read, not a later probe that sees the volume again", async () => {
    // The resolver finds the checkout missing; it mounts afterwards. The
    // diagnostic still says unverifiable, because the read that produced the
    // flags couldn't verify anything.
    let calls = 0;
    const exists = () => calls++ !== 0;
    const out = await lib.getReleaseTrainStatus({
      env: { DRAFTO_FACTORY_CHECKOUT: path.join(tmpDir, "mounting", "drafto-factory") },
      exists,
    });
    assert.equal(out.enabled, true);
    assert.equal(out.webStaged, true);
    assert.equal(out.webShipsOnMerge, false);
    assert.equal(out.unverifiable, true);
  });

  it("pinned path on an unreachable volume: unverifiable, never ships", async () => {
    const file = path.join(tmpDir, "locked-volume", "drafto-factory", "logs", "release-train.json");
    const out = await lib.getReleaseTrainStatus({ env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: file } });
    assert.deepEqual(out, {
      enabled: true,
      webStaged: true,
      webShipsOnMerge: false,
      liveNoticeFollows: false,
      path: file,
      unverifiable: true,
    });
  });

  it("liveNoticeFollows is true only for a readable file that says enabled: true", async () => {
    const cases = [
      [{ enabled: true }, true],
      [{ enabled: true, webStaged: true }, true],
      [{ enabled: false, webStaged: true }, false],
      [{ enabled: false }, false],
      [{ enabled: "true" }, false],
      ['{"enabled": tr', false],
      ["[]", false],
      ["null", false],
    ];
    for (const [i, [contents, want]] of cases.entries()) {
      const file = await writeTrain(contents, `live-${i}.json`);
      const out = await lib.getReleaseTrainStatus({ file });
      assert.equal(out.liveNoticeFollows, want, JSON.stringify(contents));
    }
    // Read failures never set it.
    assert.equal(
      Object.hasOwn(
        await lib.readReleaseTrainFlags(path.join(tmpDir, "absent.json")),
        "liveNoticeFollows",
      ),
      false,
    );
    const dir = path.join(tmpDir, "dir.json");
    await fsp.mkdir(dir);
    assert.equal((await lib.getReleaseTrainStatus({ file: dir })).liveNoticeFollows, false);
  });

  it("a missing file without proof of absence reads as unverifiable", async () => {
    const absent = path.join(tmpDir, "absent.json");
    assert.deepEqual(await lib.readReleaseTrainFlags(absent, { missingMeansOff: false }), {
      enabled: true,
      webStaged: true,
      unverifiable: true,
    });
    assert.deepEqual(
      await lib.readReleaseTrainFlags(absent, { anchor: tmpDir, exists: never }),
      { enabled: true, webStaged: true, unverifiable: true },
      "anchor gone on the re-probe",
    );
    assert.deepEqual(
      await lib.readReleaseTrainFlags(absent, { anchor: tmpDir, exists: () => true }),
      { enabled: false, webStaged: false },
      "anchor still there: genuinely absent, off",
    );
  });

  it("resolves the factory checkout's file through env", async () => {
    const checkout = path.join(tmpDir, "drafto-factory");
    await fsp.mkdir(path.join(checkout, "logs"), { recursive: true });
    const file = path.join(checkout, "logs", "release-train.json");
    await fsp.writeFile(file, JSON.stringify({ enabled: true }));
    const out = await lib.getReleaseTrainStatus({ env: { DRAFTO_BUILDS_VOLUME_DIR: tmpDir } });
    assert.deepEqual(out, {
      enabled: true,
      webStaged: false,
      webShipsOnMerge: false,
      liveNoticeFollows: true,
      path: file,
    });
  });
});

// gh mock covering the three calls getStateChangeInfo makes when it is handed
// the body: closing PR refs, the PR's files, issue events + comments.
function stateChangeExec(files) {
  return async (cmd, args) => {
    if (cmd !== "gh") throw new Error(`unexpected ${cmd}`);
    if (args[0] === "issue" && args.includes("closedByPullRequestsReferences")) {
      return { stdout: JSON.stringify({ closedByPullRequestsReferences: [{ number: 77 }] }) };
    }
    if (args[0] === "pr" && args[1] === "view") return { stdout: JSON.stringify({ files }) };
    if (args[0] === "api") return { stdout: "[]" };
    throw new Error(`unmatched gh ${args.join(" ")}`);
  };
}

describe("getStateChangeInfo — webShipsOnMerge", () => {
  const BODY = "<!-- drafto-support-agent v1\nzoho-thread-id: 123\n-->";

  it("train on: a web fix does not ship on merge", async () => {
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/web/src/a.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      trainStateFile: await writeTrain({ enabled: true }),
    });
    assert.deepEqual(info.platforms, ["web"]);
    assert.equal(info.webShipsOnMerge, false);
    assert.equal(info.liveNoticeFollows, true);
    assert.equal(info.zoho_thread_id, "123");
  });

  it("train off: web ships on merge, and the rest of the output is unchanged", async () => {
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/web/src/a.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      trainStateFile: await writeTrain({ enabled: false }),
    });
    assert.deepEqual(info, {
      zoho_thread_id: "123",
      platforms: ["web"],
      lastComment: null,
      webShipsOnMerge: true,
      liveNoticeFollows: false,
    });
  });

  it("train turned off before auto-assignment is back: a web fix still waits", async () => {
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/web/src/a.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      trainStateFile: await writeTrain({ enabled: false, webStaged: true }),
    });
    assert.equal(info.webShipsOnMerge, false);
    // Nothing will send a "Now live" comment: the train is off.
    assert.equal(info.liveNoticeFollows, false);
  });

  it("factory checkout unreachable: a web fix is never called live", async () => {
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/web/src/a.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      env: { DRAFTO_FACTORY_CHECKOUT: path.join(tmpDir, "locked-volume", "drafto-factory") },
      exists: never,
    });
    assert.equal(info.webShipsOnMerge, false);
    assert.equal(info.liveNoticeFollows, false);
  });

  it("no train file at an explicit path: web ships on merge (today's behaviour)", async () => {
    lib._setExecFileForTests(stateChangeExec([]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: path.join(tmpDir, "absent.json") },
    });
    assert.equal(info.webShipsOnMerge, true);
  });

  it("reads the factory checkout's file when no file is given", async () => {
    const checkout = path.join(tmpDir, "factory");
    await fsp.mkdir(path.join(checkout, "logs"), { recursive: true });
    await fsp.writeFile(
      path.join(checkout, "logs", "release-train.json"),
      JSON.stringify({ enabled: true }),
    );
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/mobile/x.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      env: { DRAFTO_FACTORY_CHECKOUT: checkout },
    });
    assert.equal(info.webShipsOnMerge, false);
    assert.deepEqual(info.platforms, ["mobile"]);
  });

  it("does not depend on platforms: a mobile-only fix still reports the flag", async () => {
    lib._setExecFileForTests(stateChangeExec([{ path: "apps/mobile/x.ts" }]));
    const info = await lib.getStateChangeInfo(5, {
      body: BODY,
      trainStateFile: await writeTrain({ enabled: true }),
    });
    assert.equal(info.webShipsOnMerge, false);
  });
});

describe("github-sync CLI — release train", () => {
  function run(args, env = {}) {
    return spawnSync("node", [CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
  }

  it("release-train-enabled prints {enabled, webStaged, webShipsOnMerge, liveNoticeFollows, path}", async () => {
    const file = await writeTrain({ version: 1, enabled: true });
    const r = run(["release-train-enabled", "--train-state-file", file]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      enabled: true,
      webStaged: false,
      webShipsOnMerge: false,
      liveNoticeFollows: true,
      path: file,
    });
  });

  it("release-train-enabled honours DRAFTO_RELEASE_TRAIN_STATE_FILE", async () => {
    const file = await writeTrain({ enabled: false });
    const r = run(["release-train-enabled"], { DRAFTO_RELEASE_TRAIN_STATE_FILE: file });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      enabled: false,
      webStaged: false,
      webShipsOnMerge: true,
      liveNoticeFollows: false,
      path: file,
    });
  });

  it("release-train-enabled with a missing file is off", () => {
    const file = path.join(tmpDir, "absent.json");
    const r = run(["release-train-enabled", "--train-state-file", file]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      enabled: false,
      webStaged: false,
      webShipsOnMerge: true,
      liveNoticeFollows: false,
      path: file,
    });
  });

  it("release-train-enabled with a file on an unreachable volume is unverifiable", () => {
    const file = path.join(tmpDir, "locked-volume", "drafto-factory", "logs", "release-train.json");
    const r = run(["release-train-enabled", "--train-state-file", file]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      enabled: true,
      webStaged: true,
      webShipsOnMerge: false,
      liveNoticeFollows: false,
      path: file,
      unverifiable: true,
    });
  });

  it("--train-state-file without a value is refused with a JSON error", () => {
    const r = run(["release-train-enabled", "--train-state-file"]);
    assert.notEqual(r.status, 0);
    assert.ok(JSON.parse(r.stderr.trim()).error);
  });

  it("the usage text lists the new subcommand and flag", () => {
    const r = run(["--help"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /release-train-enabled \[--train-state-file <path>\]/);
    assert.match(
      r.stdout,
      /state-change-info <issue-number> \[--bot-user <login>\] \[--body-file <path\|->\] \[--train-state-file <path>\]/,
    );
  });
});
