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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hermeticEnv } from "./helpers/hermetic-env.mjs";
import {
  HINT,
  MAX_EMAILS_PER_RUN,
  REMINDER_MS,
  WORST_CASE_RUN_MS,
  buildTree,
  check,
  decide,
  emailContent,
  emptyWatchdogState,
  findDialogs,
  formatTree,
  isStuck,
  loadState,
  observeLock,
  parseEtime,
  parsePs,
  parseStage,
  performActions,
  pickBlocker,
  recordSuccess,
  redactCommand,
  saveState,
  signatureOf,
  splitDialogs,
  tailTimestamped,
} from "../lib/tick-watchdog.mjs";

// Guards the stuck-tick watchdog (ADR-0108), added after a factory tick sat on
// a macOS approval dialog for 34 hours on 2026-11-27 with nothing alerting. It
// must alert and never kill: killing the tick could dismiss the dialog.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "lib", "tick-watchdog.mjs");
const wrapperPath = resolve(here, "..", "factory-watchdog.sh");
const loopPath = resolve(here, "..", "factory-agent-loop.sh");

const T0 = "2026-11-27T03:10:00.000Z";
const T1 = "2026-11-27T03:20:00.000Z";
const T_DAY = new Date(Date.parse(T0) + REMINDER_MS).toISOString();

// A ps -ax snapshot of a tick blocked in toolchain-health's git probe, with
// a dialog agent and a tccd prompt helper that started during the tick, and a
// CoreServicesUIAgent that has been up for 15 days (as on the real host).
const PS_FIXTURE = [
  "  PID  PPID  PGID     ELAPSED STAT COMMAND",
  "    1     0     1 02-00:00:00 Ss   /sbin/launchd",
  "  300     1   300 02-00:00:00 Ss   /usr/libexec/tccd system",
  "  301   300   301       10:00 S    /System/Library/PrivateFrameworks/TCC.framework/Support/tccprompthelper",
  "  400     1   400    05:00:00 S    /System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter",
  " 1000     1  1000  1-10:00:05 Ss   /bin/bash /Volumes/DraftoFactory/drafto-factory/scripts/factory-agent-loop.sh",
  " 1001  1000  1000  1-10:00:03 S    node /Volumes/DraftoFactory/drafto-factory/scripts/lib/toolchain-health.mjs check --repo /x",
  " 1002  1001  1000  1-10:00:02 S    git -C /x rev-parse HEAD",
  " 1003  1001  1000  1-10:00:01 S    gh --version",
  " 1004  1003  1000  1-10:00:00 S    GH_TOKEN=ghp_supersecretvalue gh api --token abc123 user",
  " 1005  1002  1000  1-10:00:02 S    /usr/bin/xcrun git",
  " 2000     1  2000       00:05 S    unrelated",
  " 2001     1  2001 15-20:00:00 S    /System/Library/CoreServices/CoreServicesUIAgent.app/Contents/MacOS/CoreServicesUIAgent",
].join("\n");

function stuckObs({
  pid = 1000,
  lockStart = 1795000000,
  elapsedSec = 3 * 3600,
  stage = "health-check",
} = {}) {
  const rows = parsePs(PS_FIXTURE);
  const tree = buildTree(rows, pid);
  const { fresh, older } = splitDialogs(findDialogs(rows), tree[0]?.elapsedSec);
  return {
    lock: {
      present: true,
      pid,
      alive: true,
      elapsedSec,
      lockStart,
      stage: stage ? { name: stage, since: Date.parse(T0) - 3600_000 } : null,
    },
    tree,
    blocker: pickBlocker(tree),
    dialogs: fresh,
    olderDialogs: older,
    logTail: ["[2026-11-27 01:06:01] self-update: synced to origin/main @ abc1234"],
  };
}
const quiet = (lock) => ({ lock, tree: [], blocker: null, dialogs: [], logTail: [] });
const noLock = quiet({ present: false, pid: null, alive: false });
const deadPid = quiet({ present: true, pid: 1000, alive: false, elapsedSec: null, lockStart: 1 });
const youngTick = quiet({ present: true, pid: 1000, alive: true, elapsedSec: 600, lockStart: 1 });

// Run decide() and treat every email as sent.
function tick(s, obs, now) {
  const actions = decide(s, obs, { now });
  for (const a of actions) recordSuccess(s, a, { now });
  return actions;
}
const kinds = (actions) => actions.map((a) => (a.type === "email" ? `email:${a.kind}` : a.type));

describe("parsing", () => {
  it("parses ps etime in every form ps prints", () => {
    assert.equal(parseEtime("00:05"), 5);
    assert.equal(parseEtime(" 12:34\n"), 12 * 60 + 34);
    assert.equal(parseEtime("01:02:03"), 3723);
    assert.equal(parseEtime("1-10:00:05"), 86_400 + 36_000 + 5);
    assert.equal(parseEtime("34-00:00:00"), 34 * 86_400);
    assert.equal(parseEtime(""), null);
    assert.equal(parseEtime("garbage"), null);
    assert.equal(parseEtime("1-00:00"), null, "days need hours");
  });

  it("parses the loop's stage file and rejects anything else", () => {
    assert.deepEqual(parseStage("release 1795866701\n"), {
      name: "release",
      since: 1795866701000,
    });
    assert.equal(parseStage(""), null);
    assert.equal(parseStage("release"), null);
    assert.equal(parseStage("$(rm -rf /) 1795866701"), null);
  });

  it("parses ps rows and drops the header", () => {
    const rows = parsePs(PS_FIXTURE);
    assert.equal(rows.length, 12);
    assert.deepEqual(
      { pid: rows[3].pid, ppid: rows[3].ppid, stat: rows[3].stat },
      { pid: 400, ppid: 1, stat: "S" },
    );
    assert.equal(rows[4].elapsedSec, 86_400 + 36_005);
  });
});

