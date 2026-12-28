#!/usr/bin/env node
// Stuck-tick watchdog for the dark factory (ADR-0108). Alert only.
//
// Why this exists: on 2026-11-27 01:06 a factory tick hung after
// "self-update: synced" and before "--release run started" for 34 hours. It was
// blocked on a macOS approval dialog and carried on 19 s after the operator
// unlocked the Mac mini and answered it. Nothing alerted: the loop holds the
// mkdir lock /tmp/drafto-factory-agent.lock while a tick runs, every later
// invocation sees a live pid and exits 0, and launchd doesn't even start a new
// instance of eu.drafto.factory while one is running. So no check inside the
// loop can ever run while the loop is stuck. Similar hangs on Nov 16 and 25
// were found and killed by hand.
//
// This check runs from its own launchd job (eu.drafto.factory-watchdog, every
// 10 min, through scripts/factory-watchdog.sh). It reads the loop's lock and,
// when the tick holding it has run for longer than --stuck-min minutes
// (default 120), or longer than --dialog-stuck-min minutes (default 20) with a
// macOS dialog process that started during the tick still running (ADR-0129),
// emails the operator what the tick is doing: the stage the loop
// last wrote to <lock>/stage, the tick's process tree with the probable blocker
// (its deepest descendant, the oldest on a tie), whether a macOS dialog process
// started while the tick was running, and the last timestamped lines of the
// launchd stdout log.
//
// It NEVER kills or signals the tick. The operator decided that: killing the
// tick could dismiss the very dialog it waits on, and the fix is someone
// unlocking the Mac and answering it, after which the tick carries on by
// itself. Liveness is read from `ps`, not `kill -0`. The only processes it
// ever stops are its own `ps` and zoho-cli children, through spawnSync's
// timeout, so a hung probe can't hang the check.
//
// Alert bookkeeping follows toolchain-health.mjs: decide() is pure, and an
// email is recorded only after it was sent (recordSuccess), so a failed send is
// retried on the next run. One email per stuck tick (signature = pid + lock
// start, so a reused pid is a new tick), a reminder every 24 h while it stays
// stuck (and one at --stuck-min if the first came on the shorter dialog limit),
// and one "recovered" email once that tick is gone. Its state lives in
// its own file, never factory-state.json: this check runs outside the loop's
// mutex, and factory-state.json's writers must be serialized by it (see the
// note in factory-state.mjs). The state is saved after decide() and again after
// every email that went out, so a run killed between two sends, or one whose
// last save fails, never re-sends the email it already delivered. When the
// state file can't be written (a full factory volume), the save goes to
// --fallback-state-file on the internal disk instead, and the next run loads
// whichever copy is newer. Every captured tree is also appended to --log-file,
// so the next incident names the dialog's owner even if the email never
// arrives.
//
// CLI:
//   node tick-watchdog.mjs check [--lock-dir <dir>] [--stuck-min <n>]
//        [--dialog-stuck-min <n>] [--state-file <f>] [--fallback-state-file <f>]
//        [--log-file <f>] [--stdout-log <f>] [--to <email>] [--zoho-cli <path>]
//        [--dry-run]
//
//   Exit 0 — no tick is stuck. Exit 3 — a tick is stuck. Exit 1 — the check
//   itself failed. Prints one JSON line: {stuck, lock, blocker, dialogs, actions}.

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./is-main.mjs";
import { CMD_TIMEOUT_MS, REMINDER_MS, sendEmail } from "./toolchain-health.mjs";
import { redactForLog } from "./verify-guard.mjs";

export { REMINDER_MS };
export const DEFAULT_LOCK_DIR = "/tmp/drafto-factory-agent.lock";
export const DEFAULT_STUCK_MIN = 120;
// The limit for a tick with a macOS dialog process that started during it:
// that tick is most likely waiting for a person, so it isn't given the two
// hours a slow but healthy tick gets (ADR-0129).
export const DEFAULT_DIALOG_STUCK_MIN = 20;
// How long the dialog process itself must have been up before that shorter
// limit applies. These agents also start for reasons that need no answer, or
// for a prompt someone at the screen is answering right now.
export const DIALOG_MIN_AGE_SEC = 5 * 60;
export const DIALOG_PROCESS_NAMES = Object.freeze([
  "UserNotificationCenter",
  "SecurityAgent",
  "CoreServicesUIAgent",
  "universalAccessAuthWarn",
]);
export const HINT =
  "Unlock the Mac mini and answer the dialog on screen; the tick carries on by itself. " +
  "The watchdog never kills it.";
