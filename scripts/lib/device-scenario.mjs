// The device lane's phase (b): the scenario's iOS / Android steps (ADR-0106
// decision 2), run by device-lane.mjs's supervisor after the repo flows, on
// the same booted device with the same app installed. Off unless
// FACTORY_DEVICE_SCENARIO=1, and only for a platform the In Test scenario has
// a section for.
//
// A guarded claude session translates the platform's scenario sections into
// Maestro YAML. It never touches the device and never sees the account:
//   - `claude -p --no-chrome --strict-mcp-config --setting-sources ""
//     --permission-mode dontAsk`, tools Bash, Read, Grep, Glob and Write,
//     under verify-guard.mjs's device-scenario mode (Write only to
//     flows/NN-<slug>.yaml and .seq.yaml, Bash only `device-run` and read-only commands,
//     everything only inside its own directory);
//   - the lane's allowlisted environment (verify-lane.mjs laneEnv): no GitHub
//     token, no password, no FACTORY_DEVICE_ACCOUNT_FILE;
//   - its directory, <runDir>/scenario-<platform>/, holds flows/ (its own
//     YAML), examples/ (a few repo flows, read-only references), helpers/
//     (the vetted sign-in helper and the supervisor's wrapper around it, and
//     the supervisor-written keep-state sign-in, sign-in-keep.yaml with its
//     steps: the only external files runFlow may name), requests/,
//     iter-shots/ and bin/.
//
// `device-run flows/NN-<slug>.yaml` is bin/device-run, a wrapper that runs
// nothing: it drops requests/<n>.json and waits for <n>.result.json. The
// supervisor, the session's parent, serves each request outside the session:
// it snapshots the flow (and every run-local flow it runFlows) into private/,
// validates the snapshot (device-flow-validate.mjs), runs it with the lane's
// Maestro runner (the password only in Maestro's environment, a fresh RUN_ID,
// the adb-drop retry) and answers with the filtered JUnit lines, the
// validator's errors and the names of screenshots it took into iter-shots/,
// which only the session sees. At most FACTORY_DEVICE_SCENARIO_RUNS runs and
// FACTORY_DEVICE_SCENARIO_MIN minutes per session: past either, its process
// group is killed.
//
// The evidence is a final pass (ADR-0106 decision 8): once the session's
// process group is confirmed gone, every flows/*.yaml is validated again and
// re-run in order on a fresh app state, and only those runs' supervisor
// screenshots go to evidence/ and shots.json. Their rows join the platform's
// flows as `scenario: <file>`; the session's own summary (secret-scanned,
// capped) is platforms.<p>.scenarioSummary. A session that fails or times out
// never touches phase (a)'s rows.
//
// Sequences (ADR-0106, update 2026-11-28): flows/NN-<slug>.seq.yaml lists
// flows of the run and the supervisor's probes (device-sequence.mjs,
// device-probes.mjs). The supervisor runs it with ONE reset and ONE sign-in
// at its start, then its steps in order with no reset between them, so app
// state carries from step to step; the first failing step ends it and the
// rest are reported as not run. It counts as one of the session's runs. Each
// flow step is snapshotted and validated like a plain flow. A probe is the
// only host access a session gets: a fixed check (files, xattr, log,
// backup-restore) with a validated path or text, run by the supervisor as
// argv, its output filtered before anyone sees it. In the final pass a
// sequence is one row, with a line per step; its probe outputs are evidence
// on the same terms as the screenshots: captured by the supervisor, after the
// session ended. helpers/sign-in-keep.yaml is the sign-in a sequence's flow
// can use after signing out: it signs in only when the app shows Log In, and
// clears and restarts nothing (signInKeepStepsYaml). A backup-restore probe
// that leaves the app uninstalled stops the session's runs, and the final
// pass installs the app again before it runs anything (or reports why not).

import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  APP_ID,
  Interrupt,
  androidApkPath,
  captureShot,
  flowSlug,
  avdExists,
  iosAppPath,
  capScenarioSections,
  groupAlive,
  isAdbDrop,
  killGroup,
  makeMaestro,
  nextRunEpoch,
  platformVerdict,
  recordGroup,
  runFlowOnce,
  scenarioPlanned,
  sanitizeLine,
  screencapTo,
  signInPreludeYaml,
} from "./device-lane.mjs";
import { E2E_DIR, flowNeedsSignIn, MOBILE_HEADING, scenarioSectionsFor } from "./device-plan.mjs";
import { LANGUAGE_CHECK_FILE, LANGUAGE_CHECK_MS, signInFailureLine } from "./device-language.mjs";
import { MAX_FLOW_BYTES, normaliseRef, validateFlow } from "./device-flow-validate.mjs";
import {
  filterLaneText,
  laneSecretHits,
  normaliseLaneText,
  reinstall,
  runProbe,
} from "./device-probes.mjs";
import {
  FOLLOWUP_BEGIN,
  FOLLOWUP_END,
  extractFollowupBlock,
  stripFollowupBlocks,
} from "./factory-followup.mjs";
import { parseBlockJson } from "./factory-split.mjs";
import { stepLabel, validateSequence } from "./device-sequence.mjs";
import {
  clearFieldYaml,
  erasePasswordYaml,
  hidePasswordYaml,
  LOGIN_HEADING,
  LOGIN_IDS,
  PASSWORD_DOTS,
  passwordCleanupYaml,
  signInCleanStepsIosYaml,
  signInFailureDetail,
} from "./device-sign-in.mjs";
import {
  DEVICE_FLOW_FILE_RE,
  DEVICE_RUN_BIN,
  DEVICE_SEQ_FILE_RE,
  DEVICE_SCENARIO_MODE,
  writeGuardFiles,
} from "./verify-guard.mjs";
import {
  DEVICE_SCENARIO_TOOL_LIST,
  assertSafeClaudeArgs,
  buildClaudeArgs,
  checkGuard,
  laneEnv,
  parseJson,
  readKnobs,
  readText,
  rmQuiet,
  writeJsonAtomic,
} from "./verify-lane.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const LIB_DIR = path.dirname(THIS_FILE);
const DEVICE_LANE = path.join(LIB_DIR, "device-lane.mjs");
const RUN_CLAUDE = path.join(LIB_DIR, "run-claude.mjs");
export const PROMPT_FILE = path.resolve(LIB_DIR, "..", "factory-device-prompt.md");

const MINUTE_MS = 60_000;
// Time kept after a session for the final pass, out of the run's deadline.
const FINAL_RESERVE_MS = 20 * MINUTE_MS;
// Kept for each platform still to come after this one in the run.
const PLATFORM_RESERVE_MS = 60 * MINUTE_MS;
// A session with less than this left isn't worth starting.
const MIN_SESSION_MS = 10 * MINUTE_MS;
// After the run cap is reached the session may still write its summary.
const RUN_CAP_GRACE_MS = 2 * MINUTE_MS;
const POLL_MS = 1_000;
// The wrapper waits at most this long per call (the Bash tool's own cap is 10
// minutes); a longer run is waited for again with `device-run --wait <n>`.
const WRAPPER_WAIT_MAX_SEC = 540;
export const SUMMARY_MAX = 4096;
// Below the model's image limit (about 5 MB).
const SHOT_MAX_BYTES = 4.5 * 1024 * 1024;
const REQUEST_RE = /^([1-9][0-9]{0,3})\.json$/;
// A few repo flows, copied as read-only examples of the app's selectors.
export const EXAMPLE_FLOWS = Object.freeze([
  "02-create-notebook.yaml",
  "03-create-edit-note.yaml",
  "04-trash-restore.yaml",
  "search.yaml",
]);
// 04-trash-restore.yaml taps the iOS tab label ("Trash, tab.*"), which
// Android's bare-title tab never matches, so Android's examples leave it out.
const IOS_ONLY_EXAMPLES = Object.freeze(["04-trash-restore.yaml"]);

/** The example flows a <platform> ("android" | "ios") scenario session gets. */
export function exampleFlowsFor(platform) {
  if (platform === "android") return EXAMPLE_FLOWS.filter((n) => !IOS_ONLY_EXAMPLES.includes(n));
  return [...EXAMPLE_FLOWS];
}
export const SIGN_IN_HELPER = "helpers/sign-in-clean.yaml";
// The supervisor's wrapper around the vetted helper: it maps the account's
// variables onto the helper's, so a session's flow signs in with
// `runFlow: ../helpers/sign-in.yaml` and never names a credential. The helper
// itself isn't a runFlow target: without the wrapper's bindings it has no
// account to sign in with.
export const SIGN_IN_WRAPPER = "helpers/sign-in.yaml";
// The keep-state sign-in (signInKeepYaml): signs in only when the app is on
// Log In, without the clean start. It runs sign-in-keep-steps.yaml
// (signInKeepStepsYaml), which, like the vetted helper, isn't a runFlow target
// of its own. Both are written by the supervisor, whatever the PR head holds.
export const SIGN_IN_KEEP = "helpers/sign-in-keep.yaml";
export const SIGN_IN_KEEP_STEPS = "helpers/sign-in-keep-steps.yaml";
// On iOS, the clean sign-in the wrapper runs: written by the supervisor
// (signInCleanStepsIosYaml), whatever the PR head's sign-in-clean.yaml holds.
// Not a runFlow target of its own: without the wrapper it has no account.
export const SIGN_IN_CLEAN_STEPS = "helpers/sign-in-clean-steps.yaml";
// The first two sign-in failures in a session don't use one of its runs.
export const SIGN_IN_GIVE_BACKS = 2;
// At most this many steps of a sequence's answer carry their full output.
const STEP_LINES_MAX = 40;

// ── scenario sections ───────────────────────────────────────────────────────

// scenarioSectionsFor lives in device-plan.mjs, so device-lane.mjs can tell
// which platforms run a session (scenarioPlanned) without importing this module.
export { scenarioSectionsFor };

