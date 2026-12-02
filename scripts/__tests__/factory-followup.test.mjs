import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSpec } from "../lib/factory-bundle.mjs";
import {
  FOLLOWUP_BEGIN,
  FOLLOWUP_DAILY_CAP,
  FOLLOWUP_END,
  FOLLOWUP_LABEL,
  FOLLOWUP_NOTE_PREFIX,
  PENDING_MAX_AGE_MS,
  composeFollowupBody,
  countRecentFollowups,
  extractFollowupBlock,
  REJECT_REASONS,
  fileFollowups,
  findIssueByMarker,
  noteRejected,
  isOperatorComment,
  followupKey,
  followupMarker,
  parseFollowupOutput,
  retryPending,
  secretsFromFlags,
  stripFollowupBlocks,
} from "../lib/factory-followup.mjs";
import { parseRunnerOutput } from "../lib/browser-report.mjs";
import { parseShellOutput } from "../lib/verify-report.mjs";
import { saveFollowupProposal } from "../lib/device-scenario.mjs";

// Follow-up issues (ADR-0114): a factory stage proposes a new issue in a
// BEGIN/END DRAFTO FOLLOWUP block and this module files it. gh and the board
// are injected fakes throughout: these functions file public issues.

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(scriptsDir, "lib", "factory-followup.mjs");

function specBody({ what = "Harden the device lane, found on #488.", none = true } = {}) {
  return [
    "### What",
    "",
    what,
    "",
    "### Acceptance criteria",
    "",
    "- It works.",
    "",
    "### Affected platforms",
    "",
    `- [${none ? " " : "x"}] web (\`apps/web\`)`,
    "- [ ] iOS / Android (`apps/mobile`)",
    "- [ ] macOS (`apps/desktop`)",
    `- [${none ? "x" : " "}] None — factory internals / docs / CI (no app platform)`,
    "",
    "### Schema changes?",
    "",
    "no",
    "",
    "### UI design (if applicable)",
    "",
    "_No response_",
    "",
    "### Out of scope",
    "",
    "- Everything else.",
  ].join("\n");
}

const proposal = (title, extra = {}) => ({
  title,
  body: specBody(),
  why: "out-of-scope",
  ...extra,
});
const output = (entries, { status = "issue=488 action=noop pr=-" } = {}) =>
  `Did the work.\n\n${FOLLOWUP_BEGIN}\n${JSON.stringify(entries)}\n${FOLLOWUP_END}\n${status}\n`;

const NOW = Date.parse("2026-12-01T12:00:00Z");