describe("process tree, blocker and dialogs", () => {
  const rows = parsePs(PS_FIXTURE);

  it("builds the lock holder's descendant tree only", () => {
    const tree = buildTree(rows, 1000);
    assert.deepEqual(
      tree.map((n) => [n.pid, n.depth]),
      [
        [1000, 0],
        [1001, 1],
        [1002, 2],
        [1005, 3],
        [1003, 2],
        [1004, 3],
      ],
    );
    assert.deepEqual(buildTree(rows, 99999), [], "a pid ps doesn't list has no tree");
  });

  it("picks the deepest descendant, the oldest on a tie", () => {
    const tree = buildTree(rows, 1000);
    // 1004 and 1005 are both at depth 3; 1005 has run 2 s longer.
    assert.equal(pickBlocker(tree).pid, 1005);
    assert.equal(pickBlocker(buildTree(rows, 2000)).pid, 2000, "a lone holder is the blocker");
    assert.equal(pickBlocker([]), null);
  });

  it("detects dialog agents and tccd's prompt helpers", () => {
    assert.deepEqual(
      findDialogs(rows).map((d) => [d.pid, d.name]),
      [
        [301, "tccd helper: tccprompthelper"],
        [400, "UserNotificationCenter"],
        [2001, "CoreServicesUIAgent"],
      ],
    );
    assert.deepEqual(findDialogs(parsePs(" 5 1 5 00:01 S /usr/bin/true")), []);
    for (const name of ["SecurityAgent", "CoreServicesUIAgent", "universalAccessAuthWarn"]) {
      const hit = findDialogs(parsePs(` 7 1 7 00:01 S /System/Library/x/${name}.app/${name}`));
      assert.equal(hit[0]?.name, name);
    }
    assert.deepEqual(
      findDialogs(parsePs(" 8 1 8 00:01 S grep /SecurityAgent /var/log/system.log")),
      [],
      "a dialog agent's name in an argument is no dialog",
    );
  });

  it("counts only dialog processes that started during the tick", () => {
    // The tick (pid 1000) has run 1-10:00:05; the 15-day CoreServicesUIAgent
    // was up long before it, so it says nothing about this tick.
    const { fresh, older } = splitDialogs(findDialogs(rows), 86_400 + 36_005);
    assert.deepEqual(
      fresh.map((d) => d.pid),
      [301, 400],
    );
    assert.deepEqual(
      older.map((d) => d.pid),
      [2001],
    );
    assert.deepEqual(splitDialogs([{ pid: 9, name: "x", elapsedSec: null }], 60).fresh, []);
    assert.deepEqual(splitDialogs([{ pid: 9, name: "x", elapsedSec: 5 }], null).fresh, []);
  });

  it("a host whose agents have run for days reports no dialog for a 2 h tick", () => {
    // The agents a live `ps -ax` on the factory host showed with no dialog on screen.
    const host = parsePs(
      [
        " 1328 1 1328    33:00 S /System/Library/CoreServices/CoreServicesUIAgent.app/Contents/MacOS/CoreServicesUIAgent",
        "63158 1 63158 1-11:00:00 S /System/Library/CoreServices/CoreServicesUIAgent.app/Contents/MacOS/CoreServicesUIAgent",
        "69675 1 69675 3-10:00:00 S /System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter",
        "89623 1 89623 15-20:00:00 Ss /System/Library/CoreServices/universalAccessAuthWarn.app/Contents/MacOS/universalAccessAuthWarn launchd -s",
      ].join("\n"),
    );
    const { fresh, older } = splitDialogs(findDialogs(host), 2 * 3600 + 60);
    assert.deepEqual(
      fresh.map((d) => d.pid),
      [1328],
      "only the agent that started 33 min ago, inside the tick, counts",
    );
    assert.equal(older.length, 3);
    const none = splitDialogs(findDialogs(host), 20 * 60);
    assert.deepEqual(none.fresh, [], "a tick younger than every agent sees no dialog");
    const { body } = emailContent(
      "stuck",
      { ...stuckObs(), dialogs: none.fresh, olderDialogs: none.older },
      { now: T0 },
    );
    assert.match(
      body,
      /dialog process present: no known dialog process started during the tick \(not counted, running since before the tick: CoreServicesUIAgent \(pid 1328, up 33m\)/,
    );
    assert.doesNotMatch(body, /dialog process present: yes/);
  });
});

describe("redaction", () => {
  it("drops everything after a secret flag, env assignment or header", () => {
    assert.equal(redactCommand("gh api --token abc123 user"), "gh api [redacted]");
    assert.equal(redactCommand("tool --password=hunter2 x"), "tool [redacted]");
    assert.equal(redactCommand("FOO=1 GH_TOKEN=ghp_x gh api"), "FOO=1 [redacted]");
    assert.equal(
      redactCommand("curl -H 'x-vercel-protection-bypass: s3cr3t' https://x"),
      "curl -H ' [redacted]",
    );
    assert.equal(redactCommand("curl -H 'Authorization: Bearer abc' u"), "curl -H ' [redacted]");
    assert.equal(redactCommand("git -C /x rev-parse HEAD"), "git -C /x rev-parse HEAD");
  });

  it("drops env assignments whose whole name is the secret keyword", () => {
    assert.equal(redactCommand("env PASSWORD=hunter2 cmd"), "env [redacted]");
    assert.equal(redactCommand("bash -c TOKEN=abc123 run"), "bash -c [redacted]");
    assert.equal(redactCommand("x SECRET=s3 y"), "x [redacted]");
    assert.equal(redactCommand("API_KEY=k1 tool"), "[redacted]");
    assert.equal(redactCommand("env AUTH=a1 tool"), "env [redacted]");
    assert.equal(
      redactCommand("[2026-11-27 01:00:00] PASSWORD=p"),
      "[2026-11-27 01:00:00] [redacted]",
    );
    assert.equal(
      redactCommand("make TARGET=all"),
      "make TARGET=all",
      "names without a keyword stay",
    );
  });

  it("drops a URL's user info and curl's -u credentials", () => {
    assert.equal(
      redactCommand("git clone https://alice:hunter2@github.com/x/y.git"),
      "git clone https://[redacted]@github.com/x/y.git",
    );
    assert.equal(redactCommand("curl -u alice:hunter2 https://x"), "curl [redacted]");
    assert.equal(redactCommand("curl --user alice:hunter2 https://x"), "curl [redacted]");
    assert.equal(redactCommand("curl -ualice:hunter2 https://x"), "curl [redacted]");
    assert.equal(
      redactCommand("[01:00:00] fetch https://tok@host/p"),
      "[01:00:00] fetch https://[redacted]@host/p",
    );
  });

  it("redacts keys verify-guard's redactForLog knows and truncates long commands", () => {
    assert.match(redactCommand("echo dk_0123456789abcdef"), /dk_\[redacted\]/);
    const long = redactCommand(`node ${"a".repeat(500)}`);
    assert.equal(long.length, 201);
    assert.ok(long.endsWith("…"));
  });

  it("the formatted tree carries no secret from the ps snapshot", () => {
    const obs = stuckObs();
    const text = formatTree(obs.tree, obs.blocker);
    assert.doesNotMatch(text, /ghp_supersecretvalue|abc123/);
    assert.match(text, /1005 \[1-10:00:02 S\] \/usr\/bin\/xcrun git {2}<- probable blocker/);
    assert.match(text, /^ {6}1004 /m, "descendants are indented by depth");
  });
});

describe("decide", () => {
  it("does nothing without a lock, with a dead pid, or before the tick is stuck", () => {
    for (const obs of [noLock, deadPid, youngTick]) {
      const s = emptyWatchdogState();
      assert.deepEqual(decide(s, obs, { now: T0 }), []);
      assert.equal(s.incident, null);
    }
  });

  it("honours stuckMin", () => {
    const s = emptyWatchdogState();
    assert.deepEqual(kinds(decide(s, youngTick, { now: T0, stuckMin: 5 })), [
      "log-tree",
      "email:stuck",
    ]);
  });

  it("a dialog started during the tick lowers the limit from 120 to 20 min", () => {
    const at = (min, dialogs) => ({
      ...stuckObs({ elapsedSec: min * 60 }),
      dialogs,
      olderDialogs: [{ pid: 2001, name: "CoreServicesUIAgent", elapsedSec: 15 * 86_400 }],
    });
    const fresh = [{ pid: 63449, name: "SecurityAgent", elapsedSec: 19 * 60 }];
    assert.equal(isStuck(at(20, fresh)), false, "the limit itself is not past it");
    assert.equal(isStuck(at(21, fresh)), true);
    assert.equal(isStuck(at(21, [])), false, "an agent older than the tick doesn't count");
    assert.equal(isStuck(at(120, [])), false);
    assert.equal(isStuck(at(121, [])), true, "without a dialog the 2 h limit still applies");
    assert.equal(isStuck(at(31, fresh), { dialogStuckMin: 45 }), false);
    assert.equal(isStuck({ ...at(300, fresh), lock: deadPid.lock }), false);
    const justUp = [{ ...fresh[0], elapsedSec: 5 }];
    assert.equal(isStuck(at(30, justUp)), false, "a prompt that only just appeared doesn't count");
    assert.equal(isStuck(at(121, justUp)), true);

    const s = emptyWatchdogState();
    assert.deepEqual(kinds(tick(s, at(21, fresh), T0)), ["log-tree", "email:stuck"]);
    assert.deepEqual(s.incident.dialogs, ["SecurityAgent"]);
  });

  it("answering the dialog of an early-reported tick is a recovery only once the tick ends", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs({ elapsedSec: 25 * 60 }), T0);
    const answered = { ...stuckObs({ elapsedSec: 35 * 60 }), dialogs: [] };
    assert.deepEqual(tick(s, answered, T1), [], "the same tick still runs");
    assert.equal(s.incident.signature, "1000@1795000000");
    // Past 2 h the tick may be hung on something else: one more email, once.
    const slow = { ...stuckObs({ elapsedSec: 130 * 60 }), dialogs: [] };
    assert.deepEqual(kinds(decide(s, slow, { now: T1 })), ["log-tree", "email:reminder"]);
    assert.deepEqual(kinds(tick(s, slow, T1)), ["log-tree", "email:reminder"], "unsent: retried");
    assert.deepEqual(kinds(tick(s, slow, T1)), ["log-tree"]);
    assert.deepEqual(kinds(tick(s, noLock, T1)), ["email:recovered"]);
  });

  it("alerts once for a stuck tick, then only logs its tree", () => {
    const s = emptyWatchdogState();
    assert.deepEqual(kinds(tick(s, stuckObs(), T0)), ["log-tree", "email:stuck"]);
    assert.equal(s.incident.signature, "1000@1795000000");
    assert.equal(s.incident.stage, "health-check");
    assert.equal(s.incident.lastEmailAt, T0);
    assert.deepEqual(kinds(tick(s, stuckObs({ elapsedSec: 4 * 3600 }), T1)), ["log-tree"]);
    assert.equal(s.incident.since, T0);
  });

  it("re-sends a reminder every 24 h while the same tick stays stuck", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    assert.deepEqual(kinds(tick(s, stuckObs(), T_DAY)), ["log-tree", "email:reminder"]);
    assert.equal(s.incident.lastEmailAt, T_DAY);
    const later = new Date(Date.parse(T_DAY) + 600_000).toISOString();
    assert.deepEqual(kinds(tick(s, stuckObs(), later)), ["log-tree"]);
  });

  it("sends one recovered email once the stuck pid is gone", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    const actions = tick(s, noLock, T1);
    assert.deepEqual(kinds(actions), ["email:recovered"]);
    assert.equal(actions[0].incident.pid, 1000);
    assert.equal(s.incident, null);
    assert.deepEqual(s.pendingRecoveries, []);
    assert.deepEqual(tick(s, noLock, T1), [], "recovered is sent once");
  });

  it("treats a reused pid (new lock start) as a new tick", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    const actions = tick(s, stuckObs({ lockStart: 1795999999 }), T1);
    assert.deepEqual(kinds(actions), ["email:recovered", "log-tree", "email:stuck"]);
    assert.equal(s.incident.signature, "1000@1795999999");
  });

  it("stays quiet when a tick that was never reported ends", () => {
    const s = emptyWatchdogState();
    decide(s, stuckObs(), { now: T0 }); // the email failed: nothing recorded
    assert.deepEqual(decide(s, noLock, { now: T1 }), []);
    assert.equal(s.incident, null);
  });

  it("retries a failed alert email on the next run", () => {
    const s = emptyWatchdogState();
    decide(s, stuckObs(), { now: T0 });
    assert.equal(s.incident.lastEmailAt, null);
    assert.deepEqual(kinds(decide(s, stuckObs(), { now: T1 })), ["log-tree", "email:stuck"]);
  });

  it("changes nothing when ps couldn't say whether the pid is alive", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    const before = JSON.stringify(s);
    const unknown = quiet({ present: true, pid: 1000, alive: false, unknown: true });
    assert.deepEqual(decide(s, unknown, { now: T1 }), [], "no false recovered email");
    assert.equal(JSON.stringify(s), before);
  });

  it("retries a failed recovered email on the next run", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    decide(s, noLock, { now: T1 }); // recovered send failed
    assert.equal(s.pendingRecoveries[0].pid, 1000);
    assert.deepEqual(kinds(tick(s, noLock, T1)), ["email:recovered"]);
    assert.deepEqual(s.pendingRecoveries, []);
  });

  it("keeps an unsent recovery when a later stuck tick ends too", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0); // tick A alerted
    const b = stuckObs({ pid: 1001, lockStart: 1795999999 });
    // A ended and B is stuck: A's recovered email fails, B's stuck email goes out.
    for (const a of decide(s, b, { now: T1 })) {
      if (a.kind !== "recovered") recordSuccess(s, a, { now: T1 });
    }
    // B ends while A's recovery is still owed: both are kept, one sent per run.
    const first = tick(s, noLock, T_DAY);
    assert.deepEqual(kinds(first), ["email:recovered"]);
    assert.equal(first[0].incident.pid, 1000);
    const second = tick(s, noLock, T_DAY);
    assert.deepEqual(kinds(second), ["email:recovered"]);
    assert.equal(second[0].incident.pid, 1001);
    assert.deepEqual(tick(s, noLock, T_DAY), []);
  });

  it("raising stuckMin while a reported tick still runs is not a recovery", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0); // reported at 3 h with the default 120 min
    // The operator raises the threshold to 4 h; the same tick holds the lock,
    // with no dialog up (one would keep it past the shorter limit, ADR-0129).
    const noDialog = { ...stuckObs(), dialogs: [] };
    assert.deepEqual(decide(s, noDialog, { now: T1, stuckMin: 240 }), []);
    assert.equal(s.incident.signature, "1000@1795000000");
    assert.deepEqual(s.pendingRecoveries, []);
    // Past 4 h it is still the same incident: no second stuck alert.
    assert.deepEqual(kinds(tick(s, stuckObs({ elapsedSec: 5 * 3600 }), T1)), ["log-tree"]);
  });
});

