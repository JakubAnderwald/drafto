#!/usr/bin/env node
// Decides what the --watch Testing sweep does next with one card in the
// Testing column, the pre-In-Test verification stage (ADR-0053).
//
// Why a module: bash gathers the facts (PR state, required CI, review threads,
// feedback, lane states, the hold-cap clock) and carries the action out, but
// the rules have an order that matters and edge cases (a round left over from
// an earlier commit, the bounce cap, an unreadable thread list, the hold cap)
// that are easy to get wrong in bash and cheap to test exhaustively here. Pure:
// no I/O, no clock of its own (`now` is a fact), so every row of the matrix is
// one call in scripts/__tests__/verify-decide.test.mjs.
//
// Verification is evidence, never a gate (ADR-0035): nothing here can keep a
// card out of In Test for longer than its cap (the hold cap, or the device
// lane's ceiling while a device run holds the card), and a lane's verdict never
// changes the action. The hand-backs are about the commit, not the evidence:
// the head moved, required CI is red, the commit missed the code review, or
// review threads are open, all of which In Review's fix loop exists to handle.
//
// Facts (one JSON object; missing fields read as their empty value):
//   enabled          bool   FACTORY_VERIFY=1, the canary label (if one is set)
//                           on the card, and the Testing column ready
//   prState          "OPEN" | "MERGED" | "CLOSED" | ""   (the factory PR's state)
//   headSha          the PR's head commit now
//   verifySha        the head the card's current round is for ("" = none)
//   verifyReportSha  the head the last verification report was posted for
//   requiredCi       "green" | "pending" | "red"   (required checks only)
//   lastReviewSha    the head the code-review stage last ran against
//   openThreads      unresolved review threads, or null when the query failed
//   bounces          hand-backs already spent on headSha
//   bounceMax        FACTORY_VERIFY_BOUNCE_MAX
//   newFeedback      an actionable OWNER comment newer than lastFeedbackAt
//   lanes            { shell: "<state>", browser: "<state>", device: "<state>" }:
//                    each lane's state for headSha, the SHA already stripped
//                    (see below)
//   startedAt        verifyStartedAt (ISO), the hold-cap anchor
//   now              ISO
//   holdMaxMin       FACTORY_VERIFY_HOLD_MAX_MIN: the hold cap for the shell
//                    and browser lanes, and for the card while its device lane
//                    hasn't started
//   deviceHoldMaxMin FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN: the device lane's own
//                    ceiling (ADR-0113)
//
// Lane states are verify-report.mjs's tokens: `reported[:<verdict>]`,
// `timeout`, `unavailable:<reason>`, `stale-branch`, `no-preview` and
// `skipped:<reason>` are TERMINAL (the lane has nothing more to do for this
// commit); anything else (`none`, `running`, `retry:<why>`, `deferred:<why>`,
// an unknown token) is still pending. Bash sends lanes that are switched off
// as `skipped:lane-off`, lanes that aren't built yet as `skipped:not-built`
// and a device lane the card's platforms don't need as
// `skipped:not-applicable`, so all three count as done. At a cap a
// `deferred:<why>` lane is reported as `skipped:<why>`, a `retry:<why>` one
// as `skipped:after-<why>`, anything else as `skipped:hold-cap`, except a
// device lane still at `none`: it never started, and only the 60-minute cap
// can promote it (it doesn't hold the card), so it reads `skipped:not-started`.
//
// The device lane holds the card (ADR-0113, superseding ADR-0106 decision 6):
// a run takes 45–90 minutes and starts only once the pre-merge betas have
// built, so the card moves to In Test only once the run is over and the
// report can carry its results. A pending device lane is never released on
// time alone before its own ceiling, deviceHoldMaxMin minutes from startedAt
// (never shorter than holdMaxMin; an unreadable value falls back to
// holdMaxMin, as doubt resolves toward promotion). The card's cap is that
// ceiling while the device lane is pending and has been worked (any pending
// state but `none`), and holdMaxMin otherwise, so a web card, or a mobile
// card whose lanes haven't started (CI still pending), keeps the 60-minute
// cap, and a transient GitHub failure (head or threads unknown) never cuts a
// device run short. The shell and browser lanes keep their own rule: one
// still pending at holdMaxMin is released, work-lanes (or the ci-pending and
// threads-unknown waits, which a held card can sit in past holdMaxMin) lists
// it in `released` with the state the hold cap gives it, and bash stops it
// and records that state, so it is terminal from then on. At the device
// ceiling the card is promoted with `hold-cap`, which stops the run too
// (bash's verify_device_stop): no promotion ever reports a lane as `running`.
//
// Rules, first match wins:
//   1. PR not open                              → skip (pr-merged|pr-closed|pr-unknown)
//   2. verification off                         → promote (verification-off)
//   3. head unknown                             → wait (head-unknown), or promote (hold-cap)
//   4. actionable new feedback                  → promote (feedback)
//   5. a round is open for another commit       → hand-back (head-moved)
//   6. required CI red                          → hand-back (ci-red)
//   7. head not code-reviewed                   → hand-back (not-reviewed)
//   8. open threads, bounces < bounceMax        → hand-back (threads)
//   9. no round for this head                   → init (no-round|new-round)
//  10. required CI pending                      → wait (ci-pending), or promote (hold-cap)
//  11. thread list unreadable                   → wait (threads-unknown), or promote (hold-cap)
//                                                 (both waits list the shell / browser lanes
//                                                 past holdMaxMin in `released`, as in 14)
//  12. every lane terminal                      → promote (lanes-done)
//  13. the card's cap reached                   → promote (hold-cap)
//  14. otherwise                                → work-lanes (lanes-pending), with the
//                                                 shell / browser lanes past holdMaxMin
//                                                 moved from `pending` to `released`
//
// "The card's cap" in rules 3, 10, 11 and 13 is the device ceiling while the
// device lane is pending and worked, holdMaxMin otherwise (see above).
//
// `bounces` counts thread hand-backs only (bash bumps verifyBounces for those):
// the other hand-backs are bounded already, by a new commit, the fix loop's
// attempts, or a review that runs once per commit. bash reports `openThreads`
// only once required CI is green, as In Review's fix loop reads them, so a CI
// re-run with a thread open waits here instead of bouncing early.
//
// Where this departs from the table in the approved plan, and why:
//   - A closed or merged PR is checked before "verification off": draining such
//     a card to In Test would dispatch betas for code that is already merged or
//     abandoned. It stays put for the operator, like any card whose PR left.
//   - The hand-backs are checked before "init", so a card dragged into Testing
//     with red CI or an unreviewed head goes back to In Review instead of
//     getting betas and a scenario for a commit In Review hasn't finished with.
//   - A verifySha for another commit is only "the head moved" while that round
//     is still open (no report posted for it). Once its report is out, the card
//     has come back for a new commit (the revision no-op path, or a drag), so
//     it starts a new round instead of being bounced with a misleading comment.
//   - Feedback promotes before the hand-backs, init and the CI-pending wait: the
//     card is about to roll back to In Progress for a revision that replaces
//     this commit, so a fix pass in In Review, betas for this commit or waiting
//     for a CI re-run would only be wasted.
//   - An unreadable thread list waits (bounded by the hold cap) rather than
//     guessing either way.
//   - Past the bounce cap, open threads no longer hand back: the card carries
//     on, and --release still refuses the merge while any thread is open.
//
// CLI:
//   node verify-decide.mjs decide [--facts '<json>']   (facts on stdin otherwise)
//     prints one JSON line: {action, reason, ...}. promote adds `lanes`, the
//     states the report should show (still-pending lanes become
//     `skipped:<reason>`); work-lanes adds `pending`, the lanes still to work,
//     and, when a shell or browser lane hit the hold cap while the device lane
//     holds the card, `released`: { <lane>: "<state to record>" }, which the
//     ci-pending and threads-unknown waits add too.
//     Exit 0; 2 on a usage error or facts that aren't a JSON object.