function fakeGh({
  recent = [],
  pages = null,
  search = [],
  comments = [],
  createUrls = [],
  fail = {},
} = {}) {
  const calls = [];
  let created = 0;
  const gh = async (args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === "api" && args.includes("search/issues")) {
      if (fail.search) throw new Error("HTTP 403 rate limit");
      return JSON.stringify({ items: search });
    }
    if (a === "api" && b === "--paginate") {
      if (fail.comments) throw new Error("HTTP 502");
      return comments.map((c) => JSON.stringify(c)).join("\n");
    }
    if (a === "api") {
      if (fail.lookup) throw new Error("HTTP 502");
      if (pages) return JSON.stringify(pages[Number(/[?&]page=(\d+)/.exec(b)[1]) - 1] ?? []);
      return JSON.stringify(recent);
    }
    if (a === "issue" && b === "create") {
      if (fail.create) throw new Error("create failed");
      calls.push(["create-body", fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8")]);
      return `${createUrls[created++] ?? "https://github.com/JakubAnderwald/drafto/issues/999"}\n`;
    }
    if (a === "issue" && b === "edit") {
      if (fail.label) throw new Error("no such label");
      return "";
    }
    if (a === "issue" && b === "comment") {
      if (fail.note) throw new Error("HTTP 502");
      const file = args[args.indexOf("--body-file") + 1];
      calls.push(["note-body", fs.readFileSync(file, "utf8")]);
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls };
}

function captureBodies(calls) {
  return calls.filter((c) => c[0] === "issue" && c[1] === "create");
}

describe("parseFollowupOutput", () => {
  it("reads no block as nothing to do", () => {
    assert.deepEqual(parseFollowupOutput("issue=1 action=noop pr=-\n"), {
      ok: true,
      none: true,
      issues: [],
      rejected: [],
    });
  });

  it("accepts up to two proposals from a trusted stage, and rejects the rest", () => {
    const r = parseFollowupOutput(
      output([proposal("fix: one"), proposal("fix: two"), proposal("fix: three")]),
    );
    assert.equal(r.ok, true);
    assert.deepEqual(
      r.issues.map((i) => i.title),
      ["fix: one", "fix: two"],
    );
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0].reason, /at most 2/);
    assert.equal(r.issues[0].spec.infraOnly, true);
    assert.equal(r.issues[0].key, followupKey("fix: one"));
  });

  it("gives an untrusted stage one proposal, out-of-scope only", () => {
    const two = parseFollowupOutput(output([proposal("fix: one"), proposal("fix: two")]), {
      untrusted: true,
    });
    assert.equal(two.issues.length, 1);
    assert.match(two.rejected[0].reason, /at most 1/);
    const asked = parseFollowupOutput(output([proposal("fix: one", { why: "asked:12345" })]), {
      untrusted: true,
    });
    assert.equal(asked.issues.length, 0);
    assert.match(asked.rejected[0].reason, /out-of-scope only/);
  });

  it("checks why, title, the form's headings, the spec gate and repeated titles", () => {
    const r = parseFollowupOutput(
      output([
        proposal("fix: bad why", { why: "because" }),
        proposal("-flag title"),
        proposal("fix: extra heading", { body: `${specBody()}\n\n#### Notes\n\nx` }),
        proposal("fix: no platform", { body: specBody().replace("- [x] None", "- [ ] None") }),
      ]),
    );
    assert.equal(r.issues.length, 0);
    // The cap is 2: the last two are rejected for it before any other check.
    assert.match(r.rejected[0].reason, /"why" must be/);
    assert.match(r.rejected[1].reason, /must start with a letter or a digit/);
    assert.match(r.rejected[2].reason, /at most 2/);
    const gate = parseFollowupOutput(
      output([
        proposal("fix: no platform", { body: specBody().replace("- [x] None", "- [ ] None") }),
        proposal("fix: no platform"),
      ]),
    );
    assert.match(gate.rejected[0].reason, /spec gate \(missing: Affected platforms\)/);
    assert.match(gate.rejected[1].reason, /same title/);
    const heading = parseFollowupOutput(
      output([proposal("fix: extra", { body: `${specBody()}\n\n#### Notes\n\nx` })]),
    );
    assert.match(heading.rejected[0].reason, /heading the issue form lacks/);
  });

  it("rejects markers, HTML comments and anything the secret scan matches", () => {
    const r = parseFollowupOutput(
      output([
        proposal("fix: marker", { body: `${specBody()}\n<!-- drafto-factory-plan -->` }),
        proposal("fix: token", {
          body: specBody({ what: "Use ghp_abcdefghijklmnopqrstuvwxyz0123 from #1." }),
        }),
      ]),
    );
    assert.equal(r.issues.length, 0);
    assert.match(r.rejected[0].reason, /marker/);
    assert.match(r.rejected[1].reason, /secret scan \(github-token\)/);
    const literal = parseFollowupOutput(
      output([
        proposal("fix: pw", { body: specBody({ what: "Sign in with hunter2-secret on #1." }) }),
      ]),
      { secrets: { password: "hunter2-secret" } },
    );
    assert.match(literal.rejected[0].reason, /secret scan \(password\)/);
  });

  it("takes a single object, breaks @mentions, and fails on JSON it can't read", () => {
    const one = parseFollowupOutput(
      `${FOLLOWUP_BEGIN}\n${JSON.stringify(proposal("fix: one", { body: specBody({ what: "Ask @someone on #1." }) }))}\n${FOLLOWUP_END}`,
    );
    assert.equal(one.issues.length, 1);
    assert.ok(one.issues[0].body.includes("@​someone"));
    assert.deepEqual(parseFollowupOutput(`${FOLLOWUP_BEGIN}\n{nope\n${FOLLOWUP_END}`), {
      ok: false,
      reason: "the follow-up block is not valid JSON",
    });
  });
});

