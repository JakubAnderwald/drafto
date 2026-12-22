// The device lane's sign-in on the app's Log In screen (ADR-0106, update
// 2026-12-17): the login-form builders the supervisor's sign-in YAML is made
// of, the iOS clean sign-in steps the supervisor writes in place of the PR
// head's helpers/sign-in-clean.yaml, and the reader that names the step a
// failed sign-in stopped at from Maestro's debug output (--debug-output).
//
// The iOS steps (signInCleanStepsIosYaml) are the supervisor's, not the PR
// head's, so a PR can't change the YAML that reads the account's password,
// and a fix here reaches every PR's device run as soon as it merges. They use
// only constructs already proven on iOS in apps/mobile/e2e as required steps:
// id taps, the keyboard's `inputView` and stopApp/launchApp. The password
// field's dots, unproven on iOS, are an `optional` check.
//
// Imports from device-lane.mjs are used at call time only: device-lane.mjs
// imports this module back.

import * as nodeFs from "node:fs";
import path from "node:path";

import { APP_ID, sanitizeLine } from "./device-lane.mjs";

// ── the login form ──────────────────────────────────────────────────────────

// The login screen's test IDs (apps/mobile/app/(auth)/login.tsx and
// PasswordInput's `${testID}-toggle`) and the toggle's label while the
// password is shown (PASSWORD_VISIBILITY_LABELS.hide in @drafto/shared).
export const LOGIN_IDS = Object.freeze({
  email: "email-input",
  password: "password-input",
  toggle: "password-input-toggle",
  button: "login-button",
  error: "login-error",
});
export const PASSWORD_SHOWN_LABEL = "Hide password";
// The login screen's heading: tapping it closes the keyboard (as
// sign-in-clean.yaml does between the fields).
export const LOGIN_HEADING = "Sign in to your Drafto account";
// The iOS keyboard's view: visible while the software keyboard is up
// (helpers/close-keyboard.yaml).
export const KEYBOARD_ID = "inputView";
const ERASE_ALL = 100;
// Rounds of clearFieldYaml: each one takes up to 2 × ERASE_ALL characters.
const CLEAR_ROUNDS = 2;
// A password field that holds anything shows it as these dots (iOS's secure
// text field and Android's PasswordTransformationMethod alike); an empty one
// shows its placeholder ("Your password").
export const PASSWORD_DOTS = ".*•.*";
// Taps on the heading, at most, to close the keyboard: one tap doesn't always
// close it (#940).
export const KEYBOARD_CLOSE_TAPS = 3;

/**
 * Maestro YAML (<pad> spaces in) that empties the login form's <key> field.
 * eraseText deletes backwards from the cursor, and a tap puts the cursor
 * where the field was tapped (its centre), not at the end of the text. So
 * each round taps, erases, and on Android moves the cursor to the end
 * (`Remote Dpad Down` is KEYCODE_DPAD_DOWN, which in a one-line EditText
 * moves the cursor to the end of the text) and erases again. iOS clears a
 * secure field whole on the first delete after it gains focus.
 */
export function clearFieldYaml(key, pad) {
  const round = [
    "- tapOn:",
    `    id: "${LOGIN_IDS[key]}"`,
    `- eraseText: ${ERASE_ALL}`,
    "- runFlow:",
    "    when:",
    "      platform: Android",
    "    commands:",
    "      - pressKey: Remote Dpad Down",
    `      - eraseText: ${ERASE_ALL}`,
  ];
  return Array.from({ length: CLEAR_ROUNDS }, () => round)
    .flat()
    .map((l) => `${pad}${l}`);
}

/** The password hidden again when the field's toggle shows it (Maestro YAML, <pad> in). */
export function hidePasswordYaml(pad) {
  return [
    "- runFlow:",
    "    when:",
    `      visible: "${PASSWORD_SHOWN_LABEL}"`,
    "    commands:",
    "      - tapOn:",
    `          id: "${LOGIN_IDS.toggle}"`,
  ].map((l) => `${pad}${l}`);
}

/**
 * The login form's password hidden and erased (Maestro YAML, <pad> in): what
 * is left after a sign-in that didn't reach Notebooks, so a later flow that
 * taps the show/hide toggle has nothing to put on a screenshot.
 */
