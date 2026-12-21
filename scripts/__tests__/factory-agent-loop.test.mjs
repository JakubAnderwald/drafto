// The contract of the factory's launchd entrypoint, scripts/factory-agent-loop.sh
// (docs/operations/factory-runbook.md → "Install the factory launchd job"):
//
// - an mkdir mutex at /tmp/drafto-factory-agent.lock: a tick that finds it held
//   by a live process exits 0 at once, a lock left by a dead tick is reaped, and
//   an EXIT trap removes the lock;
// - every mode runs as `/bin/bash "$AGENT" …`, never through the agent's own
//   shebang, which hangs at `_dyld_start` under launchd;
// - FACTORY_PHASE (set in the plist) becomes `--phase` on every mode, `A` when
//   unset or empty, because factory-agent.sh itself never reads the variable;
// - the modes run right to left across the board (ADR-0068), and a failing mode
//   never stops the ones after it.
//
// The behaviour tests run a scratch copy of the real loop against a stub
// factory-agent.sh that records its arguments. The copy gets its own lock dir
// (never the live factory's /tmp lock), FACTORY_AUTOPULL=0 (no git fetch or
// reset of the checkout under test), FACTORY_HEALTHCHECK=0, and a HOME in the
// scratch dir so ~/drafto-secrets/support-env.sh isn't sourced. The release
// train's steps are covered in factory-agent-release-train.test.mjs.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const loopPath = resolve(HERE, "..", "factory-agent-loop.sh");
const loop = readFileSync(loopPath, "utf8");

const LOCK_LINE = 'LOCK_DIR="/tmp/drafto-factory-agent.lock"';
// ADR-0068: right to left across the board.
const MODES = ["release", "watch", "browser", "implement", "plan"];
const modeLines = (phase) => MODES.map((m) => `--${m} --phase ${phase}`);

// The pid of a process that has already exited and been reaped.
function deadPid() {
  const r = spawnSync("/bin/bash", ["-c", "exit 0"]);
  assert.equal(r.status, 0);
  assert.ok(Number.isInteger(r.pid) && r.pid > 0);
  return r.pid;
}