describe("blocks in other parsers' output", () => {
  it("extract and strip find only the follow-up block", () => {
    const text = output([proposal("fix: one")]);
    assert.ok(extractFollowupBlock(text).startsWith("[{"));
    const stripped = stripFollowupBlocks(text);
    assert.ok(!stripped.includes(FOLLOWUP_BEGIN) && !stripped.includes("fix: one"));
    assert.ok(stripped.includes("Did the work.") && stripped.includes("issue=488"));
    assert.equal(stripFollowupBlocks(`a\n${FOLLOWUP_BEGIN}\nnever closed`), "a");
  });

  it("the browser and shell report parsers ignore a block before the status line", () => {
    const block = `${FOLLOWUP_BEGIN}\n${JSON.stringify([proposal("fix: one")])}\n${FOLLOWUP_END}`;
    const browser = parseRunnerOutput(
      `<<<REPORT\nAll steps passed.\nREPORT>>>\n${block}\nbrowser=ok verdict=pass\n`,
    );
    assert.equal(browser.status, "ok");
    assert.equal(browser.report.trim(), "All steps passed.");
    const shell = parseShellOutput(
      `<<<REPORT\nChecked it.\nREPORT>>>\n${block}\nshell=ok verdict=pass\n`,
    );
    assert.equal(shell.status, "ok");
    assert.equal(shell.report.trim(), "Checked it.");
  });
});

