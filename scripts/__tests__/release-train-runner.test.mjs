// scripts/release-train.sh, the release train's bash tick runner, run for real
// under /bin/bash from a temporary layout: the runner itself, plus stub
// lib/release-train.mjs (a scripted `next`), lib/dispatch-release.mjs (a fake
// `dispatch`; `assert-train-lane` is the REAL guard), lib/state-cli.mjs (the
// factory pause), lib/beta-build-root.sh (records ensure / claim / release)
// and a pnpm on PATH that records where and how it ran. Nothing here can reach
// a store, a build or GitHub.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  symlinkSync,
  existsSync,
  readdirSync,
  chmodSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "..", "release-train.sh");
const REAL_DISPATCH = resolve(HERE, "..", "lib", "dispatch-release.mjs");
const REAL_TIMEOUT = resolve(HERE, "..", "lib", "run-with-timeout.mjs");
const BASH = existsSync("/bin/bash") ? "/bin/bash" : "bash";
const SHA = "a".repeat(40);
const source = readFileSync(RUNNER, "utf8");
const code = source
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

const STUB_TRAIN = `import { appendFileSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
const dir = process.env.STUB_DIR;
const argv = process.argv.slice(2);
const trainLogs = dir + "/repo/logs/release-train";
// The receipts and kept dispatches on disk when this call was made.
const pending = existsSync(trainLogs)
  ? readdirSync(trainLogs).filter((f) => f.startsWith("pending-") && f.endsWith(".json")).sort()
  : [];
appendFileSync(dir + "/calls.jsonl", JSON.stringify({ tool: "train", argv, pending }) + "\\n");
const sub = argv[0];
// STUB_KILL_RUNNER=<subcommand>: the run is stopped (launchctl unload, a
// reboot) while it waits on that call. STUB_KILL_SIGNAL picks the signal.
if (process.env.STUB_KILL_RUNNER === sub) {
  const pid = Number(readFileSync(dir + "/repo/logs/release-train.runner.lock/pid", "utf8"));
  process.kill(pid, process.env.STUB_KILL_SIGNAL ?? "SIGTERM");
  process.exit(1);
}
// STUB_STEAL_LOCK=1: another run took the lock while this one ran (its own
// lock reaped meanwhile), so the lock now holds that run's pid.
if (sub === "next" && process.env.STUB_STEAL_LOCK === "1") {
  writeFileSync(dir + "/repo/logs/release-train.runner.lock/pid", "1\\n");
}
if (sub === "next") {
  const script = JSON.parse(readFileSync(dir + "/next.json", "utf8"));
  const cf = dir + "/next.count";
  const n = existsSync(cf) ? Number(readFileSync(cf, "utf8")) : 0;
  writeFileSync(cf, String(n + 1));
  const r = script[n] ?? { action: null, log: [] };
  if (r.pause) writeFileSync(dir + "/paused", "1");
  if (r.exit) { process.stderr.write(JSON.stringify({ error: "next blew up" }) + "\\n"); process.exit(r.exit); }
  process.stdout.write(JSON.stringify(r));
} else if (sub === "status") {
  if (process.env.STUB_STATUS_FAIL === "1") process.exit(1);
  process.stdout.write(process.env.STUB_STATUS ?? JSON.stringify({ train: null }));
} else if (sub.startsWith("record-")) {
  if (sub === "record-draft")
    writeFileSync(dir + "/draft-recorded.txt", readFileSync(argv[argv.indexOf("--file") + 1], "utf8"));
  if (process.env.STUB_RECORD_FAIL === "1") process.exit(1);
  // STUB_RECORD_DISPATCH: {lane: "fail" | the fields record-dispatch returns}.
  const lane = sub === "record-dispatch" ? argv[argv.indexOf("--lane") + 1] : null;
  const over = lane ? JSON.parse(process.env.STUB_RECORD_DISPATCH ?? "{}")[lane] : undefined;
  if (over === "fail") process.exit(1);
  process.stdout.write(JSON.stringify({ recorded: true, ...(over ?? {}), log: ["stub " + sub] }));
}
`;

const STUB_DISPATCH = `import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { assertTrainStoreLane } from ${JSON.stringify(REAL_DISPATCH)};
const dir = process.env.STUB_DIR;
const argv = process.argv.slice(2);
appendFileSync(dir + "/calls.jsonl", JSON.stringify({ tool: "dispatch", argv, intest: process.env.DRAFTO_INTEST_ISSUE ?? null }) + "\\n");
const flag = (name) => { const i = argv.indexOf("--" + name); return i === -1 ? undefined : argv[i + 1]; };
if (argv[0] === "assert-train-lane") {
  const [command, ...args] = String(flag("command")).trim().split(/\\s+/);
  try { assertTrainStoreLane({ cwd: flag("cwd"), command, args }); process.stdout.write('{"ok":true}'); }
  catch (e) { process.stderr.write(JSON.stringify({ error: e.message }) + "\\n"); process.exit(1); }
} else if (argv[0] === "dispatch") {
  const lane = flag("platforms");
  if ((process.env.STUB_DISPATCH_FAIL ?? "").includes(lane)) {
    process.stdout.write(JSON.stringify({ dispatched: [], failed: [{ id: lane, reason: "spawn ENOENT" }], skipped: [] }));
  } else {
    const logPath = flag("log-dir") + "/beta-lane-" + lane + "-" + flag("log-key") + ".log";
    let pid = Number(process.env.STUB_DISPATCH_PID ?? 4242);
    // STUB_DISPATCH_SPAWN=1: start a real stand-in lane, as the real dispatcher
    // does (its own session, writing the .exit file), and report its pid.
    if (process.env.STUB_DISPATCH_SPAWN === "1") {
      const c = spawn("sh", ["-c", "umask 022; sleep 60; echo $? > '" + logPath + ".exit'"], { detached: true, stdio: "ignore" });
      c.unref();
      pid = c.pid;
      appendFileSync(dir + "/lanes.pid", pid + " " + logPath + ".exit\\n");
    }
    process.stdout.write(JSON.stringify({ dispatched: [{ id: lane, pid, logPath, exitPath: logPath + ".exit" }], failed: [], skipped: [] }));
  }
}
`;

// Paused when STUB_PAUSED=1, or once a scripted \`next\` with pause: true ran.
const STUB_STATE_CLI = `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(process.env.STUB_DIR + "/calls.jsonl", JSON.stringify({ tool: "state", argv: process.argv.slice(2) }) + "\\n");
process.exit(process.env.STUB_PAUSED === "1" || existsSync(process.env.STUB_DIR + "/paused") ? 0 : 1);
`;

const STUB_ROOT_LIB = `# stub beta-build-root.sh
for v in REPO_ROOT SCRIPT_DIR LOG_FILE INSTALL_TIMEOUT_SEC; do
  [[ -n "\${!v:-}" ]] || echo "contract-missing $v" >>"$STUB_DIR/roots.log"
done
declare -F log >/dev/null || echo "contract-missing log" >>"$STUB_DIR/roots.log"
declare -F logerr >/dev/null || echo "contract-missing logerr" >>"$STUB_DIR/roots.log"
BETA_BUILDS_VOLUME_DIR="\${DRAFTO_BUILDS_VOLUME_DIR:-/nonexistent-volume}"
build_volume_mounted() { [[ -d "$BETA_BUILDS_VOLUME_DIR" && -w "$BETA_BUILDS_VOLUME_DIR" ]]; }
resolve_beta_build_roots() {
  BETA_MOBILE_ROOT="\${DRAFTO_BETA_MOBILE_ROOT:-$STUB_DIR/default-mobile}"
  BETA_DESKTOP_ROOT="\${DRAFTO_DESKTOP_BUILD_ROOT:-$STUB_DIR/default-desktop}"
}
resolve_beta_build_roots
ensure_beta_build_root() {
  echo "ensure $1 $2" >>"$STUB_DIR/roots.log"
  case ",\${STUB_ROOT_BUSY:-}," in *",$1,"*) return 1 ;; esac
  local r="$BETA_MOBILE_ROOT"
  [[ "$1" == desktop ]] && r="$BETA_DESKTOP_ROOT"
  mkdir -p "$r/apps/$1"
  echo "$r"
}
claim_beta_build_root() { echo "claim $1 $2" >>"$STUB_DIR/roots.log"; }
release_beta_build_root() { echo "release $1" >>"$STUB_DIR/roots.log"; }
_beta_root_lock() {
  echo "lock $1" >>"$STUB_DIR/roots.log"
  case ",\${STUB_ROOT_BUSY:-}," in *",$1,"*) return 1 ;; esac
  return 0
}
`;