export function erasePasswordYaml(pad) {
  return [...hidePasswordYaml(pad), ...clearFieldYaml("password", pad)];
}

/**
 * A sign-in that didn't reach Notebooks leaves the password in its field, and
 * the field's show/hide toggle would put it on screen for a later screenshot
 * (a flow can tap the toggle after an `optional` sign-in). So the password is
 * hidden and erased (erasePasswordYaml), then the step fails. With
 * <closeKeyboard> (iOS) the heading is tapped after the erase: the erase's
 * second tap on the focused field opens iOS's Paste / AutoFill edit menu, and
 * the tap closes it and the keyboard, so the failure screenshot shows the
 * form. Maestro YAML, <pad> spaces in.
 */
export function passwordCleanupYaml(pad, { closeKeyboard = false } = {}) {
  return [
    "- runFlow:",
    "    when:",
    '      notVisible: "Notebooks"',
    "    commands:",
    "      - runFlow:",
    "          when:",
    "            visible:",
    `              id: "${LOGIN_IDS.password}"`,
    "          commands:",
    ...erasePasswordYaml("            "),
    ...(closeKeyboard
      ? [
          "            - tapOn:",
          `                text: "${LOGIN_HEADING}"`,
          "                optional: true",
        ]
      : []),
    '      - assertVisible: "Notebooks"',
  ].map((l) => `${pad}${l}`);
}

// ── the iOS clean sign-in ───────────────────────────────────────────────────

// Every `label:` the iOS steps carry. signInFailureDetail reports the label
// of the step a failed sign-in stopped at, so the failure line names it.
export const SIGN_IN_STEP_LABELS = Object.freeze({
  waitLogIn: "wait for Log In",
  firstAttempt: "first sign-in attempt",
  retries: "sign-in retries",
  restart: "restart the app before signing in again",
  waitForm: "wait for Log In after the restart",
  fillForm: "fill in the login form",
  tapEmail: "tap the email field",
  emailKeyboard: "wait for the keyboard after tapping the email field",
  typeEmail: "type the email",
  tapPassword: "tap the password field",
  passwordKeyboard: "wait for the keyboard after tapping the password field",
  typePassword: "type the password",
  closeKeyboard: "tap the heading to close the keyboard",
  closeKeyboardAgain: "tap the heading again: the keyboard is still up",
  keyboardClosed: "keyboard closed",
  passwordDots: "the password field shows dots",
  tapLogIn: "tap Log in",
  quickNotebooks: "Notebooks within 8 s of Log in",
  loginErrorCheck: "check for the app's login error",
  loginError: "the app showed its login error",
  saveSheetRestart: "restart the app to clear the save-password sheet",
  waitNotebooks: "wait for Notebooks",
});

const L = SIGN_IN_STEP_LABELS;

/** The keyboard closed by tapping the heading, re-tapped while it's still up. */
function closeKeyboardYaml() {
  const tap = (label) => ["- tapOn:", `    text: "${LOGIN_HEADING}"`, `    label: "${label}"`];
  const again = Array.from({ length: KEYBOARD_CLOSE_TAPS - 1 }, () => [
    "- runFlow:",
    "    when:",
    "      visible:",
    `        id: "${KEYBOARD_ID}"`,
    `    label: "${L.closeKeyboardAgain}"`,
    "    commands:",
    ...tap(L.closeKeyboardAgain).map((l) => `      ${l}`),
    "      - waitForAnimationToEnd",
  ]).flat();
  return [
    ...tap(L.closeKeyboard),
    "- waitForAnimationToEnd",
    ...again,
    "- extendedWaitUntil:",
    "    notVisible:",
    `      id: "${KEYBOARD_ID}"`,
    "    timeout: 3000",
    `    label: "${L.keyboardClosed}"`,
  ];
}

/**
 * One field filled: tapped by id (a placeholder disappears once its field
 * holds text), the keyboard waited for (optional: a simulator with a hardware
 * keyboard never shows one), the text typed, the keyboard closed.
 */