describe("email content", () => {
  it("says how long, the stage, the tree, the dialog, the log tail and the hint", () => {
    const { subject, body } = emailContent("stuck", stuckObs(), { now: T0 });
    assert.equal(subject, "[drafto factory] tick stuck: health-check");
    assert.match(body, /held the loop's lock for 3h 0m \(pid 1000\)/);
    assert.match(body, /Stage: health-check \(entered 1h 0m ago\)/);
    assert.match(body, /Probable blocker: 1005 \/usr\/bin\/xcrun git/);
    assert.match(
      body,
      /dialog process present: yes, started during the tick: tccd helper: tccprompthelper \(pid 301, up 10m\), UserNotificationCenter \(pid 400, up 5h 0m\) \(not counted, running since before the tick: CoreServicesUIAgent \(pid 2001, up 15d 20h 0m\)\)/,
    );
    assert.match(body, /self-update: synced to origin\/main @ abc1234/);
    assert.ok(body.includes(HINT));
    assert.match(HINT, /never kills it/);
    assert.doesNotMatch(body, /ghp_supersecretvalue|abc123 user/);
  });

  it("names the blocker when there is no stage, and marks reminders", () => {
    const { subject } = emailContent("reminder", stuckObs({ stage: null }), { now: T0 });
    assert.equal(subject, "[drafto factory] tick STILL stuck: xcrun");
    const { body } = emailContent("stuck", stuckObs({ stage: null }), { now: T0 });
    assert.match(body, /Stage: unknown/);
  });

  it("a recovered email names the tick that was stuck", () => {
    const { subject, body } = emailContent("recovered", noLock, {
      incident: { pid: 1000, stage: "release", since: T0 },
    });
    assert.equal(subject, "[drafto factory] tick recovered");
    assert.match(body, /pid 1000, stage release, first reported 2026-11-27T03:10:00.000Z/);
  });
});

describe("side effects", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tick-watchdog-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes its state atomically with mode 600", () => {
    const file = join(dir, "nested", "tick-watchdog.json");
    saveState({ ...emptyWatchdogState(), incident: { pid: 1 } }, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).incident.pid, 1);
  });

  it("falls back to the second file when the state file can't be written, and loads the newer", () => {
    // A regular file where the state's directory should be: mkdir fails (ENOTDIR),
    // as a write to a full volume would.
    writeFileSync(join(dir, "blocked"), "");
    const file = join(dir, "blocked", "tick-watchdog.json");
    const fallbackFile = join(dir, "internal", "tick-watchdog-state.json");
    const r = saveState({ ...emptyWatchdogState(), incident: { pid: 7 } }, file, {
      fallbackFile,
      now: T0,
    });
    assert.equal(r.fallback, true);
    assert.equal(statSync(fallbackFile).mode & 0o777, 0o600);
    assert.equal(loadState(file, fallbackFile).incident.pid, 7);
    assert.throws(() => saveState(emptyWatchdogState(), file), /ENOTDIR|EEXIST/);
    assert.throws(
      () => saveState(emptyWatchdogState(), file, { fallbackFile: join(dir, "blocked", "x") }),
      /can't save state/,
    );

    // The primary is newer: it wins, and a good primary write removes the fallback.
    const good = join(dir, "good.json");
    saveState({ ...emptyWatchdogState(), incident: { pid: 8 } }, good, { now: T1 });
    assert.equal(loadState(good, fallbackFile).incident.pid, 8);
    saveState({ ...emptyWatchdogState(), incident: { pid: 9 } }, good, { fallbackFile, now: T1 });
    assert.equal(existsSync(fallbackFile), false);
    assert.equal(loadState(good, fallbackFile).incident.pid, 9);
  });

  it("saves the state after each sent email, before the next send", () => {
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    const obs = stuckObs({ lockStart: 1795999999 });
    const actions = decide(s, obs, { now: T1 });
    assert.deepEqual(kinds(actions), ["email:recovered", "log-tree", "email:stuck"]);
    assert.ok(actions.filter((a) => a.type === "email").length <= MAX_EMAILS_PER_RUN);
    const events = [];
    const spawn = (cmd, args) => {
      events.push(`send ${args[args.indexOf("--subject") + 1]}`);
      return { status: 0, stdout: "" };
    };
    const persist = () =>
      events.push(
        `save recovered=${s.pendingRecoveries.length === 0} stuck=${Boolean(s.incident.lastEmailAt)}`,
      );
    performActions(actions, {
      state: s,
      obs,
      to: "op@example.com",
      zohoCli: "/z.mjs",
      logFile: join(dir, "w.log"),
      now: T1,
      spawn,
      persist,
    });
    assert.deepEqual(events, [
      "send [drafto factory] tick recovered",
      "save recovered=true stuck=false",
      "send [drafto factory] tick stuck: health-check",
      "save recovered=true stuck=true",
    ]);
  });

  it("a failed save after a sent email is reported, not thrown", () => {
    const s = emptyWatchdogState();
    const obs = stuckObs();
    const results = performActions(decide(s, obs, { now: T0 }), {
      state: s,
      obs,
      to: "op@example.com",
      zohoCli: "/z.mjs",
      logFile: join(dir, "w.log"),
      now: T0,
      spawn: () => ({ status: 0, stdout: "" }),
      persist: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    const email = results.find((r) => r.type === "email");
    assert.equal(email.ok, true);
    assert.match(email.saveError, /ENOSPC/);
  });

  it("logs the tree before emailing, and records only a sent email", () => {
    const s = emptyWatchdogState();
    const obs = stuckObs();
    const actions = decide(s, obs, { now: T0 });
    const logFile = join(dir, "tick-watchdog.log");
    const spawned = [];
    const spawn = (cmd, args, opts) => {
      spawned.push([cmd, ...args].join(" "));
      assert.equal(opts.killSignal, "SIGKILL");
      return { status: 1, stdout: "", stderr: "zoho down" };
    };
    const results = performActions(actions, {
      state: s,
      obs,
      to: "op@example.com",
      zohoCli: "/z.mjs",
      logFile,
      now: T0,
      spawn,
    });
    assert.deepEqual(
      results.map((r) => [r.type, r.ok]),
      [
        ["log-tree", true],
        ["email", false],
      ],
    );
    assert.equal(s.incident.lastEmailAt, null, "the failed send is not recorded");
    const log = readFileSync(logFile, "utf8");
    assert.match(
      log,
      /^\[2026-11-27T03:10:00.000Z\] stuck tick pid 1000 for 3h 0m; stage health-check/,
    );
    assert.match(log, /<- probable blocker/);
    assert.equal(statSync(logFile).mode & 0o777, 0o600);
    assert.ok(spawned.every((c) => !/\bkill\b/.test(c)));
  });

  it("tails only timestamped lines from the launchd log", () => {
    const f = join(dir, "stdout.log");
    writeFileSync(
      f,
      [
        "[2026-11-27 01:00:00] a",
        "Thu Nov 27 01:00:01 CET 2026 build volume not mounted, skipping",
        "[01:00:02] b",
        "noise",
        "[2026-11-27 01:00:03] c GH_TOKEN=secret",
        "[2026-11-27 01:00:04] d",
        "[2026-11-27 01:00:05] e",
        "[2026-11-27 01:06:01] f",
        "",
      ].join("\n"),
    );
    assert.deepEqual(tailTimestamped(f), [
      "[01:00:02] b",
      "[2026-11-27 01:00:03] c [redacted]",
      "[2026-11-27 01:00:04] d",
      "[2026-11-27 01:00:05] e",
      "[2026-11-27 01:06:01] f",
    ]);
    assert.deepEqual(tailTimestamped(join(dir, "missing.log")), []);
  });

  it("reads the lock with ps alone: a pid ps doesn't list is dead", () => {
    const lock = join(dir, "lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1000\n");
    writeFileSync(join(lock, "stage"), "release 1795866701\n");
    const calls = [];
    const alive = observeLock(lock, {
      spawn: (cmd, args) => {
        calls.push([cmd, ...args].join(" "));
        return { status: 0, stdout: "  1-10:00:05\n" };
      },
    });
    assert.deepEqual(calls, ["ps -o etime= -p 1000"]);
    assert.equal(alive.alive, true);
    assert.equal(alive.elapsedSec, 122_405);
    assert.equal(alive.stage.name, "release");
    assert.ok(alive.lockStart > 0);
    const dead = observeLock(lock, { spawn: () => ({ status: 1, stdout: "" }) });
    assert.equal(dead.alive, false);
    assert.equal(dead.unknown, false);
    const hung = observeLock(lock, {
      spawn: () => ({
        error: Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT" }),
      }),
    });
    assert.equal(hung.unknown, true);
    assert.deepEqual(observeLock(join(dir, "none")), { present: false, pid: null, alive: false });
  });

  it("a pid file that exists but can't be read is unknown, not a dead tick", () => {
    const fs = {
      readFileSync: () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
      statSync: () => ({ isDirectory: () => true, mtimeMs: 0 }),
    };
    const lock = observeLock("/x/lock", { fs, spawn: () => assert.fail("no ps without a pid") });
    assert.equal(lock.unknown, true);
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    assert.deepEqual(decide(s, quiet(lock), { now: T1 }), [], "no false recovered email");
    assert.equal(s.incident.signature, "1000@1795000000");
  });

  it("a reused pid in a stale lock still counts: the loop's kill -0 treats it as the holder", () => {
    const fs = {
      readFileSync: (f) => (f.endsWith("pid") ? "1000\n" : ""),
      statSync: () => ({ isDirectory: () => true, mtimeMs: 1_795_000_000_000 }),
    };
    // The tick died without removing its lock and a new process got its pid an
    // hour ago. Every later loop tick exits on `kill -0 1000`, so the factory is
    // stopped: no "recovered" email while the lock stays.
    const reused = observeLock("/x/lock", {
      fs,
      spawn: () => ({ status: 0, stdout: "01:00:00\n" }),
    });
    assert.equal(reused.alive, true);
    assert.equal(reused.unknown, false);
    assert.equal(signatureOf(reused), "1000@1795000000");
    const s = emptyWatchdogState();
    tick(s, stuckObs(), T0);
    assert.deepEqual(decide(s, quiet(reused), { now: T1 }), [], "no false recovered email");
    assert.equal(s.incident.signature, "1000@1795000000");
  });
});