const STUB_PNPM = `#!/bin/sh
echo "$PWD|$*" >>"$STUB_DIR/pnpm.log"
# What was on disk while the lane ran (the store-lane receipt).
ls "$STUB_DIR/repo/logs/release-train" >"$STUB_DIR/pnpm-saw.txt" 2>/dev/null
# STUB_PNPM_KILL_RUNNER=1: the run is killed (SIGKILL, no EXIT trap) while the
# lane is still going; the lane itself finishes.
if [ "\${STUB_PNPM_KILL_RUNNER:-}" = 1 ]; then
  kill -KILL "$(cat "$STUB_DIR/repo/logs/release-train.runner.lock/pid")"
fi
echo "fastlane says hi"
echo 'DRAFTO_RESULT {"platform":"ios","build":"92","submitted":true}'
exit \${STUB_PNPM_RC:-0}
`;

// Every layout's temporary directory, removed once the file's tests are done,
// whether they passed or not; likewise every stand-in process a test starts.
// A stand-in is { pid, child } when this process started it, or
// { pid, exitPath } for a lane the stub dispatcher started. Teardown signals
// only one that is still that process: a child that has not exited, or a pid
// that is still the lane writing exitPath. Otherwise the pid may have been
// reused by an unrelated process.
const TEMP_DIRS = [];
const PROCS = [];
after(() => {
  for (const e of PROCS.splice(0)) {
    if (e.child && (e.child.exitCode !== null || e.child.signalCode !== null)) continue;
    if (e.exitPath && !isLaneProc(e.pid, e.exitPath)) continue;
    killQuietly(e.pid);
  }
  for (const d of TEMP_DIRS.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Every stand-in is detached, so it leads its own process group.
function killQuietly(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// Is pid the candidate lane that writes exitPath? The runner's own test
// (is_lane_process in release-train.sh): it leads its process group and runs
// `sh -c "umask 022; <cmd>; echo $? > '<exit path>'"`.
function isLaneProc(pid, exitPath) {
  const r = spawnSync("ps", ["-ww", "-o", "pgid=", "-o", "command=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const m = /^\s*(\d+)\s+(.*?)\s*$/s.exec(r.stdout ?? "");
  if (!m) return false;
  const [, pgid, command] = m;
  return (
    Number(pgid) === Number(pid) &&
    command.includes("sh -c umask 022; ") &&
    command.endsWith(`echo $? > '${exitPath}'`)
  );
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A long-running stand-in process that leads its own process group, as a
// detached lane does, with the given argv. Returns the child.
function startProcess(command, args) {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
  PROCS.push({ pid: child.pid, child });
  return child;
}

// A stand-in for a candidate lane as dispatch-release.mjs starts it.
function startLane(exitPath) {
  return startProcess("sh", ["-c", `umask 022; sleep 60; echo $? > '${exitPath}'`]).pid;
}

// Kill a stand-in this process started and wait until it is reaped (a killed
// child stays a zombie, which `kill -0` still finds, until node reaps it).
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.ref();
  killQuietly(child.pid);
  await exited;
}

// The stand-in lanes the stub dispatcher started (STUB_DISPATCH_SPAWN=1).
function startedLane(t) {
  const lanes = readFileSync(join(t.dir, "lanes.pid"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(" ");
      return { pid: Number(line.slice(0, i)), exitPath: line.slice(i + 1) };
    });
  PROCS.push(...lanes);
  assert.equal(lanes.length, 1);
  return lanes[0].pid;
}

function waitGone(pid) {
  const until = Date.now() + 10_000;
  while (alive(pid) && Date.now() < until) spawnSync("sleep", ["0.05"]);
  assert.equal(alive(pid), false, `pid ${pid} is still running`);
}

function layout() {
  const dir = mkdtempSync(join(tmpdir(), "release-train-runner-"));
  TEMP_DIRS.push(dir);
  const scripts = join(dir, "repo", "scripts");
  const lib = join(scripts, "lib");
  mkdirSync(lib, { recursive: true });
  copyFileSync(RUNNER, join(scripts, "release-train.sh"));
  writeFileSync(join(lib, "release-train.mjs"), STUB_TRAIN);
  writeFileSync(join(lib, "dispatch-release.mjs"), STUB_DISPATCH);
  writeFileSync(join(lib, "state-cli.mjs"), STUB_STATE_CLI);
  writeFileSync(join(lib, "beta-build-root.sh"), STUB_ROOT_LIB);
  symlinkSync(REAL_TIMEOUT, join(lib, "run-with-timeout.mjs"));
  for (const f of ["run-claude.mjs", "is-main.mjs"])
    copyFileSync(resolve(HERE, "..", "lib", f), join(lib, f));
  writeFileSync(join(scripts, "store-texts-prompt.md"), "THE PROMPT\n");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm"), STUB_PNPM);
  chmodSync(join(bin, "pnpm"), 0o755);
  // Records what the drafting session gets; it has no STUB_DIR to find.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
{ env; } >"${dir}/claude-env.txt"
printf '%s\\n' "$@" >"${dir}/claude-args.txt"
ls -A . >"${dir}/claude-cwd.txt"
cat >"${dir}/claude-in.txt"
echo '{"ios":{"en":"a","pl":"b"}}'
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  mkdirSync(join(dir, "home"));
  return { dir, repo: join(dir, "repo"), bin };
}

function runRunner(t, { next = [], env = {}, args = [] } = {}) {
  // Each run's trace starts empty, so one layout can carry several ticks.
  for (const f of [
    "next.count",
    "calls.jsonl",
    "roots.log",
    "pnpm.log",
    "pnpm-saw.txt",
    "paused",
  ]) {
    rmSync(join(t.dir, f), { force: true });
  }
  writeFileSync(join(t.dir, "next.json"), JSON.stringify(next));
  const r = spawnSync(BASH, [join(t.repo, "scripts", "release-train.sh"), ...args], {
    encoding: "utf8",
    env: hermeticEnv({
      PATH: `${t.bin}:${process.env.PATH}`,
      HOME: join(t.dir, "home"),
      STUB_DIR: t.dir,
      FACTORY_TRAIN: "1",
      DRAFTO_BETA_MOBILE_ROOT: join(t.dir, "roots", "mobile"),
      DRAFTO_DESKTOP_BUILD_ROOT: join(t.dir, "roots", "desktop"),
      ...env,
    }),
  });
  const read = (f) => (existsSync(join(t.dir, f)) ? readFileSync(join(t.dir, f), "utf8") : "");
  const calls = read("calls.jsonl")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return {
    ...r,
    calls,
    train: calls.filter((c) => c.tool === "train").map((c) => c.argv),
    dispatch: calls.filter((c) => c.tool === "dispatch"),
    roots: read("roots.log").split("\n").filter(Boolean),
    pnpm: read("pnpm.log").split("\n").filter(Boolean),
  };
}

const flagOf = (argv, name) => argv[argv.indexOf(`--${name}`) + 1];
const storeReceipt = (t, name) =>
  join(t.repo, "logs", "release-train", `pending-store-${name}.json`);

function storeLane(over = {}) {
  const args = [
    "release:promote:ios",
    "build_number:92",
    "require_tag:true",
    "submit:true",
    "automatic_release:true",
    "phased_release:true",
  ];
  return {
    action: {
      type: "store-lane",
      id: "train:900:ios:promote",
      op: "promote",
      platform: "ios",
      root: "mobile",
      sha: SHA,
      cwd: "apps/mobile",
      command: "pnpm",
      args,
      commandLine: `pnpm ${args.join(" ")}`,
      ...over,
    },
    log: ["emitting a store lane"],
  };
}

const dispatchAction = (lanes = ["mobile", "desktop"]) => ({
  action: {
    type: "dispatch-candidates",
    issue: 900,
    sha: SHA,
    lanes,
    logKeys: Object.fromEntries(lanes.map((l) => [l, `train-900-aaaaaaaaaaaa-${l}-a1`])),
  },
  log: [],
});

describe("release-train.sh: static", () => {
  it("passes bash -n", () => {
    const r = spawnSync(BASH, ["-n", RUNNER], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("stays bash 3.2 compatible", () => {
    assert.doesNotMatch(code, /\$\{[A-Za-z_]+,,\}/);
    assert.doesNotMatch(code, /declare -A/);
    assert.doesNotMatch(code, /^\s*(mapfile|readarray)\b/m);
  });

  it("defines the build-root lib's caller contract before sourcing it", () => {
    const at = code.indexOf('source "$SCRIPT_DIR/lib/beta-build-root.sh"');
    assert.ok(at > 0);
    for (const def of [
      /^REPO_ROOT=/m,
      /^SCRIPT_DIR=/m,
      /^LOG_FILE=/m,
      /^INSTALL_TIMEOUT_SEC=/m,
      /^log\(\) \{/m,
      /^logerr\(\) \{/m,
    ]) {
      const m = def.exec(code);
      assert.ok(m && m.index < at, `${def} before the source`);
    }
  });

  it("never names a rebuild or beta lane, and runs store lanes only through pnpm under the cap", () => {
    assert.doesNotMatch(code, /release:prod|release:production|release:beta|fastlane/);
    assert.match(code, /node "\$TIMEOUT_CLI" "\$STORE_LANE_TIMEOUT_SEC" pnpm "\$\{args\[@\]\}"/);
    assert.match(code, /assert-train-lane --cwd "\$cwd" --command "\$cmdline"/);
  });
});

describe("release-train.sh: switches", () => {
  it("does nothing at all unless FACTORY_TRAIN=1", () => {
    for (const value of [undefined, "0", "true"]) {
      const t = layout();
      const env = value === undefined ? { FACTORY_TRAIN: "" } : { FACTORY_TRAIN: value };
      const r = runRunner(t, { next: [storeLane()], env });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.calls, [], `FACTORY_TRAIN=${value}`);
      assert.equal(existsSync(join(t.repo, "logs")), false, "not even a log file");
    }
  });

  it("skips the tick while the factory is paused", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane()], env: { STUB_PAUSED: "1" } });
    assert.equal(r.status, 0);
    assert.deepEqual(r.train, []);
    const state = r.calls.find((c) => c.tool === "state");
    assert.deepEqual(state.argv, [
      "factory:paused?",
      "--state-file",
      join(t.repo, "logs", "factory-state.json"),
    ]);
    assert.match(r.stdout, /the factory is paused; skipping/);
  });

  it("stops before its next \`next\` when the factory is paused mid-run", () => {
    const t = layout();
    const cont = { action: { type: "continue" }, log: [] };
    const r = runRunner(t, { next: [{ ...cont, pause: true }, cont, storeLane()] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.train.filter((a) => a[0] === "next").length,
      1,
      "no drift check after the pause",
    );
    assert.deepEqual(r.pnpm, []);
    assert.match(r.stdout, /the factory was paused mid-run; stopping/);
  });

  it("re-checks the pause before every \`next\` after the first", () => {
    const t = layout();
    const cont = { action: { type: "continue" }, log: [] };
    const r = runRunner(t, { next: [cont, cont, { action: null, log: [] }] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.train.filter((a) => a[0] === "next").length, 3);
    assert.equal(
      r.calls.filter((c) => c.tool === "state").length,
      3,
      "once at start, then before passes 2 and 3",
    );
  });

  it("exits at once while another run holds the lock, and reaps a dead holder's", () => {
    let t = layout();
    mkdirSync(join(t.repo, "logs", "release-train.runner.lock"), { recursive: true });
    writeFileSync(join(t.repo, "logs", "release-train.runner.lock", "pid"), `${process.pid}\n`);
    let r = runRunner(t, { next: [storeLane()] });
    assert.equal(r.status, 0);
    assert.deepEqual(r.train, []);
    assert.match(r.stdout, /another run is in progress/);
    t = layout();
    mkdirSync(join(t.repo, "logs", "release-train.runner.lock"), { recursive: true });
    writeFileSync(join(t.repo, "logs", "release-train.runner.lock", "pid"), "999999\n");
    r = runRunner(t, { next: [] });
    assert.equal(r.train.length, 1);
    assert.equal(
      existsSync(join(t.repo, "logs", "release-train.runner.lock")),
      false,
      "released on exit",
    );
  });

  it("never takes over a lock another run is still taking, until it is a minute old", () => {
    const t = layout();
    const lock = join(t.repo, "logs", "release-train.runner.lock");
    // Taken, but no pid written yet.
    mkdirSync(lock, { recursive: true });
    let r = runRunner(t, { next: [storeLane()] });
    assert.equal(r.status, 0);
    assert.deepEqual(r.train, []);
    assert.match(r.stdout, /another run is taking the lock; exiting/);
    assert.ok(existsSync(lock), "the claim is left alone");
    // A claim that never got its pid within a minute: its run died taking it.
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    r = runRunner(t, { next: [] });
    assert.equal(r.train.length, 1);
    assert.equal(existsSync(lock), false, "taken, then released on exit");
    assert.equal(existsSync(`${lock}.reap`), false, "the reap guard is gone");
  });

  it("leaves a lock another run holds on exit", () => {
    const t = layout();
    const lock = join(t.repo, "logs", "release-train.runner.lock");
    const r = runRunner(t, { next: [], env: { STUB_STEAL_LOCK: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.train.length, 1);
    assert.ok(existsSync(lock), "not this run's to remove");
    assert.equal(readFileSync(join(lock, "pid"), "utf8"), "1\n");
  });
});

describe("release-train.sh: store lanes", () => {
  it("runs an allowlisted lane in the build root at the cut, then records it", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane(), { action: null, log: [] }] });
    assert.equal(r.status, 0, r.stderr);
    const assertCall = r.dispatch.find((c) => c.argv[0] === "assert-train-lane");
    assert.deepEqual(assertCall.argv, [
      "assert-train-lane",
      "--cwd",
      "apps/mobile",
      "--command",
      "pnpm release:promote:ios build_number:92 require_tag:true submit:true automatic_release:true phased_release:true",
    ]);
    const roots = r.roots.filter((l) => !l.startsWith("contract"));
    assert.equal(roots[0], `ensure mobile ${SHA}`);
    // The lane holds the root while it runs, so a stopped run can't free it.
    assert.match(roots[1], /^claim mobile \d+$/);
    assert.deepEqual(roots.slice(2), ["release mobile", "release mobile"]);
    assert.ok(!r.roots.some((l) => l.startsWith("contract-missing")), r.roots.join("\n"));
    assert.deepEqual(r.pnpm, [
      `${join(t.dir, "roots", "mobile", "apps", "mobile")}|release:promote:ios build_number:92 require_tag:true submit:true automatic_release:true phased_release:true`,
    ]);
    assert.deepEqual(r.train[0], ["next", "--no-root", "0"]);
    // The receipt is on disk before the lane runs, and until node has its result.
    assert.deepEqual(r.train[1], ["status"], "the receipt's scope is read before the lane");
    assert.match(
      readFileSync(join(t.dir, "pnpm-saw.txt"), "utf8"),
      /pending-store-train_900_ios_promote\.json/,
    );
    assert.deepEqual(r.calls.filter((c) => c.argv?.[0] === "record-store-lane")[0].pending, [
      "pending-store-train_900_ios_promote.json",
    ]);
    assert.equal(
      existsSync(storeReceipt(t, "train_900_ios_promote")),
      false,
      "dropped once recorded",
    );
    const rec = r.train[2];
    assert.equal(rec[0], "record-store-lane");
    assert.equal(flagOf(rec, "op"), "promote");
    assert.equal(flagOf(rec, "platform"), "ios");
    assert.equal(flagOf(rec, "rc"), "0");
    assert.equal(flagOf(rec, "id"), "train:900:ios:promote");
    const logFile = flagOf(rec, "log");
    assert.ok(logFile.startsWith(join(t.repo, "logs", "release-train", "store-ios-promote-")));
    assert.match(readFileSync(logFile, "utf8"), /DRAFTO_RESULT \{"platform":"ios"/);
    assert.deepEqual(r.train[3], ["next", "--no-root", "1"], "later passes may not use a root");
    assert.match(r.stdout, /release train: emitting a store lane/);
    assert.match(r.stdout, /release train: stub record-store-lane/);
  });

  it("refuses a lane assert-train-lane rejects: no root, no pnpm, recorded as exit 126", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [storeLane({ args: ["release:prod:ios"], commandLine: "pnpm release:prod:ios" })],
    });
    assert.equal(r.status, 0);
    assert.deepEqual(r.pnpm, []);
    assert.ok(
      !r.roots.some((l) => l.startsWith("ensure")),
      "no root is prepared for a refused lane",
    );
    assert.match(
      r.stdout,
      /refusing store lane 'pnpm release:prod:ios' in apps\/mobile: assert-train-lane rejected it/,
    );
    const rec = r.train.find((a) => a[0] === "record-store-lane");
    assert.equal(flagOf(rec, "rc"), "126");
  });

  it("refuses an argument with whitespace before asking the guard", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [
        storeLane({
          args: ["release:halt:android version_code:95"],
          platform: "android",
          op: "halt",
        }),
      ],
    });
    assert.deepEqual(r.pnpm, []);
    assert.equal(r.dispatch.filter((c) => c.argv[0] === "assert-train-lane").length, 0);
    assert.equal(
      flagOf(
        r.train.find((a) => a[0] === "record-store-lane"),
        "rc",
      ),
      "126",
    );
  });

  it("refuses a lane whose root and directory disagree, without recording", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane({ cwd: "apps/desktop" })] });
    assert.deepEqual(r.pnpm, []);
    assert.match(r.stdout, /malformed store-lane action/);
    assert.ok(!r.train.some((a) => a[0] === "record-store-lane"));
  });

  it("releases the root and records the exit code when the lane fails", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane()], env: { STUB_PNPM_RC: "7" } });
    assert.equal(r.status, 0);
    assert.ok(r.roots.includes("release mobile"));
    assert.equal(
      flagOf(
        r.train.find((a) => a[0] === "record-store-lane"),
        "rc",
      ),
      "7",
    );
  });

  it("keeps a result it could not record, and records it before the next run asks for anything", () => {
    const t = layout();
    const cont = { action: { type: "continue" }, log: [] };
    let r = runRunner(t, { next: [storeLane(), cont], env: { STUB_RECORD_FAIL: "1" } });
    assert.equal(r.status, 0);
    assert.match(
      r.stdout,
      /could not record the 'pnpm release:promote:ios.*kept it in .*pending-store-train_900_ios_promote\.json/,
    );
    assert.ok(r.roots.filter((l) => l === "release mobile").length >= 1);
    assert.equal(r.train.filter((a) => a[0] === "next").length, 1, "the run stops there");
    const kept = JSON.parse(readFileSync(storeReceipt(t, "train_900_ios_promote"), "utf8"));
    assert.equal(kept.id, "train:900:ios:promote");
    assert.equal(kept.rc, 0);
    assert.equal(statSync(storeReceipt(t, "train_900_ios_promote")).mode & 0o777, 0o600);
    const lostLog = flagOf(
      r.train.find((a) => a[0] === "record-store-lane"),
      "log",
    );
    assert.equal(kept.log, lostLog);

    // Next run: the kept result is recorded first, with the lane's own log;
    // the lane never runs a second time.
    r = runRunner(t, { next: [{ action: null, log: [] }, storeLane()] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-store-lane", "next"],
    );
    const rec = r.train[1];
    assert.equal(flagOf(rec, "id"), "train:900:ios:promote");
    assert.equal(flagOf(rec, "rc"), "0");
    assert.equal(flagOf(rec, "log"), lostLog);
    assert.deepEqual(r.pnpm, []);
    assert.equal(existsSync(storeReceipt(t, "train_900_ios_promote")), false);
    assert.match(r.stdout, /recorded the train:900:ios:promote result a run late/);
  });

  it("records a lane its stopped run never reported on as failed, so a promote is checked before it runs again", () => {
    const t = layout();
    // The run is killed mid-lane (no EXIT trap); the lane itself finishes.
    let r = runRunner(t, { next: [storeLane()], env: { STUB_PNPM_KILL_RUNNER: "1" } });
    assert.equal(r.signal, "SIGKILL");
    assert.equal(r.pnpm.length, 1);
    assert.ok(!r.train.some((a) => a[0] === "record-store-lane"));
    const kept = JSON.parse(readFileSync(storeReceipt(t, "train_900_ios_promote"), "utf8"));
    assert.equal(kept.rc, null, "the exit code was never known");
    assert.ok(Number.isInteger(kept.lanePid));
    waitGone(kept.lanePid);

    // Next run: recorded as a failure (node then reads the version's state in
    // App Store Connect with a status lane before any second promote), and
    // the promote is not run again in this run.
    r = runRunner(t, { next: [{ action: null, log: [] }, storeLane()] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-store-lane", "next"],
    );
    assert.equal(flagOf(r.train[1], "rc"), "75");
    assert.equal(flagOf(r.train[1], "id"), "train:900:ios:promote");
    assert.equal(flagOf(r.train[1], "log"), kept.log);
    assert.deepEqual(r.pnpm, []);
    assert.match(
      r.stdout,
      /never reported: its run stopped before the lane finished; recording it as failed \(exit 75\)/,
    );
    assert.equal(existsSync(storeReceipt(t, "train_900_ios_promote")), false);
  });

  it("waits while a lane an earlier run started is still running", async () => {
    const t = layout();
    const args = storeLane().action.args;
    const cmdline = `pnpm ${args.join(" ")}`;
    // A stand-in for the lane: run-with-timeout.mjs running that very command.
    const child = startProcess(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
      "run-with-timeout.mjs",
      "900",
      "pnpm",
      ...args,
    ]);
    const pid = child.pid;
    mkdirSync(join(t.repo, "logs", "release-train"), { recursive: true });
    const receipt = {
      id: "train:900:ios:promote",
      op: "promote",
      platform: "ios",
      command: cmdline,
      log: join(t.repo, "logs", "release-train", "store-ios-promote-x.log"),
      before: { issue: null, state: null, store: null },
      lanePid: pid,
      rc: null,
    };
    writeFileSync(storeReceipt(t, "train_900_ios_promote"), JSON.stringify(receipt));
    let r = runRunner(t, { next: [storeLane()] });
    assert.deepEqual(r.train, [], "no record, no next");
    assert.deepEqual(r.pnpm, []);
    assert.match(
      r.stdout,
      new RegExp(`\\(train:900:ios:promote, pid ${pid}\\) an earlier run started is still running`),
    );
    assert.match(r.stdout, /a store-lane result is still unrecorded; this run does nothing else/);
    // Once it has gone, its result is recorded as lost.
    await stop(child);
    r = runRunner(t, { next: [{ action: null, log: [] }] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-store-lane", "next"],
    );
    assert.equal(flagOf(r.train[1], "rc"), "75");
  });

  it("drops a kept result whose record landed after all, without counting it twice", () => {
    const t = layout();
    const before = { rollouts: [{ versionCode: 95, haltPending: true }] };
    const halt = storeLane({
      id: "halt:95",
      op: "halt",
      platform: "android",
      args: ["release:halt:android", "version_code:95"],
    });
    runRunner(t, {
      next: [halt],
      env: { STUB_RECORD_FAIL: "1", STUB_STATUS: JSON.stringify(before) },
    });
    assert.ok(existsSync(storeReceipt(t, "halt_95")));
    // The failed call had saved the halt before it died.
    const after = { rollouts: [{ versionCode: 95, haltPending: false, halted: true }] };
    const r = runRunner(t, {
      next: [{ action: null, log: [] }],
      env: { STUB_STATUS: JSON.stringify(after) },
    });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "next"],
    );
    assert.equal(existsSync(storeReceipt(t, "halt_95")), false);
    assert.match(r.stdout, /state for halt:95 changed since its lane ran/);
  });

  it("waits on an unreadable receipt instead of guessing", () => {
    const t = layout();
    mkdirSync(join(t.repo, "logs", "release-train"), { recursive: true });
    writeFileSync(storeReceipt(t, "op_1"), "{not json");
    for (const args of [[], ["run-ops"]]) {
      const r = runRunner(t, { args, next: [storeLane()] });
      assert.deepEqual(r.train, []);
      assert.deepEqual(r.pnpm, []);
      assert.match(r.stdout, /unreadable store-lane receipt/);
    }
    assert.ok(existsSync(storeReceipt(t, "op_1")));
  });

  it("does not run a lane it can't keep a receipt for", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane()], env: { STUB_STATUS: "not json" } });
    assert.deepEqual(r.pnpm, []);
    assert.ok(r.roots.includes("release mobile"));
    assert.ok(!r.train.some((a) => a[0] === "record-store-lane"));
    assert.match(
      r.stdout,
      /could not keep a receipt for 'pnpm release:promote:ios.*not running it without one/,
    );
  });

  it("leaves a busy root for the next tick without recording anything", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane()], env: { STUB_ROOT_BUSY: "mobile" } });
    assert.deepEqual(r.pnpm, []);
    assert.ok(!r.train.some((a) => a[0] === "record-store-lane"));
    assert.match(r.stdout, /the mobile build root is in use or could not be prepared/);
  });

  it("waits for the build volume when the roots aren't pinned", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [storeLane()],
      env: {
        DRAFTO_BETA_MOBILE_ROOT: "",
        DRAFTO_DESKTOP_BUILD_ROOT: "",
        DRAFTO_BUILDS_VOLUME_DIR: join(t.dir, "nope"),
      },
    });
    assert.deepEqual(r.pnpm, []);
    assert.ok(!r.roots.some((l) => l.startsWith("ensure")));
    assert.match(r.stdout, /is not mounted; the root step waits/);
  });

  it("runs the desktop lanes in the desktop root", () => {
    const t = layout();
    const args = ["release:status", "version:0.6.0"];
    const r = runRunner(t, {
      next: [
        storeLane({
          id: "train:900:macos:status",
          op: "status",
          platform: "macos",
          root: "desktop",
          cwd: "apps/desktop",
          args,
        }),
      ],
    });
    assert.deepEqual(r.pnpm, [
      `${join(t.dir, "roots", "desktop", "apps", "desktop")}|release:status version:0.6.0`,
    ]);
    assert.ok(r.roots.includes(`ensure desktop ${SHA}`));
  });
});