function fillFieldYaml(key, variable, labels) {
  return [
    "- tapOn:",
    `    id: "${LOGIN_IDS[key]}"`,
    `    label: "${labels.tap}"`,
    "- extendedWaitUntil:",
    "    visible:",
    `      id: "${KEYBOARD_ID}"`,
    "    timeout: 5000",
    "    optional: true",
    `    label: "${labels.keyboard}"`,
    "- inputText:",
    `    text: \${${variable}}`,
    `    label: "${labels.type}"`,
    ...closeKeyboardYaml(),
  ];
}

/** One sign-in attempt's commands (Maestro YAML, at the list's own level). */
function attemptYaml({ restart }) {
  const restartSteps = restart
    ? [
        // A failed attempt can leave its text in the form, and typing adds to
        // it: a restart brings the form back empty (#925). A restart that
        // lands on Notebooks (a slow sign-in finished after all) skips the rest.
        "- runFlow:",
        "    when:",
        '      visible: "Log In"',
        `    label: "${L.restart}"`,
        "    commands:",
        "      - stopApp",
        "      - launchApp",
        "      - extendedWaitUntil:",
        '          visible: "Log In|Notebooks"',
        "          timeout: 60000",
        `          label: "${L.waitForm}"`,
      ]
    : [];
  const form = [
    ...fillFieldYaml("email", "SIGN_IN_EMAIL", {
      tap: L.tapEmail,
      keyboard: L.emailKeyboard,
      type: L.typeEmail,
    }),
    ...fillFieldYaml("password", "SIGN_IN_PASSWORD", {
      tap: L.tapPassword,
      keyboard: L.passwordKeyboard,
      type: L.typePassword,
    }),
    // Recorded, not required: Maestro may not read an iOS secure field's
    // text (apps/mobile/e2e/09-password-visibility.yaml checks it on Android
    // only), and a required check would stop every iOS sign-in here. Its
    // status in the debug output says whether it saw the dots; a password
    // that never reached the field fails at "wait for Notebooks" instead.
    "- assertVisible:",
    `    id: "${LOGIN_IDS.password}"`,
    `    text: "${PASSWORD_DOTS}"`,
    "    optional: true",
    `    label: "${L.passwordDots}"`,
    "- tapOn:",
    `    id: "${LOGIN_IDS.button}"`,
    `    label: "${L.tapLogIn}"`,
  ];
  return [
    ...restartSteps,
    "- runFlow:",
    "    when:",
    '      visible: "Log In"',
    `    label: "${L.fillForm}"`,
    "    commands:",
    ...form.map((l) => `      ${l}`),
    "- extendedWaitUntil:",
    '    visible: "Notebooks"',
    "    timeout: 8000",
    "    optional: true",
    `    label: "${L.quickNotebooks}"`,
    // Recorded, not acted on: the failure line then says the app showed its
    // login error, so the sign-in reached the app and the app answered it.
    "- runFlow:",
    "    when:",
    "      visible:",
    `        id: "${LOGIN_IDS.error}"`,
    `    label: "${L.loginErrorCheck}"`,
    "    commands:",
    "      - assertVisible:",
    `          id: "${LOGIN_IDS.error}"`,
    `          label: "${L.loginError}"`,
    // iOS's save-password sheet is drawn out of process and hides the app
    // from Maestro: a restart clears it (helpers/sign-in-clean.yaml).
    "- runFlow:",
    `    label: "${L.saveSheetRestart}"`,
    "    commands:",
    "      - stopApp",
    "      - launchApp",
    "- extendedWaitUntil:",
    '    visible: "Notebooks"',
    "    timeout: 30000",
    `    label: "${L.waitNotebooks}"`,
  ];
}

/**
 * helpers/sign-in-clean-steps.yaml (and, on the smoke path,
 * e2e/.device-lane-sign-in-steps.yaml): on iOS, a clean start signed in as
 * SIGN_IN_EMAIL / SIGN_IN_PASSWORD, on Notebooks. It stands in for the PR
 * head's helpers/sign-in-clean.yaml and is run only through the supervisor's
 * wrapper (sign-in.yaml) or prelude, which bind the account. Three attempts:
 * the first `optional`, then, only while Notebooks isn't showing, a retry of
 * two whose every attempt restarts the app first when it shows Log In.
 */
