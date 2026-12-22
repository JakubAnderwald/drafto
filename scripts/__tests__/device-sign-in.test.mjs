// Unit tests for scripts/lib/device-sign-in.mjs — the device lane's iOS clean
// sign-in steps, its login-form builders, and the reader that names the step a
// failed sign-in stopped at from Maestro's debug output (ADR-0106).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseAllDocuments } from "yaml";

import {
  KEYBOARD_CLOSE_TAPS,
  KEYBOARD_ID,
  LOGIN_HEADING,
  LOGIN_IDS,
  PASSWORD_DOTS,
  SIGN_IN_STEP_LABELS,
  clearSignInDebug,
  passwordCleanupYaml,
  signInCleanStepsIosYaml,
  signInFailureDetail,
} from "../lib/device-sign-in.mjs";

const PASSWORD = "s3cret-Pa55word!";
const LABELS = new Set(Object.values(SIGN_IN_STEP_LABELS));

function stepsDocs() {
  const docs = parseAllDocuments(signInCleanStepsIosYaml());
  return docs.map((d) => {
    assert.equal(d.errors.length, 0, String(d.errors));
    return d.toJS();
  });
}

/** Every command under <commands>, nested runFlow / retry commands included. */
function walk(commands, fn) {
  for (const c of commands ?? []) {
    fn(c);
    if (c && typeof c === "object") {
      if (c.runFlow?.commands) walk(c.runFlow.commands, fn);
      if (c.retry?.commands) walk(c.retry.commands, fn);
    }
  }
}

/** Every `label` value anywhere in <v>. */
function labelsIn(v, out = []) {
  if (Array.isArray(v)) for (const x of v) labelsIn(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === "label") out.push(x);
      else labelsIn(x, out);
    }
  }
  return out;
}

/** The commands of the first attempt and of the retried attempt. */
function attempts(body) {
  const first = body.find((c) => c.runFlow?.label === SIGN_IN_STEP_LABELS.firstAttempt);
  const retries = body.find((c) => c.runFlow?.label === SIGN_IN_STEP_LABELS.retries);
  assert.ok(first && retries);
  const retry = retries.runFlow.commands.find((c) => c.retry);
  assert.ok(retry);
  return { first: first.runFlow, retries: retries.runFlow, retry: retry.retry };
}

/** The login form's commands inside an attempt. */
function formOf(attemptCommands) {
  const fill = attemptCommands.find((c) => c.runFlow?.label === SIGN_IN_STEP_LABELS.fillForm);
  assert.ok(fill, "the attempt fills in the form");
  assert.equal(fill.runFlow.when.visible, "Log In");
  return fill.runFlow.commands;
}