describe("composeFollowupBody and the marker", () => {
  it("appends Filed from and the marker, and keeps the spec as written", () => {
    const [p] = parseFollowupOutput(output([proposal("fix: one", { why: "asked:777" })])).issues;
    const body = composeFollowupBody(p, { source: 488, stage: "revise" });
    const lines = body.split("\n");
    assert.equal(lines.at(-1), followupMarker(488, p.key));
    assert.match(
      body,
      /### Filed from\n\nFiled by the factory's revision stage on #488, as \[asked there\]\(https:\/\/github\.com\/JakubAnderwald\/drafto\/issues\/488#issuecomment-777\)/,
    );
    assert.equal(parseSpec(body).outOfScope, p.spec.outOfScope);
    const oos = composeFollowupBody({ ...p, why: "out-of-scope" }, { source: 5, stage: "device" });
    assert.match(oos, /device lane stage on #5: work it found outside that card's scope/);
  });

  it("keys on the title, whatever its case and spacing", () => {
    assert.equal(followupKey("Fix:  One "), followupKey("fix: one"));
    assert.notEqual(followupKey("fix: one"), followupKey("fix: two"));
    assert.match(followupKey("x"), /^[0-9a-f]{12}$/);
  });

  it("findIssueByMarker trusts OWNER issues only, closed ones too, never PRs", () => {
    const m = followupMarker(488, "abcdefabcdef");
    const issues = [
      { number: 30, state: "open", author_association: "NONE", body: m },
      { number: 20, state: "open", author_association: "OWNER", body: m, pull_request: {} },
      { number: 12, state: "closed", author_association: "OWNER", body: `x\n${m}\n` },
      { number: 15, state: "open", author_association: "OWNER", body: m },
      { number: 9, state: "open", author_association: "OWNER", body: `inline ${m}` },
    ];
    assert.equal(findIssueByMarker(issues, m), 12);
    assert.equal(findIssueByMarker(issues, m, { includeClosed: false }), 15);
    assert.equal(findIssueByMarker([], m), null);
  });

  it("counts a card's follow-ups from the last day", () => {
    const at = (h) => new Date(NOW - h * 3600_000).toISOString();
    const issues = [
      { number: 1, author_association: "OWNER", body: followupMarker(488, "a"), created_at: at(1) },
      {
        number: 2,
        author_association: "OWNER",
        body: followupMarker(488, "b"),
        created_at: at(30),
      },
      { number: 3, author_association: "OWNER", body: followupMarker(48, "c"), created_at: at(1) },
      { number: 4, author_association: "NONE", body: followupMarker(488, "d"), created_at: at(1) },
    ];
    assert.equal(countRecentFollowups(issues, 488, NOW), 1);
  });
});

describe("fileFollowups", () => {
  const deps = (gh, extra = {}) => ({
    gh,
    ensureItem: async () => ({ itemId: "I", status: null, added: true }),
    nowMs: () => NOW,
    ...extra,
  });

  it("does nothing at all for output with no block", async () => {
    const { gh, calls } = fakeGh();
    const r = await fileFollowups({ issue: 488, stage: "revise", text: "done\n" }, deps(gh));
    assert.equal(r.none, true);
    assert.equal(calls.length, 0);
  });

  it("files, labels, puts it on the board and notes it on the source card", async () => {
    const { gh, calls } = fakeGh({
      createUrls: ["https://github.com/JakubAnderwald/drafto/issues/960"],
    });
    const ensured = [];
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix(factory): harden the lane")]) },
      deps(gh, { ensureItem: async (n) => ensured.push(n) }),
    );
    assert.deepEqual(r.filed, [
      { number: 960, title: "fix(factory): harden the lane", board: true, labelled: true },
    ]);
    assert.deepEqual(ensured, [960]);
    const create = captureBodies(calls)[0];
    assert.deepEqual(create.slice(0, 6), [
      "issue",
      "create",
      "--repo",
      "JakubAnderwald/drafto",
      "--title",
      "fix(factory): harden the lane",
    ]);
    assert.ok(
      calls.some(
        (c) =>
          c.join(" ") ===
          `issue edit 960 --repo JakubAnderwald/drafto --add-label ${FOLLOWUP_LABEL}`,
      ),
    );
    const note = calls.find((c) => c[0] === "note-body")[1];
    assert.match(note, /Filed a follow-up issue\*\* from this card's revision stage/);
    assert.match(note, /- #960: fix\(factory\): harden the lane/);
    assert.match(
      note.trim().split("\n").at(-1),
      new RegExp(`^<!-- ${FOLLOWUP_NOTE_PREFIX}[0-9a-f]{12} -->$`),
    );
    assert.equal(r.noted, true);
  });

  it("never files one twice, and says nothing when every proposal was filed before", async () => {
    const [p] = parseFollowupOutput(output([proposal("fix: one")])).issues;
    const recent = [
      {
        number: 961,
        state: "closed",
        author_association: "OWNER",
        body: composeFollowupBody(p, { source: 488, stage: "revise" }),
        created_at: new Date(NOW).toISOString(),
      },
    ];
    const { gh, calls } = fakeGh({ recent });
    const r = await fileFollowups(
      { issue: 488, stage: "watch", text: output([proposal("Fix:  One")]) },
      deps(gh),
    );
    assert.deepEqual(r.filed, []);
    assert.equal(r.skipped[0].number, 961);
    assert.equal(captureBodies(calls).length, 0);
    assert.ok(!calls.some((c) => c[0] === "issue" && c[1] === "comment"));
  });

  it("stops at the daily cap per source card and says so", async () => {
    const recent = Array.from({ length: FOLLOWUP_DAILY_CAP }, (_, i) => ({
      number: 900 + i,
      author_association: "OWNER",
      body: followupMarker(488, `k${i}`),
      created_at: new Date(NOW - 3600_000).toISOString(),
    }));
    const { gh, calls } = fakeGh({ recent });
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: one")]) },
      deps(gh),
    );
    assert.equal(captureBodies(calls).length, 0);
    assert.equal(r.skipped[0].cap, true);
    const note = calls.find((c) => c[0] === "note-body")[1];
    assert.match(note, /Follow-up issue not filed/);
    assert.match(note, /already had 4 follow-ups filed in the last day/);
  });

  it("notes a rejected proposal, files the good one, and reports board and label trouble", async () => {
    const { gh, calls } = fakeGh({ fail: { label: true } });
    const r = await fileFollowups(
      {
        issue: 488,
        stage: "plan",
        text: output([proposal("fix: good"), proposal("fix: bad", { why: "x" })]),
      },
      deps(gh, {
        ensureItem: async () => {
          throw new Error("graphql down");
        },
      }),
    );
    assert.deepEqual(r.filed, [{ number: 999, title: "fix: good", board: false, labelled: false }]);
    const note = calls.find((c) => c[0] === "note-body")[1];
    assert.match(note, /- #999: fix: good \(not on the board yet: add it by hand\)/);
    assert.match(note, /"fix: bad": follow-up 2's "why" must be/);
  });

  it("throws a lookup error before filing anything when GitHub can't be read", async () => {
    const { gh, calls } = fakeGh({ fail: { lookup: true } });
    await assert.rejects(
      fileFollowups(
        { issue: 488, stage: "revise", text: output([proposal("fix: one")]) },
        deps(gh),
      ),
      /couldn't read recent issues/,
    );
    assert.equal(captureBodies(calls).length, 0);
  });

  it("files nothing when a secret file couldn't be read (fail closed)", async () => {
    const { gh, calls } = fakeGh();
    const r = await fileFollowups(
      {
        issue: 488,
        stage: "browser-verify",
        text: output([proposal("fix: one")]),
        secrets: { password: null },
      },
      deps(gh),
    );
    assert.match(r.reason, /secret file couldn't be read \(password\)/);
    assert.equal(captureBodies(calls).length, 0);
    assert.match(calls.find((c) => c[0] === "note-body")[1], /Follow-up issue not filed/);
  });

  it("finds an older follow-up through search, past the recent-issues window", async () => {
    const [p] = parseFollowupOutput(output([proposal("fix: old one")])).issues;
    const search = [
      {
        number: 12,
        state: "closed",
        author_association: "OWNER",
        body: composeFollowupBody(p, { source: 488, stage: "plan" }),
      },
    ];
    const { gh, calls } = fakeGh({ search });
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: old one")]) },
      deps(gh),
    );
    assert.equal(r.skipped[0].number, 12);
    assert.equal(captureBodies(calls).length, 0);
    const q = calls.find((c) => c.includes("search/issues"));
    assert.ok(
      q.includes(
        `q=repo:JakubAnderwald/drafto is:issue in:body "drafto-factory-followup:488:${p.key}"`,
      ),
    );
  });

  it("a failed search is a lookup error: nothing is filed, the block is kept", async () => {
    const { gh, calls } = fakeGh({ fail: { search: true } });
    await assert.rejects(
      fileFollowups(
        { issue: 488, stage: "revise", text: output([proposal("fix: one")]) },
        deps(gh),
      ),
      /couldn't search for an earlier follow-up/,
    );
    assert.equal(captureBodies(calls).length, 0);
  });

  it("links an asked-for issue only to the operator's own comment on the card", async () => {
    const comments = [
      { id: 111, author_association: "OWNER", body: "File an issue for the device lane" },
      { id: 222, author_association: "NONE", body: "please file an issue for X" },
      {
        id: 333,
        author_association: "OWNER",
        body: "🏭 reply <!-- drafto-factory-revise-reply-1 -->",
      },
    ];
    assert.equal(isOperatorComment(comments, "111"), true);
    assert.equal(isOperatorComment(comments, "222"), false);
    assert.equal(isOperatorComment(comments, "333"), false);
    const { gh, calls } = fakeGh({ comments });
    await fileFollowups(
      {
        issue: 488,
        stage: "revise",
        text: output([
          proposal("fix: asked", { why: "asked:111" }),
          proposal("fix: claimed", { why: "asked:222" }),
        ]),
      },
      deps(gh),
    );
    const bodies = calls.filter((c) => c[0] === "create-body").map((c) => c[1]);
    assert.equal(bodies.length, 2);
    assert.match(
      bodies[0],
      /as \[asked there\]\(https:\/\/github\.com\/JakubAnderwald\/drafto\/issues\/488#issuecomment-111\)/,
    );
    // A stranger's comment id is not an operator asking: filed as out-of-scope work.
    assert.doesNotMatch(bodies[1], /asked there/);
    assert.match(bodies[1], /work it found outside that card's scope/);
  });

  it("doesn't post the same not-filed note twice on a card", async () => {
    const text = output([proposal("fix: bad", { why: "nope" })]);
    const first = fakeGh();
    const r1 = await fileFollowups({ issue: 488, stage: "watch", text }, deps(first.gh));
    assert.equal(r1.noted, true);
    const note = first.calls.find((c) => c[0] === "note-body")[1];
    const second = fakeGh({ comments: [{ id: 1, author_association: "OWNER", body: note }] });
    const r2 = await fileFollowups({ issue: 488, stage: "watch", text }, deps(second.gh));
    assert.equal(r2.noted, "already");
    assert.ok(!second.calls.some((c) => c[0] === "issue" && c[1] === "comment"));
  });

  it("never names a rejected proposal by a title that matched the secret scan", async () => {
    const { gh, calls } = fakeGh();
    await fileFollowups(
      {
        issue: 488,
        stage: "browser-verify",
        text: output([proposal("fix: login fails for pw-555666777")]),
        secrets: { password: "pw-555666777" },
      },
      deps(gh),
    );
    const note = calls.find((c) => c[0] === "note-body")[1];
    assert.ok(!note.includes("pw-555666777"));
    assert.match(note, /- follow-up 1 matched the secret scan \(password\)/);
  });

  it("scans the text as written, so defanging an @ can't hide a password", () => {
    const pw = "xk!@Secret99";
    const r = parseFollowupOutput(
      output([proposal("fix: one", { body: specBody({ what: `Log in with ${pw} on #1.` }) })]),
      { secrets: { password: pw } },
    );
    assert.equal(r.issues.length, 0);
    assert.match(r.rejected[0].reason, /secret scan \(password\)/);
  });

  it("dry-run touches no GitHub and shows what it would file", async () => {
    const { gh, calls } = fakeGh();
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: one")]), dryRun: true },
      deps(gh),
    );
    assert.equal(calls.length, 0);
    assert.equal(r.wouldFile[0].title, "fix: one");
    assert.ok(r.wouldFile[0].body.includes(FOLLOWUP_PREFIX_LINE(488)));
  });

  it("reads the whole last day before enforcing the daily cap", async () => {
    // Four follow-ups of #488 this morning, then 100 newer issues on page 1.
    const iso = (ms) => new Date(ms).toISOString();
    const filler = Array.from({ length: 100 }, (_, i) => ({
      number: 2000 - i,
      author_association: "OWNER",
      body: "x",
      created_at: iso(NOW - 1000 - i),
    }));
    const ours = Array.from({ length: 4 }, (_, i) => ({
      number: 900 + i,
      author_association: "OWNER",
      body: `x\n<!-- drafto-factory-followup:488:00000000000${i} -->`,
      created_at: iso(NOW - 3600_000),
    }));
    const { gh, calls } = fakeGh({ pages: [filler, ours] });
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: fifth")]) },
      deps(gh),
    );
    assert.equal(captureBodies(calls).length, 0);
    assert.match(r.skipped[0].reason, /already had 4 follow-ups/);
    assert.ok(calls.some((c) => c[0] === "api" && /&page=2$/.test(c[1])));
  });

  it("counts a day too busy to read whole as a reached cap", async () => {
    const iso = new Date(NOW - 1000).toISOString();
    const page = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      author_association: "OWNER",
      body: "x",
      created_at: iso,
    }));
    const { gh, calls } = fakeGh({ pages: Array(10).fill(page) });
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: one")]) },
      deps(gh),
    );
    assert.equal(captureBodies(calls).length, 0);
    assert.match(r.skipped[0].reason, /too many to read/);
  });

  it("keeps an asked-for proposal for a retry when the card's comments can't be read", async () => {
    const { gh, calls } = fakeGh({ fail: { comments: true } });
    await assert.rejects(
      fileFollowups(
        {
          issue: 488,
          stage: "revise",
          text: output([proposal("fix: asked", { why: "asked:111" })]),
        },
        deps(gh),
      ),
      /couldn't read the card's comments/,
    );
    assert.equal(captureBodies(calls).length, 0);
  });

  it("hands back a note gh couldn't post, for retry-pending", async () => {
    const { gh } = fakeGh({ fail: { note: true } });
    const r = await fileFollowups(
      { issue: 488, stage: "revise", text: output([proposal("fix: one")]) },
      deps(gh),
    );
    assert.equal(r.filed[0].number, 999);
    assert.equal(r.noted, false);
    assert.match(r.pendingNote, /- #999: fix: one/);
    assert.ok(r.pendingNote.includes(`<!-- ${FOLLOWUP_NOTE_PREFIX}`));
  });

  it("scans for the device account's password however the JSON escapes it", () => {
    // "\u0070" is "p": the block's raw text never holds the password itself.
    const body = JSON.stringify(specBody()).replace(
      "Everything else.",
      "log in with \\u0070w-987654",
    );
    const text = `${FOLLOWUP_BEGIN}\n[{"title":"fix: one","why":"out-of-scope","body":${body}}]\n${FOLLOWUP_END}\n`;
    assert.ok(!text.includes("pw-987654"));
    const r = parseFollowupOutput(text, {
      untrusted: true,
      secrets: { devicePassword: "pw-987654" },
    });
    assert.equal(r.issues.length, 0);
    assert.match(r.rejected[0].reason, /secret scan/);
  });

  it("noteRejected posts the fixed words once, and only for a known reason", async () => {
    const { gh, calls } = fakeGh();
    const r = await noteRejected({ issue: 488, stage: "device", reason: "secret-scan" }, deps(gh));
    assert.equal(r.noted, true);
    const note = calls.find((c) => c[0] === "note-body")[1];
    assert.ok(note.includes(REJECT_REASONS["secret-scan"]));
    assert.match(note, /Follow-up issue not filed\*\* \(device lane stage\)/);
    const again = fakeGh({ comments: [{ id: 1, author_association: "OWNER", body: note }] });
    const r2 = await noteRejected(
      { issue: 488, stage: "device", reason: "secret-scan" },
      deps(again.gh),
    );
    assert.equal(r2.noted, "already");
    await assert.rejects(
      noteRejected({ issue: 488, stage: "device", reason: "x" }),
      /unknown reason/,
    );
  });

  it("rejects an unknown stage", async () => {
    await assert.rejects(fileFollowups({ issue: 1, stage: "nope", text: "" }), /unknown stage/);
  });
});