export const MAX_COMMAND_CHARS = 200;
export const LOG_TAIL_LINES = 5;
const PS_TIMEOUT_MS = 20_000;
// decide() asks for at most two emails in one run: a "recovered" one for the
// previous tick and a "stuck" or reminder one for the current tick.
export const MAX_EMAILS_PER_RUN = 2;
// The longest a check can take while every spawn stays within its own cap: the
// lock's `ps -o etime=`, the `ps -ax` snapshot, and each email's zoho-cli call.
// factory-watchdog.sh's timeout on node must stay above this, or it could kill
// node mid-run and leave a zoho-cli it started with no timer.
export const WORST_CASE_RUN_MS = 2 * PS_TIMEOUT_MS + MAX_EMAILS_PER_RUN * CMD_TIMEOUT_MS;
const MAX_OLDER_DIALOGS_SHOWN = 5;
const LOG_TAIL_BYTES = 64 * 1024;
const MAX_TREE_LINES = 60;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const DEFAULT_TO = "jakub@anderwald.info";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const DEFAULT_ZOHO_CLI = path.join(HERE, "zoho-cli.mjs");
export const DEFAULT_STATE_FILE = path.join(REPO_ROOT, "logs", "factory", "tick-watchdog.json");
export const DEFAULT_LOG_FILE = path.join(REPO_ROOT, "logs", "factory", "tick-watchdog.log");
// The launchd job's stdout stays in the primary checkout on the internal disk
// (runbook → "Install the factory launchd job"), not in the factory checkout.
export const DEFAULT_STDOUT_LOG = "/Users/jakub/code/drafto/logs/launchd-factory-stdout.log";
// Where the state goes when DEFAULT_STATE_FILE (on the factory volume) can't be
// written: the internal disk, beside the launchd logs.
export const DEFAULT_FALLBACK_STATE_FILE = path.join(
  path.dirname(DEFAULT_STDOUT_LOG),
  "tick-watchdog-state.json",
);

// ── parsing ─────────────────────────────────────────────────────────────────

/** ps's etime, [[dd-]hh:]mm:ss, in seconds; null when it isn't one. */
export function parseEtime(text) {
  const m = String(text ?? "")
    .trim()
    .match(/^(?:(?:(\d+)-)?(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const [, days, hours, mins, secs] = m;
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3600 + Number(mins) * 60 + Number(secs);
}

/** "<stage> <epoch>" as the loop writes it to <lock>/stage; null when malformed. */
export function parseStage(text) {
  const m = String(text ?? "")
    .trim()
    .match(/^([a-z][a-z0-9:_-]{0,39}) (\d{9,12})$/);
  return m ? { name: m[1], since: Number(m[2]) * 1000 } : null;
}

/** Rows of `ps -ax -o pid,ppid,pgid,etime,stat,command`, header dropped. */
export function parsePs(text) {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      etime: m[4],
      elapsedSec: parseEtime(m[4]),
      stat: m[5],
      command: m[6].trim(),
    });
  }
  return rows;
}

// ── redaction ───────────────────────────────────────────────────────────────

// Everything after one of these is dropped: a flag whose value is a secret, an
// env assignment whose name says it holds one, or a secret-bearing header.
const SECRET_TAIL_RE = new RegExp(
  [
    String.raw`(?:^|\s)--?(?:token|access-token|auth-token|password|passwd|pass|secret|client-secret|api-key|apikey|key|auth|authorization|bearer|cookie|private-key|u|user)(?:[=\s]|$)`,
    // curl's `-uname:password`, the credentials attached to the flag.
    String.raw`(?:^|\s)-u\S*:`,
    String.raw`(?:^|\s)(?:[A-Za-z_][A-Za-z0-9_]*)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|SERVICE_ROLE_KEY|AUTH|BYPASS|COOKIE)[A-Za-z0-9_]*=`,
    String.raw`(?:authorization|x-vercel-protection-bypass|cookie|x-api-key)\s*:`,
  ].join("|"),
  "i",
);