describe("signInCleanStepsIosYaml", () => {
  it("parses as a Maestro flow: the app header, then the steps", () => {
    const docs = stepsDocs();
    assert.equal(docs.length, 2);
    assert.deepEqual(docs[0], { appId: "eu.drafto.mobile" });
    const body = docs[1];
    assert.ok(Array.isArray(body));
    // The clean start, then Log In.
    assert.deepEqual(body.slice(0, 4), ["clearKeychain", "stopApp", "clearState", "launchApp"]);
    assert.equal(body[4].extendedWaitUntil.visible, "Log In");
    assert.equal(body[4].extendedWaitUntil.label, SIGN_IN_STEP_LABELS.waitLogIn);
  });

  it("three attempts: the first optional, then a retry of two only while Notebooks isn't showing", () => {
    const { first, retries, retry } = attempts(stepsDocs()[1]);
    assert.equal(first.optional, true);
    assert.equal(retries.when.notVisible, "Notebooks");
    assert.equal(retry.maxRetries, 1);
  });

  it("a later attempt that shows Log In restarts the app first; the first attempt doesn't", () => {
    const { first, retry } = attempts(stepsDocs()[1]);
    const restart = retry.commands[0].runFlow;
    assert.equal(restart.label, SIGN_IN_STEP_LABELS.restart);
    assert.equal(restart.when.visible, "Log In");
    assert.deepEqual(restart.commands.slice(0, 2), ["stopApp", "launchApp"]);
    assert.equal(restart.commands[2].extendedWaitUntil.visible, "Log In|Notebooks");
    // The first attempt starts with the form, never a restart.
    assert.equal(first.commands[0].runFlow.label, SIGN_IN_STEP_LABELS.fillForm);
    const firstLabels = labelsIn(first.commands);
    assert.ok(!firstLabels.includes(SIGN_IN_STEP_LABELS.restart));
  });

  it("taps the fields by id only, never by placeholder, and no field twice in a row", () => {
    const text = signInCleanStepsIosYaml();
    assert.doesNotMatch(text, /you@example\.com/);
    assert.doesNotMatch(text, /Your password/);
    const { first, retry } = attempts(stepsDocs()[1]);
    for (const commands of [first.commands, retry.commands]) {
      const taps = [];
      walk(formOf(commands), (c) => {
        if (c?.tapOn) taps.push(c.tapOn);
      });
      const fieldTaps = taps.filter((t) => t.id === LOGIN_IDS.email || t.id === LOGIN_IDS.password);
      assert.deepEqual(
        fieldTaps.map((t) => t.id),
        [LOGIN_IDS.email, LOGIN_IDS.password],
        "each field is tapped once per attempt",
      );
      for (let i = 1; i < taps.length; i += 1) {
        const prev = taps[i - 1].id;
        if (prev === LOGIN_IDS.email || prev === LOGIN_IDS.password) {
          assert.notEqual(taps[i].id, prev, `${prev} tapped twice in a row`);
        }
      }
      // Any text tap is on the heading.
      for (const t of taps) {
        if (!t.id) assert.equal(t.text, LOGIN_HEADING);
      }
    }
  });

  it("waits for the keyboard after each field tap, before typing", () => {
    const { first, retry } = attempts(stepsDocs()[1]);
    for (const commands of [first.commands, retry.commands]) {
      const form = formOf(commands);
      const inputs = form.map((c, i) => (c.inputText ? i : -1)).filter((i) => i >= 0);
      assert.equal(inputs.length, 2);
      for (const i of inputs) {
        const wait = form[i - 1].extendedWaitUntil;
        assert.ok(wait, "an extendedWaitUntil comes right before inputText");
        assert.deepEqual(wait.visible, { id: KEYBOARD_ID });
        assert.ok(form[i - 2].tapOn?.id, "the wait follows the field's tap");
      }
    }
  });

  it("closes the keyboard with at most KEYBOARD_CLOSE_TAPS heading taps, then requires it gone", () => {
    const { first } = attempts(stepsDocs()[1]);
    const form = formOf(first.commands);
    const closedAt = form
      .map((c, i) => (c.extendedWaitUntil?.notVisible ? i : -1))
      .filter((i) => i >= 0);
    assert.equal(closedAt.length, 2, "the keyboard is closed after each field");
    let from = 0;
    for (const end of closedAt) {
      const slice = form.slice(from, end);
      const inputAt = slice.findIndex((c) => c.inputText);
      const closing = slice.slice(inputAt + 1);
      let headingTaps = 0;
      walk(closing, (c) => {
        if (c?.tapOn?.text === LOGIN_HEADING) headingTaps += 1;
      });
      assert.ok(headingTaps >= 1 && headingTaps <= KEYBOARD_CLOSE_TAPS, String(headingTaps));
      assert.equal(headingTaps, KEYBOARD_CLOSE_TAPS);
      // Every re-tap is conditional on the keyboard still being up.
      for (const c of closing.filter((x) => x.runFlow)) {
        assert.deepEqual(c.runFlow.when.visible, { id: KEYBOARD_ID });
      }
      const closed = form[end].extendedWaitUntil;
      assert.deepEqual(closed.notVisible, { id: KEYBOARD_ID });
      assert.equal(closed.label, SIGN_IN_STEP_LABELS.keyboardClosed);
      assert.ok(!closed.optional);
      from = end + 1;
    }
  });

  it("checks the password field's dots (optional: unproven on iOS) just before Log in", () => {
    const { first, retry } = attempts(stepsDocs()[1]);
    for (const commands of [first.commands, retry.commands]) {
      const form = formOf(commands);
      const dots = form.findIndex(
        (c) =>
          c.assertVisible?.id === LOGIN_IDS.password && c.assertVisible?.text === PASSWORD_DOTS,
      );
      const logIn = form.findIndex((c) => c.tapOn?.id === LOGIN_IDS.button);
      assert.ok(dots >= 0 && logIn >= 0);
      assert.equal(logIn, dots + 1);
      assert.equal(form[dots].assertVisible.optional, true);
      assert.equal(form[dots].assertVisible.label, SIGN_IN_STEP_LABELS.passwordDots);
      assert.equal(form.at(-1).tapOn.id, LOGIN_IDS.button);
    }
  });

  it("after Log in: Notebooks within 8 s, the login-error check, the restart, the 30 s wait", () => {
    const { first, retry } = attempts(stepsDocs()[1]);
    for (const commands of [first.commands, retry.commands]) {
      const after = commands.slice(
        commands.findIndex((c) => c.runFlow?.label === SIGN_IN_STEP_LABELS.fillForm) + 1,
      );
      assert.equal(after[0].extendedWaitUntil.visible, "Notebooks");
      assert.equal(after[0].extendedWaitUntil.timeout, 8000);
      assert.equal(after[0].extendedWaitUntil.optional, true);
      assert.deepEqual(after[1].runFlow.when.visible, { id: LOGIN_IDS.error });
      assert.equal(
        after[1].runFlow.commands[0].assertVisible.label,
        SIGN_IN_STEP_LABELS.loginError,
      );
      assert.equal(after[2].runFlow.label, SIGN_IN_STEP_LABELS.saveSheetRestart);
      assert.deepEqual(after[2].runFlow.commands, ["stopApp", "launchApp"]);
      assert.equal(after[3].extendedWaitUntil.visible, "Notebooks");
      assert.equal(after[3].extendedWaitUntil.timeout, 30000);
      assert.ok(!after[3].extendedWaitUntil.optional);
      assert.equal(after[3].extendedWaitUntil.label, SIGN_IN_STEP_LABELS.waitNotebooks);
    }
  });

  it("every label comes from the vocabulary", () => {
    const labels = labelsIn(stepsDocs()[1]);
    assert.ok(labels.length > 10);
    for (const l of labels) assert.ok(LABELS.has(l), `unknown label: ${l}`);
  });

  it("reads the password only as ${SIGN_IN_PASSWORD}, typed by inputText", () => {
    const text = signInCleanStepsIosYaml();
    // The header comment names the variable; the steps read it twice.
    const steps = text
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    assert.equal(steps.match(/SIGN_IN_PASSWORD/g).length, 2);
    assert.equal(steps.match(/\$\{SIGN_IN_PASSWORD\}/g).length, 2);
    assert.doesNotMatch(text, /E2E_TEST_PASSWORD|MAESTRO/);
    const typed = [];
    walk(stepsDocs()[1], (c) => {
      if (c?.inputText) typed.push(c.inputText.text);
    });
    assert.deepEqual(
      typed.filter((t) => t.includes("SIGN_IN_PASSWORD")),
      ["${SIGN_IN_PASSWORD}", "${SIGN_IN_PASSWORD}"],
    );
    assert.deepEqual(
      typed.filter((t) => t.includes("SIGN_IN_EMAIL")),
      ["${SIGN_IN_EMAIL}", "${SIGN_IN_EMAIL}"],
    );
    assert.equal(typed.length, 4);
  });
});

