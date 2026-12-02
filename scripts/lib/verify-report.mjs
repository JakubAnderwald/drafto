#!/usr/bin/env node
// Composes the verification report the factory posts when a card leaves the
// Testing column for In Test: one issue comment that merges what the
// verification lanes found into a verdict, an assessment and the steps the
// human still has to do by hand.
//
// Why this exists: the pre-In-Test Testing stage runs the card's test
// scenario in two locked-down lanes that can't post anything themselves: the
// shell lane (verify-lane.mjs, a --no-chrome claude session that runs
// targeted tests, curl checks against the preview and the macOS --preflight)
// and the browser lane (the `verify` kind of the Chrome runner, ADR-0051).
// Their stdout is all they hand back, and it can carry things that must never
// reach a public repo: the test account's password, the Vercel
// protection-bypass secret, the dev service-role key. This module is
// deterministic (no claude call, so composing can't fail on a session limit),
// and every byte of lane text it posts has been scanned and defanged.
// Verification is evidence, never a gate: the card is In Test whatever the
// report says (ADR-0053). factory-agent.sh's verify_promote is the caller; it
// composes the report before moving the card and posts it once afterwards.
//
// Lane output (each lane's status line comes last, outside any block;
// parseBlocks() in browser-report.mjs reads both formats):
//
//   <shell-dir>/shell-output.txt
//     <<<REPORT
//     …a markdown table, a **Summary:** line, an **Assessment:** paragraph…
//     REPORT>>>
//     <<<MANUAL
//     1. …a step for the human, with its expected result…
//     MANUAL>>>
//     shell=<ok|partial|blocked> verdict=<pass|warn|fail|none>
//
//   <browser-dir>/runner-output.txt — the browser runner's format: a REPORT
//     block whose table has a Result column (PASS / FAIL / WARN / SKIP) and a
//     **Summary:** line, then `browser=<…> verdict=<…>`.
//
// Lane states (bash passes them from the state file, the SHA already
// stripped): `reported[:<verdict>]`, `timeout`, `unavailable:<reason>`,
// `stale-branch`, `no-preview`, `skipped:<reason>`, `none`. A lane counts as
// reported only when its state says so AND its output ends in a valid status
// line: the verdict comes from that line (the state's own verdict is not
// used), and output without one is no result, as in browser-report.mjs.
// Reasons are free tokens; the common ones read as sentences (see REASONS),
// any other is shown as it is.
//
// The comment, in order:
//   1. Header and headline: PASS / WARN / FAIL — the worst verdict among the
//      lanes that reported (a `blocked` lane counts as at least WARN) — or
//      INCOMPLETE when none reported a verdict; "partial" when some checks
//      didn't run; "Evidence, not a gate: the card is now In Test."
//   2. A lane table: Repo & API (shell), Web (browser), iOS / Android, macOS.
//      The iOS / Android row is manual, and macOS is (it notes the shell
//      lane's --preflight results). When the device lane (ADR-0106) left a
//      device-output.json (--device-out), the iOS / Android row becomes an
//      "Android (emulator)" and an "iOS (simulator)" row with the lane's state,
//      verdict and a short note; a platform it didn't cover keeps the manual
//      text. The card waits in Testing until the device run ends or reaches
//      its ceiling (FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN), where it is stopped,
//      so this report reads the run as over: a platform still running in its
//      results reads as cut off, and no results follow in another comment.
//      With platforms.webViaShared (the
//      verification variant: web reached only through packages/shared/) the
//      Web row says so, since the PR has no apps/web/ files.
//   3. Assessment: each reported lane's Summary, then the shell lane's
//      Assessment paragraph.
//   4. Steps for you to do manually (deduplicated, at most MANUAL_MAX): the
//      shell lane's MANUAL steps, the browser's FAIL and SKIP rows when it
//      reported (one that didn't tried none of its steps), one line
//      per scenario section (iOS / Android and macOS ones on the beta when one
//      was dispatched; `### API` only when the shell lane didn't report or
//      stopped early, since it is that lane's), one line per affected platform the scenario has no
//      section for (a mobile line notes the device lane's verdict when it
//      ran that platform), and "run the Web steps by hand" when the browser lane
//      didn't report (for `skipped:already-run`, a pointer to the In Test
//      run's Browser run comment instead). The platform and Web lines, and the pointer to a
//      withheld lane's local report, are never cut by the cap.
//   5. Coverage gaps: --gaps (a {lane, token} entry reads as the token's
//      REASONS sentence; a {lane, reason} one as it is), every lane that
//      didn't report or was withheld, then --cr-note.
//   6. Each lane's full report in <details>; the body stays within
//      COMMENT_MAX_CHARS by truncating these first, pointing at the local file.
//      The Web lane's screenshots, when --browser-images gives its upload
//      record (evidence-upload.mjs, ADR-0096), go inside its <details> under
//      the steps that took them (evidence-embed.mjs); they are never cut, the
//      lane text is. Only a lane that reported and wasn't withheld shows any,
//      and the shell lane never does. The device lane's go inside its own
//      <details> (--device-images), by platform and flow.
//   7. The local evidence paths (they stay on the Mac mini; the repo is
//      public), for every lane that had nothing embedded, with why the Web
//      screenshots weren't published when an upload was tried; a lane whose
//      screenshots are embedded says so on a line of its own.
//   8. The two markers below, exactly once, as the last two lines.
//
// The device lane's follow-up comment (--kind device, composeDeviceReport): a
// run asked for on a card in In Test (the factory-device-run label) posts its
// rows, flows and screenshots on their own, under DEVICE_REPORT_MARKER and
// deviceShaMarker(<sha>, <runId>), so the feedback detectors skip it. A run
// from Testing has no follow-up: the verification report carries its rows,
// final-pass scenario rows and screenshots (--device-images).
//
// Secrets, per lane: the lane's whole output is scanned with browser-report's
// patterns, VERIFY_SECRET_PATTERNS, and three literals — the test account's
// password (--account-file, FACTORY_BROWSER_PASSWORD), the bypass secret
// (--bypass-file, VERCEL_AUTOMATION_BYPASS_SECRET) and the dev service-role
// key (--signin-key-file, DEV_SUPABASE_SERVICE_ROLE_KEY). A hit withholds only
// that lane's text, naming the pattern and never echoing the match. A secret
// file that can't be read withholds the lanes it guards (fail closed): the
// password guards both lanes, the bypass secret and the service-role key the
// shell lane. The device lane's text is scanned for its own account's password
// (--device-account-file, E2E_TEST_PASSWORD), which guards only that lane.
// Passing a file flag as "" says the lanes were never given that
// secret (e.g. no bypass secret is set up), so there is nothing of it to scan
// for; a flag left out entirely fails closed like an unreadable file. Every
// piece of lane, scenario and gap text is defanged, so nothing but this module
// can put a factory marker in the comment, and lane text can't open or close
// a <details> element or leave a code fence open. As a last check the
// finished body is scanned again, and a hit there replaces it with a minimal
// notice.
//
// CLI:
//   node verify-report.mjs render --issue <n> --pr <n> --sha <40-hex>
//        --scenario-file <f|""> --platforms '{"web":…,"mobile":…,"desktop":…[,"webViaShared":…]}'
//        --beta-lanes <csv> [--beta-reused '[{"id":…,"fromSha":…,"builds":[…]}]']
//        --shell-state <state> --shell-dir <dir|"">
//        --browser-state <state> --browser-dir <dir|"">
//        --gaps '[{"lane":…,"reason":…} | {"lane":…,"token":…}]' --cr-note <text|"">
//        --account-file <f|""> --bypass-file <f|""> --signin-key-file <f|"">
//        [--browser-images <upload.json|"">]
//        [--device-out <device-output.json|""> --device-account-file <f|"">
//         [--device-images <upload.json|"">]] [--device-state <state>]
//        --out <body-file>
//     (--device-state: the device lane's state from verify-decide; with no
//     device output for the commit the iOS / Android row says why. The run
//     is read as over whatever the state: the card left Testing only once it
//     ended or was stopped at its ceiling.)
//     Writes the comment body to --out and prints one JSON line
//     {verdict, withheld: {shell, browser[, device]}, secretHits,
//     images: {browser[, device]}} (the device keys only with --device-out;
//     images: how many screenshots the body embeds, per lane): verdict is
//     pass|warn|fail|incomplete; secretHits lists "<lane>:<pattern>" for each
//     match and "<lane>:<file>-unreadable" for each fail-closed file
//     ("body:<pattern>" when the final check tripped). --issue is validated
//     but not rendered: the comment is posted on that issue. A missing lane
//     output or scenario file is a coverage gap, not an error. Exit 0; 1 on
//     an I/O error writing --out; 2 on a usage error.
//   node verify-report.mjs render --kind device --issue <n> --pr <n> --sha <40-hex>
//        --device-out <device-output.json> --device-account-file <f|"">
//        [--device-images <upload.json|"">] [--run-ended 0|1] --out <body-file>
//     The device lane's follow-up comment (--run-ended 1: the run is over, so a
//     platform its scenario session never finished reads as cut off, not as
//     still running). Prints {verdict, withheld: {device},
//     secretHits, images: {device}}. Exit 1 when --device-out can't be read
//     or is for another commit.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  COMMENT_MAX_CHARS,
  MIN_PASSWORD_SCAN_LENGTH,
  RUNNER_OUTPUT_FILE,
  defangReport,
  lastBlock,
  literalForms,
  parseBlocks,
  parseEnvValues,
  parseRunnerOutput,
  scanForSecrets,
} from "./browser-report.mjs";
import {
  DEVICE_PLATFORMS,
  deviceEvidenceRunId,
  evidenceSection,
  readUpload,
  reasonSentence,
} from "./evidence-embed.mjs";
import {
  extractScenarioSections,
  reusedBetaNote,
  reusedBuildsText,
  shapePlatforms,
  shapeReusedBetas,
} from "./factory-bundle.mjs";
import { isMainModule } from "./is-main.mjs";
import { FENCE_LINE, closeFences, fenceStep } from "./markdown-fence.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { parseResultTable, splitRow } from "./result-table.mjs";

export { parseResultTable, splitRow };

export const VERIFY_REPORT_MARKER = "<!-- drafto-factory-verify-report -->";
export const VERIFY_SHA_MARKER_PREFIX = "drafto-factory-verify-sha:";
export const SHELL_OUTPUT_FILE = "shell-output.txt";
export const DEVICE_OUTPUT_FILE = "device-output.json";
export const DEVICE_REPORT_MARKER = "<!-- drafto-factory-device-report -->";
export const DEVICE_SHA_MARKER_PREFIX = "drafto-factory-device-sha:";
export const BROWSER_OUTPUT_FILE = RUNNER_OUTPUT_FILE;
export const MANUAL_MAX = 25;
export { COMMENT_MAX_CHARS };

