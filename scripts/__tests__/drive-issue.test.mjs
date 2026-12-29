import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  COLUMN_ORDER,
  DRIVER_LABEL,
  FACTORY_CHECKOUT_ROOT,
  HANDBACK_NEXT,
  PR_MARKER,
  RELEASE_TRAIN_LABEL,
  RISKY_CLAIM_COLUMNS,
  TRAIN_STATE_FILE,
  approvalBlocker,
  createDriver,
  factoryCheckoutRoot,
  handbackBlocker,
  labelSwap,
  main,
  readTrainState,
  trainStatePaths,
  planCommentOf,
  preparePlanBody,
  prepareScenarioBody,
  renderLogComment,
  sessionMarker,
} from "../drive-issue.mjs";
import { dirname } from "node:path";

import { FACTORY_PLAN_MARKER } from "../lib/factory-bundle.mjs";
import {
  DEFAULT_RELEASE_TRAIN_STATE_PATH,
  resolveReleaseTrainStatePath,
} from "../lib/github-sync.mjs";

// scripts/drive-issue.mjs against a fake GitHub: one issue, its comments, its
// board card and (optionally) its factory PR. `calls` records every gh / git /
// node / project call in order.

const HEAD = "a".repeat(40);

const PLAN = `## Plan for #42

### Approach
Do it.

### Confidence
high — read the code.

### Size
Class **S**, ~50 lines.

### Files to touch
- \`apps/web/x.ts\` (modify)

### Risks
- none

### Parity checklist
- web — x.ts

### Tests
unit

### Estimated affected platforms
web

<!-- drafto-factory-plan-size:S:50 -->`;

function world({
  status = "Ready",
  onBoard = true,
  labels = ["status:ready"],
  state = "OPEN",
  pr = null,
  forkPrs = [],
  prFiles = ["apps/web/src/x.ts"],
  checks = [{ name: "ci", bucket: "pass" }],
  threads = [],
  hostedConfigCode = 0,
  gitHead = HEAD,
  comments = [],
  gitFail = "",
  threadPages = null,
  headAfter = null,
  mergeResponse = { code: 0, body: { merged: true, sha: "b".repeat(40) } },
  afterPost = null,
  removeLabelFails = false,
  commentFails = false,
  // The release train's state file as the session finds it: an object (written
  // as /repo/logs/release-train.json), a raw string, or null (no file there).
  trainState = null,
  // The same for the factory checkout's copy (FACTORY_CHECKOUT_ROOT), which
  // the session reads first.
  factoryTrainState = null,
} = {}) {
  const w = {
    issue: {
      number: 42,
      state,
      title: "feat: x",
      url: "https://github.com/JakubAnderwald/drafto/issues/42",
      body: "### What\nx\n\n### Acceptance criteria\ny\n\n### Affected platforms\n- [x] web (`apps/web`)\n\n### Schema changes?\nno\n\n### Out of scope\nz",
      labels: [...labels],
    },
    comments: [...comments],
    card: {
      itemId: onBoard ? "ITEM" : null,
      contentId: "ISSUE_NODE",
      status: onBoard ? status : null,
    },
    pr,
    calls: [],
    merges: [],
    nextId: 100,
  };
  const reply = (stdout, code = 0, stderr = "") => ({ code, stdout, stderr });
  const flag = (args, name) => args[args.indexOf(name) + 1];

  async function exec(cmd, args, { stdin } = {}) {
    w.calls.push([cmd, ...args].join(" "));
    if (cmd === "git") {
      if (gitFail && args[0] === gitFail) return reply("", 128, `fatal: ${gitFail} broke`);
      if (args[0] === "rev-parse") return reply(`${gitHead}\n`);
      if (args[0] === "diff") return reply("apps/web/café.ts\0scripts/x.mjs\0");
      return reply("");
    }
    if (cmd === "node") {
      if (args[0].endsWith("hosted-config.mjs")) return reply("{}", hostedConfigCode);
      if (args[0].endsWith("check-migration-order.mjs")) return reply("");
      if (args[0].endsWith("migration-approval.mjs")) {
        return reply(
          JSON.stringify({ hash: "feedfacecafebeef", files: ["supabase/migrations/1_x.sql"] }),
        );
      }
    }
    const [a, b] = args;
    if (a === "issue" && b === "view") {
      return reply(
        JSON.stringify({ ...w.issue, labels: w.issue.labels.map((name) => ({ name })) }),
      );
    }
    if (a === "api" && /issues\/42\/comments$/.test(b)) {
      return reply(w.comments.map((c) => JSON.stringify(c)).join("\n"));
    }
    if (a === "api" && args.includes("DELETE")) {
      const id = Number(
        args
          .find((x) => x.includes("/comments/"))
          .split("/")
          .pop(),
      );
      w.comments = w.comments.filter((c) => c.id !== id);
      return reply("");
    }
    if (a === "api" && args.includes("PUT")) {
      w.merges.push(args.filter((x) => x.startsWith("sha=") || x.startsWith("merge_method=")));
      return reply(JSON.stringify(mergeResponse.body), mergeResponse.code);
    }
    if (a === "api" && args.includes("PATCH")) {
      const id = Number(
        args
          .find((x) => x.includes("/comments/"))
          .split("/")
          .pop(),
      );
      w.comments.find((c) => c.id === id).body = JSON.parse(stdin).body;
      return reply("{}");
    }
    if (a === "api" && b === "graphql") {
      const pages = threadPages ?? [threads];
      const cursor = args.find((x) => x.startsWith("c="));
      const page = cursor ? Number(cursor.slice(2)) : 0;
      const conn = {
        nodes: pages[page],
        pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: String(page + 1) },
      };
      return reply(
        JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: conn } } } }),
      );
    }
    if (a === "issue" && b === "comment") {
      if (commentFails) return reply("", 1, "HTTP 502");
      const id = w.nextId++;
      const url = `${w.issue.url}#issuecomment-${id}`;
      w.comments.push({ id, authorAssociation: "OWNER", body: stdin, createdAt: `t${id}`, url });
      afterPost?.(w, stdin);
      return reply(`${url}\n`);
    }
    if (
      a === "issue" &&
      b === "edit" &&
      removeLabelFails &&
      args.includes(DRIVER_LABEL) &&
      args.includes("--remove-label")
    ) {
      return reply("", 1, "HTTP 502");
    }
    if (a === "issue" && b === "edit") {
      args.forEach((x, i) => {
        if (x === "--add-label" && !w.issue.labels.includes(args[i + 1]))
          w.issue.labels.push(args[i + 1]);
        if (x === "--remove-label")
          w.issue.labels = w.issue.labels.filter((l) => l !== args[i + 1]);
      });
      return reply("");
    }
    // The first lookup lists PRs; every later `pr view` sees the moved head.
    if (a === "pr" && b === "view" && headAfter) {
      return reply(JSON.stringify({ ...w.pr, headRefOid: headAfter, labels: [] }));
    }
    if (a === "pr" && (b === "list" || b === "view")) {
      const shape = (p) => ({ ...p, labels: (p.labels ?? []).map((name) => ({ name })) });
      const all = [...forkPrs, ...(w.pr ? [w.pr] : [])].map(shape);
      if (b === "list") return reply(JSON.stringify(all));
      return reply(JSON.stringify(all.find((p) => String(p.number) === args[2]) ?? null));
    }
    if (a === "pr" && b === "diff") return reply(prFiles.join("\n"));
    if (a === "pr" && b === "checks")
      return reply(JSON.stringify(checks), checks.every((c) => c.bucket === "pass") ? 0 : 1);
    if (a === "pr" && b === "edit") {
      if (args.includes("--body-file")) w.pr.body = stdin;
      if (args.includes("--add-label"))
        w.pr.labels = [...(w.pr.labels ?? []), flag(args, "--add-label")];
      return reply("");
    }
    throw new Error(`unstubbed: ${cmd} ${args.join(" ")}`);
  }

  const project = {
    resolveProjectId: async () => "PROJECT",
    findItemForIssue: async () => ({ ...w.card }),
    addIssueToProject: async () => {
      w.calls.push("project add");
      w.card.itemId = "ITEM";
      return "ITEM";
    },
    setItemStatusByName: async ({ statusName }) => {
      w.calls.push(`project set-status ${statusName}`);
      w.card.status = statusName;
    },
  };
  w.trainReads = [];
  w.driver = createDriver({
    exec,
    project,
    repoRoot: "/repo",
    nonce: () => "n1",
    now: () => 1000,
    env: {},
    readTrainFile: (path) => {
      w.trainReads.push(path);
      const state = {
        "/repo/logs/release-train.json": trainState,
        [`${FACTORY_CHECKOUT_ROOT}/logs/release-train.json`]: factoryTrainState,
      }[path];
      if (state !== undefined && state !== null) {
        return typeof state === "string" ? state : JSON.stringify(state);
      }
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
  });
  return w;
}