// The user info in a URL (`https://user:password@host/`).
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

/** A command or log line as it may be emailed: secrets dropped, then truncated. */
export function redactCommand(text, max = MAX_COMMAND_CHARS) {
  let s = String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(URL_USERINFO_RE, "$1[redacted]@");
  const m = s.match(SECRET_TAIL_RE);
  if (m) {
    const head = s.slice(0, m.index).trimEnd();
    s = head ? `${head} [redacted]` : "[redacted]";
  }
  s = redactForLog(s);
  if (s.length > max) s = `${s.slice(0, max)}…`;
  return s;
}

// ── the tick's process tree ─────────────────────────────────────────────────

/** The lock holder and its descendants, depth-first, each with its depth. */
export function buildTree(rows, rootPid) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map();
  for (const r of rows) {
    if (r.pid === r.ppid) continue;
    if (!children.has(r.ppid)) children.set(r.ppid, []);
    children.get(r.ppid).push(r);
  }
  const root = byPid.get(rootPid);
  if (!root) return [];
  const out = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (seen.has(node.pid)) return;
    seen.add(node.pid);
    out.push({ ...node, depth });
    for (const c of (children.get(node.pid) ?? []).sort((a, b) => a.pid - b.pid)) {
      walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/** The probable blocker: the deepest process in the tree, the oldest on a tie. */
export function pickBlocker(tree) {
  let best = null;
  for (const n of tree) {
    if (
      !best ||
      n.depth > best.depth ||
      (n.depth === best.depth && (n.elapsedSec ?? -1) > (best.elapsedSec ?? -1))
    ) {
      best = n;
    }
  }
  return best;
}

function commandName(command) {
  const first = String(command ?? "").split(/\s+/)[0] ?? "";
  return path.basename(first);
}

// macOS shows permission and approval prompts from a few known agents. tccd's
// own children are the prompt helpers it spawns for a privacy (TCC) request.
// Every hit is returned; splitDialogs() decides which ones count.
export function findDialogs(rows) {
  const tccd = new Set(rows.filter((r) => commandName(r.command) === "tccd").map((r) => r.pid));
  const hits = [];
  for (const r of rows) {
    const name = commandName(r.command);
    // The executable itself, not an argument: `grep /SecurityAgent` is no dialog.
    const known = DIALOG_PROCESS_NAMES.find((d) => name === d);
    if (known) hits.push({ pid: r.pid, name: known, elapsedSec: r.elapsedSec });
    else if (tccd.has(r.ppid))
      hits.push({ pid: r.pid, name: `tccd helper: ${name}`, elapsedSec: r.elapsedSec });
  }
  return hits;
}

// Most of those agents stay running long after any prompt: on the factory host
// CoreServicesUIAgent, UserNotificationCenter and universalAccessAuthWarn were
// up for days with no dialog on screen. A process that was running before the
// tick started can't tell us the tick is waiting on a dialog, so only the ones
// that started since (elapsed <= the tick's elapsed, both from the same ps
// snapshot) count. The older ones are kept to be shown as "not counted": an
// old agent can still own a new dialog, and the operator should know it is up.
// A hit whose age ps didn't give is not counted.
export function splitDialogs(hits, tickElapsedSec) {
  const fresh = [];
  const older = [];
  for (const h of hits) {
    if (h.elapsedSec != null && tickElapsedSec != null && h.elapsedSec <= tickElapsedSec) {
      fresh.push(h);
    } else {
      older.push(h);
    }
  }
  return { fresh, older };
}

// ── observation ─────────────────────────────────────────────────────────────

function readText(file, fs) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// A pid file that exists but can't be read (EACCES, EIO) says nothing about
// the tick, unlike one that is gone.
function readPidFile(file, fs) {
  try {
    return { text: fs.readFileSync(file, "utf8") };
  } catch (err) {
    return { text: null, missing: err?.code === "ENOENT" };
  }
}

function runPs(args, spawn) {
  const res = spawn("ps", args, {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  return {
    ok: !res.error && res.status === 0,
    failed: Boolean(res.error),
    stdout: String(res.stdout ?? ""),
  };
}

/**
 * What the lock says right now. Reads only: the lock's pid and stage files,
 * the pid file's mtime (the lock start), and `ps` for the pid's elapsed time.
 * A pid ps doesn't list is dead; nothing is ever signalled to find out.
 *
 * A live pid counts as the holder even if it started after the lock was taken
 * (the tick died without its EXIT trap and the pid was reused). The loop's own
 * stale-lock check is `kill -0` on that pid, so every later tick exits while
 * the reused pid lives: the factory is stopped, and the alert must keep saying
 * so rather than report a recovery.
 */
export function observeLock(lockDir, { spawn = spawnSync, fs = { readFileSync, statSync } } = {}) {
  const { text: pidText, missing } = readPidFile(path.join(lockDir, "pid"), fs);
  if (pidText === null && !missing)
    return { present: true, pid: null, alive: false, unknown: true };
  if (pidText === null) {
    const present = (() => {
      try {
        return fs.statSync(lockDir).isDirectory();
      } catch {
        return false;
      }
    })();
    return { present, pid: null, alive: false };
  }
  const pid = Number(pidText.trim());
  if (!Number.isInteger(pid) || pid <= 1) return { present: true, pid: null, alive: false };
  let lockStart = null;
  try {
    lockStart = Math.floor(fs.statSync(path.join(lockDir, "pid")).mtimeMs / 1000);
  } catch {
    // Read above but gone now: the tick just ended.
  }
  const ps = runPs(["-o", "etime=", "-p", String(pid)], spawn);
  const elapsedSec = ps.ok ? parseEtime(ps.stdout) : null;
  const stage = parseStage(readText(path.join(lockDir, "stage"), fs));
  // ps that couldn't run (timed out, missing) says nothing about the pid. Read
  // as "dead", it would send a false "recovered" email for a tick still stuck.
  const unknown = ps.failed;
  return { present: true, pid, alive: elapsedSec !== null, unknown, elapsedSec, lockStart, stage };
}

/** The last <n> timestamped lines of a log, read from its tail only. */
export function tailTimestamped(
  file,
  n = LOG_TAIL_LINES,
  fs = { openSync, fstatSync, readSync, closeSync },
) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf
      .toString("utf8")
      .split("\n")
      .filter((l) => /^\[(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}\]/.test(l))
      .slice(-n)
      .map((l) => redactCommand(l, 300));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // nothing to do
      }
    }
  }
}