const HEADER = "🏭 **Verification before In Test**";
const EVIDENCE_LINE = "Evidence, not a gate: the card is now In Test.";
const FULL_SHA = /^[0-9a-f]{40}$/;
const POSITIVE_INT = /^[1-9][0-9]*$/;
const SHELL_STATUS_LINE = /^shell=(ok|partial|blocked) verdict=(pass|warn|fail|none)$/;
const VERDICT_RANK = { pass: 1, warn: 2, fail: 3 };
const SUMMARY_MAX = 600;
const ASSESSMENT_MAX = 2000;
const GAPS_MAX = 20;
const MANUAL_ITEM_MAX = 1000;
export const MOBILE_HEADING = /\b(ios|android|mobile|iphone|ipad)\b/i;
const DESKTOP_HEADING = /\b(macos|mac|desktop)\b/i;
// The scenario's API-response checks, which the shell lane runs (ADR-0053).
// Matched on the plain label, so `### **API**` or `### API checks` count too.
const API_HEADING = /^api\b/i;
// ADR-0073's scenario sections: the runner's files, and the shell lane's live tests.
const FIXTURES_HEADING = /^fixtures\s*$/i;
const LIVE_TESTS_HEADING = /^live tests\s*$/i;
// Scenario sections that are notes, not steps.
const NOT_STEPS_HEADING = /(\bnot|n't)\s+(manually\s+)?testable\b|\buntestable\b/i;

export function verifyShaMarker(sha) {
  return `<!-- ${VERIFY_SHA_MARKER_PREFIX}${sha} -->`;
}

export function deviceShaMarker(sha, runId) {
  return `<!-- ${DEVICE_SHA_MARKER_PREFIX}${sha}:${runId} -->`;
}

const LANES = {
  shell: {
    label: "Repo & API (shell)",
    short: "Repo & API",
    file: SHELL_OUTPUT_FILE,
    guardedBy: ["password", "bypass", "signinKey"],
  },
  browser: {
    label: "Web (browser)",
    short: "Web",
    file: BROWSER_OUTPUT_FILE,
    guardedBy: ["password"],
  },
  // ADR-0106: Maestro on an Android emulator and an iOS simulator, run by a
  // supervisor (no claude session), signed in to its own dev account.
  device: {
    label: "Devices (Maestro)",
    short: "Devices",
    file: DEVICE_OUTPUT_FILE,
    guardedBy: ["devicePassword"],
  },
};

// Each secret file: its literal's hit name, and how an unreadable one reads.
const SECRET_SOURCES = {
  password: { hit: "password", unreadable: "account-file-unreadable", file: "account file" },
  bypass: {
    hit: "bypass-secret",
    unreadable: "bypass-file-unreadable",
    file: "bypass secret file",
  },
  signinKey: {
    hit: "service-role-key",
    unreadable: "signin-key-file-unreadable",
    file: "sign-in key file",
  },
  devicePassword: {
    hit: "device-password",
    unreadable: "device-account-file-unreadable",
    file: "device account file",
  },
};

// On top of browser-report's SECRET_PATTERNS: the shell lane runs a terminal,
// so it can also print a header dump (it holds the Vercel bypass secret in a
// curl config), a new-format Supabase secret key, a Sentry or GitHub token,
// or an env assignment.
export const VERIFY_SECRET_PATTERNS = Object.freeze([
  ["bypass-header", /x-vercel-protection-bypass/i],
  ["bypass-cookie-header", /x-vercel-set-bypass-cookie/i],
  ["supabase-secret-key", /\bsb_secret_[A-Za-z0-9_-]{8,}/],
  ["sentry-token", /\bsntry[su]_[A-Za-z0-9+/=_-]{16,}/],
  ["github-token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  [
    "env-secret",
    /\b[A-Z][A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|SERVICE_ROLE_KEY|AUTH_KEY)[A-Z0-9_]*\s*=\s*["']?[^\s"'$]{6,}/,
  ],
]);

// Reason tokens that read better as a sentence; any other is shown as is.
const REASONS = {
  memory: "deferred under memory pressure",
  disk: "deferred: low disk space",
  paused: "the factory was paused",
  off: "the lane is switched off",
  "hold-cap": "the hold cap was reached first",
  attempts: "out of attempts",
  "session-limit": "the Claude session limit was reached",
  chrome: "this Mac mini's Chrome wasn't connected to Claude in Chrome",
  "auth-expired": "the Vercel sign-in in the Mac mini's Chrome has expired",
  "signin-failed": "the one-time sign-in link didn't sign the runner in",
  account: "the test account file is missing or unusable",
  "no-bypass-secret": "no Vercel protection-bypass secret is set up",
  guard: "the lane's guard hook didn't load",
  install: "installing dependencies failed",
  "no-scenario": "there was no test scenario for this commit",
  "no-web-steps": "the scenario has no Web steps",
  // The shell lane's own tokens (verify-lane.mjs, factory-agent.sh's
  // verify_shell_work).
  busy: "another card's verification run held the lane",
  "lane-paused": "the verification lane was paused",
  error: "it exited with an error on every attempt",
  "no-result": "it finished without a result on every attempt",
  lost: "its supervisor died before it reported",
  "claude-missing": "the claude CLI wasn't found on the Mac mini",
  "pnpm-missing": "pnpm wasn't found on the Mac mini",
  "curl-missing": "curl wasn't found on the Mac mini",
  "perl-missing": "perl (the guard's timeout wrapper) wasn't found on the Mac mini",
  "nice-missing": "nice wasn't found on the Mac mini",
  "prompt-missing": "the lane's prompt file is missing",
  // A run's own fact, sent as a coverage gap token (verify-lane.mjs's runGaps):
  // the browser runner held the shared sign-in lease past the lane's wait.
  "signin-busy":
    "the browser runner was signing in as the same test account for longer than the lane could wait (the sign-in lease), so the lane had no preview session and its signed-in API checks didn't run",
  // A shell attempt that ended without a result, then the hold cap came
  // before another one (verify-decide.mjs maps retry:<why> to after-<why>).
  "after-error": "its run exited with an error, and the hold cap came before another attempt",
  "after-no-result": "its run ended without a result, and the hold cap came before another attempt",
  "after-lost": "its supervisor died, and the hold cap came before another attempt",
  "after-terminated":
    "its run was stopped from outside, and the hold cap came before another attempt",
  "after-stopped":
    "its run was stopped when the card left Testing, and the hold cap came before another attempt",
  // The Testing sweep's own tokens (factory-agent.sh, verify-decide.mjs).
  "not-built": "this lane isn't built yet",
  "lane-off": "the lane is switched off (FACTORY_VERIFY_LANES)",
  "verification-off": "verification is switched off (FACTORY_VERIFY=0)",
  feedback: "new feedback on the issue cut verification short",
  // The browser lane's own tokens (factory-agent.sh: verify_browser_work and
  // browser_run's verify kind).
  "not-web": "the PR's diff touches neither the web app (apps/web/) nor packages/shared/",
  "browser-off":
    "the browser runner's verify kind is switched off (FACTORY_BROWSER, FACTORY_BROWSER_KINDS)",
  "already-run":
    "the In Test browser run already reported on this commit, so this round didn't run the Web steps again (see its Browser run comment on the issue)",
  "chrome-not-running": "Chrome wasn't running on the Mac mini",
  "runner-disabled":
    "the browser runner is turned off until an operator resets it (factory:browser-reset)",
  "signin-key": "the dev sign-in key file is missing or unusable",
  "signin-mint": "the one-time sign-in link couldn't be minted",
  preflight: "the browser runner's pre-run check failed",
  "runner-start": "the browser runner couldn't be started",
  "runner-error": "the browser runner failed on its last attempt",
  malformed: "the runner's output had no status line, so its result can't be trusted",
};

// ── small text helpers ──────────────────────────────────────────────────────

// obj[key] for the object's own keys only: lane states, reasons and verdicts
// are strings from outside, and "constructor" must not find a prototype member.
function own(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

// Untrusted text, made safe to post: no factory markers (defangReport), and no
// <details> / <summary> tag — even a truncated one — that could close a lane's
// collapsed report early or fold the rest of the comment into one of its own.
function defang(text) {
  return defangReport(text).replace(/<(\/?)(details|summary)/gi, "&lt;$1$2");
}

// One line of untrusted text for prose: whitespace collapsed, capped, defanged.
function inline(text, max = 300) {
  let s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) s = `${sliceSafe(s, max - 1)}…`;
  return defang(s);
}

// Same, safe inside a table cell.
function cell(text, max) {
  return inline(text, max).replace(/\|/g, "\\|");
}

// Bold-safe: no emphasis or code markers that would break `**…**`.
function plainLabel(text, max = 80) {
  return inline(String(text ?? "").replace(/[*_`]/g, ""), max);
}

// A local path from bash: kept copy-pasteable (the factory checkout's own
// `drafto-factory/` stays intact), but on one line, out of code spans and HTML,
// and unable to spell a marker (`drafto-factory-…`).
function pathText(p) {
  return String(p ?? "")
    .replace(/[\r\n`]/g, "")
    .replace(/</g, "&lt;")
    .replace(/drafto-factory-/gi, (m) => `${m.slice(0, 6)}​${m.slice(6)}`);
}

function reasonText(token) {
  const t = String(token ?? "").trim();
  if (!t) return "";
  return own(REASONS, t) ?? inline(t, 120);
}

function worst(verdicts) {
  let best = null;
  for (const v of verdicts) {
    const rank = own(VERDICT_RANK, v);
    if (rank && (!best || rank > VERDICT_RANK[best])) best = v;
  }
  return best;
}

// The first <n> characters, never ending on half a surrogate pair.
function sliceSafe(text, n) {
  const cut = text.slice(0, Math.max(0, n));
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// ── code fences ─────────────────────────────────────────────────────────────
// Lane text is model output: a fence it leaves open would turn the rest of the
// comment into code. markdown-fence.mjs tracks fences by CommonMark's rule.

// <text> cut to at most <max> characters, the closer of a fence the cut left
// open included.
function cutWithin(text, max) {
  let n = Math.max(0, max);
  for (;;) {
    const closed = closeFences(sliceSafe(text, n));
    if (closed.length <= max || n === 0) return closed;
    n -= closed.length - max;
  }
}

// A soft cap for one section: cut to <max> and mark the cut with "…". The
// caller closes fences.
function capText(text, max) {
  if (text.length <= max) return text;
  return `${sliceSafe(text, max - 1).trimEnd()}…`;
}

// ── lane parsing ────────────────────────────────────────────────────────────

export function parseShellOutput(text) {
  const { blocks, status } = parseBlocks(text, {
    blocks: ["REPORT", "MANUAL"],
    statusLine: SHELL_STATUS_LINE,
  });
  return {
    status: status ? status[1] : "malformed",
    verdict: status ? status[2] : "none",
    report: lastBlock(blocks, "REPORT"),
    manual: lastBlock(blocks, "MANUAL"),
  };
}

// "<kind>[:<detail>]" → { kind, detail }. Empty means "none".
export function parseLaneState(raw) {
  const s = String(raw ?? "").trim() || "none";
  const i = s.indexOf(":");
  return {
    kind: (i === -1 ? s : s.slice(0, i)).toLowerCase(),
    detail: i === -1 ? "" : s.slice(i + 1).trim(),
  };
}

// parseResultTable / splitRow live in result-table.mjs, so browser-report.mjs
// can use them without importing this module back (it imports browser-report).

// The paragraph after a `**Label:**` line (the rest of that line included), as
// lines, or null. It ends at a blank line (with multi, blank lines are kept
// and only what follows ends it), the next `**Label:**` line, a heading or a
// table. A list item that starts with a bold label ("- **Step 4:** …") is
// content, not the next label.
function labelled(report, label, { multi = false } = {}) {
  const lines = String(report ?? "").split(/\r?\n/);
  const re = new RegExp(`^\\s*(?:[-*]\\s+)?\\*\\*${label}(?::\\*\\*|\\*\\*:)\\s*(.*)$`, "i");
  const start = lines.findIndex((l) => re.test(l));
  if (start === -1) return null;
  const out = [];
  const first = re.exec(lines[start])[1].trim();
  if (first) out.push(first);
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      if (!multi && out.length) break;
      if (out.length) out.push("");
      continue;
    }
    if (/^\s*\*\*[^*\n]{1,60}?(?::\*\*|\*\*:)/.test(l)) break;
    if (/^\s*#{1,6}\s/.test(l) || /^\s*\|/.test(l)) break;
    out.push(l.trimEnd());
  }
  while (out.length && !out.at(-1)) out.pop();
  return out.length ? out : null;
}

// A MANUAL block → items [{ first, rest }]. A new item starts at a list
// marker in the first two columns, outside fenced blocks; anything else
// continues the current item.
export function parseManualList(text) {
  const items = [];
  let cur = null;
  let fence = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m =
      fence === null && !FENCE_LINE.test(line) && /^ ?(?:\d+[.)]|[-*+])\s+(.*\S)\s*$/.exec(line);
    fence = fenceStep(fence, line);
    if (m) {
      if (cur) items.push(cur);
      cur = { first: m[1], rest: [] };
    } else if (cur) {
      cur.rest.push(line);
    } else if (line.trim()) {
      cur = { first: line.trim(), rest: [] };
    }
  }
  if (cur) items.push(cur);
  for (const item of items) {
    while (item.rest.length && !item.rest.at(-1).trim()) item.rest.pop();
  }
  return items;
}

// ── secrets ─────────────────────────────────────────────────────────────────

function isSecret(v) {
  return typeof v === "string" && v !== "";
}

// Pattern and literal hits in <text>, by name, never the matched text.
export function scanLaneText(text, secrets = {}) {
  const s = String(text ?? "");
  const hits = scanForSecrets(s, {
    password: isSecret(secrets.password) ? secrets.password : undefined,
  });
  for (const [name, re] of VERIFY_SECRET_PATTERNS) {
    if (re.test(s)) hits.push(name);
  }
  for (const key of ["bypass", "signinKey", "devicePassword"]) {
    const v = secrets[key];
    if (!isSecret(v) || v.length < MIN_PASSWORD_SCAN_LENGTH) continue;
    if (literalForms(v).some((form) => s.includes(form))) hits.push(SECRET_SOURCES[key].hit);
  }
  return hits;
}

// The value of <key> in a KEY=VALUE secret file, or null when the file can't
// be read or has no non-empty value for it. Never throws, never logs a value.
export function readSecretValue(file, key) {
  if (!file) return null;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const v = parseEnvValues(text, [key])[key];
  return isSecret(v) ? v : null;
}

// ── lanes ───────────────────────────────────────────────────────────────────

function describeState(state) {
  switch (state.kind) {
    case "timeout":
      return "timed out before it reported";
    case "unavailable":
      return state.detail ? `unavailable: ${reasonText(state.detail)}` : "unavailable";
    case "stale-branch":
      return "the PR branch predates the preview sign-in route; update the branch from main";
    case "no-preview":
      return "no Vercel preview was ready for this commit";
    case "waiting-preview":
      // Non-terminal (the browser lane's preview wait); verify-decide turns it
      // into skipped:<reason> at promotion, so only a fail-open promotion
      // shows it.
      return "was still waiting for this commit's Vercel preview";
    case "skipped":
      return state.detail ? `skipped: ${reasonText(state.detail)}` : "skipped";
    case "none":
      return "didn't run";
    default:
      return `unrecognised state \`${inline(state.kind, 40).replace(/`/g, "")}\``;
  }
}

const STATE_STATUS = {
  timeout: "timed out",
  unavailable: "unavailable",
  "stale-branch": "skipped",
  "no-preview": "skipped",
  "waiting-preview": "not run",
  skipped: "skipped",
  none: "not run",
};

