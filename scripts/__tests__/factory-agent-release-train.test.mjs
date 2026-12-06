// The production release train's bash integration (FACTORY_TRAIN): the
// --release hooks in factory-agent.sh, the release-train label skip every
// column-walking mode shares, and the loop wrapper's two new steps.
//
// The invariant these tests exist for: with FACTORY_TRAIN unset or anything
// but "1", --release and the loop behave exactly as they did before the train
// existed. The --release block runs end to end below against stubbed gh /
// node / board helpers, so each scenario is a trace of every external call it
// made, and the train-off traces are pinned call for call.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const agentPath = resolve(HERE, "..", "factory-agent.sh");
const loopPath = resolve(HERE, "..", "factory-agent-loop.sh");
const script = readFileSync(agentPath, "utf8");

const MERGE_SHA = "c".repeat(40);

// One function from the script, `name()` through its first column-0 `}`.
function fnText(src, name) {
  const start = src.indexOf(`\n${name}() {`);
  if (start === -1) return "";
  const end = src.indexOf("\n}\n", start);
  assert.ok(end !== -1, `could not find the end of ${name}()`);
  return src.slice(start + 1, end + 2);
}

function releaseBlockOf(src) {
  const start = src.indexOf("# ── --release mode");
  const end = src.indexOf("# All reachable modes have returned above", start);
  assert.ok(start !== -1 && end !== -1, "could not find the --release block");
  return src.slice(start, end);
}

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ── card_opted_out ──────────────────────────────────────────────────────────