// ── state machine ───────────────────────────────────────────────────────────

export function emptyWatchdogState() {
  return { version: 1, incident: null, pendingRecoveries: [] };
}

export function signatureOf(lock) {
  return `${lock.pid}@${lock.lockStart ?? "unknown"}`;
}

function pastStuckMin(lock, stuckMin = DEFAULT_STUCK_MIN) {
  return Boolean(lock?.alive) && (lock.elapsedSec ?? 0) > stuckMin * 60;
}

// Two limits (ADR-0129): stuckMin for any tick, and the shorter
// dialogStuckMin once a dialog process that started during the tick (obs.dialogs,
// from splitDialogs; an older agent never counts) has been up for
// DIALOG_MIN_AGE_SEC.
export function isStuck(
  obs,
  { stuckMin = DEFAULT_STUCK_MIN, dialogStuckMin = DEFAULT_DIALOG_STUCK_MIN } = {},
) {
  if (pastStuckMin(obs.lock, stuckMin)) return true;
  if (!pastStuckMin(obs.lock, dialogStuckMin)) return false;
  return (obs.dialogs ?? []).some((d) => d.elapsedSec >= DIALOG_MIN_AGE_SEC);
}

function incidentFrom(lock, obs, now, prev) {
  return {
    signature: signatureOf(lock),
    pid: lock.pid,
    lockStart: lock.lockStart ?? null,
    since: prev?.since ?? now,
    elapsedSec: lock.elapsedSec,
    stage: lock.stage?.name ?? null,
    blocker: obs.blocker ? redactCommand(obs.blocker.command, 120) : null,
    dialogs: (obs.dialogs ?? []).map((d) => d.name),
    lastEmailAt: prev?.lastEmailAt ?? null,
    // The last email went out on the dialog limit, before stuckMin.
    emailedEarly: prev?.emailedEarly ?? false,
  };
}