const openPr = (over = {}) => ({
  number: 7,
  url: "https://github.com/JakubAnderwald/drafto/pull/7",
  state: "OPEN",
  isDraft: false,
  baseRefName: "main",
  headRefName: "factory/issue-42",
  headRefOid: HEAD,
  body: `${PR_MARKER}\n\nCloses #42`,
  labels: [],
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  ...over,
});

const entry = (step, key = "", id = 50) => ({
  id,
  authorAssociation: "OWNER",
  body: `x\n${sessionMarker(step, key)}`,
  createdAt: `t${id}`,
  url: `u${id}`,
});
const approvedEntry = entry("approved", "", 60);

const planComment = {
  id: 5,
  authorAssociation: "OWNER",
  body: `${FACTORY_PLAN_MARKER}\n\n${PLAN}`,
  url: "u5",
};

describe("pure helpers", () => {
  it("renders a log entry with the session marker in the drafto-factory family", () => {
    const text = renderLogComment({ step: "tests", body: "all green", key: "abc" });
    assert.match(text, /^🧑‍💻 \*\*Interactive session · Test results\*\*/);
    assert.match(text, /<!-- drafto-factory-session:tests:abc -->\n$/);
    assert.throws(() => renderLogComment({ step: "bogus" }), /unknown log step/);
  });

  it("puts the plan marker first and flags missing sections", () => {
    const ok = preparePlanBody(PLAN);
    assert.ok(ok.body.startsWith(`${FACTORY_PLAN_MARKER}\n\n## Plan for #42`));
    assert.ok(ok.body.trimEnd().endsWith(sessionMarker("plan")));
    assert.deepEqual(ok.missing, []);
    assert.deepEqual(ok.size, { sizeClass: "S", estLines: 50 });
    // Re-preparing a prepared body doesn't stack markers.
    assert.equal(preparePlanBody(ok.body).body, ok.body);
    const bad = preparePlanBody("## Plan\n\n### Approach\nx");
    assert.ok(bad.missing.includes("Risks"));
    assert.ok(bad.missing.some((m) => m.startsWith("plan-size marker")));
  });

  it("finds the plan comment the way the factory does (OWNER, marker first)", () => {
    const quoted = {
      id: 1,
      authorAssociation: "NONE",
      body: `${FACTORY_PLAN_MARKER}\nx`,
      url: "u1",
    };
    const later = {
      id: 2,
      authorAssociation: "OWNER",
      body: `x\n${FACTORY_PLAN_MARKER}`,
      url: "u2",
    };
    assert.equal(planCommentOf([quoted, later]), null);
    assert.equal(planCommentOf([quoted, planComment]).id, 5);
  });

  it("closes a scenario with the factory's markers", () => {
    const text = prepareScenarioBody("### Steps\n1. go\n<!-- drafto-factory-in-test -->", HEAD);
    const lines = text.trimEnd().split("\n");
    assert.deepEqual(lines.slice(-4), [
      "<!-- drafto-factory-in-test -->",
      "<!-- drafto-factory-test-scenario -->",
      `<!-- drafto-factory-scenario-sha:${HEAD} -->`,
      sessionMarker("scenario", HEAD.slice(0, 12)),
    ]);
    assert.equal(text.split("drafto-factory-in-test").length, 2, "no duplicate in-test marker");
    assert.throws(() => prepareScenarioBody("x", "abc"), /40-char/);
  });

  it("swaps only status:* labels", () => {
    assert.deepEqual(labelSwap(["status:ready", "bug", "status:blocked"], "In Progress"), {
      add: "status:in-progress",
      remove: ["status:ready", "status:blocked"],
    });
    assert.deepEqual(labelSwap(["status:ready"], "Backlog"), { add: "", remove: ["status:ready"] });
  });

  it("checks handback preconditions per column: hard and soft", () => {
    const pr = { state: "OPEN" };
    const none = { hard: "", soft: "" };
    assert.deepEqual(handbackBlocker("Ready", { hasPlan: false, pr: null, issue: 1 }), none);
    assert.match(handbackBlocker("Planning", { issue: 1 }).hard, /transient/);
    assert.match(handbackBlocker("Nope", { issue: 1 }).hard, /unknown column/);
    assert.match(handbackBlocker(null, { issue: 1 }).hard, /can't be read/);
    assert.match(handbackBlocker("In Progress", { hasPlan: false, issue: 1 }).soft, /plan comment/);
    assert.deepEqual(handbackBlocker("In Progress", { hasPlan: true, pr: null, issue: 1 }), none);
    assert.match(
      handbackBlocker("In Review", { hasPlan: true, pr: null, issue: 1 }).soft,
      /open PR on factory\/issue-1/,
    );
    assert.deepEqual(handbackBlocker("Approved", { hasPlan: true, pr, issue: 1 }), none);
  });

  it("keeps the factory's ack markers across a session replan, and adds --ack ones", () => {
    const prior = `${FACTORY_PLAN_MARKER}\n\nold plan\n<!-- drafto-factory-replan-ack:123 -->\n<!-- drafto-factory-plan-probe-ack:9-1700 -->`;
    const out = preparePlanBody(PLAN, { priorBody: prior, ack: ["456"] });
    for (const m of [
      "<!-- drafto-factory-replan-ack:123 -->",
      "<!-- drafto-factory-plan-probe-ack:9-1700 -->",
      "<!-- drafto-factory-replan-ack:456 -->",
    ]) {
      assert.equal(out.body.split(m).length, 2, `exactly one ${m}`);
    }
    assert.ok(
      out.body.indexOf("replan-ack:123") > out.body.indexOf("plan-size"),
      "acks after the plan",
    );
    assert.ok(out.body.trimEnd().endsWith(sessionMarker("plan")));
    assert.equal(preparePlanBody(out.body, { priorBody: out.body }).body, out.body, "stable");
    assert.throws(() => preparePlanBody(PLAN, { ack: ["abc"] }), /comment ids/);
  });
});

describe("claim", () => {
  it("labels the card, then logs the claim", async () => {
    const w = world();
    const r = await w.driver.claim(42);
    assert.equal(r.already, false);
    assert.equal(r.branch, "factory/issue-42");
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
    assert.equal(w.comments.length, 1);
    assert.match(w.comments[0].body, /<!-- drafto-factory-session:claim:n1 -->/);
    assert.doesNotMatch(w.comments[0].body, /Claiming…/, "the placeholder is replaced");
    assert.match(w.comments[0].body, /factory skips it while `driver:interactive` is on/);
  });

  it("refuses a card a factory run may hold, unless forced", async () => {
    for (const status of ["Planning", "In Progress", "In Review", "Testing", "Approved"]) {
      const w = world({ status });
      await assert.rejects(w.driver.claim(42), /a factory run may be live/);
      assert.ok(!w.issue.labels.includes(DRIVER_LABEL), "nothing changes on a refusal");
      assert.equal(w.comments.length, 0);
    }
    const w = world({ status: "In Progress" });
    await w.driver.claim(42, { force: true });
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
  });

  it("adds a card that isn't on the board to Ready, after the label", async () => {
    const w = world({ onBoard: false, labels: [] });
    const r = await w.driver.claim(42);
    assert.equal(r.addedToBoard, true);
    assert.equal(w.card.status, "Ready");
    assert.ok(w.issue.labels.includes("status:ready"));
    const labelAt = w.calls.findIndex((c) => c.includes(`--add-label ${DRIVER_LABEL}`));
    const addAt = w.calls.indexOf("project add");
    assert.ok(labelAt !== -1 && labelAt < addAt, "label before the card reaches the board");
  });

  it("refuses a card another session claimed, unless resuming", async () => {
    const earlier = {
      id: 3,
      authorAssociation: "OWNER",
      body: sessionMarker("claim"),
      createdAt: "2026-11-20T10:00:00Z",
      url: "u3",
    };
    const w = world({ labels: [DRIVER_LABEL], comments: [earlier] });
    await assert.rejects(w.driver.claim(42), /already claimed.*2026-11-20T10:00:00Z: u3.*--resume/);
    assert.equal(w.comments.length, 1, "a refusal posts nothing");
    const r = await w.driver.claim(42, { resume: true });
    assert.equal(r.already, true);
    assert.match(w.comments.at(-1).body, /Claim resumed/);
  });

  it("refuses a closed issue", async () => {
    await assert.rejects(world({ state: "CLOSED" }).driver.claim(42), /not OPEN/);
  });

  // Once the Release issue is approved the train's card list is fixed, and the
  // train closes each card and moves it to Released whatever its labels say.
  const approvedTrain = (over = {}) => ({
    enabled: true,
    train: { issue: 900, state: "releasing", approval: { at: "t" }, cards: [42], ...over },
  });

  it("refuses an On Beta card an approved train ships, even forced or with the train paused", async () => {
    for (const enabled of [true, false]) {
      for (const force of [false, true]) {
        const w = world({
          status: "On Beta",
          factoryTrainState: { ...approvedTrain(), enabled },
        });
        await assert.rejects(w.driver.claim(42, { force }), /approved release train #900/);
        assert.ok(
          !w.calls.some((c) => c.includes(`--add-label ${DRIVER_LABEL}`)),
          "no label on a refusal",
        );
        assert.equal(w.comments.length, 0);
      }
    }
  });

  it("refuses a card an approved train ships in any column, since the train closes it wherever it sits", async () => {
    for (const [status, forces] of [
      ["Ready", [false, true]],
      ["Blocked", [false, true]],
      ["In Progress", [true]],
    ]) {
      for (const force of forces) {
        const w = world({ status, factoryTrainState: approvedTrain() });
        await assert.rejects(
          w.driver.claim(42, { force }),
          /approved release train #900/,
          `${status} force=${force}`,
        );
        assert.ok(
          !w.calls.some((c) => c.includes(`--add-label ${DRIVER_LABEL}`)),
          "no label on a refusal",
        );
        assert.equal(w.comments.length, 0);
      }
    }
  });

  it("refuses a claim while the factory's train state can't be parsed, unless --force", async () => {
    const w = world({
      status: "On Beta",
      factoryTrainState: "{corrupt",
      trainState: { enabled: false },
    });
    await assert.rejects(w.driver.claim(42), /can't be parsed/);
    assert.ok(
      !w.calls.some((c) => c.includes(`--add-label ${DRIVER_LABEL}`)),
      "no label on a refusal",
    );
    assert.equal(w.comments.length, 0);
    const forced = world({
      status: "On Beta",
      factoryTrainState: "{corrupt",
      trainState: { enabled: false },
    });
    const r = await forced.driver.claim(42, { force: true });
    assert.equal(r.already, false);
    assert.ok(forced.issue.labels.includes(DRIVER_LABEL));
    // A readable factory file wins over this checkout's copy, as before.
    const control = world({
      status: "On Beta",
      factoryTrainState: approvedTrain(),
      trainState: { enabled: false },
    });
    await assert.rejects(control.driver.claim(42), /approved release train #900/);
  });

  it("claims an On Beta card before approval, in a dry run, or outside the train", async () => {
    for (const train of [{ approval: null }, { simulated: true }, { cards: [7] }]) {
      const w = world({ status: "On Beta", factoryTrainState: approvedTrain(train) });
      const r = await w.driver.claim(42);
      assert.equal(r.already, false, JSON.stringify(train));
      assert.ok(w.issue.labels.includes(DRIVER_LABEL));
    }
  });

  it("lets --force past an approved train only in this checkout's fallback copy", async () => {
    const refused = world({ status: "On Beta", trainState: approvedTrain() });
    await assert.rejects(
      refused.driver.claim(42),
      /approved release train #900 \(\/repo\/logs\/release-train\.json\).*--force overrides it/,
    );
    const forced = world({ status: "On Beta", trainState: approvedTrain() });
    const r = await forced.driver.claim(42, { force: true });
    assert.equal(r.already, false);
    assert.ok(forced.issue.labels.includes(DRIVER_LABEL));
  });
});

describe("move and log", () => {
  it("move sets the column, swaps the status label and always logs", async () => {
    const w = world({ labels: [DRIVER_LABEL, "status:ready"] });
    const r = await w.driver.move(42, "Plan Review", { note: "plan posted" });
    assert.deepEqual([r.from, r.to], ["Ready", "Plan Review"]);
    assert.equal(w.card.status, "Plan Review");
    assert.ok(w.issue.labels.includes("status:plan-review"));
    assert.ok(!w.issue.labels.includes("status:ready"));
    assert.match(
      w.comments.at(-1).body,
      /Interactive session · Ready → Plan Review\*\*\n\nplan posted/,
    );
  });

  it("move needs a claim, a note and a real column", async () => {
    await assert.rejects(world().driver.move(42, "In Progress", { note: "x" }), /isn't claimed/);
    const w = world({ labels: [DRIVER_LABEL] });
    await assert.rejects(w.driver.move(42, "In Progress", { note: " " }), /needs --note/);
    await assert.rejects(w.driver.move(42, "Doing", { note: "x" }), /unknown column/);
  });

  it("log with a key posts once; without one, every time", async () => {
    const w = world({ labels: [DRIVER_LABEL] });
    assert.equal(
      (await w.driver.log(42, { step: "tests", body: "ok", key: "abc123" })).posted,
      true,
    );
    assert.equal(
      (await w.driver.log(42, { step: "tests", body: "ok", key: "abc123" })).posted,
      false,
    );
    await w.driver.log(42, { step: "note", body: "a" });
    await w.driver.log(42, { step: "note", body: "a" });
    assert.equal(w.comments.length, 3);
  });

  it("ignores a marker someone else pasted", async () => {
    const pasted = {
      id: 1,
      authorAssociation: "NONE",
      body: sessionMarker("tests", "abc"),
      url: "x",
    };
    const w = world({ labels: [DRIVER_LABEL], comments: [pasted] });
    assert.equal((await w.driver.log(42, { step: "tests", body: "ok", key: "abc" })).posted, true);
  });
});

describe("plan and scenario", () => {
  it("posts the plan, then edits it in place and logs a replan", async () => {
    const w = world({ labels: [DRIVER_LABEL] });
    const first = await w.driver.plan(42, { body: PLAN });
    assert.equal(first.replanned, false);
    assert.ok(w.comments[0].body.startsWith(FACTORY_PLAN_MARKER));
    const second = await w.driver.plan(42, {
      body: PLAN.replace("Do it.", "Do it better."),
      note: "per review",
    });
    assert.equal(second.replanned, true);
    assert.equal(w.comments.length, 2, "one plan comment plus one replan log");
    assert.match(w.comments[0].body, /Do it better\./);
    assert.match(w.comments[1].body, /drafto-factory-session:replan/);
  });

  it("refuses an incomplete plan", async () => {
    const w = world({ labels: [DRIVER_LABEL] });
    await assert.rejects(w.driver.plan(42, { body: "### Approach\nx" }), /the plan is missing/);
  });

  it("posts one scenario per head SHA", async () => {
    const w = world({ labels: [DRIVER_LABEL] });
    assert.equal((await w.driver.scenario(42, { body: "1. a", sha: HEAD })).edited, false);
    assert.equal((await w.driver.scenario(42, { body: "1. b", sha: HEAD })).edited, true);
    assert.equal(w.comments.length, 1);
    assert.match(w.comments[0].body, /1\. b/);
  });
});

describe("gates", () => {
  it("passes a clean PR, in the --release order", async () => {
    const w = world({ labels: [DRIVER_LABEL], pr: openPr() });
    const r = await w.driver.gates(42, { logResult: true });
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.deepEqual(
      r.checks.map((c) => c.name),
      [
        "ready, against main",
        "factory PR marker",
        "migration-approved label",
        "parity",
        "no conflicts",
        "required CI green",
        "up to date with main",
        "review threads resolved",
        "hosted config applied",
        "head unchanged while checking",
      ],
    );
    assert.match(w.comments.at(-1).body, /all gates pass/);
    assert.match(
      w.comments.at(-1).body,
      new RegExp(`drafto-factory-session:gates:${HEAD.slice(0, 12)}-1{10} `),
    );
    // An unchanged re-run posts nothing new.
    const before = w.comments.length;
    await w.driver.gates(42, { logResult: true });
    assert.equal(w.comments.length, before);
  });

  it("names every failing gate", async () => {
    const w = world({
      pr: openPr({
        isDraft: true,
        body: "no marker",
        mergeable: "CONFLICTING",
        mergeStateStatus: "BEHIND",
      }),
      prFiles: ["apps/mobile/x.ts", "supabase/migrations/20261101000000_x.sql"],
      checks: [{ name: "ci", bucket: "fail" }],
      threads: [{ isResolved: false }, { isResolved: true }],
      hostedConfigCode: 3,
    });
    const r = await w.driver.gates(42);
    assert.equal(r.ok, false);
    const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.deepEqual(failed, [
      "ready, against main",
      "factory PR marker",
      "migration-approved label",
      "parity",
      "no conflicts",
      "required CI green",
      "up to date with main",
      "review threads resolved",
      "hosted config applied",
    ]);
  });

  it("re-hashes approved migration SQL", async () => {
    const files = ["apps/web/x.ts", "supabase/migrations/20261101000000_x.sql"];
    const stale = {
      id: 9,
      authorAssociation: "OWNER",
      body: sessionMarker("migration-approved", "pr7-0000000000000000-a"),
      url: "u9",
    };
    const w = world({
      pr: openPr({ labels: ["migration-approved"] }),
      prFiles: files,
      comments: [stale],
    });
    const r = await w.driver.gates(42);
    const sql = r.checks.find((c) => c.name === "migration SQL approved in session");
    assert.equal(sql.ok, false);
    assert.match(sql.detail, /feedfacecafebeef/);
    assert.ok(r.checks.find((c) => c.name === "migration order").ok);
  });

  it("ignores a fork PR from a branch of the same name", async () => {
    const fork = openPr({ number: 99, isCrossRepository: true });
    const w = world({ labels: [DRIVER_LABEL], forkPrs: [fork] });
    const r = await w.driver.gates(42);
    assert.equal(r.checks[0].name, "open PR");
    await assert.rejects(w.driver.approveMigration(42), /no open PR/);
    await assert.rejects(w.driver.gates(42, { pr: 99 }), /isn't on factory\/issue-42/);
    // With the card's own PR present too, the fork is still skipped.
    const both = world({ labels: [DRIVER_LABEL], forkPrs: [fork], pr: openPr() });
    assert.equal((await both.driver.gates(42)).pr, 7);
  });

  it("fails without an open PR", async () => {
    const r = await world().driver.gates(42);
    assert.equal(r.ok, false);
    assert.equal(r.checks[0].name, "open PR");
  });
});

describe("approve-migration", () => {
  it("labels the PR and logs the SQL hash", async () => {
    const w = world({ labels: [DRIVER_LABEL], pr: openPr() });
    const r = await w.driver.approveMigration(42);
    assert.equal(r.hash, "feedfacecafebeef");
    assert.ok(w.pr.labels.includes("migration-approved"));
    assert.match(
      w.comments.at(-1).body,
      /drafto-factory-session:migration-approved:pr7-feedfacecafebeef-rs -->/,
    );
  });
});

describe("release", () => {
  it("logs the handback, then removes the label", async () => {
    const w = world({
      labels: [DRIVER_LABEL, "status:in-review"],
      status: "In Review",
      pr: openPr({ body: "Closes #42" }),
      comments: [planComment, approvedEntry],
    });
    const r = await w.driver.release(42, { to: "Approved", note: "tested on all platforms" });
    assert.equal(r.column, "Approved");
    assert.equal(r.markerAdded, true);
    assert.ok(w.pr.body.startsWith(PR_MARKER), "PR marker added for the factory");
    assert.equal(w.card.status, "Approved");
    assert.ok(!w.issue.labels.includes(DRIVER_LABEL));
    const handback = w.comments.at(-1).body;
    assert.match(handback, /drafto-factory-session:handback/);
    assert.match(handback, /--release runs its merge gates/);
    const unlabelAt = w.calls.findIndex((c) => c.includes(`--remove-label ${DRIVER_LABEL}`));
    const logAt = w.calls.findLastIndex((c) => c.startsWith("gh issue comment"));
    assert.ok(logAt < unlabelAt, "the handback is logged before the label comes off");
  });

  it("checks the current column when --to is left out", async () => {
    const w = world({ labels: [DRIVER_LABEL], status: "In Review", comments: [planComment] });
    await assert.rejects(
      w.driver.release(42, { note: "x" }),
      /can't hand back in In Review: .*open PR/,
    );
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
    const r = await w.driver.release(42, { note: "x", force: true });
    assert.equal(r.column, "In Review");
  });

  it("never lets --force through an unknown column or Planning, and changes nothing first", async () => {
    for (const to of ["In Reveiw", "Planning"]) {
      const w = world({ labels: [DRIVER_LABEL], pr: openPr({ body: "Closes #42" }) });
      await assert.rejects(w.driver.release(42, { to, note: "x", force: true }), /can't hand back/);
      assert.equal(w.pr.body, "Closes #42", "the PR body is untouched");
      assert.ok(w.issue.labels.includes(DRIVER_LABEL));
    }
  });

  it("refuses a column the card isn't ready for", async () => {
    const w = world({ labels: [DRIVER_LABEL] });
    await assert.rejects(w.driver.release(42, { to: "In Review", note: "x" }), /plan comment/);
    await assert.rejects(world().driver.release(42, { note: "x" }), /isn't claimed/);
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
  });
});

describe("the production release train (FACTORY_TRAIN)", () => {
  const ON = { enabled: true, train: { issue: 950, state: "collecting" } };
  const OFF = { enabled: false, train: null };
  const merged = () => openPr({ state: "MERGED" });

  it("puts On Beta and Releasing between Approved and Released", () => {
    const at = (c) => COLUMN_ORDER.indexOf(c);
    assert.equal(at("On Beta"), at("Approved") + 1);
    assert.equal(at("Releasing"), at("On Beta") + 1);
    assert.equal(at("Released"), at("Releasing") + 1);
    assert.match(HANDBACK_NEXT["On Beta"], /release train/);
    assert.match(HANDBACK_NEXT.Releasing, /approved Release issue/);
    assert.match(HANDBACK_NEXT.Approved, /On Beta/);
    assert.ok(!RISKY_CLAIM_COLUMNS.includes("On Beta"));
  });

  it("never hands back into Releasing, even with everything in place", () => {
    for (const train of [null, { known: true, enabled: true, path: "p" }]) {
      const b = handbackBlocker("Releasing", { hasPlan: true, pr: merged(), issue: 1, train });
      assert.match(b.hard, /release train's own column/);
    }
  });

  it("hands a card the train put in Releasing back where it is", () => {
    const train = { known: true, enabled: true, path: "p" };
    const b = handbackBlocker("Releasing", {
      hasPlan: true,
      pr: merged(),
      issue: 1,
      train,
      from: "Releasing",
    });
    assert.deepEqual(b, { hard: "", soft: "" });
  });

  it("hands back into On Beta only with the PR merged and the train on", () => {
    const on = { known: true, enabled: true, path: "/x/logs/release-train.json" };
    const off = { known: true, enabled: false, path: "/x/logs/release-train.json" };
    const unknown = { known: false, enabled: false, path: null, paths: ["/a", "/b"] };
    const args = (pr, train) => ({ hasPlan: true, pr, issue: 1, train, from: "Approved" });
    assert.match(handbackBlocker("On Beta", args(null, on)).soft, /merged/);
    assert.match(handbackBlocker("On Beta", args(openPr(), on)).soft, /merge 1` first/);
    assert.match(
      handbackBlocker("On Beta", args(openPr({ state: "MERGED", baseRefName: "release/x" }), on))
        .soft,
      /PR #7 was merged into release\/x, not main/,
    );
    assert.match(handbackBlocker("On Beta", args(merged(), off)).soft, /train is off .*Released/);
    assert.match(handbackBlocker("On Beta", args(merged(), unknown)).soft, /looked in \/a, \/b/);
    assert.match(handbackBlocker("On Beta", args(merged(), null)).soft, /can't be read/);
    assert.deepEqual(handbackBlocker("On Beta", args(merged(), on)), { hard: "", soft: "" });
  });

  it("keeps a merged card out of Released while the train is on", () => {
    const on = { known: true, enabled: true, path: "p" };
    const off = { known: true, enabled: false, path: "p" };
    const none = { hard: "", soft: "" };
    const at = (from, train) =>
      handbackBlocker("Released", { hasPlan: true, pr: merged(), issue: 1, train, from });
    assert.match(at("Approved", on).soft, /--to "On Beta"/);
    assert.match(at("On Beta", on).soft, /train moves it to Released/);
    assert.deepEqual(at("Released", on), none, "a card already there is left alone");
    assert.deepEqual(at("Approved", off), none, "train off: the old flow");
    assert.deepEqual(at("Approved", null), none);
    assert.deepEqual(at("Approved", { known: false, enabled: false }), none);
  });

  it("changes nothing for the other columns", () => {
    const on = { known: true, enabled: true, path: "p" };
    for (const col of ["Backlog", "Ready", "Plan Review", "Blocked"]) {
      assert.deepEqual(handbackBlocker(col, { issue: 1, train: on, from: "Approved" }), {
        hard: "",
        soft: "",
      });
    }
    assert.match(
      handbackBlocker("In Review", { issue: 1, hasPlan: true, train: on }).soft,
      /open PR/,
    );
  });

  it("needs the merge approval to hand a card on to On Beta", () => {
    assert.match(approvalBlocker("On Beta", "In Test", []), /gate 2/);
    assert.equal(approvalBlocker("On Beta", "In Test", [entry("approved", "", 4)]), "");
    assert.equal(approvalBlocker("On Beta", "Approved", []), "");
    assert.equal(approvalBlocker("Released", "On Beta", []), "");
  });

  const FACTORY_FILE = `${FACTORY_CHECKOUT_ROOT}/${TRAIN_STATE_FILE}`;
  const LOCAL_FILE = `/repo/${TRAIN_STATE_FILE}`;

  it("finds the train's state in the factory checkout, then this checkout, or an override", () => {
    assert.deepEqual(trainStatePaths({ repoRoot: "/repo" }), [FACTORY_FILE, LOCAL_FILE]);
    assert.deepEqual(trainStatePaths({ repoRoot: FACTORY_CHECKOUT_ROOT }), [FACTORY_FILE]);
    assert.deepEqual(trainStatePaths({ repoRoot: `${FACTORY_CHECKOUT_ROOT}/` }), [FACTORY_FILE]);
    assert.deepEqual(
      trainStatePaths({ repoRoot: "/repo", env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "/o.json" } }),
      ["/o.json"],
    );
    assert.deepEqual(
      trainStatePaths({ repoRoot: "/repo", env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "  " } }),
      [FACTORY_FILE, LOCAL_FILE],
      "a blank override is no override",
    );
    // The factory checkout moves with the same knobs the support agent reads.
    assert.equal(factoryCheckoutRoot({}), FACTORY_CHECKOUT_ROOT);
    assert.equal(factoryCheckoutRoot({ DRAFTO_BUILDS_VOLUME_DIR: "/Vol" }), "/Vol/drafto-factory");
    assert.equal(
      factoryCheckoutRoot({ DRAFTO_FACTORY_CHECKOUT: "/fc", DRAFTO_BUILDS_VOLUME_DIR: "/Vol" }),
      "/fc",
    );
    assert.deepEqual(
      trainStatePaths({ repoRoot: "/repo", env: { DRAFTO_FACTORY_CHECKOUT: "/fc" } }),
      [`/fc/${TRAIN_STATE_FILE}`, LOCAL_FILE],
    );
  });

  it("agrees with the support agent's reader on which file is the train's", () => {
    // github-sync's resolveReleaseTrainStatePath always picks the factory file
    // (or the override), whether or not the checkout is there: the support
    // reader never falls back, so it never mistakes a stale copy for the
    // train's state. A session reads that same file first; its fallback to
    // its own checkout's copy is an advisory read only (`authoritative: false`).
    const repoRoot = dirname(dirname(DEFAULT_RELEASE_TRAIN_STATE_PATH));
    for (const env of [
      {},
      { DRAFTO_FACTORY_CHECKOUT: "/fc" },
      { DRAFTO_BUILDS_VOLUME_DIR: "/Vol" },
      { DRAFTO_FACTORY_CHECKOUT: "/fc", DRAFTO_BUILDS_VOLUME_DIR: "/Vol" },
      { DRAFTO_RELEASE_TRAIN_STATE_FILE: "/o.json" },
    ]) {
      const paths = trainStatePaths({ repoRoot, env });
      const label = JSON.stringify(env);
      assert.equal(paths[0], resolveReleaseTrainStatePath({ env, exists: () => true }), label);
      assert.equal(paths[0], resolveReleaseTrainStatePath({ env, exists: () => false }), label);
    }
  });

  it("reads `enabled` strictly, from the factory's file first, falling back only past a missing one", () => {
    const files = {};
    const read = (p) => {
      if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files[p];
    };
    const at = () => readTrainState({ repoRoot: "/repo", readFile: read });
    assert.deepEqual(at(), {
      known: false,
      enabled: false,
      path: null,
      paths: [FACTORY_FILE, LOCAL_FILE],
      releaseIssue: null,
      approvedTrainCards: [],
      authoritative: false,
      unreadable: null,
    });
    // Only this checkout's file (a checkout off the Mac mini): it counts.
    files[LOCAL_FILE] = JSON.stringify(ON);
    const fromLocal = at();
    assert.equal(fromLocal.known, true);
    assert.equal(fromLocal.enabled, true);
    assert.equal(fromLocal.path, LOCAL_FILE);
    assert.equal(fromLocal.releaseIssue, 950);
    assert.equal(fromLocal.authoritative, false);
    assert.equal(fromLocal.unreadable, null);
    // A corrupt, array, null or empty factory file isn't state, and a stale
    // copy here can't stand in for it: the state is unknown.
    const unreadable = (s, label) => {
      assert.equal(s.known, false, label);
      assert.equal(s.enabled, false, label);
      assert.equal(s.path, null, label);
      assert.equal(s.unreadable, FACTORY_FILE, label);
      assert.equal(s.authoritative, false, label);
    };
    for (const bad of ["{corrupt", "[]", "null", ""]) {
      files[FACTORY_FILE] = bad;
      unreadable(at(), `factory file ${JSON.stringify(bad)}`);
    }
    // So is a factory file that exists but can't be read.
    delete files[FACTORY_FILE];
    const eacces = readTrainState({
      repoRoot: "/repo",
      readFile: (p) => {
        if (p === FACTORY_FILE) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return read(p);
      },
    });
    unreadable(eacces, "EACCES");
    // A missing one (ENOENT) still falls back to this checkout's copy.
    assert.equal(at().path, LOCAL_FILE);
    assert.equal(at().authoritative, false);
    files[FACTORY_FILE] = JSON.stringify({ enabled: "true", train: { issue: 0 } });
    assert.deepEqual(
      (({ known, enabled, path, releaseIssue }) => ({ known, enabled, path, releaseIssue }))(at()),
      { known: true, enabled: false, path: FACTORY_FILE, releaseIssue: null },
      "only a real true is on",
    );
  });

  it("lists an approved train's cards, and says whether the factory's file was read", () => {
    const files = {};
    const read = (p) => {
      if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files[p];
    };
    const at = () => readTrainState({ repoRoot: "/repo", readFile: read });
    const train = (over) => ({
      enabled: true,
      train: { issue: 900, cards: [42, "x", 7], ...over },
    });
    files[FACTORY_FILE] = JSON.stringify(train({}));
    assert.deepEqual(at().approvedTrainCards, [], "not approved yet");
    assert.equal(at().authoritative, true);
    files[FACTORY_FILE] = JSON.stringify(train({ approval: { at: "t" }, simulated: true }));
    assert.deepEqual(at().approvedTrainCards, [], "a dry run never closes a card");
    files[FACTORY_FILE] = JSON.stringify(train({ approval: { at: "t" } }));
    assert.deepEqual(at().approvedTrainCards, [42, 7]);
    delete files[FACTORY_FILE];
    files[LOCAL_FILE] = JSON.stringify(train({ approval: { at: "t" } }));
    assert.deepEqual(at().approvedTrainCards, [42, 7]);
    assert.equal(at().authoritative, false, "only this checkout's fallback copy");
    const override = readTrainState({
      repoRoot: "/repo",
      env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: "/o.json" },
      readFile: () => JSON.stringify(train({ approval: { at: "t" } })),
    });
    assert.equal(override.authoritative, true);
  });

  it("never lets a stale copy in this checkout outvote the factory's file", () => {
    // A release-train.mjs command run outside the factory checkout leaves a
    // copy there that nothing keeps current; the factory's own file wins,
    // whichever way they disagree.
    for (const [local, factory] of [
      [OFF, ON],
      [ON, OFF],
    ]) {
      const files = {
        [LOCAL_FILE]: JSON.stringify(local),
        [FACTORY_FILE]: JSON.stringify(factory),
      };
      const reads = [];
      const s = readTrainState({
        repoRoot: "/repo",
        readFile: (p) => {
          reads.push(p);
          return files[p];
        },
      });
      assert.equal(s.known, true);
      assert.equal(s.enabled, factory.enabled);
      assert.equal(s.path, FACTORY_FILE);
      assert.deepEqual(reads, [FACTORY_FILE], "the stale copy isn't even read");
    }
  });

  it("hands a merged card to the train in On Beta", async () => {
    const w = world({
      labels: [DRIVER_LABEL, "status:approved"],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
      trainState: ON,
    });
    const r = await w.driver.release(42, { to: "On Beta", note: "merged in #7" });
    assert.equal(r.column, "On Beta");
    assert.equal(w.card.status, "On Beta");
    assert.ok(w.issue.labels.includes("status:on-beta"));
    assert.ok(!w.issue.labels.includes("status:approved"));
    assert.ok(!w.issue.labels.includes(DRIVER_LABEL));
    const handback = w.comments.at(-1).body;
    assert.match(handback, /drafto-factory-session:handback/);
    assert.match(handback, /it waits for the release train/);
    // The factory's file first (absent here), then this checkout's.
    assert.deepEqual(w.trainReads, [
      `${FACTORY_CHECKOUT_ROOT}/logs/release-train.json`,
      "/repo/logs/release-train.json",
    ]);
    assert.ok(!w.calls.some((c) => c.startsWith("gh pr edit")), "a merged PR is left alone");
  });

  it("refuses On Beta for an unmerged PR or a train that is off or unreadable", async () => {
    const base = {
      labels: [DRIVER_LABEL],
      status: "Approved",
      comments: [planComment, approvedEntry],
    };
    const open = world({ ...base, pr: openPr(), trainState: ON });
    await assert.rejects(open.driver.release(42, { to: "On Beta", note: "x" }), /merged/);
    const off = world({ ...base, pr: merged(), trainState: OFF });
    await assert.rejects(off.driver.release(42, { to: "On Beta", note: "x" }), /train is off/);
    assert.equal(off.card.status, "Approved", "nothing moved");
    assert.ok(off.issue.labels.includes(DRIVER_LABEL));
    const unknown = world({ ...base, pr: merged() });
    await assert.rejects(
      unknown.driver.release(42, { to: "On Beta", note: "x" }),
      /can't be read .*pass --force/,
    );
    // The operator says the factory runs with FACTORY_TRAIN=1: --force.
    const r = await unknown.driver.release(42, { to: "On Beta", note: "x", force: true });
    assert.equal(r.column, "On Beta");
  });

  it("refuses On Beta for a PR merged into a branch other than main, unless --force", async () => {
    const base = {
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: openPr({ state: "MERGED", baseRefName: "release/x" }),
      comments: [planComment, approvedEntry],
      trainState: ON,
    };
    const viaRelease = world(base);
    await assert.rejects(
      viaRelease.driver.release(42, { to: "On Beta", note: "x" }),
      /merged into release\/x, not main/,
    );
    assert.equal(viaRelease.card.status, "Approved", "nothing moved");
    const viaMove = world(base);
    await assert.rejects(
      viaMove.driver.move(42, "On Beta", { note: "x" }),
      /can't move to On Beta: PR #7 was merged into release\/x, not main/,
    );
    noWrite(viaMove, "Approved");
    const forcedRelease = world(base);
    const r = await forcedRelease.driver.release(42, { to: "On Beta", note: "x", force: true });
    assert.equal(r.column, "On Beta");
    const forcedMove = world(base);
    const m = await forcedMove.driver.move(42, "On Beta", { note: "x", force: true });
    assert.equal(m.to, "On Beta");
  });

  it("refuses Releasing outright, --force or not", async () => {
    const w = world({
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
      trainState: ON,
    });
    await assert.rejects(
      w.driver.release(42, { to: "Releasing", note: "x", force: true }),
      /release train's own column/,
    );
    assert.equal(w.card.status, "Approved");
  });

  it("hands back a card already in Releasing (an approved train's card) in place", async () => {
    const w = world({
      labels: [DRIVER_LABEL],
      status: "Releasing",
      pr: merged(),
      comments: [planComment, approvedEntry],
      trainState: ON,
    });
    const r = await w.driver.release(42, { note: "looked into it" });
    assert.equal(r.column, "Releasing");
    assert.equal(w.card.status, "Releasing");
  });

  it("sends a merged card to Released only with the train off (or --force)", async () => {
    const base = {
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
    };
    const on = world({ ...base, trainState: ON });
    await assert.rejects(on.driver.release(42, { to: "Released", note: "x" }), /On Beta/);
    assert.equal(
      (await on.driver.release(42, { to: "Released", note: "x", force: true })).column,
      "Released",
    );
    for (const trainState of [OFF, null]) {
      const w = world({ ...base, trainState });
      assert.equal((await w.driver.release(42, { to: "Released", note: "x" })).column, "Released");
    }
  });

  it("keeps a merged card on the train when only a stale copy here says it's off", async () => {
    const base = {
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
      trainState: OFF,
      factoryTrainState: ON,
    };
    const train = await main(["train", "--json"], world(base).driver);
    assert.deepEqual((({ enabled, path }) => ({ enabled, path }))(JSON.parse(train.text)), {
      enabled: true,
      path: `${FACTORY_CHECKOUT_ROOT}/logs/release-train.json`,
    });
    // Only this checkout's copy: the train command says it may be stale,
    // whichever way it reads; the factory's own file needs no such caveat.
    for (const trainState of [ON, OFF]) {
      const copy = await main(["train"], world({ trainState }).driver);
      assert.match(copy.text, /this checkout's copy.*confirm with the operator/);
    }
    const factory = await main(["train"], world({ factoryTrainState: ON }).driver);
    assert.doesNotMatch(factory.text, /this checkout's copy/);
    const released = world(base);
    await assert.rejects(released.driver.release(42, { to: "Released", note: "x" }), /On Beta/);
    assert.equal(released.card.status, "Approved", "nothing moved");
    assert.ok(released.issue.labels.includes(DRIVER_LABEL));
    const onBeta = world(base);
    assert.equal((await onBeta.driver.release(42, { to: "On Beta", note: "x" })).column, "On Beta");
    // And the other way round: the factory says off, a stale copy here says on.
    const off = world({ ...base, trainState: ON, factoryTrainState: OFF });
    assert.equal((await off.driver.release(42, { to: "Released", note: "x" })).column, "Released");
  });

  it("refuses Released and On Beta while the factory's train state can't be parsed, unless --force", async () => {
    const base = {
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
      factoryTrainState: "{corrupt",
      trainState: OFF,
    };
    const released = world(base);
    await assert.rejects(
      released.driver.release(42, { to: "Released", note: "x" }),
      /can't be parsed/,
    );
    assert.equal(released.card.status, "Approved", "nothing moved");
    assert.equal(
      (await released.driver.release(42, { to: "Released", note: "x", force: true })).column,
      "Released",
    );
    const moved = world(base);
    await assert.rejects(moved.driver.move(42, "Released", { note: "x" }), /can't be parsed/);
    noWrite(moved, "Approved");
    const onBeta = world(base);
    await assert.rejects(onBeta.driver.release(42, { to: "On Beta", note: "x" }), (err) => {
      assert.match(err.message, /can't be parsed/);
      assert.doesNotMatch(err.message, /hand back to Released/);
      return true;
    });
    const json = JSON.parse((await main(["train", "--json"], world(base).driver)).text);
    assert.equal(json.known, false);
    assert.equal(json.unreadable, `${FACTORY_CHECKOUT_ROOT}/logs/release-train.json`);
    const text = await main(["train"], world(base).driver);
    assert.match(text.text, /exists but can't be parsed; check it on the Mac mini/);
  });

  it("reads the train's state only for On Beta and Released handbacks", async () => {
    const w = world({
      labels: [DRIVER_LABEL, "status:in-review"],
      status: "In Review",
      pr: openPr(),
      comments: [planComment, approvedEntry],
      trainState: ON,
    });
    await w.driver.release(42, { to: "Approved", note: "x" });
    assert.deepEqual(w.trainReads, []);
  });

  it("never moves a card into Releasing", async () => {
    const w = world({ labels: [DRIVER_LABEL], status: "Approved", pr: merged(), trainState: ON });
    await assert.rejects(
      w.driver.move(42, "Releasing", { note: "x" }),
      /release train's own column/,
    );
    assert.equal(w.card.status, "Approved");
    assert.ok(!w.calls.some((c) => c.startsWith("project set-status")));
    const ok = await w.driver.move(42, "On Beta", { note: "merged" });
    assert.equal(ok.to, "On Beta");
  });

  // `move` then `release` (which checks only the column the card is already
  // in) must not reach a column `release --to` would refuse.
  const noWrite = (w, from) => {
    assert.equal(w.card.status, from, "the board never moves");
    assert.ok(
      !w.calls.some((c) => /project set-status|issue (edit|comment)/.test(c)),
      "no board, label or log write",
    );
  };

  it("refuses to move a card with an unmerged PR into On Beta, where the train would collect it", async () => {
    for (const pr of [openPr(), null]) {
      const w = world({
        labels: [DRIVER_LABEL, "status:in-test"],
        status: "In Test",
        pr,
        trainState: ON,
      });
      await assert.rejects(
        w.driver.move(42, "On Beta", { note: "x" }),
        /can't move to On Beta: On Beta needs the PR on factory\/issue-42 merged/,
      );
      noWrite(w, "In Test");
    }
  });

  it("refuses to move a merged card into On Beta while the train is off or unreadable", async () => {
    for (const [trainState, why] of [
      [OFF, /train is off/],
      [null, /can't be read .*pass --force/],
    ]) {
      const w = world({ labels: [DRIVER_LABEL], status: "Approved", pr: merged(), trainState });
      await assert.rejects(w.driver.move(42, "On Beta", { note: "x" }), why);
      noWrite(w, "Approved");
    }
  });

  it("moves a merged card into On Beta with the train on, and release then hands it over", async () => {
    const w = world({
      labels: [DRIVER_LABEL, "status:approved"],
      status: "Approved",
      pr: merged(),
      comments: [planComment, approvedEntry],
      trainState: ON,
    });
    const r = await w.driver.move(42, "On Beta", { note: "merged in #7" });
    assert.deepEqual([r.from, r.to], ["Approved", "On Beta"]);
    assert.ok(w.issue.labels.includes("status:on-beta"));
    assert.equal((await w.driver.release(42, { note: "on the train" })).column, "On Beta");
    assert.ok(!w.issue.labels.includes(DRIVER_LABEL));
  });

  it("refuses to move a card past the train into Released, so release can't finish the bypass", async () => {
    for (const from of ["In Test", "Approved", "On Beta"]) {
      const w = world({
        labels: [DRIVER_LABEL],
        status: from,
        pr: merged(),
        comments: [planComment, approvedEntry],
        trainState: ON,
      });
      await assert.rejects(
        w.driver.move(42, "Released", { note: "x" }),
        /can't move to Released: the release train is on/,
        from,
      );
      noWrite(w, from);
      // Without the move, release from the card's real column refuses too.
      await assert.rejects(w.driver.release(42, { note: "x", to: "Released" }), /On Beta/);
    }
  });

  it("still moves into Released with the train off or unknown, or from Released", async () => {
    for (const [trainState, from] of [
      [OFF, "Approved"],
      [null, "Approved"],
      [ON, "Released"],
    ]) {
      const w = world({ labels: [DRIVER_LABEL], status: from, pr: merged(), trainState });
      assert.equal((await w.driver.move(42, "Released", { note: "x" })).to, "Released", from);
    }
  });

  it("lets --force through the train checks on a move, as on a release", async () => {
    const onBeta = world({ labels: [DRIVER_LABEL], status: "Approved", pr: merged() });
    assert.equal(
      (await onBeta.driver.move(42, "On Beta", { note: "x", force: true })).to,
      "On Beta",
      "train state unreadable; the operator says FACTORY_TRAIN=1",
    );
    const released = world({
      labels: [DRIVER_LABEL],
      status: "In Test",
      pr: merged(),
      trainState: ON,
    });
    assert.equal(
      (await released.driver.move(42, "Released", { note: "x", force: true })).to,
      "Released",
    );
  });

  it("reads the PR and the train only for a move into On Beta or Released", async () => {
    const w = world({ labels: [DRIVER_LABEL], status: "In Review", pr: openPr(), trainState: ON });
    for (const col of ["In Progress", "Blocked", "Approved"]) {
      await w.driver.move(42, col, { note: "x" });
    }
    assert.deepEqual(w.trainReads, []);
    assert.ok(!w.calls.some((c) => c.startsWith("gh pr ")), "no PR lookup");
  });

  it("never claims a Release issue", async () => {
    for (const force of [false, true]) {
      const w = world({ labels: [RELEASE_TRAIN_LABEL, "status:on-beta"], status: "On Beta" });
      await assert.rejects(w.driver.claim(42, { force }), /is a Release issue/);
      assert.ok(!w.issue.labels.includes(DRIVER_LABEL));
      assert.equal(w.comments.length, 0);
    }
  });

  it("never writes to a Release issue, --force or not: a forced move to Approved would release it", async () => {
    const attempts = {
      "move --force": (d) => d.move(42, "Approved", { note: "ship it", force: true }),
      move: (d) => d.move(42, "Approved", { note: "ship it" }),
      "log --force": (d) => d.log(42, { step: "tests", body: "x", force: true }),
      "log handback": (d) => d.log(42, { step: "handback", body: "x" }),
      "release --force": (d) => d.release(42, { to: "Approved", note: "x", force: true }),
      "plan --force": (d) => d.plan(42, { body: PLAN, force: true }),
      merge: (d) => d.merge(42, {}),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      // A driver label on it (added by hand) changes nothing.
      const w = world({
        labels: [RELEASE_TRAIN_LABEL, DRIVER_LABEL, "status:on-beta"],
        status: "On Beta",
        pr: openPr(),
      });
      await assert.rejects(attempt(w.driver), /#42 is a Release issue/, name);
      assert.equal(w.card.status, "On Beta", `${name}: the board never moves`);
      assert.ok(
        !w.calls.some((c) => /issue (edit|comment)|pr edit|--method PUT/.test(c)),
        `${name}: no write`,
      );
      assert.equal(w.comments.length, 0, name);
    }
  });

  it("reports the train in status and the train command", async () => {
    const w = world({ labels: [DRIVER_LABEL], trainState: ON });
    const st = await w.driver.status(42);
    assert.deepEqual(st.releaseTrain, {
      known: true,
      enabled: true,
      path: "/repo/logs/release-train.json",
      releaseIssue: 950,
    });
    const on = await main(["train"], w.driver);
    assert.equal(on.code, 0);
    assert.match(
      on.text,
      /release train on .*open Release issue #950.*--to "On Beta"; no post-merge betas/,
    );
    const json = await main(["train", "--json"], w.driver);
    assert.equal(JSON.parse(json.text).enabled, true);
    const off = await main(["train"], world({ trainState: OFF }).driver);
    assert.match(off.text, /release train off .*the old flow/);
    const unknown = await main(["train"], world().driver);
    assert.match(unknown.text, /state not found .*ask the operator whether FACTORY_TRAIN=1/);
  });
});

describe("CLI", () => {
  const stubDriver = (over) => ({
    spec: async () => ({
      issue: 1,
      missing: "What",
      override: "",
      spec: { affectedPlatforms: [] },
    }),
    ...over,
  });

  it("exits 1 when the spec gate fails", async () => {
    const r = await main(["spec", "1"], stubDriver());
    assert.equal(r.code, 1);
    assert.match(r.text, /missing "What"/);
  });

  it("validates its arguments", async () => {
    await assert.rejects(main(["spec", "x"], stubDriver()), /issue number/);
    await assert.rejects(main(["nope", "1"], stubDriver()), /Usage/);
    await assert.rejects(main(["move", "1", "Ready"], stubDriver()), /--note/);
  });
});

describe("CodeRabbit round 1 (PR #888)", () => {
  it("lets the earliest claim since the last handback win a race", async () => {
    const rival = entry("claim", "zz", 10);
    const w = world({ labels: [], comments: [rival] });
    await assert.rejects(w.driver.claim(42), /lost a claim race.*u10/);
    assert.deepEqual(
      w.comments.map((c) => c.id),
      [10],
      "the loser withdraws its entry",
    );
    // A claim from before the last handback doesn't count.
    const w2 = world({ labels: [], comments: [rival, entry("handback", "", 11)] });
    assert.equal((await w2.driver.claim(42)).already, false);
  });

  it("finishes an interrupted board setup on --resume", async () => {
    const w = world({ labels: [DRIVER_LABEL], onBoard: false });
    const r = await w.driver.claim(42, { resume: true });
    assert.equal(r.addedToBoard, true);
    assert.equal(r.status, "Ready");
    assert.ok(w.issue.labels.includes("status:ready"));
  });

  it("reads local paths unquoted, and fails parity when git fails", async () => {
    const w = world();
    const r = await w.driver.parity(42);
    assert.equal(r.files, 2);
    assert.equal(r.violation, "", "apps/web/café.ts counts as a web change");
    for (const gitFail of ["diff", "ls-files"]) {
      await assert.rejects(
        world({ gitFail }).driver.parity(42),
        new RegExp(`git ${gitFail} failed`),
      );
    }
  });

  it("counts unresolved threads on every page", async () => {
    const w = world({
      labels: [DRIVER_LABEL],
      pr: openPr(),
      threadPages: [[{ isResolved: true }], [{ isResolved: false }]],
    });
    const r = await w.driver.gates(42);
    const t = r.checks.find((c) => c.name === "review threads resolved");
    assert.equal(t.ok, false);
    assert.equal(t.detail, "1 unresolved");
  });

  it("stops when the refs can't be refreshed", async () => {
    for (const gitFail of ["fetch", "cat-file"]) {
      const r = await world({ pr: openPr(), gitFail }).driver.gates(42);
      assert.equal(r.ok, false);
      assert.equal(r.checks.at(-1).name, "refs up to date");
    }
  });

  it("requires the session's approval of the PR's current SQL", async () => {
    const files = ["apps/web/x.ts", "supabase/migrations/20261101000000_x.sql"];
    const labelled = openPr({ labels: ["migration-approved"] });
    const check = async (comments) =>
      (await world({ pr: labelled, prFiles: files, comments }).driver.gates(42)).checks.find(
        (c) => c.name === "migration SQL approved in session",
      );
    assert.equal((await check([])).ok, false, "a label without a recorded approval");
    assert.equal(
      (await check([entry("migration-approved", "pr7-feedfacecafebeef-a", 1)])).ok,
      true,
    );
    // Approved A (the current SQL), then B: the latest approval is B.
    assert.equal(
      (
        await check([
          entry("migration-approved", "pr7-feedfacecafebeef-a", 1),
          entry("migration-approved", "pr7-1111111111111111-b", 2),
        ])
      ).ok,
      false,
    );
    // An approval for another PR on the issue doesn't count.
    assert.equal(
      (await check([entry("migration-approved", "pr8-feedfacecafebeef-a", 1)])).ok,
      false,
    );
  });

  it("fails the gates when the head moves while they run", async () => {
    const r = await world({ pr: openPr(), headAfter: "c".repeat(40) }).driver.gates(42);
    const h = r.checks.find((c) => c.name === "head unchanged while checking");
    assert.equal(h.ok, false);
    assert.equal(r.ok, false);
  });

  it("logs a changed gate result on the same head", async () => {
    const w = world({
      labels: [DRIVER_LABEL],
      pr: openPr(),
      checks: [{ name: "ci", bucket: "pending" }],
    });
    await w.driver.gates(42, { logResult: true });
    assert.match(w.comments.at(-1).body, /blocked/);
    w.pr.labels = [];
    const passing = world({ labels: [DRIVER_LABEL], pr: openPr(), comments: w.comments });
    await passing.driver.gates(42, { logResult: true });
    assert.match(passing.comments.at(-1).body, /all gates pass/);
    assert.equal(passing.comments.length, w.comments.length + 1);
  });

  it("merges pinned to the gated head, and only when the gates pass", async () => {
    const w = world({ labels: [DRIVER_LABEL], pr: openPr() });
    const r = await w.driver.merge(42);
    assert.deepEqual(w.merges, [["merge_method=squash", `sha=${HEAD}`]]);
    assert.equal(r.mergeSha, "b".repeat(40));
    assert.match(w.comments.at(-1).body, /drafto-factory-session:merged:bbbbbbbbbbbb/);

    const red = world({
      labels: [DRIVER_LABEL],
      pr: openPr(),
      checks: [{ name: "ci", bucket: "fail" }],
    });
    await assert.rejects(
      red.driver.merge(42),
      /gates failed \(required CI green\); nothing merged/,
    );
    assert.deepEqual(red.merges, []);

    const moved = world({
      labels: [DRIVER_LABEL],
      pr: openPr(),
      mergeResponse: { code: 1, body: { message: "Head branch was modified" } },
    });
    await assert.rejects(moved.driver.merge(42), /refused the merge.*Head branch was modified/);
  });

  it("runs the hosted-config gate alone before a beta", async () => {
    const hold = await world({ pr: openPr(), hostedConfigCode: 3 }).driver.hostedConfig(42);
    assert.equal(hold.ok, false);
    assert.match(hold.detail, /^hold/);
    assert.equal((await world({ pr: openPr() }).driver.hostedConfig(42)).ok, true);
    const r = await main(
      ["hosted-config", "42"],
      world({ pr: openPr(), hostedConfigCode: 4 }).driver,
    );
    assert.equal(r.code, 1);
  });

  it("needs the gate's approval before handing a card past it", () => {
    const plan = entry("plan", "", 1);
    const approvedPlan = entry("plan-approved", "", 2);
    assert.match(approvalBlocker("In Progress", "Plan Review", [plan]), /gate 1/);
    assert.equal(approvalBlocker("In Progress", "Plan Review", [plan, approvedPlan]), "");
    assert.match(
      approvalBlocker("In Progress", "Plan Review", [plan, approvedPlan, entry("replan", "", 3)]),
      /gate 1/,
      "a replan after the approval needs a new one",
    );
    assert.match(approvalBlocker("Approved", "In Test", []), /gate 2/);
    assert.equal(approvalBlocker("Approved", "In Test", [entry("approved", "", 4)]), "");
    assert.match(
      approvalBlocker("Approved", "In Test", [entry("approved", "", 4), entry("revision", "", 5)]),
      /gate 2/,
    );
    assert.equal(approvalBlocker("Approved", "Approved", []), "", "already past the gate");
    assert.equal(approvalBlocker("Plan Review", "Plan Review", []), "");
  });

  it("refuses to hand back In Progress without the plan approved", async () => {
    const w = world({ labels: [DRIVER_LABEL], status: "Plan Review", comments: [planComment] });
    await assert.rejects(w.driver.release(42, { to: "In Progress", note: "x" }), /gate 1/);
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
  });

  it("reconciles the status label even when the column already matches", async () => {
    const w = world({
      labels: [DRIVER_LABEL, "status:in-test"],
      status: "Approved",
      pr: openPr(),
      comments: [planComment],
    });
    await w.driver.release(42, { note: "retry after a failed label swap" });
    assert.ok(w.issue.labels.includes("status:approved"));
    assert.ok(!w.issue.labels.includes("status:in-test"));
  });

  it("refuses to hand back a migration approval for older SQL", async () => {
    const w = world({
      labels: [DRIVER_LABEL],
      status: "Approved",
      pr: openPr({ labels: ["migration-approved"] }),
      comments: [planComment, entry("migration-approved", "pr7-0000000000000000-a", 9)],
    });
    await assert.rejects(
      w.driver.release(42, { note: "x" }),
      /SQL changed since the operator approved it/,
    );
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
  });

  it("posts a handback log a failed release left out, without other writes", async () => {
    const w = world({ labels: [], status: "In Test", comments: [entry("claim", "n0", 1)] });
    const r = await w.driver.release(42, { note: "log retry" });
    assert.equal(r.logOnly, true);
    assert.match(w.comments.at(-1).body, /drafto-factory-session:handback/);
    assert.ok(
      !w.calls.some((c) => c.startsWith("project set-status") || c.startsWith("gh issue edit")),
    );
    // Once logged, a second retry is refused.
    await assert.rejects(w.driver.release(42, { note: "again" }), /isn't claimed/);
  });
});

describe("CodeRabbit round 2 (PR #888)", () => {
  it("reconciles the status label on --resume when the column is already set", async () => {
    const w = world({ labels: [DRIVER_LABEL, "status:in-test"], status: "Approved" });
    await w.driver.claim(42, { resume: true });
    assert.ok(w.issue.labels.includes("status:approved"));
    assert.ok(!w.issue.labels.includes("status:in-test"));
  });

  it("withdraws a claim that a handback overtook", async () => {
    // Our claim posts, then a release's handback entry lands after it.
    let fired = false;
    const w = world({
      labels: [],
      afterPost: (wd, body) => {
        if (!fired && body.includes("drafto-factory-session:claim")) {
          fired = true;
          wd.comments.push({ ...entry("handback", "", 999), id: 999 });
        }
      },
    });
    await assert.rejects(w.driver.claim(42), /couldn't confirm the claim/);
    assert.ok(
      !w.comments.some((c) => c.body.includes("drafto-factory-session:claim")),
      "entry withdrawn",
    );
  });

  it("withdraws the handback entry when the label can't come off", async () => {
    const w = world({ labels: [DRIVER_LABEL], status: "Ready", removeLabelFails: true });
    await assert.rejects(w.driver.release(42, { note: "x" }), /entry was withdrawn/);
    assert.ok(w.issue.labels.includes(DRIVER_LABEL));
    assert.ok(!w.comments.some((c) => c.body.includes("drafto-factory-session:handback")));
  });

  it("records a migration approval before labelling, and never labels without the record", async () => {
    const w = world({ labels: [DRIVER_LABEL], pr: openPr() });
    await w.driver.approveMigration(42);
    const logAt = w.calls.findIndex((c) => c.startsWith("gh issue comment"));
    const labelAt = w.calls.findIndex((c) => c.includes("--add-label migration-approved"));
    assert.ok(logAt !== -1 && logAt < labelAt);

    const failing = world({ labels: [DRIVER_LABEL], pr: openPr(), commentFails: true });
    await assert.rejects(failing.driver.approveMigration(42), /issue comment failed/);
    assert.ok(!(failing.pr.labels ?? []).includes("migration-approved"));
  });
});