describe("release-train.sh: candidate dispatch", () => {
  it("prepares each lane's root, dispatches it, hands the lock to the lane and records it", () => {
    const t = layout();
    const r = runRunner(t, { next: [dispatchAction()], env: { DRAFTO_INTEST_ISSUE: "123" } });
    assert.equal(r.status, 0, r.stderr);
    const dispatches = r.dispatch.filter((c) => c.argv[0] === "dispatch");
    assert.equal(dispatches.length, 2);
    assert.deepEqual(dispatches[0].argv, [
      "dispatch",
      "--platforms",
      "mobile",
      "--repo-root",
      join(t.dir, "roots", "mobile"),
      "--desktop-root",
      join(t.dir, "roots", "desktop"),
      "--log-dir",
      join(t.repo, "logs", "release-train"),
      "--log-key",
      "train-900-aaaaaaaaaaaa-mobile-a1",
    ]);
    assert.equal(dispatches[0].intest, null, "a candidate is a main build: never a pre-merge one");
    assert.ok(r.roots.includes(`ensure mobile ${SHA}`));
    assert.ok(r.roots.includes("claim mobile 4242"));
    assert.ok(r.roots.includes("claim desktop 4242"));
    const recs = r.train.filter((a) => a[0] === "record-dispatch");
    assert.deepEqual(
      recs.map((a) => [flagOf(a, "lane"), flagOf(a, "sha")]),
      [
        ["mobile", SHA],
        ["desktop", SHA],
      ],
    );
    assert.equal(JSON.parse(flagOf(recs[0], "json")).dispatched[0].pid, 4242);
    // Each started lane is kept on disk before its record call, and dropped
    // once node has answered.
    assert.deepEqual(
      r.calls.filter((c) => c.argv?.[0] === "record-dispatch").map((c) => c.pending),
      [["pending-dispatch-mobile.json"], ["pending-dispatch-desktop.json"]],
    );
    assert.equal(existsSync(pendingFile(t, "mobile")), false);
    assert.equal(existsSync(pendingFile(t, "desktop")), false);
    assert.ok(
      r.roots.indexOf("claim mobile 4242") < r.roots.indexOf(`ensure desktop ${SHA}`),
      "the root is handed over at once",
    );
    assert.ok(
      !r.roots.slice(r.roots.indexOf("claim mobile 4242")).includes("release mobile"),
      "a claimed root is never released by the run",
    );
  });

  it("keeps a lane whose run was stopped before its record, and holds its root for it again", () => {
    const t = layout();
    // Tick 1: the lane starts, then the run is stopped (SIGTERM: its EXIT
    // trap runs) while it waits on the record call.
    let r = runRunner(t, {
      next: [dispatchAction(["mobile"])],
      env: { STUB_DISPATCH_SPAWN: "1", STUB_KILL_RUNNER: "record-dispatch" },
    });
    const lane = startedLane(t);
    assert.equal(r.signal, "SIGTERM");
    assert.deepEqual(
      r.dispatch.filter((c) => c.argv[0] === "dispatch").map((c) => flagOf(c.argv, "platforms")),
      ["mobile"],
    );
    assert.ok(r.roots.includes(`claim mobile ${lane}`));
    assert.ok(
      !r.roots.includes("release mobile"),
      "the EXIT trap leaves a root the lane holds alone",
    );
    const kept = JSON.parse(readFileSync(pendingFile(t, "mobile"), "utf8"));
    assert.equal(kept.dispatch.dispatched[0].pid, lane);

    // Tick 2: the lane still runs. Its root is held for it again, the lane is
    // recorded, and nothing is dispatched a second time.
    r = runRunner(t, { next: [{ action: null, log: [] }] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-dispatch", "next"],
    );
    assert.deepEqual(r.dispatch, []);
    assert.deepEqual(r.roots, ["lock mobile", `claim mobile ${lane}`]);
    assert.equal(existsSync(pendingFile(t, "mobile")), false);
    assert.match(
      r.stdout,
      new RegExp(`held for its running candidate lane \\(pid ${lane}\\) again`),
    );
  });

  it("does not take a root another live process holds for a kept lane", () => {
    const t = layout();
    runRunner(t, {
      next: [dispatchAction(["mobile"])],
      env: { STUB_DISPATCH_SPAWN: "1", STUB_RECORD_DISPATCH: JSON.stringify({ mobile: "fail" }) },
    });
    startedLane(t);
    const r = runRunner(t, {
      next: [{ action: null, log: [] }],
      env: { STUB_ROOT_BUSY: "mobile" },
    });
    assert.deepEqual(r.roots, ["lock mobile"]);
    assert.match(
      r.stdout,
      /the mobile build root is held by pid .* while the mobile candidate lane/,
    );
    assert.deepEqual(r.dispatch, []);
  });

  it("adopts an attempt that is already running instead of starting it again", () => {
    const t = layout();
    const key = "train-900-aaaaaaaaaaaa-mobile-a1";
    const logPath = join(t.repo, "logs", "release-train", `beta-lane-mobile-${key}.log`);
    // A run started this attempt and was killed before it kept the lane's pid.
    const lane = startLane(`${logPath}.exit`);
    const r = runRunner(t, { next: [dispatchAction(["mobile"])] });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.dispatch.filter((c) => c.argv[0] === "dispatch"),
      [],
      "never dispatched twice",
    );
    assert.ok(!r.roots.some((l) => l.startsWith("ensure")), "its root is never reset under it");
    assert.deepEqual(r.roots, ["lock mobile", `claim mobile ${lane}`]);
    const rec = r.train.find((a) => a[0] === "record-dispatch");
    assert.deepEqual(JSON.parse(flagOf(rec, "json")), {
      dispatched: [{ id: "mobile", pid: lane, logPath, exitPath: `${logPath}.exit` }],
      failed: [],
      skipped: [],
    });
    assert.match(
      r.stdout,
      new RegExp(`already running \\(pid ${lane}\\) but was never recorded; adopting it`),
    );
    assert.equal(existsSync(pendingFile(t, "mobile")), false);
  });

  it("recognises a stand-in lane only while it is that lane", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-train-runner-lane-"));
    TEMP_DIRS.push(dir);
    const p = join(dir, "beta-lane-mobile-train-900-aaaaaaaaaaaa-mobile-a1.log.exit");
    const child = startProcess("sh", ["-c", `umask 022; sleep 60; echo $? > '${p}'`]);
    assert.equal(isLaneProc(child.pid, p), true);
    assert.equal(isLaneProc(child.pid, `${p}.other`), false);
    assert.equal(isLaneProc(process.pid, p), false);
    await stop(child);
    assert.equal(isLaneProc(child.pid, p), false);
  });

  it("does not mistake another process naming the lane's files for the lane", () => {
    const t = layout();
    const key = "train-900-aaaaaaaaaaaa-mobile-a1";
    const exitPath = join(t.repo, "logs", "release-train", `beta-lane-mobile-${key}.log.exit`);
    // An operator's `tail` of the lane's files, say: it names the path, and
    // leads its own process group, but it isn't the lane's `sh -c`.
    startProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)", exitPath]);
    const r = runRunner(t, { next: [dispatchAction(["mobile"])] });
    assert.deepEqual(
      r.dispatch.filter((c) => c.argv[0] === "dispatch").map((c) => flagOf(c.argv, "platforms")),
      ["mobile"],
    );
    assert.doesNotMatch(r.stdout, /adopting it/);
  });

  it("releases the root of a lane that did not start, and still records it", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [dispatchAction(["desktop"])],
      env: { STUB_DISPATCH_FAIL: "desktop" },
    });
    assert.ok(!r.roots.includes("claim desktop 4242"));
    const iRelease = r.roots.indexOf("release desktop");
    assert.ok(
      iRelease > r.roots.indexOf(`ensure desktop ${SHA}`),
      "released right after the failed dispatch",
    );
    const rec = r.train.find((a) => a[0] === "record-dispatch");
    assert.deepEqual(JSON.parse(flagOf(rec, "json")).failed, [
      { id: "desktop", reason: "spawn ENOENT" },
    ]);
  });

  it("skips a busy root without dispatching or recording that lane", () => {
    const t = layout();
    const r = runRunner(t, { next: [dispatchAction()], env: { STUB_ROOT_BUSY: "mobile" } });
    const dispatches = r.dispatch.filter((c) => c.argv[0] === "dispatch");
    assert.deepEqual(
      dispatches.map((d) => flagOf(d.argv, "platforms")),
      ["desktop"],
    );
    assert.deepEqual(
      r.train.filter((a) => a[0] === "record-dispatch").map((a) => flagOf(a, "lane")),
      ["desktop"],
    );
  });

  it("refuses an unsafe log key and an unknown lane", () => {
    const t = layout();
    const bad = dispatchAction(["mobile", "web"]);
    bad.action.logKeys.mobile = "../../etc";
    const r = runRunner(t, { next: [bad] });
    assert.equal(r.dispatch.filter((c) => c.argv[0] === "dispatch").length, 0);
    assert.match(r.stdout, /no usable log key for the mobile lane/);
    assert.match(r.stdout, /unknown candidate lane 'web'/);
  });

  const lanesDispatched = (r) =>
    r.dispatch.filter((c) => c.argv[0] === "dispatch").map((c) => flagOf(c.argv, "platforms"));
  const lanesRecorded = (r) =>
    r.train.filter((a) => a[0] === "record-dispatch").map((a) => flagOf(a, "lane"));
  const pendingFile = (t, lane) =>
    join(t.repo, "logs", "release-train", `pending-dispatch-${lane}.json`);

  it("starts no further lane once a lane's record blocks the train", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [dispatchAction()],
      env: {
        STUB_DISPATCH_FAIL: "mobile",
        STUB_RECORD_DISPATCH: JSON.stringify({
          mobile: { recorded: true, started: false, blocked: true },
        }),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lanesDispatched(r), ["mobile"]);
    assert.deepEqual(lanesRecorded(r), ["mobile"]);
    assert.ok(!r.roots.some((l) => l.includes("desktop")), r.roots.join("\n"));
    assert.match(
      r.stdout,
      /the mobile dispatch blocked the train or was not recorded; dispatching no further lanes/,
    );
  });

  it("starts no further lane when the train does not take a started lane's record", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [dispatchAction()],
      env: { STUB_RECORD_DISPATCH: JSON.stringify({ mobile: { recorded: false } }) },
    });
    assert.deepEqual(lanesDispatched(r), ["mobile"]);
    assert.ok(!r.roots.some((l) => l.includes("desktop")));
    assert.match(r.stdout, /did not take the mobile dispatch; pid 4242 runs untracked/);
    assert.equal(existsSync(pendingFile(t, "mobile")), false, "node answered: nothing to replay");
  });

  it("keeps a started lane whose record failed, and records it before the next tick does anything", () => {
    const t = layout();
    const cont = { action: { type: "continue" }, log: [] };
    // Tick 1: mobile starts, its record fails. Desktop never starts, and the
    // run asks `next` for nothing more.
    let r = runRunner(t, {
      next: [dispatchAction(), cont],
      env: { STUB_RECORD_DISPATCH: JSON.stringify({ mobile: "fail" }) },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lanesDispatched(r), ["mobile"]);
    assert.ok(r.roots.includes("claim mobile 4242"), "the running lane keeps its root");
    assert.ok(!r.roots.some((l) => l.includes("desktop")));
    assert.equal(r.train.filter((a) => a[0] === "next").length, 1);
    assert.match(r.stdout, /could not record the mobile dispatch .*dispatching no further lanes/);
    const kept = JSON.parse(readFileSync(pendingFile(t, "mobile"), "utf8"));
    assert.equal(kept.lane, "mobile");
    assert.equal(kept.sha, SHA);
    assert.equal(kept.dispatch.dispatched[0].pid, 4242);
    assert.equal(statSync(pendingFile(t, "mobile")).mode & 0o777, 0o600);

    // run-ops, the operator's halt path, never waits on it.
    r = runRunner(t, { args: ["run-ops"], next: [{ action: null, log: [] }] });
    assert.deepEqual(r.train, [["next", "--ops-only", "1"]]);
    assert.ok(existsSync(pendingFile(t, "mobile")));

    // Tick 2: the record still fails. Nothing else happens: no `next`, no lane.
    r = runRunner(t, {
      next: [dispatchAction(), storeLane()],
      env: { STUB_RECORD_DISPATCH: JSON.stringify({ mobile: "fail" }) },
    });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-dispatch"],
    );
    assert.deepEqual(r.dispatch, []);
    assert.deepEqual(r.pnpm, []);
    assert.ok(existsSync(pendingFile(t, "mobile")));
    assert.match(r.stdout, /still could not record the mobile dispatch \(pid 4242/);
    assert.match(r.stdout, /a candidate dispatch is still unrecorded; this tick does nothing else/);

    // Tick 3: the state can't be read either: still nothing.
    r = runRunner(t, { next: [storeLane()], env: { STUB_STATUS_FAIL: "1" } });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status"],
    );
    assert.deepEqual(r.pnpm, []);

    // Tick 4: the record lands, with the dispatcher's own output, then the
    // tick carries on.
    r = runRunner(t, { next: [{ action: null, log: [] }] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-dispatch", "next"],
    );
    const rec = r.train[1];
    assert.equal(flagOf(rec, "lane"), "mobile");
    assert.equal(flagOf(rec, "sha"), SHA);
    assert.deepEqual(JSON.parse(flagOf(rec, "json")), kept.dispatch);
    assert.equal(existsSync(pendingFile(t, "mobile")), false);
    assert.match(r.stdout, /recorded the mobile dispatch \(pid 4242\) a tick late/);
  });

  it("drops a kept dispatch the failed call had recorded after all, without counting it twice", () => {
    const t = layout();
    runRunner(t, {
      next: [dispatchAction(["desktop"])],
      env: { STUB_RECORD_DISPATCH: JSON.stringify({ desktop: "fail" }) },
    });
    const kept = JSON.parse(readFileSync(pendingFile(t, "desktop"), "utf8"));
    const { pid, exitPath } = kept.dispatch.dispatched[0];
    const r = runRunner(t, {
      next: [{ action: null, log: [] }],
      env: { STUB_STATUS: JSON.stringify({ train: { lanes: { desktop: { pid, exitPath } } } }) },
    });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "next"],
    );
    assert.equal(existsSync(pendingFile(t, "desktop")), false);
    assert.match(r.stdout, /the desktop dispatch \(pid 4242\) was recorded after all/);
  });

  it("waits on an unreadable kept dispatch instead of guessing", () => {
    const t = layout();
    mkdirSync(join(t.repo, "logs", "release-train"), { recursive: true });
    writeFileSync(pendingFile(t, "mobile"), "{not json");
    const r = runRunner(t, { next: [dispatchAction()] });
    assert.deepEqual(r.train, []);
    assert.deepEqual(r.dispatch, []);
    assert.match(r.stdout, /unreadable pending mobile dispatch/);
    assert.ok(existsSync(pendingFile(t, "mobile")));
  });
});