/**
 * `device-lane.mjs scenario-file`: the mobile sections of the factory's
 * scenario comment for exactly <sha> (factory-bundle.mjs's selectors), as a
 * mode-600 JSON file at <out>. Nothing is written when there are none.
 */
export async function writeScenarioFile({ commentsText, sha, out, fs = nodeFs }) {
  const { extractScenarioSections, selectScenarioComment } = await import("./factory-bundle.mjs");
  const comments = parseJson(commentsText, null);
  const scenario = selectScenarioComment(Array.isArray(comments) ? comments : [], sha);
  // Capped as `start` reads them back, so the file stays small.
  const sections = capScenarioSections(
    scenario
      ? extractScenarioSections(scenario.body).filter((s) => MOBILE_HEADING.test(s.heading))
      : [],
  );
  rmQuiet(fs, out);
  if (!sections.length) return { written: false, sections: 0 };
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sections)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, out);
  return { written: true, sections: sections.length };
}

// ── the session's directory ─────────────────────────────────────────────────

/**
 * The supervisor's wrapper around the clean sign-in (helpers/sign-in.yaml):
 * the lane's prelude, pointed at the steps beside it (runFlow paths are
 * relative to the file that names them), then, when the sign-in didn't reach
 * Notebooks, the password erased before the wrapper fails
 * (passwordCleanupYaml). On iOS the steps are the supervisor's
 * (SIGN_IN_CLEAN_STEPS), and the cleanup ends with a heading tap that closes
 * the keyboard and iOS's edit menu, so the failure screenshot shows the form;
 * on Android they are the PR head's vetted helper (SIGN_IN_HELPER).
 */
export function signInWrapperYaml(platform = "android") {
  const ios = platform === "ios";
  const steps = path.basename(ios ? SIGN_IN_CLEAN_STEPS : SIGN_IN_HELPER);
  const lines = signInPreludeYaml()
    .replace(`file: ${SIGN_IN_HELPER}`, `file: ${steps}`)
    .split("\n");
  const file = lines.findIndex((l) => l.trim() === `file: ${steps}`);
  // The steps' failure is the cleanup's to report: it fails the wrapper.
  lines.splice(file + 1, 0, "    optional: true");
  while (lines.at(-1) === "") lines.pop();
  return [...lines, ...passwordCleanupYaml("", { closeKeyboard: ios }), ""].join("\n");
}

/**
 * helpers/sign-in-keep-steps.yaml: the lane's account signed in on the Log
 * In screen the app shows now, without clearing or restarting anything.
 * Written by the supervisor, not stripped from the PR head's
 * sign-in-clean.yaml: that helper's retry restarts the app on iOS (stopApp,
 * launchApp) to clear the save-password sheet, and a fresh start of the
 * app's JavaScript would hide what issue #867's "in the same app run" checks.
 * Here:
 *   - the form may hold what a flow typed before: the password is hidden,
 *     both fields are emptied (clearFieldYaml), and the password is typed
 *     only once its field shows no dots, so it never lands beside text a
 *     flow left there;
 *   - iOS's save-password sheet (drawn out of process, it hides the app from
 *     Maestro) is cleared by sending the app to the background and bringing
 *     it back (`launchApp: stopApp: false`), only when Notebooks isn't
 *     visible: the process keeps running;
 *   - each attempt is an `optional` runFlow, so whatever command of it
 *     fails, the cleanup after it runs: a sign-in that doesn't reach
 *     Notebooks hides and erases the password, then fails
 *     (passwordCleanupYaml), and the retry signs in again.
 */
export function signInKeepStepsYaml() {
  const id = (k) => [`id: "${LOGIN_IDS[k]}"`];
  return [
    `appId: ${APP_ID}`,
    "---",
    "# Written by the factory's device lane (device-scenario.mjs): signs in as",
    "# SIGN_IN_EMAIL / SIGN_IN_PASSWORD on the app's Log In screen, keeping the",
    "# app's state and its process. Run only through sign-in-keep.yaml.",
    "- retry:",
    "    maxRetries: 2",
    "    commands:",
    "      - runFlow:",
    "          optional: true",
    "          commands:",
    "            - runFlow:",
    "                when:",
    '                  visible: "Log In"',
    "                commands:",
    ...hidePasswordYaml("                  "),
    ...clearFieldYaml("email", "                  "),
    "                  - inputText: ${SIGN_IN_EMAIL}",
    `                  - tapOn: "${LOGIN_HEADING}"`,
    ...clearFieldYaml("password", "                  "),
    "                  - assertNotVisible:",
    ...id("password").map((l) => `                      ${l}`),
    `                      text: "${PASSWORD_DOTS}"`,
    "                  - inputText: ${SIGN_IN_PASSWORD}",
    `                  - tapOn: "${LOGIN_HEADING}"`,
    "                  - tapOn:",
    ...id("button").map((l) => `                      ${l}`),
    "            - extendedWaitUntil:",
    '                visible: "Notebooks"',
    "                timeout: 8000",
    "                optional: true",
    "            - runFlow:",
    "                when:",
    "                  platform: iOS",
    '                  notVisible: "Notebooks"',
    "                commands:",
    "                  - pressKey: Home",
    "                  - launchApp:",
    "                      stopApp: false",
    "            - extendedWaitUntil:",
    '                visible: "Notebooks"',
    "                timeout: 30000",
    "                optional: true",
    ...passwordCleanupYaml("      "),
    "",
  ].join("\n");
}

/**
 * helpers/sign-in-keep.yaml: the app brought up without a restart, then
 * signInKeepStepsYaml only when it shows Log In, with signInWrapperYaml's
 * account bindings. App data, the app's process and the session's place in
 * the app survive. The steps run `optional`, and when the login form is
 * still showing after them the password is hidden and erased, then the
 * helper fails: the steps' own cleanup is not the only one.
 */
export function signInKeepYaml() {
  const prelude = signInPreludeYaml().split("\n");
  const env = prelude.slice(prelude.findIndex((l) => l.trim() === "env:")).filter(Boolean);
  return [
    `appId: ${APP_ID}`,
    "---",
    "# Written by the factory's device lane (device-scenario.mjs): signs in as the",
    "# lane's account only when the app shows Log In, and keeps the app's state:",
    "# no clearState, no clearKeychain, and a running app isn't stopped.",
    "- launchApp:",
    "    stopApp: false",
    "- extendedWaitUntil:",
    '    visible: "Log In|Notebooks"',
    "    timeout: 60000",
    "    optional: true",
    "- runFlow:",
    "    when:",
    '      visible: "Log In"',
    `    file: ${path.basename(SIGN_IN_KEEP_STEPS)}`,
    "    optional: true",
    ...env,
    // Still on the login form: whatever failed, the password is erased
    // before this helper fails (a flow may have run it `optional`).
    "- runFlow:",
    "    when:",
    "      visible:",
    `        id: "${LOGIN_IDS.password}"`,
    "    commands:",
    ...erasePasswordYaml("      "),
    '      - assertVisible: "Notebooks"',
    "",
  ].join("\n");
}

/**
 * A clean, signed-out app: the reset before each scenario flow. <stopAfter>
 * (a flow the lane signs in first: the sign-in starts the app itself) stops
 * the app; a `no-sign-in` flow starts with it running, on its login screen.
 */
export function scenarioResetYaml(platform, { stopAfter = true } = {}) {
  return [
    `appId: ${APP_ID}`,
    "---",
    "# Written by the device lane (device-scenario.mjs): a clean app before a scenario flow.",
    ...(platform === "android" ? ["- setAirplaneMode: disabled"] : []),
    "- clearKeychain",
    "- launchApp:",
    "    clearState: true",
    ...(stopAfter ? ["- stopApp"] : []),
    "",
  ].join("\n");
}

/** bin/device-run: the session's only way to ask for a run. */
export function deviceRunScript({ nodePath, modulePath = DEVICE_LANE, dir, timeoutSec }) {
  for (const [label, p] of [
    ["node", nodePath],
    ["module", modulePath],
    ["dir", dir],
  ]) {
    if (!path.isAbsolute(p) || p.includes("'") || /[\u0000-\u001f]/.test(p)) {
      throw new Error(`device-run: unusable ${label} path`);
    }
  }
  if (!Number.isInteger(timeoutSec) || timeoutSec <= 0) throw new Error("device-run: bad timeout");
  return [
    "#!/bin/sh",
    "# Asks the device lane's supervisor to validate and run a flow (device-lane.mjs device-run).",
    `exec '${nodePath}' '${modulePath}' device-run --dir '${dir}' --timeout-sec ${timeoutSec} -- "$@"`,
    "",
  ].join("\n");
}