import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";

export const LANES = Object.freeze(["shell", "browser", "device"]);

// The lane that holds the card up to its own ceiling (see the header).
export const DEVICE_LANE = "device";

// Lanes released at holdMaxMin while the device lane still holds the card.
export const HOLD_CAP_LANES = Object.freeze(["shell", "browser"]);

const TERMINAL_KINDS = new Set([
  "reported",
  "timeout",
  "unavailable",
  "stale-branch",
  "no-preview",
  "skipped",
]);

const MIN_MS = 60 * 1000;

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

function count(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// The kind of a lane state ("reported:pass" → "reported"), lowercased; "none"
// for an empty one.
export function laneKind(state) {
  const s = str(state);
  if (!s) return "none";
  const i = s.indexOf(":");
  return (i === -1 ? s : s.slice(0, i)).toLowerCase();
}

export function isTerminalLaneState(state) {
  return TERMINAL_KINDS.has(laneKind(state));
}

// True once the round has been running for holdMaxMin minutes. A missing or
// unparseable anchor (or clock) counts as expired: the cap exists so a card
// can never be stranded, so doubt resolves toward promotion.
export function holdExpired({ startedAt, now, holdMaxMin }) {
  const start = Date.parse(str(startedAt));
  const t = Date.parse(str(now));
  const cap = Number(holdMaxMin);
  if (Number.isNaN(start) || Number.isNaN(t) || !Number.isFinite(cap) || cap < 0) return true;
  return t - start >= cap * MIN_MS;
}

// The device lane's ceiling in minutes: deviceHoldMaxMin, never shorter than
// holdMaxMin (a too-small setting must not shorten the other lanes' cap), and
// holdMaxMin itself when deviceHoldMaxMin is missing or not a number.
export function deviceCeilingMin({ holdMaxMin, deviceHoldMaxMin } = {}) {
  const cap = Number(holdMaxMin);
  const raw = typeof deviceHoldMaxMin === "string" ? deviceHoldMaxMin.trim() : deviceHoldMaxMin;
  const dev = raw === "" || raw == null || typeof raw === "boolean" ? NaN : Number(raw);
  if (!Number.isFinite(cap) || cap < 0) return cap;
  if (!Number.isFinite(dev) || dev < 0) return cap;
  return Math.max(dev, cap);
}

// True once the round has been running for the device ceiling. Like
// holdExpired, doubt resolves toward promotion.
export function deviceHoldExpired(facts = {}) {
  const f = facts && typeof facts === "object" ? facts : {};
  return holdExpired({
    startedAt: f.startedAt,
    now: f.now,
    holdMaxMin: deviceCeilingMin(f),
  });
}

// True while the device lane holds the card to its own ceiling: it is pending
// and has been worked (any pending state but `none`).
export function deviceHolds(lanes) {
  const state = lanes?.[DEVICE_LANE];
  return !isTerminalLaneState(state) && laneKind(state) !== "none";
}

// A pending lane as a cap leaves it: `deferred:<why>` → `skipped:<why>` (it
// never got to run: memory pressure, low disk, another card's run, the betas
// still building), `retry:<why>` → `skipped:after-<why>` (its last attempt
// ended early, so that outcome isn't lost), anything else (`none`, `running`,
// an unknown token) → `skipped:hold-cap`.
export function cappedLaneState(state) {
  const s = str(state);
  const deferred = /^deferred:(.+)$/i.exec(s);
  if (deferred) return `skipped:${deferred[1]}`;
  const retry = /^retry:(.+)$/i.exec(s);
  if (retry) return `skipped:after-${retry[1]}`;
  return "skipped:hold-cap";
}

// The lanes as the report should show them: terminal ones as they are, still-
// pending ones as `skipped:<reason>`, or, at a cap, as cappedLaneState says.
// A device lane still at `none` at a cap never started: it doesn't hold the
// card, so the cap was holdMaxMin, not its ceiling (`skipped:not-started`).
// Nothing is ever reported `running`: every promotion either waited for the
// lanes or stopped them.
function reportLanes(lanes, reason) {
  const out = {};
  for (const lane of LANES) {
    const state = str(lanes?.[lane]) || "none";
    if (isTerminalLaneState(state)) out[lane] = state;
    else if (reason === "hold-cap" && lane === DEVICE_LANE && laneKind(state) === "none") {
      out[lane] = "skipped:not-started";
    } else if (reason === "hold-cap") out[lane] = cappedLaneState(state);
    else out[lane] = `skipped:${reason}`;
  }
  return out;
}

function promote(facts, reason) {
  return { action: "promote", reason, lanes: reportLanes(facts.lanes, reason) };
}

// The shell and browser lanes still pending once holdMaxMin has passed while
// the device lane holds the card: { <lane>: <the state the cap gives it> }.
// Empty before holdMaxMin, or when the device lane doesn't hold the card (the
// card itself is promoted at holdMaxMin then).
function releasedLanes(lanes, laneCapExpired) {
  const released = {};
  if (!laneCapExpired || !deviceHolds(lanes)) return released;
  for (const lane of HOLD_CAP_LANES) {
    if (!isTerminalLaneState(lanes?.[lane])) released[lane] = cappedLaneState(lanes?.[lane]);
  }
  return released;
}

// <out> with `released` added when there is any.
function withReleased(out, released) {
  return Object.keys(released).length > 0 ? { ...out, released } : out;
}

/**
 * The one thing the Testing sweep should do with this card now.
 * @param {object} facts see the header
 * @returns {{action: "skip"|"promote"|"hand-back"|"init"|"wait"|"work-lanes", reason: string,
 *   lanes?: Record<string,string>, pending?: string[], released?: Record<string,string>}}
 */
export function decide(facts = {}) {
  const f = facts && typeof facts === "object" ? facts : {};
  const prState = str(f.prState).toUpperCase();
  const head = str(f.headSha);
  const verifySha = str(f.verifySha);
  const reportSha = str(f.verifyReportSha);
  const ci = str(f.requiredCi).toLowerCase();
  const threads = f.openThreads == null ? null : count(f.openThreads);
  // The shell / browser lanes' cap, and the card's while the device lane
  // doesn't hold it.
  const laneCapExpired = holdExpired(f);
  const expired = deviceHolds(f.lanes) ? deviceHoldExpired(f) : laneCapExpired;
  // The shell / browser lanes past their cap while the device lane holds the
  // card: released on a wait as on work-lanes, so they keep their 60 minutes
  // while the card waits on CI or its threads.
  const released = releasedLanes(f.lanes, laneCapExpired);

  if (prState !== "OPEN") {
    const reason =
      prState === "MERGED" ? "pr-merged" : prState === "CLOSED" ? "pr-closed" : "pr-unknown";
    return { action: "skip", reason };
  }
  if (f.enabled !== true) return promote(f, "verification-off");
  if (!head) return expired ? promote(f, "hold-cap") : { action: "wait", reason: "head-unknown" };
  if (f.newFeedback === true) return promote(f, "feedback");

  const roundOpenForOtherHead = verifySha !== "" && verifySha !== head && reportSha !== verifySha;
  if (roundOpenForOtherHead) return { action: "hand-back", reason: "head-moved" };
  if (ci === "red") return { action: "hand-back", reason: "ci-red" };
  if (str(f.lastReviewSha) !== head) return { action: "hand-back", reason: "not-reviewed" };
  if (threads != null && threads > 0 && count(f.bounces) < count(f.bounceMax)) {
    return { action: "hand-back", reason: "threads" };
  }
  if (verifySha === "") return { action: "init", reason: "no-round" };
  if (verifySha !== head) return { action: "init", reason: "new-round" };

  if (ci !== "green") {
    return expired
      ? promote(f, "hold-cap")
      : withReleased({ action: "wait", reason: "ci-pending" }, released);
  }
  if (threads == null) {
    return expired
      ? promote(f, "hold-cap")
      : withReleased({ action: "wait", reason: "threads-unknown" }, released);
  }

  const pending = LANES.filter((lane) => !isTerminalLaneState(f.lanes?.[lane]));
  if (pending.length === 0) return promote(f, "lanes-done");
  if (expired) return promote(f, "hold-cap");
  // Past holdMaxMin only while the device lane holds the card: the shell and
  // browser lanes still go at their own cap.
  const still = pending.filter((lane) => !(lane in released));
  return withReleased({ action: "work-lanes", reason: "lanes-pending", pending: still }, released);
}

// ── CLI ─────────────────────────────────────────────────────────────────────

class UsageError extends Error {}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function parseFacts(raw) {
  let facts;
  try {
    facts = JSON.parse(raw);
  } catch {
    throw new UsageError("facts are not valid JSON");
  }
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) {
    throw new UsageError("facts must be a JSON object");
  }
  return facts;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== "decide") {
    process.stdout.write(
      "Usage: verify-decide.mjs decide [--facts <json>]  (facts on stdin otherwise)\n",
    );
    return cmd && cmd !== "--help" && cmd !== "-h" ? 2 : 0;
  }
  const { flags } = parseFlags(rest);
  const raw = flags.facts ?? (await readStdin());
  process.stdout.write(JSON.stringify(decide(parseFacts(raw))) + "\n");
  return 0;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
      process.exit(err instanceof UsageError || /^Missing value for --/.test(err.message) ? 2 : 1);
    },
  );
}
