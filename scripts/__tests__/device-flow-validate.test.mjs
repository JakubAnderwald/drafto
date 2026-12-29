// Tests for scripts/lib/device-flow-validate.mjs — the allowlist a scenario
// session's Maestro YAML must pass before the device lane runs it (ADR-0106
// decision 2). One case per allowed and per denied construct.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

import {
  IOS_BACK_KEY_REASON,
  MAX_COMMANDS,
  MAX_FLOW_BYTES,
  iosOnlyTabLabel,
  normaliseRef,
  validateFlow,
  variableProblem,
} from "../lib/device-flow-validate.mjs";
import { EXAMPLE_FLOWS, exampleFlowsFor, prepareScenarioDir } from "../lib/device-scenario.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const HEADER = "appId: eu.drafto.mobile\n---\n";
const ALLOW = ["02-other.yaml", "../helpers/sign-in.yaml", "../helpers/sign-in-clean.yaml"];

function check(body, { platform = "android", header = HEADER, runFlowAllow = ALLOW } = {}) {
  return validateFlow(`${header}${body}`, { platform, runFlowAllow });
}

function ok(body, opts) {
  const r = check(body, opts);
  assert.equal(r.ok, true, `${body}\n${r.errors.join("\n")}`);
  return r;
}

function bad(body, pattern, opts) {
  const r = check(body, opts);
  assert.equal(r.ok, false, `expected a denial for:\n${body}`);
  assert.ok(
    r.errors.some((e) => pattern.test(e)),
    `${pattern} not in:\n${r.errors.join("\n")}`,
  );
  return r;
}

describe("validateFlow: the header", () => {
  it("needs exactly appId: eu.drafto.mobile, and allows name and tags", () => {
    ok("- back\n", { header: "appId: eu.drafto.mobile\nname: x\ntags:\n  - qa\n---\n" });
    bad("- back\n", /appId: eu\.drafto\.mobile/, { header: "appId: com.android.settings\n---\n" });
    bad("- back\n", /appId/, { header: "name: x\n---\n" });
  });

  it("denies env and the onFlow hooks", () => {
    for (const key of ["env:\n  X: y", "onFlowStart:\n  - back", "onFlowComplete:\n  - back"]) {
      bad("- back\n", /isn't allowed in the header/, {
        header: `appId: eu.drafto.mobile\n${key}\n---\n`,
      });
    }
  });

  it("needs a header, a --- line and a list of commands", () => {
    assert.equal(validateFlow("- back\n", { platform: "ios" }).ok, false);
    assert.equal(validateFlow(`${HEADER}`, { platform: "ios" }).ok, false);
    assert.equal(validateFlow(`${HEADER}tapOn: x\n`, { platform: "ios" }).ok, false);
    assert.equal(validateFlow(`${HEADER}- back\n---\n- back\n`, { platform: "ios" }).ok, false);
  });
});

