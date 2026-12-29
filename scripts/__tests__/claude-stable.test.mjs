import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

// Guards ADR-0115 and ADR-0124: unattended jobs run Claude Code from one stable
// path, so the macOS "removable volume" grant survives updates. A build without
// the grant raises a prompt, and while it waits the factory volume freezes
// (59 h, 2-5 Dec 2026). An app-bundle build is copied whole, because its
// signature covers the bundle and never verifies on the executable alone.

const here = dirname(fileURLToPath(import.meta.url));
const scripts = resolve(here, "..");
const syncPath = join(scripts, "claude-stable-sync.sh");
const helperPath = join(scripts, "lib", "claude-stable.sh");

// The fixed requirement the sync must verify against (never the binary's own).
const REQUIREMENT =
  '=identifier "com.anthropic.claude-code" and anchor apple generic and ' +
  "certificate leaf[subject.OU] = Q6L2SF6YDW";

describe("claude-stable-sync.sh", () => {
  let dir;
  let home;
  let versions;
  let destDir;
  let codesign;

  function writeVersion(name, content) {
    const p = join(versions, name);
    writeFileSync(p, content);
    chmodSync(p, 0o755);
    return p;
  }

  function pointInstallerAt(target) {
    const link = join(home, ".local", "bin", "claude");
    rmSync(link, { force: true });
    symlinkSync(target, link);
  }

  // A codesign stand-in: records its args; --verify --strict -R exits FAKE_CS_VERIFY.
  function run(extraEnv = {}) {
    return spawnSync("/bin/bash", [syncPath], {
      encoding: "utf8",
      timeout: 20_000,
      env: hermeticEnv({
        HOME: home,
        CLAUDE_STABLE_DIR: destDir,
        CLAUDE_STABLE_CODESIGN: codesign,
        FAKE_CS_VERIFY: "0",
        ...extraEnv,
      }),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-stable-"));
    home = join(dir, "home");
    versions = join(home, ".local", "share", "claude", "versions");
    destDir = join(home, ".local", "share", "claude-stable", "bin");
    mkdirSync(versions, { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    codesign = join(dir, "codesign");
    writeFileSync(
      codesign,
      [
        "#!/bin/bash",
        `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, "codesign-calls"))}`,
        'if [[ "$1 $2 $3" == "--verify --strict -R" ]]; then exit "${FAKE_CS_VERIFY:-0}"; fi',
        "exit 2",
      ].join("\n"),
    );
    chmodSync(codesign, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("passes bash -n", () => {
    const r = spawnSync("bash", ["-n", syncPath], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("copies the installer's current build to the stable path", () => {
    pointInstallerAt(writeVersion("2.1.335", "build-335"));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const dest = join(destDir, "claude");
    assert.equal(readFileSync(dest, "utf8"), "build-335");
    assert.equal(statSync(dest).mode & 0o777, 0o755);
    assert.match(r.stdout, /synced .*2\.1\.335 -> .*claude-stable\/bin\/claude/);
  });

  it("is a silent no-op when the copy is already current", () => {
    pointInstallerAt(writeVersion("2.1.335", "build-335"));
    assert.equal(run().status, 0);
    const before = statSync(join(destDir, "claude")).ino;
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(statSync(join(destDir, "claude")).ino, before, "the file was not replaced");
  });

  it("replaces the copy in place, atomically, after an update", () => {
    pointInstallerAt(writeVersion("2.1.335", "build-335"));
    assert.equal(run().status, 0);
    const oldIno = statSync(join(destDir, "claude")).ino;
    pointInstallerAt(writeVersion("2.1.337", "build-337"));
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(destDir, "claude"), "utf8"), "build-337");
    assert.notEqual(statSync(join(destDir, "claude")).ino, oldIno, "a rename, not an overwrite");
    assert.deepEqual(readdirSync(destDir), ["claude"], "no temp file is left behind");
  });

  it("verifies the source and the copy against Anthropic's fixed requirement", () => {
    pointInstallerAt(writeVersion("2.1.335", "build-335"));
    assert.equal(run().status, 0);
    const calls = readFileSync(join(dir, "codesign-calls"), "utf8").trim().split("\n");
    assert.equal(calls.length, 2, "the source, then the copy before it is renamed into place");
    for (const call of calls) {
      assert.ok(call.startsWith(`--verify --strict -R ${REQUIREMENT} `), call);
    }
    assert.ok(calls[0].endsWith("/versions/2.1.335"), calls[0]);
    assert.match(calls[1], /claude-stable\/bin\/\.claude\.tmp\.\d+$/);
  });

  it("refuses a binary that fails the requirement and keeps the current copy", () => {
    pointInstallerAt(writeVersion("2.1.335", "build-335"));
    assert.equal(run().status, 0);
    pointInstallerAt(writeVersion("2.1.337", "build-337"));
    const r = run({ FAKE_CS_VERIFY: "3" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED/);
    assert.equal(readFileSync(join(destDir, "claude"), "utf8"), "build-335");
    assert.deepEqual(readdirSync(destDir), ["claude"]);
  });

  it(
    "with the real codesign, refuses an Apple-signed binary that is not Anthropic's",
    {
      skip: process.platform !== "darwin" && "macOS only",
    },
    () => {
      pointInstallerAt("/bin/ls");
      const r = run({ CLAUDE_STABLE_CODESIGN: "/usr/bin/codesign" });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /REFUSED \/bin\/ls/);
      assert.equal(existsSync(join(destDir, "claude")), false);
    },
  );

  it("never keeps a copy silently because it equals an unverified source", () => {
    const src = writeVersion("2.1.335", "build-335");
    pointInstallerAt(src);
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, "claude"), "build-335");
    const r = run({ FAKE_CS_VERIFY: "3" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED/);
  });

  it("exits 0 with a note when there is no installed claude", () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to sync/);
    assert.equal(existsSync(destDir), false);
  });

  it("works from $HOME, never from the caller's directory", () => {
    const src = readFileSync(syncPath, "utf8");
    assert.match(src, /^cd "\$HOME"$/m);
    assert.match(src, /^set -euo pipefail$/m);
  });
});

describe("claude-stable-sync.sh with an app-bundle build", () => {
  const inBundle = join("claude.app", "Contents", "MacOS", "claude");
  let dir;
  let home;
  let destDir;
  let dest;
  let bundles;
  let codesign;

  // The installer's layout: versions/bundles/<id>/claude.app, a versioned
  // symlink to its executable, and ~/.local/bin/claude pointing at that.
  function install(version) {
    const versions = join(home, ".local", "share", "claude", "versions");
    const app = join(versions, "bundles", `${version}@abc.def`, "claude.app");
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    mkdirSync(join(app, "Contents", "_CodeSignature"), { recursive: true });
    writeFileSync(join(app, "Contents", "Info.plist"), `plist-${version}`);
    writeFileSync(join(app, "Contents", "_CodeSignature", "CodeResources"), `seal-${version}`);
    const exe = join(app, "Contents", "MacOS", "claude");
    writeFileSync(exe, `build-${version}`);
    chmodSync(exe, 0o755);
    symlinkSync(exe, join(versions, version));
    const link = join(home, ".local", "bin", "claude");
    rmSync(link, { force: true });
    symlinkSync(join(versions, version), link);
    return app;
  }

  // A codesign stand-in that behaves like the real one for a bundled build:
  // the executable verifies only inside its bundle.
  function run(extraEnv = {}) {
    return spawnSync("/bin/bash", [syncPath], {
      encoding: "utf8",
      timeout: 20_000,
      env: hermeticEnv({
        HOME: home,
        CLAUDE_STABLE_DIR: destDir,
        CLAUDE_STABLE_CODESIGN: codesign,
        ...extraEnv,
      }),
    });
  }

  function syncOk() {
    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r;
  }

  // The bundles/<copy> directory the stable path currently points into.
  const currentCopy = () => resolve(readlinkSync(dest), "..", "..", "..", "..");

  function age(path, days) {
    const t = Date.now() / 1000 - days * 86_400;
    utimesSync(path, t, t);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-stable-app-"));
    home = join(dir, "home");
    destDir = join(home, ".local", "share", "claude-stable", "bin");
    dest = join(destDir, "claude");
    bundles = join(home, ".local", "share", "claude-stable", "bundles");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    codesign = join(dir, "codesign");
    writeFileSync(
      codesign,
      [
        "#!/bin/bash",
        `[[ "$1 $2 $3 $4" == "--verify --strict -R "${JSON.stringify(REQUIREMENT)} ]] || exit 2`,
        'p="$5"',
        '[[ -n "${FAKE_CS_REFUSE:-}" && "$p" == *"$FAKE_CS_REFUSE"* ]] && exit 3',
        'app="${p%/Contents/MacOS/claude}"',
        '[[ "$app" == *.app && -f "$app/Contents/Info.plist" ]] || exit 1',
        '[[ -f "$app/Contents/_CodeSignature/CodeResources" ]] || exit 1',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(codesign, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the whole bundle and points the stable path into the copy", () => {
    install("2.1.355");
    const r = syncOk();
    assert.match(r.stdout, /synced .*claude\.app.* -> .*claude-stable\/bin\/claude/);
    assert.ok(readlinkSync(dest).startsWith(`${bundles}/`), readlinkSync(dest));
    assert.equal(readFileSync(dest, "utf8"), "build-2.1.355");
    assert.equal(statSync(dest).mode & 0o111, 0o111);
    const contents = join(currentCopy(), "claude.app", "Contents");
    assert.equal(readFileSync(join(contents, "Info.plist"), "utf8"), "plist-2.1.355");
    assert.ok(existsSync(join(contents, "_CodeSignature", "CodeResources")));
    assert.deepEqual(readdirSync(destDir), ["claude"], "no temp link is left behind");
  });

  it("replaces a bare copy, and a later bare build replaces the link", () => {
    mkdirSync(destDir, { recursive: true });
    writeFileSync(dest, "build-2.1.346");
    install("2.1.355");
    syncOk();
    assert.ok(lstatSync(dest).isSymbolicLink());
    const copied = readlinkSync(dest);

    const bare = join(home, "bare-claude");
    writeFileSync(bare, "bare-build");
    chmodSync(bare, 0o755);
    const link = join(home, ".local", "bin", "claude");
    rmSync(link);
    symlinkSync(bare, link);
    writeFileSync(codesign, "#!/bin/bash\nexit 0\n");
    syncOk();
    assert.ok(!lstatSync(dest).isSymbolicLink(), "a real file, at the granted path");
    assert.equal(readFileSync(dest, "utf8"), "bare-build");
    assert.equal(readFileSync(copied, "utf8"), "build-2.1.355", "not written through the link");
  });

  it("applies the same retention when a bare build supersedes a bundle", () => {
    install("2.1.353");
    syncOk();
    const oldest = currentCopy();
    install("2.1.354");
    syncOk();
    const superseded = currentCopy();
    age(oldest, 8);
    age(superseded, 10); // current for ten days, superseded only now
    const bare = join(home, "bare-claude");
    writeFileSync(bare, "bare-build");
    chmodSync(bare, 0o755);
    const link = join(home, ".local", "bin", "claude");
    rmSync(link);
    symlinkSync(bare, link);
    writeFileSync(codesign, "#!/bin/bash\nexit 0\n");
    syncOk();
    assert.equal(readFileSync(dest, "utf8"), "bare-build");
    assert.equal(existsSync(oldest), false, "expired copies are removed");
    assert.equal(existsSync(superseded), true, "the one just superseded stays");
  });

  it("never deletes the live copy when it is stopped right after the switch", () => {
    install("2.1.355");
    // An mv that does the rename and then stops the script, as launchd would.
    const stub = join(dir, "stub");
    mkdirSync(stub);
    writeFileSync(join(stub, "mv"), '#!/bin/bash\n/bin/mv "$@"\nkill -TERM "$PPID"\n');
    chmodSync(join(stub, "mv"), 0o755);
    const r = run({ PATH: `${stub}:${process.env.PATH}` });
    assert.notEqual(r.status, 0, "the run was stopped");
    assert.equal(readFileSync(dest, "utf8"), "build-2.1.355");
  });

  it("is a silent no-op when the copy is already current", () => {
    install("2.1.355");
    syncOk();
    const before = readlinkSync(dest);
    assert.equal(syncOk().stdout, "");
    assert.equal(readlinkSync(dest), before);
    assert.equal(readdirSync(bundles).length, 1);
  });

  it("makes a fresh copy when any file of the current one was changed", () => {
    install("2.1.355");
    syncOk();
    const damaged = currentCopy();
    writeFileSync(join(damaged, "claude.app", "Contents", "Info.plist"), "tampered");
    syncOk();
    assert.notEqual(currentCopy(), damaged);
    assert.equal(
      readFileSync(join(currentCopy(), "claude.app", "Contents", "Info.plist"), "utf8"),
      "plist-2.1.355",
    );
  });

  it("keeps the superseded copy for a claude still running from it", () => {
    install("2.1.354");
    syncOk();
    const old = currentCopy();
    age(old, 10); // current for ten days, superseded only now
    install("2.1.355");
    syncOk();
    assert.equal(readFileSync(dest, "utf8"), "build-2.1.355");
    assert.equal(readFileSync(join(old, inBundle), "utf8"), "build-2.1.354");
  });

  it("removes copies superseded more than seven days ago", () => {
    install("2.1.353");
    syncOk();
    const oldest = currentCopy();
    install("2.1.354");
    syncOk();
    age(oldest, 6.5);
    install("2.1.355");
    syncOk();
    assert.equal(existsSync(oldest), true, "six and a half days is within the seven");
    age(oldest, 7.1);
    install("2.1.356");
    syncOk();
    assert.equal(existsSync(oldest), false);
    assert.equal(readdirSync(bundles).length, 3, "only the expired copy is gone");
  });

  it("removes expired copies on a run with nothing to sync, and never the live one", () => {
    install("2.1.354");
    syncOk();
    const old = currentCopy();
    install("2.1.355");
    syncOk();
    age(old, 8);
    age(currentCopy(), 30);
    assert.equal(syncOk().stdout, "");
    assert.equal(existsSync(old), false);
    assert.equal(readFileSync(dest, "utf8"), "build-2.1.355");
  });

  it("still syncs, and says so, when an expired copy can't be removed", () => {
    install("2.1.354");
    syncOk();
    const old = currentCopy();
    install("2.1.355");
    syncOk();
    age(old, 8);
    install("2.1.356");
    const stub = join(dir, "stub");
    mkdirSync(stub);
    writeFileSync(join(stub, "find"), "#!/bin/bash\nexit 1\n");
    chmodSync(join(stub, "find"), 0o755);
    const r = run({ PATH: `${stub}:${process.env.PATH}` });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /could not remove every expired copy/);
    assert.match(r.stdout, /synced /);
    assert.equal(readFileSync(dest, "utf8"), "build-2.1.356");
  });

  it("makes a fresh copy when the current one lost its execute permission", () => {
    install("2.1.355");
    syncOk();
    const damaged = currentCopy();
    chmodSync(dest, 0o644);
    syncOk();
    assert.notEqual(currentCopy(), damaged);
    assert.equal(statSync(dest).mode & 0o111, 0o111);
  });

  it("never removes the live copy when the path has glob characters", () => {
    home = join(dir, "home[1]");
    destDir = join(home, ".local", "share", "claude-stable", "bin");
    dest = join(destDir, "claude");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    install("2.1.354");
    syncOk();
    const superseded = currentCopy();
    install("2.1.355");
    syncOk();
    const live = currentCopy();
    age(superseded, 8);
    age(live, 8);
    assert.equal(syncOk().stdout, "");
    assert.equal(currentCopy(), live);
    assert.ok(existsSync(live), "the live copy stays");
    assert.ok(!existsSync(superseded), "the expired one goes");
  });

  it("makes a fresh copy when the current one's executable became a symlink", () => {
    const app = install("2.1.355");
    syncOk();
    const linked = readlinkSync(dest);
    rmSync(linked);
    symlinkSync(join(app, "Contents", "MacOS", "claude"), linked);
    assert.match(syncOk().stdout, /synced/);
    assert.notEqual(readlinkSync(dest), linked);
    assert.ok(!lstatSync(readlinkSync(dest)).isSymbolicLink(), "a file of its own");
  });

  it(
    "makes a fresh copy when part of the current one can't be read",
    { skip: process.getuid?.() === 0 && "root reads everything" },
    () => {
      install("2.1.355");
      syncOk();
      const damaged = currentCopy();
      const seal = join(damaged, "claude.app", "Contents", "_CodeSignature");
      chmodSync(seal, 0o000);
      const r = run();
      chmodSync(seal, 0o755);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /synced/);
      assert.notEqual(currentCopy(), damaged);
    },
  );

  it("links to an absolute path when CLAUDE_STABLE_DIR is relative (to $HOME)", () => {
    install("2.1.355");
    const r = run({ CLAUDE_STABLE_DIR: "stable/bin" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const link = join(home, "stable", "bin", "claude");
    assert.ok(readlinkSync(link).startsWith(`${home}/stable/bundles/`), readlinkSync(link));
    assert.equal(readFileSync(link, "utf8"), "build-2.1.355");
  });

  it("refuses a copy that fails the requirement, keeps the current one, leaves no debris", () => {
    install("2.1.354");
    syncOk();
    const before = readlinkSync(dest);
    install("2.1.355");
    const r = run({ FAKE_CS_REFUSE: "/claude-stable/bundles/" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED the copy of .*claude\.app/);
    assert.equal(readlinkSync(dest), before);
    assert.equal(readdirSync(bundles).length, 1);
    assert.deepEqual(readdirSync(destDir), ["claude"]);
  });

  it("refuses a bundle whose source fails the requirement before copying anything", () => {
    install("2.1.355");
    const r = run({ FAKE_CS_REFUSE: "/claude/versions/" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /REFUSED .*not signed by Anthropic/);
    assert.equal(existsSync(bundles), false);
    assert.equal(existsSync(dest), false);
  });
});

describe("lib/claude-stable.sh prefer_stable_claude", () => {
  let dir;
  let home;
  let stable;

  // A factory session exports DISABLE_AUTOUPDATER=1 itself; the tests must not
  // inherit it.
  function helperEnv(extra) {
    const env = hermeticEnv({ HOME: home, ...extra });
    if (!("DISABLE_AUTOUPDATER" in extra)) delete env.DISABLE_AUTOUPDATER;
    return env;
  }

  // Runs the helper in a clean bash and prints PATH and DISABLE_AUTOUPDATER.
  function prefer(path, extra = {}) {
    const r = spawnSync(
      "/bin/bash",
      [
        "-c",
        `set -euo pipefail; export PATH=${JSON.stringify(path)}; source ${JSON.stringify(helperPath)}; ` +
          `prefer_stable_claude; echo "$PATH"; echo "\${DISABLE_AUTOUPDATER:-unset}"`,
      ],
      { encoding: "utf8", env: helperEnv(extra) },
    );
    assert.equal(r.status, 0, r.stderr);
    const [outPath, autoupdater] = r.stdout.trim().split("\n");
    return { path: outPath, autoupdater };
  }

  function exe(p) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "#!/bin/bash\n");
    chmodSync(p, 0o755);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-stable-path-"));
    home = join(dir, "home");
    stable = join(home, ".local", "share", "claude-stable", "bin");
    exe(join(home, ".local", "bin", "claude"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("puts the stable copy ahead of the installer's claude", () => {
    exe(join(stable, "claude"));
    const out = prefer(`${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.path, `${stable}:${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.autoupdater, "1");
  });

  it("moves the dir to the front without duplicating it", () => {
    exe(join(stable, "claude"));
    const out = prefer(`${home}/.local/bin:${stable}:/usr/bin:/bin`);
    assert.equal(out.path, `${stable}:${home}/.local/bin:/usr/bin:/bin`);
  });

  it("leaves PATH alone when there is no stable copy yet (fail-open)", () => {
    const out = prefer(`${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.path, `${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.autoupdater, "unset");
  });

  it("never shadows a claude someone put earlier on PATH (a test stub)", () => {
    exe(join(stable, "claude"));
    exe(join(dir, "stub", "claude"));
    const out = prefer(`${dir}/stub:${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.path, `${dir}/stub:${home}/.local/bin:/usr/bin:/bin`);
    assert.equal(out.autoupdater, "unset");
  });

  it("recognises the installer's claude through a trailing slash on its PATH entry", () => {
    exe(join(stable, "claude"));
    const out = prefer(`${home}/.local/bin/:/usr/bin:/bin`);
    assert.equal(out.path, `${stable}:${home}/.local/bin/:/usr/bin:/bin`);
    assert.equal(out.autoupdater, "1");
  });

  it("matches the stable dir literally, never as a glob pattern", () => {
    const odd = join(dir, "claude[12]");
    exe(join(odd, "claude"));
    mkdirSync(join(dir, "claude1"));
    const out = prefer(`${home}/.local/bin:${dir}/claude1:/usr/bin`, { CLAUDE_STABLE_DIR: odd });
    assert.equal(out.path, `${odd}:${home}/.local/bin:${dir}/claude1:/usr/bin`);
  });

  it("honours CLAUDE_STABLE_DIR", () => {
    const other = join(dir, "elsewhere");
    exe(join(other, "claude"));
    const out = prefer(`${home}/.local/bin:/usr/bin:/bin`, { CLAUDE_STABLE_DIR: other });
    assert.equal(out.path, `${other}:${home}/.local/bin:/usr/bin:/bin`);
  });
});

describe("every launchd entry script that runs claude prefers the stable copy", () => {
  for (const name of [
    "factory-agent-loop.sh",
    "factory-agent.sh",
    "support-agent.sh",
    "nightly-support.sh",
    "release-train.sh",
  ]) {
    it(name, () => {
      const src = readFileSync(join(scripts, name), "utf8");
      const sourceIdx = src.search(/^ *source .*lib\/claude-stable\.sh"$/m);
      assert.ok(sourceIdx >= 0, "sources lib/claude-stable.sh");
      const callIdx = src.search(/\n *prefer_stable_claude\n/);
      assert.ok(callIdx > sourceIdx, "calls prefer_stable_claude right after sourcing it");
      // Fail-open: a checkout without the helper (or a test copying only the
      // script) still runs.
      assert.match(src, /^if \[\[ -f "[^\n]*lib\/claude-stable\.sh" \]\]; then$/m);
      // A later `export PATH="$HOME/.local/bin:…"` would put the installer's
      // claude back in front.
      const lastLocalBin = src.lastIndexOf('export PATH="$HOME/.local/bin');
      assert.ok(lastLocalBin < sourceIdx, "no ~/.local/bin PATH export after the helper");
    });
  }
});