describe("check() never signals anything", () => {
  it("spawns only ps and zoho-cli, and its source has no kill call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tick-watchdog-check-"));
    try {
      const lock = join(dir, "lock");
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), "1000\n");
      const spawned = [];
      const spawn = (cmd, args) => {
        spawned.push(cmd);
        if (cmd === "ps" && args[0] === "-o") return { status: 0, stdout: "1-10:00:05\n" };
        if (cmd === "ps") return { status: 0, stdout: PS_FIXTURE };
        return { status: 0, stdout: "" };
      };
      const r = await check(
        [
          "--lock-dir",
          lock,
          "--state-file",
          join(dir, "s.json"),
          "--log-file",
          join(dir, "w.log"),
          "--stdout-log",
          join(dir, "none.log"),
          "--zoho-cli",
          "/z.mjs",
        ],
        { spawn, now: T0, env: {} },
      );
      assert.equal(r.stuck, true);
      assert.deepEqual([...new Set(spawned)], ["ps", process.execPath]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const src = readFileSync(cli, "utf8");
    assert.doesNotMatch(src, /process\.kill\(|["']kill["']|\.kill\(/);
  });
});

describe("check() keeps what it sent", () => {
  let dir;
  let lock;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tick-watchdog-persist-"));
    lock = join(dir, "lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1000\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const argv = (stateFile, extra = []) => [
    "--lock-dir",
    lock,
    "--state-file",
    stateFile,
    "--log-file",
    join(dir, "w.log"),
    "--stdout-log",
    join(dir, "none.log"),
    "--zoho-cli",
    "/z.mjs",
    ...extra,
  ];
  // A ps that says the tick is stuck, and a zoho-cli that records each subject
  // (or, from the nth send on, stands in for the wrapper's kill by throwing).
  function spawner(sent, { dieOnSend = Infinity } = {}) {
    return (cmd, args) => {
      if (cmd === "ps" && args[0] === "-o") return { status: 0, stdout: "1-10:00:05\n" };
      if (cmd === "ps") return { status: 0, stdout: PS_FIXTURE };
      if (sent.length + 1 >= dieOnSend) throw new Error("killed");
      sent.push(args[args.indexOf("--subject") + 1]);
      return { status: 0, stdout: "" };
    };
  }

  it("a run killed after its first email doesn't send that email again", async () => {
    const stateFile = join(dir, "s.json");
    const sent = [];
    // Run 1: alerts for the stuck tick.
    await check(argv(stateFile), { spawn: spawner(sent), now: T0, env: {} });
    // The tick ends and a new one (same pid, new lock start) gets stuck: run 2
    // owes a recovered and a stuck email, and is killed during the second send.
    writeFileSync(join(lock, "pid"), "1000\n");
    const later = new Date(Date.parse(T0) + 3600_000);
    utimesSync(join(lock, "pid"), later, later);
    await assert.rejects(
      check(argv(stateFile), { spawn: spawner(sent, { dieOnSend: 3 }), now: T1, env: {} }),
      /killed/,
    );
    assert.deepEqual(sent, [
      "[drafto factory] tick stuck: xcrun",
      "[drafto factory] tick recovered",
    ]);
    // Run 3: only the stuck email is still owed.
    await check(argv(stateFile), { spawn: spawner(sent), now: T1, env: {} });
    assert.deepEqual(sent.slice(2), ["[drafto factory] tick stuck: xcrun"]);
    await check(argv(stateFile), { spawn: spawner(sent), now: T1, env: {} });
    assert.equal(sent.length, 3, "nothing is sent twice");
  });

  it("a state file that can't be written falls back, and the alert isn't repeated", async () => {
    writeFileSync(join(dir, "full-volume"), "");
    const stateFile = join(dir, "full-volume", "tick-watchdog.json");
    const fallback = join(dir, "internal", "tick-watchdog-state.json");
    const sent = [];
    const r = await check(argv(stateFile, ["--fallback-state-file", fallback]), {
      spawn: spawner(sent),
      now: T0,
      env: {},
    });
    assert.equal(r.savedTo, fallback);
    assert.match(r.saveError, /ENOTDIR|EEXIST/);
    await check(argv(stateFile, ["--fallback-state-file", fallback]), {
      spawn: spawner(sent),
      now: T1,
      env: {},
    });
    assert.deepEqual(sent, ["[drafto factory] tick stuck: xcrun"], "one email, not one per run");
  });

  it("no stuck alert when the holder is gone from the ps -ax snapshot", async () => {
    const sent = [];
    const spawn = (cmd, args) => {
      if (cmd === "ps" && args[0] === "-o") return { status: 0, stdout: "1-10:00:05\n" };
      if (cmd === "ps") return { status: 0, stdout: PS_FIXTURE.replace(/^ 1000 .*\n/m, "") };
      sent.push(args[args.indexOf("--subject") + 1]);
      return { status: 0, stdout: "" };
    };
    const r = await check(argv(join(dir, "s.json")), { spawn, now: T0, env: {} });
    assert.equal(r.stuck, false);
    assert.deepEqual(sent, []);
    assert.deepEqual(r.actions, []);
  });

  it("rejects a value-taking flag with no value instead of running for real", async () => {
    const sent = [];
    for (const bad of [["--stdout-log", "--dry-run"], ["--stdout-log"]]) {
      await assert.rejects(
        check(["--lock-dir", lock, "--state-file", join(dir, "s.json"), ...bad], {
          spawn: spawner(sent),
          now: T0,
          env: {},
        }),
        /--stdout-log needs a value/,
      );
    }
    assert.deepEqual(sent, []);
    assert.equal(existsSync(join(dir, "s.json")), false);
  });

  it("rejects a fallback state file that is the state file itself", async () => {
    const sent = [];
    const stateFile = join(dir, "s.json");
    await assert.rejects(
      check(argv(stateFile, ["--fallback-state-file", join(dir, ".", "s.json")]), {
        spawn: spawner(sent),
        now: T0,
        env: {},
      }),
      /must not be the state file itself/,
    );
    assert.deepEqual(sent, []);
    // saveState never deletes the file it just wrote through an alias of it.
    const alias = join(dir, "alias.json");
    writeFileSync(stateFile, "{}");
    symlinkSync(stateFile, alias);
    saveState({ ...emptyWatchdogState(), incident: { pid: 3 } }, stateFile, {
      fallbackFile: alias,
    });
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).incident.pid, 3);
  });

  it("orders the two state copies by revision when a run saved to both", () => {
    // The pre-send save reached the primary; the volume then went read-only and
    // the post-send save, with the same savedAt, went to the fallback.
    const primary = join(dir, "primary.json");
    const fallback = join(dir, "fallback.json");
    const s = loadState(primary, fallback);
    s.incident = { signature: "1000@1", lastEmailAt: null };
    saveState(s, primary, { now: T0 });
    s.incident.lastEmailAt = T0;
    saveState(s, fallback, { now: T0 });
    assert.equal(loadState(primary, fallback).incident.lastEmailAt, T0);
  });

  it("the wrapper's timeout on node is above the check's own worst case", () => {
    const wrapper = readFileSync(wrapperPath, "utf8");
    const m = wrapper.match(/TIMEOUT_SEC="\$\{FACTORY_WATCHDOG_TIMEOUT_SEC:-(\d+)\}"/);
    assert.ok(m, "the wrapper has a default timeout");
    assert.equal(WORST_CASE_RUN_MS, 160_000);
    assert.ok(Number(m[1]) * 1000 >= WORST_CASE_RUN_MS + 60_000, `${m[1]} s leaves a margin`);
  });
});