function copyIfFile(fs, from, to, maxBytes = MAX_FLOW_BYTES * 4) {
  try {
    const st = fs.lstatSync(from);
    if (!st.isFile() || st.size > maxBytes) return false;
    fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The helpers a flow may runFlow into <dir>/helpers: the clean sign-in with
 * the supervisor's wrapper around it, and the supervisor's keep-state
 * sign-in. On iOS the clean sign-in is the supervisor's
 * (SIGN_IN_CLEAN_STEPS); on Android it is the vetted helper from the build
 * root (the PR head). Returns the runFlow references (`../helpers/…`) of the
 * wrappers written, which are the only helpers the validator lets a flow
 * name: an Android PR head without sign-in-clean.yaml gets no sign-in.yaml.
 */
function writeHelpers(fs, root, dir, platform) {
  const helpers = path.join(dir, "helpers");
  fs.mkdirSync(helpers, { recursive: true, mode: 0o700 });
  const written = [];
  let haveSteps;
  if (platform === "ios") {
    fs.writeFileSync(path.join(dir, SIGN_IN_CLEAN_STEPS), signInCleanStepsIosYaml(), {
      mode: 0o600,
    });
    haveSteps = true;
  } else {
    haveSteps = copyIfFile(
      fs,
      path.join(root, E2E_DIR, SIGN_IN_HELPER),
      path.join(dir, SIGN_IN_HELPER),
    );
  }
  if (haveSteps) {
    fs.writeFileSync(path.join(dir, SIGN_IN_WRAPPER), signInWrapperYaml(platform), {
      mode: 0o600,
    });
    written.push(`../${SIGN_IN_WRAPPER}`);
  }
  fs.writeFileSync(path.join(dir, SIGN_IN_KEEP_STEPS), signInKeepStepsYaml(), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, SIGN_IN_KEEP), signInKeepYaml(), { mode: 0o600 });
  written.push(`../${SIGN_IN_KEEP}`);
  return written;
}

/** <runDir>/scenario-<platform>/ and the session's files outside it. */
export function prepareScenarioDir(ctx, platform, root) {
  const { deps, meta, runDir } = ctx;
  const fs = deps.fs;
  const cwd = path.join(runDir, `scenario-${platform}`);
  const outside = path.join(runDir, "private", `scenario-${platform}`);
  rmQuiet(fs, cwd);
  rmQuiet(fs, outside);
  const dirs = {
    cwd,
    flows: path.join(cwd, "flows"),
    requests: path.join(cwd, "requests"),
    iterShots: path.join(cwd, "iter-shots"),
    examples: path.join(cwd, "examples"),
    bin: path.join(cwd, "bin"),
    outside,
    guard: path.join(outside, "guard"),
    ghEmpty: path.join(outside, "gh-empty"),
    snapshots: path.join(outside, "snapshots"),
    out: path.join(outside, "session-output.txt"),
    err: path.join(outside, "session-stderr.log"),
  };
  for (const d of [
    cwd,
    dirs.flows,
    dirs.requests,
    dirs.iterShots,
    dirs.examples,
    dirs.bin,
    outside,
    dirs.guard,
    dirs.ghEmpty,
    dirs.snapshots,
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const examples = exampleFlowsFor(platform).filter((name) =>
    copyIfFile(fs, path.join(root, E2E_DIR, name), path.join(dirs.examples, name)),
  );
  const helperRefs = writeHelpers(fs, root, cwd, platform);
  const timeoutSec = meta.knobs.flowTimeoutMin * 60 * 3;
  fs.writeFileSync(
    path.join(dirs.bin, DEVICE_RUN_BIN),
    deviceRunScript({ nodePath: meta.bins.node, dir: cwd, timeoutSec }),
    { mode: 0o700 },
  );
  return { ...dirs, exampleNames: examples, helperRefs };
}

// ── validation of a flow and what it runFlows ───────────────────────────────

/** flows/ names a flow in flows/<from> may runFlow, relative to flows/: the run's other flows and the helpers written. */
function runFlowAllowFor(names, self, helperRefs) {
  return [...names.filter((n) => n !== self), ...helperRefs];
}

function listFlowNames(fs, flowsDir, re = DEVICE_FLOW_FILE_RE) {
  try {
    return fs
      .readdirSync(flowsDir)
      .filter((n) => re.test(n))
      .sort();
  } catch {
    return [];
  }
}

/** flows/'s plain flows and sequences, in name order: what the final pass runs. */
function listScenarioNames(fs, flowsDir) {
  return [
    ...listFlowNames(fs, flowsDir),
    ...listFlowNames(fs, flowsDir, DEVICE_SEQ_FILE_RE),
  ].sort();
}

function isSequenceName(name) {
  return DEVICE_SEQ_FILE_RE.test(name);
}

/**
 * Copy flows/<name>, and every run-local flow it runFlows, into a fresh
 * snapshot dir beside a copy of the helpers, validating each copy. What runs
 * is the snapshot: the session can't change a file between the check and the
 * run. With <keepApp> (a sequence's flow step) neither the flow nor what it
 * runFlows may restart, stop or clear the app (validateFlow's keepApp).
 * {ok, errors, dir, file, text}.
 */
export function snapshotFlow(ctx, { platform, dirs, root, name, tag, keepApp = false }) {
  const fs = ctx.deps.fs;
  const snap = path.join(dirs.snapshots, tag);
  rmQuiet(fs, snap);
  fs.mkdirSync(path.join(snap, "flows"), { recursive: true, mode: 0o700 });
  const helperRefs = writeHelpers(fs, root, snap, platform);
  const names = listFlowNames(fs, dirs.flows);
  const errors = [];
  const texts = {};
  const visit = (n, stack) => {
    if (stack.includes(n)) {
      errors.push(`${[...stack, n].join(" → ")}: runFlow goes round in a circle`);
      return;
    }
    if (Object.hasOwn(texts, n)) return;
    const src = path.join(dirs.flows, n);
    let text;
    try {
      const st = fs.lstatSync(src);
      if (!st.isFile()) throw new Error("not a plain file");
      if (st.size > MAX_FLOW_BYTES) throw new Error(`larger than ${MAX_FLOW_BYTES / 1024} KB`);
      text = fs.readFileSync(src, "utf8");
    } catch (err) {
      errors.push(`flows/${n}: can't be read (${err.message})`);
      return;
    }
    texts[n] = text;
    // A retired flow never runs through a reference either: the final pass
    // leaves it out, so the flow that names it is rejected.
    if (stack.length && isRetiredText(text)) {
      errors.push(
        `flows/${stack.at(-1)}: runFlow names flows/${n}, which is marked \`# device-lane: skip\``,
      );
      return;
    }
    const v = validateFlow(text, {
      platform,
      runFlowAllow: runFlowAllowFor(names, n, helperRefs),
      keepApp,
    });
    for (const e of v.errors) errors.push(`flows/${n}: ${e}`);
    for (const ref of v.runFlows) {
      const local = normaliseRef(ref);
      if (local && !local.startsWith("../")) visit(local, [...stack, n]);
    }
  };
  if (!DEVICE_FLOW_FILE_RE.test(name) || !names.includes(name)) {
    return { ok: false, errors: [`flows/${name} doesn't exist`], dir: snap };
  }
  visit(name, []);
  if (errors.length) return { ok: false, errors: errors.slice(0, 20), dir: snap };
  for (const [n, text] of Object.entries(texts)) {
    fs.writeFileSync(path.join(snap, "flows", n), text, { mode: 0o600 });
  }
  return {
    ok: true,
    errors: [],
    dir: snap,
    file: path.join(snap, "flows", name),
    text: texts[name],
  };
}

/**
 * Validate flows/<name>, a sequence, and snapshot each flow step
 * (snapshotFlow, so each is validated with what it runFlows). What runs is
 * the snapshots, taken before anything runs. The flow steps keep the app
 * running (keepApp) unless the sequence says `# device-lane: restarts-app`.
 * {ok, errors, dir, name, needsSignIn, restartsApp, steps}: each flow step
 * carries its snapshot as `snap`.
 */
export function snapshotSequence(ctx, { platform, dirs, root, name, tag }) {
  const fs = ctx.deps.fs;
  const snap = path.join(dirs.snapshots, tag);
  rmQuiet(fs, snap);
  fs.mkdirSync(snap, { recursive: true, mode: 0o700 });
  // The sign-in at the sequence's start runs from here.
  writeHelpers(fs, root, snap, platform);
  const names = listFlowNames(fs, dirs.flows, DEVICE_SEQ_FILE_RE);
  if (!isSequenceName(name) || !names.includes(name)) {
    return { ok: false, errors: [`flows/${name} doesn't exist`], dir: snap };
  }
  let text;
  try {
    const st = fs.lstatSync(path.join(dirs.flows, name));
    if (!st.isFile()) throw new Error("not a plain file");
    if (st.size > MAX_FLOW_BYTES) throw new Error(`larger than ${MAX_FLOW_BYTES / 1024} KB`);
    text = fs.readFileSync(path.join(dirs.flows, name), "utf8");
  } catch (err) {
    return { ok: false, errors: [`flows/${name}: can't be read (${err.message})`], dir: snap };
  }
  const v = validateSequence(text, { platform, flowNames: listFlowNames(fs, dirs.flows) });
  if (!v.ok) return { ok: false, errors: v.errors.map((e) => `flows/${name}: ${e}`), dir: snap };
  const errors = [];
  const steps = v.steps.map((step, i) => {
    if (step.kind !== "flow") return step;
    const flowSnap = snapshotFlow(ctx, {
      platform,
      dirs,
      root,
      name: step.name,
      tag: `${tag}-step-${i + 1}`,
      keepApp: !v.restartsApp,
    });
    if (!flowSnap.ok) {
      for (const e of flowSnap.errors) errors.push(`flows/${name} step ${i + 1}: ${e}`);
    }
    return { ...step, snap: flowSnap };
  });
  if (errors.length) return { ok: false, errors: errors.slice(0, 20), dir: snap };
  return {
    ok: true,
    errors: [],
    dir: snap,
    name: v.name,
    needsSignIn: v.needsSignIn,
    restartsApp: v.restartsApp,
    steps,
    text,
  };
}

// ── one scenario flow on the device ─────────────────────────────────────────

/**
 * One supervisor step (the reset, the sign-in) with the Android adb-drop
 * retry the flows get: {ok, timedOut}.
 */
async function runStepFlow(ctx, { platform, maestro, file, junit, log, epoch }) {
  let r = await maestro(file, junit, log, epoch);
  if (
    platform === "android" &&
    r.code !== 0 &&
    !r.timedOut &&
    isAdbDrop(readText(ctx.deps.fs, log))
  ) {
    ctx.log(`maestro: ${platform} ${path.basename(file)} lost the device (adb); retrying once`);
    rmQuiet(ctx.deps.fs, junit);
    r = await maestro(file, junit, log, epoch);
  }
  return { ok: r.code === 0 && !r.timedOut, timedOut: Boolean(r.timedOut) };
}

/**
 * What a scenario run (a flow, or a sequence) is made of, in <dir>:
 *   - maestroIn(sub): a Maestro runner working in <dir>/out/<sub> (cwd and
 *     --test-output-dir both: Maestro 2.x writes takeScreenshot files under
 *     the latter, older versions into the former), so each call's
 *     screenshots are only its own;
 *   - io(step): its JUnit and log paths under the platform's raw dir;
 *   - late(): <deadlineMs> (a session's cap) has passed;
 *   - setup(attempt): the reset, then the sign-in when <needsSignIn> (the
 *     clean sign-in through its wrapper in <dir>): null when both passed,
 *     else the row's failure ({failure, resetFailed} or {failure,
 *     signInFailed}). <attempt> names the step's output dirs: 1, 2, … for
 *     the adb-drop retries, "retry" for the final pass's second sign-in. A
 *     failed sign-in's failure names the step it stopped at, from Maestro's
 *     debug output (signInFailureDetail).
 */
function scenarioKit(
  ctx,
  { platform, deviceId, account, dir, tag, label, needsSignIn, reset, epoch, deadlineMs },
) {
  const { deps } = ctx;
  const fs = deps.fs;
  const maestroIn = (sub) => {
    const out = path.join(dir, "out", sub);
    fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    return {
      dir: out,
      run: makeMaestro(ctx, { platform, deviceId, account, root: out, rawDir: out, deadlineMs }),
    };
  };
  const late = () => deadlineMs != null && deps.nowMs() >= deadlineMs;
  const io = (step) => [
    path.join(ctx.rawDir, `${tag}-${step}.junit.xml`),
    path.join(ctx.rawDir, `${tag}-${step}.log`),
  ];
  const setup = async (attempt) => {
    const sfx = attempt === 1 ? "" : `-${attempt}`;
    if (late()) return { failure: LATE };
    const [rj, rl] = io(`reset${sfx}`);
    const { ok: resetOk } = await runStepFlow(ctx, {
      platform,
      maestro: maestroIn(`reset-${attempt}`).run,
      file: reset,
      junit: rj,
      log: rl,
      epoch,
    });
    if (!resetOk) {
      return late()
        ? { failure: LATE }
        : { failure: "the lane's reset before this flow failed", resetFailed: true };
    }
    if (!needsSignIn) return null;
    if (late()) return { failure: LATE };
    ctx.log(`maestro: ${platform} signing in before ${label}`);
    const [sj, sl] = io(`sign-in${sfx}`);
    const m = maestroIn(`sign-in-${attempt}`);
    const signIn = await runStepFlow(ctx, {
      platform,
      maestro: m.run,
      file: path.join(dir, SIGN_IN_WRAPPER),
      junit: sj,
      log: sl,
      epoch,
    });
    if (signIn.ok) return null;
    if (late()) return { failure: LATE };
    const detail = signInFailureDetail(path.join(m.dir, "debug"), {
      secrets: account ? { password: account.password } : {},
      file: path.basename(SIGN_IN_WRAPPER),
      fs,
    });
    const [lj, ll] = io(`language${sfx}`);
    const failure = await signInFailureLine({
      detail,
      fs,
      file: path.join(dir, LANGUAGE_CHECK_FILE),
      log: ctx.log,
      timedOut: signIn.timedOut,
      run: (file) =>
        maestroIn(`language-${attempt}`).run(file, lj, ll, epoch, { maxMs: LANGUAGE_CHECK_MS }),
    });
    return { failure, signInFailed: true };
  };
  return { maestroIn, io, late, setup };
}

const LATE = "the session's time ran out before this run finished";

/** What a failed setup puts on its result besides the failure. */
function setupExtra(s) {
  const retried = s.retryFailed ? { signInRetryFailed: true } : {};
  if (s.resetFailed) return { resetFailed: true, ...retried };
  if (s.signInFailed) return { signInFailed: true, ...retried };
  return retried;
}

/**
 * The setup before <attempt> (1, or 2 for a flow's adb-drop retry), and one
 * more reset and sign-in, in their own output dirs, when its sign-in failed
 * and the run has its retry left. <retry> is the run's own {left}: 1 in the
 * final pass, 0 in a session, so a run signs in again at most once, whichever
 * setup needed it. A retry whose sign-in fails too is marked retryFailed,
 * which the final pass reads to stop retrying (finalPass). A retry whose reset
 * fails isn't: it never signed in a second time.
 */
async function setupWithRetry(ctx, kit, { platform, label, retry, attempt = 1 }) {
  const first = await kit.setup(attempt);
  if (!first?.signInFailed || retry.left <= 0 || kit.late()) return first;
  retry.left -= 1;
  ctx.log(`maestro: ${platform} sign-in before ${label} failed; resetting and signing in again`);
  const again = await kit.setup("retry");
  return again?.signInFailed ? { ...again, retryFailed: true } : again;
}

/**
 * Reset the app, sign in when the flow needs it (the vetted helper, through
 * its wrapper in the snapshot), then run the snapshot's flow. An adb-drop
 * retry repeats all three, so it starts from the same app state as the first
 * attempt. With <retrySignIn> (the final pass) the first of those sign-ins that
 * fails is tried once more, after a reset. Each Maestro call works in a
 * directory of its own under <snapshot>/out/ (reset-<attempt>,
 * sign-in-<attempt>, flow-<attempt>; the sign-in retry's are reset-retry and
 * sign-in-retry): a flow's screenshots are then only that attempt's. With
 * <deadlineMs> (a session's cap) no step starts after it and none runs past
 * it. Returns {status, failure, lines, durationS, resetFailed, signInFailed,
 * signInRetryFailed, shotsDir}. Throws Interrupt.
 */
async function runSnapshot(
  ctx,
  { platform, deviceId, account, snap, label, tag, deadlineMs = null, retrySignIn = false },
) {
  const { deps } = ctx;
  const fs = deps.fs;
  const secrets = account ? { password: account.password } : {};
  const started = deps.nowMs();
  const epoch = nextRunEpoch(ctx);
  const elapsed = () => Math.round((deps.nowMs() - started) / 1000);
  const fail = (failure, extra = {}) => ({
    status: "ERROR",
    failure,
    lines: [],
    durationS: elapsed(),
    shotsDir: null,
    ...extra,
  });
  const needsSignIn = flowNeedsSignIn(snap.text);
  if (needsSignIn && !account) return fail("needs a signed-in app, and the run has no account");
  const reset = path.join(snap.dir, ".reset.yaml");
  fs.writeFileSync(reset, scenarioResetYaml(platform, { stopAfter: needsSignIn }), {
    mode: 0o600,
  });
  const kit = scenarioKit(ctx, {
    platform,
    deviceId,
    account,
    dir: snap.dir,
    tag,
    label,
    needsSignIn,
    reset,
    epoch,
    deadlineMs,
  });
  const retry = { left: retrySignIn ? 1 : 0 };
  const first = await setupWithRetry(ctx, kit, { platform, label, retry });
  if (first) return fail(first.failure, setupExtra(first));
  const [junit, log] = kit.io("flow");
  rmQuiet(fs, junit);
  // Each attempt (an adb-drop retry is a second one) has its own output dir
  // and draws its RUN_ID from the run's counter: the first one has <epoch>.
  let attempt = 0;
  let shotsDir = null;
  let retrySetup = null;
  const flowMaestro = async (file, j, l, e) => {
    attempt += 1;
    if (attempt > 1) {
      retrySetup = await setupWithRetry(ctx, kit, { platform, label, retry, attempt });
      if (retrySetup) return { code: 1, timedOut: false };
    }
    const m = kit.maestroIn(`flow-${attempt}`);
    shotsDir = m.dir;
    return m.run(file, j, l, e);
  };
  const out = await runFlowOnce(ctx, {
    platform,
    maestro: flowMaestro,
    flowPath: snap.file,
    label,
    junit,
    log,
    epochFor: () => (attempt === 0 ? epoch : nextRunEpoch(ctx)),
    secrets,
  });
  if (retrySetup) {
    return fail(`${retrySetup.failure} (before its retry for an adb drop)`, {
      lines: out.lines,
      ...setupExtra(retrySetup),
    });
  }
  const failure = out.status !== "PASS" && kit.late() ? LATE : out.failure;
  return { ...out, failure, durationS: elapsed(), shotsDir };
}

// The step statuses a sequence's result and row may carry.
export const NOT_RUN = "NOT RUN";

export const APP_MISSING =
  "the app is no longer installed (a backup-restore probe couldn't reinstall it)";

function markAppMissing(ctx, platform) {
  ctx.appMissing = { ...(ctx.appMissing ?? {}), [platform]: true };
  ctx.log(`scenario: ${platform}: ${APP_MISSING}`);
}

function appMissing(ctx, platform) {
  return Boolean(ctx.appMissing?.[platform]);
}

/**
 * The lane's APK installed again on Android after a backup-restore left the
 * device without the app (device-probes.mjs reinstall, to its own timeout).
 * true when the app is back. iOS never loses its app this way.
 */
async function reinstallAfterProbe(ctx, platform, { deviceId, root }) {
  if (platform !== "android") return false;
  const lines = [];
  const ok = await reinstall(
    { bins: { adb: ctx.bins?.adb }, serial: deviceId, apk: androidApkPath(root) },
    (cmd, args, { timeoutMs }) =>
      ctx.deps.run(cmd, args, {
        cwd: ctx.cwd,
        env: ctx.devEnv,
        timeoutMs,
        capture: true,
        stderrFile: ctx.stepLog ?? null,
      }),
    lines,
  );
  ctx.log(`scenario: ${platform}: ${lines.join("; ")}`);
  if (ok) ctx.appMissing = { ...(ctx.appMissing ?? {}), [platform]: false };
  return ok;
}

function worstOf(statuses) {
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.includes("ERROR")) return "ERROR";
  return statuses.length && statuses.every((x) => x === "PASS") ? "PASS" : "ERROR";
}

/**
 * The probes' context for one sequence: the device, the lane's built app,
 * the sequence's start (for `log`), and a cache that resolves the iOS
 * process name once (the data container is resolved for each probe).
 */
function probeContext(ctx, { platform, deviceId, account, root, startMs, deadlineMs }) {
  const { deps } = ctx;
  return {
    platform,
    bins: {
      adb: ctx.bins?.adb,
      xcrun: ctx.bins?.xcrun,
      ...(deps.xattrPath ? { xattr: deps.xattrPath } : {}),
      ...(deps.plutilPath ? { plutil: deps.plutilPath } : {}),
    },
    serial: deviceId,
    udid: deviceId,
    apk: androidApkPath(root),
    app: iosAppPath(root),
    startMs,
    secrets: account ? { password: account.password } : {},
    cache: {},
    deadlineMs,
    nowMs: deps.nowMs,
  };
}

/**
 * One sequence on the device: one reset and (unless it says no-sign-in) one
 * sign-in, then each step in order with nothing reset between them. Every
 * flow step shares the sequence's RUN_ID, since a later step finds what an
 * earlier one made. A flow step gets runFlowOnce's adb-drop retry of that
 * flow alone: the app's state is the one the step before left. The first step
 * that doesn't pass ends the sequence; the rest are NOT RUN. Returns
 * {status, failure, durationS, steps, lines, shotsDirs, resetFailed,
 * signInFailed, signInRetryFailed}. Throws Interrupt.
 */
export async function runSequence(
  ctx,
  { platform, deviceId, account, root, seq, label, tag, deadlineMs = null, retrySignIn = false },
) {
  const { deps } = ctx;
  const fs = deps.fs;
  const secrets = account ? { password: account.password } : {};
  const startMs = deps.nowMs();
  const elapsed = () => Math.round((deps.nowMs() - startMs) / 1000);
  const steps = seq.steps.map((step) => ({
    kind: step.kind,
    label: stepLabel(step),
    status: NOT_RUN,
  }));
  const lines = [];
  const shotsDirs = [];
  const fail = (failure, extra = {}) => ({
    status: "ERROR",
    failure,
    durationS: elapsed(),
    steps,
    lines,
    shotsDirs,
    ...extra,
  });
  if (seq.needsSignIn && !account) return fail("needs a signed-in app, and the run has no account");
  const epoch = nextRunEpoch(ctx);
  const reset = path.join(seq.dir, ".reset.yaml");
  fs.writeFileSync(reset, scenarioResetYaml(platform, { stopAfter: seq.needsSignIn }), {
    mode: 0o600,
  });
  const kit = scenarioKit(ctx, {
    platform,
    deviceId,
    account,
    dir: seq.dir,
    tag,
    label,
    needsSignIn: seq.needsSignIn,
    reset,
    epoch,
    deadlineMs,
  });
  const retry = { left: retrySignIn ? 1 : 0 };
  const first = await setupWithRetry(ctx, kit, { platform, label, retry });
  if (first) return fail(first.failure, setupExtra(first));
  const probes = probeContext(ctx, {
    platform,
    deviceId,
    account,
    root,
    startMs,
    deadlineMs,
  });
  const exec = (cmd, args, { timeoutMs }) =>
    deps.run(cmd, args, {
      cwd: ctx.cwd,
      env: ctx.devEnv,
      timeoutMs,
      capture: true,
      stderrFile: ctx.stepLog ?? null,
    });
  let failure = null;
  for (const [i, step] of seq.steps.entries()) {
    const row = steps[i];
    const n = i + 1;
    // The deadline after the checkpoint, which can take time of its own: a
    // step that hasn't started stays NOT RUN.
    await ctx.checkpoint();
    if (kit.late()) {
      failure = LATE;
      break;
    }
    if (step.kind === "flow") {
      const m = kit.maestroIn(`step-${n}`);
      shotsDirs.push(m.dir);
      const [junit, log] = kit.io(`step-${n}`);
      rmQuiet(fs, junit);
      const out = await runFlowOnce(ctx, {
        platform,
        maestro: m.run,
        flowPath: step.snap.file,
        label: `${label} step ${n}: ${step.flow}`,
        junit,
        log,
        epochFor: () => epoch,
        secrets,
      });
      row.status = out.status;
      if (out.failure) row.detail = out.failure;
      lines.push(...out.lines.map((l) => `step ${n}: ${l}`));
    } else {
      ctx.log(`scenario: ${platform} ${label} step ${n}: ${row.label}`);
      const { kind: _kind, ...probe } = step;
      const r = await runProbe(probe, probes, { exec, fs });
      row.status = r.status;
      row.detail = r.detail;
      row.output = r.output;
      row.excerpt = r.excerpt;
      if (r.count != null) row.count = r.count;
      // backup-restore couldn't put the app back: nothing more runs on the
      // device until it is installed again (serveRequests, finalPass).
      if (r.appMissing) markAppMissing(ctx, platform);
      ctx.log(`scenario: ${platform} ${label} step ${n}: ${r.status} (${r.detail})`);
    }
    if (row.status !== "PASS") {
      failure = sanitizeLine(`step ${n} (${row.label}): ${row.detail ?? row.status}`, secrets);
      break;
    }
  }
  const ran = steps.filter((x) => x.status !== NOT_RUN).map((x) => x.status);
  const status = failure === LATE ? "ERROR" : worstOf(ran);
  return { status, failure, durationS: elapsed(), steps, lines, shotsDirs };
}

/**
 * A screenshot for the session, copied into iter-shots/ as <name>: at most
 * SHOT_MAX_BYTES (the model's image limit is about 5 MB). A bigger one is
 * scaled down with macOS's sips when it can be, else skipped. Returns
 * {name} or {skipped: reason}.
 */
async function offerShot(ctx, file, iterShots, name) {
  const fs = ctx.deps.fs;
  let size;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { skipped: `${name}: not a file` };
    size = st.size;
  } catch {
    return { skipped: `${name}: missing` };
  }
  const to = path.join(iterShots, name);
  if (size <= SHOT_MAX_BYTES) {
    return copyIfFile(fs, file, to, SHOT_MAX_BYTES) ? { name } : { skipped: `${name}: unreadable` };
  }
  const sips = ctx.deps.sipsPath ?? "/usr/bin/sips";
  if (fs.existsSync(sips)) {
    const r = await ctx.deps.run(sips, ["-Z", "1600", file, "--out", to], {
      cwd: path.dirname(file),
      env: ctx.devEnv,
      timeoutMs: 30_000,
      capture: true,
      stderrFile: ctx.stepLog ?? null,
    });
    try {
      if (r.code === 0 && fs.statSync(to).size <= SHOT_MAX_BYTES) return { name };
    } catch {
      /* not written */
    }
    rmQuiet(fs, to);
  }
  return { skipped: `${name}: larger than ${Math.round(SHOT_MAX_BYTES / 1e5) / 10} MB` };
}

/**
 * The answering attempt's own screenshots (takeScreenshot, and Maestro's
 * failure shots), found under its output dir, as plain names for
 * iter-shots/. At most 10. [{file, name}].
 */
export function maestroShots(fs, shotsDir, prefix) {
  const found = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      if (found.length >= 10) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) walk(p, depth - 1);
      else if (e.isFile() && /\.png$/i.test(e.name)) found.push(p);
    }
  };
  if (shotsDir) walk(shotsDir, 4);
  return found.map((file, k) => {
    const base =
      path
        .basename(file, path.extname(file))
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "shot";
    return { file, name: `${prefix}-${k + 1}-${base}.png` };
  });
}