const RUNNER_STATUS_REASON = {
  unavailable: "chrome",
  "auth-expired": "auth-expired",
  "signin-failed": "signin-failed",
};

// secrets[k]: the literal; "" when the lanes were never given it; null (or
// absent) when its file couldn't be read.
function buildLane(key, input, secrets, { notNeeded = false } = {}) {
  const meta = LANES[key];
  const state = parseLaneState(input?.state);
  const dir = typeof input?.dir === "string" ? input.dir : "";
  // An empty output file is no output: nothing to scan, show or withhold.
  const text = typeof input?.text === "string" && input.text.trim() ? input.text : null;
  const parsed =
    text == null ? null : key === "shell" ? parseShellOutput(text) : parseRunnerOutput(text);
  const localFile = dir ? path.join(dir, meta.file) : "";

  let unreadable = [];
  let hits = [];
  if (text != null) {
    unreadable = meta.guardedBy.filter((k) => secrets[k] !== "" && !isSecret(secrets[k]));
    hits = scanLaneText(text, secrets);
  }

  const lane = {
    key,
    meta,
    state,
    dir,
    localFile,
    text,
    parsed,
    withheld: unreadable.length > 0 || hits.length > 0,
    unreadable,
    hits,
    reported: false,
    notNeeded: false,
    earlierRun: false,
    status: own(STATE_STATUS, state.kind) ?? "unknown",
    runStatus: null,
    verdict: "none",
    effective: null,
    gap: null,
  };

  const runStatus = parsed?.status ?? "malformed";
  const runnerReason = own(RUNNER_STATUS_REASON, runStatus);
  if (state.kind !== "reported") {
    if (notNeeded) {
      lane.notNeeded = true;
      lane.status = "not needed";
    } else {
      lane.gap = describeState(state);
      // The In Test run's report for this commit is on the issue
      // (factory-agent.sh checks for it): still a gap, since its result never
      // reaches here, but the manual step points at it (EARLIER_RUN_STEP).
      lane.earlierRun =
        key === "browser" &&
        state.kind === "skipped" &&
        state.detail.toLowerCase() === "already-run";
    }
  } else if (runnerReason) {
    lane.status = "no result";
    lane.gap = `unavailable: ${reasonText(runnerReason)}`;
  } else if (runStatus === "malformed") {
    // Same rule as browser-report.mjs: no status line, no result.
    lane.status = "no result";
    lane.gap =
      text == null
        ? "its output is missing or empty, so there is no result to trust"
        : "its output has no status line, so its result isn't trusted";
  } else {
    lane.reported = true;
    lane.runStatus = runStatus;
    lane.verdict = parsed.verdict;
    if (runStatus === "partial") {
      lane.status = "ran (partial)";
      lane.gap = "ran only part of its checks; see its report";
    } else if (runStatus === "blocked") {
      lane.status = "stopped (blocked)";
      lane.gap = "stopped early on purpose (it refused a step); see its report";
    } else {
      lane.status = "ran";
    }
    lane.effective =
      runStatus === "blocked" ? worst(["warn", lane.verdict]) : worst([lane.verdict]);
  }
  return lane;
}

function withheldWhy(lane) {
  const parts = [];
  if (lane.hits.length) parts.push(`matched ${lane.hits.join(", ")}`);
  if (lane.unreadable.length) {
    const files = lane.unreadable.map((k) => SECRET_SOURCES[k].file).join(", ");
    parts.push(`couldn't read the ${files}, so the secret scan can't be trusted`);
  }
  return parts.join("; ");
}

function withheldNotice(lane) {
  const where = lane.localFile ? ` The local copy is at \`${pathText(lane.localFile)}\`.` : "";
  return `Withheld: ${withheldWhy(lane)}.${where}`;
}

// ── the device lane (ADR-0106) ──────────────────────────────────────────────
// Its output is device-output.json, written by the lane's supervisor, not a
// model; it is still shaped here field by field, and every string it shows
// (flow names, failure lines, state reasons) is scanned and defanged like the
// other lanes' text.

const DEVICE_VERDICT_RANK = { PASS: "pass", FAIL: "fail", ERROR: "warn" };
const DEVICE_STATUS = {
  done: "ran",
  running: "running",
  unavailable: "unavailable",
  failed: "failed",
  stopped: "stopped",
};
const DEVICE_FLOWS_MAX = 40;
const DEVICE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// The running notes for a row: only the follow-up (composeDeviceReport) can
// show a platform still running, and passes its own. The verification report
// reads every run as over (composeVerifyReport), so none of its platforms is
// running; these are a plain fallback that promises nothing.
const DEVICE_RUNNING_NOTES = { note: "running", scenario: "scenario steps still running" };

// device-lane.mjs's state reasons (unavailable:<r>, failed:<r>, stopped:<r>).
const DEVICE_REASONS = {
  "no-account": "the device lane's dev account file is missing or unusable",
  java: "the installed JDK isn't one gradle can run on (17–24)",
  "no-simulator": "no iOS simulator is set up for the lane",
  "no-keystore": "the Android debug keystore is missing",
  "no-avd": "the lane's Android emulator (AVD) is missing",
  "artifact-not-dev": "the build wasn't a dev-only build, so nothing was installed",
  "env-not-dev": "the build's env files weren't dev-only, so nothing was built",
  prepare: "preparing the build root failed",
  "install-deps": "installing dependencies failed",
  prebuild: "the native prebuild failed",
  "prebuild-timeout": "the native prebuild timed out",
  pods: "installing CocoaPods failed",
  build: "the build failed",
  "build-timeout": "the build timed out",
  boot: "the device didn't boot",
  "boot-timeout": "the device didn't boot in time",
  install: "installing the app on the device failed",
  timeout: "the run hit its time limit",
  "host-stall": "the host stalled",
  error: "the supervisor hit an unexpected error",
  "beta-build": "a beta build needed the Mac mini",
  memory: "the Mac mini ran short of memory",
  "head-moved": "the PR's head moved",
  "pr-closed": "the PR was closed or merged",
  "left-column": "the card left Testing and In Test",
  stop: "it was stopped by hand",
  "platforms-unknown": "the PR's changed files couldn't be read",
  "pr-unreadable": "the PR couldn't be read",
  "fetch-failed": "fetching the PR's head failed",
  "start-failed": "starting the run failed",
  "start-error": "starting the run failed",
  signal: "it was stopped",
  "hold-cap": "the card reached the device lane's ceiling (`FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN`)",
  "decide-error": "the card was promoted after its Testing decision failed",
  // shapeDevicePlatform: a platform still running when the run ended.
  "cut-off": "the run ended before this platform finished",
};

function deviceReason(token) {
  const t = String(token ?? "").trim();
  if (!t) return "";
  return own(DEVICE_REASONS, t) ?? reasonText(t);
}

// Why the lane waited (deferred:<r>, reported at promotion as skipped:<r>).
const DEVICE_WAITS = {
  "beta-build": "a beta build was running",
  busy: "another card's device run held the lane",
  memory: "the Mac mini was short of memory",
  disk: "the disk was short of space",
  stopping: "an earlier run was still shutting down",
};

// Why the factory stopped a run (stopped:<r>, retry:stopped-<r>).
const DEVICE_STOPS = {
  "ci-red": "the card went back to In Review for a red check",
  "not-reviewed": "the card went back to In Review for its code review",
  threads: "the card went back to In Review for open review threads",
  feedback: "the card rolled back for feedback",
  "verification-off": "verification was switched off",
  conflict: "the card went back to In Review to resolve a merge conflict",
  "hold-cap": "the card reached the device lane's ceiling (`FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN`)",
  "decide-error": "the card was promoted after its Testing decision failed",
};

function deviceEndText(token) {
  const t = String(token ?? "").trim();
  const stopped = /^stopped-(.+)$/.exec(t);
  if (stopped)
    return `it was stopped: ${own(DEVICE_STOPS, stopped[1]) ?? deviceReason(stopped[1])}`;
  if (t === "lost") return "its supervisor was lost";
  return deviceReason(t);
}

// A lane still pending when the card was promoted: the card waits in Testing
// for the device run until it ends or reaches the lane's ceiling
// (FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN, verify-decide). There the factory stops
// it (skipped:hold-cap), and reports a lane that was waiting as skipped:<why>
// and one that had to run again as skipped:after-<why>. A lane that never
// started (still `none`) doesn't hold the card, so it can only reach the
// ordinary hold cap (skipped:not-started). Nothing runs from In Test
// afterwards, so no note promises results in another comment.
const DEVICE_CEILING = "its ceiling (`FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN`)";
export const DEVICE_HOLD_CAP_NOTE = `the device lane didn't finish before ${DEVICE_CEILING} and was stopped`;
export const DEVICE_NOT_STARTED_NOTE =
  "the device lane hadn't started when the card reached its hold cap (`FACTORY_VERIFY_HOLD_MAX_MIN`)";
// The fail-open promotion after a broken decision (bash's verify_sweep_card)
// reports every pending lane as skipped:decide-error and stops a run in
// flight, so the note fits a run it stopped and a lane that never started.
export const DEVICE_DECIDE_ERROR_NOTE = `the device lane didn't finish: ${DEVICE_STOPS["decide-error"]}`;
const DEVICE_IN_FOLLOWUP =
  "the device run's results are already on this issue, in the device lane's own comment";

// A lane that was waiting at its ceiling (deferred:<why>, reported as skipped:<why>).
function deviceNotStartedNote(detail) {
  return `the device lane didn't start before its ceiling (${own(DEVICE_WAITS, detail) ?? deviceReason(detail)})`;
}

// A run that had to run again at its ceiling (retry:<why>, reported as
// skipped:after-<why>).
function deviceRetryNote(detail) {
  return `${deviceRetryText(detail)} and didn't run again before its ceiling`;
}

/**
 * The device lane's state as decide reported it (--device-state), as a note
 * for the iOS / Android row when there is no device output for the commit:
 * why the lane has no results. null when there is nothing to add (the lane
 * off, not applicable, or with nothing to explain).
 */
export function deviceStateNote(token) {
  const { kind, detail } = parseLaneState(typeof token === "string" ? token : "");
  // The run is over by the time this report is composed (verify-decide never
  // promotes with the lane running), so a running state is a run cut off.
  if (kind === "running") return "the device run was cut off before it recorded any results";
  if (kind === "timeout" && detail === "host-stall") {
    return "the device run stopped: the host stalled (the Mac mini slept or froze past the run's deadline)";
  }
  if (kind === "timeout") return "the device run hit its time limit";
  if (kind === "unavailable")
    return `the device lane couldn't run: ${deviceReason(detail) || "no reason given"}`;
  // Still pending: read as it is reported at the ceiling (skipped:<why>,
  // skipped:after-<why>).
  if (kind === "retry") return deviceRetryNote(detail);
  if (kind === "deferred") return deviceNotStartedNote(detail);
  if (kind !== "skipped") return null;
  if (["lane-off", "not-built", "verification-off", "not-applicable", ""].includes(detail)) {
    return null;
  }
  // Results already posted as the follow-up comment (bash's
  // verify_compose_report): pointed at, not repeated.
  if (detail === "in-followup") return DEVICE_IN_FOLLOWUP;
  // The card reached the lane's ceiling: a run in flight was stopped there.
  if (detail === "hold-cap") return DEVICE_HOLD_CAP_NOTE;
  // The lane never started before the card's ordinary hold cap.
  if (detail === "not-started") return DEVICE_NOT_STARTED_NOTE;
  // The card was promoted after its Testing decision failed.
  if (detail === "decide-error") return DEVICE_DECIDE_ERROR_NOTE;
  if (own(DEVICE_WAITS, detail)) return deviceNotStartedNote(detail);
  if (detail === "attempts")
    return "the device lane didn't run: its attempts for this commit were spent";
  if (own(DEVICE_STOPS, detail)) return `the device run was stopped: ${DEVICE_STOPS[detail]}`;
  const after = /^after-(.+)$/.exec(detail);
  if (after) return deviceRetryNote(after[1]);
  // A stop that sticks (by hand, a signal, the card dragged out).
  const stopped = /^stopped-(.+)$/.exec(detail);
  if (stopped) return `the device run was stopped: ${deviceStopText(stopped[1])}`;
  return `the device lane didn't run (${deviceEndText(detail)})`;
}

function deviceStopText(reason) {
  return own(DEVICE_STOPS, reason) ?? deviceReason(reason);
}

// A run that has to run again: one that gave way to a beta build or memory
// pressure waited, it didn't fail.
function deviceRetryText(detail) {
  if (own(DEVICE_WAITS, detail)) return `the device run gave way (${DEVICE_WAITS[detail]})`;
  return `the device run ended early (${deviceEndText(detail)})`;
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/)[0];
}