describe("tick-watchdog CLI end to end (PATH-stubbed ps / zoho)", () => {
  let dir;
  let bin;
  let calls;
  let lock;
  let stateFile;
  let logFile;
  let stdoutLog;
  let zoho;
  let etimeFile;

  function run(extra = []) {
    return spawnSync(
      process.execPath,
      [
        cli,
        "check",
        "--lock-dir",
        lock,
        "--state-file",
        stateFile,
        "--log-file",
        logFile,
        "--stdout-log",
        stdoutLog,
        "--zoho-cli",
        zoho,
        "--to",
        "op@example.com",
        ...extra,
      ],
      { encoding: "utf8", env: hermeticEnv({ PATH: `${bin}:${process.env.PATH}` }) },
    );
  }

  function logged() {
    return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tick-watchdog-cli-"));
    bin = join(dir, "bin");
    mkdirSync(bin);
    calls = join(dir, "calls.log");
    lock = join(dir, "drafto-factory-agent.lock");
    stateFile = join(dir, "logs", "factory", "tick-watchdog.json");
    logFile = join(dir, "logs", "factory", "tick-watchdog.log");
    stdoutLog = join(dir, "launchd-factory-stdout.log");
    etimeFile = join(dir, "etime");
    zoho = join(dir, "zoho-stub.mjs");
    writeFileSync(
      zoho,
      `import { appendFileSync, readFileSync } from "node:fs";\n` +
        `const a = process.argv.slice(2);\n` +
        `const subject = a[a.indexOf("--subject") + 1];\n` +
        `const body = readFileSync(a[a.indexOf("--body-file") + 1], "utf8");\n` +
        `appendFileSync(${JSON.stringify(calls)}, "zoho " + a[0] + " " + JSON.stringify({ subject, body }) + "\\n");\n`,
    );
    const fixture = join(dir, "ps-fixture.txt");
    writeFileSync(fixture, PS_FIXTURE + "\n");
    const ps = join(bin, "ps");
    writeFileSync(
      ps,
      `#!/bin/bash\n` +
        `echo "ps $*" >> ${JSON.stringify(calls)}\n` +
        `if [[ "$1" == "-o" ]]; then\n` +
        `  [[ -s ${JSON.stringify(etimeFile)} ]] || exit 1\n` +
        `  cat ${JSON.stringify(etimeFile)}; exit 0\n` +
        `fi\n` +
        `cat ${JSON.stringify(fixture)}\n`,
    );
    chmodSync(ps, 0o755);
    // A kill on PATH would show up in calls.log if anything shelled out to it.
    const kill = join(bin, "kill");
    writeFileSync(kill, `#!/bin/bash\necho "kill $*" >> ${JSON.stringify(calls)}\n`);
    chmodSync(kill, 0o755);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1000\n");
    writeFileSync(join(lock, "stage"), `health-check ${Math.floor(Date.now() / 1000) - 7200}\n`);
    writeFileSync(
      stdoutLog,
      "[2026-11-27 01:06:01] self-update: synced to origin/main @ abc1234\n",
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("young tick: exit 0, no email, no tree logged", () => {
    writeFileSync(etimeFile, "10:00\n");
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).stuck, false);
    assert.equal(logged().filter((l) => l.startsWith("zoho")).length, 0);
    assert.equal(existsSync(logFile), false);
  });

  it("stuck tick: emails once, logs every tree, then recovers once; never kills", () => {
    writeFileSync(etimeFile, "1-10:00:05\n");
    let r = run();
    assert.equal(r.status, 3, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.stuck, true);
    assert.equal(out.lock.stage, "health-check");
    assert.equal(out.blocker.pid, 1005);
    assert.deepEqual(out.dialogs, ["tccd helper: tccprompthelper", "UserNotificationCenter"]);
    assert.deepEqual(out.olderDialogs, ["CoreServicesUIAgent"]);
    let mails = logged().filter((l) => l.startsWith("zoho send"));
    assert.equal(mails.length, 1);
    const mail = JSON.parse(mails[0].slice("zoho send ".length));
    assert.equal(mail.subject, "[drafto factory] tick stuck: health-check");
    assert.match(mail.body, /1d 10h 0m/);
    assert.match(mail.body, /self-update: synced/);
    assert.doesNotMatch(mail.body, /ghp_supersecretvalue/);
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);

    r = run();
    assert.equal(r.status, 3);
    mails = logged().filter((l) => l.startsWith("zoho send"));
    assert.equal(mails.length, 1, "same stuck tick is not re-alerted");
    const treeEntries = readFileSync(logFile, "utf8").match(/stuck tick pid 1000/g);
    assert.equal(treeEntries.length, 2, "every captured tree is appended");

    // The operator answers the dialog; the tick ends and drops its lock.
    rmSync(lock, { recursive: true, force: true });
    r = run();
    assert.equal(r.status, 0, r.stderr);
    mails = logged().filter((l) => l.startsWith("zoho send"));
    assert.equal(mails.length, 2);
    assert.equal(
      JSON.parse(mails[1].slice("zoho send ".length)).subject,
      "[drafto factory] tick recovered",
    );
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.incident, null);
    assert.deepEqual(state.pendingRecoveries, []);

    assert.ok(
      logged().every((l) => !l.startsWith("kill")),
      "nothing shelled out to kill",
    );
  });

  // The 2026-12-25 hang: Xcode's first-launch prompt, 25 min into the tick.
  const EARLY_ROWS = [
    "  PID  PPID  PGID     ELAPSED STAT COMMAND",
    " 1000     1  1000       25:00 S    /bin/bash /x/scripts/factory-agent-loop.sh",
    " 1001  1000  1000       24:40 S    node /x/scripts/lib/device-lane.mjs housekeeping",
    " 2001     1  2001    04:00:00 S    /System/Library/CoreServices/CoreServicesUIAgent.app/Contents/MacOS/CoreServicesUIAgent",
  ];
  const SECURITY_AGENT =
    " 3000     1  3000       24:39 S    /System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent";

  it("a 25 min tick with a dialog that started during it emails; without one it doesn't", () => {
    const fixture = join(dir, "ps-fixture.txt");
    writeFileSync(etimeFile, "25:00\n");
    writeFileSync(fixture, EARLY_ROWS.join("\n") + "\n");
    let r = run();
    assert.equal(r.status, 0, r.stderr);
    let out = JSON.parse(r.stdout);
    assert.equal(out.stuck, false);
    assert.equal(out.blocker, null);
    assert.deepEqual(out.olderDialogs, ["CoreServicesUIAgent"]);
    assert.equal(existsSync(logFile), false);
    assert.equal(logged().filter((l) => l.startsWith("zoho")).length, 0);

    writeFileSync(fixture, [...EARLY_ROWS, SECURITY_AGENT].join("\n") + "\n");
    r = run();
    assert.equal(r.status, 3, r.stderr);
    out = JSON.parse(r.stdout);
    assert.equal(out.blocker.pid, 1001);
    assert.deepEqual(out.dialogs, ["SecurityAgent"]);
    const mails = logged().filter((l) => l.startsWith("zoho send"));
    assert.equal(mails.length, 1);
    assert.match(mails[0], /started during the tick: SecurityAgent \(pid 3000, up 24m\)/);
  });

  it("a failed email is retried on the next run", () => {
    writeFileSync(etimeFile, "1-10:00:05\n");
    const realZoho = readFileSync(zoho, "utf8");
    writeFileSync(zoho, realZoho + "process.exit(1);\n");
    run();
    let state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(state.incident.lastEmailAt, null);
    writeFileSync(zoho, realZoho);
    run();
    state = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.ok(state.incident.lastEmailAt);
    assert.equal(logged().filter((l) => l.startsWith("zoho send")).length, 2);
  });

  it("--dry-run reports the planned actions without writing, logging or emailing", () => {
    writeFileSync(etimeFile, "1-10:00:05\n");
    const r = run(["--dry-run"]);
    assert.equal(r.status, 3, r.stderr);
    assert.deepEqual(
      JSON.parse(r.stdout).actions.map((a) => a.type),
      ["log-tree", "email"],
    );
    assert.equal(existsSync(stateFile), false);
    assert.equal(existsSync(logFile), false);
    assert.equal(logged().filter((l) => l.startsWith("zoho")).length, 0);
  });

  it("honours FACTORY_WATCHDOG_STUCK_MIN and --stuck-min", () => {
    writeFileSync(etimeFile, "10:00\n");
    let r = spawnSync(
      process.execPath,
      [cli, "check", "--lock-dir", lock, "--state-file", stateFile, "--dry-run"],
      {
        encoding: "utf8",
        env: hermeticEnv({ PATH: `${bin}:${process.env.PATH}`, FACTORY_WATCHDOG_STUCK_MIN: "5" }),
      },
    );
    assert.equal(r.status, 3, r.stderr);
    r = run(["--stuck-min", "5", "--dry-run"]);
    assert.equal(r.status, 3, r.stderr);
    r = run(["--stuck-min", "nope"]);
    assert.equal(r.status, 1);
  });

  it("honours FACTORY_WATCHDOG_DIALOG_STUCK_MIN and --dialog-stuck-min", () => {
    // PS_FIXTURE has dialog processes that started during the tick.
    writeFileSync(etimeFile, "10:00\n");
    assert.equal(run(["--dry-run"]).status, 0);
    let r = spawnSync(
      process.execPath,
      [cli, "check", "--lock-dir", lock, "--state-file", stateFile, "--dry-run"],
      {
        encoding: "utf8",
        env: hermeticEnv({
          PATH: `${bin}:${process.env.PATH}`,
          FACTORY_WATCHDOG_DIALOG_STUCK_MIN: "5",
        }),
      },
    );
    assert.equal(r.status, 3, r.stderr);
    r = run(["--dialog-stuck-min", "5", "--dry-run"]);
    assert.equal(r.status, 3, r.stderr);
    r = run(["--dialog-stuck-min", "0"]);
    assert.equal(r.status, 1);
  });
});

