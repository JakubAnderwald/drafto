import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { feedbackDigest } from "../lib/implement-resume.mjs";
import {
  DEVICE_REPORT_MARKER,
  composeDeviceReport,
  deviceStateNote,
  hostStallText,
} from "../lib/verify-report.mjs";

// ADR-0106 decision 6: the device lane's follow-up comment is posted under the
// operator's gh identity (OWNER) after the card reached In Test. It must read
// as the factory's own output, never as operator feedback: otherwise it would
// roll the card back to In Progress for a revision, or start a replan. Every
// detector keys on the generic `<!-- drafto-factory` prefix, which the
// device-report marker carries, so none needed a change; these tests pin that.

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentPath = join(scriptsDir, "factory-agent.sh");

const extract = (name) =>
  `eval "$(awk '/^${name}\\(\\)/{f=1} f{print} f&&/^}/{exit}' "${agentPath}")"`;

// <comments> reach bash as data, in $COMMENTS_JSON: a report body holds
// backticks, which bash would run as a command inside a quoted literal.
function bash(fns, body, comments = []) {
  const r = spawnSync(
    "bash",
    [
      "-c",
      [
        "set -euo pipefail",
        ...["support_forward_filter", "gate_support_forwards", ...fns].map(extract),
        body,
      ].join("\n"),
    ],
    { encoding: "utf8", env: { ...process.env, COMMENTS_JSON: JSON.stringify(comments) } },
  );
  assert.equal(r.status, 0, `bash failed: ${r.stderr}`);
  return r.stdout.trim();
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

// A real follow-up body, as verify-report.mjs --kind device writes it.
const DEVICE_BODY = composeDeviceReport({
  sha: SHA,
  pr: 926,
  output: {
    version: 1,
    runId: "874-0123456789ab-20261110T051950Z",
    sha: SHA,
    trigger: "testing",
    platforms: {
      ios: {
        state: "done",
        verdict: "FAIL",
        build: { cached: true, durationS: 300 },
        flows: [
          { name: "ios-all.yaml", status: "FAIL", durationS: 90, failure: "Element not found" },
        ],
      },
    },
  },
  dir: "/runs/874",
  secrets: { devicePassword: "" },
}).body;

const COMMENTS = [
  {
    id: 1,
    body: "<!-- drafto-factory-in-test -->ready",
    createdAt: "2026-11-10T05:00:00Z",
    authorAssociation: "OWNER",
  },
  {
    id: 2,
    body: DEVICE_BODY,
    createdAt: "2026-11-10T07:00:00Z",
    authorAssociation: "OWNER",
  },
  {
    id: 3,
    body: "The button is still misaligned on iOS.",
    createdAt: "2026-11-10T07:30:00Z",
    authorAssociation: "OWNER",
  },
];
const ONLY_DEVICE = [COMMENTS[0], COMMENTS[1]];

describe("the device lane's follow-up comment is factory output, not feedback", () => {
  it("carries the device-report marker, which starts with the generic factory prefix", () => {
    assert.ok(DEVICE_BODY.includes(DEVICE_REPORT_MARKER));
    assert.ok(DEVICE_REPORT_MARKER.startsWith("<!-- drafto-factory"));
    // It reads like feedback otherwise: a FAIL verdict and a failure line.
    assert.match(DEVICE_BODY, /Verdict: FAIL/);
  });

  it("reaches bash unchanged: the backticks in the body are data, not a command", () => {
    assert.ok(DEVICE_BODY.includes("`0123456789ab`"));
    const out = bash([], `printf '%s' "$COMMENTS_JSON" | jq -r '.[1].body'`, COMMENTS);
    assert.equal(out, DEVICE_BODY.trim());
  });

  it("owner_comments_since skips it and keeps the operator's comment", () => {
    const out = bash(
      ["owner_comments_since"],
      `owner_comments_since "$COMMENTS_JSON" "2026-11-10T06:00:00Z" | jq -c '[.[].id]'`,
      COMMENTS,
    );
    assert.equal(out, "[3]");
    // With nothing but the follow-up since the cut-off, nothing is left.
    const none = bash(
      ["owner_comments_since"],
      `owner_comments_since "$COMMENTS_JSON" "2026-11-10T06:00:00Z" | jq -c '[.[].id]'`,
      ONLY_DEVICE,
    );
    assert.equal(none, "[]");
  });

  it("has_actionable_feedback finds nothing when the follow-up is the only new comment", () => {
    const run = (comments) =>
      bash(
        ["owner_comments_since", "is_noise_comment", "has_actionable_feedback"],
        `has_actionable_feedback "$COMMENTS_JSON" "2026-11-10T06:00:00Z" && echo FEEDBACK || echo NONE`,
        comments,
      );
    assert.equal(run(ONLY_DEVICE), "NONE");
    assert.equal(run(COMMENTS), "FEEDBACK");
  });

  it("unacked_owner_comments doesn't count it as a comment to replan for", () => {
    const out = bash(
      ["unacked_owner_comments"],
      `unacked_owner_comments "$COMMENTS_JSON" "2026-11-10T06:00:00Z" '[]'`,
      COMMENTS,
    );
    assert.deepEqual(JSON.parse(out), ["3"]);
  });

  it("implement-resume's feedback digest ignores it", () => {
    assert.equal(feedbackDigest(ONLY_DEVICE), feedbackDigest([COMMENTS[0]]));
    assert.notEqual(feedbackDigest(COMMENTS), feedbackDigest(ONLY_DEVICE));
  });
});

describe("the device report counts the Android run's adb drops", () => {
  const androidRow = (adbDrops) =>
    composeDeviceReport({
      sha: SHA,
      pr: 926,
      output: {
        version: 1,
        runId: "960-0123456789ab-20261202T070000Z",
        sha: SHA,
        trigger: "testing",
        platforms: {
          android: {
            state: "done",
            verdict: "PASS",
            build: null,
            flows: [{ name: "android-all.yaml", status: "PASS", durationS: 90 }],
            ...(adbDrops === undefined ? {} : { adbDrops }),
          },
        },
      },
      dir: "/runs/960",
      secrets: { devicePassword: "" },
    })
      .body.split("\n")
      .find((l) => l.startsWith("| Android (emulator)"));

  it("gives the count, with the setup steps' share, and no pointer below three", () => {
    const row = androidRow({ total: 2, setup: 1 });
    assert.match(row, /2 adb drops \(1 in setup steps\)/);
    assert.doesNotMatch(row, /factory-runbook/);
    assert.match(androidRow({ total: 1, setup: 0 }), /1 adb drop(?!s)(?! \()/);
  });

  it("points to the runbook's cold-boot step from three drops on", () => {
    const row = androidRow({ total: 3, setup: 0 });
    assert.match(row, /3 adb drops/);
    assert.match(row, /cold-boot.*'The Android adb drop' in docs\/operations\/factory-runbook\.md/);
  });

  it("says nothing about adb with no drops", () => {
    for (const d of [undefined, null, { total: 0, setup: 0 }]) {
      assert.doesNotMatch(androidRow(d), /adb/);
    }
  });
});

describe("a host stall in the device report (device-lane.mjs hostStall)", () => {
  const report = (platform, extra = {}) =>
    composeDeviceReport({
      sha: SHA,
      pr: 926,
      output: {
        version: 1,
        runId: "874-0123456789ab-20261110T051950Z",
        sha: SHA,
        trigger: "testing",
        finishedAt: "2026-11-10T07:00:00Z",
        platforms: { android: { flows: [], ...platform } },
        ...extra,
      },
      dir: "/runs/874",
      secrets: { devicePassword: "" },
      ended: true,
    }).body;

  it("the row says the host stalled, with the delay, not the time limit", () => {
    const body = report({
      state: "stopped:host-stall",
      hostStall: { by: "run-cap", lateMin: 941 },
    });
    assert.match(body, /stopped: the host stalled; the run cap fired 15 h 41 m late/);
    assert.doesNotMatch(body, /time limit/);
  });

  it("a step variant, from the run-level record", () => {
    const body = report(
      { state: "stopped:host-stall" },
      { hostStall: { by: "step", lateMin: 20 } },
    );
    assert.match(body, /stopped: the host stalled; a step returned 20 m late/);
  });

  it("a stall a running step's poll found reads as the supervisor noticing it", () => {
    const body = report({
      state: "stopped:host-stall",
      hostStall: { by: "check", lateMin: 941 },
    });
    assert.match(
      body,
      /stopped: the host stalled; the supervisor noticed its deadline 15 h 41 m late/,
    );
    assert.doesNotMatch(body, /a step returned/);
  });

  it("a platform whose scenario session the stall stopped: done, with the stall on its row", () => {
    const body = report({
      state: "done",
      verdict: "PASS",
      scenarioPlanned: true,
      scenarioState: "stopped",
      flows: [{ name: "android-all.yaml", status: "PASS", durationS: 90 }],
      hostStall: { by: "step", lateMin: 941 },
    });
    const row = body.split("\n").find((l) => l.startsWith("| Android (emulator)"));
    assert.match(row, /\| ran \| PASS \|/);
    assert.match(
      row,
      /scenario steps stopped: the host stalled; a step returned 15 h 41 m late; 1\/1 flows passed/,
    );
    // A done platform without its own record says nothing of a stall.
    assert.doesNotMatch(
      report(
        { state: "done", verdict: "PASS", flows: [] },
        { hostStall: { by: "step", lateMin: 941 } },
      ),
      /host stalled/,
    );
  });

  it("a plain timeout's text is unchanged", () => {
    const body = report({ state: "failed:timeout" });
    assert.match(body, /failed: the run hit its time limit/);
    assert.doesNotMatch(body, /host stalled/);
  });

  it("hostStallText: unusable records give null", () => {
    assert.equal(hostStallText({ by: "signal", lateMin: 61 }), "the stop signal came 1 h 1 m late");
    assert.equal(hostStallText(null), null);
    assert.equal(hostStallText({ by: "run-cap", lateMin: "x" }), null);
  });

  it("deviceStateNote for timeout:host-stall and a plain timeout", () => {
    assert.match(deviceStateNote("timeout:host-stall"), /host stalled/);
    assert.equal(deviceStateNote("timeout"), "the device run hit its time limit");
  });
});