function shapeDeviceFlow(raw) {
  const f = raw !== null && typeof raw === "object" ? raw : {};
  return {
    name: typeof f.name === "string" && f.name.trim() ? f.name : "(unnamed flow)",
    status: own(DEVICE_VERDICT_RANK, f.status) ? f.status : "ERROR",
    durationS: Number.isFinite(f.durationS) ? Math.max(0, Math.round(f.durationS)) : null,
    failure: typeof f.failure === "string" && f.failure.trim() ? f.failure : null,
    // A scenario final-pass row the supervisor actually ran (device-scenario.mjs).
    dispatched: f.dispatched === true,
    // A scenario final-pass row, run or rejected (device-scenario.mjs).
    scenario: f.scenario === true,
    // A sequence's steps (device-scenario.mjs runSequence): a flow or a
    // probe each, with its status, the expectation's result and a short
    // excerpt of the filtered output. The full output stays in the file.
    steps: Array.isArray(f.steps) ? f.steps.slice(0, DEVICE_STEPS_MAX).map(shapeDeviceStep) : [],
  };
}

const DEVICE_STEPS_MAX = 20;
const DEVICE_STEP_STATUSES = new Set(["PASS", "FAIL", "ERROR", "NOT RUN"]);

function shapeDeviceStep(raw) {
  const st = raw !== null && typeof raw === "object" ? raw : {};
  const text = (v, max) =>
    typeof v === "string" && v.trim() ? capText(firstLine(v).trim(), max) : null;
  return {
    kind: st.kind === "probe" ? "probe" : "flow",
    label: text(st.label, 160) ?? "(unnamed step)",
    status: DEVICE_STEP_STATUSES.has(st.status) ? st.status : "ERROR",
    detail: text(st.detail, 200),
    excerpt: st.kind === "probe" ? text(st.excerpt, 200) : null,
  };
}

// One step line under a sequence's row: "probe xattr Documents/x → "y"
// present: PASS", then the excerpt. Untrusted text: inline() defangs it.
// Backticks are dropped from all three, so the excerpt's code span can't be
// opened early or left open.
// Control and format characters (bidi overrides, zero-width), and line and
// paragraph separators: a step's label and expectation are the session's
// words, and a bidi override would reorder the supervisor's status after it.
// The validator refuses them (device-probes.mjs textProblem); this is the
// report's own guard.
const UNPRINTABLE_GLOBAL_RE = /[\p{C}\p{Zl}\p{Zp}]/gu;

function deviceStepLine(st) {
  const plain = (t, max) =>
    inline(
      String(t ?? "")
        .replace(/\s+/g, " ")
        .replace(UNPRINTABLE_GLOBAL_RE, ""),
      max,
    ).replace(/`/g, "");
  const detail = st.detail ? ` → ${plain(st.detail, 200)}` : "";
  const excerpt = st.excerpt ? ` (\`${plain(st.excerpt, 200)}\`)` : "";
  return `  - ${plain(st.label, 160)}${detail}: ${st.status}${excerpt}`;
}

// Whether a platform is in its scenario session (phase b): device-lane.mjs
// keeps it running, phase "scenario", until the session ends. A record that
// says done while its session runs, or before a planned one has started, is
// read as running too: phase (a)'s verdict isn't the platform's until then.
// A platform that ended otherwise (failed, stopped, unavailable) keeps its state.
function inScenarioSession(v, kind) {
  if (kind !== "done" && kind !== "running") return false;
  if (v.scenarioState === "running" || v.phase === "scenario") return true;
  return kind === "done" && v.scenarioPlanned === true && typeof v.scenarioState !== "string";
}

// A final-pass row of the scenario session, by what device-scenario.mjs sets
// on it, never by its name: a repo flow's file can be named `scenario: …`
// too. dispatched counts for an output written before rows carried scenario
// (only final-pass rows ever had it).
function isScenarioFlow(f) {
  return f.scenario || f.dispatched;
}

// device-lane.mjs's platformVerdict: the worst flow's status, ERROR for none.
function flowsVerdict(flows) {
  const statuses = flows.map((f) => f.status);
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.includes("ERROR")) return "ERROR";
  return statuses.length ? "PASS" : "ERROR";
}

// <ended>: the run is over (buildDeviceLane). A platform still in its session
// then is one whose supervisor died before runPlatform recorded the platform
// as done (no one rewrites device-output.json after that), or an older
// output. Its repo flows are finished, so it reads as done. A session that
// had saved how it ended (a terminal scenarioState) keeps that, with its
// rows and verdict; one that hadn't is cut off, and only the repo flows'
// rows and verdict count, never a final pass it left half done. A platform
// still running that never reached its session (one not yet started, or in
// its repo flows) reads stopped: no results follow for it.
function shapeDevicePlatform(v, ended = false) {
  const parsed = parseLaneState(typeof v.state === "string" ? v.state : "");
  const inSession = inScenarioSession(v, parsed.kind);
  const sessionEnded = typeof v.scenarioState === "string" && v.scenarioState !== "running";
  const scenarioRunning = inSession && !ended;
  const cutOff = inSession && ended && !sessionEnded;
  const stoppedUnfinished = ended && !inSession && parsed.kind === "running";
  const kind = scenarioRunning
    ? "running"
    : inSession
      ? "done"
      : stoppedUnfinished
        ? "stopped"
        : parsed.kind;
  const detail = inSession ? "" : stoppedUnfinished ? "cut-off" : parsed.detail;
  const b = v.build !== null && typeof v.build === "object" ? v.build : null;
  const allFlows = Array.isArray(v.flows) ? v.flows.map(shapeDeviceFlow) : [];
  // While the session runs, or once it is cut off, its final pass's rows
  // (saved as they run) aren't results: only the repo flows show.
  const flows = scenarioRunning || cutOff ? allFlows.filter((f) => !isScenarioFlow(f)) : allFlows;
  const verdict = cutOff
    ? flowsVerdict(flows)
    : kind === "done" && own(DEVICE_VERDICT_RANK, v.verdict)
      ? v.verdict
      : null;
  return {
    kind,
    detail,
    scenarioRunning,
    verdict,
    build: b
      ? {
          cached: b.cached === true,
          durationS: Number.isFinite(b.durationS) ? Math.round(b.durationS) : null,
        }
      : null,
    flows,
    // The supervisor's own short notes on the platform, such as a photo it
    // couldn't seed (device-lane.mjs seedMedia).
    notes: Array.isArray(v.notes)
      ? v.notes
          .filter((n) => typeof n === "string" && n.trim())
          .slice(0, DEVICE_NOTES_MAX)
          .map((n) => capText(firstLine(n).trim(), 200))
      : [],
    // The run's adb drops on Android, setup steps included (device-lane.mjs
    // countAdbDrop): {total, setup}, or null when there were none.
    adbDrops: shapeAdbDrops(v.adbDrops),
    // Phase (b), the scenario's steps (device-scenario.mjs): the session's
    // state and its summary. Its flows are in `flows`, named `scenario: …`.
    // A session still running reads running throughout, even when it has
    // saved its end (runScenario does that before runPlatform clears phase):
    // the table says running, so the details give no state or summary yet.
    scenario: scenarioRunning
      ? { raw: "running", state: DEVICE_SCENARIO_STATES.running, summary: null }
      : cutOff
        ? {
            raw: "cut-off",
            state: DEVICE_SCENARIO_CUT_OFF,
            summary: scenarioSummaryText(v),
          }
        : typeof v.scenarioState === "string"
          ? {
              raw: v.scenarioState,
              state: own(DEVICE_SCENARIO_STATES, v.scenarioState) ?? "in an unrecognised state",
              summary: scenarioSummaryText(v),
            }
          : null,
  };
}

function scenarioSummaryText(v) {
  return typeof v.scenarioSummary === "string" && v.scenarioSummary.trim()
    ? capText(v.scenarioSummary.trim(), DEVICE_SUMMARY_MAX)
    : null;
}

const DEVICE_SUMMARY_MAX = 4096;
const DEVICE_NOTES_MAX = 5;

const nonNegative = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);

// device-output.json's `cleanup` (device-lane.mjs cleanUpRunData): counts and
// how many errors, never their text. null when it was skipped or is missing.
function shapeDeviceCleanup(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || raw.skipped) return null;
  return {
    notebooks: nonNegative(raw.notebooks),
    notes: nonNegative(raw.notes),
    files: nonNegative(raw.files),
    left: nonNegative(raw.left),
    errors: Array.isArray(raw.errors) ? raw.errors.length : 0,
  };
}

function countText(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** The one clean-up line under the device results, or null. */
export function deviceCleanupLine(cleanup) {
  if (!cleanup) return null;
  const { notebooks, notes, files = 0, left, errors } = cleanup;
  const rows = `${countText(notebooks, "notebook", "notebooks")} and ${countText(notes, "note", "notes")}`;
  const withFiles = files
    ? ` (with ${countText(files, "attachment file", "attachment files")})`
    : "";
  // Zero counts with errors (a failed sign-in, the time cap) prove nothing:
  // rows may remain. "Nothing to remove" only for a clean empty result.
  const removed =
    notebooks || notes || files
      ? `removed ${rows}${withFiles} from the dev device account`
      : errors
        ? "incomplete, no deletion confirmed in the dev device account"
        : "nothing to remove from the dev device account";
  const extra = [];
  if (left) extra.push(`${countText(left, "row", "rows")} left for the next run`);
  if (errors) extra.push(`${countText(errors, "error", "errors")} (see device-output.json)`);
  return `Cleanup: ${removed}${extra.length ? `; ${extra.join("; ")}` : ""}.`;
}
// A session the run ended in, without its end recorded (shapeDevicePlatform).
const DEVICE_SCENARIO_CUT_OFF = "cut off: the run ended before the session recorded its end";
const DEVICE_SCENARIO_STATES = {
  running: "still running",
  done: "done",
  timeout: "stopped at its time or run cap",
  error: "failed",
  stopped: "stopped with the run",
  "skipped:time": "skipped: too little of the run was left",
};

// A platform that didn't finish: its state, with the reason as a sentence.
function deviceStateText(v, { reason = true } = {}) {
  const status = own(DEVICE_STATUS, v.kind) ?? `unrecognised state ${inline(v.kind, 40)}`;
  if (reason && v.detail === "host-stall" && v.stallText) {
    return `${status}: ${DEVICE_REASONS["host-stall"]}; ${v.stallText}`;
  }
  return reason && v.detail ? `${status}: ${deviceReason(v.detail)}` : status;
}

// device-lane.mjs's hostStall ({by, lateMin}): how late the supervisor
// noticed its deadline, e.g. "the run cap fired 15 h 41 m late". null when
// the record is missing or unusable.
const HOST_STALL_BY = {
  "run-cap": "the run cap fired",
  step: "a step returned",
  signal: "the stop signal came",
  check: "the supervisor noticed its deadline",
};
export function hostStallText(stall) {
  if (stall === null || typeof stall !== "object") return null;
  const min = stall.lateMin;
  if (!Number.isInteger(min) || min < 0) return null;
  const h = Math.floor(min / 60);
  const late = h > 0 ? `${h} h ${min % 60} m` : `${min} m`;
  return `${own(HOST_STALL_BY, stall.by) ?? "the run resumed"} ${late} late`;
}

/**
 * The device lane from device-output.json. <input>: {output, dir} (dir: the
 * run dir), and ended: true when the caller knows the run is over (a
 * terminal --device-state, or the follow-up, which is posted only for a run
 * that ended); a finishedAt in the output says so too. output null, or not
 * for <sha> (another commit's, or one that names none), is no device output:
 * every row then reads as it did before the lane existed.
 */
function buildDeviceLane(input, secrets, sha) {
  const meta = LANES.device;
  const dir = typeof input?.dir === "string" ? input.dir : "";
  const raw = input?.output;
  const output =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) && raw.sha === sha ? raw : null;
  const ended = input?.ended === true || typeof output?.finishedAt === "string";
  const platforms = {};
  const src = output?.platforms;
  if (src !== null && typeof src === "object" && !Array.isArray(src)) {
    for (const [p] of DEVICE_PLATFORMS) {
      const v = Object.hasOwn(src, p) ? src[p] : null;
      if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
      // Only a recorded state the lane writes counts as coverage: a record
      // with none (or an unknown one) leaves the platform's manual row.
      const shaped = shapeDevicePlatform(v, ended);
      if (shaped.detail === "host-stall") {
        shaped.stallText = hostStallText(v.hostStall ?? output.hostStall);
      } else if (shaped.kind === "done" && v.hostStall) {
        // A platform whose scenario session the stall stopped: device-lane.mjs
        // records it done, with its repo flows' verdict, and the stall on it.
        shaped.stallText = hostStallText(v.hostStall);
      }
      if (own(DEVICE_STATUS, shaped.kind)) platforms[p] = shaped;
    }
  }
  const covered = Object.keys(platforms).length > 0;
  // Every string a row, a gap or the details can show, for the scan.
  const text = covered
    ? Object.entries(platforms)
        .flatMap(([p, v]) => [
          `${p} ${v.kind}:${v.detail}`,
          ...v.flows.map((f) => `${f.name} ${f.status} ${f.failure ?? ""}`),
          ...v.flows.flatMap((f) =>
            f.steps.map((st) => `${st.label} ${st.detail ?? ""} ${st.excerpt ?? ""}`),
          ),
          ...v.notes,
          ...(v.scenario?.summary ? [v.scenario.summary] : []),
        ])
        .join("\n")
    : null;
  const unreadable =
    text == null ? [] : meta.guardedBy.filter((k) => secrets[k] !== "" && !isSecret(secrets[k]));
  const hits = text == null ? [] : scanLaneText(text, secrets);
  const withheld = unreadable.length > 0 || hits.length > 0;
  const done = Object.values(platforms).filter((v) => v.kind === "done");
  // A platform that ended without finishing (failed, stopped, unavailable)
  // counts as at least WARN, and as its worst flow before it ended; one still
  // running counts for nothing yet.
  const verdicts = Object.values(platforms).flatMap((v) => {
    if (v.kind === "done") return [own(DEVICE_VERDICT_RANK, v.verdict)];
    if (v.kind === "running") return [];
    return ["warn", ...v.flows.map((f) => own(DEVICE_VERDICT_RANK, f.status))];
  });
  const gaps = [];
  for (const [p, label] of DEVICE_PLATFORMS) {
    const v = platforms[p];
    if (!v || v.kind === "done" || v.kind === "running") continue;
    gaps.push(`${label} ${deviceStateText(v, { reason: !withheld })}`);
  }
  return {
    key: "device",
    meta,
    sha,
    dir,
    localFile: dir ? path.join(dir, DEVICE_OUTPUT_FILE) : "",
    runId: DEVICE_RUN_ID.test(String(output?.runId ?? "")) ? output.runId : null,
    trigger: output?.trigger === "on-demand" ? "on-demand" : "testing",
    platforms,
    covered,
    text,
    withheld,
    unreadable,
    hits,
    reported: done.length > 0,
    running: Object.values(platforms).some((v) => v.kind === "running"),
    // Some covered platform didn't finish its flows (still running or ended
    // early): the follow-up's headline says partial.
    partial: Object.values(platforms).some((v) => v.kind !== "done"),
    effective: worst(verdicts),
    gaps,
    // Shown only with platform results; never part of the verdict.
    cleanup: covered ? shapeDeviceCleanup(output?.cleanup) : null,
  };
}