// ── the request loop ────────────────────────────────────────────────────────

/**
 * Answer every new request in requests/. A request is admitted only while the
 * run isn't stopped, the session hasn't been told to stop (loop.closed) and
 * its cap (loop.deadlineMs) hasn't passed; a run it admits is cut off at that
 * cap. Throws Interrupt.
 */
export async function serveRequests(ctx, platform, loop, { dirs, deviceId, account, root }) {
  const { deps, meta } = ctx;
  const fs = deps.fs;
  let names = [];
  try {
    names = fs.readdirSync(dirs.requests);
  } catch {
    return;
  }
  const pending = names
    .map((n) => REQUEST_RE.exec(n))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .filter((n) => !loop.seen.has(n))
    .sort((a, b) => a - b);
  for (const n of pending) {
    loop.seen.add(n);
    const req = parseJson(readText(fs, path.join(dirs.requests, `${n}.json`), 4096), null);
    const rel = typeof req?.flow === "string" ? req.flow.replace(/^\.\//, "") : "";
    const name = /^flows\/[^/]+$/.test(rel) ? rel.slice("flows/".length) : "";
    let result;
    // Checked per request: an earlier one in this batch may have run past it.
    await ctx.checkpoint();
    if (loop.closed || (loop.deadlineMs != null && deps.nowMs() >= loop.deadlineMs)) {
      result = {
        status: "REFUSED",
        errors: [
          loop.closed
            ? "this session is being stopped; no more runs"
            : "this session's time is up; write your summary now",
        ],
      };
    } else if (!DEVICE_FLOW_FILE_RE.test(name) && !isSequenceName(name)) {
      result = {
        status: "REJECTED",
        errors: ["name a flow as flows/NN-<slug>.yaml, or a sequence as flows/NN-<slug>.seq.yaml"],
      };
    } else if (appMissing(ctx, platform)) {
      // Every run would fail at the lane's reset: none is started, and the
      // session is told why, so it stops asking.
      loop.capHitAt ??= deps.nowMs();
      result = {
        status: "REFUSED",
        errors: [`${APP_MISSING}; no more runs: write your summary now`],
      };
    } else if (loop.runs >= meta.knobs.scenarioRuns) {
      loop.capHitAt ??= deps.nowMs();
      result = {
        status: "REFUSED",
        errors: [
          `this session's ${meta.knobs.scenarioRuns} runs are used up; write your summary now`,
        ],
      };
    } else if (isSequenceName(name)) {
      result = await serveSequence(ctx, platform, loop, { dirs, deviceId, account, root, n, name });
    } else {
      const tag = `req-${n}`;
      const snap = snapshotFlow(ctx, { platform, dirs, root, name, tag });
      if (!snap.ok) {
        ctx.log(`scenario: ${platform} request ${n} (${name}) rejected by the validator`);
        result = { status: "REJECTED", errors: snap.errors };
      } else {
        loop.runs += 1;
        const out = await runSnapshot(ctx, {
          platform,
          deviceId,
          account,
          snap,
          label: `scenario try ${n}: ${name}`,
          tag: `scenario-${tag}`,
          deadlineMs: loop.deadlineMs,
        });
        giveBack(ctx, platform, loop, out);
        const prefix = `${n}-${flowSlug(name)}`;
        const shots = [];
        const skipped = [];
        const offer = async (file, shotName) => {
          const r = await offerShot(ctx, file, dirs.iterShots, shotName);
          if (r.name) shots.push(r.name);
          else skipped.push(r.skipped);
        };
        const screen = path.join(snap.dir, "out", "screen.png");
        if (await screencapTo(ctx, { platform, deviceId, file: screen })) {
          await offer(screen, `${prefix}.png`);
        }
        for (const shot of maestroShots(fs, out.shotsDir, prefix))
          await offer(shot.file, shot.name);
        result = {
          status: out.status,
          failure: out.failure ?? null,
          junit: out.lines ?? [],
          screenshots: shots.map((x) => `iter-shots/${x}`),
          ...(skipped.length ? { screenshotsSkipped: skipped } : {}),
        };
      }
    }
    writeJsonAtomic(fs, path.join(dirs.requests, `${n}.result.json`), {
      request: n,
      flow: rel,
      ...result,
      runsLeft: Math.max(0, meta.knobs.scenarioRuns - loop.runs),
    });
    // The last run answered: the grace for the summary starts now, whether
    // or not the session asks for another.
    if (loop.runs >= meta.knobs.scenarioRuns) loop.capHitAt ??= deps.nowMs();
  }
}

/**
 * The lane's own reset failing isn't the session's run: it is given back.
 * Nor is the lane's sign-in failing, the first SIGN_IN_GIVE_BACKS times in a
 * session (loop.signInGiveBacks): after that they count, so a PR that breaks
 * login can't hold the session at its sign-in until its time runs out.
 */
function giveBack(ctx, platform, loop, out) {
  if (out.resetFailed) {
    loop.runs -= 1;
    return;
  }
  if (!out.signInFailed) return;
  const used = loop.signInGiveBacks ?? 0;
  if (used >= SIGN_IN_GIVE_BACKS) return;
  loop.signInGiveBacks = used + 1;
  loop.runs -= 1;
  ctx.log(`scenario: ${platform} the lane's sign-in failed; run given back (${used + 1})`);
}

/** A sequence's steps as a device-run answer or a row holds them. */
function stepsForResult(steps, { output = true } = {}) {
  return steps.slice(0, STEP_LINES_MAX).map((x) => ({
    kind: x.kind,
    label: x.label,
    status: x.status,
    ...(x.detail ? { detail: x.detail } : {}),
    ...(x.excerpt ? { excerpt: x.excerpt } : {}),
    ...(output && x.output ? { output: x.output } : {}),
    ...(Number.isInteger(x.count) ? { count: x.count } : {}),
  }));
}

/** One device-run request of a sequence: snapshot, validate, run, answer. */
async function serveSequence(ctx, platform, loop, { dirs, deviceId, account, root, n, name }) {
  const tag = `req-${n}`;
  const seq = snapshotSequence(ctx, { platform, dirs, root, name, tag });
  if (!seq.ok) {
    ctx.log(`scenario: ${platform} request ${n} (${name}) rejected by the validator`);
    return { status: "REJECTED", errors: seq.errors };
  }
  // One sequence is one run, however many steps it has.
  loop.runs += 1;
  const out = await runSequence(ctx, {
    platform,
    deviceId,
    account,
    root,
    seq,
    label: `scenario try ${n}: ${name}`,
    tag: `scenario-${tag}`,
    deadlineMs: loop.deadlineMs,
  });
  giveBack(ctx, platform, loop, out);
  const prefix = `${n}-${flowSlug(name)}`;
  const shots = [];
  const skipped = [];
  const offer = async (file, shotName) => {
    const r = await offerShot(ctx, file, dirs.iterShots, shotName);
    if (r.name) shots.push(r.name);
    else skipped.push(r.skipped);
  };
  const screen = path.join(seq.dir, "out", "screen.png");
  if (await screencapTo(ctx, { platform, deviceId, file: screen })) {
    await offer(screen, `${prefix}.png`);
  }
  // Each flow step's own screenshots, ten at most across the sequence.
  let left = 10;
  for (const [i, d] of out.shotsDirs.entries()) {
    for (const shot of maestroShots(ctx.deps.fs, d, `${prefix}-s${i + 1}`).slice(0, left)) {
      await offer(shot.file, shot.name);
      left -= 1;
    }
  }
  return {
    status: out.status,
    failure: out.failure ?? null,
    steps: stepsForResult(out.steps),
    junit: out.lines ?? [],
    screenshots: shots.map((x) => `iter-shots/${x}`),
    ...(skipped.length ? { screenshotsSkipped: skipped } : {}),
  };
}

// ── the session ─────────────────────────────────────────────────────────────

/** The session's prompt: the instructions, then this platform's sections as data. */
export function composeScenarioInput({ promptText, platform, sections, envelope, facts }) {
  const label = platform === "ios" ? "iOS" : "Android";
  return [
    String(promptText).trimEnd(),
    "",
    `## The scenario's ${label} steps`,
    "",
    ...sections.map((s) => envelope(`### ${s.heading}\n\n${s.text}`, "scenario-section")),
    "",
    "## Run-time facts",
    "",
    "```json",
    JSON.stringify({ platform, ...facts }, null, 2),
    "```",
    "",
  ].join("\n");
}

// Every string in a decoded JSON value, with <fn> applied (keys kept).
function mapStrings(v, fn) {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, fn)]));
  }
  return v;
}