describe("validateFlow: allowed commands", () => {
  const allowed = {
    launchApp: ["- launchApp\n", "- launchApp:\n    clearState: true\n    clearKeychain: true\n"],
    stopApp: ["- stopApp\n", "- stopApp: eu.drafto.mobile\n"],
    killApp: ["- killApp\n"],
    tapOn: ['- tapOn: "Notebooks"\n', '- tapOn:\n    id: "new-notebook"\n    index: 0\n'],
    doubleTapOn: ['- doubleTapOn: "Note"\n'],
    longPressOn: ['- longPressOn:\n    text: "Note"\n    below: "Header"\n'],
    inputText: ['- inputText: "NB ${RUN_ID}"\n', "- inputText: plain\n"],
    inputRandomText: ["- inputRandomText\n", "- inputRandomText:\n    length: 8\n"],
    eraseText: [
      "- eraseText\n",
      "- eraseText: 20\n",
      "- eraseText: 100\n",
      "- eraseText:\n    charactersToErase: 100\n",
    ],
    assertVisible: ['- assertVisible: "Notebooks"\n', '- assertVisible:\n    id: "x"\n'],
    assertNotVisible: ['- assertNotVisible: "Error"\n'],
    extendedWaitUntil: ['- extendedWaitUntil:\n    visible: "Notebooks"\n    timeout: 30000\n'],
    waitForAnimationToEnd: ["- waitForAnimationToEnd\n"],
    scroll: ["- scroll\n"],
    scrollUntilVisible: ['- scrollUntilVisible:\n    element: "Trash"\n    direction: DOWN\n'],
    swipe: ['- swipe:\n    direction: LEFT\n    from:\n      id: "row"\n'],
    back: ["- back\n"],
    hideKeyboard: ["- hideKeyboard\n"],
    pressKey: ["- pressKey: Enter\n"],
    copyTextFrom: ['- copyTextFrom:\n    id: "title"\n'],
    pasteText: ["- pasteText\n"],
    setAirplaneMode: ["- setAirplaneMode: enabled\n"],
    toggleAirplaneMode: ["- toggleAirplaneMode\n"],
    takeScreenshot: ["- takeScreenshot: after-create\n"],
    openLink: ["- openLink: drafto://notes/1\n", "- openLink:\n    link: drafto://x\n"],
    repeat: ["- repeat:\n    times: 10\n    commands:\n      - scroll\n"],
    retry: ["- retry:\n    maxRetries: 3\n    commands:\n      - back\n"],
    runFlow: [
      "- runFlow: 02-other.yaml\n",
      "- runFlow: ../helpers/sign-in.yaml\n",
      "- runFlow:\n    when:\n      platform: Android\n    commands:\n      - back\n",
      '- runFlow:\n    when:\n      visible: "Log In"\n    file: ../helpers/sign-in.yaml\n',
      '- runFlow:\n    when:\n      notVisible: "Notebooks"\n    commands:\n      - back\n',
    ],
  };
  for (const [name, bodies] of Object.entries(allowed)) {
    it(`allows ${name}`, () => {
      for (const body of bodies) ok(body);
    });
  }

  it("reports the runFlow targets it uses, normalised", () => {
    const r = ok("- runFlow: ./02-other.yaml\n- runFlow: ../helpers/sign-in.yaml\n");
    assert.deepEqual(r.runFlows, ["02-other.yaml", "../helpers/sign-in.yaml"]);
  });
});