function flowCounts(v) {
  return `${v.flows.filter((f) => f.status === "PASS").length}/${v.flows.length} flows passed`;
}

// The build's native step: device-output.json's build.cached says whether the
// native project (expo prebuild, and pods on iOS) was reused. The app itself
// is built either way.
function nativeText(build) {
  return build.cached ? "native project reused" : "native project regenerated";
}

// "first failure: <flow> (<status>) — <line>", or null when every flow passed.
function firstFailureText(v) {
  const bad = v.flows.find((f) => f.status !== "PASS");
  if (!bad) return null;
  const why = bad.failure ? ` — ${capText(firstLine(bad.failure), 200)}` : "";
  return `first failure: ${bad.name} (${bad.status})${why}`;
}

// A covered platform's Note cell: flows passed, the first failure, whether the
// native project was reused. Raw text: the table cell escapes and defangs it.
function deviceNote(lane, v, running) {
  if (lane.withheld) return `report withheld (${withheldWhy(lane)})`;
  if (v.scenarioRunning) return scenarioRunningNote(v, running.scenario);
  if (v.kind === "running") return running.note;
  const parts = [];
  if (v.kind !== "done") parts.push(deviceStateText(v));
  else if (v.stallText) {
    parts.push(`scenario steps stopped: ${DEVICE_REASONS["host-stall"]}; ${v.stallText}`);
  }
  if (v.flows.length) {
    parts.push(v.kind === "done" ? flowCounts(v) : `${flowCounts(v)} before it ended`);
    const bad = firstFailureText(v);
    if (bad) parts.push(bad);
  } else if (v.kind === "done") {
    parts.push("no flow ran");
  }
  if (v.build) parts.push(nativeText(v.build));
  parts.push(...v.notes);
  const drops = adbDropsText(v.adbDrops);
  if (drops) parts.push(drops);
  return parts.join("; ");
}

// From this many adb drops in a run, the note points to the runbook's cold boot.
export const ADB_DROPS_COLD_BOOT_AT = 3;

function shapeAdbDrops(d) {
  if (d === null || typeof d !== "object") return null;
  const total = Number.isInteger(d.total) && d.total > 0 ? d.total : 0;
  if (!total) return null;
  const setup = Number.isInteger(d.setup) && d.setup > 0 ? Math.min(d.setup, total) : 0;
  return { total, setup };
}

// "2 adb drops (1 in setup steps)", with the runbook's cold-boot step from
// ADB_DROPS_COLD_BOOT_AT on. null when the run had none.
function adbDropsText(d) {
  if (!d) return null;
  const count = `${d.total} adb drop${d.total === 1 ? "" : "s"}`;
  const setup = d.setup ? ` (${d.setup} in setup steps)` : "";
  const tip =
    d.total >= ADB_DROPS_COLD_BOOT_AT
      ? ", so cold-boot the AVD: see 'The Android adb drop' in docs/operations/factory-runbook.md"
      : "";
  return `${count}${setup}${tip}`;
}

// A platform in its scenario session: its repo flows (phase a) so far, never
// a verdict. The final pass's `scenario:` rows, saved as they run, wait for
// the session's results.
function scenarioRunningNote(v, tail) {
  const parts = [];
  // shapeDevicePlatform has left out the final pass's rows already.
  const repo = v.flows;
  if (repo.length) {
    const passed = repo.filter((f) => f.status === "PASS").length;
    parts.push(`repo flows ${passed}/${repo.length} passed so far`);
    const bad = firstFailureText({ flows: repo });
    if (bad) parts.push(bad);
  } else {
    parts.push("no repo flow ran");
  }
  if (v.build) parts.push(nativeText(v.build));
  const drops = adbDropsText(v.adbDrops);
  if (drops) parts.push(drops);
  parts.push(tail);
  return parts.join("; ");
}

// The table rows for the mobile platforms: [label, status, verdict, note].
// With no device output, today's single "iOS / Android" row (<fallback>: its
// status, verdict and note); a platform the lane didn't cover gets the same
// text under its own label, or no row when <fallback> is null.
function deviceRows(lane, fallback, running = DEVICE_RUNNING_NOTES) {
  if (!lane?.covered) return fallback ? [["iOS / Android", ...fallback]] : [];
  return DEVICE_PLATFORMS.flatMap(([p, label]) => {
    const v = lane.platforms[p];
    if (!v) return fallback ? [[label, ...fallback]] : [];
    const status = own(DEVICE_STATUS, v.kind) ?? "unknown";
    return [[label, status, v.verdict ?? "—", deviceNote(lane, v, running)]];
  });
}

// The lane's <details> text: per platform, its state and each flow's result.
function deviceDetailsText(lane) {
  if (!lane.covered) return null;
  if (lane.withheld) return withheldNotice(lane);
  const lines = [];
  for (const [p, label] of DEVICE_PLATFORMS) {
    const v = lane.platforms[p];
    if (!v) continue;
    const head = [`**${label}**`, inline(deviceStateText(v), 200)];
    if (v.verdict) head.push(v.verdict);
    if (v.build) {
      if (v.build.durationS != null) head.push(`build ${v.build.durationS} s`);
      head.push(nativeText(v.build));
    }
    for (const n of v.notes) head.push(inline(n, 200));
    lines.push(head.join(" · "), "");
    const shown = v.flows.slice(0, DEVICE_FLOWS_MAX);
    for (const f of shown) {
      const secs = f.durationS == null ? "" : ` (${f.durationS} s)`;
      const why = f.failure ? `: ${inline(firstLine(f.failure), 300)}` : "";
      lines.push(`- ${f.status} \`${inline(f.name, 120).replace(/`/g, "")}\`${secs}${why}`);
      for (const st of f.steps) lines.push(deviceStepLine(st));
    }
    if (v.flows.length > shown.length) lines.push(`- …and ${v.flows.length - shown.length} more.`);
    if (!v.flows.length) lines.push("_No flow ran._");
    if (v.scenario) {
      // The session's state, then who wrote the `scenario:` rows, only when
      // there are some. The re-run is claimed only for a row the supervisor
      // ran (dispatched); a validator-rejected flow never ran.
      const rows = v.flows.filter(isScenarioFlow);
      const rerun = rows.filter((f) => f.dispatched).length;
      let text = `_Scenario steps: ${v.scenario.state}.`;
      if (rows.length) {
        text += " A guarded session wrote the `scenario:` flows; ";
        text +=
          rerun === rows.length
            ? "the supervisor validated them and ran them again after the session ended."
            : rerun
              ? "the supervisor validated them and ran the valid ones again after the session ended."
              : "none passed the supervisor's validation, so none ran.";
      }
      if (rows.some((f) => f.steps.some((st) => st.kind === "probe"))) {
        text +=
          " Probe results were captured by the supervisor in that run, as the screenshots were.";
      }
      lines.push("", `${text}_`);
      if (v.scenario.summary) lines.push("", closeFences(defang(v.scenario.summary)));
    }
    lines.push("");
  }
  const cleanup = deviceCleanupLine(lane.cleanup);
  if (cleanup) lines.push(`_${cleanup}_`);
  return closeFences(lines.join("\n").trimEnd());
}

// " (the device lane ran: …)" for a mobile manual step whose platforms
// (<heading>'s: iOS, Android, or both) the lane ran, else "".
function deviceRanNote(lane, heading) {
  if (!lane?.covered) return "";
  const h = String(heading ?? "");
  const ios = /\b(ios|iphone|ipad)\b/i.test(h);
  const android = /\bandroid\b/i.test(h);
  const wanted = ios === android ? ["android", "ios"] : ios ? ["ios"] : ["android"];
  // Only a finished platform is said to have run. The report reads the run
  // as over (composeVerifyReport), so none is still running.
  const done = wanted.map((p) => [p, lane.platforms[p]]).filter(([, v]) => v && v.kind === "done");
  if (!done.length) return "";
  const name = { android: "Android", ios: "iOS" };
  const verdict = (v) => v.verdict ?? "no verdict";
  const ranText =
    done.length === 1 && wanted.length === 1
      ? verdict(done[0][1])
      : done.map(([p, v]) => `${name[p]} ${verdict(v)}`).join(", ");
  return ` (the device lane ran: ${ranText})`;
}

// ── body sections ───────────────────────────────────────────────────────────

function platformHow(platform, betaLanes, betaReused = []) {
  const name = platform === "mobile" ? "iOS / Android" : "macOS";
  if (betaLanes.includes(platform)) {
    return `on the ${name} beta for this commit (a follow-up comment gives the build number)`;
  }
  // ADR-0081: an earlier commit's beta that nothing since has changed.
  const reused = betaReused.find((r) => r.id === platform);
  if (reused) {
    const builds = reusedBuildsText(reused);
    return (
      `on the ${name} beta built from \`${reused.fromSha.slice(0, 12)}\`` +
      `${builds ? ` (${builds})` : ""}, which nothing since has changed`
    );
  }
  return "on a build of this branch (no beta was dispatched; the scenario says how to get one)";
}

// The manual step for a browser lane that ended `skipped:already-run`: the In
// Test run's report for this commit is on the issue, but its result never
// reaches this composer, so the step says what to do for each way that report
// can read, and for a scenario or environment that changed since it ran.
export const EARLIER_RUN_STEP =
  "Read the earlier **Browser run** comment for this commit on this issue: this round didn't " +
  "run the Web steps again. Re-check by hand the steps it marked FAIL or SKIP, or doesn't list. " +
  "Run all the **Web** steps by hand on the preview if it shows no results (it stopped early, " +
  "or its report was withheld) or if the scenario or the environment changed since it ran.";

// The Web row's note when the web changes come only through packages/shared/:
// why the browser ran on a PR with no apps/web/ files.
export const WEB_VIA_SHARED_NOTE =
  "web changes come through `packages/shared/`, which the web app imports (no `apps/web/` files changed)";

function laneTable(
  shell,
  browser,
  platforms,
  betaLanes,
  betaReused = [],
  device = null,
  deviceState = "",
) {
  const rows = [];
  for (const lane of [shell, browser]) {
    const verdict = lane.effective ? lane.effective.toUpperCase() : "—";
    let note;
    if (lane.withheld) note = `report withheld (${withheldWhy(lane)})`;
    else if (lane.notNeeded) note = "no web changes and no Web steps";
    else if (lane.gap) note = lane.gap;
    else if (lane.parsed?.report) note = "full report below";
    else note = "";
    if (lane.key === "browser" && platforms.webViaShared) {
      note = note ? `${WEB_VIA_SHARED_NOTE}; ${note}` : WEB_VIA_SHARED_NOTE;
    }
    rows.push([lane.meta.label, lane.status, verdict, note]);
  }

  // A lane reused from an earlier commit's beta (ADR-0081) names that build.
  const reusedNote = (id) => {
    const r = betaReused.find((x) => x.id === id);
    return r ? reusedBetaNote(r) : null;
  };
  const betaNote = betaLanes.includes("mobile")
    ? "beta dispatched for this commit; run the iOS / Android steps on it"
    : (reusedNote("mobile") ?? "no beta was dispatched; the scenario says how to get a build");
  // With no device output for this commit, the lane's own state says why.
  const stateNote = device?.covered ? null : deviceStateNote(deviceState);
  const mobileNote = stateNote ? `${stateNote}; ${betaNote}` : betaNote;
  rows.push(
    ...deviceRows(
      device,
      platforms.mobile ? ["manual", "—", mobileNote] : ["not affected", "—", "no mobile changes"],
    ),
  );

  const macNotes = [];
  if (platforms.desktop) {
    macNotes.push(
      betaLanes.includes("desktop")
        ? "beta dispatched for this commit; run the macOS steps on it"
        : (reusedNote("desktop") ?? "no beta was dispatched; the scenario says how to get a build"),
    );
  }
  if (shell.parsed?.report && !shell.withheld) {
    const results = [
      ...new Set(
        parseResultTable(shell.parsed.report)
          .filter((r) => /preflight/i.test(`${r.step} ${r.evidence}`) && r.result)
          .map((r) => r.result),
      ),
    ];
    if (results.length) macNotes.push(`shell lane's \`--preflight\`: ${results.join(", ")}`);
    else if (/--preflight/.test(shell.parsed.report)) {
      macNotes.push("`--preflight` results in the shell lane's report");
    }
  }
  rows.push(
    platforms.desktop
      ? ["macOS", "manual", "—", macNotes.join("; ")]
      : ["macOS", "not affected", "—", ["no macOS changes", ...macNotes].join("; ")],
  );

  return [
    "| Lane | Status | Verdict | Note |",
    "|---|---|---|---|",
    // Room for a reused mobile beta's note with its Android caveat (ADR-0081).
    ...rows.map(([a, b, c, d]) => `| ${a} | ${b} | ${c} | ${cell(d, 600)} |`),
  ];
}