function optedOut(labels) {
  const r = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
${fnText(script, "card_opted_out")}
if reason=$(card_opted_out "$LABELS"); then echo "yes:$reason"; else echo "no:$reason"; fi`,
    ],
    { encoding: "utf8", env: hermeticEnv({ LABELS: labels }) },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

describe("the release-train label skip (card_opted_out)", () => {
  const REASON =
    "yes:release-train label set — a Release issue, driven by scripts/release-train.sh";

  it("opts a Release issue out of every mode, with the reason", () => {
    assert.equal(optedOut("release-train"), REASON);
    assert.equal(optedOut("status:approved,release-train,prod-migrated"), REASON);
  });

  it("doesn't depend on FACTORY_TRAIN", () => {
    for (const train of ["", "0", "1"]) {
      const r = spawnSync(
        "/bin/bash",
        [
          "-c",
          `set -euo pipefail
${fnText(script, "card_opted_out")}
card_opted_out "release-train"`,
        ],
        { encoding: "utf8", env: hermeticEnv({ FACTORY_TRAIN: train }) },
      );
      assert.equal(r.status, 0, `FACTORY_TRAIN=${train}`);
    }
  });

  it("matches whole labels only, and keeps the older reasons first", () => {
    assert.equal(optedOut("release-trains,not-release-train,release-train-later"), "no:");
    assert.equal(optedOut("release-train,factory-pause"), "yes:factory-pause label set");
    assert.equal(
      optedOut("driver:interactive,release-train"),
      "yes:driver:interactive label set — an interactive session owns it",
    );
    assert.equal(optedOut("status:on-beta,support"), "no:");
  });

  it("is the one guard every column-walking mode uses (--release included)", () => {
    // Testing sweep, plan rescue, --plan (Ready), Plan Review, --implement,
    // --watch In Review, the In Test sweep, the device lane's label pass
    // (its In Test pass went with ADR-0113), --release.
    const guards = script.match(/card_opted_out "\$(ITEM_LABELS|item_labels)"/g) ?? [];
    assert.equal(guards.length, 9);
    assert.doesNotMatch(
      script.replace(fnText(script, "card_opted_out"), ""),
      /",release-train,"\*/,
      "no ad-hoc release-train check outside the helper",
    );
  });

  it("holds a detached implement run's result on a Release issue", () => {
    const fn = fnText(script, "implement_lane_card_check");
    const run = (labels, column = "In Review") => {
      const view = JSON.stringify({
        state: "OPEN",
        labels: labels.map((name) => ({ name })),
        projectItems: [{ title: "Drafto Factory", status: { name: column } }],
      });
      const r = spawnSync(
        "/bin/bash",
        [
          "-c",
          `set -euo pipefail
LOG_FILE=/dev/null
gh() { printf '%s' "$VIEW"; }
${fn}
implement_lane_card_check 42`,
        ],
        { encoding: "utf8", env: hermeticEnv({ VIEW: view }) },
      );
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(run(["release-train"]), "paused");
    assert.equal(run(["factory-pause"]), "paused");
    assert.equal(run(["bug"]), "ok");
    assert.equal(run(["bug"], "Approved"), "left");
  });

  it("re-checks it before a browser run", () => {
    assert.match(
      script,
      /\| select\(\(\(\.labels \/\/ \[\]\) \| index\("driver:interactive"\)\) == null\)\n\s+\| select\(\(\(\.labels \/\/ \[\]\) \| index\("release-train"\)\) == null\)/,
    );
  });
});

// ── release_train_column_check / release_train_open_issue ──────────────────

function columnCheck({ train, out = "", rc = 0 }) {
  const dir = tmp("train-column-");
  try {
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    const r = spawnSync(
      "/bin/bash",
      [
        "-c",
        `set -euo pipefail
SCRIPT_DIR=/stub; LOG_FILE=/dev/null
log() { echo "LOG $*"; }
node() { echo "$*" >> "$CALLS"; printf '%s' "$OUT"; return "$RC"; }
${script.match(/^RELEASE_TRAIN_COLUMN="off"$/m)[0]}
${fnText(script, "release_train_column_check")}
release_train_column_check
echo "COLUMN=$RELEASE_TRAIN_COLUMN"`,
      ],
      {
        encoding: "utf8",
        env: hermeticEnv({
          ...(train === undefined ? {} : { FACTORY_TRAIN: train }),
          CALLS: calls,
          OUT: out,
          RC: String(rc),
        }),
      },
    );
    // FACTORY_TRAIN comes from the script's own default line in real runs.
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout.trim(), calls: readFileSync(calls, "utf8").trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release_train_column_check", () => {
  it("is off, with no board call at all, unless FACTORY_TRAIN is exactly 1", () => {
    for (const train of ["0", "", "true", "yes", "01", " 1"]) {
      const r = columnCheck({ train, out: '{"name":"On Beta","present":true}' });
      assert.equal(r.out, "COLUMN=off", `FACTORY_TRAIN=${JSON.stringify(train)}`);
      assert.equal(r.calls, "", `FACTORY_TRAIN=${JSON.stringify(train)} made a call`);
      const absent = columnCheck({ train, out: '{"name":"On Beta","present":false}', rc: 1 });
      assert.equal(absent.out, "COLUMN=off", `FACTORY_TRAIN=${JSON.stringify(train)}, no column`);
      assert.equal(absent.calls, "", `FACTORY_TRAIN=${JSON.stringify(train)} made a call`);
    }
  });

  it("knows the script defaults FACTORY_TRAIN to 0", () => {
    assert.match(script, /^FACTORY_TRAIN="\$\{FACTORY_TRAIN:-0\}"$/m);
  });

  it("is on when the board has an On Beta option", () => {
    const r = columnCheck({ train: "1", out: '{"name":"On Beta","present":true}' });
    assert.equal(r.out, "COLUMN=on");
    assert.equal(r.calls, "/stub/lib/factory-project.mjs has-status-option --name On Beta");
  });

  it("holds merges, with a warning, when the board lacks the column", () => {
    const r = columnCheck({ train: "1", out: '{"name":"On Beta","present":false}', rc: 1 });
    assert.match(r.out, /board has no On Beta column; merging nothing until it exists/);
    assert.match(r.out, /COLUMN=missing$/);
  });

  it("is unknown when the lookup itself fails", () => {
    for (const out of ["", "not json", '{"error":"x"}', "[]"]) {
      const r = columnCheck({ train: "1", out, rc: 1 });
      assert.match(r.out, /couldn't be looked up/, JSON.stringify(out));
      assert.match(r.out, /COLUMN=unknown$/, JSON.stringify(out));
    }
  });
});

describe("release_train_open_issue", () => {
  function openIssue(state) {
    const dir = tmp("train-open-");
    try {
      const file = join(dir, "release-train.json");
      if (state !== undefined) {
        writeFileSync(file, typeof state === "string" ? state : JSON.stringify(state));
      }
      const r = spawnSync(
        "/bin/bash",
        [
          "-c",
          `set -euo pipefail
RELEASE_TRAIN_STATE_FILE="$F"
${fnText(script, "release_train_open_issue")}
echo "[$(release_train_open_issue)]"`,
        ],
        { encoding: "utf8", env: hermeticEnv({ F: file }) },
      );
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("names the open Release issue while a merged card still joins it", () => {
    for (const st of ["collecting", "bumping", "building", "ready", "blocked"]) {
      assert.equal(openIssue({ train: { issue: 950, state: st, approval: null } }), "[950]", st);
    }
  });

  it("names none once the train is approved or releasing, or with no train", () => {
    assert.equal(openIssue({ train: { issue: 950, state: "releasing" } }), "[]");
    assert.equal(
      openIssue({ train: { issue: 950, state: "ready", approval: { at: "x", sha: "y" } } }),
      "[]",
    );
    assert.equal(openIssue({ train: null }), "[]");
    assert.equal(openIssue({ train: { issue: "950", state: "collecting" } }), "[]");
    assert.equal(openIssue(undefined), "[]", "no state file");
    assert.equal(openIssue("{not json"), "[]", "a corrupt file");
  });
});

// ── --release end to end ───────────────────────────────────────────────────

const STUBS = String.raw`
t() { printf '%s\n' "$*" >> "$TRACE"; }
log() { t "LOG $*"; }
logerr() { t "LOGERR $*"; }
node() {
  case "$1" in
    */factory-project.mjs)
      case "$2" in
        query-status-items) t "NODE query-status-items $4"; printf '%s' "$APPROVED_JSON" ;;
        has-status-option) t "NODE has-status-option $4"; printf '%s' "$HAS_OPTION_OUT"; return "$HAS_OPTION_RC" ;;
        *) t "NODE factory-project $2" ;;
      esac ;;
    */state-cli.mjs) t "NODE state-cli $2 $3 $4" ;;
    */release-train.mjs)
      t "NODE release-train $2 $(tr '\n' ' ')"
      printf '%s' "$CARD_SCOPE_OUT"; return "$CARD_SCOPE_RC" ;;
    */dispatch-release.mjs)
      t "NODE dispatch-release $2"
      case "$2" in
        derive-platforms) cat >/dev/null; echo '{"web":true,"mobile":true,"desktop":false}' ;;
        dispatch) echo '{"dispatched":[{"id":"mobile","pid":4242}]}' ;;
      esac ;;
    *) t "NODE other $*" ;;
  esac
}
gh() {
  local body="" prev="" a
  case "$1 $2" in
    "pr view")
      if [[ "$*" == *"--jq"* ]]; then t "GH pr view recheck"; echo MERGED; return 0; fi
      t "GH pr view $3"; printf '%s' "$PR_VIEW" ;;
    "pr diff") t "GH pr diff $3"; printf '%s\n' $STUB_DIFF ;;
    "issue comment")
      for a in "$@"; do
        if [[ "$prev" == "--body" ]]; then body="$a"; fi
        prev="$a"
      done
      t "COMMENT $3 $(printf '%s' "$body" | tr '\n' ' ')" ;;
    "api --method")
      t "GH api $3 $4"
      if [[ "$3" == PUT && "$4" == */merge ]]; then echo "{\"merged\":true,\"sha\":\"$STUB_MERGE_SHA\"}"; fi ;;
    *) t "GH $*" ;;
  esac
}
git() { t "GIT $*"; }
# A fixed clock for the "completed in Ns" line; any other date call is real.
date() { if [[ "$1" == "+%s" ]]; then echo 1000; else command date "$@"; fi; }
find_prior_pr() { t "FIND_PR $1"; printf '%s' "$PRIOR_PR"; }
transition_status() { t "MOVE $2 $3"; }
release_slot_and_worktree() { t "TEARDOWN $1 $2"; }
ensure_beta_build_root() { t "ENSURE_ROOT $*"; echo /roots/desktop; }
claim_beta_build_root() { t "CLAIM_ROOT $*"; }
release_beta_build_root() { t "RELEASE_ROOT $*"; }
cr_cli_housekeeping() { t "CR_HOUSEKEEPING"; }
fetch_required_contexts() { REQUIRED_CONTEXTS_JSON='["ci"]'; }
implement_lane_held_issues() { IMPLEMENT_LIVE_KNOWN=1; }
implement_lane_holds() { return 1; }
issue_has_marker() { return 1; }
migration_approval_vouch() { MIGRATION_APPROVAL_LABELS="$4"; }
parity_violation() { echo ""; }
pr_behind_main() { echo 0; }
pr_failing_required() { echo 0; }
ci_required_green() { return 0; }
fetch_review_threads() { echo '[]'; }
hosted_config_gate() { t "HOSTED_CONFIG_GATE $1 $2 $3"; return 0; }
migration_renumber_gate() { t "RENUMBER_GATE"; MIGRATION_RENUMBER_RESULT=clean; return 0; }
migration_renumber_error_hold() { return 1; }
conflict_handback() { t "CONFLICT_HANDBACK $*"; }
update_pr_branch() { t "UPDATE_BRANCH $*"; return 1; }
classify_failing_required() { echo real; }
recover_cancelled_ci() { t "RECOVER_CI"; }
clear_ci_noop() { :; }
pr_failing_required_summary() { :; }
carry_across_branch_update() { :; }
`;

const card = (n, labels = ["status:approved"]) => ({
  itemId: `ITEM_${n}`,
  issueNumber: n,
  labels,
});

const openView = (over = {}) =>
  JSON.stringify({
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isDraft: false,
    baseRefName: "main",
    statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }],
    labels: [],
    headRefOid: "a".repeat(40),
    ...over,
  });

// Runs the real --release block (and the real train helpers) from `src` with
// the stubs above. Returns the trace, one line per external call.
function runRelease({
  src = script,
  train,
  phase = "C",
  dryRun = 0,
  approved = [card(42)],
  prior = { number: 7, state: "OPEN" },
  prView = openView(),
  hasOption = { out: '{"name":"On Beta","present":true}', rc: 0 },
  trainState,
  diff = "apps/web/src/x.ts apps/mobile/src/y.ts",
  cardScope = { out: '{"appChange":true}', rc: 0 },
} = {}) {
  const dir = tmp("factory-release-train-");
  try {
    const trace = join(dir, "trace");
    writeFileSync(trace, "");
    const trainFile = join(dir, "release-train.json");
    if (trainState !== undefined) writeFileSync(trainFile, JSON.stringify(trainState));
    const helpers = [
      "card_opted_out",
      "migration_violation",
      "release_train_column_check",
      "release_train_open_issue",
      "card_has_app_change",
      "release_train_finish_merged",
      "release_train_after_merge",
      "release_train_infra_merged",
    ]
      .map((n) => fnText(src, n))
      .join("\n");
    const columnGlobal = src.match(/^RELEASE_TRAIN_COLUMN="off"$/m)?.[0] ?? "";
    const trainDefault = src.match(/^FACTORY_TRAIN="\$\{FACTORY_TRAIN:-0\}"$/m)?.[0] ?? "";
    const harness = `set -euo pipefail