describe("validateFlow: denied constructs", () => {
  it("denies runScript, evalScript and the other named commands", () => {
    bad("- runScript: x.js\n", /runScript: isn't allowed: it runs JavaScript/);
    bad("- evalScript: ${1+1}\n", /evalScript: isn't allowed/);
    bad("- clearKeychain\n", /clearKeychain: isn't allowed/);
    bad("- clearState\n", /clearState: isn't allowed/);
    bad("- addMedia:\n    - x.png\n", /addMedia: isn't allowed/);
    bad("- startRecording: x\n", /startRecording: isn't allowed/);
    bad("- stopRecording\n", /stopRecording: isn't allowed/);
    bad("- travel:\n    points: []\n", /travel: isn't allowed/);
    bad("- setLocation:\n    latitude: 1\n", /setLocation: isn't allowed/);
  });

  it("caps eraseText at Maestro's documented maximum of 100", () => {
    bad("- eraseText: 101\n", /must erase 1 to 100 characters/);
    bad("- eraseText: 1000\n", /must erase 1 to 100 characters/);
    bad("- eraseText: 0\n", /must erase 1 to 100 characters/);
    bad("- eraseText:\n    charactersToErase: 500\n", /must erase 1 to 100 characters/);
  });

  it("denies an unknown command", () => {
    bad("- tapOnEverything\n", /isn't an allowed command/);
    bad("- inputRandomEmail\n", /isn't an allowed command/);
  });

  it("denies another app", () => {
    bad("- launchApp: com.android.settings\n", /may only name eu\.drafto\.mobile/);
    bad("- launchApp:\n    appId: com.apple.Preferences\n", /must be eu\.drafto\.mobile/);
    bad("- killApp: com.android.chrome\n", /may only name/);
    bad("- stopApp:\n    appId: com.x\n", /must be eu\.drafto\.mobile/);
    bad("- launchApp:\n    arguments:\n      x: y\n", /`arguments` isn't allowed/);
  });

  it("denies ${E2E_TEST_PASSWORD} and ${MAESTRO_E2E_TEST_PASSWORD}", () => {
    bad("- inputText: ${E2E_TEST_PASSWORD}\n", /only \$\{RUN_ID\}/);
    bad("- inputText: ${MAESTRO_E2E_TEST_PASSWORD}\n", /only \$\{RUN_ID\}/);
    bad('- inputText: "pw ${E2E_TEST_EMAIL}"\n', /only \$\{RUN_ID\}/);
    // …anywhere at all, not only in inputText.
    bad("- assertVisible: ${MAESTRO_E2E_TEST_PASSWORD}\n", /only \$\{RUN_ID\}/);
    bad("- tapOn:\n    id: ${SIGN_IN_PASSWORD}\n", /only \$\{RUN_ID\}/);
  });

  it("denies JavaScript expressions", () => {
    bad("- inputText: ${RUN_ID + 1}\n", /only \$\{RUN_ID\}/);
    bad("- inputText: \"${typeof E2E_TEST_PASSWORD !== 'undefined' ? 1 : 2}\"\n", /only/);
    bad("- inputText: ${output.x}\n", /only/);
    bad("- inputText: ${RUN_ID\n", /only/);
  });

  it("denies inputText of anything but a plain string", () => {
    bad("- inputText:\n    text: x\n", /must be a plain string/);
    bad("- inputText: 12345\n", /must be a plain string/);
    bad("- inputText:\n    - a\n", /must be a plain string/);
  });

  it("denies a runFlow outside the allowlist", () => {
    bad("- runFlow: ../../e2e/05-cross-platform-sync.yaml\n", /isn't one of the files runFlow/);
    bad("- runFlow: /etc/hosts\n", /isn't one of the files runFlow/);
    bad("- runFlow: ../examples/02-create-notebook.yaml\n", /isn't one of the files runFlow/);
    bad("- runFlow:\n    file: 03-missing.yaml\n", /isn't one of the files runFlow/);
    bad("- runFlow:\n    file: ../helpers/sign-in.yaml\n    env:\n      X: y\n", /`env`/);
    bad("- runFlow:\n    file: 02-other.yaml\n    commands:\n      - back\n", /exactly one/);
  });

  it("denies a when: true: condition, and any other condition key", () => {
    bad(
      "- runFlow:\n    when:\n      true: ${1 == 1}\n    commands:\n      - back\n",
      /JavaScript/,
    );
    bad("- runFlow:\n    when:\n      true: yes\n    commands:\n      - back\n", /JavaScript/);
    bad(
      "- runFlow:\n    when:\n      platform: Web\n    commands:\n      - back\n",
      /iOS or Android/,
    );
    bad(
      "- repeat:\n    times: 2\n    while:\n      true: x\n    commands:\n      - back\n",
      /JavaScript/,
    );
  });

  it("checks commands nested in repeat, retry and runFlow", () => {
    bad("- repeat:\n    times: 2\n    commands:\n      - runScript: x.js\n", /runScript/);
    bad("- retry:\n    commands:\n      - inputText: ${E2E_TEST_PASSWORD}\n", /only/);
    bad(
      "- runFlow:\n    commands:\n      - repeat:\n          times: 1\n          commands:\n            - evalScript: x\n",
      /evalScript/,
    );
  });

  it("caps repeat at 10 and retry at 3, nested too", () => {
    bad("- repeat:\n    times: 11\n    commands:\n      - back\n", /times/);
    bad("- repeat:\n    times: 0\n    commands:\n      - back\n", /times/);
    bad("- retry:\n    maxRetries: 4\n    commands:\n      - back\n", /maxRetries/);
    bad(
      "- repeat:\n    times: 2\n    commands:\n      - retry:\n          maxRetries: 9\n          commands:\n            - back\n",
      /maxRetries/,
    );
    bad(
      "- retry:\n    commands:\n      - repeat:\n          times: 50\n          commands:\n            - back\n",
      /times/,
    );
    bad("- retry:\n    file: x.yaml\n    commands:\n      - back\n", /`file` isn't allowed/);
  });

  it("allows openLink to drafto:// only", () => {
    ok("- openLink: drafto://auth-callback\n");
    bad("- openLink: https://evil.example/x\n", /drafto:\/\//);
    bad("- openLink: http://drafto.eu\n", /drafto:\/\//);
    bad("- openLink:\n    link: https://x\n", /drafto:\/\//);
    bad("- openLink: tel:123\n", /drafto:\/\//);
  });

  it("names screenshots plainly", () => {
    bad("- takeScreenshot: ../../evidence/x\n", /lowercase/);
    bad("- takeScreenshot: Shot\n", /lowercase/);
    bad("- takeScreenshot:\n    path: x\n", /lowercase/);
  });

  it("denies airplane mode on iOS, where the simulator has none", () => {
    bad("- setAirplaneMode: enabled\n", /iOS simulator/, { platform: "ios" });
    bad("- toggleAirplaneMode\n", /iOS simulator/, { platform: "ios" });
  });

  it("denies a timeout past two minutes and unknown keys", () => {
    bad('- extendedWaitUntil:\n    visible: "x"\n    timeout: 999999\n', /milliseconds/);
    bad('- tapOn:\n    text: "x"\n    script: y\n', /`script` isn't allowed/);
    bad("- pressKey: Power\n", /must be one of/);
  });

  it("denies YAML anchors, aliases, tags and duplicate keys", () => {
    bad('- tapOn: &a "x"\n- tapOn: *a\n', /aliases|anchors/);
    bad("- inputText: !!str 5\n", /tags/);
    bad("- tapOn: !custom x\n", /tags|warning/);
    bad('- tapOn:\n    text: "x"\n    text: "y"\n', /DUPLICATE_KEY/);
  });

  it("denies an oversize file and more than 200 commands", () => {
    const big = `- inputText: "${"x".repeat(MAX_FLOW_BYTES)}"\n`;
    bad(big, /larger than 20 KB/);
    const many = "- back\n".repeat(MAX_COMMANDS + 1);
    bad(many, /more than 200 commands/);
    ok("- back\n".repeat(MAX_COMMANDS));
    // Nested commands count too.
    const nested = `- repeat:\n    times: 2\n    commands:\n${"      - back\n".repeat(MAX_COMMANDS)}`;
    bad(nested, /more than 200 commands/);
  });

  it("refuses garbage input and an unknown platform", () => {
    assert.equal(validateFlow(null, { platform: "ios" }).ok, false);
    assert.equal(validateFlow(`${HEADER}- back\n`, { platform: "web" }).ok, false);
    assert.equal(validateFlow(`${HEADER}- "unclosed\n`, { platform: "ios" }).ok, false);
  });
});

describe("helpers", () => {
  it("variableProblem allows only ${RUN_ID}", () => {
    assert.equal(variableProblem("NB ${RUN_ID} ${RUN_ID}"), null);
    assert.match(variableProblem("${RUN_IDX}"), /only/);
  });

  it("normaliseRef refuses absolute and backslash paths", () => {
    assert.equal(normaliseRef("./a/../b.yaml"), "b.yaml");
    assert.equal(normaliseRef("/etc/x"), null);
    assert.equal(normaliseRef("a\\b"), null);
    assert.equal(normaliseRef("."), null);
  });
});

describe("validateFlow: keepApp (a sequence's flow step)", () => {
  // One app run carries across a sequence's steps (issue #867's "set again
  // after signing back in, in the same app run"): nothing may restart it.
  const keep = { runFlowAllow: [...ALLOW, "../helpers/sign-in-keep.yaml"] };
  const keepOk = (body) => {
    const r = validateFlow(`${HEADER}${body}`, { platform: "ios", ...keep, keepApp: true });
    assert.equal(r.ok, true, `${body}\n${r.errors.join("\n")}`);
  };
  const keepBad = (body) => {
    const r = validateFlow(`${HEADER}${body}`, { platform: "ios", ...keep, keepApp: true });
    assert.equal(r.ok, false, `expected a denial for:\n${body}`);
    assert.ok(
      r.errors.some((e) => /restarts or clears the app/.test(e)),
      r.errors.join("\n"),
    );
    // The same flow is fine on its own (a plain flow).
    const plain = validateFlow(`${HEADER}${body}`, { platform: "ios", ...keep });
    assert.equal(plain.ok, true, plain.errors.join("\n"));
  };

  it("refuses a bare launchApp (Maestro stops the app first), stopApp and killApp", () => {
    keepBad("- launchApp\n");
    keepBad("- launchApp: eu.drafto.mobile\n");
    keepBad("- launchApp:\n    appId: eu.drafto.mobile\n");
    keepBad("- stopApp\n");
    keepBad("- killApp\n");
    // Nested too: in a repeat, a retry or an inline runFlow.
    keepBad("- repeat:\n    times: 2\n    commands:\n      - launchApp\n");
    keepBad("- runFlow:\n    when:\n      platform: iOS\n    commands:\n      - stopApp\n");
  });

  it("refuses clearing state or the keychain, even with stopApp: false", () => {
    keepBad("- launchApp:\n    stopApp: false\n    clearState: true\n");
    keepBad("- launchApp:\n    stopApp: false\n    clearKeychain: true\n");
  });

  it("refuses the clean sign-in, and allows the keep-state one", () => {
    keepBad("- runFlow: ../helpers/sign-in.yaml\n");
    keepOk("- runFlow: ../helpers/sign-in-keep.yaml\n");
  });

  it("allows bringing the running app up with stopApp: false", () => {
    keepOk("- launchApp:\n    stopApp: false\n");
    keepOk('- launchApp:\n    stopApp: false\n    clearState: false\n- tapOn: "Notebooks"\n');
  });
});

describe("validateFlow: tab labels (iOS's 'Title, tab, N of M', Android's bare title)", () => {
  const CROSS = /"Settings\(, tab\.\*\)\?"/;
  const ios = { platform: "ios" };

  it("iosOnlyTabLabel names the cross-platform form, or null", () => {
    assert.equal(iosOnlyTabLabel("Settings, tab.*"), "Settings(, tab.*)?");
    assert.equal(iosOnlyTabLabel("Trash, tab, 2 of 3"), "Trash(, tab.*)?");
    assert.equal(iosOnlyTabLabel("Settings(, tab.*)?"), null);
    assert.equal(iosOnlyTabLabel("Settings(, tab, \\d of \\d)?"), null);
    // The non-capturing form matches both too.
    assert.equal(iosOnlyTabLabel("Settings(?:, tab.*)?"), null);
    // A required group: the suggestion drops the group it left open, so it
    // stays a balanced regex.
    assert.equal(iosOnlyTabLabel("Settings(?:, tab.*)"), "Settings(, tab.*)?");
    assert.equal(iosOnlyTabLabel("Settings(, tab.*)"), "Settings(, tab.*)?");
    assert.equal(iosOnlyTabLabel("Settings"), null);
    assert.equal(iosOnlyTabLabel("Notes, table of contents"), null);
    assert.equal(iosOnlyTabLabel(undefined), null);
  });

  it("rejects a required tab suffix on Android, in every text selector", () => {
    for (const body of [
      '- tapOn: "Settings, tab.*"\n',
      '- tapOn:\n    text: "Settings, tab.*"\n',
      '- longPressOn:\n    text: "Settings, tab.*"\n    retryTapIfNoChange: true\n',
      '- assertVisible: "Settings, tab.*"\n',
      '- assertNotVisible:\n    text: "Settings, tab.*"\n',
      '- extendedWaitUntil:\n    visible: "Settings, tab.*"\n    timeout: 5000\n',
      '- extendedWaitUntil:\n    notVisible:\n      text: "Settings, tab.*"\n',
      '- runFlow:\n    when:\n      visible: "Settings, tab.*"\n    commands:\n      - back\n',
      '- tapOn:\n    text: "Theme"\n    below: "Settings, tab.*"\n',
      '- tapOn:\n    id: "row"\n    below:\n      text: "Settings, tab.*"\n',
      '- scrollUntilVisible:\n    element: "Settings, tab.*"\n',
      '- repeat:\n    times: 2\n    commands:\n      - tapOn: "Settings, tab.*"\n',
    ]) {
      bad(body, CROSS);
    }
  });

  it("allows the cross-platform form on both platforms, and the iOS form on iOS", () => {
    for (const opts of [undefined, ios]) {
      ok('- tapOn: "Settings(, tab.*)?"\n', opts);
      ok('- tapOn: "Settings(?:, tab.*)?"\n', opts);
      ok('- tapOn:\n    text: "Settings(, tab.*)?"\n', opts);
      ok('- extendedWaitUntil:\n    visible: "Settings(, tab.*)?"\n', opts);
      ok('- tapOn: "Settings"\n', opts);
    }
    ok('- tapOn: "Settings, tab.*"\n', ios);
    ok('- tapOn:\n    text: "Settings, tab.*"\n', ios);
  });

  it("exempts a runFlow whose when is platform: iOS on Android", () => {
    ok(
      '- runFlow:\n    when:\n      platform: iOS\n      visible: "Settings, tab.*"\n    commands:\n      - tapOn: "Settings, tab.*"\n',
    );
    // Only inside it: the next command is checked again.
    bad(
      '- runFlow:\n    when:\n      platform: iOS\n    commands:\n      - tapOn: "Settings, tab.*"\n- tapOn: "Settings, tab.*"\n',
      CROSS,
    );
    bad(
      '- runFlow:\n    when:\n      platform: Android\n    commands:\n      - tapOn: "Settings, tab.*"\n',
      CROSS,
    );
  });

  it("checks only text selectors: a label is a description, not a match", () => {
    ok('- tapOn:\n    id: "settings-tab"\n    label: "Settings, tab"\n');
  });
});

describe("validateFlow: the back key (Android's; iOS has none)", () => {
  const ios = { platform: "ios" };
  const CROSS = /platform: Android.*platform: iOS.*search-close/;
  const guarded = (cmds, extraWhen = "") =>
    `- runFlow:\n    when:\n      platform: Android\n${extraWhen}    commands:\n${cmds}`;

  it("names the cross-platform form in its reason", () => {
    assert.match(IOS_BACK_KEY_REASON, CROSS);
  });

  it("rejects pressKey: back on iOS outside an Android-only runFlow", () => {
    for (const body of [
      "- pressKey: back\n",
      "- pressKey: Back\n",
      "- pressKey: BACK\n",
      "- repeat:\n    times: 2\n    commands:\n      - pressKey: back\n",
      "- retry:\n    commands:\n      - pressKey: Back\n",
      '- runFlow:\n    when:\n      visible: "Search"\n    commands:\n      - pressKey: back\n',
      "- runFlow:\n    when:\n      platform: iOS\n    commands:\n      - pressKey: back\n",
      "- runFlow:\n    commands:\n      - pressKey: back\n",
    ]) {
      bad(body, CROSS, ios);
    }
  });

  it("allows the guarded form on iOS", () => {
    ok(guarded("      - pressKey: back\n      - pressKey: Back\n"), ios);
    ok(guarded("      - pressKey: back\n", '      visible: "Search"\n'), ios);
    ok(
      guarded(
        "      - repeat:\n          times: 2\n          commands:\n            - pressKey: back\n",
      ),
      ios,
    );
    // The search.yaml shape: Android presses back, iOS taps the close button.
    ok(
      `${guarded("      - pressKey: back\n      - pressKey: back\n")}- runFlow:\n    when:\n      platform: iOS\n    commands:\n      - tapOn:\n          id: "search-close"\n`,
      ios,
    );
  });

  it("checks again after the Android-only runFlow ends", () => {
    bad(`${guarded("      - pressKey: back\n")}- pressKey: back\n`, CROSS, ios);
  });

  it("allows pressKey: back on Android, guarded or not", () => {
    ok("- pressKey: back\n");
    ok("- pressKey: Back\n");
    ok(guarded("      - pressKey: back\n"));
    ok("- runFlow:\n    when:\n      platform: iOS\n    commands:\n      - pressKey: back\n");
  });

  it("reads key names case-insensitively, as Maestro does, and still refuses unknown keys", () => {
    for (const key of ["back", "Back", "enter", "Enter", "home", "volume up", "Volume Down"]) {
      ok(`- pressKey: ${key}\n`);
    }
    ok("- pressKey: enter\n", ios);
    bad("- pressKey: Power\n", /must be one of/);
    bad("- pressKey: Power\n", /must be one of/, ios);
    bad("- pressKey:\n    key: back\n", /must be one of/);
  });

  it("leaves the other keys alone on iOS", () => {
    ok("- pressKey: Enter\n- pressKey: Backspace\n- pressKey: Home\n", ios);
  });
});

describe("example flows per platform", () => {
  /** Every string in the parsed flow (comments aren't values). */
  function strings(v, out = []) {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        strings(x, out);
      }
    }
    return out;
  }
  const iosOnlyIn = (file) => {
    const text = fs.readFileSync(path.join(REPO, "apps", "mobile", "e2e", file), "utf8");
    return parseAllDocuments(text)
      .flatMap((d) => strings(d.toJS()))
      .filter((s) => iosOnlyTabLabel(s));
  };

  it("Android drops 04-trash-restore.yaml, iOS keeps every example", () => {
    assert.deepEqual(exampleFlowsFor("ios"), [...EXAMPLE_FLOWS]);
    assert.ok(exampleFlowsFor("ios").includes("04-trash-restore.yaml"));
    assert.ok(!exampleFlowsFor("android").includes("04-trash-restore.yaml"));
    assert.deepEqual(
      exampleFlowsFor("android"),
      EXAMPLE_FLOWS.filter((n) => n !== "04-trash-restore.yaml"),
    );
  });

  it("prepareScenarioDir copies each platform's examples", () => {
    const runDir = fs.mkdtempSync(path.join(tmpdir(), "device-examples-"));
    try {
      const ctx = {
        deps: { fs },
        meta: { knobs: { flowTimeoutMin: 5 }, bins: { node: process.execPath } },
        runDir,
      };
      for (const platform of ["android", "ios"]) {
        const dirs = prepareScenarioDir(ctx, platform, REPO);
        assert.deepEqual(dirs.exampleNames, exampleFlowsFor(platform), platform);
        assert.deepEqual(fs.readdirSync(dirs.examples).sort(), [...dirs.exampleNames].sort());
      }
      assert.ok(
        fs.existsSync(path.join(runDir, "scenario-ios", "examples", "04-trash-restore.yaml")),
      );
      assert.ok(
        !fs.existsSync(path.join(runDir, "scenario-android", "examples", "04-trash-restore.yaml")),
      );
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  /** `pressKey: back` values outside a runFlow whose `when` is `platform: Android`. */
  function unguardedBack(v, guarded = false, out = []) {
    if (Array.isArray(v)) {
      v.forEach((x) => unguardedBack(x, guarded, out));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "pressKey" && typeof x === "string" && x.toLowerCase() === "back") {
          if (!guarded) out.push(x);
        } else if (k === "runFlow" && x && typeof x === "object") {
          unguardedBack(x.commands, guarded || x.when?.platform === "Android", out);
        } else {
          unguardedBack(x, guarded, out);
        }
      }
    }
    return out;
  }
  const unguardedBackIn = (file) => {
    const text = fs.readFileSync(path.join(REPO, "apps", "mobile", "e2e", file), "utf8");
    return parseAllDocuments(text).flatMap((d) => unguardedBack(d.toJS()));
  };

  it("iOS keeps search.yaml, which closes Search on both platforms", () => {
    assert.ok(exampleFlowsFor("ios").includes("search.yaml"));
    assert.ok(exampleFlowsFor("android").includes("search.yaml"));
  });

  it("no iOS example flow in the repo presses back outside an Android-only runFlow", () => {
    for (const file of exampleFlowsFor("ios")) {
      assert.deepEqual(unguardedBackIn(file), [], file);
    }
    // The guard bites: the Android-only flow presses back bare.
    assert.ok(unguardedBackIn("android-all.yaml").length > 0);
  });

  it("no Android example flow in the repo holds an iOS-only tab selector", () => {
    for (const file of exampleFlowsFor("android")) {
      assert.deepEqual(iosOnlyIn(file), [], file);
    }
    // The guard bites: the iOS-only example has them.
    assert.ok(iosOnlyIn("04-trash-restore.yaml").length > 0);
  });
});