// Untrusted lines as one list item under <label>: the first line next to the
// label unless it opens a fence (then the label stands alone), the rest
// indented under it, with fences closed before the indentation goes on.
function listItem(label, lines, max) {
  const out = defang(closeFences(capText(lines.join("\n"), max))).split("\n");
  const head = FENCE_LINE.test(out[0]) ? label.trimEnd() : `${label}${out.shift()}`;
  return [head, ...out.map((l) => (l.trim() ? `  ${l}` : ""))];
}

function assessment(shell, browser, device = null) {
  const out = [];
  for (const lane of [shell, browser]) {
    if (!lane.reported) continue;
    const label = `- **${lane.meta.short}:** `;
    if (lane.withheld) {
      out.push(`${label}_withheld (see the lane table)_`);
      continue;
    }
    const summary = labelled(lane.parsed?.report, "Summary");
    out.push(...(summary ? listItem(label, summary, SUMMARY_MAX) : [`${label}_no summary line_`]));
  }
  if (device?.reported) {
    const label = `- **${device.meta.short}:** `;
    const done = DEVICE_PLATFORMS.filter(([p]) => device.platforms[p]?.kind === "done").map(
      ([p, name]) =>
        `${name} ${device.platforms[p].verdict ?? "no verdict"}, ${flowCounts(device.platforms[p])}`,
    );
    out.push(
      device.withheld ? `${label}_withheld (see the lane table)_` : `${label}${done.join("; ")}.`,
    );
  }
  if (shell.reported && !shell.withheld) {
    const para = labelled(shell.parsed?.report, "Assessment", { multi: true });
    if (para) {
      // On its own line under the label, so a paragraph that opens with a
      // fence still renders as one.
      const text = defang(closeFences(capText(para.join("\n"), ASSESSMENT_MAX)));
      out.push("", `**${shell.meta.short} assessment:**`, "", text);
    }
  }
  return out.length ? out : ["_No lane reported a result._"];
}

function normaliseKey(text) {
  return String(text)
    .toLowerCase()
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.\s]+$/, "")
    .trim();
}

// One untrusted manual item: its first line next to the number (a fence there
// is broken so it reads as text), its continuation lines re-indented under
// it — capped, fences closed and defanged before the indentation goes on.
function renderItem(n, { first, rest }) {
  let head = inline(first, 500);
  if (FENCE_LINE.test(head)) head = `​${head}`;
  const kept = rest.slice(0, 20);
  const indents = kept.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  let body = kept
    .map((l) => (l.trim() ? l.slice(cut).trimEnd() : ""))
    .join("\n")
    .replace(/^\n+/, "");
  if (rest.length > kept.length) body += "\n…";
  body = body ? defang(closeFences(capText(body, MANUAL_ITEM_MAX))) : "";
  const lines = body ? body.split("\n").map((l) => (l.trim() ? `   ${l}` : "")) : [];
  return [`${n}. ${head}`, ...lines].join("\n");
}

