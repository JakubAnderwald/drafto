import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The production release train in the support pipeline. With the train on, a merged
// web fix is staged on Vercel and reaches drafto.eu only when the train ships,
// so --state-sync must not tell the customer "live on drafto.eu now". The flag
// travels as `webShipsOnMerge` on the github_state_change bundle:
// github-sync.mjs state-change-info computes it from logs/release-train.json,
// support-agent.sh adds it to build-bundle's output, and the prompt's decision
// table keys the closed/completed wording off it. `liveNoticeFollows` travels
// the same way and says whether the train's "Now live" comment will follow, so
// the prompt promises a later email for a web fix only when it does. No test runs the whole script
// (it needs Zoho OAuth, gh and claude); the jq step is run for real.

const HERE = dirname(fileURLToPath(import.meta.url));
const scriptsDir = resolve(HERE, "..");
const agentPath = resolve(scriptsDir, "support-agent.sh");
const script = readFileSync(agentPath, "utf8");
const prompt = readFileSync(resolve(scriptsDir, "support-agent-prompt.md"), "utf8");
const BUILD_BUNDLE = resolve(scriptsDir, "lib", "build-bundle.mjs");

function section(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start !== -1, `start marker not found: ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end !== -1, `end marker not found: ${endMarker}`);
  return text.slice(start, end);
}

const stateSync = section(script, 'if [[ "$STATE_SYNC" -eq 1 ]]; then', "# ── Cheap pre-check");

// The jq program support-agent.sh runs over build-bundle's output.
const MERGE_RE =
  /BUNDLE=\$\(echo "\$BUNDLE" \| jq --argjson info "\$INFO" \\\n\s+'([^']+)' 2>>"\$LOG_FILE"\)/;

function mergeFilter() {
  const m = stateSync.match(MERGE_RE);
  assert.ok(m, "webShipsOnMerge jq merge not found in --state-sync");
  return m[1];
}

function runJq(bundle, info) {
  const r = spawnSync("jq", ["--argjson", "info", JSON.stringify(info), mergeFilter()], {
    input: JSON.stringify(bundle),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function buildBundle(input) {
  const r = spawnSync("node", [BUILD_BUNDLE], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const BUILD_INPUT = {
  kind: "github_state_change",
  issue: { number: 42, title: "Export fails" },
  oldState: { state: "open", state_reason: null },
  newState: { state: "closed", state_reason: "completed" },
  lastComment: null,
  platforms: ["web"],
  zohoRoute: { threadId: "T1", messageId: null, subject: "Re: export", to: null },
};

describe("support-agent.sh --state-sync: webShipsOnMerge", () => {
  it("passes bash -n", () => {
    const r = spawnSync("bash", ["-n", agentPath], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("adds the flag after build-bundle and before the bundle reaches claude", () => {
    const build = stateSync.indexOf('node "$SCRIPT_DIR/lib/build-bundle.mjs"');
    const merge = stateSync.search(MERGE_RE);
    const claude = stateSync.indexOf("CLAUDE_INPUT=$(printf");
    assert.ok(build !== -1 && merge !== -1 && claude !== -1);
    assert.ok(build < merge, "merge runs on build-bundle's output");
    assert.ok(merge < claude, "claude sees the merged bundle");
  });

  it("takes the flag from state-change-info's output ($INFO)", () => {
    const info = stateSync.indexOf('node "$SCRIPT_DIR/lib/github-sync.mjs" state-change-info');
    assert.ok(info !== -1 && info < stateSync.search(MERGE_RE));
  });

  it("skips the issue (no claude call) when the merge fails, so the next tick retries", () => {
    assert.match(
      stateSync,
      /2>>"\$LOG_FILE"\); then\n\s+log "ERROR: adding webShipsOnMerge to the github_state_change bundle failed for issue #\$ISSUE_NUMBER"\n\s+continue\n\s+fi/,
    );
  });

  it("train off: the bundle says web ships on merge", () => {
    const out = runJq(buildBundle(BUILD_INPUT), { platforms: ["web"], webShipsOnMerge: true });
    assert.equal(out.webShipsOnMerge, true);
  });

  it("train on: the bundle says web does not ship on merge", () => {
    const out = runJq(buildBundle(BUILD_INPUT), { platforms: ["web"], webShipsOnMerge: false });
    assert.equal(out.webShipsOnMerge, false);
  });

  it("keeps every field build-bundle produced", () => {
    const built = buildBundle(BUILD_INPUT);
    const out = runJq(built, { webShipsOnMerge: true });
    const { webShipsOnMerge, liveNoticeFollows, ...rest } = out;
    assert.equal(webShipsOnMerge, true);
    assert.equal(liveNoticeFollows, false);
    assert.deepEqual(rest, built);
    assert.equal(out.kind, "github_state_change");
    assert.deepEqual(out.platforms, ["web"]);
    assert.equal(out.zoho_route.thread_id, "T1");
  });

  it("anything but a literal true counts as false (the safe wording)", () => {
    const built = buildBundle(BUILD_INPUT);
    for (const info of [
      {},
      { webShipsOnMerge: null },
      { webShipsOnMerge: "true" },
      { webShipsOnMerge: 1 },
    ]) {
      assert.equal(runJq(built, info).webShipsOnMerge, false, JSON.stringify(info));
    }
  });

  it("passes liveNoticeFollows through next to webShipsOnMerge", () => {
    const built = buildBundle(BUILD_INPUT);
    const out = runJq(built, { webShipsOnMerge: false, liveNoticeFollows: true });
    assert.equal(out.liveNoticeFollows, true);
    assert.equal(out.webShipsOnMerge, false);
    const { webShipsOnMerge, liveNoticeFollows, ...rest } = out;
    assert.deepEqual(rest, built);
    assert.equal(
      runJq(built, { webShipsOnMerge: false, liveNoticeFollows: false }).liveNoticeFollows,
      false,
    );
  });

  it("liveNoticeFollows: anything but a literal true counts as false (no promised email)", () => {
    const built = buildBundle(BUILD_INPUT);
    for (const info of [
      {},
      { liveNoticeFollows: null },
      { liveNoticeFollows: "true" },
      { liveNoticeFollows: 1 },
    ]) {
      assert.equal(runJq(built, info).liveNoticeFollows, false, JSON.stringify(info));
    }
  });

  it("build-bundle alone drops the flag, which is why the script adds it afterwards", () => {
    const built = buildBundle({ ...BUILD_INPUT, webShipsOnMerge: false });
    assert.equal(Object.hasOwn(built, "webShipsOnMerge"), false);
  });

  it("stays bash 3.2-compatible", () => {
    assert.doesNotMatch(script, /\$\{[A-Za-z_][A-Za-z0-9_]*,,\}/);
    assert.doesNotMatch(script, /\$\{[A-Za-z_][A-Za-z0-9_]*\^\^\}/);
    assert.doesNotMatch(script, /\bdeclare -A\b/);
    assert.doesNotMatch(script, /\b(?:mapfile|readarray)\b/);
  });
});

describe("support-agent-prompt.md: release-train wording (grounding)", () => {
  const stateFlow = section(
    prompt,
    "## Decision flow — `github_state_change`",
    "## Admin notification",
  );
  const rows = stateFlow.split("\n").filter((l) => l.startsWith("| `closed` / `completed`"));

  it("documents webShipsOnMerge on the github_state_change bundle", () => {
    const shape = section(prompt, '// kind: "github_state_change"', "```\n");
    assert.match(shape, /"webShipsOnMerge": true \| false,/);
    assert.match(prompt, /Treat a missing `webShipsOnMerge` as `false`\./);
    assert.match(shape, /"liveNoticeFollows": true \| false,/);
    assert.match(prompt, /Treat a missing `liveNoticeFollows` as `false`\./);
  });

  it("says live on drafto.eu only when web ships on merge", () => {
    const live = rows.filter((l) => l.includes("live on drafto.eu now"));
    assert.equal(live.length, 1, "exactly one live-on-drafto.eu row");
    assert.match(live[0], /`webShipsOnMerge` is `true` and `platforms` includes `web`/);
  });

  it("a web fix with no live notice to follow gets no timing and no promised email", () => {
    const plain = rows.filter((l) => /\|\s*`We've fixed this\.`/.test(l));
    assert.equal(plain.length, 1, "exactly one plain 'We've fixed this.' row");
    assert.match(plain[0], /`platforms` includes `web`/);
    assert.match(plain[0], /`webShipsOnMerge` is not `true`/);
    assert.match(plain[0], /`liveNoticeFollows` is not `true`/);
    assert.doesNotMatch(plain[0], /next release|we'll email you/);
  });

  it("every other closed/completed issue, train on included, gets the next-release wording", () => {
    const later = rows.filter((l) =>
      l.includes(
        "We've fixed this. It'll go out with our next release; we'll email you when it's live.",
      ),
    );
    assert.equal(later.length, 1);
    assert.match(later[0], /`webShipsOnMerge: false`/);
    // The email promise covers a web fix only when the train's notice follows.
    assert.match(later[0], /`liveNoticeFollows: true`/);
    assert.equal(rows.length, 3, "only the three closed/completed rows");
  });

  it("points at the train's Now live comment as the follow-up the customer gets", () => {
    assert.match(
      stateFlow,
      /With `webShipsOnMerge: false`, never say the fix is live on drafto\.eu/,
    );
    assert.match(stateFlow, /"Now live" comment/);
    assert.match(
      stateFlow,
      /A "Now live" comment follows only when\s+`liveNoticeFollows` is `true`/,
    );
    assert.match(stateFlow, /`--comment-sync`\s+forwards it to the customer/);
  });

  it("the forward really works: comment-sync forwards bot comments that carry the progress marker", async () => {
    const lib = await import("../lib/github-sync.mjs");
    const kept = lib.filterNewComments(
      [
        {
          user: { login: "JakubAnderwald" },
          body: `Now live on drafto.eu. ${lib.PROGRESS_MARKER} <!-- now-live:web:abc -->`,
          created_at: "2026-11-28T10:00:00Z",
        },
      ],
      "2026-11-28T09:00:00Z",
      "JakubAnderwald",
    );
    assert.equal(kept.length, 1);
  });
});