describe("factory-watchdog.sh", () => {
  const wrapper = readFileSync(wrapperPath, "utf8");
  const code = wrapper
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

  it("passes bash -n", () => {
    const r = spawnSync("bash", ["-n", wrapperPath], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("never kills anything but its own children (the node check, an alert's send)", () => {
    const kills = code.split("\n").filter((l) => /\bkill\b/.test(l));
    assert.ok(kills.length >= 1, "the timeout kill exists");
    for (const line of kills) {
      assert.match(
        line,
        /kill -(?:0|KILL) "\$(?:NODE_PID|SEND_PID|LOG_PID)"/,
        `unexpected kill: ${line.trim()}`,
      );
    }
    assert.doesNotMatch(code, /\bpkill\b|\bkillall\b/);
    assert.match(code, /&\nNODE_PID=\$!/, "NODE_PID is the node check it just started");
    assert.match(code, /&\n {2}SEND_PID=\$!/, "SEND_PID is the zoho-cli send it just started");
    assert.match(code, /_pid_alive\(\) \{ ps -p "\$1"/, "foreign pids are probed with ps");
  });

  it("takes its own lock, not the loop's", () => {
    assert.match(code, /\/tmp\/drafto-factory-watchdog\.lock/);
    assert.doesNotMatch(code, /drafto-factory-agent\.lock/);
    assert.match(code, /set -euo pipefail/);
  });

  describe("runs", () => {
    let dir;
    let bin;
    function run(nodeScript, extra = {}) {
      writeFileSync(join(bin, "node"), `#!/bin/bash\n${nodeScript}\n`);
      chmodSync(join(bin, "node"), 0o755);
      return spawnSync("/bin/bash", [wrapperPath], {
        encoding: "utf8",
        timeout: 30_000,
        env: hermeticEnv({
          PATH: `${bin}:${process.env.PATH}`,
          // A temp HOME: the wrapper sources ~/drafto-secrets/support-env.sh when present.
          HOME: dir,
          FACTORY_WATCHDOG_SELF_LOCK: join(dir, "self.lock"),
          FACTORY_WATCHDOG_LOG: join(dir, "logs", "tick-watchdog.log"),
          FACTORY_WATCHDOG_STATE: join(dir, "logs", "tick-watchdog.json"),
          FACTORY_WATCHDOG_STDOUT_LOG: join(dir, "stdout.log"),
          ...extra,
        }),
      });
    }
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "factory-watchdog-sh-"));
      bin = join(dir, "bin");
      mkdirSync(bin);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("runs the check with its own state, log and stdout-log paths", () => {
      const argsFile = join(dir, "args");
      const r = run(`echo "$@" > ${JSON.stringify(argsFile)}; exit 3`);
      assert.equal(r.status, 0, r.stderr);
      const args = readFileSync(argsFile, "utf8");
      assert.match(args, /lib\/tick-watchdog\.mjs check/);
      assert.ok(args.includes(`--state-file ${join(dir, "logs", "tick-watchdog.json")}`));
      // The fallback sits beside the launchd stdout log, on the internal disk.
      assert.ok(args.includes(`--fallback-state-file ${join(dir, "tick-watchdog-state.json")}`));
      assert.ok(args.includes(`--log-file ${join(dir, "logs", "tick-watchdog.log")}`));
      assert.ok(args.includes(`--stdout-log ${join(dir, "stdout.log")}`));
      assert.match(r.stderr, /a factory tick is stuck/);
      assert.equal(existsSync(join(dir, "self.lock")), false, "the lock is released");
    });

    it("kills its own hung node child after the timeout and logs a bash-only line", () => {
      const r = run("exec sleep 30", { FACTORY_WATCHDOG_TIMEOUT_SEC: "1" });
      assert.equal(r.status, 0, r.stderr);
      const log = readFileSync(join(dir, "logs", "tick-watchdog.log"), "utf8");
      assert.match(log, /node check did not finish in 1s and was killed/);
    });

    it("exits at once while another watchdog run holds its lock", () => {
      mkdirSync(join(dir, "self.lock"));
      writeFileSync(join(dir, "self.lock", "pid"), `${process.pid}\n`);
      const marker = join(dir, "ran");
      const r = run(`touch ${JSON.stringify(marker)}`);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(marker), false);
    });

    it("reaps a stale lock left by a dead run", () => {
      mkdirSync(join(dir, "self.lock"));
      writeFileSync(join(dir, "self.lock", "pid"), "999999\n");
      const marker = join(dir, "ran");
      const r = run(`touch ${JSON.stringify(marker)}`);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(existsSync(marker), true);
    });

    it("FACTORY_WATCHDOG=0 is a no-op", () => {
      const marker = join(dir, "ran");
      const r = run(`touch ${JSON.stringify(marker)}`, { FACTORY_WATCHDOG: "0" });
      assert.equal(r.status, 0);
      assert.equal(existsSync(marker), false);
    });

    it("runs the check from FACTORY_WATCHDOG_FACTORY_ROOT and keeps its logs there", () => {
      const argsFile = join(dir, "args");
      const root = join(dir, "factory");
      const r = run(`echo "$@" > ${JSON.stringify(argsFile)}; exit 0`, {
        FACTORY_WATCHDOG_FACTORY_ROOT: root,
        FACTORY_WATCHDOG_LOG: "",
        FACTORY_WATCHDOG_STATE: "",
      });
      assert.equal(r.status, 0, r.stderr);
      const args = readFileSync(argsFile, "utf8");
      assert.ok(args.startsWith(`${root}/scripts/lib/tick-watchdog.mjs check`), args);
      assert.ok(args.includes(`--state-file ${root}/logs/factory/tick-watchdog.json`), args);
      assert.ok(args.includes(`--log-file ${root}/logs/factory/tick-watchdog.log`), args);
    });

    // ADR-0115: node blocked by a macOS prompt can't email, so the wrapper does,
    // through a zoho-cli on the internal disk.
    describe("frozen-volume alert", () => {
      // The node stub: a zoho-cli send is recorded (and exits SEND_RC); the
      // check hangs while <dir>/frozen exists, else exits 0.
      function stub() {
        const sends = JSON.stringify(join(dir, "sends"));
        const frozen = JSON.stringify(join(dir, "frozen"));
        return [
          'if [[ "$1" == *zoho-cli.mjs ]]; then',
          // node <zoho-cli> send --to <to> --subject <s> --body-file <f>
          `  { echo "SUBJECT: $6"; echo "TO: $4"; cat "$8"; echo "---"; } >> ${sends}`,
          '  echo "cwd=$PWD" >> ' + sends,
          `  exit "\${SEND_RC:-0}"`,
          "fi",
          `if [[ -e ${frozen} ]]; then exec sleep 30; fi`,
          "exit 0",
        ].join("\n");
      }
      const opts = () => ({
        FACTORY_WATCHDOG_TIMEOUT_SEC: "1",
        FACTORY_WATCHDOG_ZOHO_CLI: join(dir, "lib", "zoho-cli.mjs"),
        SUPPORT_ADMIN_EMAIL: "ops@example.test",
      });
      const sends = () =>
        existsSync(join(dir, "sends")) ? readFileSync(join(dir, "sends"), "utf8") : "";
      const subjects = () => sends().match(/^SUBJECT: .*$/gm) ?? [];
      const pendings = () =>
        readdirSync(dir).filter((f) =>
          f.startsWith("tick-watchdog-node-timeouts.recovered-pending."),
        );
      const freezeAndAlert = () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        run(stub(), opts());
        rmSync(join(dir, "frozen"));
      };

      it("emails once from the second timeout in a row, then once on recovery", () => {
        writeFileSync(join(dir, "frozen"), "");
        assert.equal(run(stub(), opts()).status, 0);
        assert.deepEqual(subjects(), [], "no email after a single timeout");
        assert.equal(
          readFileSync(join(dir, "tick-watchdog-node-timeouts"), "utf8").split("\n")[0],
          "1",
        );

        const r2 = run(stub(), opts());
        assert.equal(r2.status, 0, r2.stderr);
        assert.equal(subjects().length, 1);
        assert.match(subjects()[0], /Drafto factory frozen: a macOS prompt is waiting/);
        assert.match(sends(), /removable volume/);
        assert.match(sends(), /click Allow/);
        assert.match(sends(), new RegExp(`cwd=${dir}`), "sent from $HOME, not the factory volume");
        assert.match(r2.stderr, /emailed the frozen-volume alert after 2 node timeouts/);

        assert.equal(run(stub(), opts()).status, 0);
        assert.equal(subjects().length, 1, "one alert per incident");

        rmSync(join(dir, "frozen"));
        assert.equal(run(stub(), opts()).status, 0);
        assert.equal(subjects().length, 2);
        assert.match(subjects()[1], /Drafto factory recovered/);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts")), false);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts.alerted")), false);

        assert.equal(run(stub(), opts()).status, 0);
        assert.equal(subjects().length, 2, "nothing more once recovered");
      });

      it("retries an alert that could not be sent", () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        const r = run(stub(), { ...opts(), SEND_RC: "1" });
        assert.match(r.stderr, /could not be sent; retrying next run/);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts.alerted")), false);
        run(stub(), opts());
        assert.equal(subjects().length, 2, "the failed send and its retry");
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts.alerted")), true);
      });

      it("a failed recovered email never holds back the next freeze's alert", () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        run(stub(), opts());
        assert.equal(subjects().length, 1, "freeze 1 alerted");
        rmSync(join(dir, "frozen"));
        const r = run(stub(), { ...opts(), SEND_RC: "1" });
        assert.match(r.stderr, /recovered email could not be sent; retrying next run/);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts.alerted")), false);
        assert.equal(pendings().length, 1);

        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        run(stub(), opts());
        const frozen = subjects().filter((x) => /Drafto factory frozen/.test(x));
        assert.equal(frozen.length, 2, "freeze 2 is alerted too");

        rmSync(join(dir, "frozen"));
        run(stub(), opts());
        assert.equal(pendings().length, 0);
        assert.match(subjects().at(-1), /recovered/);
      });

      it("a log on the frozen volume can't hold the run (or its lock)", () => {
        // A FIFO with no reader blocks a writer the way a frozen volume does.
        const fifo = join(dir, "frozen-log");
        assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
        writeFileSync(join(dir, "frozen"), "");
        const started = Date.now();
        const r = run(stub(), { ...opts(), FACTORY_WATCHDOG_LOG: fifo });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(Date.now() - started < 20_000, "the run ended despite the blocked log write");
        assert.equal(existsSync(join(dir, "self.lock")), false, "the lock is released");
        assert.equal(
          readFileSync(join(dir, "tick-watchdog-node-timeouts"), "utf8").split("\n")[0],
          "1",
        );
        // Release the orphaned writer: it gets the line it was trying to write.
        const drained = spawnSync("cat", [fifo], { encoding: "utf8", timeout: 5_000 });
        assert.match(drained.stdout, /node check did not finish in 1s/);
      });

      it("keeps each unsent recovered email until its own send succeeds", () => {
        freezeAndAlert();
        run(stub(), { ...opts(), SEND_RC: "1" }); // incident 1's recovery fails
        freezeAndAlert(); // incident 2: its alert goes out (SEND_RC unset)
        // incident 2 completes; both recovered emails fail this time
        run(stub(), { ...opts(), SEND_RC: "1" });
        assert.equal(pendings().length, 2, "one pending file per incident");
        run(stub(), opts());
        assert.equal(pendings().length, 0);
        const recovered = subjects().filter((x) => /recovered/.test(x));
        // 1 failed + 2 failed + 2 sent
        assert.equal(recovered.length, 5);
      });

      it("a check that errored doesn't count as a recovery", () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        run(stub(), opts());
        rmSync(join(dir, "frozen"));
        const failing = stub().replace(/exit 0$/, "exit 1");
        const r = run(failing, opts());
        assert.match(r.stderr, /check itself failed \(rc=1\)/);
        assert.equal(subjects().filter((x) => /recovered/.test(x)).length, 0);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts.alerted")), true);
        run(stub(), opts());
        assert.equal(subjects().filter((x) => /recovered/.test(x)).length, 1);
      });

      it("an incident whose alert failed still gets a recovered email that says so", () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        run(stub(), { ...opts(), SEND_RC: "1" }); // the alert fails
        rmSync(join(dir, "frozen"));
        run(stub(), opts()); // the next run completes its check
        const last = subjects().at(-1);
        assert.match(last, /was frozen and has recovered .*the alert could not be sent/);
        assert.match(sends(), /could not be sent at the time/);
        assert.equal(pendings().length, 0);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts")), false);
      });

      it("keeps the incident when its recovered email can't be queued", () => {
        const sub = join(dir, "alerts");
        mkdirSync(sub);
        const o = { ...opts(), FACTORY_WATCHDOG_FROZEN_STREAK: join(sub, "streak") };
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), o);
        run(stub(), o);
        rmSync(join(dir, "frozen"));
        chmodSync(sub, 0o555);
        try {
          const r = run(stub(), o);
          assert.match(r.stderr, /can't queue the recovered email; keeping the incident open/);
          assert.equal(existsSync(join(sub, "streak")), true);
          assert.equal(existsSync(join(sub, "streak.alerted")), true);
        } finally {
          chmodSync(sub, 0o755);
        }
        run(stub(), o);
        assert.equal(existsSync(join(sub, "streak")), false);
        assert.match(subjects().at(-1), /recovered/);
      });

      it("sends at most 2 queued recovered emails per run", () => {
        for (const n of [1, 2, 3]) {
          writeFileSync(
            join(dir, `tick-watchdog-node-timeouts.recovered-pending.100${n}.1`),
            `2026-12-0${n} 10:00:00\nyes\n`,
          );
        }
        run(stub(), opts());
        assert.equal(subjects().length, 2);
        assert.equal(pendings().length, 1);
        run(stub(), opts());
        assert.equal(subjects().length, 3);
        assert.equal(pendings().length, 0);
      });

      it("retries queued recovered emails after a check that errored", () => {
        freezeAndAlert();
        run(stub(), { ...opts(), SEND_RC: "1" }); // recovered email fails
        assert.equal(pendings().length, 1);
        const failing = stub().replace(/exit 0$/, "exit 1");
        run(failing, opts());
        assert.equal(pendings().length, 0, "sent although the check errored");
      });

      it("creates the streak file's directory", () => {
        const streak = join(dir, "missing", "deeper", "streak");
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), { ...opts(), FACTORY_WATCHDOG_FROZEN_STREAK: streak });
        assert.equal(readFileSync(streak, "utf8").split("\n")[0], "1");
      });

      it("a recovery with no alert sent clears the streak quietly", () => {
        writeFileSync(join(dir, "frozen"), "");
        run(stub(), opts());
        rmSync(join(dir, "frozen"));
        run(stub(), opts());
        assert.deepEqual(subjects(), []);
        assert.equal(existsSync(join(dir, "tick-watchdog-node-timeouts")), false);
      });
    });
  });
});