function manualSteps({
  shell,
  browser,
  sections,
  platforms,
  betaLanes,
  betaReused,
  device = null,
}) {
  const how = (platform) => platformHow(platform, betaLanes, betaReused);
  // { first, rest, reserved, trusted }: reserved items are never cut by the
  // cap; trusted ones are composed here from safe parts and render as is.
  const all = [];
  const add = (first, { reserved = false } = {}) =>
    all.push({ first, rest: [], reserved, trusted: true });
  const pointer = (lane, what) =>
    add(
      `Read the ${lane.meta.short} lane's local report` +
        (lane.localFile ? ` (\`${pathText(lane.localFile)}\`)` : "") +
        ` for ${what}: its text was withheld from this comment.`,
      { reserved: true },
    );

  if (shell.text != null) {
    if (shell.withheld) pointer(shell, "its manual steps");
    else {
      for (const item of parseManualList(shell.parsed?.manual)) all.push({ ...item });
    }
  }

  // A browser lane with no result (unavailable, no status line) never ran its
  // steps, so its SKIP rows aren't listed one by one as if each had been
  // tried: the single "run the Web steps by hand" line below covers them.
  if (browser.text != null && browser.reported) {
    if (browser.withheld) pointer(browser, "the steps it failed or skipped");
    else {
      for (const row of parseResultTable(browser.parsed?.report)) {
        if (row.result !== "FAIL" && row.result !== "SKIP") continue;
        const num = row.num ? ` ${row.num}` : "";
        const evidence =
          row.result === "FAIL" && row.evidence ? ` (the browser saw: ${row.evidence})` : "";
        all.push({
          first:
            `Re-check by hand — Web step${num}, which the browser marked **${row.result}**: ` +
            `${row.step}${evidence}`,
          rest: [],
        });
      }
    }
  }

  let hasMobile = false;
  let hasDesktop = false;
  // `### API` is the shell lane's section: once that lane has reported, it
  // listed every API step it couldn't run in its own manual block above.
  const shellRan = Boolean(shell.reported) && shell.runStatus !== "blocked";
  for (const s of sections) {
    if (s.heading === "Web" || NOT_STEPS_HEADING.test(s.heading)) continue;
    // ADR-0073: `### Fixtures` lists files for the browser runner, not steps.
    if (FIXTURES_HEADING.test(s.heading)) continue;
    const h = plainLabel(s.heading);
    // `### Live tests` is the shell lane's too: it reports each one, or lists
    // what it couldn't run among its own manual steps.
    if (LIVE_TESTS_HEADING.test(h)) {
      if (!shellRan) {
        add(
          `Run the **${h}** in the test scenario by hand: ` +
            "`pnpm test:live:supabase -- --only <name>` for each, after pushing the PR's " +
            "migration to dev.",
          { reserved: true },
        );
      }
      continue;
    }
    if (API_HEADING.test(h)) {
      if (!shellRan) {
        const why = shell.reported ? "stopped early (blocked)" : "didn't report";
        add(
          `Run the **${h}** steps in the test scenario by hand with \`vercel curl\`: ` +
            `the shell lane ${why}.`,
          { reserved: true },
        );
      }
      continue;
    }
    if (MOBILE_HEADING.test(s.heading)) {
      hasMobile = true;
      add(
        `Run the **${h}** steps in the test scenario ${how("mobile")}${deviceRanNote(device, h)}.`,
        {
          reserved: true,
        },
      );
    } else if (DESKTOP_HEADING.test(s.heading)) {
      hasDesktop = true;
      add(`Run the **${h}** steps in the test scenario ${how("desktop")}.`, {
        reserved: true,
      });
    } else {
      add(`Go through the **${h}** section of the test scenario.`);
    }
  }
  if (platforms.mobile && !hasMobile) {
    add(
      `Test the iOS / Android changes by hand ${how("mobile")}${deviceRanNote(device, "")}: ` +
        "the test scenario has no iOS / Android section.",
      { reserved: true },
    );
  }
  if (platforms.desktop && !hasDesktop) {
    add(
      `Test the macOS changes by hand ${how("desktop")}: ` +
        "the test scenario has no macOS section.",
      { reserved: true },
    );
  }

  const hasWebSection = sections.some((s) => s.heading === "Web");
  const browserRan = browser.reported && browser.runStatus !== "blocked";
  const webToCheck = hasWebSection || platforms.web;
  if (browser.earlierRun && webToCheck) {
    add(EARLIER_RUN_STEP, { reserved: true });
  } else if (!browserRan && webToCheck) {
    const why = browser.reported
      ? "stopped early (blocked)"
      : `didn't report (${browser.gap ?? "no result"})`;
    add(
      hasWebSection
        ? `Run the **Web** steps in the test scenario by hand on the preview: the browser lane ${why}.`
        : `Check the web changes by hand on the preview: the browser lane ${why}, and the scenario has no Web section.`,
      { reserved: true },
    );
  }

  const seen = new Set();
  const unique = all.filter((item) => {
    const k = normaliseKey([item.first, ...item.rest].join(" "));
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const reservedCount = Math.min(MANUAL_MAX, unique.filter((i) => i.reserved).length);
  let free = MANUAL_MAX - reservedCount;
  let reservedLeft = reservedCount;
  const kept = [];
  let dropped = 0;
  for (const item of unique) {
    if (item.reserved ? reservedLeft-- > 0 : free-- > 0) kept.push(item);
    else dropped++;
  }
  if (kept.length === 0) return ["_Nothing beyond the lane reports._"];
  const lines = kept.map((item, i) =>
    item.trusted ? `${i + 1}. ${item.first}` : renderItem(i + 1, item),
  );
  if (dropped > 0) {
    lines.push("", `_…and ${dropped} more; see the lane reports below._`);
  }
  return lines;
}

// { lines, notRun, withheld }: notRun counts the gaps where some check didn't
// run (they make the headline "partial"); withheld counts lanes that ran but
// whose text was withheld.
function coverageGaps({ shell, browser, device = null, gaps, crNote, scenarioMissing }) {
  const items = [];
  let notRun = 0;
  let withheld = 0;
  for (const raw of gaps) {
    const g = typeof raw === "string" ? { lane: "", reason: raw } : raw;
    const lane = own(LANES, String(g?.lane ?? ""))?.label ?? plainLabel(g?.lane ?? "", 40);
    // A token (a run's own fact, e.g. signin-busy) reads as its sentence; a
    // reason is free text, shown as it is even when it spells a token.
    const reason =
      typeof g?.token === "string" && g.token.trim()
        ? reasonText(g.token)
        : inline(g?.reason ?? "", 300);
    if (!reason) continue;
    items.push(lane ? `- **${lane}:** ${reason}` : `- ${reason}`);
    notRun++;
  }
  for (const lane of [shell, browser]) {
    if (lane.gap) {
      items.push(`- **${lane.meta.label}:** ${lane.gap}.`);
      notRun++;
    }
    if (lane.withheld) {
      items.push(`- **${lane.meta.label}:** report withheld; ${withheldWhy(lane)}.`);
      withheld++;
    }
  }
  if (device) {
    for (const g of device.gaps) {
      items.push(`- **${device.meta.label}:** ${g}.`);
      notRun++;
    }
    if (device.withheld) {
      items.push(`- **${device.meta.label}:** report withheld; ${withheldWhy(device)}.`);
      withheld++;
    }
  }
  if (scenarioMissing) {
    items.push(
      "- **Test scenario:** none was available for this commit, so the manual steps don't include its per-platform sections.",
    );
    notRun++;
  }
  const shown = items.slice(0, GAPS_MAX);
  if (items.length > GAPS_MAX) shown.push(`- …and ${items.length - GAPS_MAX} more.`);
  const note = inline(crNote ?? "", 500);
  if (note) shown.push(`- ℹ️ ${note}`);
  return { lines: shown, notRun, withheld };
}

// The text that goes in a lane's <details>: its report (and, for the shell
// lane, its MANUAL block as written), or the withheld notice.
function detailsText(lane) {
  if (lane.key === "device") return deviceDetailsText(lane);
  if (lane.text == null) return null;
  if (lane.withheld) return withheldNotice(lane);
  const parts = [];
  if (lane.parsed?.report) parts.push(lane.parsed.report);
  if (lane.key === "shell" && lane.parsed?.manual) {
    parts.push(`**Manual steps, as the lane wrote them:**\n\n${lane.parsed.manual}`);
  }
  if (!parts.length) return "_The lane printed no report._";
  return closeFences(defang(parts.join("\n\n")));
}

// <extra> (the lane's screenshots) goes after the content and is never cut.
function detailsBlock(lane, content, extra = "") {
  const title = lane.reported ? "full report" : "output";
  return [
    "<details>",
    `<summary>${lane.meta.label.replace(/&/g, "&amp;")}: ${title}</summary>`,
    "",
    content,
    ...(extra ? ["", extra] : []),
    "",
    "</details>",
  ].join("\n");
}

// A lane's screenshots (ADR-0096): {block, embedded, reason, given}. given is
// whether an upload record was passed for the lane at all; with none, nothing
// about screenshots changes in the report. The shell lane never has any; the
// device lane's go by platform and flow (ADR-0106).
function laneShots(lane, upload, secrets) {
  const none = { block: [], embedded: 0, reason: null, given: false };
  // A device run publishes its shots once, after it has finished (its
  // follow-up comment carries them): none while a platform is still running.
  if (lane.key === "device" && lane.running && !lane.withheld) {
    return { ...none, reason: "device-running", given: true };
  }
  if (lane.key === "shell" || upload === undefined || upload === null) return none;
  if (lane.withheld) return { ...none, reason: "withheld", given: true };
  if (lane.key === "device") {
    if (!lane.covered) return { ...none, reason: "not-reported", given: true };
    // A published record embeds only when it is this run's, for this commit:
    // an earlier run's record would put its images under these results.
    const ours =
      upload.ok === true &&
      upload.sha === lane.sha &&
      lane.runId !== null &&
      upload.runId === deviceEvidenceRunId(lane.runId);
    if (upload.ok === true && !ours) return { ...none, reason: "other-run", given: true };
    // A run that ended before any platform finished can still have published
    // the shots of the flows it completed.
    if (!lane.reported && !ours) return { ...none, reason: "not-reported", given: true };
  } else if (!lane.reported) {
    return { ...none, reason: "not-reported", given: true };
  }

  const ev = evidenceSection({
    report: lane.key === "browser" ? (lane.parsed?.report ?? null) : null,
    upload,
    withheld: false,
    evidenceDir: lane.dir,
    mode: lane.key === "device" ? "device" : "report",
    isSafe: (lines) => scanLaneText(lines.join("\n"), secrets).length === 0,
  });
  return { block: ev.block, embedded: ev.embedded, reason: ev.reason, given: true };
}

// Truncate each lane's details so the whole body fits in <room>: lanes are
// filled shortest first, each getting an equal share of what's left. The text
// is already defanged, and a cut can't make a tag or marker of it: defang()
// escapes every `<details` / `<summary` prefix and `<!--`.
function fitDetails(entries, room) {
  const total = entries.reduce((n, e) => n + e.content.length, 0);
  if (total <= room) return entries.map((e) => e.content);
  const out = new Array(entries.length);
  const order = entries
    .map((e, i) => i)
    .sort((a, b) => entries[a].content.length - entries[b].content.length);
  let left = Math.max(0, room);
  let lanesLeft = entries.length;
  for (const i of order) {
    const { content, lane } = entries[i];
    const share = Math.floor(left / lanesLeft);
    lanesLeft--;
    if (content.length <= share) {
      out[i] = content;
      left -= content.length;
      continue;
    }
    const where = lane.localFile
      ? `the full output is at \`${pathText(lane.localFile)}\``
      : "see the lane's run directory";
    const note = (n) => `\n\n_…truncated to ${n} of ${content.length} characters; ${where}._`;
    const cut = cutWithin(content, share - note(content.length).length);
    out[i] = cut + note(cut.length);
    left -= out[i].length;
  }
  return out;
}

// ── compose ─────────────────────────────────────────────────────────────────

// webViaShared (the verification variant, derive-platforms --verify): web is
// true only because the diff changes packages/shared/, which the web app
// imports. shapePlatforms keeps it only beside web, as the bundles do.
function normalisePlatforms(p) {
  return shapePlatforms(p, ["web", "mobile", "desktop"]);
}

function normaliseBetaLanes(lanes) {
  const list = Array.isArray(lanes) ? lanes : String(lanes ?? "").split(",");
  return list.map((l) => String(l).trim().toLowerCase()).filter((l) => /^[a-z0-9-]+$/.test(l));
}

/**
 * Pure core: compose the report body.
 *
 * @param {object} o
 * @param {string} o.sha full 40-hex head SHA (goes into the marker)
 * @param {number|string} o.pr
 * @param {{web?:boolean,mobile?:boolean,desktop?:boolean,webViaShared?:boolean}} o.platforms
 *   the verification variant: webViaShared marks web reached only through
 *   packages/shared/
 * @param {string[]|string} o.betaLanes dispatched beta lane ids (mobile, desktop)
 * @param {object[]} [o.betaReused] lanes reused from an earlier commit's beta
 *   (ADR-0081), [{id, fromSha, builds: [{platform, build}]}]; a dispatched lane wins
 * @param {string|null} o.scenario the scenario comment body, or null
 * @param {{state:string,dir?:string,text?:string|null}} o.shell
 * @param {{state:string,dir?:string,text?:string|null}} o.browser
 * @param {({lane:string,reason?:string,token?:string}|string)[]} o.gaps
 * @param {string} o.crNote
 * @param {{password?:string|null,bypass?:string|null,signinKey?:string|null}} o.secrets
 *   each secret's literal value; "" when the lanes were never given it; null
 *   (or absent) when its file couldn't be read, which fails closed
 * @param {{output:object|null,dir?:string}|null} [o.device] the device lane
 *   (ADR-0106): its parsed device-output.json and run dir, read as a run that
 *   is over; absent or null when the lane is off, and then the report reads
 *   exactly as before
 * @param {string} [o.deviceState] the device lane's state as verify-decide
 *   reported it (--device-state); with no device output for the commit, the
 *   iOS / Android row says why (deviceStateNote)
 * @param {{browser?:object|null,device?:object|null}} [o.images] each lane's
 *   upload record (evidence-upload.mjs), by lane key; absent when none was tried
 * @returns {{body:string,verdict:string,withheld:{shell:boolean,browser:boolean,device?:boolean},secretHits:string[],images:{browser:number,device?:number}}}
 */
export function composeVerifyReport({
  sha,
  pr,
  platforms: rawPlatforms,
  betaLanes: rawBetaLanes,
  betaReused: rawBetaReused = [],
  scenario = null,
  shell: shellInput,
  browser: browserInput,
  device: deviceInput = null,
  deviceState = "",
  gaps = [],
  crNote = "",
  secrets = {},
  images = {},
} = {}) {
  if (!FULL_SHA.test(String(sha ?? ""))) throw new Error(`invalid sha: ${sha}`);
  const platforms = normalisePlatforms(rawPlatforms);
  const betaLanes = normaliseBetaLanes(rawBetaLanes);
  const betaReused = shapeReusedBetas(rawBetaReused).filter((r) => !betaLanes.includes(r.id));
  const scenarioBody = typeof scenario === "string" && scenario.trim() ? scenario : null;
  const sections = scenarioBody ? extractScenarioSections(scenarioBody) : [];
  const hasWebSection = sections.some((s) => s.heading === "Web");

  const shell = buildLane("shell", shellInput, secrets);
  const browser = buildLane("browser", browserInput, secrets, {
    notNeeded: !platforms.web && !hasWebSection,
  });

  // The card leaves Testing only once the device run has ended or was
  // stopped at its ceiling (verify-decide's hold-cap). Bash passes a run's
  // output (--device-out) only for a state that run's finished ledger record
  // produced (reported, timeout, unavailable: verify_device_state_from_run),
  // never for a run it has only asked to stop (skipped:hold-cap and the other
  // stops carry no output), so the supervisor is gone by now: a platform
  // still running in its output was cut off.
  const device = deviceInput
    ? buildDeviceLane({ ...deviceInput, ended: true }, secrets, sha)
    : null;

  const verdict = worst([shell.effective, browser.effective, device?.effective]) ?? "incomplete";
  const gapInfo = coverageGaps({
    shell,
    browser,
    device,
    gaps: Array.isArray(gaps) ? gaps : [],
    crNote,
    scenarioMissing: scenarioBody == null,
  });

  const short = String(sha).slice(0, 12);
  const prText = pr ? ` (PR #${inline(pr, 12)})` : "";
  let qualifier = "";
  if (gapInfo.notRun > 0) qualifier = " Partial: some checks didn't run; see **Coverage gaps**.";
  else if (gapInfo.withheld > 0) {
    qualifier = " A lane's report was withheld from this comment; see **Coverage gaps**.";
  }
  const headline =
    verdict === "incomplete"
      ? `**Verdict: INCOMPLETE** for \`${short}\`${prText}: no verification lane reported a result.`
      : `**Verdict: ${verdict.toUpperCase()}** for \`${short}\`${prText}.${qualifier}`;

  const shots = {
    shell: laneShots(shell, null, secrets),
    browser: laneShots(browser, images?.browser, secrets),
    ...(device ? { device: laneShots(device, images?.device, secrets) } : {}),
  };
  // The lanes with a section of their own: the device lane only when it
  // left output to show.
  const lanes = [shell, browser, ...(device?.covered ? [device] : [])];
  // <showShots>: whether the body shows the lanes' screenshots (the fallback
  // and withheld bodies below don't).
  const buildFooter = (showShots) => {
    const embedded = (lane) => showShots && shots[lane.key].embedded > 0;
    const evidenceDirs = lanes
      .filter((l) => l.dir && !embedded(l))
      .map((l) => `${l.meta.short} \`${pathText(l.dir)}\``);
    const notPublished = (lane, what) => {
      const sh = shots[lane.key];
      return sh.given && !embedded(lane) && sh.reason
        ? ` ${what} screenshots weren't published: ${reasonSentence(sh.reason)}.`
        : "";
    };
    const why =
      notPublished(browser, "Web") + (device?.covered ? notPublished(device, "Device") : "");
    const lines = [];
    if (evidenceDirs.length) {
      lines.push(
        `<sub>Local evidence stays on the Mac mini (the repo is public): ${evidenceDirs.join(" · ")}.${why}</sub>`,
        "",
      );
    } else if (why) {
      lines.push(`<sub>${why.trim()}</sub>`, "");
    }
    if (embedded(browser)) {
      const rest = browser.dir
        ? ` The rest of the Web lane's evidence stays on the Mac mini: \`${pathText(browser.dir)}\`.`
        : "";
      lines.push(
        "<sub>Web screenshots are published in this report (ADR-0096): they show the dev test " +
          `account on dev data.${rest}</sub>`,
        "",
      );
    }
    if (device?.covered && embedded(device)) lines.push(devicePublishedLine(device), "");
    return [...lines, VERIFY_REPORT_MARKER, verifyShaMarker(sha)];
  };
  const footer = buildFooter(true);

  const head = [
    HEADER,
    "",
    headline,
    "",
    EVIDENCE_LINE,
    "",
    ...laneTable(shell, browser, platforms, betaLanes, betaReused, device, deviceState),
    "",
    "**Assessment**",
    "",
    ...assessment(shell, browser, device),
    "",
    "**Steps for you to do manually**",
    "",
    ...manualSteps({ shell, browser, sections, platforms, betaLanes, betaReused, device }),
    "",
    "**Coverage gaps**",
    "",
    ...(gapInfo.lines.length ? gapInfo.lines : ["_None._"]),
    "",
  ];

  const entries = lanes
    .map((lane) => ({
      lane,
      content: detailsText(lane),
      extra: shots[lane.key].block.join("\n").trim(),
    }))
    .filter((e) => e.content != null);
  const assemble = (contents) =>
    [
      ...head,
      ...entries.flatMap((e, i) => [detailsBlock(e.lane, contents[i], e.extra), ""]),
      ...footer,
    ].join("\n");

  // The room is what's left with every lane's text empty and its screenshots
  // in place: only the text is ever cut.
  const empty = assemble(entries.map(() => ""));
  let body = assemble(fitDetails(entries, COMMENT_MAX_CHARS - empty.length));
  let shotsShown = true;
  if (body.length > COMMENT_MAX_CHARS) {
    // Every other section is capped, so this needs a pathological input; the
    // details go first, then the middle, but the markers always survive.
    shotsShown = false;
    const plainFooter = buildFooter(false);
    body = [...head, ...plainFooter].join("\n");
    if (body.length > COMMENT_MAX_CHARS) {
      const tail = `\n\n_…report truncated._\n\n${plainFooter.join("\n")}`;
      body = cutWithin(head.join("\n"), COMMENT_MAX_CHARS - tail.length) + tail;
    }
  }

  const secretHits = laneSecretHits([shell, browser, ...(device ? [device] : [])]);
  const withheld = {
    shell: shell.withheld,
    browser: browser.withheld,
    // Nothing usable to show (output unreadable, corrupt or another commit's)
    // reads as withheld, so evidence-upload's gate publishes no device shots.
    ...(device ? { device: device.withheld || !device.covered } : {}),
  };

  // Last check: lane text is already scanned, but scenario headings, gap
  // reasons and the CR note aren't. A hit anywhere replaces the body.
  const bodyHits = scanLaneText(body, secrets);
  if (bodyHits.length > 0) {
    shotsShown = false;
    for (const h of bodyHits) secretHits.push(`body:${h}`);
    body = [
      HEADER,
      "",
      headline,
      "",
      EVIDENCE_LINE,
      "",
      `The rest of this report was withheld: the composed comment matched a secret pattern (${bodyHits.join(", ")}).`,
      "",
      // Fixed text and markers only: a lane's local path is text too, and
      // can be what matched.
      WITHHELD_LOCAL_LINE,
      "",
      VERIFY_REPORT_MARKER,
      verifyShaMarker(sha),
    ].join("\n");
    withheld.shell = withheld.shell || shell.text != null;
    withheld.browser = withheld.browser || browser.text != null;
    if (device) withheld.device = withheld.device || device.text != null;
  }

  return {
    body,
    verdict,
    withheld,
    secretHits,
    images: {
      browser: shotsShown ? shots.browser.embedded : 0,
      ...(device ? { device: shotsShown ? shots.device.embedded : 0 } : {}),
    },
  };
}

// A withheld body's pointer to the evidence: no path, since a path can be
// what the scan matched.
const WITHHELD_LOCAL_LINE =
  "<sub>The full report and the local evidence stay on the Mac mini (the repo is public).</sub>";

function laneSecretHits(lanes) {
  const hits = [];
  for (const lane of lanes) {
    for (const k of lane.unreadable) hits.push(`${lane.key}:${SECRET_SOURCES[k].unreadable}`);
    for (const h of lane.hits) hits.push(`${lane.key}:${h}`);
  }
  return hits;
}

function devicePublishedLine(device) {
  const rest = device.dir
    ? ` The rest of the device lane's evidence stays on the Mac mini: \`${pathText(device.dir)}\`.`
    : "";
  return (
    "<sub>Device screenshots are published in this report (ADR-0096, ADR-0106): the lane's " +
    "supervisor captured them on the Android emulator / iOS simulator, signed in to the dev " +
    `device account on dev data.${rest}</sub>`
  );
}

const DEVICE_HEADER = "🏭 **Device lane results**";

/**
 * Pure core of the device lane's follow-up comment (ADR-0106 decision 6): a
 * run asked for on a card in In Test with the factory-device-run label, so
 * its results go in a comment of their own (a run from Testing is in the
 * verification report, which the card waits for). It
 * carries DEVICE_REPORT_MARKER, so the feedback detectors skip it and the card
 * doesn't move.
 *
 * @param {object} o
 * @param {string} o.sha full 40-hex head SHA; the output must name it
 * @param {number|string} [o.pr]
 * @param {object|null} o.output the parsed device-output.json
 * @param {string} [o.dir] the run dir (local paths in the footer)
 * @param {object|null} [o.images] the device lane's upload record; absent or
 *   null when none was tried
 * @param {{devicePassword?:string|null,password?:string,bypass?:string,signinKey?:string}} [o.secrets]
 *   as composeVerifyReport's; devicePassword null (its file unreadable) withholds the text
 * @param {boolean} [o.ended] the run is over (the output's finishedAt says so too)
 * @returns {{body:string,verdict:string,withheld:{device:boolean},secretHits:string[],images:{device:number}}}
 */
export function composeDeviceReport({
  sha,
  pr,
  output,
  dir = "",
  images,
  secrets = {},
  ended = false,
} = {}) {
  if (!FULL_SHA.test(String(sha ?? ""))) throw new Error(`invalid sha: ${sha}`);
  if (output?.sha !== sha) {
    throw new Error("the device output is for another commit (or names none)");
  }
  const device = buildDeviceLane({ output, dir, ended }, secrets, sha);
  const verdict = device.effective ?? "incomplete";
  const prText = pr ? ` (PR #${inline(pr, 12)})` : "";
  const head = [
    `${DEVICE_HEADER} for \`${String(sha).slice(0, 12)}\`${prText}`,
    "",
    verdict === "incomplete"
      ? "**Verdict: INCOMPLETE**: no platform finished its flows."
      : `**Verdict: ${verdict.toUpperCase()}**` +
        (device.partial ? ". Partial: a platform didn't finish its flows; see the table." : ""),
    "",
    (device.trigger === "on-demand" ? "Run on request (the `factory-device-run` label). " : "") +
      "Evidence, not a gate: the card stays where it is.",
    "",
  ];
  const table = device.covered
    ? [
        "| Platform | Status | Verdict | Note |",
        "|---|---|---|---|",
        ...deviceRows(device, null, {
          note: "still running when this comment was posted",
          scenario: "scenario steps still running when this comment was posted",
        }).map(([a, b, c, d]) => `| ${a} | ${b} | ${c} | ${cell(d, 600)} |`),
      ]
    : ["_The run recorded no platform results._"];
  const flows = deviceDetailsText(device);
  const shots = laneShots(device, images, secrets);
  const markers = [DEVICE_REPORT_MARKER, deviceShaMarker(sha, device.runId ?? "unknown")];
  const footer = (showShots) => {
    const embedded = showShots && shots.embedded > 0;
    if (embedded) return [devicePublishedLine(device), "", ...markers];
    const why =
      shots.given && shots.reason
        ? ` Device screenshots weren't published: ${reasonSentence(shots.reason)}.`
        : "";
    const where = device.dir
      ? `Local evidence stays on the Mac mini (the repo is public): \`${pathText(device.dir)}\`.${why}`
      : why.trim();
    return [...(where ? [`<sub>${where}</sub>`, ""] : []), ...markers];
  };
  const assemble = (flowLines, shotLines, showShots) =>
    [
      ...head,
      ...table,
      "",
      ...(flowLines ? ["**Flows**", "", flowLines, ""] : []),
      ...(shotLines.length ? [...shotLines, ""] : []),
      ...footer(showShots),
    ].join("\n");

  let shotsShown = true;
  let body = assemble(flows, shots.block, true);
  if (body.length > COMMENT_MAX_CHARS) {
    const where = device.localFile ? `\`${pathText(device.localFile)}\`` : "the run directory";
    body = assemble(
      `_The flow list is too long for this comment; see ${where}._`,
      shots.block,
      true,
    );
  }
  if (body.length > COMMENT_MAX_CHARS) {
    shotsShown = false;
    body = assemble(null, [], false);
  }

  const secretHits = laneSecretHits([device]);
  const withheld = { device: device.withheld || !device.covered };
  const bodyHits = scanLaneText(body, secrets);
  if (bodyHits.length > 0) {
    shotsShown = false;
    for (const h of bodyHits) secretHits.push(`body:${h}`);
    body = [
      head[0],
      "",
      `The rest of this comment was withheld: it matched a secret pattern (${bodyHits.join(", ")}).`,
      "",
      // Fixed text and markers only, as composeVerifyReport's.
      WITHHELD_LOCAL_LINE,
      "",
      ...markers,
    ].join("\n");
    withheld.device = withheld.device || device.text != null;
  }
  return {
    body,
    verdict,
    withheld,
    secretHits,
    images: { device: shotsShown ? shots.embedded : 0 },
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

class UsageError extends Error {}

function required(flags, name) {
  const v = flags[name];
  if (v == null || v === "") throw new UsageError(`--${name} required`);
  return v;
}

function readOptional(file) {
  if (!file) return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function jsonFlag(flags, name, fallback, check) {
  const raw = flags[name];
  if (raw == null || raw === "") return fallback;
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new UsageError(`--${name} is not valid JSON`);
  }
  if (!check(v)) throw new UsageError(`--${name} has the wrong shape`);
  return v;
}

// "" (flag given empty) = the lanes never had this secret; otherwise the value,
// or null when the file can't be read or the flag is missing (fail closed).
function secretFlag(flags, name, key) {
  if (flags[name] === "") return "";
  return readSecretValue(flags[name], key);
}

export function render(argv) {
  const { flags } = parseFlags(argv);
  const kind = flags.kind ?? "verify";
  if (kind === "device") return renderDevice(flags);
  if (kind !== "verify") throw new UsageError(`invalid --kind: ${kind}`);
  const issue = required(flags, "issue");
  if (!POSITIVE_INT.test(issue)) throw new UsageError(`invalid --issue: ${issue}`);
  const pr = required(flags, "pr");
  if (!POSITIVE_INT.test(pr)) throw new UsageError(`invalid --pr: ${pr}`);
  const sha = required(flags, "sha");
  if (!FULL_SHA.test(sha)) throw new UsageError(`invalid --sha (40 hex): ${sha}`);
  const out = required(flags, "out");
  const platforms = jsonFlag(
    flags,
    "platforms",
    {},
    (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  );
  const gaps = jsonFlag(flags, "gaps", [], (v) => Array.isArray(v));

  const lane = (key) => {
    const dir = flags[`${key}-dir`] ?? "";
    return {
      state: flags[`${key}-state`] ?? "none",
      dir,
      text: dir ? readOptional(path.join(dir, LANES[key].file)) : null,
    };
  };

  const result = composeVerifyReport({
    sha,
    pr,
    platforms,
    betaLanes: flags["beta-lanes"] ?? "",
    betaReused: jsonFlag(flags, "beta-reused", [], (v) => Array.isArray(v)),
    scenario: readOptional(flags["scenario-file"]),
    shell: lane("shell"),
    browser: lane("browser"),
    device: deviceInput(flags),
    deviceState: flags["device-state"] ?? "",
    gaps,
    crNote: flags["cr-note"] ?? "",
    secrets: {
      password: secretFlag(flags, "account-file", "FACTORY_BROWSER_PASSWORD"),
      bypass: secretFlag(flags, "bypass-file", "VERCEL_AUTOMATION_BYPASS_SECRET"),
      signinKey: secretFlag(flags, "signin-key-file", "DEV_SUPABASE_SERVICE_ROLE_KEY"),
      devicePassword: secretFlag(flags, "device-account-file", "E2E_TEST_PASSWORD"),
    },
    images: { ...browserImages(flags), ...deviceImages(flags) },
  });
  writeFileSync(out, result.body);
  return {
    verdict: result.verdict,
    withheld: result.withheld,
    secretHits: result.secretHits,
    images: result.images,
  };
}

// The Web lane's upload record. A flag left out or given as "" means no upload
// was tried (the report reads as before); a file that can't be read is a
// failed upload.
function browserImages(flags) {
  const file = flags["browser-images"];
  if (!file) return {};
  return { browser: readUpload(file) ?? { ok: false, reason: "unreadable" } };
}

// The device lane's upload record, read like the Web lane's.
function deviceImages(flags) {
  const file = flags["device-images"];
  if (!file) return {};
  return { device: readUpload(file) ?? { ok: false, reason: "unreadable" } };
}

// The device lane's input: --device-out (its device-output.json) and the run
// dir it sits in. Left out or "": the lane is off. A file that can't be read
// or parsed is no device output, so every row reads as before.
function deviceInput(flags) {
  const file = flags["device-out"];
  if (!file) return null;
  return { output: parseJsonText(readOptional(file)), dir: path.dirname(path.resolve(file)) };
}

function parseJsonText(text) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// --run-ended 1: the caller knows the run is over (bash posts the follow-up
// only for a run the ledger says ended). Left out or 0: only the output's
// finishedAt says so.
function runEndedFlag(flags) {
  const v = flags["run-ended"];
  if (v === undefined || v === "0") return false;
  if (v === "1") return true;
  throw new UsageError(`invalid --run-ended (0 or 1): ${v}`);
}

// --kind device: the device lane's follow-up comment.
function renderDevice(flags) {
  const issue = required(flags, "issue");
  if (!POSITIVE_INT.test(issue)) throw new UsageError(`invalid --issue: ${issue}`);
  const pr = required(flags, "pr");
  if (!POSITIVE_INT.test(pr)) throw new UsageError(`invalid --pr: ${pr}`);
  const sha = required(flags, "sha");
  if (!FULL_SHA.test(sha)) throw new UsageError(`invalid --sha (40 hex): ${sha}`);
  const out = required(flags, "out");
  const input = deviceInput({ "device-out": required(flags, "device-out") });
  if (input.output === null) throw new Error("--device-out can't be read as JSON");
  const result = composeDeviceReport({
    sha,
    pr,
    output: input.output,
    dir: input.dir,
    images: deviceImages(flags).device ?? null,
    secrets: { devicePassword: secretFlag(flags, "device-account-file", "E2E_TEST_PASSWORD") },
    ended: runEndedFlag(flags),
  });
  writeFileSync(out, result.body);
  return {
    verdict: result.verdict,
    withheld: result.withheld,
    secretHits: result.secretHits,
    images: result.images,
  };
}

const USAGE =
  "Usage: verify-report.mjs render --issue <n> --pr <n> --sha <40-hex> --scenario-file <f> " +
  "--platforms <json> --beta-lanes <csv> [--beta-reused <json>] --shell-state <state> --shell-dir <dir> " +
  "--browser-state <state> --browser-dir <dir> --gaps <json> --cr-note <text> " +
  "--account-file <f> --bypass-file <f> --signin-key-file <f> " +
  "[--browser-images <upload.json>] [--device-out <device-output.json> " +
  "--device-account-file <f> [--device-images <upload.json>]] [--device-state <state>] " +
  "--out <body-file>\n" +
  "       verify-report.mjs render --kind device --issue <n> --pr <n> --sha <40-hex> " +
  "--device-out <device-output.json> --device-account-file <f> " +
  "[--device-images <upload.json>] [--run-ended 0|1] --out <body-file>\n";

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "render") {
    process.stdout.write(JSON.stringify(render(rest)) + "\n");
    return 0;
  }
  process.stdout.write(USAGE);
  return cmd && cmd !== "--help" && cmd !== "-h" ? 2 : 0;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
    // parseFlags' "Missing value for --x" is a usage error too.
    process.exit(err instanceof UsageError || /^Missing value for --/.test(err.message) ? 2 : 1);
  }
}