export function signInCleanStepsIosYaml() {
  const indent = (lines, pad) => lines.map((l) => `${pad}${l}`);
  return [
    `appId: ${APP_ID}`,
    "---",
    "# Written by the factory's device lane (device-sign-in.mjs): a clean start,",
    "# signed in as SIGN_IN_EMAIL / SIGN_IN_PASSWORD, on Notebooks. iOS only; run",
    "# only through the lane's sign-in.yaml, which binds the account.",
    "- clearKeychain",
    "- stopApp",
    "- clearState",
    "- launchApp",
    "- extendedWaitUntil:",
    '    visible: "Log In"',
    "    timeout: 60000",
    `    label: "${L.waitLogIn}"`,
    "- runFlow:",
    "    optional: true",
    `    label: "${L.firstAttempt}"`,
    "    commands:",
    ...indent(attemptYaml({ restart: false }), "      "),
    "- runFlow:",
    "    when:",
    '      notVisible: "Notebooks"',
    `    label: "${L.retries}"`,
    "    commands:",
    "      - retry:",
    "          maxRetries: 1",
    "          commands:",
    ...indent(attemptYaml({ restart: true }), "            "),
    "",
  ].join("\n");
}

// ── which step a failed sign-in stopped at ──────────────────────────────────

// Commands that hold others: a failing child fails them too, so the child is
// the step to name.
const COMPOSITE = new Set(["runFlowCommand", "retryCommand", "repeatCommand"]);
// Maestro's command types, as a failure line names an unlabelled one.
const TYPE_NAMES = Object.freeze({
  tapOnElement: "tapOn",
  tapOnPoint: "tapOn",
  tapOnPointV2: "tapOn",
  inputTextCommand: "inputText",
  assertConditionCommand: "assert",
  assertCommand: "assert",
  launchAppCommand: "launchApp",
  stopAppCommand: "stopApp",
  clearStateCommand: "clearState",
  clearKeychainCommand: "clearKeychain",
  eraseTextCommand: "eraseText",
  pressKeyCommand: "pressKey",
  waitForAnimationToEndCommand: "waitForAnimationToEnd",
  runFlowCommand: "runFlow",
  retryCommand: "retry",
});
// Selector fields a description may show: never text that was typed.
const SELECTOR_FIELDS = Object.freeze([
  ["idRegex", (v) => `id "${v}"`],
  ["textRegex", (v) => `"${v}"`],
]);
const MAX_COMMANDS_BYTES = 8 * 1024 * 1024;
const MAX_WALK_DEPTH = 4;

function commandsFileRe() {
  return /^commands-\((.+)\)\.json$/;
}

/** The commands-(<flow>).json files under <dir>, newest first. */
function commandsFiles(fs, dir, file) {
  const base = file ? path.basename(file) : null;
  const names = base ? new Set([base, base.replace(/\.ya?ml$/, "")]) : null;
  const found = [];
  const walk = (d, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) walk(p, depth + 1);
        continue;
      }
      const m = commandsFileRe().exec(e.name);
      if (!m || !e.isFile() || (names && !names.has(m[1]))) continue;
      try {
        found.push({ file: p, mtimeMs: fs.statSync(p).mtimeMs });
      } catch {
        // gone since the listing
      }
    }
  };
  walk(dir, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).map((x) => x.file);
}

/**
 * Remove the commands-(<file>).json files under <dir>: before a sign-in whose
 * debug output shares a directory with earlier runs (the smoke path's), so the
 * reader never reports an earlier run's step.
 */
export function clearSignInDebug(dir, { file, fs = nodeFs } = {}) {
  for (const f of commandsFiles(fs, dir, file)) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      // best effort
    }
  }
}

/** The one command type an entry's `command` holds, or null. */
function commandType(command) {
  if (!command || typeof command !== "object") return null;
  const keys = Object.keys(command).filter((k) => command[k] && typeof command[k] === "object");
  return keys.length === 1 ? keys[0] : null;
}