// Given the loaded state and this run's observation, mutate state in place and
// return the side effects to perform. Emails are recorded only when sent
// (recordSuccess), so a failed one is asked for again on the next run.
export function decide(
  state,
  obs,
  { now = new Date().toISOString(), stuckMin, dialogStuckMin } = {},
) {
  const actions = [];
  // Couldn't tell whether the lock's pid is alive: change nothing this run.
  if (obs.lock?.unknown) return actions;
  const prev = state.incident ?? null;
  const stuck = isStuck(obs, { stuckMin, dialogStuckMin });
  // Which tick holds the lock, whatever the threshold: raising --stuck-min, or
  // the dialog being answered before stuckMin, while a reported tick still runs
  // must not read as its recovery.
  const sig = obs.lock?.alive ? signatureOf(obs.lock) : null;
  if (!Array.isArray(state.pendingRecoveries)) state.pendingRecoveries = [];

  // The stuck tick this state tracks is gone (or a new one holds the lock):
  // tell the operator once, if they were told it was stuck. Queued by
  // signature, so an unsent recovery isn't replaced by a later tick's.
  if (prev && prev.signature !== sig) {
    if (prev.lastEmailAt) state.pendingRecoveries.push({ ...prev, recoveredAt: now });
    state.incident = null;
  }
  // One recovery per run keeps the per-run send cap; a backlog drains a run at a time.
  const recovery = state.pendingRecoveries[0];
  if (recovery) {
    actions.push({
      type: "email",
      kind: "recovered",
      signature: recovery.signature,
      incident: recovery,
    });
  }
  if (!stuck) return actions;

  const incident = incidentFrom(obs.lock, obs, now, prev && prev.signature === sig ? prev : null);
  state.incident = incident;
  actions.push({ type: "log-tree", signature: sig });
  const early = !pastStuckMin(obs.lock, stuckMin);
  if (!incident.lastEmailAt) {
    actions.push({ type: "email", kind: "stuck", signature: sig, early });
  } else if (
    // A tick reported early is reported once more at stuckMin: its dialog may
    // have been answered since, and the tick be hung on something else.
    (incident.emailedEarly && !early) ||
    Date.parse(now) - Date.parse(incident.lastEmailAt) >= REMINDER_MS
  ) {
    actions.push({ type: "email", kind: "reminder", signature: sig, early });
  }
  return actions;
}

// Record a side effect that succeeded. A failed one records nothing.
export function recordSuccess(state, action, { now = new Date().toISOString() } = {}) {
  if (action.type !== "email") return;
  if (action.kind === "recovered") {
    state.pendingRecoveries = (state.pendingRecoveries ?? []).filter(
      (r) => r.signature !== action.signature,
    );
  } else if (state.incident && state.incident.signature === action.signature) {
    state.incident.lastEmailAt = now;
    state.incident.emailedEarly = Boolean(action.early);
  }
}

// ── messages ────────────────────────────────────────────────────────────────

export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/** The tree as indented lines, the blocker marked, commands redacted. */
export function formatTree(tree, blocker) {
  const lines = tree.slice(0, MAX_TREE_LINES).map((n) => {
    const mark = blocker && n.pid === blocker.pid ? "  <- probable blocker" : "";
    return `${"  ".repeat(n.depth)}${n.pid} [${n.etime} ${n.stat}] ${redactCommand(n.command)}${mark}`;
  });
  if (tree.length > MAX_TREE_LINES) lines.push(`… ${tree.length - MAX_TREE_LINES} more`);
  return lines.join("\n");
}

function stageText(lock, nowMs) {
  if (!lock.stage)
    return "unknown (no stage file; the loop predates ADR-0108 or hasn't written one)";
  return `${lock.stage.name} (entered ${formatDuration((nowMs - lock.stage.since) / 1000)} ago)`;
}

function dialogList(dialogs) {
  return dialogs
    .map(
      (d) =>
        `${d.name} (pid ${d.pid}, up ${d.elapsedSec === null ? "?" : formatDuration(d.elapsedSec)})`,
    )
    .join(", ");
}

function dialogText(dialogs, older = []) {
  const main = dialogs?.length
    ? `yes, started during the tick: ${dialogList(dialogs)}`
    : "no known dialog process started during the tick";
  if (!older?.length) return main;
  const shown = older.slice(0, MAX_OLDER_DIALOGS_SHOWN);
  const more = older.length > shown.length ? `, … ${older.length - shown.length} more` : "";
  return `${main} (not counted, running since before the tick: ${dialogList(shown)}${more})`;
}