describe("loop writes the stage marker", () => {
  const loop = readFileSync(loopPath, "utf8");

  it("defines a _stage writer into the lock dir that can never fail the tick", () => {
    assert.match(
      loop,
      /_stage\(\) \{ \{ printf '%s %s\\n' "\$1" "\$\(date \+%s\)" >"\$LOCK_DIR\/stage"; \} 2>\/dev\/null \|\| true; \}/,
    );
    const def = loop.match(/^_stage\(\) \{.*\}$/m)[0];
    const r = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail; LOCK_DIR=/nonexistent/lock; ${def}; _stage release; echo survived`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "survived");
    assert.equal(r.stderr, "");
  });

  it("writes a stage before self-update, the health check and each mode", () => {
    const at = (s) => loop.indexOf(s);
    const lockIdx = at('echo "$$" > "$LOCK_PID_FILE"');
    assert.ok(lockIdx >= 0, "the loop writes its pid into the lock");
    const order = [
      ["_stage self-update", "fetch --quiet origin main"],
      ["_stage health-check", 'lib/toolchain-health.mjs" check'],
      ["_stage release", '/bin/bash "$AGENT" --release'],
      ["_stage release-train", '/bin/bash "$RELEASE_TRAIN_RUNNER"'],
      ["_stage watch", '/bin/bash "$AGENT" --watch'],
      ["_stage browser", '/bin/bash "$AGENT" --browser'],
      ["_stage implement", '/bin/bash "$AGENT" --implement'],
      ["_stage plan", '/bin/bash "$AGENT" --plan'],
    ];
    let prev = lockIdx;
    for (const [stage, step] of order) {
      const s = at(`\n${stage}`) === -1 ? at(`  ${stage}`) : at(`\n${stage}`);
      assert.ok(s > prev, `${stage} after the previous step and the lock`);
      assert.ok(s < at(step), `${stage} before ${step}`);
      prev = at(step);
    }
  });

  it("keeps the re-exec path: the lock (and the stage in it) is dropped before exec", () => {
    assert.match(
      loop,
      /rm -rf "\$LOCK_DIR" 2>\/dev\/null \|\| true\n\s*export FACTORY_LOOP_REEXECED=1\n\s*exec \/bin\/bash "\$\{BASH_SOURCE\[0\]\}"/,
    );
    assert.ok(loop.indexOf("_stage()") < loop.indexOf("_stage self-update"));
  });
});