describe("passwordCleanupYaml", () => {
  const parse = (lines) => {
    const docs = parseAllDocuments(lines.join("\n"));
    assert.equal(docs.length, 1);
    return docs[0].toJS();
  };

  it("on iOS erases the password, then taps the heading (optional), then requires Notebooks", () => {
    const body = parse(passwordCleanupYaml("", { closeKeyboard: true }));
    const outer = body[0].runFlow;
    assert.equal(outer.when.notVisible, "Notebooks");
    const onForm = outer.commands[0].runFlow;
    assert.deepEqual(onForm.when.visible, { id: LOGIN_IDS.password });
    const erase = onForm.commands.findIndex((c) => c.eraseText);
    const heading = onForm.commands.findIndex((c) => c.tapOn?.text === LOGIN_HEADING);
    assert.ok(erase >= 0);
    assert.equal(heading, onForm.commands.length - 1, "the heading tap comes last");
    assert.ok(heading > erase);
    assert.equal(onForm.commands[heading].tapOn.optional, true);
    assert.deepEqual(outer.commands.at(-1), { assertVisible: "Notebooks" });
  });

  it("without closeKeyboard: no heading tap", () => {
    const text = passwordCleanupYaml("").join("\n");
    assert.doesNotMatch(text, new RegExp(LOGIN_HEADING));
    const body = parse(passwordCleanupYaml(""));
    assert.deepEqual(body[0].runFlow.commands.at(-1), { assertVisible: "Notebooks" });
  });

  it("indents by <pad>", () => {
    for (const l of passwordCleanupYaml("    ", { closeKeyboard: true })) {
      assert.ok(l.startsWith("    "));
    }
  });
});