MODE_RELEASE=1; PHASE=${phase}; DRY_RUN=${dryRun}
SCRIPT_DIR=/stub; REPO_ROOT=/stub-repo; LOG_DIR=/stub/logs; LOG_FILE=/dev/null
STATE_FILE=/stub/state.json; START_TIME=1000; BETA_DESKTOP_ROOT=/roots/desktop
RELEASE_TRAIN_STATE_FILE="$TRAIN_FILE"
${trainDefault}
${STUBS}
${helpers}
${columnGlobal}
${releaseBlockOf(src)}
echo "fell through"; exit 9`;
    const env = hermeticEnv({
      TRACE: trace,
      TRAIN_FILE: trainFile,
      APPROVED_JSON: JSON.stringify(approved),
      PRIOR_PR: JSON.stringify(prior),
      PR_VIEW: prView,
      HAS_OPTION_OUT: hasOption.out,
      HAS_OPTION_RC: String(hasOption.rc),
      STUB_MERGE_SHA: MERGE_SHA,
      STUB_DIFF: diff,
      CARD_SCOPE_OUT: cardScope.out,
      CARD_SCOPE_RC: String(cardScope.rc),
      ...(train === undefined ? {} : { FACTORY_TRAIN: train }),
    });
    const r = spawnSync("/bin/bash", ["-c", harness], { encoding: "utf8", env });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}${r.stdout}`);
    return readFileSync(trace, "utf8").split("\n").filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const has = (lines, re) => lines.some((l) => re.test(l));