export function emailContent(kind, obs, { now = new Date().toISOString(), incident = null } = {}) {
  if (kind === "recovered") {
    const i = incident ?? {};
    return {
      subject: "[drafto factory] tick recovered",
      body:
        `The factory tick that was stuck (pid ${i.pid}, stage ${i.stage ?? "unknown"}, ` +
        `first reported ${i.since}) is gone; the loop's lock is free or held by a new tick.\n\n` +
        "Nothing was killed by the watchdog. Check the launchd stdout log for how the tick ended.\n",
    };
  }
  const lock = obs.lock;
  const nowMs = Date.parse(now);
  const label =
    lock.stage?.name ?? (obs.blocker ? commandName(obs.blocker.command) : `pid ${lock.pid}`);
  const subject =
    kind === "reminder"
      ? `[drafto factory] tick STILL stuck: ${label}`
      : `[drafto factory] tick stuck: ${label}`;
  const logLines = obs.logTail?.length ? obs.logTail.join("\n") : "(no timestamped lines found)";
  const body = [
    `A factory tick has held the loop's lock for ${formatDuration(lock.elapsedSec)} ` +
      `(pid ${lock.pid}). No other tick can run until it ends.`,
    "",
    `Stage: ${stageText(lock, nowMs)}`,
    `Probable blocker: ${obs.blocker ? `${obs.blocker.pid} ${redactCommand(obs.blocker.command)}` : "unknown"}`,
    `macOS dialog process present: ${dialogText(obs.dialogs, obs.olderDialogs)}`,
    "",
    "Process tree (pid [elapsed stat] command):",
    obs.tree?.length ? formatTree(obs.tree, obs.blocker) : "(the ps snapshot failed)",
    "",
    `Last ${LOG_TAIL_LINES} timestamped lines of the launchd stdout log:`,
    logLines,
    "",
    HINT,
    "",
    'See docs/operations/factory-runbook.md → "Stuck-tick watchdog".',
  ].join("\n");
  return { subject, body: `${body}\n` };
}

// ── side effects ────────────────────────────────────────────────────────────

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// One state file: null when it doesn't exist or can't be parsed. A corrupt
// file must not silence the watchdog for good, so it reads as absent; the
// worst case is one repeated alert.
function readStateFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** The newer of the state file and its fallback: by revision, then savedAt. */
export function loadState(file, fallbackFile = null) {
  let primary = null;
  try {
    primary = readStateFile(file);
  } catch (err) {
    // With a fallback, a state file that can't be read (its volume is in
    // trouble) is skipped; the fallback is where the last run saved then.
    if (!fallbackFile) throw err;
  }
  let fallback = null;
  if (fallbackFile) {
    try {
      fallback = readStateFile(fallbackFile);
    } catch {
      // An unreadable fallback is no worse than none.
    }
  }
  const rev = (st) => Number(st?.revision) || 0;
  const savedMs = (st) => Date.parse(st?.savedAt) || 0;
  const fallbackNewer =
    fallback &&
    (!primary ||
      rev(fallback) > rev(primary) ||
      (rev(fallback) === rev(primary) && savedMs(fallback) > savedMs(primary)));
  const newer = fallbackNewer ? fallback : primary;
  return { ...emptyWatchdogState(), ...(newer ?? {}) };
}