function selectorText(selector) {
  if (!selector || typeof selector !== "object") return "";
  for (const [field, fmt] of SELECTOR_FIELDS) {
    if (typeof selector[field] === "string" && selector[field]) return fmt(selector[field]);
  }
  return "";
}

/** A command as a failure line names it: its label, else its type and selector. */
function describeCommand(type, body) {
  if (typeof body.label === "string" && body.label.trim()) return `"${body.label.trim()}"`;
  const name = TYPE_NAMES[type] ?? type.replace(/Command$/, "");
  // inputText: never its text, which may be the password.
  if (type === "inputTextCommand") return name;
  let sel = selectorText(body.selector);
  const cond = body.condition;
  if (!sel && cond && typeof cond === "object") {
    if (cond.visible) sel = `visible ${selectorText(cond.visible)}`.trim();
    else if (cond.notVisible) sel = `notVisible ${selectorText(cond.notVisible)}`.trim();
  }
  return sel ? `${name} ${sel}` : name;
}

export const SIGN_IN_FAILED = "the lane's sign-in before this flow failed";

/**
 * The lane's sign-in failure line, with the step it stopped at when known
 * (signInFailureDetail): the scenario's runs and the smoke path's share it.
 */
export function signInFailureLine(detail) {
  return detail ? `${SIGN_IN_FAILED}: ${detail}` : SIGN_IN_FAILED;
}

/**
 * Which step a failed sign-in stopped at, from Maestro's debug output under
 * <debugDir> (the newest commands-(<file>).json there): the last failed
 * command that holds no others, named by its `label`, else by its type and
 * selector; plus whether the app showed its login error. "Last" is by
 * `metadata.timestamp` when every entry has one, else by file order: should
 * Maestro keep one entry per command, a retry's later attempt overwrites only
 * the steps it reached, and an earlier attempt's failure can sit further down
 * the file than the step the sign-in stopped at. Never reads
 * `metadata.evaluatedCommand` (an inputText's evaluated text, the password
 * included) and never reports typed text; the line goes through sanitizeLine
 * with <secrets>. null when there is no usable output: the caller keeps its
 * plain failure line.
 */
export function signInFailureDetail(debugDir, { secrets = {}, file = null, fs = nodeFs } = {}) {
  if (!debugDir) return null;
  const files = commandsFiles(fs, debugDir, file);
  if (!files.length) return null;
  let list;
  try {
    const st = fs.statSync(files[0]);
    if (st.size > MAX_COMMANDS_BYTES) return null;
    list = JSON.parse(fs.readFileSync(files[0], "utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const entries = [];
  for (const entry of list) {
    const type = commandType(entry?.command);
    const status = entry?.metadata?.status;
    if (!type || typeof status !== "string") continue;
    const ts = entry.metadata.timestamp;
    entries.push({
      type,
      body: entry.command[type],
      status,
      ts: typeof ts === "number" && Number.isFinite(ts) ? ts : null,
    });
  }
  // A stable sort: entries with the same start time keep their file order.
  if (entries.length && entries.every((e) => e.ts !== null)) entries.sort((a, b) => a.ts - b.ts);
  const failed = entries.filter((e) => e.status === "FAILED");
  const leaf = failed.filter((e) => !COMPOSITE.has(e.type));
  // The wrapper's own last check (the cleanup's assertVisible "Notebooks")
  // fails whenever the sign-in did: an earlier failed step says more.
  const telling = leaf.filter(
    (e) => !(e.type === "assertConditionCommand" && !e.body.label && isNotebooksCheck(e.body)),
  );
  const pick = telling.at(-1) ?? leaf.at(-1) ?? failed.at(-1);
  if (!pick) return null;
  const parts = [`stopped at ${describeCommand(pick.type, pick.body)}`];
  if (entries.some((e) => e.status === "COMPLETED" && e.body.label === L.loginError)) {
    parts.push(L.loginError);
  }
  const line = sanitizeLine(parts.join("; "), secrets);
  return line || null;
}

function isNotebooksCheck(body) {
  const v = body?.condition?.visible;
  return Boolean(v && v.textRegex === "Notebooks" && !v.idRegex);
}