describe("signInFailureDetail", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "device-sign-in-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (entries, name = "sign-in.yaml", sub = "") => {
    const d = path.join(dir, sub);
    mkdirSync(d, { recursive: true });
    const file = path.join(d, `commands-(${name}).json`);
    writeFileSync(file, typeof entries === "string" ? entries : JSON.stringify(entries));
    return file;
  };
  const entry = (type, body, status, metadata = {}) => ({
    command: { [type]: body },
    metadata: { status, ...metadata },
  });
  const notebooksWait = (label, status) =>
    entry(
      "assertConditionCommand",
      {
        condition: { visible: { textRegex: "Notebooks" } },
        timeout: "30000",
        ...(label ? { label } : {}),
      },
      status,
    );
  const detail = (opts = {}) =>
    signInFailureDetail(dir, { secrets: { password: PASSWORD }, file: "sign-in.yaml", ...opts });

  it("a failed Notebooks wait", () => {
    write([
      entry("runFlowCommand", { label: SIGN_IN_STEP_LABELS.fillForm }, "COMPLETED"),
      notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.waitNotebooks}"`);
  });

  it("a failed Notebooks wait after the app showed its login error", () => {
    write([
      entry(
        "assertConditionCommand",
        {
          condition: { visible: { idRegex: LOGIN_IDS.error } },
          label: SIGN_IN_STEP_LABELS.loginError,
        },
        "COMPLETED",
      ),
      notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
    ]);
    const d = detail();
    assert.match(d, /^stopped at "wait for Notebooks"/);
    assert.ok(d.includes(SIGN_IN_STEP_LABELS.loginError));
  });

  it("a login-error check that didn't complete isn't reported as the app's error", () => {
    write([
      entry(
        "assertConditionCommand",
        {
          condition: { visible: { idRegex: LOGIN_IDS.error } },
          label: SIGN_IN_STEP_LABELS.loginError,
        },
        "WARNED",
      ),
      notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
    ]);
    assert.ok(!detail().includes(SIGN_IN_STEP_LABELS.loginError));
  });

  it("Log In never shown", () => {
    write([
      entry("clearKeychainCommand", {}, "COMPLETED"),
      entry("launchAppCommand", { appId: "eu.drafto.mobile" }, "COMPLETED"),
      entry(
        "assertConditionCommand",
        { condition: { visible: { textRegex: "Log In" } }, label: SIGN_IN_STEP_LABELS.waitLogIn },
        "FAILED",
      ),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.waitLogIn}"`);
  });

  it("an id tap that found nothing", () => {
    write([
      entry(
        "tapOnElement",
        { selector: { idRegex: LOGIN_IDS.email }, label: SIGN_IN_STEP_LABELS.tapEmail },
        "FAILED",
      ),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.tapEmail}"`);
  });

  it("an unlabelled command (the repo helper's): its type and selector, emails redacted", () => {
    write([entry("tapOnElement", { selector: { textRegex: "you@example.com" } }, "FAILED")]);
    const d = detail();
    assert.match(d, /^stopped at tapOn/);
    assert.equal(d, 'stopped at tapOn "[email]"');
    assert.doesNotMatch(d, /you@example\.com/);
  });

  it("an unlabelled id tap and an unlabelled wait name their selector", () => {
    write([entry("tapOnElement", { selector: { idRegex: "login-button" } }, "FAILED")]);
    assert.equal(detail(), 'stopped at tapOn id "login-button"');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    write([
      entry(
        "assertConditionCommand",
        { condition: { notVisible: { idRegex: "inputView" } } },
        "FAILED",
      ),
    ]);
    assert.equal(detail(), 'stopped at assert notVisible id "inputView"');
  });

  it("a failed inputText never shows its text, the password included", () => {
    write([
      entry("inputTextCommand", { text: PASSWORD }, "FAILED", {
        evaluatedCommand: { inputTextCommand: { text: PASSWORD } },
        error: { message: `couldn't type ${PASSWORD}` },
      }),
    ]);
    const d = detail();
    assert.equal(d, "stopped at inputText");
    assert.ok(!d.includes(PASSWORD));
  });

  it("a labelled inputText whose evaluated command holds the password: only the label", () => {
    write([
      entry(
        "inputTextCommand",
        { text: "${SIGN_IN_PASSWORD}", label: SIGN_IN_STEP_LABELS.typePassword },
        "FAILED",
        { evaluatedCommand: { inputTextCommand: { text: PASSWORD } } },
      ),
    ]);
    const d = detail();
    assert.equal(d, `stopped at "${SIGN_IN_STEP_LABELS.typePassword}"`);
    assert.ok(!d.includes(PASSWORD));
  });

  it("a label that holds the password is withheld", () => {
    write([
      entry("tapOnElement", { selector: { idRegex: "x" }, label: `tap ${PASSWORD}` }, "FAILED"),
    ]);
    const d = detail();
    assert.ok(!d.includes(PASSWORD));
    assert.match(d, /withheld/);
  });

  it("skips failed composite commands in favour of the failing leaf", () => {
    write([
      entry("runFlowCommand", { label: SIGN_IN_STEP_LABELS.retries }, "FAILED"),
      entry("retryCommand", { maxRetries: "1" }, "FAILED"),
      entry(
        "tapOnElement",
        { selector: { idRegex: LOGIN_IDS.password }, label: SIGN_IN_STEP_LABELS.tapPassword },
        "FAILED",
      ),
      entry("runFlowCommand", { label: SIGN_IN_STEP_LABELS.fillForm }, "FAILED"),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.tapPassword}"`);
  });

  it("only composite commands failed: the last of them", () => {
    write([
      entry("runFlowCommand", { label: SIGN_IN_STEP_LABELS.retries }, "FAILED"),
      entry("retryCommand", {}, "FAILED"),
    ]);
    assert.equal(detail(), "stopped at retry");
  });

  it("the wrapper's own Notebooks check after a failed step: the step is reported", () => {
    write([
      entry(
        "assertConditionCommand",
        {
          condition: { notVisible: { idRegex: KEYBOARD_ID } },
          label: SIGN_IN_STEP_LABELS.keyboardClosed,
        },
        "FAILED",
      ),
      entry(
        "assertConditionCommand",
        { condition: { visible: { textRegex: "Notebooks" } } },
        "FAILED",
      ),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.keyboardClosed}"`);
  });

  it("the wrapper's Notebooks check alone: reported, as nothing says more", () => {
    write([
      entry(
        "assertConditionCommand",
        { condition: { visible: { textRegex: "Notebooks" } } },
        "FAILED",
      ),
    ]);
    assert.equal(detail(), 'stopped at assert visible "Notebooks"');
  });

  it("the last failed leaf wins (a later attempt's step)", () => {
    write([
      entry(
        "tapOnElement",
        { selector: { idRegex: LOGIN_IDS.email }, label: SIGN_IN_STEP_LABELS.tapEmail },
        "FAILED",
      ),
      notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.waitNotebooks}"`);
  });

  it("with a timestamp on every entry, the latest failed leaf wins, wherever it is in the file", () => {
    // Attempt 2 failed at the Notebooks wait (t=200); attempt 3 stopped earlier,
    // at the keyboard check (t=300), and its entry sits above attempt 2's.
    write([
      entry(
        "assertConditionCommand",
        {
          condition: { notVisible: { idRegex: "inputView" } },
          label: SIGN_IN_STEP_LABELS.keyboardClosed,
        },
        "FAILED",
        { timestamp: 300 },
      ),
      {
        ...notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
        metadata: { status: "FAILED", timestamp: 200 },
      },
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.keyboardClosed}"`);
  });

  it("an entry without a timestamp: file order decides", () => {
    write([
      entry(
        "assertConditionCommand",
        {
          condition: { notVisible: { idRegex: "inputView" } },
          label: SIGN_IN_STEP_LABELS.keyboardClosed,
        },
        "FAILED",
        { timestamp: 300 },
      ),
      notebooksWait(SIGN_IN_STEP_LABELS.waitNotebooks, "FAILED"),
    ]);
    assert.equal(detail(), `stopped at "${SIGN_IN_STEP_LABELS.waitNotebooks}"`);
  });

  describe("which commands file", () => {
    const failedAt = (label) => [notebooksWait(label, "FAILED")];

    it("finds commands-(sign-in.yaml).json and commands-(sign-in).json for sign-in.yaml", () => {
      write(failedAt("wait for Notebooks"), "sign-in.yaml");
      assert.equal(detail(), 'stopped at "wait for Notebooks"');
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      write(failedAt("wait for Log In"), "sign-in");
      assert.equal(detail(), 'stopped at "wait for Log In"');
    });

    it("finds one nested a directory deeper", () => {
      write(failedAt("wait for Notebooks"), "sign-in.yaml", path.join("2026-12-22_185500"));
      assert.equal(detail(), 'stopped at "wait for Notebooks"');
    });

    it("ignores another flow's commands file", () => {
      write(failedAt("wait for Notebooks"), "02-create-notebook.yaml");
      assert.equal(detail(), null);
    });

    it("without <file>: any commands file", () => {
      write(failedAt("wait for Notebooks"), "whatever.yaml");
      assert.equal(
        signInFailureDetail(dir, { secrets: { password: PASSWORD } }),
        'stopped at "wait for Notebooks"',
      );
    });

    it("the newest file wins", () => {
      const older = write(failedAt("wait for Log In"), "sign-in.yaml", "a");
      const newer = write(failedAt("wait for Notebooks"), "sign-in", "b");
      utimesSync(older, new Date(2000, 0, 1), new Date(2000, 0, 1));
      utimesSync(newer, new Date(2030, 0, 1), new Date(2030, 0, 1));
      assert.equal(detail(), 'stopped at "wait for Notebooks"');
      utimesSync(older, new Date(2031, 0, 1), new Date(2031, 0, 1));
      assert.equal(detail(), 'stopped at "wait for Log In"');
    });
  });

  it("no usable output: null", () => {
    assert.equal(signInFailureDetail(path.join(dir, "missing"), { file: "sign-in.yaml" }), null);
    assert.equal(signInFailureDetail(null), null);
    assert.equal(detail(), null, "an empty dir");
    write("{not json");
    assert.equal(detail(), null, "malformed JSON");
    write({ commands: [] });
    assert.equal(detail(), null, "not an array");
    write([
      entry("tapOnElement", { selector: { idRegex: LOGIN_IDS.email } }, "COMPLETED"),
      notebooksWait(SIGN_IN_STEP_LABELS.quickNotebooks, "WARNED"),
      { command: null, metadata: { status: "FAILED" } },
      { command: { tapOnElement: {} } },
      "junk",
    ]);
    assert.equal(detail(), null, "no FAILED command");
  });
});

describe("clearSignInDebug", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "device-sign-in-clear-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes only the matching commands files", () => {
    const put = (rel) => {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, "[]");
      return p;
    };
    const gone = [
      put("commands-(.device-lane-sign-in.yaml).json"),
      put("sub/commands-(.device-lane-sign-in).json"),
    ];
    const kept = [
      put("commands-(02-create-notebook.yaml).json"),
      put("maestro.log"),
      put("sub/commands-(ios-all).json"),
    ];
    clearSignInDebug(dir, { file: "apps/mobile/e2e/.device-lane-sign-in.yaml" });
    for (const p of gone) assert.equal(existsSync(p), false, p);
    for (const p of kept) assert.equal(existsSync(p), true, p);
    assert.deepEqual(readdirSync(path.join(dir, "sub")), ["commands-(ios-all).json"]);
  });

  it("a missing dir is fine", () => {
    clearSignInDebug(path.join(dir, "missing"), { file: "sign-in.yaml" });
  });
});