function stringsOf(v) {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(stringsOf);
  if (v && typeof v === "object") return Object.values(v).flatMap(stringsOf);
  return [];
}

/**
 * A follow-up issue the session proposed (ADR-0114): only its block is kept,
 * as <runDir>/followup-issue-<platform>.txt, and only when the lane's secret
 * scan (with the device account's password) finds nothing, so bash never
 * reads the rest of the session's output. A block that parses as JSON is
 * decoded first and saved re-encoded: a JSON escape (\u0070 for "p") can't
 * hide the password from the scan, and the filer reads plain text. A block
 * the scan matches leaves <runDir>/followup-rejected-<platform>.txt (fixed
 * words, nothing of the session's), so bash notes on the card that it was
 * dropped. verify_device_collect files it. Returns the file, or null. Never
 * throws: a proposal is never worth a run.
 */
export function saveFollowupProposal(ctx, platform, raw, account) {
  try {
    const block = extractFollowupBlock(raw);
    if (block === null) return null;
    const secrets = account ? { password: account.password } : {};
    let text = normaliseLaneText(block);
    let scanned = [text];
    let decoded;
    try {
      decoded = parseBlockJson(block);
    } catch {
      decoded = undefined; // the filer rejects it as not JSON, and says so
    }
    if (decoded !== undefined) {
      const clean = mapStrings(decoded, normaliseLaneText);
      text = JSON.stringify(clean, null, 2);
      scanned = [text, ...stringsOf(clean)];
    }
    if (scanned.some((t) => laneSecretHits(t, secrets).length)) {
      ctx.deps.fs.writeFileSync(
        path.join(ctx.runDir, `followup-rejected-${platform}.txt`),
        "secret-scan\n",
        { mode: 0o600 },
      );
      return null;
    }
    const file = path.join(ctx.runDir, `followup-issue-${platform}.txt`);
    ctx.deps.fs.writeFileSync(file, `${FOLLOWUP_BEGIN}\n${text}\n${FOLLOWUP_END}\n`, {
      mode: 0o600,
    });
    return file;
  } catch {
    return null;
  }
}