// Two names for one file (the same path, a symlink, a hard link).
function sameFile(a, b) {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function writeStateFile(state, file) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Write the state atomically (temp file + rename, mode 600), stamped with
 * savedAt and a revision one above the one it was loaded with. Saves within a
 * run share one savedAt, so loadState orders the two copies by revision. If
 * the state file can't be written, write the fallback instead; throws only
 * when neither can be. After a good primary write the fallback is removed, so
 * a stale copy never shadows it.
 */
export function saveState(
  state,
  file,
  { fallbackFile = null, now = new Date().toISOString() } = {},
) {
  state.savedAt = now;
  state.revision = (Number(state.revision) || 0) + 1;
  try {
    writeStateFile(state, file);
  } catch (err) {
    if (!fallbackFile) throw err;
    try {
      writeStateFile(state, fallbackFile);
    } catch (fallbackErr) {
      throw new Error(
        `can't save state to ${file} (${err.message}) or ${fallbackFile} (${fallbackErr.message})`,
      );
    }
    return { file: fallbackFile, fallback: true, error: String(err.message) };
  }
  if (fallbackFile && !sameFile(file, fallbackFile)) {
    try {
      rmSync(fallbackFile, { force: true });
    } catch {
      // Left behind, it is older than the file just written, so loadState skips it.
    }
  }
  return { file, fallback: false };
}

export function appendTreeLog(file, obs, now) {
  ensureDir(path.dirname(file));
  try {
    if (statSync(file).size > LOG_ROTATE_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // no log yet
  }
  const lock = obs.lock;
  const entry = [
    `[${now}] stuck tick pid ${lock.pid} for ${formatDuration(lock.elapsedSec)}; ` +
      `stage ${lock.stage?.name ?? "unknown"}; dialog: ${dialogText(obs.dialogs, obs.olderDialogs)}`,
    obs.tree?.length ? formatTree(obs.tree, obs.blocker) : "(the ps snapshot failed)",
    "",
  ].join("\n");
  appendFileSync(file, `${entry}\n`, { mode: 0o600 });
}

export function performActions(
  actions,
  {
    state,
    obs,
    to,
    zohoCli,
    logFile,
    now = new Date().toISOString(),
    spawn = spawnSync,
    persist = () => {},
  },
) {
  const results = [];
  for (const a of actions) {
    const { incident, ...shown } = a;
    if (a.type === "log-tree") {
      try {
        appendTreeLog(logFile, obs, now);
        results.push({ ...shown, ok: true });
      } catch (err) {
        results.push({ ...shown, ok: false, error: String(err.message) });
      }
      continue;
    }
    if (a.type !== "email") continue;
    const r = sendEmail(emailContent(a.kind, obs, { now, incident }), { to, zohoCli, spawn });
    const result = { ...shown, ok: r.ok, error: r.ok ? undefined : r.error };
    if (r.cleanupError) result.cleanupError = r.cleanupError;
    if (r.ok) {
      recordSuccess(state, a, { now });
      // Saved before the next send: if this run is killed or a later save
      // fails, the email that went out stays recorded and isn't sent again.
      try {
        persist();
      } catch (err) {
        result.saveError = String(err.message);
      }
    }
    results.push(result);
  }
  return results;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    if (key === "dry-run") {
      flags[key] = true;
      continue;
    }
    // A missing value must not swallow the next flag: `--stdout-log --dry-run`
    // would otherwise run for real.
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${a} needs a value`);
    flags[key] = value;
    i++;
  }
  return flags;
}

function positiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

/**
 * Read the lock; the ps snapshot once the tick is past the shorter limit, to
 * look for a dialog; the tree and log tail only when the tick is stuck.
 */
export function observe({
  lockDir,
  stuckMin = DEFAULT_STUCK_MIN,
  dialogStuckMin = DEFAULT_DIALOG_STUCK_MIN,
  stdoutLog,
  spawn = spawnSync,
}) {
  const lock = observeLock(lockDir, { spawn });
  const obs = { lock, tree: [], blocker: null, dialogs: [], olderDialogs: [], logTail: [] };
  const firstLimitSec = Math.min(stuckMin, dialogStuckMin) * 60;
  if (!lock.alive || (lock.elapsedSec ?? 0) <= firstLimitSec) return obs;
  const ps = runPs(["-ax", "-ww", "-o", "pid,ppid,pgid,etime,stat,command"], spawn);
  const rows = ps.ok ? parsePs(ps.stdout) : [];
  // The holder exited between the two ps calls: a snapshot that ran and
  // doesn't list it is proof, so no stuck alert. A failed snapshot isn't.
  if (ps.ok && !rows.some((r) => r.pid === lock.pid)) {
    obs.lock = { ...lock, alive: false };
    return obs;
  }
  // The tick's age from the same snapshot as the dialogs' ages.
  const tickAge = rows.find((r) => r.pid === lock.pid)?.elapsedSec ?? lock.elapsedSec ?? null;
  const { fresh, older } = splitDialogs(findDialogs(rows), tickAge);
  obs.dialogs = fresh;
  obs.olderDialogs = older;
  if (!isStuck(obs, { stuckMin, dialogStuckMin })) return obs;
  obs.tree = buildTree(rows, lock.pid);
  obs.blocker = pickBlocker(obs.tree);
  obs.logTail = tailTimestamped(stdoutLog);
  return obs;
}

export async function check(
  argv,
  { spawn = spawnSync, now = new Date().toISOString(), env = process.env } = {},
) {
  const flags = parseFlags(argv);
  const lockDir = flags["lock-dir"] ?? env.FACTORY_WATCHDOG_LOCK_DIR ?? DEFAULT_LOCK_DIR;
  const stuckMin = positiveNumber(
    flags["stuck-min"] ?? env.FACTORY_WATCHDOG_STUCK_MIN ?? DEFAULT_STUCK_MIN,
    "--stuck-min",
  );
  const dialogStuckMin = positiveNumber(
    flags["dialog-stuck-min"] ?? env.FACTORY_WATCHDOG_DIALOG_STUCK_MIN ?? DEFAULT_DIALOG_STUCK_MIN,
    "--dialog-stuck-min",
  );
  const stateFile = flags["state-file"] ?? DEFAULT_STATE_FILE;
  // Without --fallback-state-file, only the default state file gets the default
  // fallback: a test or a hand run with its own --state-file never reads or
  // writes the live one.
  const fallbackFile =
    flags["fallback-state-file"] ??
    (stateFile === DEFAULT_STATE_FILE ? DEFAULT_FALLBACK_STATE_FILE : null);
  if (fallbackFile && sameFile(stateFile, fallbackFile)) {
    throw new Error("--fallback-state-file must not be the state file itself");
  }
  const logFile = flags["log-file"] ?? DEFAULT_LOG_FILE;
  const stdoutLog = flags["stdout-log"] ?? DEFAULT_STDOUT_LOG;
  const to = flags.to || env.SUPPORT_ADMIN_EMAIL || DEFAULT_TO;
  const zohoCli = flags["zoho-cli"] ?? DEFAULT_ZOHO_CLI;
  const dryRun = Boolean(flags["dry-run"]);

  const obs = observe({ lockDir, stuckMin, dialogStuckMin, stdoutLog, spawn });
  const state = loadState(stateFile, fallbackFile);
  const actions = decide(state, obs, { now, stuckMin, dialogStuckMin });

  let results = actions.map(({ incident, ...rest }) => rest);
  let saved = null;
  if (!dryRun) {
    const persist = () => {
      saved = saveState(state, stateFile, { fallbackFile, now });
    };
    // decide()'s own changes first, before any slow send. A failure here
    // mustn't hold back the alert; the save after the sends reports it.
    try {
      persist();
    } catch {
      // retried below
    }
    results = performActions(actions, { state, obs, to, zohoCli, logFile, now, spawn, persist });
    persist();
  }

  return {
    stuck: isStuck(obs, { stuckMin, dialogStuckMin }),
    lock: {
      present: obs.lock.present,
      pid: obs.lock.pid,
      alive: obs.lock.alive,
      elapsedSec: obs.lock.elapsedSec ?? null,
      stage: obs.lock.stage?.name ?? null,
    },
    blocker: obs.blocker
      ? { pid: obs.blocker.pid, command: redactCommand(obs.blocker.command) }
      : null,
    dialogs: obs.dialogs.map((d) => d.name),
    olderDialogs: obs.olderDialogs.map((d) => d.name),
    dryRun,
    ...(saved?.fallback ? { savedTo: saved.file, saveError: saved.error } : {}),
    actions: results,
  };
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== "check") {
    process.stdout.write(
      "Usage: tick-watchdog.mjs check [--lock-dir <dir>] [--stuck-min <n>] [--dialog-stuck-min <n>] [--state-file <f>] " +
        "[--fallback-state-file <f>] [--log-file <f>] [--stdout-log <f>] [--to <email>] [--zoho-cli <path>] [--dry-run]\n",
    );
    process.exit(cmd ? 2 : 0);
  }
  const result = await check(rest);
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.stuck ? 3 : 0);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
    process.exit(1);
  });
}