const without = (lines, re) => lines.filter((l) => !re.test(l));

describe("--release with the release train off (unchanged)", () => {
  // The whole post-merge path as it was before the train, pinned call for call.
  const EXPECTED_PHASE_C = [
    "NODE query-status-items Approved",
    "LOG --release (phase=C): 1 Approved item(s)",
    "CR_HOUSEKEEPING",
    'LOG --release: required CI contexts: ["ci"]',
    "FIND_PR 42",
    "GH pr view 7",
    "GH pr diff 7",
    "LOG Issue #42: PR #7 green + mergeable → squash-merging",
    `HOSTED_CONFIG_GATE 42 7 ${"a".repeat(40)}`,
    "GH api PUT repos/JakubAnderwald/drafto/pulls/7/merge",
    `LOG Issue #42: PR #7 squash-merged (${MERGE_SHA.slice(0, 12)})`,
    "MOVE 42 Released",
    "NODE state-cli factory:set-issue-field 42 lastReleaseAt",
    "TEARDOWN 42 MERGED",
    "GH api DELETE repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-42",
  ];

  it("merges to Released with the old comment, whatever FACTORY_TRAIN is but 1", () => {
    for (const train of [undefined, "0", "", "true", "yes"]) {
      const lines = runRelease({ train });
      const label = `FACTORY_TRAIN=${JSON.stringify(train)}`;
      assert.deepEqual(lines.slice(0, EXPECTED_PHASE_C.length), EXPECTED_PHASE_C, label);
      const rest = lines.slice(EXPECTED_PHASE_C.length);
      assert.equal(rest.length, 2, `${label}: ${rest.join("\n")}`);
      assert.match(rest[0], /^COMMENT 42 🏭 \*\*Merged \+ released\.\*\*/, label);
      assert.match(rest[0], /Vercel is deploying the web app to production now\./, label);
      assert.match(rest[0], /Mobile\/desktop beta builds are not dispatched at this phase\./);
      assert.match(rest[0], /<!-- drafto-factory-released -->/);
      assert.equal(rest[1], "LOG === factory-agent --release completed in 0s ===");
      assert.ok(!has(lines, /has-status-option|On Beta/), `${label} looked at the train`);
    }
  });

  it("still dispatches the Phase D betas", () => {
    const lines = runRelease({ train: "0", phase: "D" });
    const at = (re) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/^MOVE 42 Released$/) !== -1);
    assert.ok(at(/^NODE dispatch-release derive-platforms$/) > at(/^TEARDOWN 42 MERGED$/));
    assert.ok(at(/^NODE dispatch-release dispatch$/) !== -1);
    assert.ok(has(lines, /^COMMENT 42 🏭 \*\*Beta builds dispatching\.\*\*/));
    const released = lines.find((l) => l.startsWith("COMMENT 42 🏭 **Merged + released.**"));
    assert.match(released, /Dispatched beta builds for: mobile/);
  });

  it("finishes an already-merged PR in Released, as before", () => {
    const lines = runRelease({ train: "0", prior: { number: 7, state: "MERGED" } });
    assert.ok(has(lines, /already merged; finishing Released transition/));
    assert.ok(has(lines, /^MOVE 42 Released$/));
    assert.ok(!has(lines, /pulls\/7\/merge/));
  });

  it("finishes a PR merged out of band in Released, as before", () => {
    const lines = runRelease({ train: "0", prView: openView({ state: "MERGED" }) });
    assert.ok(has(lines, /merged out-of-band; finishing Released transition/));
    assert.ok(has(lines, /^MOVE 42 Released$/));
  });
});