/** The session's summary as device-output.json may hold it: scanned, capped. */
export function sanitizeSummary(text, secrets = {}) {
  return filterLaneText(text, secrets, SUMMARY_MAX);
}

/**
 * Run one platform's scenario session, then the final pass. Writes
 * res.scenarioState ("done" | "timeout" | "error" | "skipped:time", or "stopped" when the run
 * itself was stopped), res.scenarioSummary and the final pass's rows into
 * res.flows. Never fails phase (a); an Interrupt still stops the run.
 */
export async function runScenario(
  ctx,
  platform,
  { deviceId, account, root, res, photoSeeded = false },
) {
  const { deps, meta } = ctx;
  if (!scenarioPlanned(meta, platform)) return;
  const sections = scenarioSectionsFor(meta.scenario?.sections, platform);
  res.scenarioState = "running";
  ctx.save();
  let state = "error";
  let summary = null;
  try {
    const dirs = prepareScenarioDir(ctx, platform, root);
    const session = await runSession(ctx, platform, {
      dirs,
      sections,
      deviceId,
      account,
      root,
      photoSeeded,
    });
    state = session.state;
    summary = session.summary;
    if (session.finalPass) {
      const rows = await finalPass(ctx, platform, {
        dirs,
        deviceId,
        account,
        root,
        startIndex: res.flows.length,
        onRow: (row) => {
          res.flows.push(row);
          // Saved with every row, so a pass that throws later never leaves
          // a verdict that its saved rows contradict.
          res.verdict = platformVerdict(res.flows);
          ctx.save();
        },
      });
      if (rows.length) res.verdict = platformVerdict(res.flows);
    }
  } catch (err) {
    if (err instanceof Interrupt) {
      res.scenarioState = "stopped";
      ctx.save();
      throw err;
    }
    ctx.log(`scenario: ${platform}: ${err.message}`);
    state = "error";
  }
  res.scenarioState = state;
  if (summary) res.scenarioSummary = summary;
  ctx.save();
}

