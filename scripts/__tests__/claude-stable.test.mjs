import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

// Guards ADR-0115: unattended jobs run Claude Code from one stable path, so the
// macOS "removable volume" grant (kept per binary path) survives updates. A
// versioned path raised a new prompt after every update, and while it waited
// the factory volume froze (59 h, 2-5 Dec 2026).

const here = dirname(fileURLToPath(import.meta.url));
const scripts = resolve(here, "..");
const syncPath = join(scripts, "claude-stable-sync.sh");
const helperPath = join(scripts, "lib", "claude-stable.sh");

const GOOD_REQ =
  'designated => identifier "com.anthropic.claude-code" and anchor apple generic and ' +
  "certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and " +
  "certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and " +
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

  // A codesign stand-in: --verify exits FAKE_CS_VERIFY, -d -r- prints FAKE_CS_REQ.
  function run(extraEnv = {}) {
    return spawnSync("/bin/bash", [syncPath], {
      encoding: "utf8",
      timeout: 20_000,
      env: hermeticEnv({
        HOME: home,
        CLAUDE_STABLE_DIR: destDir,
        CLAUDE_STABLE_CODESIGN: codesign,
        FAKE_CS_VERIFY: "0",
        FAKE_CS_REQ: GOOD_REQ,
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
        'if [[ "$1" == "--verify" ]]; then exit "${FAKE_CS_VERIFY:-0}"; fi',
        'if [[ "$1" == "-d" ]]; then echo "Executable=${@: -1}" >&2; echo "$FAKE_CS_REQ"; exit 0; fi',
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

  for (const [label, env] of [
    ["an unsigned or tampered binary", { FAKE_CS_VERIFY: "1" }],
    [
      "another identifier",
      { FAKE_CS_REQ: GOOD_REQ.replace("com.anthropic.claude-code", "com.evil.claude") },
    ],
    ["another team", { FAKE_CS_REQ: GOOD_REQ.replace("Q6L2SF6YDW", "AAAAAAAAAA") }],
    ["an ad-hoc signature", { FAKE_CS_REQ: 'designated => cdhash H"0123"' }],
  ]) {
    it(`refuses ${label} and keeps the current copy`, () => {
      pointInstallerAt(writeVersion("2.1.335", "build-335"));
      assert.equal(run().status, 0);
      pointInstallerAt(writeVersion("2.1.337", "build-337"));
      const r = run(env);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /REFUSED/);
      assert.equal(readFileSync(join(destDir, "claude"), "utf8"), "build-335");
      assert.deepEqual(readdirSync(destDir), ["claude"]);
    });
  }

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

describe("lib/claude-stable.sh prefer_stable_claude", () => {
  let dir;
  let home;
  let stable;

  // Runs the helper in a clean bash and prints PATH and DISABLE_AUTOUPDATER.
  function prefer(path, extra = {}) {
    const r = spawnSync(
      "/bin/bash",
      [
        "-c",
        `set -euo pipefail; export PATH=${JSON.stringify(path)}; source ${JSON.stringify(helperPath)}; ` +
          `prefer_stable_claude; echo "$PATH"; echo "\${DISABLE_AUTOUPDATER:-unset}"`,
      ],
      { encoding: "utf8", env: hermeticEnv({ HOME: home, ...extra }) },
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