// Runs a scratch copy of the loop. `phase` sets FACTORY_PHASE (left unset when
// undefined); `failModes` lists the modes the stub agent exits 1 for; `lock`
// pre-creates the lock dir, with `lock.pid` written to its pid file when given.
function runLoop({ phase, failModes = [], lock } = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-loop-contract-"));
  try {
    const scripts = join(root, "scripts");
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(root, "logs"));
    const home = join(root, "home");
    mkdirSync(home);
    const lockDir = join(root, "lock");
    const pidFile = join(lockDir, "pid");
    const trace = join(root, "trace");
    writeFileSync(trace, "");

    assert.ok(loop.includes(LOCK_LINE), "the loop's lock line moved; update LOCK_LINE");
    writeFileSync(
      join(scripts, "factory-agent-loop.sh"),
      loop.replace(LOCK_LINE, `LOCK_DIR="${lockDir}"`),
    );
    const fails = failModes.map((m) => `[[ "$1" == "--${m}" ]] && exit 1\n`).join("");
    // Mode 0644, not executable: a loop that ran "$AGENT" through its shebang
    // instead of `/bin/bash "$AGENT"` gets EACCES here and records nothing.
    writeFileSync(
      join(scripts, "factory-agent.sh"),
      `#!/bin/bash\necho "$*" >> "${trace}"\n${fails}exit 0\n`,
      { mode: 0o644 },
    );

    if (lock) {
      mkdirSync(lockDir);
      if (lock.pid !== undefined) writeFileSync(pidFile, `${lock.pid}\n`);
    }

    const r = spawnSync("/bin/bash", [join(scripts, "factory-agent-loop.sh")], {
      encoding: "utf8",
      // A held lock must make the tick exit, not wait; the timeout turns a
      // wait into a failure instead of a hung suite.
      timeout: 30_000,
      env: hermeticEnv({
        HOME: home,
        FACTORY_AUTOPULL: "0",
        FACTORY_HEALTHCHECK: "0",
        ...(phase === undefined ? {} : { FACTORY_PHASE: phase }),
      }),
    });
    return {
      status: r.status,
      signal: r.signal,
      stdout: r.stdout,
      stderr: r.stderr,
      lines: readFileSync(trace, "utf8").split("\n").filter(Boolean),
      lockLeft: existsSync(lockDir),
      lockPid: existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("factory-agent-loop.sh: the file", () => {
  it("exists and is executable", () => {
    assert.ok(existsSync(loopPath), "scripts/factory-agent-loop.sh is missing");
    const { mode } = statSync(loopPath);
    assert.ok(mode & 0o100, `not executable by its owner (mode ${(mode & 0o777).toString(8)})`);
  });

  it("passes bash -n", () => {
    const r = spawnSync("bash", ["-n", loopPath], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("runs under set -euo pipefail", () => {
    assert.match(loop, /^set -euo pipefail$/m);
  });
});

describe("factory-agent-loop.sh: the mutex", () => {
  it("takes an mkdir lock at the factory's own path and removes it on EXIT", () => {
    assert.ok(loop.includes(LOCK_LINE));
    assert.match(loop, /^if ! mkdir "\$LOCK_DIR" 2>\/dev\/null; then$/m);
    assert.match(loop, /^trap '[^']*rm -rf "\$LOCK_DIR"[^']*' EXIT$/m);
    const lockAt = loop.indexOf('mkdir "$LOCK_DIR"');
    const firstMode = loop.indexOf('/bin/bash "$AGENT" --');
    assert.notEqual(firstMode, -1, 'no /bin/bash "$AGENT" -- call found');
    assert.ok(lockAt !== -1 && lockAt < firstMode, "the lock is taken before any mode runs");
  });

  it("exits 0 at once, runs nothing and leaves the lock alone while a live tick holds it", () => {
    const r = runLoop({ phase: "C", lock: { pid: process.pid } });
    assert.equal(r.signal, null, "the tick waited for the lock instead of exiting");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, []);
    assert.equal(r.lockLeft, true);
    assert.equal(r.lockPid, String(process.pid));
  });

  it("reaps a lock left by a dead tick, runs the tick and removes the lock", () => {
    const r = runLoop({ phase: "C", lock: { pid: deadPid() } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, modeLines("C"));
    assert.equal(r.lockLeft, false);
  });

  it("reaps a lock with no pid file (owner unknown)", () => {
    const r = runLoop({ phase: "C", lock: {} });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, modeLines("C"));
    assert.equal(r.lockLeft, false);
  });
});

describe("factory-agent-loop.sh: invoking the agent", () => {
  it("explains the _dyld_start hang the explicit /bin/bash works around", () => {
    assert.match(loop, /^#.*_dyld_start/m);
    assert.match(loop, /^AGENT="\$SCRIPT_DIR\/factory-agent\.sh"$/m);
  });

  it('runs every mode as /bin/bash "$AGENT" with --phase "$PHASE" and || true', () => {
    const calls = loop.split("\n").filter((l) => !/^\s*#/.test(l) && l.includes('"$AGENT"'));
    assert.equal(calls.length, MODES.length, calls.join("\n"));
    for (const line of calls) {
      assert.match(line, /^\/bin\/bash "\$AGENT" --[a-z]+ +--phase "\$PHASE" \|\| true$/);
    }
  });

  it("runs the modes right to left across the board (ADR-0068)", () => {
    const order = [...loop.matchAll(/^\/bin\/bash "\$AGENT" --([a-z]+) /gm)].map((m) => m[1]);
    assert.deepEqual(order, MODES);
  });

  it("reads the phase from FACTORY_PHASE, defaulting to A", () => {
    assert.match(loop, /^PHASE="\$\{FACTORY_PHASE:-A\}"$/m);
  });
});

describe("factory-agent-loop.sh: a tick", () => {
  it("passes FACTORY_PHASE to every mode as --phase, in ADR-0068 order", () => {
    for (const phase of ["B", "C", "D"]) {
      const r = runLoop({ phase });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr, "");
      assert.deepEqual(r.lines, modeLines(phase), phase);
      assert.equal(r.lockLeft, false);
    }
  });

  it("passes --phase A when FACTORY_PHASE is unset or empty", () => {
    for (const phase of [undefined, ""]) {
      const r = runLoop({ phase });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.lines, modeLines("A"), JSON.stringify(phase));
      assert.equal(r.lockLeft, false);
    }
  });

  it("goes on with the later modes when one fails, and still exits 0", () => {
    const r = runLoop({ phase: "C", failModes: ["watch"] });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, modeLines("C"));
    assert.equal(r.lockLeft, false);
  });

  it("runs all five modes and releases the lock even when every mode fails", () => {
    const r = runLoop({ phase: "C", failModes: MODES });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, modeLines("C"));
    assert.equal(r.lockLeft, false);
  });
});