function FOLLOWUP_PREFIX_LINE(source) {
  return `<!-- drafto-factory-followup:${source}:`;
}

describe("retryPending and the CLI", () => {
  it("files what was saved, drops entries over a day old", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-pending-"));
    try {
      fs.writeFileSync(
        join(dir, `issue-488-revise-${NOW - 1000}.txt`),
        output([proposal("fix: one")]),
      );
      fs.writeFileSync(
        join(dir, `issue-488-revise-${NOW - PENDING_MAX_AGE_MS - 1}.txt`),
        output([proposal("fix: old")]),
      );
      fs.writeFileSync(join(dir, "unrelated.txt"), "x");
      const { gh, calls } = fakeGh();
      const r = await retryPending({ dir }, { gh, ensureItem: async () => ({}), nowMs: () => NOW });
      assert.equal(r.results.length, 2);
      assert.equal(captureBodies(calls).length, 1);
      assert.deepEqual(fs.readdirSync(dir), ["unrelated.txt"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("posts a pending note once, keeps it while gh fails, drops it after a day", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-pending-note-"));
    try {
      const note = `🏭 note\n\n<!-- ${FOLLOWUP_NOTE_PREFIX}abcdefabcdef -->`;
      fs.writeFileSync(join(dir, `note-488-${NOW - 1000}.md`), note);
      fs.writeFileSync(join(dir, `note-488-${NOW - PENDING_MAX_AGE_MS - 1}.md`), note);
      const failing = fakeGh({ fail: { note: true } });
      let r = await retryPending({ dir }, { gh: failing.gh, nowMs: () => NOW });
      assert.deepEqual(
        r.results.map((x) => x.noted ?? x.dropped),
        ["older than a day", false],
      );
      assert.deepEqual(fs.readdirSync(dir), [`note-488-${NOW - 1000}.md`]);
      const ok = fakeGh();
      r = await retryPending({ dir }, { gh: ok.gh, nowMs: () => NOW });
      assert.equal(r.results[0].noted, true);
      assert.equal(ok.calls.find((c) => c[0] === "note-body")[1], note);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a pending block whose note can't be posted leaves the note pending", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-pending-both-"));
    try {
      fs.writeFileSync(
        join(dir, `issue-488-revise-${NOW - 1000}.txt`),
        output([proposal("fix: one")]),
      );
      const { gh } = fakeGh({ fail: { note: true } });
      await retryPending({ dir }, { gh, ensureItem: async () => ({}), nowMs: () => NOW });
      assert.deepEqual(fs.readdirSync(dir), [`note-488-${NOW}.md`]);
      assert.match(fs.readFileSync(join(dir, `note-488-${NOW}.md`), "utf8"), /- #999: fix: one/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("secretsFromFlags: '' means never seen, a missing file is null", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-secrets-"));
    try {
      const acct = join(dir, "acct.env");
      fs.writeFileSync(acct, "FACTORY_BROWSER_EMAIL=a@b.c\nFACTORY_BROWSER_PASSWORD=pw-123456\n");
      assert.deepEqual(
        secretsFromFlags({
          "account-file": acct,
          "bypass-file": "",
          "signin-key-file": join(dir, "missing.env"),
        }),
        { password: "pw-123456", signinKey: null },
      );
      const device = join(dir, "device.env");
      fs.writeFileSync(device, "E2E_TEST_EMAIL=d@b.c\nE2E_TEST_PASSWORD=pw-987654\n");
      assert.deepEqual(secretsFromFlags({ "device-account-file": device }), {
        devicePassword: "pw-987654",
      });
      // A device run's recorded file removed after the run: null, so nothing is filed.
      assert.deepEqual(secretsFromFlags({ "device-account-file": join(dir, "gone.env") }), {
        devicePassword: null,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extract writes only the block; file --dry-run 1 prints what it would file", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-cli-"));
    try {
      const out = join(dir, "out.txt");
      fs.writeFileSync(out, output([proposal("fix: one")]));
      const ex = spawnSync(
        process.execPath,
        [cli, "extract", "--in", out, "--out", join(dir, "b.txt")],
        {
          encoding: "utf8",
        },
      );
      assert.equal(ex.stdout.trim(), "1");
      const saved = fs.readFileSync(join(dir, "b.txt"), "utf8");
      assert.ok(saved.startsWith(`${FOLLOWUP_BEGIN}\n`) && !saved.includes("Did the work"));
      const dry = spawnSync(
        process.execPath,
        [cli, "file", "--issue", "488", "--stage", "revise", "--output", out, "--dry-run", "1"],
        { encoding: "utf8", env: { ...process.env, PATH: "/nonexistent" } },
      );
      assert.equal(dry.status, 0, dry.stderr);
      const r = JSON.parse(dry.stdout);
      assert.equal(r.wouldFile[0].title, "fix: one");
      const bad = spawnSync(process.execPath, [cli, "file", "--issue", "x"], { encoding: "utf8" });
      assert.equal(bad.status, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("device-scenario saveFollowupProposal", () => {
  const ctxFor = (runDir) => ({ runDir, deps: { fs } });

  it("keeps only the block, scanned, as followup-issue-<platform>.txt", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-device-"));
    try {
      const raw = `## Scenario steps (android)\n\n- PASS — it\n${FOLLOWUP_BEGIN}\n${JSON.stringify([proposal("fix: lane")])}\n${FOLLOWUP_END}\n`;
      const file = saveFollowupProposal(ctxFor(dir), "android", raw, { password: "pw-987654" });
      assert.equal(file, join(dir, "followup-issue-android.txt"));
      const saved = fs.readFileSync(file, "utf8");
      assert.ok(!saved.includes("Scenario steps"));
      assert.equal(parseFollowupOutput(saved, { untrusted: true }).issues.length, 1);
      assert.equal(saveFollowupProposal(ctxFor(dir), "ios", "no block", null), null);
      const leaky = raw.replace("it works", "x").replace("Everything else.", "pw-987654");
      assert.equal(
        saveFollowupProposal(ctxFor(dir), "ios", leaky, { password: "pw-987654" }),
        null,
      );
      assert.ok(!fs.existsSync(join(dir, "followup-issue-ios.txt")));
      // A dropped proposal leaves a fixed-word marker for bash to note.
      assert.equal(
        fs.readFileSync(join(dir, "followup-rejected-ios.txt"), "utf8"),
        "secret-scan\n",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decodes the JSON before scanning, so an escape can't hide the password", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-device-esc-"));
    try {
      const body = JSON.stringify(specBody()).replace(
        "Everything else.",
        "log in with \\u0070w-987654",
      );
      const raw = `${FOLLOWUP_BEGIN}\n[{"title":"fix: lane","why":"out-of-scope","body":${body}}]\n${FOLLOWUP_END}\n`;
      assert.ok(!raw.includes("pw-987654"));
      assert.equal(
        saveFollowupProposal(ctxFor(dir), "android", raw, { password: "pw-987654" }),
        null,
      );
      assert.ok(fs.existsSync(join(dir, "followup-rejected-android.txt")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves a clean block decoded and re-encoded, with emails masked", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "followup-device-clean-"));
    try {
      const body = JSON.stringify(specBody()).replace("Everything else.", "mail \\u0061@b.co");
      const raw = `${FOLLOWUP_BEGIN}\n[{"title":"fix: lane","why":"out-of-scope","body":${body}}]\n${FOLLOWUP_END}\n`;
      const file = saveFollowupProposal(ctxFor(dir), "android", raw, { password: "pw-987654" });
      const saved = fs.readFileSync(file, "utf8");
      assert.ok(!saved.includes("\\u0061") && !saved.includes("a@b.co"));
      const r = parseFollowupOutput(saved, { untrusted: true });
      assert.equal(r.issues.length, 1);
      assert.match(r.issues[0].body, /mail \[email\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