describe("--release with the release train on", () => {
  it("sends a merged card to On Beta, with no betas and no word of Vercel", () => {
    const lines = runRelease({
      train: "1",
      phase: "D",
      trainState: { enabled: true, train: { issue: 950, state: "collecting", approval: null } },
    });
    const merged = lines.findIndex((l) => /pulls\/7\/merge/.test(l));
    assert.ok(merged !== -1, "it merged");
    const columnCheck = lines.findIndex((l) => l === "NODE has-status-option On Beta");
    assert.ok(columnCheck !== -1, "it looked up the On Beta column");
    assert.ok(columnCheck < merged, "the column is checked before anything merges");
    assert.deepEqual(lines.slice(merged + 2), [
      "MOVE 42 On Beta",
      "NODE state-cli factory:set-issue-field 42 lastReleaseAt",
      "TEARDOWN 42 MERGED",
      "GH api DELETE repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-42",
      "LOG Issue #42: on beta; it ships with the release train (#950)",
      lines.at(-2),
      "LOG === factory-agent --release completed in 0s ===",
    ]);
    const comment = lines.at(-2);
    assert.match(comment, /^COMMENT 42 🏭 \*\*Merged — on beta\.\*\*/);
    assert.match(
      comment,
      new RegExp(`PR #7 is squash-merged into \`main\` \\(\`${MERGE_SHA.slice(0, 12)}\`\\)`),
    );
    assert.match(comment, /It ships to production with the release train \(#950\)/);
    assert.match(comment, /you'll get a "Now live" note per platform/);
    assert.match(comment, /<!-- drafto-factory-released -->/);
    assert.doesNotMatch(comment, /Vercel|deploying/);
    assert.ok(!has(lines, /dispatch-release|ENSURE_ROOT|CLAIM_ROOT|Released|Beta builds/));
  });

  it("says 'the next release train' when none is open, or the open one is shipping", () => {
    for (const trainState of [
      undefined,
      { enabled: true, train: null },
      { enabled: true, train: { issue: 950, state: "releasing", approval: { at: "x" } } },
    ]) {
      const lines = runRelease({ train: "1", trainState });
      const comment = lines.find((l) => l.startsWith("COMMENT 42"));
      assert.match(comment, /It ships to production with the next release train:/);
      assert.doesNotMatch(comment, /#950/);
    }
  });

  it("finishes an already-merged or out-of-band-merged PR in On Beta", () => {
    for (const opts of [
      { prior: { number: 7, state: "MERGED" }, prView: openView({ state: "MERGED" }) },
      { prView: openView({ state: "MERGED" }) },
    ]) {
      const lines = runRelease({ train: "1", ...opts });
      assert.ok(has(lines, /finishing the On Beta transition \(release train\)/));
      assert.ok(has(lines, /^MOVE 42 On Beta$/));
      assert.ok(has(lines, /^TEARDOWN 42 MERGED$/));
      assert.ok(!has(lines, /Released|pulls\/7\/merge|^COMMENT/));
    }
  });

  // ADR-0116: a PR that changes no app has nothing for a train to ship.
  const NO_APP = { out: '{"platforms":{},"appChange":false}', rc: 0 };

  it("sends a PR with no app changes straight to Released, past the train", () => {
    const lines = runRelease({
      train: "1",
      phase: "D",
      diff: "scripts/factory-agent.sh docs/x.md",
      cardScope: NO_APP,
      trainState: { enabled: true, train: { issue: 950, state: "collecting", approval: null } },
    });
    const scope = lines.findIndex((l) => l.startsWith("NODE release-train card-scope"));
    const merged = lines.findIndex((l) => /pulls\/7\/merge/.test(l));
    assert.ok(scope !== -1 && scope < merged, "classified before the merge");
    assert.equal(lines[scope], "NODE release-train card-scope scripts/factory-agent.sh docs/x.md ");
    assert.deepEqual(lines.slice(merged + 2), [
      "MOVE 42 Released",
      "NODE state-cli factory:set-issue-field 42 lastReleaseAt",
      "TEARDOWN 42 MERGED",
      "GH api DELETE repos/JakubAnderwald/drafto/git/refs/heads/factory/issue-42",
      "LOG Issue #42: no app changes; Released without the release train",
      lines.at(-2),
      "LOG === factory-agent --release completed in 0s ===",
    ]);
    const comment = lines.at(-2);
    assert.match(comment, /^COMMENT 42 🏭 \*\*Merged \+ released\.\*\*/);
    assert.match(comment, /It changes no app code, so it skips the release train/);
    assert.match(comment, /<!-- drafto-factory-released -->/);
    assert.doesNotMatch(comment, /Vercel|#950|Now live/);
    assert.ok(!has(lines, /^MOVE 42 On Beta|dispatch-release|ENSURE_ROOT|Beta builds/));
  });

  it("takes the On Beta path when the classifier fails, says app change, or gets no files", () => {
    for (const opts of [
      { cardScope: { out: "", rc: 1 } },
      { cardScope: { out: "not json", rc: 0 } },
      { cardScope: { out: '{"appChange":true}', rc: 0 } },
      { diff: "", cardScope: NO_APP },
    ]) {
      const lines = runRelease({ train: "1", ...opts });
      const label = JSON.stringify(opts);
      assert.ok(has(lines, /^MOVE 42 On Beta$/), label);
      assert.ok(!has(lines, /^MOVE 42 Released$/), label);
      if (opts.diff === "") assert.ok(!has(lines, /card-scope/), "no files: no classifier call");
    }
  });

  it("finishes an already-merged or out-of-band-merged PR with no app changes in Released", () => {
    for (const opts of [
      { prior: { number: 7, state: "MERGED" }, prView: openView({ state: "MERGED" }) },
      { prView: openView({ state: "MERGED" }) },
    ]) {
      const lines = runRelease({ train: "1", diff: "scripts/x.sh", cardScope: NO_APP, ...opts });
      assert.ok(has(lines, /PR already merged, with no app changes; finishing in Released/));
      assert.ok(has(lines, /^GH pr diff 7$/));
      assert.ok(has(lines, /^MOVE 42 Released$/));
      assert.ok(has(lines, /^TEARDOWN 42 MERGED$/));
      assert.ok(!has(lines, /^MOVE 42 On Beta|pulls\/7\/merge|^COMMENT/));
    }
  });

  it("never classifies with the train off", () => {
    for (const prView of [openView(), openView({ state: "MERGED" })]) {
      const lines = runRelease({ train: "0", cardScope: NO_APP, prView });
      assert.ok(!has(lines, /card-scope/));
      assert.ok(has(lines, /^MOVE 42 Released$/));
    }
  });

  it("leaves a PR merged into a branch other than main in Approved", () => {
    const prView = openView({ state: "MERGED", baseRefName: "release/x" });
    for (const opts of [{ prior: { number: 7, state: "MERGED" }, prView }, { prView }]) {
      const lines = runRelease({ train: "1", ...opts });
      assert.ok(
        has(lines, /PR #7 was merged into 'release\/x', not main; leaving it in Approved/),
        JSON.stringify(opts.prior ?? null),
      );
      assert.ok(!has(lines, /^MOVE 42|^TEARDOWN|pulls\/7\/merge|^COMMENT/));
    }
  });

  it("moves and comments nothing in a dry run", () => {
    const lines = runRelease({
      train: "1",
      dryRun: 1,
      prior: { number: 7, state: "MERGED" },
      prView: openView({ state: "MERGED" }),
    });
    assert.ok(has(lines, /finishing the On Beta transition/));
    assert.ok(!has(lines, /^(MOVE|TEARDOWN|COMMENT)|state-cli/));
    const fresh = runRelease({ train: "1", dryRun: 1 });
    assert.ok(has(fresh, /DRY-RUN: would squash-merge PR #7/));
    assert.ok(!has(fresh, /pulls\/7\/merge|^MOVE|^COMMENT/));
  });

  it("merges nothing when the board has no On Beta column", () => {
    const lines = runRelease({
      train: "1",
      hasOption: { out: '{"name":"On Beta","present":false}', rc: 1 },
    });
    assert.ok(has(lines, /board has no On Beta column; merging nothing until it exists/));
    assert.ok(has(lines, /release train on, On Beta column missing; skipping --release this tick/));
    assert.ok(!has(lines, /^FIND_PR|merge|^MOVE|^COMMENT/));
  });

  it("merges nothing when the column lookup fails", () => {
    const lines = runRelease({ train: "1", hasOption: { out: "", rc: 1 } });
    assert.ok(has(lines, /release train on, On Beta column unknown; skipping --release this tick/));
    assert.ok(!has(lines, /^FIND_PR|merge|^MOVE|^COMMENT/));
  });

  it("asks the board nothing when no card is in Approved", () => {
    const lines = runRelease({ train: "1", approved: [] });
    assert.ok(!has(lines, /has-status-option/));
    assert.ok(has(lines, /0 Approved item\(s\)/));
  });
});

describe("--release never treats a Release issue as a card", () => {
  for (const train of [undefined, "0", "1"]) {
    it(`skips it in Approved (FACTORY_TRAIN=${train ?? "unset"}) and still merges the cards`, () => {
      const lines = runRelease({
        train,
        approved: [card(950, ["release-train", "status:approved"]), card(42)],
      });
      assert.ok(
        has(lines, /^LOG Issue #950: skipping \(release-train label set — a Release issue/),
      );
      assert.ok(!has(lines, /FIND_PR 950|issue-950|MOVE 950|COMMENT 950/));
      assert.ok(has(lines, /^FIND_PR 42$/));
      assert.ok(has(lines, /pulls\/7\/merge/));
      // Only one merge: the card's.
      assert.equal(lines.filter((l) => /\/merge$/.test(l)).length, 1);
    });
  }

  it("does nothing at all with a board of only Release issues", () => {
    const lines = runRelease({ train: "1", approved: [card(950, ["release-train"])] });
    assert.deepEqual(
      without(lines, /^(LOG|NODE|CR_HOUSEKEEPING)/),
      [],
      "no GitHub write, no merge, no move",
    );
  });
});

// ── the loop wrapper ───────────────────────────────────────────────────────

// A copy of the real loop in a scratch scripts/ dir, with stub modes, a stub
// release-train CLI and runner, and its own lock dir (never the live
// factory's /tmp lock).
function runLoop({ train, cli = true, runner = true, stateFile = false, cliRc = 0, runnerRc = 0 }) {
  const root = tmp("factory-loop-");
  try {
    const scripts = join(root, "scripts");
    mkdirSync(join(scripts, "lib"), { recursive: true });
    mkdirSync(join(root, "logs"));
    const trace = join(root, "trace");
    writeFileSync(trace, "");
    const loopText = readFileSync(loopPath, "utf8");
    const lockLine = 'LOCK_DIR="/tmp/drafto-factory-agent.lock"';
    assert.ok(loopText.includes(lockLine), "the loop's lock line moved");
    writeFileSync(
      join(scripts, "factory-agent-loop.sh"),
      loopText.replace(lockLine, `LOCK_DIR="${join(root, "lock")}"`),
    );
    writeFileSync(
      join(scripts, "factory-agent.sh"),
      `#!/bin/bash\necho "AGENT $1 FACTORY_TRAIN=\${FACTORY_TRAIN-unset}" >> "${trace}"\n`,
    );
    if (cli) {
      writeFileSync(
        join(scripts, "lib", "release-train.mjs"),
        `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(trace)}, "CLI " + process.argv.slice(2).join(" ") + "\\n");
process.stdout.write('{"enabled":true}\\n');
process.exit(${cliRc});
`,
      );
    }
    if (runner) {
      writeFileSync(
        join(scripts, "release-train.sh"),
        `#!/bin/bash\necho "RUNNER FACTORY_TRAIN=\${FACTORY_TRAIN-unset}" >> "${trace}"\nexit ${runnerRc}\n`,
      );
    }
    if (stateFile) writeFileSync(join(root, "logs", "release-train.json"), '{"enabled":true}');
    const home = join(root, "home");
    mkdirSync(home);
    const r = spawnSync("/bin/bash", [join(scripts, "factory-agent-loop.sh")], {
      encoding: "utf8",
      env: hermeticEnv({
        HOME: home,
        FACTORY_AUTOPULL: "0",
        FACTORY_HEALTHCHECK: "0",
        FACTORY_PHASE: "C",
        ...(train === undefined ? {} : { FACTORY_TRAIN: train }),
      }),
    });
    return {
      status: r.status,
      stderr: r.stderr,
      stdout: r.stdout,
      lines: readFileSync(trace, "utf8").split("\n").filter(Boolean),
      lockLeft: existsSync(join(root, "lock")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("factory-agent-loop.sh and the release train", () => {
  const MODES = ["--release", "--watch", "--browser", "--implement", "--plan"];
  const modeLines = (train) => MODES.map((m) => `AGENT ${m} FACTORY_TRAIN=${train}`);

  it("passes bash -n", () => {
    const r = spawnSync("bash", ["-n", loopPath], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("with the train off and never used, runs exactly the five modes", () => {
    for (const train of [undefined, "0", "true"]) {
      const r = runLoop({ train });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.lines, modeLines(train ?? "unset"), String(train));
      assert.equal(r.stderr, "");
      assert.equal(r.lockLeft, false);
    }
  });

  it("with the train off, mirrors enabled=0 only once the train's state file exists", () => {
    const r = runLoop({ train: "0", stateFile: true });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      "AGENT --release FACTORY_TRAIN=0",
      "CLI set-enabled --value 0",
      ...modeLines("0").slice(1),
    ]);
  });

  it("with the train on, runs set-enabled then the runner right after --release", () => {
    const r = runLoop({ train: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      "AGENT --release FACTORY_TRAIN=1",
      "CLI set-enabled --value 1",
      "RUNNER FACTORY_TRAIN=1",
      ...modeLines("1").slice(1),
    ]);
    assert.equal(r.stdout.includes('"enabled"'), false, "set-enabled's JSON stays out of the log");
  });

  it("skips either step whose file is missing, without failing the tick", () => {
    const noCli = runLoop({ train: "1", cli: false });
    assert.equal(noCli.status, 0, noCli.stderr);
    assert.deepEqual(noCli.lines, [
      "AGENT --release FACTORY_TRAIN=1",
      "RUNNER FACTORY_TRAIN=1",
      ...modeLines("1").slice(1),
    ]);
    const neither = runLoop({ train: "1", cli: false, runner: false });
    assert.equal(neither.status, 0, neither.stderr);
    assert.deepEqual(neither.lines, modeLines("1"));
  });

  it("skips the runner when set-enabled fails, so it can't stage drafto.eu unrecorded", () => {
    // The support pipeline reads `enabled` to tell whether a merged web fix is
    // live; a runner started past a failed write could stage the web while the
    // file still says the train is off.
    const r = runLoop({ train: "1", cliRc: 1 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      "AGENT --release FACTORY_TRAIN=1",
      "CLI set-enabled --value 1",
      ...modeLines("1").slice(1),
    ]);
    assert.match(
      r.stderr,
      /release-train: set-enabled --value 1 failed; skipping the release train this tick/,
    );
    assert.equal(r.lockLeft, false);
  });

  it("with the train off, a failed set-enabled changes nothing else", () => {
    const r = runLoop({ train: "0", stateFile: true, cliRc: 1 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      "AGENT --release FACTORY_TRAIN=0",
      "CLI set-enabled --value 0",
      ...modeLines("0").slice(1),
    ]);
    assert.match(
      r.stderr,
      /set-enabled --value 0 failed; the support pipeline reads the previous value/,
    );
  });

  it("goes on with the other modes when the runner fails", () => {
    const r = runLoop({ train: "1", runnerRc: 7 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines, [
      "AGENT --release FACTORY_TRAIN=1",
      "CLI set-enabled --value 1",
      "RUNNER FACTORY_TRAIN=1",
      ...modeLines("1").slice(1),
    ]);
    assert.equal(r.lockLeft, false);
  });
});

// ── board + labels ─────────────────────────────────────────────────────────

describe("the train's columns and labels", () => {
  const board = readFileSync(resolve(HERE, "..", "setup-factory-board.sh"), "utf8");
  const labels = readFileSync(resolve(HERE, "..", "setup-factory-labels.sh"), "utf8");

  it("adds On Beta and Releasing between Approved and Released", () => {
    assert.match(board, /"Approved"\n\s+"On Beta"\n\s+"Releasing"\n\s+"Released"/);
    assert.match(board, /"On Beta":\s+"PINK"/);
    assert.match(board, /"Releasing":\s+"ORANGE"/);
    assert.match(board, /"On Beta": "Merged; waiting for the release train/);
  });

  it("creates the train's labels", () => {
    for (const name of ["status:on-beta", "status:releasing", "release-train", "prod-migrated"]) {
      assert.match(labels, new RegExp(`"${name}\\|[0-9A-F]{6}\\|[^"]+"`), name);
    }
  });

  it("maps the new columns to their labels in factory-agent.sh", () => {
    const fn = fnText(script, "status_label_for");
    const r = spawnSync(
      "bash",
      ["-c", `${fn}\nstatus_label_for "On Beta"; status_label_for Releasing`],
      { encoding: "utf8" },
    );
    assert.equal(r.stdout, "status:on-beta\nstatus:releasing\n");
    assert.match(
      script,
      /^ALL_STATUS_LABELS="[^"]*status:approved,status:on-beta,status:releasing,status:released,/m,
    );
  });
});