/**
 * Whether platform <p>, still to come in the run, will build and run: the
 * plan didn't mark it unavailable, and runPlatform's own checks (the
 * simulator, the keystore and the AVD) will pass.
 */
function willRun(ctx, p) {
  const { meta, deps } = ctx;
  if (meta.platforms?.[p]?.unavailable) return false;
  if (p === "ios") return Boolean(meta.iosSimUdid);
  return deps.fs.existsSync(meta.knobs.keystore) && avdExists(meta.knobs, deps.fs);
}

async function runSession(
  ctx,
  platform,
  { dirs, sections, deviceId, account, root, photoSeeded = false },
) {
  const { deps, meta } = ctx;
  const fs = deps.fs;
  const log = (line) => ctx.log(`scenario: ${platform}: ${line}`);
  if (!meta.bins.claude || !meta.bins.perl) {
    log("claude or perl is missing; no session");
    return { state: "error", summary: null, finalPass: false };
  }
  // The run's time left, less this platform's final pass and an hour for
  // each platform still to come (their builds, flows and sessions).
  const order = Array.isArray(meta.order) ? meta.order : [platform];
  const later = order.slice(order.indexOf(platform) + 1).filter((p) => willRun(ctx, p)).length;
  // One clock for the cap: the session's setup below comes out of it too.
  const started = deps.nowMs();
  const left =
    Date.parse(meta.deadlineAt) - started - FINAL_RESERVE_MS - later * PLATFORM_RESERVE_MS;
  const capMs = Math.min(meta.knobs.scenarioMin * MINUTE_MS, left);
  if (capMs < MIN_SESSION_MS) {
    log("too little of the run is left for a session (raise FACTORY_DEVICE_RUN_MAX_MIN)");
    return { state: "skipped:time", summary: null, finalPass: false };
  }
  const guard = writeGuardFiles({
    runDir: dirs.cwd,
    worktree: dirs.cwd,
    repoRoot: meta.repoRoot,
    home: deps.env.HOME,
    perlPath: meta.bins.perl,
    nodePath: meta.bins.node,
    mode: DEVICE_SCENARIO_MODE,
    filesDir: dirs.guard,
    logDir: path.join(dirs.guard, "log"),
  });
  // From meta.json (start read the factory's env); the supervisor's is scrubbed.
  const vk = meta.claude ?? readKnobs(deps.env);
  const sessionId = (deps.randomUUID ?? randomUUID)();
  const args = buildClaudeArgs({
    settingsPath: guard.settingsPath,
    sessionId,
    effort: vk.effort,
    model: vk.model,
    tools: DEVICE_SCENARIO_TOOL_LIST,
  });
  assertSafeClaudeArgs(args, { tools: DEVICE_SCENARIO_TOOL_LIST });
  const env = laneEnv(deps.env, {
    binDirs: [dirs.bin, path.dirname(meta.bins.claude), path.dirname(meta.bins.node)],
    ghConfigDir: dirs.ghEmpty,
    extra: { CLAUDE_CALL_TIMEOUT_SEC: String(Math.ceil(capMs / 1000)) },
  });
  const { envelopeBody } = await import("./factory-bundle.mjs");
  const input = composeScenarioInput({
    promptText: fs.readFileSync(meta.paths.scenarioPrompt ?? PROMPT_FILE, "utf8"),
    platform,
    sections,
    envelope: envelopeBody,
    facts: {
      runs: meta.knobs.scenarioRuns,
      minutes: Math.floor(capMs / MINUTE_MS),
      examples: dirs.exampleNames.map((n) => `examples/${n}`),
      // The helpers a flow may runFlow; null when one wasn't written (on
      // Android, a PR head without sign-in-clean.yaml has no sign-in.yaml;
      // iOS always gets one, since the supervisor writes its steps).
      signIn: dirs.helperRefs.includes(`../${SIGN_IN_WRAPPER}`) ? `../${SIGN_IN_WRAPPER}` : null,
      signInKeep: dirs.helperRefs.includes(`../${SIGN_IN_KEEP}`) ? `../${SIGN_IN_KEEP}` : null,
      // Whether the supervisor put a photo in the device's library
      // (device-lane.mjs seedMedia): false when FACTORY_DEVICE_SEED_MEDIA=0
      // or the seeding failed, and the prompt says what to do then.
      galleryPhoto: photoSeeded === true,
    },
  });

  const loop = {
    seen: new Set(),
    runs: 0,
    signInGiveBacks: 0,
    capHitAt: null,
    deadlineMs: started + capMs,
    closed: false,
  };
  let child = null;
  let finished = false;
  let result = null;
  let killed = null;
  log(
    `session ${sessionId} starting (${Math.floor(capMs / MINUTE_MS)} min, ${meta.knobs.scenarioRuns} runs)`,
  );
  let failed = null;
  const done = Promise.resolve()
    .then(() =>
      deps.run(meta.bins.node, [RUN_CLAUDE, ...args], {
        cwd: dirs.cwd,
        env,
        input,
        group: true,
        timeoutMs: capMs + MINUTE_MS,
        stdoutFile: dirs.out,
        stderrFile: dirs.err,
        onChild: (c) => {
          child = c;
          ctx.status.session = c;
          recordGroup(ctx, "scenario-session", c?.pid, "run-claude");
        },
      }),
    )
    .then(
      (r) => {
        finished = true;
        result = r;
        return r;
      },
      (err) => {
        finished = true;
        failed = err;
        return null;
      },
    );
  const kill = (why) => {
    loop.closed = true;
    if (killed) return;
    killed = why;
    log(`stopping the session (${why})`);
    killGroup(deps, child);
  };
  let interrupt = null;
  try {
    while (!finished) {
      // The stop and the caps first, so a request that waited out the poll
      // sleep is never admitted past them.
      const why = await ctx.interruptReason();
      if (why) {
        interrupt = why;
        break;
      }
      const now = deps.nowMs();
      if (now >= loop.deadlineMs) kill("time cap");
      else if (loop.capHitAt != null && now - loop.capHitAt >= RUN_CAP_GRACE_MS) kill("run cap");
      await serveRequests(ctx, platform, loop, { dirs, deviceId, account, root });
      if (finished) break;
      await deps.sleep(ctx.scenarioPollMs ?? POLL_MS);
    }
  } catch (err) {
    // Any other error waits for the group check below, then is thrown.
    if (err instanceof Interrupt) interrupt = err.state;
    else failed ??= err;
  } finally {
    if (!finished) kill(interrupt ? `run ${interrupt}` : "supervisor");
    await done;
    ctx.status.session = null;
  }
  // The final pass needs the session's whole process group gone (ADR-0106
  // decision 8): no claude process, and no device-run wrapper, alive.
  let dead = !child?.pid || !groupAlive(deps, child.pid);
  for (let i = 0; !dead && i < 3; i++) {
    await killGroup(deps, { pid: child.pid });
    dead = !groupAlive(deps, child.pid);
  }
  if (dead && child?.pid) recordGroup(ctx, "scenario-session", null);
  if (interrupt) throw new Interrupt(interrupt);
  if (failed) throw failed;
  // 124: run-claude.mjs's own wall-time cap, which can beat the poll above.
  const timedOut =
    killed === "time cap" ||
    killed === "run cap" ||
    Boolean(result?.timedOut) ||
    result?.code === 124;
  const state = timedOut ? "timeout" : result?.code === 0 ? "done" : "error";
  const guardOk = await (deps.checkGuard ?? checkGuard)(
    { paths: { guardConfig: guard.configPath }, sessionId },
    { env: deps.env, fs },
  );
  if (!guardOk?.ok) {
    log("the guard didn't cover the session; its flows aren't run");
    return { state: "error", summary: null, finalPass: false };
  }
  if (!dead) {
    log("the session's process group is still alive; no final pass");
    return { state: "error", summary: null, finalPass: false };
  }
  log(`session ended (${state}, exit ${result?.code ?? "none"}, ${loop.runs} runs)`);
  const raw = readText(fs, dirs.out, 64 * 1024);
  saveFollowupProposal(ctx, platform, raw, account);
  // The proposal is bash's to file, not part of the report.
  const shown = stripFollowupBlocks(raw);
  const summary = shown.trim()
    ? sanitizeSummary(shown, account ? { password: account.password } : {})
    : null;
  return { state, summary, finalPass: true };
}

// ── the final pass ──────────────────────────────────────────────────────────

/**
 * Every flows/*.yaml, validated again and re-run in order on a fresh app,
 * with the supervisor's screenshots as the evidence. Only called with the
 * session's process group gone. Returns the rows it added.
 */