describe("release-train.sh run-ops: the operator's queued ops", () => {
  const halt = () =>
    storeLane({
      id: "halt:95",
      op: "halt",
      platform: "android",
      args: ["release:halt:android", "version_code:95"],
      commandLine: "pnpm release:halt:android version_code:95",
    });
  const pause = () =>
    storeLane({
      id: "op:1",
      op: "phased",
      args: ["release:phased:ios", "action:pause", "version:1.8.0"],
      commandLine: "pnpm release:phased:ios action:pause version:1.8.0",
    });

  it("runs every queued op, with the train off and the factory paused", () => {
    const t = layout();
    const r = runRunner(t, {
      args: ["run-ops"],
      next: [
        halt(),
        pause(),
        { action: null, log: ["no queued halt or phased-release op to run"] },
      ],
      env: { FACTORY_TRAIN: "", STUB_PAUSED: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.train.filter((a) => a[0] === "next"),
      [
        ["next", "--ops-only", "1"],
        ["next", "--ops-only", "1"],
        ["next", "--ops-only", "1"],
      ],
    );
    assert.deepEqual(
      r.pnpm.map((l) => l.split("|")[1]),
      ["release:halt:android version_code:95", "release:phased:ios action:pause version:1.8.0"],
    );
    assert.deepEqual(
      r.train.filter((a) => a[0] === "record-store-lane").map((a) => flagOf(a, "id")),
      ["halt:95", "op:1"],
    );
    assert.ok(!r.calls.some((c) => c.tool === "state"), "the factory pause isn't consulted");
    assert.match(r.stdout, /run-ops: running the queued halts and phased-release ops/);
    assert.doesNotMatch(r.stdout, /may remain|stay queued/, "a drained queue says nothing more");
  });

  const pauseMac = () =>
    storeLane({
      id: "op:2",
      op: "phased",
      platform: "macos",
      root: "desktop",
      cwd: "apps/desktop",
      args: ["release:phased", "action:pause", "version:0.6.0"],
      commandLine: "pnpm release:phased action:pause version:0.6.0",
    });

  it("runs the ops for a free root past one whose root is in use, which stays queued", () => {
    const t = layout();
    const r = runRunner(t, {
      args: ["run-ops"],
      next: [halt(), pauseMac(), { action: null, log: [] }],
      env: { STUB_ROOT_BUSY: "mobile" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      r.train.filter((a) => a[0] === "next"),
      [
        ["next", "--ops-only", "1"],
        ["next", "--ops-only", "1", "--skip-roots", "mobile"],
        ["next", "--ops-only", "1", "--skip-roots", "mobile"],
      ],
    );
    assert.deepEqual(
      r.pnpm.map((l) => l.split("|")[1]),
      ["release:phased action:pause version:0.6.0"],
    );
    assert.deepEqual(
      r.train.filter((a) => a[0] === "record-store-lane").map((a) => flagOf(a, "id")),
      ["op:2"],
      "the deferred halt is not recorded as a failure",
    );
    assert.match(
      r.stdout,
      /run-ops: the ops for the mobile build root stay queued while it is in use.*run-ops` again once it is free/,
    );
  });

  // A macOS op an earlier run started, still running (run-with-timeout.mjs
  // running that very command), with its receipt kept.
  function liveMacReceipt(t) {
    const args = pauseMac().action.args;
    const child = startProcess(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
      "run-with-timeout.mjs",
      "900",
      "pnpm",
      ...args,
    ]);
    mkdirSync(join(t.repo, "logs", "release-train"), { recursive: true });
    writeFileSync(
      storeReceipt(t, "op_2"),
      JSON.stringify({
        id: "op:2",
        op: "phased",
        platform: "macos",
        command: `pnpm ${args.join(" ")}`,
        log: join(t.repo, "logs", "release-train", "store-macos-phased-x.log"),
        before: { issue: null, state: null, store: null },
        lanePid: child.pid,
        rc: null,
      }),
    );
    return child;
  }

  it("runs the other root's ops past a lane an earlier run started that still runs", async () => {
    const t = layout();
    const child = liveMacReceipt(t);
    const r = runRunner(t, { args: ["run-ops"], next: [halt(), { action: null, log: [] }] });
    await stop(child);
    assert.equal(r.status, 0, r.stderr);
    const nexts = r.train.filter((a) => a[0] === "next");
    assert.deepEqual(nexts[0], ["next", "--ops-only", "1", "--skip-roots", "desktop"]);
    assert.deepEqual(
      r.pnpm.map((l) => l.split("|")[1]),
      ["release:halt:android version_code:95"],
    );
    assert.deepEqual(
      r.train.filter((a) => a[0] === "record-store-lane").map((a) => flagOf(a, "id")),
      ["halt:95"],
      "the running lane is not recorded",
    );
    assert.ok(existsSync(storeReceipt(t, "op_2")), "its receipt is kept");
    assert.match(
      r.stdout,
      /still runs in the desktop build root; running the ops for the other root only/,
    );
    assert.match(r.stdout, /the ops for the desktop build root stay queued/);
  });

  it("still does nothing when another receipt is unreadable", async () => {
    const t = layout();
    const child = liveMacReceipt(t);
    writeFileSync(storeReceipt(t, "op_1"), "{not json");
    const r = runRunner(t, { args: ["run-ops"], next: [halt()] });
    await stop(child);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.train.some((a) => a[0] === "next"));
    assert.deepEqual(r.pnpm, []);
    assert.match(r.stdout, /unreadable store-lane receipt/);
    assert.match(r.stdout, /a store-lane result is still unrecorded; this run does nothing else/);
  });

  it("stops rather than retry an op for a root it already found in use", () => {
    const t = layout();
    // A `next` that hands the deferred halt back anyway.
    const r = runRunner(t, {
      args: ["run-ops"],
      next: [halt(), halt(), pauseMac()],
      env: { STUB_ROOT_BUSY: "mobile" },
    });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 2);
    assert.deepEqual(r.pnpm, []);
    assert.ok(!r.train.some((a) => a[0] === "record-store-lane"));
    assert.match(r.stdout, /'halt:95' needs the mobile build root too, which is in use; stopping/);
    assert.match(r.stdout, /the ops for the mobile build root stay queued/);
  });

  it("stops when the build volume isn't mounted", () => {
    const t = layout();
    const r = runRunner(t, {
      args: ["run-ops"],
      next: [halt(), pauseMac()],
      env: {
        DRAFTO_BETA_MOBILE_ROOT: "",
        DRAFTO_DESKTOP_BUILD_ROOT: "",
        DRAFTO_BUILDS_VOLUME_DIR: join(t.dir, "nope"),
      },
    });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 1);
    assert.deepEqual(r.pnpm, []);
    assert.match(r.stdout, /run-ops: the build volume isn't mounted, so no queued op can run/);
  });

  it("never runs an op again whose result it could not record", () => {
    const t = layout();
    // The halt ran; its record failed. `next` would hand it out again.
    let r = runRunner(t, {
      args: ["run-ops"],
      next: [halt(), halt(), { action: null, log: [] }],
      env: { STUB_RECORD_FAIL: "1" },
    });
    assert.equal(r.pnpm.length, 1, "the halt ran once");
    assert.equal(r.train.filter((a) => a[0] === "next").length, 1);
    assert.match(r.stdout, /run-ops: stopping; the next run records the unrecorded result/);
    const kept = JSON.parse(readFileSync(storeReceipt(t, "halt_95"), "utf8"));
    assert.equal(kept.rc, 0);

    // The next run-ops records it first; the halt doesn't run again.
    r = runRunner(t, { args: ["run-ops"], next: [{ action: null, log: [] }] });
    assert.deepEqual(
      r.train.map((a) => a[0]),
      ["status", "record-store-lane", "next"],
    );
    assert.equal(flagOf(r.train[1], "id"), "halt:95");
    assert.equal(flagOf(r.train[1], "rc"), "0");
    assert.deepEqual(r.pnpm, []);
    assert.equal(existsSync(storeReceipt(t, "halt_95")), false);
  });

  it("says so when the pass cap leaves queued ops unrun", () => {
    const t = layout();
    const r = runRunner(t, {
      args: ["run-ops"],
      next: [halt(), pause()],
      env: { FACTORY_TRAIN_NEXT_MAX: "1" },
    });
    assert.deepEqual(
      r.pnpm.map((l) => l.split("|")[1]),
      ["release:halt:android version_code:95"],
    );
    assert.match(
      r.stdout,
      /run-ops stopped after 1 pass\(es\) \(FACTORY_TRAIN_NEXT_MAX\); queued halts or phased-release ops may remain: run `\/bin\/bash scripts\/release-train\.sh run-ops` again/,
    );
  });

  it("never dispatches candidates, and still checks every lane against the allowlist", () => {
    let t = layout();
    let r = runRunner(t, { args: ["run-ops"], next: [dispatchAction()] });
    assert.equal(r.dispatch.filter((c) => c.argv[0] === "dispatch").length, 0);
    assert.match(r.stdout, /run-ops got a dispatch-candidates step; stopping/);
    t = layout();
    r = runRunner(t, {
      args: ["run-ops"],
      next: [
        storeLane({ args: ["release:prod:android"], commandLine: "pnpm release:prod:android" }),
      ],
    });
    assert.deepEqual(r.pnpm, []);
    assert.match(r.stdout, /assert-train-lane rejected it/);
  });

  it("refuses an unknown mode without touching anything", () => {
    const t = layout();
    const r = runRunner(t, { args: ["ship-it"], next: [halt()] });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage: release-train\.sh \[run-ops\]/);
    assert.deepEqual(r.calls, []);
  });
});

describe("release-train.sh: the loop", () => {
  it("asks again after a continue, up to FACTORY_TRAIN_NEXT_MAX passes", () => {
    const cont = { action: { type: "continue", did: "x" }, log: [] };
    let t = layout();
    let r = runRunner(t, { next: Array(10).fill(cont) });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 5);
    t = layout();
    r = runRunner(t, { next: Array(10).fill(cont), env: { FACTORY_TRAIN_NEXT_MAX: "2" } });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 2);
    t = layout();
    r = runRunner(t, { next: Array(10).fill(cont), env: { FACTORY_TRAIN_NEXT_MAX: "lots" } });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 5);
    assert.match(r.stdout, /invalid NEXT_MAX='lots'; defaulting to 5/);
  });

  it("stops at a null action", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [{ action: { type: "continue" }, log: [] }, { action: null, log: [] }, storeLane()],
    });
    assert.equal(r.train.filter((a) => a[0] === "next").length, 2);
    assert.deepEqual(r.pnpm, []);
  });

  it("never runs a second root step in one run", () => {
    const t = layout();
    const r = runRunner(t, { next: [storeLane(), storeLane()] });
    assert.equal(r.pnpm.length, 1);
    assert.match(r.stdout, /a second root step \(store-lane\) in one run; stopping/);
  });

  it("stops, exiting 0, when next fails or returns something unknown", () => {
    let t = layout();
    let r = runRunner(t, { next: [{ exit: 1 }, storeLane()] });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /`release-train\.mjs next` failed/);
    assert.equal(r.train.length, 1);
    t = layout();
    r = runRunner(t, { next: [{ action: { type: "rm-rf" }, log: [] }] });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /unknown action 'rm-rf'; stopping/);
  });

  it("keeps its logs owner-only", () => {
    const t = layout();
    runRunner(t, { next: [] });
    const logs = readdirSync(join(t.repo, "logs")).filter((f) => f.startsWith("release-train-"));
    assert.equal(logs.length, 1);
    assert.equal(statSync(join(t.repo, "logs", logs[0])).mode & 0o777, 0o600);
  });
});

describe("release-train.sh: drafting What's New", () => {
  const draft = (over = {}) => ({
    action: {
      type: "draft-texts",
      issue: 900,
      key: "0123456789abcdef",
      input: { cards: [{ title: "$(touch pwned) `id`" }] },
      ...over,
    },
    log: [],
  });

  it("gives the session the prompt and the input, no tools, an empty folder and no secret", () => {
    const t = layout();
    const r = runRunner(t, {
      next: [draft()],
      env: {
        ASC_API_KEY_P8: "secret-asc",
        GH_TOKEN: "secret-gh",
        VERCEL_TOKEN: "secret-vercel",
        PLAY_JSON_KEY: "secret-play",
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const read = (f) => readFileSync(join(t.dir, f), "utf8");
    const env = read("claude-env.txt");
    assert.doesNotMatch(env, /secret-|STUB_DIR|TOKEN|ASC_/);
    assert.match(env, /^DRAFTO_UNATTENDED=1$/m);
    assert.match(env, /^DISABLE_AUTOUPDATER=1$/m);
    const args = read("claude-args.txt").split("\n");
    assert.equal(args[args.indexOf("--tools") + 1], "");
    // No settings: a hook would run beside the session and add to its context.
    assert.equal(args[args.indexOf("--setting-sources") + 1], "");
    for (const a of ["-p", "--no-chrome", "--strict-mcp-config"]) assert.ok(args.includes(a), a);
    assert.equal(args.includes("--dangerously-skip-permissions"), false);
    assert.equal(read("claude-cwd.txt").trim(), "");
    const input = read("claude-in.txt");
    assert.match(input, /^THE PROMPT/);
    assert.ok(input.includes(JSON.stringify(draft().action.input)));
    const rec = r.train.find((a) => a[0] === "record-draft");
    assert.equal(flagOf(rec, "key"), "0123456789abcdef");
    assert.equal(flagOf(rec, "rc"), "0");
    assert.equal(read("draft-recorded.txt"), '{"ios":{"en":"a","pl":"b"}}\n');
    assert.equal(existsSync(flagOf(rec, "file")), false, "the output is removed once recorded");
  });

  it("needs no build root, so a store lane still runs in the same tick", () => {
    const t = layout();
    const r = runRunner(t, { next: [draft(), storeLane()] });
    assert.equal(r.pnpm.length, 1);
  });

  it("stops on a malformed action and in run-ops", () => {
    for (const [next, args] of [
      [[draft({ key: "../x" }), storeLane()], []],
      [[draft(), storeLane()], ["run-ops"]],
    ]) {
      const t = layout();
      const r = runRunner(t, { next, args });
      assert.equal(existsSync(join(t.dir, "claude-in.txt")), false);
      assert.equal(r.pnpm.length, 0);
    }
  });

  it("tells every store lane where the approved texts are", () => {
    const t = layout();
    writeFileSync(
      join(t.bin, "pnpm"),
      `#!/bin/sh\necho "$DRAFTO_STORE_TEXTS_DIR" >"${t.dir}/texts-dir.txt"\n`,
    );
    runRunner(t, { next: [storeLane()] });
    assert.match(readFileSync(join(t.dir, "texts-dir.txt"), "utf8"), /logs\/release-train\n$/);
  });
});