export async function finalPass(
  ctx,
  platform,
  { dirs, deviceId, account, root, startIndex, onRow },
) {
  const fs = ctx.deps.fs;
  const rows = [];
  let index = startIndex;
  // Reinstalls this pass tries after a backup-restore left no app (the
  // session's, or one of this pass's own sequences'): at most two in all.
  let reinstalls = 0;
  // A row whose sign-in fails (its first, or the one before an adb-drop retry)
  // signs in once more, once a row, until one row's retry fails too. Two
  // failures in a row point at the PR or the account, not a flaky harness, and
  // on a PR that breaks login a retry for every row would double the pass (~4
  // minutes a sign-in on iOS) past FINAL_RESERVE_MS.
  const signIn = { retry: true };
  for (const name of listScenarioNames(fs, dirs.flows)) {
    // A flow the session retired: `# device-lane: skip` on its first line.
    if (isRetired(fs, path.join(dirs.flows, name))) {
      ctx.log(`scenario: ${platform}: ${name} is marked skip; not run`);
      continue;
    }
    index += 1;
    const label = `scenario: ${name}`;
    // Every attempt left is used before a row is marked not run: a single
    // row still gets both.
    while (appMissing(ctx, platform) && reinstalls < 2) {
      reinstalls += 1;
      await reinstallAfterProbe(ctx, platform, { deviceId, root });
    }
    if (appMissing(ctx, platform)) {
      // The lane's own failure, never the PR's: nothing ran.
      const row = {
        name: label,
        status: "ERROR",
        durationS: 0,
        failure: `not run: ${APP_MISSING}`,
        scenario: true,
      };
      rows.push(row);
      onRow?.(row);
      continue;
    }
    if (isSequenceName(name)) {
      const row = await finalSequenceRow(ctx, platform, {
        dirs,
        deviceId,
        account,
        root,
        name,
        index,
        label,
        signIn,
      });
      rows.push(row);
      onRow?.(row);
      continue;
    }
    const snap = snapshotFlow(ctx, { platform, dirs, root, name, tag: `final-${name}` });
    let row;
    if (!snap.ok) {
      row = {
        name: label,
        status: "ERROR",
        durationS: 0,
        failure: sanitizeLine(`rejected by the validator: ${snap.errors[0] ?? "invalid"}`),
        scenario: true,
      };
    } else {
      const out = await runSnapshot(ctx, {
        platform,
        deviceId,
        account,
        snap,
        label,
        tag: `scenario-final-${String(index).padStart(2, "0")}`,
        retrySignIn: signIn.retry,
      });
      noteSignInRetry(ctx, platform, signIn, out);
      // dispatched: the supervisor ran it (the report's provenance line
      // claims a re-run only for such rows; a rejected flow never ran).
      // scenario (on every final-pass row): what tells verify-report.mjs a
      // final-pass row from a repo flow's, whatever their names.
      row = {
        name: label,
        status: out.status,
        durationS: out.durationS ?? 0,
        failure: out.failure ?? null,
        dispatched: true,
        scenario: true,
      };
      await captureShot(ctx, { platform, deviceId, index, flow: `scenario-${name}` });
    }
    rows.push(row);
    onRow?.(row);
  }
  return rows;
}

/** Stops the final pass's sign-in retries once a row's retry has failed too. */
function noteSignInRetry(ctx, platform, signIn, out) {
  if (!out.signInRetryFailed || !signIn.retry) return;
  signIn.retry = false;
  ctx.log(
    `scenario: ${platform}: a sign-in retry failed too; the rest of the final pass signs in once a row`,
  );
}

/**
 * One sequence in the final pass: one row, with a line per step. Its probe
 * outputs (filtered, as the session saw them) are on the row: captured by
 * the supervisor in this pass, with no session alive. Like every final-pass
 * row it has scenario: true, so verify-report.mjs holds it (and its step
 * lines) back while the session runs and drops it for a cut-off session.
 */
async function finalSequenceRow(
  ctx,
  platform,
  { dirs, deviceId, account, root, name, index, label, signIn },
) {
  const seq = snapshotSequence(ctx, { platform, dirs, root, name, tag: `final-${name}` });
  if (!seq.ok) {
    return {
      name: label,
      status: "ERROR",
      durationS: 0,
      failure: sanitizeLine(`rejected by the validator: ${seq.errors[0] ?? "invalid"}`),
      scenario: true,
    };
  }
  const out = await runSequence(ctx, {
    platform,
    deviceId,
    account,
    root,
    seq,
    label,
    tag: `scenario-final-${String(index).padStart(2, "0")}`,
    retrySignIn: signIn.retry,
  });
  noteSignInRetry(ctx, platform, signIn, out);
  await captureShot(ctx, { platform, deviceId, index, flow: `scenario-${name}` });
  return {
    name: label,
    status: out.status,
    durationS: out.durationS ?? 0,
    failure: out.failure ?? null,
    dispatched: true,
    scenario: true,
    steps: stepsForResult(out.steps),
  };
}

export const SKIP_MARK = /^#\s*device-lane:\s*skip\s*$/;

function isRetiredText(text) {
  const first = String(text ?? "").split(/\r?\n/, 1)[0] ?? "";
  return SKIP_MARK.test(first.trim());
}

/** Whether a flow's first line retires it: `# device-lane: skip`. */
export function isRetired(fs, file) {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    return isRetiredText(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

// ── the wrapper's side (bin/device-run, inside the session) ─────────────────

function formatResult(n, r) {
  const lines = [`device-run: request ${n} (${r.flow ?? "?"}): ${r.status}`];
  if (r.failure) lines.push(`failure: ${r.failure}`);
  if (Array.isArray(r.errors) && r.errors.length) {
    lines.push("errors:", ...r.errors.map((e) => `- ${e}`));
  }
  if (Array.isArray(r.steps) && r.steps.length) {
    lines.push("steps:");
    r.steps.forEach((st, i) => {
      const detail = st.detail ? ` — ${st.detail}` : "";
      lines.push(`${i + 1}. ${st.status} ${st.label}${detail}`);
      if (st.output)
        lines.push(
          ...String(st.output)
            .split("\n")
            .map((l) => `   | ${l}`),
        );
    });
  }
  if (Array.isArray(r.junit) && r.junit.length) lines.push("junit:", ...r.junit);
  if (Array.isArray(r.screenshots) && r.screenshots.length) {
    lines.push(
      "screenshots (Read them; they are for you only):",
      ...r.screenshots.map((s) => `- ${s}`),
    );
  }
  if (Array.isArray(r.screenshotsSkipped) && r.screenshotsSkipped.length) {
    lines.push("screenshots not shown:", ...r.screenshotsSkipped.map((s) => `- ${s}`));
  }
  if (Number.isInteger(r.runsLeft)) lines.push(`runs left: ${r.runsLeft}`);
  return `${lines.join("\n")}\n`;
}

/**
 * `device-lane.mjs device-run --dir D --timeout-sec N -- <flows/x[.seq].yaml | --wait n>`:
 * drop a request, wait for its result, print it. Runs nothing itself.
 */
export async function deviceRunMain(
  argv,
  {
    fs = nodeFs,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowMs = Date.now,
    pollMs = POLL_MS,
  } = {},
) {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const rest = sep === -1 ? [] : argv.slice(sep + 1);
  const opt = (name) => {
    const i = head.indexOf(name);
    return i === -1 ? null : head[i + 1];
  };
  const dir = opt("--dir");
  const timeoutSec = Number(opt("--timeout-sec"));
  const usage = {
    text: "usage: device-run flows/NN-<slug>.yaml | device-run flows/NN-<slug>.seq.yaml | device-run --wait <n>\n",
    exitCode: 2,
  };
  if (!dir || !path.isAbsolute(dir) || !Number.isInteger(timeoutSec) || timeoutSec <= 0)
    return usage;
  const requests = path.join(dir, "requests");
  let n;
  if (rest.length === 2 && rest[0] === "--wait" && /^[1-9][0-9]{0,3}$/.test(rest[1])) {
    n = Number(rest[1]);
    if (!fs.existsSync(path.join(requests, `${n}.json`))) {
      return { text: `device-run: there is no request ${n}\n`, exitCode: 2 };
    }
  } else if (rest.length === 1) {
    const flow = rest[0].replace(/^\.\//, "");
    if (
      !/^flows\/[^/]+$/.test(flow) ||
      !(DEVICE_FLOW_FILE_RE.test(flow.slice(6)) || isSequenceName(flow.slice(6)))
    ) {
      return usage;
    }
    if (!fs.existsSync(path.join(dir, flow))) {
      return { text: `device-run: ${flow} doesn't exist; Write it first\n`, exitCode: 2 };
    }
    // The number is taken with a hard link, which fails if it exists: two
    // calls at once never share one, and the supervisor never sees a
    // half-written request.
    const tmp = path.join(requests, `.tmp-${process.pid}-${Math.floor(nowMs())}`);
    fs.writeFileSync(tmp, JSON.stringify({ flow }), { mode: 0o600 });
    try {
      for (let k = 1; k < 10_000; k++) {
        try {
          fs.linkSync(tmp, path.join(requests, `${k}.json`));
          n = k;
          break;
        } catch (err) {
          if (err.code !== "EEXIST") throw err;
        }
      }
    } finally {
      rmQuiet(fs, tmp);
    }
    if (!n) return { text: "device-run: too many requests\n", exitCode: 2 };
  } else {
    return usage;
  }
  const resultFile = path.join(requests, `${n}.result.json`);
  const waitMs = Math.min(timeoutSec, WRAPPER_WAIT_MAX_SEC) * 1000;
  const t0 = nowMs();
  while (nowMs() - t0 < waitMs) {
    const r = parseJson(readText(fs, resultFile, 256 * 1024), null);
    if (r && typeof r.status === "string") {
      return { text: formatResult(n, r), exitCode: r.status === "PASS" ? 0 : 1 };
    }
    await sleep(pollMs);
  }
  return {
    text: `device-run: request ${n} is still running; run \`device-run --wait ${n}\` to keep waiting\n`,
    exitCode: 3,
  };
}
