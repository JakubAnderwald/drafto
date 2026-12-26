// The release train's orchestrator (scripts/lib/release-train.mjs), driven
// state by state against a fake world: git history, GitHub issues and
// comments, the factory board, Vercel, the version-bump PRs and the candidate
// lanes' processes. Nothing here touches the network, a store or Vercel.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runNext,
  createContext,
  recordDispatch,
  recordStoreLane,
  bootstrap,
  retryTrain,
  resetTrain,
  haltAndroid,
  queueApplePhased,
  promoteWebNow,
  unstageWeb,
  parseSkipRoots,
  main,
  DRIFT_CHECK_MS,
  WEB_FALLBACK_AFTER_MS,
  createGitRepo,
  createGithub,
  unreleasedCommits,
  _setExecFileForTests,
} from "../lib/release-train.mjs";
import {
  emptyTrain,
  emptyTrainState,
  loadTrainState,
  saveTrainState,
} from "../lib/release-train-state.mjs";
import {
  parseKnobs,
  markerFor,
  releasedMarker,
  BODY_MARKER,
  trainFilesFromCommits,
} from "../lib/release-train-decide.mjs";
import { hermeticEnv } from "./helpers/hermetic-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "lib", "release-train.mjs");
const MIN = 60_000;
const HOUR = 60 * MIN;
const hex = (i) => i.toString(16).padStart(40, "0");
const T0 = Date.parse("2026-11-28T12:00:00.000Z");

// A temp dir removed when test <t> ends, passed or failed.
function tempDir(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function globRe(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
}

// ── The fake world ──────────────────────────────────────────────────────────

function makeWorld() {
  const w = {
    now: T0,
    history: [],
    tags: new Map(),
    tagOrder: [],
    pushedTags: [],
    issues: new Map(),
    nextIssue: 900,
    comments: new Map(),
    nextComment: 1,
    posted: [],
    edits: [],
    closed: [],
    created: [],
    board: new Map(),
    columns: new Set([
      "Backlog",
      "Ready",
      "Approved",
      "On Beta",
      "Releasing",
      "Released",
      "Blocked",
    ]),
    moves: [],
    moveFails: new Set(),
    labelsRemoved: [],
    support: new Map(),
    deployments: new Map(),
    autoAssign: false,
    prodSha: null,
    promotes: [],
    promoteResult: null,
    ensureCalls: [],
    vercelThrows: null,
    bumpOpens: [],
    bumpMerges: [],
    bumpChecks: new Map(),
    bumpOpenThrows: null,
    bumpMergeThrows: null,
    ci: "green",
    alive: new Set(),
    files: new Map(),
    mtimes: new Map(),
    killed: [],
    fetches: 0,
    saves: 0,
    // Paths git reports absent at any ref (fileExists), and paths whose read
    // fails like a git error (showFile).
    deletedFiles: new Set(),
    showFileThrows: new Set(),
    // Commit → the PR that merged it ({number, headSha, labels}), PR → its
    // head's prHeadFiles answer, and PR → when it got its label.
    prs: new Map(),
    prHeads: new Map(),
    labelledAt: new Map(),
    prReads: 0,
    prThrows: 0,
  };
  w.commit = (c = {}) => {
    const sha = c.sha ?? hex(w.history.length + 1);
    w.history.push({
      files: [],
      body: "",
      subject: "chore: something",
      time: Math.floor((w.now - 3 * HOUR) / 1000),
      versions: null,
      ...c,
      sha,
    });
    return sha;
  };
  w.base = w.commit({ versions: { mobile: "1.7.1", desktop: "0.5.1" }, subject: "base" });
  w.head = () => w.history[w.history.length - 1].sha;
  w.idx = (sha) => w.history.findIndex((c) => c.sha === sha);
  w.range = (base, head) => {
    const a = w.idx(base);
    const b = w.idx(head);
    if (a < 0 || b < 0) throw new Error(`unknown commit ${base} / ${head}`);
    return w.history.slice(Math.min(a, b) + 1, Math.max(a, b) + 1);
  };
  w.tag = (name, sha) => {
    w.tags.set(name, sha);
    w.tagOrder.unshift(name);
  };
  w.addIssue = (n, { title = `issue ${n}`, labels = [], state = "OPEN", status = null } = {}) => {
    w.issues.set(n, { number: n, title, body: "", state, labels: [...labels] });
    if (status) w.board.set(n, { itemId: `I${n}`, status });
  };
  w.addCard = (n, title = `card ${n}`) => w.addIssue(n, { title, status: "On Beta" });
  w.status = (n) => w.board.get(n)?.status ?? null;
  w.drag = (n, status) => {
    w.board.get(n).status = status;
  };
  w.commentsOn = (n) => w.comments.get(n) ?? [];
  w.ownerComment = (n, body, assoc = "OWNER") => {
    const list = w.comments.get(n) ?? [];
    list.push({ id: w.nextComment++, body, authorAssociation: assoc });
    w.comments.set(n, list);
  };
  return w;
}

function depsFor(w) {
  const versionAt = (ref, app) => {
    let v = null;
    for (const c of w.history.slice(0, w.idx(ref) + 1)) if (c.versions?.[app]) v = c.versions[app];
    return v;
  };
  return {
    now: () => w.now,
    repoRoot: "/repo",
    repo: {
      fetchMain: async () => {
        w.fetches++;
        w.onFetch?.(w.fetches);
      },
      fetchTags: async () => {},
      revParse: async (ref) => (ref === "origin/main" ? w.head() : w.idx(ref) >= 0 ? ref : null),
      commitTime: async (ref) => w.history[w.idx(ref === "origin/main" ? w.head() : ref)].time,
      diffNames: async (base, head) =>
        base === head ? [] : [...new Set(w.range(base, head).flatMap((c) => c.files))],
      diffAddedNames: async (base, head, pathspec) =>
        base === head
          ? []
          : [
              ...new Set(
                w.range(base, head).flatMap((c) => c.files.filter((f) => f.startsWith(pathspec))),
              ),
            ],
      commits: async (base, head) =>
        w
          .range(base, head)
          .reverse()
          .map((c) => ({ sha: c.sha, body: `${c.subject}\n\n${c.body}`, files: c.files })),
      revListSet: async (base, head) =>
        new Set(base === head ? [] : w.range(base, head).map((c) => c.sha)),
      subjects: async (base, head, paths) =>
        base === head
          ? []
          : w
              .range(base, head)
              .filter((c) => c.files.some((f) => paths.some((p) => f.startsWith(p))))
              .map((c) => c.subject),
      revList: async (head, n) =>
        w.history
          .slice(0, w.idx(head) + 1)
          .reverse()
          .slice(0, n)
          .map((c) => c.sha),
      showFile: async (ref, file) => {
        const at = ref === "origin/main" ? w.head() : ref;
        if (w.showFileThrows.has(file)) throw new Error(`fatal: unable to read ${file} at ${at}`);
        if (!file.endsWith("package.json")) {
          // Any other file: its content as of the last commit touching it.
          const c = w.history
            .slice(0, w.idx(at) + 1)
            .reverse()
            .find((x) => x.files.includes(file));
          if (!c) throw new Error(`fatal: path '${file}' does not exist in '${at}'`);
          return c.contents?.[file] ?? `${file} as of ${c.sha}`;
        }
        const app = file.includes("mobile") ? "mobile" : "desktop";
        return `{\n  "name": "@drafto/${app}",\n  "version": "${versionAt(at, app)}"\n}\n`;
      },
      fileExists: async (ref, file) => {
        const at = ref === "origin/main" ? w.head() : ref;
        if (w.deletedFiles.has(file)) return false;
        return w.history.slice(0, w.idx(at) + 1).some((c) => c.files.includes(file));
      },
      tagsPointingAt: async (sha, pattern) =>
        [...w.tags].filter(([t, s]) => s === sha && globRe(pattern).test(t)).map(([t]) => t),
      tagsNewestFirst: async (pattern) => w.tagOrder.filter((t) => globRe(pattern).test(t)),
      tagCommit: async (tag) => w.tags.get(tag) ?? null,
      isAncestor: async (a, b) => w.idx(a) >= 0 && w.idx(a) <= w.idx(b),
      // A linear history: the older of the two.
      mergeBase: async (a, b) =>
        w.idx(a) < 0 || w.idx(b) < 0 ? null : w.history[Math.min(w.idx(a), w.idx(b))].sha,
      landings: async (base, head, paths) =>
        w
          .range(base, head)
          .filter((c) => c.files.some((f) => paths.some((p) => f.startsWith(p))))
          .map((c) => c.sha)
          .reverse(),
      prHeadFiles: async ({ number }) => w.prHeads.get(number),
      createTag: async (name, sha) => {
        if (w.tags.has(name) && w.tags.get(name) !== sha) throw new Error(`tag ${name} elsewhere`);
        w.tag(name, sha);
        return true;
      },
      pushTags: async (names) => {
        w.pushedTags.push(...names);
      },
    },
    github: {
      openIssuesWithLabel: async (label) =>
        [...w.issues.values()]
          .filter((i) => i.state === "OPEN" && i.labels.includes(label))
          .map((i) => ({ number: i.number, title: i.title })),
      createIssue: async ({ title, body, labels, project }) => {
        const n = w.nextIssue++;
        w.issues.set(n, { number: n, title, body, state: "OPEN", labels: [...labels] });
        if (project) w.board.set(n, { itemId: `I${n}`, status: "Backlog" });
        w.created.push({ n, title, labels, project });
        return n;
      },
      editBody: async (n, body) => {
        // w.bodyThrows: that many body edits fail first (a GitHub API error).
        if (w.bodyThrows > 0) {
          w.bodyThrows--;
          throw new Error(`HTTP 502 editing #${n}'s body`);
        }
        w.issues.get(n).body = body;
        w.edits.push(n);
      },
      comment: async (n, body) => {
        if (w.commentThrows?.has(n)) throw new Error(`HTTP 500 on #${n}`);
        const list = w.comments.get(n) ?? [];
        list.push({ id: w.nextComment++, body, authorAssociation: "OWNER" });
        w.comments.set(n, list);
        w.posted.push({ issue: n, body });
      },
      comments: async (n) => [...(w.comments.get(n) ?? [])],
      issue: async (n) => {
        const i = w.issues.get(n);
        return i ? { number: n, title: i.title, state: i.state, labels: [...i.labels] } : null;
      },
      close: async (n) => {
        w.issues.get(n).state = "CLOSED";
        w.closed.push(n);
      },
      swapLabels: async (n, add, remove) => {
        // One failed swap per issue listed (a GitHub API error).
        if (w.labelThrows?.has(n)) {
          w.labelThrows.delete(n);
          throw new Error(`HTTP 502 editing #${n}`);
        }
        const i = w.issues.get(n);
        i.labels = [...i.labels.filter((l) => !remove.includes(l) && l !== add), add];
        (w.labelSwaps ??= []).push([n, add, [...remove]]);
      },
      removeLabel: async (n, label) => {
        const i = w.issues.get(n);
        i.labels = i.labels.filter((l) => l !== label);
        w.labelsRemoved.push([n, label]);
      },
      supportIssues: async () => w.support,
      mergedPr: async (sha) => {
        w.prReads++;
        // w.prThrows: that many reads fail first (a GitHub API error).
        if (w.prThrows > 0) {
          w.prThrows--;
          throw new Error("HTTP 502 reading a commit's PRs");
        }
        return w.prs.get(sha) ?? null;
      },
      labelledAt: async (n) => w.labelledAt.get(n) ?? null,
    },
    board: {
      itemsInStatus: async (status) =>
        [...w.board]
          .filter(([, it]) => it.status === status)
          .map(([n, it]) => ({
            itemId: it.itemId,
            issueNumber: n,
            title: w.issues.get(n)?.title ?? "",
            labels: w.issues.get(n)?.labels ?? [],
          })),
      itemFor: async (n) => {
        const it = w.board.get(n);
        if (it) return { itemId: it.itemId, contentId: `C${n}`, status: it.status };
        return w.issues.has(n) ? { itemId: null, contentId: `C${n}`, status: null } : null;
      },
      setStatus: async (itemId, status) => {
        const n = Number(String(itemId).slice(1));
        // One failed move per status listed (a board API error).
        if (w.moveFails.has(status)) {
          w.moveFails.delete(status);
          throw new Error(`GraphQL: board unavailable (moving #${n} to ${status})`);
        }
        w.board.get(n).status = status;
        w.moves.push([n, status]);
      },
      add: async (contentId) => {
        const n = Number(String(contentId).slice(1));
        w.board.set(n, { itemId: `I${n}`, status: null });
        return `I${n}`;
      },
      hasStatus: async (name) => w.columns.has(name),
    },
    vercel: {
      findProductionDeploymentForSha: async (sha) => {
        if (w.vercelThrows) throw new Error(w.vercelThrows);
        return w.deployments.get(sha) ?? null;
      },
      promote: async (id, { dryRun = false } = {}) => {
        w.promotes.push({ id, dryRun });
        const r = w.promoteResult ?? { ok: true, status: 201 };
        if (r.ok && !dryRun) {
          const dep = [...w.deployments.values()].find((d) => d.id === id);
          w.prodSha = dep?.sha ?? w.prodSha;
        }
        return r;
      },
      ensureStaged: async ({ dryRun = false } = {}) => {
        w.ensureCalls.push(dryRun);
        if (!w.autoAssign) return { wasOn: false, isOn: false };
        if (!dryRun) w.autoAssign = false;
        return { wasOn: true, isOn: Boolean(dryRun) };
      },
      currentProductionSha: async () => w.prodSha,
      currentProduction: async () => ({
        sha: w.prodSha,
        deploymentId: w.prodDeploymentId ?? "dpl_live",
      }),
      setAutoAssign: async (value) => {
        (w.autoAssignSets ??= []).push(value);
        w.autoAssign = value;
        return { autoAssignCustomDomains: value };
      },
      getProject: async () => ({
        autoAssignCustomDomains: w.autoAssign,
        productionDeploymentId: "dpl_live",
        productionSha: w.prodSha,
      }),
    },
    version: {
      openBumpPr: async (args) => {
        w.bumpOpens.push(args);
        if (w.bumpOpenThrows) throw new Error(w.bumpOpenThrows);
        const title = `chore(release): ${Object.entries(args.bumps)
          .map(([a, v]) => `${a} ${v}`)
          .join(", ")}`;
        if (args.dryRun) return { number: null, url: null, headSha: null, title, dryRun: true };
        return {
          number: 500 + w.bumpOpens.length,
          headSha: hex(0xb000 + w.bumpOpens.length),
          title,
        };
      },
      checkBumpPr: async (pr) =>
        w.bumpChecks.get(pr) ?? {
          number: pr,
          state: "OPEN",
          ready: false,
          requiredChecks: "pending",
          checksDetail: "ci: pending",
          openThreads: 0,
          diffOk: true,
          refsOk: true,
          mergeable: null,
          headSha: hex(0xb001),
        },
      mergeBumpPr: async (pr, headSha, { expect }) => {
        w.bumpMerges.push({ pr, headSha, expect });
        if (w.bumpMergeThrows) throw new Error(w.bumpMergeThrows);
        const sha = w.commit({
          subject: "chore(release): bump",
          files: Object.keys(expect).map((a) => `apps/${a}/package.json`),
          versions: expect,
        });
        return { number: pr, merged: true, mergeSha: sha, headSha, branchDeleted: true };
      },
    },
    mainCi: async () => w.ci,
    runner: {
      livePid: () => w.runnerPid ?? null,
      factoryPaused: async () => w.factoryPaused ?? true,
    },
    proc: {
      isPidAlive: (pid) => w.alive.has(pid),
      killGroup: async (pid) => {
        w.killed.push(pid);
        w.alive.delete(pid);
      },
      exists: (p) => w.files.has(p),
      mtimeMs: (p) => w.mtimes.get(p) ?? null,
      readText: (p) => w.files.get(p),
      readTail: (p) => w.files.get(p),
    },
  };
}

function ctxFor(w, env = {}, { noRoot = false, opsOnly = false, skipRoots = [] } = {}) {
  return createContext({
    deps: depsFor(w),
    knobs: parseKnobs({ FACTORY_TRAIN: "1", ...env }),
    noRoot,
    opsOnly,
    skipRoots,
    save: async () => {
      w.saves++;
    },
    logDir: "/logs/release-train",
  });
}

async function step(w, state, env = {}, opts = {}) {
  const ctx = ctxFor(w, env, opts);
  const action = await runNext(state, ctx);
  return { action, logs: ctx.logs };
}

// Steps until something other than `continue` comes back.
async function settle(w, state, env = {}, opts = {}) {
  const dids = [];
  for (let i = 0; i < 20; i++) {
    const r = await step(w, state, env, opts);
    if (r.action?.type !== "continue") return { ...r, dids };
    dids.push(r.action.did);
  }
  throw new Error(`no settle: ${dids.join(" → ")}`);
}

function bootState(w) {
  const s = emptyTrainState();
  s.bootstrapped = true;
  s.enabled = true;
  s.lastProd = {
    web: { sha: w.base, deploymentId: "dpl_old", at: null },
    mobile: { version: "1.7.0", sha: w.base, iosBuild: 80, androidVersionCode: 88, at: null },
    desktop: { version: "0.5.0", sha: w.base, macosBuild: 100, at: null },
  };
  return s;
}

const result = (obj) => `noise\nDRAFTO_RESULT ${JSON.stringify(obj)}\n`;

// `log`: the lane's raw output instead of a DRAFTO_RESULT line (a refusal).
async function record(w, state, { op, platform, rc = 0, res = null, log = null, id, env = {} }) {
  const ctx = ctxFor(w, env);
  const out = await recordStoreLane(state, ctx, {
    op,
    platform,
    rc,
    logText: log ?? (res ? result(res) : ""),
    logPath: "/logs/x.log",
    id,
  });
  return { ...out, logs: ctx.logs };
}

async function dispatched(w, state, lane, { pid, rc = null } = {}) {
  const logPath = `/logs/release-train/beta-lane-${lane}-k.log`;
  const out = {
    dispatched: [{ id: lane, pid, logPath, exitPath: `${logPath}.exit` }],
    failed: [],
    skipped: [],
  };
  w.alive.add(pid);
  w.mtimes.set(logPath, w.now);
  await recordDispatch(state, ctxFor(w), { lane, output: out, sha: state.train.cutSha });
  if (rc != null) w.files.set(`${logPath}.exit`, `${rc}\n`);
  return logPath;
}

// A world with mobile + desktop + web changes, one card and one support fix.
function shippingWorld() {
  const w = makeWorld();
  w.addCard(40, "feat card");
  w.support.set(50, { title: "crash on open", state: "closed", stateReason: "completed" });
  w.commit({
    subject: "fix: crash on open",
    body: "Fixes #50",
    files: ["apps/mobile/src/a.ts"],
  });
  w.commit({ subject: "fix: card", files: ["apps/desktop/src/b.ts", "apps/web/src/c.ts"] });
  return w;
}

// Drives a world to the ready state; returns the cut sha.
async function toReady(w, state, env = {}) {
  await settle(w, state, env);
  assert.equal(state.train.state, "building");
  const sha = state.train.cutSha;
  w.deployments.set(sha, { id: "dpl_new", url: "drafto-new.vercel.app", state: "READY", sha });
  await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
  await dispatched(w, state, "desktop", { pid: 222, rc: 0 });
  w.tag("mobile@1.7.1+ios.92", sha);
  w.tag("mobile@1.7.1+android.95", sha);
  w.tag("desktop@0.5.1+112", sha);
  await settle(w, state, env);
  assert.equal(state.train.state, "ready");
  return sha;
}

// ── Preconditions ───────────────────────────────────────────────────────────

describe("next: preconditions", () => {
  it("does nothing while the train is off", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    const ctx = createContext({ deps: depsFor(w), knobs: parseKnobs({}) });
    assert.equal(await runNext(state, ctx), null);
    assert.match(ctx.logs.join("\n"), /off/);
    assert.equal(w.created.length, 0);
    assert.equal(w.ensureCalls.length, 0, "not even the Vercel drift check");
  });

  it("tells the operator to bootstrap first", async () => {
    const w = shippingWorld();
    const { action, logs } = await step(w, emptyTrainState());
    assert.equal(action, null);
    assert.match(
      logs.join("\n"),
      /not bootstrapped: run `node scripts\/lib\/release-train\.mjs bootstrap/,
    );
    assert.equal(w.created.length, 0);
  });

  it("logs a bad knob and carries on with the default", async () => {
    const w = makeWorld();
    const { logs } = await step(w, bootState(w), { FACTORY_TRAIN_QUIET_MIN: "x" });
    assert.match(logs[0], /WARNING: invalid FACTORY_TRAIN_QUIET_MIN/);
  });
});

// ── Opening a train ─────────────────────────────────────────────────────────

describe("next: opening a train", () => {
  it("opens nothing when nothing is unreleased", async () => {
    const w = makeWorld();
    w.commit({ files: ["scripts/factory-agent.sh", "docs/x.md"] });
    const { action, logs } = await step(w, bootState(w));
    assert.equal(action, null);
    assert.match(logs.join("\n"), /nothing unreleased/);
    assert.equal(w.created.length, 0);
  });

  it("opens the Release issue on the board in On Beta, labelled release-train", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    const { action } = await step(w, state);
    assert.deepEqual(action, { type: "continue", did: "opened release train #900" });
    assert.deepEqual(w.created, [
      {
        n: 900,
        title: "Release train — 2026-11-28",
        labels: ["release-train"],
        project: "Drafto Factory",
      },
    ]);
    assert.equal(w.status(900), "On Beta");
    assert.equal(state.train.issue, 900);
    assert.equal(state.train.state, "collecting");
    assert.deepEqual(state.train.cards, [40]);
    assert.deepEqual(state.train.supportIssues, [50]);
    assert.deepEqual(state.train.supportPlatforms[50], ["mobile"]);
    assert.deepEqual(state.train.platforms, { web: true, mobile: true, desktop: true });
    assert.ok(w.issues.get(900).body.startsWith(BODY_MARKER));
  });

  it("leaves a card an interactive session still drives out of the train", async () => {
    const w = shippingWorld();
    w.addIssue(41, { title: "driven", labels: ["driver:interactive"], status: "On Beta" });
    const state = bootState(w);
    await step(w, state);
    assert.deepEqual(state.train.cards, [40], "#41 waits until the session hands it over");
  });

  // ADR-0116: cards with nothing to ship close without a Release issue.
  it("closes out cards alone without opening a Release issue, and never counts one as a card", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.commit({ files: ["scripts/factory-agent.sh", "docs/x.md"] });
    w.addIssue(899, { labels: ["release-train"], state: "CLOSED", status: "On Beta" });
    const state = bootState(w);
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.equal(state.train, null);
    assert.equal(w.created.length, 0, "no Release issue just to close it");
    assert.equal(w.status(41), "Released");
    assert.equal(w.issues.get(41).state, "CLOSED");
    assert.equal(w.commentsOn(41).length, 1);
    assert.match(w.commentsOn(41)[0].body, /No app changes are waiting for a release/);
    assert.equal(w.status(899), "On Beta", "the closed Release issue is no card");
    assert.equal(w.issues.get(899).state, "CLOSED");
    assert.match(r.logs.join("\n"), /#41 has no app changes to ship; closed out to Released/);
    const again = await step(w, state);
    assert.equal(again.action, null);
    assert.equal(w.commentsOn(41).length, 1, "nothing more once the card is out of On Beta");
    assert.deepEqual(w.pushedTags, []);
    assert.equal(state.lastProd.mobile.version, "1.7.0");
  });

  it("closes nothing when an app change reaches main while it decides", async () => {
    const w = makeWorld();
    w.addCard(41);
    const state = bootState(w);
    // The card's web change lands between the first main read and the board read.
    w.onFetch = (n) => {
      if (n === 2) w.commit({ files: ["apps/web/src/x.ts"] });
    };
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /an app change reached main .* while closing out/);
    assert.equal(w.status(41), "On Beta");
    assert.equal(w.commentsOn(41).length, 0);
    assert.equal(w.issues.get(41).state, "OPEN");
    w.onFetch = null;
    await step(w, state);
    assert.equal(state.train.issue, 900, "the next tick opens a train for it");
    assert.deepEqual(state.train.platforms, { web: true, mobile: false, desktop: false });
    assert.deepEqual(state.train.cards, [41]);
  });

  it("leaves an open no-app train collecting when an app change reaches main while it decides", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.addIssue(777, { labels: ["release-train"], status: "On Beta" });
    const state = bootState(w);
    await step(w, state);
    const at = w.fetches;
    w.onFetch = (n) => {
      if (n === at + 2) w.commit({ files: ["apps/mobile/src/x.ts"] });
    };
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.approval, null);
    assert.equal(w.status(41), "On Beta");
    assert.equal(w.issues.get(777).state, "OPEN");
  });

  it("posts the close-out comment once when the board move fails and is retried", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.moveFails.add("Released");
    const state = bootState(w);
    const r = await step(w, state);
    assert.match(r.logs.join("\n"), /closing out #41 failed \(next tick retries\)/);
    assert.equal(w.status(41), "On Beta");
    await step(w, state);
    assert.equal(w.status(41), "Released");
    assert.equal(w.commentsOn(41).length, 1);
  });

  it("closes out cards alone in a dry run only in the log", async () => {
    const w = makeWorld();
    w.addCard(41);
    const state = bootState(w);
    const r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.match(r.logs.join("\n"), /DRY RUN: no app changes; a real run would close out #41/);
    assert.equal(w.status(41), "On Beta");
    assert.equal(w.commentsOn(41).length, 0);
    assert.equal(w.issues.get(41).state, "OPEN");
  });

  it("adopts an open Release issue with no app changes and closes it out, even from Approved", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.commit({ files: [".github/workflows/ci.yml"] });
    w.addIssue(777, { labels: ["release-train"], status: "Approved" });
    w.ownerComment(777, "/cut");
    const state = bootState(w);
    const r = await settle(w, state);
    assert.equal(r.action, null);
    assert.ok(r.dids.includes("opened release train #777"));
    assert.ok(r.dids.includes("train released"));
    assert.equal(state.train, null);
    assert.equal(w.created.length, 0);
    assert.equal(w.status(777), "Released");
    assert.equal(w.issues.get(777).state, "CLOSED");
    const all = w
      .commentsOn(777)
      .map((c) => c.body)
      .join("\n");
    assert.match(all, /🧹 \*\*No app changes\.\*\*/);
    assert.match(all, /✅ \*\*Closed out\.\*\* No app changes/);
    assert.doesNotMatch(all, /Cutting now/, "the old /cut is an earlier train's");
    assert.equal(w.status(41), "Released");
    assert.equal(w.issues.get(41).state, "CLOSED");
    assert.match(
      w.commentsOn(41)[0].body,
      /Closed out\*\* with release train #777: no app changes/,
    );
    assert.deepEqual(w.pushedTags, []);
    assert.deepEqual(w.promotes, []);
    assert.equal(state.pendingBump, null);
    assert.equal(state.lastProd.web.sha, w.base, "nothing shipped, nothing moved");
    assert.equal(state.history.at(-1).issue, 777);
  });

  it("never closes out a train whose only change is a migration (web, gated)", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.commit({ files: ["supabase/migrations/20261206000000_x.sql"] });
    const state = bootState(w);
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.issue, 900);
    assert.deepEqual(state.train.platforms, { web: true, mobile: false, desktop: false });
    assert.equal(w.status(41), "On Beta");
    assert.equal(w.issues.get(900).state, "OPEN");
  });

  it("adopts an open Release issue instead of opening a second one", async () => {
    const w = shippingWorld();
    w.addIssue(777, { labels: ["release-train"], status: "Approved" });
    const state = bootState(w);
    const { logs } = await step(w, state);
    assert.equal(w.created.length, 0);
    assert.equal(state.train.issue, 777);
    assert.equal(w.status(777), "On Beta", "an old approval never carries over");
    assert.match(logs.join("\n"), /adopting the open Release issue #777/);
    assert.ok(!state.train.cards.includes(777));
  });

  it("waits for the board's On Beta and Releasing columns", async () => {
    const w = shippingWorld();
    w.columns.delete("Releasing");
    const { action, logs } = await step(w, bootState(w));
    assert.equal(action, null);
    assert.match(logs.join("\n"), /no "Releasing" column; run scripts\/setup-factory-board\.sh/);
    assert.equal(w.created.length, 0);
  });

  it("opens the issue in a dry run too, with the banner", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.match(w.issues.get(900).body, /\*\*DRY RUN\*\* — nothing is shipped/);
  });
});

// ── Collecting → cut ────────────────────────────────────────────────────────

describe("next: collecting", () => {
  it("cuts once main is quiet and green, at origin/main's head", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    const { action, logs } = await step(w, state);
    assert.deepEqual(action, { type: "continue", did: "cut" });
    assert.equal(state.train.state, "building");
    assert.equal(state.train.cutSha, w.head());
    assert.deepEqual(state.train.versions, { mobile: "1.7.1", desktop: "0.5.1" });
    assert.equal(w.bumpOpens.length, 0, "1.7.1 is already the post-release patch");
    assert.match(logs.join("\n"), /cut release train #900 at/);
  });

  it("waits while main is not quiet, and while main's CI is not green", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    w.commit({ files: ["apps/web/x.ts"], time: Math.floor((w.now - 10 * MIN) / 1000) });
    let r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /is 10 min old; cutting once it has been quiet for 30 min/);
    w.now += 2 * HOUR;
    w.ci = "timeout";
    r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /main CI at .* is timeout; not cutting/);
    w.ci = "failed";
    assert.equal((await step(w, state)).action, null);
    w.ci = "green";
    assert.equal((await step(w, state)).action.did, "cut");
  });

  it("honours FACTORY_TRAIN_QUIET_MIN", async () => {
    const w = shippingWorld();
    w.commit({ files: ["apps/web/x.ts"], time: Math.floor((w.now - 10 * MIN) / 1000) });
    const state = bootState(w);
    await step(w, state);
    assert.equal((await step(w, state, { FACTORY_TRAIN_QUIET_MIN: "5" })).action.did, "cut");
  });

  it("takes /cut from the repo owner only", async () => {
    const w = shippingWorld();
    w.commit({ files: ["apps/web/x.ts"], time: Math.floor((w.now - MIN) / 1000) });
    const state = bootState(w);
    await step(w, state);
    let r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /cutting once it has been quiet/);
    w.ownerComment(900, "/cut", "CONTRIBUTOR");
    assert.equal((await step(w, state)).action, null, "only the repo owner can cut");
    w.ownerComment(900, "/cut");
    r = await step(w, state);
    assert.equal(r.action.did, "cut");
    const acks = w.posted.filter((p) => p.body.includes("Cutting now"));
    assert.equal(acks.length, 1);
    assert.ok(
      acks[0].body.includes(markerFor(`${state.train.id}:cut:${w.commentsOn(900)[1].id}`)),
      "the ack's marker is the train's own",
    );
  });

  it("closes out an open train with no app changes despite a pending bump PR", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.addIssue(777, { labels: ["release-train"], status: "On Beta" });
    const state = bootState(w);
    state.pendingBump = {
      kind: "patch",
      reason: "post-release",
      apps: ["mobile"],
      pr: 77,
      targets: { mobile: "1.7.2" },
    };
    await settle(w, state);
    assert.equal(state.train, null);
    assert.equal(w.status(41), "Released");
    assert.equal(w.status(777), "Released");
    assert.equal(state.pendingBump.pr, 77, "the bump is left for its own path");
  });

  it("only logs the close-out of an open train in a dry run", async () => {
    const w = makeWorld();
    w.addCard(41);
    w.addIssue(777, { labels: ["release-train"], status: "On Beta" });
    const state = bootState(w);
    const r = await settle(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.match(
      r.logs.join("\n"),
      /DRY RUN: no app changes; a real run would close out release train #777 and #41/,
    );
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.approval, null);
    assert.equal(w.status(41), "On Beta");
    assert.equal(w.issues.get(777).state, "OPEN");
    assert.equal(w.issues.get(41).state, "OPEN");
  });

  it("a /cut skips the quiet period and the CI check, once", async () => {
    const w = shippingWorld();
    w.commit({ files: ["apps/web/x.ts"], time: Math.floor((w.now - MIN) / 1000) });
    w.ci = "failed";
    const state = bootState(w);
    await step(w, state);
    w.ownerComment(900, "/cut now please");
    assert.equal((await step(w, state)).action.did, "cut");
  });

  it("waits for the post-release bump PR before cutting, /cut or not", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    state.pendingBump = {
      kind: "patch",
      reason: "post-release",
      apps: ["mobile"],
      pr: 77,
      targets: { mobile: "1.7.2" },
    };
    w.ownerComment(900, "/cut");
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(
      r.logs.join("\n"),
      /waiting for the post-release version bump PR #77 before cutting/,
    );
    assert.equal(state.train.cutRequested, true, "the /cut is remembered");
    assert.equal(state.train.state, "collecting");
  });

  it("opens a pre-cut minor bump when the train has feat: commits for an app", async () => {
    const w = shippingWorld();
    w.commit({ subject: "feat(mobile): offline search", files: ["apps/mobile/s.ts"] });
    const state = bootState(w);
    await step(w, state);
    const r = await step(w, state);
    assert.equal(r.action.did, "opened the pre-cut bump PR");
    assert.equal(state.train.state, "bumping");
    assert.equal(w.bumpOpens.length, 1);
    assert.deepEqual(w.bumpOpens[0].bumps, { mobile: "1.8.0" });
    assert.equal(w.bumpOpens[0].reason, "pre-cut");
    assert.equal(w.bumpOpens[0].trainIssue, 900);
    assert.equal(w.bumpOpens[0].logDir, "/logs/release-train");
    assert.deepEqual(state.train.versions, { mobile: "1.8.0", desktop: "0.5.1" });
    assert.equal(state.train.bump.pr, 501);
    assert.deepEqual(state.train.bump.kind, { mobile: "minor" });
  });

  it("bumps a patch when main is still on the released version", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    state.lastProd.desktop.version = "0.5.1";
    await step(w, state);
    await step(w, state);
    assert.deepEqual(w.bumpOpens[0].bumps, { desktop: "0.5.2" });
  });

  it("blocks when main's version is below production's", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    state.lastProd.mobile.version = "2.0.0";
    await step(w, state);
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.equal(state.train.state, "blocked");
    assert.equal(state.train.blockedFrom, "collecting");
    assert.match(state.train.blockedReason, /version check failed/);
    assert.equal(w.status(900), "Blocked");
    assert.equal(w.posted.filter((p) => p.body.includes("Release train blocked")).length, 1);
  });

  it("counts failed bump PR opens and blocks after the cap", async () => {
    const w = shippingWorld();
    w.commit({ subject: "feat: x", files: ["apps/mobile/s.ts"] });
    w.bumpOpenThrows = "git identity missing";
    const state = bootState(w);
    await step(w, state);
    for (let i = 1; i <= 2; i++) {
      const r = await step(w, state);
      assert.equal(r.action, null);
      assert.match(r.logs.join("\n"), new RegExp(`failed \\(${i}×\\)`));
      assert.equal(state.train.state, "collecting");
    }
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(state.train.blockedReason, /could not be opened: git identity missing/);
  });

  it("rewrites the issue body only when it changed", async () => {
    const w = shippingWorld();
    w.commit({ files: ["apps/web/x.ts"], time: Math.floor((w.now - 10 * MIN) / 1000) });
    const state = bootState(w);
    await step(w, state);
    await step(w, state);
    const edits = w.edits.length;
    await step(w, state);
    await step(w, state);
    assert.equal(w.edits.length, edits, "an unchanged train is not re-edited");
    w.addCard(42, "new card");
    await step(w, state);
    assert.equal(w.edits.length, edits + 1);
    assert.match(w.issues.get(900).body, /- #42 new card/);
  });
});

// ── Bumping ─────────────────────────────────────────────────────────────────

describe("next: bumping", () => {
  async function bumping() {
    const w = shippingWorld();
    w.commit({ subject: "feat: x", files: ["apps/mobile/s.ts"] });
    const state = bootState(w);
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    return { w, state };
  }
  const check = (over) => ({
    state: "OPEN",
    ready: false,
    requiredChecks: "green",
    openThreads: 0,
    diffOk: true,
    refsOk: true,
    mergeable: true,
    headSha: hex(0xb001),
    ...over,
  });

  it("waits while the checks run, merges when ready, and cuts at the merge commit", async () => {
    const { w, state } = await bumping();
    let r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(
      r.logs.join("\n"),
      /waiting for the version bump PR #501: required checks pending/,
    );
    w.bumpChecks.set(501, check({ ready: true }));
    r = await step(w, state);
    assert.equal(r.action.did, "cut");
    assert.deepEqual(w.bumpMerges, [
      { pr: 501, headSha: hex(0xb001), expect: { mobile: "1.8.0" } },
    ]);
    assert.equal(state.train.state, "building");
    assert.equal(state.train.cutSha, w.head(), "the bump's merge commit");
  });

  it("cuts at the merge commit of a PR merged by hand", async () => {
    const { w, state } = await bumping();
    const sha = w.commit({ files: ["apps/mobile/package.json"], versions: { mobile: "1.8.0" } });
    w.bumpChecks.set(501, check({ state: "MERGED", mergeCommitSha: sha }));
    await step(w, state);
    assert.equal(state.train.cutSha, sha);
    assert.equal(w.bumpMerges.length, 0);
  });

  for (const [name, over, re] of [
    ["red checks", { requiredChecks: "red", checksDetail: "ci: fail" }, /required checks red/],
    ["review threads", { openThreads: 1 }, /1 unresolved review thread/],
    ["a diff that is not version-only", { diffOk: false, diffReason: "x.ts" }, /diff: x\.ts/],
    ["a conflict", { mergeable: false, mergeableState: "CONFLICTING" }, /CONFLICTING/],
  ]) {
    it(`blocks on ${name}`, async () => {
      const { w, state } = await bumping();
      w.bumpChecks.set(501, check(over));
      await step(w, state);
      assert.equal(state.train.state, "blocked");
      assert.equal(state.train.blockedFrom, "bumping");
      assert.match(state.train.blockedReason, re);
      assert.equal(w.bumpMerges.length, 0);
    });
  }

  it("blocks when the bump PR was closed unmerged", async () => {
    const { w, state } = await bumping();
    w.bumpChecks.set(501, check({ state: "CLOSED" }));
    await step(w, state);
    assert.match(state.train.blockedReason, /closed without merging/);
  });

  it("retries a refused merge, then blocks", async () => {
    const { w, state } = await bumping();
    w.bumpChecks.set(501, check({ ready: true }));
    w.bumpMergeThrows = "head moved; nothing merged";
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(state.train.blockedReason, /could not be merged \(3×\)/);
  });

  it("never merges in a dry run", async () => {
    const { w, state } = await bumping();
    w.bumpChecks.set(501, check({ ready: true }));
    const r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.equal(w.bumpMerges.length, 0);
    assert.match(r.logs.join("\n"), /DRY RUN: would merge the version bump PR #501/);
  });
});

// ── Building ────────────────────────────────────────────────────────────────

describe("next: building", () => {
  async function building() {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    assert.equal(state.train.state, "building");
    return { w, state, sha: state.train.cutSha };
  }

  it("dispatches the missing candidate lanes at the cut, one log key per attempt", async () => {
    const { w, state, sha } = await building();
    const { action } = await step(w, state);
    assert.deepEqual(action, {
      type: "dispatch-candidates",
      issue: 900,
      sha,
      lanes: ["mobile", "desktop"],
      logKeys: {
        mobile: `train-900-${sha.slice(0, 12)}-mobile-a1`,
        desktop: `train-900-${sha.slice(0, 12)}-desktop-a1`,
      },
    });
  });

  it("emits no root step in a no-root pass", async () => {
    const { w, state } = await building();
    assert.equal((await step(w, state, {}, { noRoot: true })).action, null);
  });

  it("waits while the lanes run, then reads the candidates from the tags at the cut", async () => {
    const { w, state, sha } = await building();
    await dispatched(w, state, "mobile", { pid: 111 });
    await dispatched(w, state, "desktop", { pid: 222 });
    assert.equal(state.train.lanes.mobile.attempts, 1);
    assert.equal((await step(w, state)).action, null, "nothing to dispatch while both run");
    w.files.set(`${state.train.lanes.mobile.exitPath}`, "0\n");
    w.tag("mobile@1.7.1+ios.91", sha);
    w.tag("mobile@1.7.1+ios.92", sha);
    w.tag("mobile@1.7.1+android.95", sha);
    w.tag("mobile@1.7.0+ios.99", w.base);
    const r = await step(w, state);
    assert.equal(r.action.did, "recorded lane outcomes");
    assert.deepEqual(state.train.candidates.ios, { build: 92, tag: "mobile@1.7.1+ios.92" });
    assert.deepEqual(state.train.candidates.android, {
      versionCode: 95,
      tag: "mobile@1.7.1+android.95",
    });
    assert.equal(state.train.lanes.mobile.result, "ok");
    w.files.set(`${state.train.lanes.desktop.exitPath}`, "0\n");
    w.tag("desktop@0.5.1+112", sha);
    w.deployments.set(sha, { id: "dpl_new", url: "drafto-new.vercel.app", state: "READY", sha });
    const ready = await step(w, state);
    assert.equal(ready.action.did, "candidates ready");
    assert.equal(state.train.state, "ready");
    assert.deepEqual(state.train.candidates.web, {
      deploymentId: "dpl_new",
      url: "drafto-new.vercel.app",
      state: "READY",
      sha,
    });
    const comments = w.posted.filter((p) => p.body.includes("Release candidates are ready"));
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /TestFlight build 92/);
    assert.match(comments[0].body, /https:\/\/drafto-new\.vercel\.app/);
    await step(w, state);
    assert.equal(w.posted.filter((p) => p.body.includes("Release candidates are ready")).length, 1);
  });

  it("blocks a lane that succeeded without tagging the cut", async () => {
    const { w, state } = await building();
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    w.tag("mobile@1.7.1+ios.92", state.train.cutSha);
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(
      state.train.blockedReason,
      /succeeded but did not tag .* for android at version 1\.7\.1/,
    );
    assert.equal(state.train.blockedPlatform, "mobile");
  });

  it("re-dispatches a failed lane with a fresh key, and blocks after the cap", async () => {
    const { w, state, sha } = await building();
    await dispatched(w, state, "mobile", { pid: 111, rc: 1 });
    await dispatched(w, state, "desktop", { pid: 222 });
    const r = await step(w, state);
    assert.equal(r.action.did, "recorded lane outcomes");
    assert.match(r.logs.join("\n"), /the mobile candidate lane exited 1 \(attempt 1\/3\)/);
    const again = await step(w, state);
    assert.deepEqual(again.action.lanes, ["mobile"]);
    assert.equal(again.action.logKeys.mobile, `train-900-${sha.slice(0, 12)}-mobile-a2`);
    await dispatched(w, state, "mobile", { pid: 112, rc: 1 });
    await step(w, state);
    await dispatched(w, state, "mobile", { pid: 113, rc: 2 });
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(
      state.train.blockedReason,
      /the mobile candidate lane failed 3 time\(s\) \(last: exited 2\)/,
    );
  });

  it("treats a dead lane without an exit code as a failure", async () => {
    const { w, state } = await building();
    await dispatched(w, state, "mobile", { pid: 111 });
    w.alive.delete(111);
    const r = await step(w, state);
    assert.match(r.logs.join("\n"), /died without an exit code/);
    assert.equal(state.train.lanes.mobile.pid, null);
  });

  it("kills a lane whose log went quiet, and one past the wall cap", async () => {
    const { w, state } = await building();
    // The web candidate is in, so the web wait never blocks the train here.
    w.deployments.set(state.train.cutSha, {
      id: "dpl_w",
      url: "w",
      state: "READY",
      sha: state.train.cutSha,
    });
    const logPath = await dispatched(w, state, "mobile", { pid: 111 });
    w.now += 121 * MIN;
    w.mtimes.set(logPath, w.now - 121 * MIN);
    let r = await step(w, state);
    assert.deepEqual(w.killed, [111]);
    assert.match(r.logs.join("\n"), /logged nothing for 120\+ min \(killed\)/);
    const p2 = await dispatched(w, state, "mobile", { pid: 112 });
    w.now += 241 * MIN;
    w.mtimes.set(p2, w.now);
    r = await step(w, state);
    assert.deepEqual(w.killed, [111, 112]);
    assert.match(r.logs.join("\n"), /ran past 240 min \(killed\)/);
  });

  it("records a lane that did not start as an attempt, and blocks after the cap", async () => {
    const { w, state } = await building();
    const out = {
      dispatched: [],
      failed: [],
      skipped: [{ id: "desktop", reason: "stale install" }],
    };
    for (let i = 0; i < 3; i++)
      await recordDispatch(state, ctxFor(w), { lane: "desktop", output: out });
    assert.equal(state.train.state, "blocked");
    assert.match(
      state.train.blockedReason,
      /desktop candidate lane did not start \(3×\): stale install/,
    );
  });

  it("ignores a dispatch record for another commit or with no building train", async () => {
    const { w, state } = await building();
    const ctx = ctxFor(w);
    assert.deepEqual(
      await recordDispatch(state, ctx, { lane: "mobile", output: {}, sha: hex(9999) }),
      {
        recorded: false,
      },
    );
    await assert.rejects(
      () => recordDispatch(state, ctx, { lane: "web", output: {} }),
      /unknown lane/,
    );
    state.train.state = "ready";
    assert.deepEqual(await recordDispatch(state, ctx, { lane: "mobile", output: {} }), {
      recorded: false,
    });
  });

  it("blocks on a failed web deployment and on one that never shows up", async () => {
    let { w, state, sha } = await building();
    w.deployments.set(sha, { id: "dpl_bad", state: "ERROR", sha });
    await step(w, state);
    assert.match(state.train.blockedReason, /dpl_bad\) is ERROR/);
    ({ w, state, sha } = await building());
    await dispatched(w, state, "mobile", { pid: 1 });
    await dispatched(w, state, "desktop", { pid: 2 });
    let r = await step(w, state);
    assert.match(
      r.logs.join("\n"),
      /waiting for the Vercel production deployment .* \(not found yet\)/,
    );
    w.now += 61 * MIN;
    w.mtimes.set(state.train.lanes.mobile.logPath, w.now);
    w.mtimes.set(state.train.lanes.desktop.logPath, w.now);
    r = await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(
      state.train.blockedReason,
      /no READY Vercel production deployment .* after 60 min/,
    );
  });

  it("takes an ancestor's deployment when the cut commit has none and changes no web file", async () => {
    const w = shippingWorld();
    const webSha = w.head();
    w.commit({ subject: "feat: x", files: ["apps/mobile/s.ts"] });
    const state = bootState(w);
    await settle(w, state);
    w.bumpChecks.set(501, {
      state: "OPEN",
      ready: true,
      requiredChecks: "green",
      openThreads: 0,
      diffOk: true,
      refsOk: true,
      mergeable: true,
      headSha: hex(0xb001),
    });
    await step(w, state);
    assert.equal(state.train.state, "building");
    w.deployments.set(webSha, { id: "dpl_web", url: "w.vercel.app", state: "READY", sha: webSha });
    await dispatched(w, state, "mobile", { pid: 1 });
    await dispatched(w, state, "desktop", { pid: 2 });
    await step(w, state);
    assert.equal(
      state.train.candidates.web,
      null,
      "the cut's own deployment gets its grace period",
    );
    w.now += WEB_FALLBACK_AFTER_MS;
    w.mtimes.set(state.train.lanes.mobile.logPath, w.now);
    w.mtimes.set(state.train.lanes.desktop.logPath, w.now);
    await step(w, state);
    assert.equal(state.train.candidates.web.deploymentId, "dpl_web");
    assert.equal(state.train.candidates.web.sha, webSha);
  });

  it("re-cuts when main moves on with app changes, and absorbs a card that brings none", async () => {
    const { w, state } = await building();
    w.addCard(43, "docs card");
    w.commit({ files: ["docs/x.md"] });
    let r = await step(w, state);
    assert.equal(state.train.state, "building");
    assert.deepEqual(state.train.cards, [40, 43]);
    assert.match(r.logs.join("\n"), /added #43 to the train/);
    await dispatched(w, state, "mobile", { pid: 111 });
    w.commit({ files: ["apps/desktop/z.ts"] });
    r = await step(w, state);
    assert.equal(r.action.did, "re-cut");
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.cutSha, null);
    assert.deepEqual(state.train.lanes, { mobile: null, desktop: null });
    assert.deepEqual(state.train.candidates, { ios: null, android: null, macos: null, web: null });
    assert.equal(w.status(900), "On Beta");
    assert.equal(w.posted.filter((p) => p.body.includes("Re-cutting")).length, 1);
    assert.match(w.posted.at(-1).body, /desktop changes after the cut/);
  });

  it("drops a card the operator pulls out of On Beta before approval", async () => {
    const { w, state } = await building();
    w.addCard(45, "late card");
    await step(w, state);
    assert.deepEqual(state.train.cards, [40, 45]);
    w.drag(40, "In Test");
    const r = await step(w, state);
    assert.deepEqual(state.train.cards, [45]);
    assert.match(r.logs.join("\n"), /#40 left On Beta; dropped from the train/);
  });

  it("simulates the candidates from the newest tags in a dry run", async () => {
    const w = shippingWorld();
    w.tag("mobile@1.7.0+android.88", w.base);
    w.tag("mobile@1.7.0+ios.80", w.base);
    w.tag("mobile-alpha@1.7.0+android.89", w.base);
    const dry = { FACTORY_TRAIN_DRY_RUN: "1" };
    const state = bootState(w);
    await settle(w, state, dry);
    const sha = state.train.cutSha;
    w.deployments.set(sha, { id: "dpl_new", url: "n.vercel.app", state: "READY", sha });
    const r = await settle(w, state, dry);
    assert.equal(r.action, null);
    assert.equal(state.train.state, "ready");
    assert.deepEqual(state.train.candidates.ios, {
      build: 80,
      tag: "mobile@1.7.0+ios.80",
      simulated: true,
    });
    assert.deepEqual(state.train.candidates.android, {
      versionCode: 88,
      tag: "mobile@1.7.0+android.88",
      simulated: true,
    });
    assert.deepEqual(state.train.candidates.macos, { build: null, tag: null, simulated: true });
    assert.equal(state.train.simulated, true);
    assert.ok(w.posted.every((p) => p.body.startsWith("> **DRY RUN**")));
  });
});

// ── Ready → approval ────────────────────────────────────────────────────────

describe("next: ready and the approval gates", () => {
  it("waits for the drag to Approved, then releases and moves the issue to Releasing", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    const sha = await toReady(w, state);
    assert.equal((await step(w, state)).action, null);
    w.drag(900, "Approved");
    const r = await step(w, state);
    assert.equal(r.action.did, "approved");
    assert.equal(state.train.state, "releasing");
    assert.deepEqual(state.train.approval, { at: new Date(w.now).toISOString(), sha });
    assert.equal(w.status(900), "Releasing");
    assert.equal(w.posted.filter((p) => p.body.includes("**Releasing**")).length, 1);
  });

  it("holds an approved train with an unmet migration gate, commenting once", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/20261128_x.sql"] });
    const state = bootState(w);
    await toReady(w, state);
    assert.deepEqual(state.train.migrations, ["supabase/migrations/20261128_x.sql"]);
    w.drag(900, "Approved");
    for (let i = 0; i < 3; i++) assert.equal((await step(w, state)).action, null);
    assert.equal(state.train.state, "ready");
    const held = w.posted.filter((p) => p.body.includes("Approved, but not released yet"));
    assert.equal(held.length, 1);
    assert.match(held[0].body, /prod-migrated/);
    w.issues.get(900).labels.push("prod-migrated");
    assert.equal((await step(w, state)).action.did, "approved");
  });

  it("holds an approved train with an unmet hosted-config gate", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/config.toml"] });
    const state = bootState(w);
    await toReady(w, state);
    assert.equal(state.train.hostedConfig, true);
    w.drag(900, "Approved");
    await step(w, state);
    assert.equal(state.train.state, "ready");
    w.issues.get(900).labels.push("hosted-config-applied");
    await step(w, state);
    assert.equal(state.train.state, "releasing");
  });

  // A merged PR that changed <files>, then got the label.
  function configPr(
    w,
    number,
    {
      files = ["supabase/config.toml"],
      labels = ["hosted-config-applied"],
      cutMatches = true,
      changedAt = 1000,
      labelledAt = 2000,
    } = {},
  ) {
    const sha = w.commit({ files });
    w.prs.set(sha, { number, headSha: `head${number}`, labels });
    w.prHeads.set(number, { changedAt, cutMatches });
    w.labelledAt.set(number, labelledAt);
  }
  const askedForConfig = (w) =>
    w.posted.filter((p) => /config\.toml` changed: apply it/.test(p.body)).length;

  it("releases without a second label when every config.toml PR already has hosted-config-applied", async () => {
    const w = shippingWorld();
    configPr(w, 41, { cutMatches: false }); // #42 changed the file again
    configPr(w, 42);
    const state = bootState(w);
    await toReady(w, state);
    assert.deepEqual(state.train.hostedConfigPrs, [41, 42]);
    assert.equal(w.prReads, 2, "checked once per cut");
    assert.match(w.issues.get(900).body, /already applied to both hosted projects .*#41, #42/);
    w.drag(900, "Approved");
    assert.equal((await step(w, state)).action.did, "approved");
    assert.equal(askedForConfig(w), 0);
  });

  for (const [name, setup] of [
    [
      "one of the PRs lacks the label",
      (w) => {
        configPr(w, 41, { labels: [] });
        configPr(w, 42);
      },
    ],
    ["the cut's file isn't the PR head's", (w) => configPr(w, 41, { cutMatches: false })],
    ["the PR changed the file after it got the label", (w) => configPr(w, 41, { changedAt: 3000 })],
    [
      "a later PR changed only an email template",
      (w) => {
        configPr(w, 41);
        configPr(w, 42, { files: ["supabase/templates/recovery.html"], labels: [] });
      },
    ],
    [
      "a commit has no PR",
      (w) => {
        configPr(w, 41);
        w.commit({ files: ["supabase/config.toml"] });
      },
    ],
  ]) {
    it(`still asks for hosted-config-applied when ${name}`, async () => {
      const w = shippingWorld();
      setup(w);
      const state = bootState(w);
      await toReady(w, state);
      assert.deepEqual(state.train.hostedConfigPrs, []);
      w.drag(900, "Approved");
      assert.equal((await step(w, state)).action, null);
      assert.equal(state.train.state, "ready");
      assert.ok(askedForConfig(w) > 0);
    });
  }

  it("holds while the config.toml PRs can't be read, and releases once they can", async () => {
    const w = shippingWorld();
    configPr(w, 41);
    w.prThrows = Infinity;
    const state = bootState(w);
    await toReady(w, state);
    assert.equal(state.train.hostedConfigPrs, null);
    w.drag(900, "Approved");
    assert.equal((await step(w, state)).action, null);
    w.prThrows = 0;
    assert.equal((await step(w, state)).action.did, "approved");
  });

  it("holds when the label came off the PR between the cut and the drag", async () => {
    const w = shippingWorld();
    configPr(w, 41);
    const state = bootState(w);
    await toReady(w, state);
    assert.deepEqual(state.train.hostedConfigPrs, [41]);
    [...w.prs.values()][0].labels = [];
    w.drag(900, "Approved");
    assert.equal((await step(w, state)).action, null);
    assert.equal(state.train.state, "ready");
    assert.equal(askedForConfig(w), 1);
    // The Release issue's own label still opens the gate.
    w.issues.get(900).labels.push("hosted-config-applied");
    assert.equal((await step(w, state)).action.did, "approved");
  });

  it("checks the PRs again after a re-cut", async () => {
    const w = shippingWorld();
    configPr(w, 41);
    const state = bootState(w);
    await toReady(w, state);
    assert.deepEqual(state.train.hostedConfigPrs, [41]);
    configPr(w, 42, { labels: [] });
    assert.equal((await step(w, state)).action.did, "re-cut");
    assert.equal(state.train.hostedConfigPrs, null);
    await settle(w, state);
    assert.deepEqual(state.train.hostedConfigPrs, []);
  });

  it("re-cuts a ready train when main moves on, and the stale approval doesn't carry over", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    w.commit({ files: ["apps/web/late.ts"] });
    const r = await step(w, state);
    assert.equal(r.action.did, "re-cut");
    assert.equal(state.train.approval, null);
    assert.equal(w.status(900), "On Beta", "a new drag is needed for the new candidates");
  });

  it("re-cuts, not approves, when a card merges and moves to On Beta mid-check", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    const ctx = ctxFor(w);
    const itemsInStatus = ctx.deps.board.itemsInStatus;
    let moved = false;
    ctx.deps.board.itemsInStatus = async (status) => {
      if (status === "On Beta" && !moved) {
        // The card's PR merges into main and the card reaches On Beta while
        // the tick is reading the column.
        moved = true;
        w.commit({ files: ["apps/web/late.ts"] });
        w.addCard(41, "late card");
      }
      return itemsInStatus(status);
    };
    const action = await runNext(state, ctx);
    assert.equal(action.did, "re-cut");
    assert.equal(state.train.approval, null);
    assert.equal(state.train.state, "collecting");
  });

  it("accepts a drag right after the ready comment when the ready step was the tick's last pass", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    assert.equal(state.train.state, "building");
    const sha = state.train.cutSha;
    w.deployments.set(sha, { id: "dpl_new", url: "drafto-new.vercel.app", state: "READY", sha });
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    await dispatched(w, state, "desktop", { pid: 222, rc: 0 });
    w.tag("mobile@1.7.1+ios.92", sha);
    w.tag("mobile@1.7.1+android.95", sha);
    w.tag("desktop@0.5.1+112", sha);
    let r;
    for (let i = 0; i < 20; i++) {
      r = await step(w, state);
      if (r.action?.did === "candidates ready") break;
    }
    assert.equal(r.action?.did, "candidates ready");
    assert.ok(state.train.armedAt, "armed when the candidates were posted");
    // The tick ends here; the operator drags right after the ready comment.
    w.drag(900, "Approved");
    r = await step(w, state);
    assert.equal(r.action.did, "approved");
    assert.equal(w.posted.filter((p) => p.body.includes("already in Approved")).length, 0);
    assert.equal(w.status(900), "Releasing");
  });

  it("doesn't approve when a gate label is withdrawn after the tick read the issue", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/20261128_x.sql"] });
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    assert.ok(state.train.gateLabels["prod-migrated"]?.covers, "bound to the cut");
    assert.equal(state.train.state, "ready");
    w.drag(900, "Approved");
    const ctx = ctxFor(w);
    const itemFor = ctx.deps.board.itemFor;
    ctx.deps.board.itemFor = async (n) => {
      // Withdrawn between the tick's issue read and its board read.
      const issue = w.issues.get(900);
      issue.labels = issue.labels.filter((l) => l !== "prod-migrated");
      return itemFor(n);
    };
    const action = await runNext(state, ctx);
    assert.equal(action, null);
    assert.equal(state.train.state, "ready");
    assert.equal(state.train.approval, null);
    const held = w.posted.filter((p) => p.body.includes("Approved, but not released yet"));
    assert.equal(held.length, 1);
    assert.match(held[0].body, /prod-migrated/);
  });

  it("is held by the factory-pause label", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("factory-pause");
    w.drag(900, "Approved");
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /is held \(factory-pause label\)/);
    assert.equal(state.train.state, "ready");
  });

  it("abandons a train whose issue was closed by hand before approval", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    w.issues.get(900).state = "CLOSED";
    const r = await step(w, state);
    assert.equal(r.action.did, "abandoned a closed train");
    assert.equal(state.train, null);
  });
});

// ── Releasing ───────────────────────────────────────────────────────────────

describe("next: releasing", () => {
  async function releasing(world = shippingWorld()) {
    const w = world;
    const state = bootState(w);
    const sha = await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    assert.equal(state.train.state, "releasing");
    return { w, state, sha };
  }

  it("retries the final body edit before closing the Release issue", async () => {
    const { w, state } = await releasing();
    state.train.stores = {
      ios: { state: "READY_FOR_SALE", releasedAt: "2026-12-13T17:27:54Z" },
      macos: { state: "READY_FOR_SALE", releasedAt: "2026-12-14T09:00:00Z" },
      android: { promotedAt: "2026-12-12T23:17:16Z", rollout: 0.2 },
      web: { promotedAt: "2026-12-14T09:05:00Z" },
    };
    state.train.bodyHash = null;
    w.bodyThrows = 1;
    let r = await step(w, state);
    assert.match(r.logs.join("\n"), /updating Release issue #900's body failed \(1\/3\): HTTP 502/);
    assert.equal(w.issues.get(900).state, "OPEN", "not closed on a failed final edit");
    assert.ok(state.train, "the train stays until its body shows the end state");
    r = await step(w, state);
    assert.equal(r.action.did, "train released");
    assert.equal(w.issues.get(900).state, "CLOSED");
    assert.match(w.issues.get(900).body, /\*\*State:\*\* released — every platform is live/);
  });

  it("submits iOS, macOS and the Play rollout, polls, promotes web last, then finishes", async () => {
    const { w, state, sha } = await releasing();
    let r = await step(w, state);
    assert.deepEqual(r.action, {
      type: "store-lane",
      id: "train:900:ios:promote",
      op: "promote",
      platform: "ios",
      root: "mobile",
      sha,
      cwd: "apps/mobile",
      command: "pnpm",
      args: [
        "release:promote:ios",
        "build_number:92",
        "require_tag:true",
        "submit:true",
        "automatic_release:true",
        "phased_release:true",
      ],
      commandLine:
        "pnpm release:promote:ios build_number:92 require_tag:true submit:true automatic_release:true phased_release:true",
    });
    await record(w, state, {
      op: "promote",
      platform: "ios",
      id: r.action.id,
      res: { platform: "ios", version: "1.7.1", build: "92", submitted: true },
    });
    assert.ok(state.train.stores.ios.submittedAt);
    r = await step(w, state);
    assert.equal(r.action.commandLine.startsWith("pnpm release:promote build_number:112"), true);
    assert.equal(r.action.root, "desktop");
    await record(w, state, {
      op: "promote",
      platform: "macos",
      id: r.action.id,
      res: { platform: "macos", version: "0.5.1", build: "112", submitted: true },
    });
    r = await step(w, state);
    assert.equal(
      r.action.commandLine,
      "pnpm release:promote:android version_code:95 rollout:0.2 require_tag:true",
    );
    await record(w, state, {
      op: "promote",
      platform: "android",
      id: r.action.id,
      res: { platform: "android", versionCode: 95, rollout: 0.2, status: "inProgress" },
    });
    assert.equal(state.rollouts.length, 1);
    assert.equal(state.rollouts[0].versionCode, 95);
    assert.equal(state.rollouts[0].nextStepAt, new Date(w.now + 24 * HOUR).toISOString());
    assert.equal((await step(w, state)).action, null, "no poll before FACTORY_TRAIN_POLL_MIN");
    assert.equal(w.promotes.length, 0, "web waits for the stores");

    w.now += 31 * MIN;
    r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:status:ios version:1.7.1");
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: r.action.id,
      res: { platform: "ios", version: "1.7.1", appStoreState: "WAITING_FOR_REVIEW", build: "92" },
    });
    r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:status version:0.5.1");
    await record(w, state, {
      op: "status",
      platform: "macos",
      id: r.action.id,
      res: { platform: "macos", version: "0.5.1", appStoreState: "READY_FOR_SALE", build: "112" },
    });
    assert.equal((await step(w, state)).action, null);
    assert.equal(w.promotes.length, 0, "iOS is still in review");

    w.now += 31 * MIN;
    r = await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: r.action.id,
      res: {
        platform: "ios",
        version: "1.7.1",
        appStoreState: "READY_FOR_SALE",
        build: "92",
        phasedRelease: { state: "ACTIVE", currentDayNumber: 1 },
      },
    });
    r = await step(w, state);
    assert.equal(r.action.did, "promoted web");
    assert.deepEqual(w.promotes, [{ id: "dpl_new", dryRun: false }]);
    assert.ok(w.ensureCalls.length >= 2, "auto-assignment re-asserted after the promote");

    r = await step(w, state);
    assert.equal(r.action.did, "train released");
    assert.equal(state.train, null);
    // Tags at the cut, pushed.
    assert.deepEqual(w.pushedTags, [
      `prod/web@${sha.slice(0, 12)}`,
      "prod/ios@1.7.1+92",
      "prod/android@1.7.1+95",
      "prod/macos@0.5.1+112",
    ]);
    assert.equal(w.tags.get("prod/ios@1.7.1+92"), sha);
    // lastProd moved to the cut.
    assert.deepEqual(
      { ...state.lastProd.mobile, at: null },
      {
        version: "1.7.1",
        iosVersion: "1.7.1",
        androidVersion: "1.7.1",
        sha,
        iosBuild: 92,
        androidVersionCode: 95,
        at: null,
      },
    );
    assert.equal(state.lastProd.web.sha, sha);
    assert.equal(state.lastProd.web.deploymentId, "dpl_new");
    assert.equal(state.lastProd.desktop.macosBuild, 112);
    // Now live: the card gets every platform, the support issue only its own.
    const card = w.commentsOn(40).map((c) => c.body);
    assert.equal(card.length, 1);
    assert.match(card[0], /Released to production\*\* with release train #900/);
    assert.ok(card[0].includes("<!-- now-live:macos-store:112 -->"));
    const sup = w.commentsOn(50).map((c) => c.body);
    assert.equal(sup.length, 1);
    assert.match(sup[0], /^Now live: App Store \(version 1\.7\.1, build 92\) and Google Play/);
    assert.ok(sup[0].includes("<!-- drafto-progress -->"));
    assert.ok(sup[0].includes("<!-- now-live:ios-store:92 -->"));
    assert.ok(sup[0].includes("<!-- now-live:android-store:95 -->"));
    assert.ok(!sup[0].includes("macos-store"), "a mobile fix isn't announced on the Mac App Store");
    // The body's last rewrite shows every platform live.
    const finalBody = w.issues.get(900).body;
    assert.match(finalBody, /\*\*State:\*\* released — every platform is live/);
    assert.match(finalBody, /\| Web \(drafto\.eu\) \| ✅ Live on drafto\.eu since /);
    assert.match(finalBody, /\*\*Waiting on:\*\* nothing: every platform is live/);
    // Cards closed and moved; the Release issue closed and moved.
    assert.deepEqual(w.closed, [40, 900]);
    assert.equal(w.status(40), "Released");
    assert.deepEqual(w.issues.get(40).labels, ["status:released"], "no stale status:releasing");
    assert.equal(w.status(900), "Released");
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].issue, 900);
    assert.deepEqual(state.pendingBump.apps, ["mobile", "desktop"]);
    assert.equal(state.pendingBump.trainIssue, 900);

    // The post-release bump opens next, to the next patch of what shipped.
    r = await step(w, state);
    assert.equal(r.action.did, "opened the post-release bump PR");
    assert.deepEqual(w.bumpOpens.at(-1).bumps, { mobile: "1.7.2", desktop: "0.5.2" });
    assert.equal(w.bumpOpens.at(-1).reason, "post-release");
  });

  it("does not open a new train for the merged post-release version bump alone", async () => {
    const w = makeWorld();
    w.addCard(40);
    w.commit({ files: ["apps/mobile/x.ts"] });
    const state = bootState(w);
    await settle(w, state);
    const sha = state.train.cutSha;
    await dispatched(w, state, "mobile", { pid: 1, rc: 0 });
    w.tag("mobile@1.7.1+ios.92", sha);
    w.tag("mobile@1.7.1+android.95", sha);
    await settle(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    state.train.stores = {
      ios: { releasedAt: "x" },
      android: { promotedAt: "x" },
      macos: null,
      web: null,
    };
    await settle(w, state);
    assert.equal(state.train, null);
    assert.equal(state.pendingBump.pr, 501);
    w.bumpChecks.set(501, { state: "OPEN", ready: true, headSha: hex(0xb001) });
    await step(w, state);
    assert.equal(state.pendingBump, null);
    assert.equal(w.history.at(-1).subject, "chore(release): bump");
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /nothing unreleased/);
    assert.equal(w.created.length, 1, "no second Release issue");
  });

  it("promotes a web-only train at once", async () => {
    const w = makeWorld();
    w.addCard(40);
    w.commit({ files: ["apps/web/x.ts"] });
    const state = bootState(w);
    await settle(w, state);
    const sha = state.train.cutSha;
    w.deployments.set(sha, { id: "dpl_w", url: "w.vercel.app", state: "READY", sha });
    await settle(w, state);
    assert.equal(state.train.state, "ready");
    w.drag(900, "Approved");
    await step(w, state);
    const r = await step(w, state);
    assert.equal(r.action.did, "promoted web");
    await step(w, state);
    assert.equal(state.train, null);
    assert.equal(state.pendingBump, null, "nothing to bump after a web-only release");
    assert.deepEqual(w.pushedTags, [`prod/web@${sha.slice(0, 12)}`]);
  });

  it("closes out a ready train with no app changes without the approval drag", async () => {
    // A train cut empty by a /cut before ADR-0116: it sits in ready.
    const w = makeWorld();
    w.addCard(41, "infra card");
    w.commit({ files: ["apps/web/x.ts"] });
    const state = bootState(w);
    await settle(w, state);
    const sha = state.train.cutSha;
    w.deployments.set(sha, { id: "dpl_w", url: "w.vercel.app", state: "READY", sha });
    await settle(w, state);
    assert.equal(state.train.state, "ready");
    state.lastProd.web.sha = w.head();
    state.train.platforms = { web: false, mobile: false, desktop: false };
    state.train.candidates.web = null;
    const r = await settle(w, state);
    assert.equal(r.action, null);
    assert.notEqual(w.status(900), "Approved");
    assert.equal(w.status(900), "Released");
    assert.equal(state.train, null);
    assert.deepEqual(w.pushedTags, []);
    assert.deepEqual(w.promotes, []);
    assert.match(w.commentsOn(41)[0].body, /no app changes in this card/);
    assert.equal(w.status(41), "Released");
    assert.equal(w.issues.get(41).state, "CLOSED");
    assert.equal(state.pendingBump, null);
    assert.equal(state.lastProd.mobile.version, "1.7.0", "nothing shipped, nothing moved");
  });

  it("blocks on an App Review rejection", async () => {
    const { w, state } = await releasing();
    const r = await step(w, state);
    await record(w, state, {
      op: "promote",
      platform: "ios",
      id: r.action.id,
      res: { build: "92", submitted: true },
    });
    w.now += 31 * MIN;
    const s = await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "REJECTED", build: "92" },
    });
    assert.equal(s.action.id, "train:900:ios:status", "the poll is due before macOS is submitted");
    assert.equal(state.train.state, "blocked");
    assert.match(state.train.blockedReason, /App Review: ios is REJECTED/);
    assert.equal(w.status(900), "Blocked");
    assert.match(w.posted.at(-1).body, /can't be re-cut/);
  });

  // Blocks ios on <appStoreState> (build 92 submitted), as a status poll would.
  async function blockedOnReview(appStoreState) {
    const { w, state } = await releasing();
    const r = await step(w, state);
    await record(w, state, {
      op: "promote",
      platform: "ios",
      id: r.action.id,
      res: { build: "92", submitted: true },
    });
    w.now += 31 * MIN;
    await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState, build: "92" },
    });
    assert.equal(state.train.state, "blocked");
    return { w, state };
  }

  it("keeps reading App Store Connect while blocked by App Review", async () => {
    const { w, state } = await blockedOnReview("DEVELOPER_REJECTED");
    assert.match(w.posted.at(-1).body, /resumes by itself/);
    const early = await step(w, state);
    assert.equal(early.action, null, "not before the next poll is due");
    w.now += 31 * MIN;
    const s = await step(w, state);
    assert.equal(s.action.id, "train:900:ios:status");
    assert.equal(s.action.commandLine, "pnpm release:status:ios version:1.7.1");
  });

  it("resumes once the same build is back in App Review", async () => {
    const { w, state } = await blockedOnReview("DEVELOPER_REJECTED");
    const seq = state.train.blockSeq;
    const r = await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "WAITING_FOR_REVIEW", build: "92" },
    });
    assert.equal(state.train.state, "releasing");
    assert.equal(state.train.blockedReason, null);
    assert.equal(state.train.blockSeq, seq);
    assert.equal(state.train.stores.ios.state, "WAITING_FOR_REVIEW");
    assert.equal(w.status(900), "Releasing");
    assert.match(w.posted.at(-1).body, /Release train resumed.*ios build 92.*WAITING_FOR_REVIEW/s);
    assert.match(r.logs.join("\n"), /release train #900 → releasing/);
  });

  it("resumes and records the release when the build is already on sale", async () => {
    const { w, state } = await blockedOnReview("REJECTED");
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "READY_FOR_SALE", build: "92" },
    });
    assert.equal(state.train.state, "releasing");
    assert.ok(state.train.stores.ios.releasedAt);
  });

  it("stays blocked while App Store Connect shows a rejection, another build or nothing", async () => {
    const { w, state } = await blockedOnReview("REJECTED");
    const seq = state.train.blockSeq;
    const posts = w.posted.length;
    for (const res of [
      { appStoreState: "REJECTED", build: "92" },
      { appStoreState: "WAITING_FOR_REVIEW", build: "93" },
      { appStoreState: "PREPARE_FOR_SUBMISSION", build: "92" },
    ]) {
      const r = await record(w, state, {
        op: "status",
        platform: "ios",
        id: "train:900:ios:status",
        res,
      });
      assert.match(r.logs.join("\n"), /still blocked/);
    }
    const failed = await record(w, state, {
      op: "status",
      platform: "ios",
      rc: 1,
      id: "train:900:ios:status",
    });
    assert.match(failed.logs.join("\n"), /could not read App Store Connect while blocked/);
    assert.equal(state.train.state, "blocked");
    assert.equal(state.train.blockSeq, seq, "no second block");
    assert.equal(state.train.stores.ios.state, "REJECTED", "the rejection keeps the watch going");
    assert.equal(w.posted.length, posts, "no new comment");
    assert.equal(w.status(900), "Blocked");
  });

  it("watches a rejection it finds while verifying an unrecorded submission", async () => {
    const { w, state } = await releasing();
    await record(w, state, {
      op: "promote",
      platform: "ios",
      id: "train:900:ios:promote",
      res: { platform: "ios", version: "1.7.1", build: "92", submitted: "unverified" },
    });
    await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "DEVELOPER_REJECTED", build: "92" },
    });
    assert.equal(state.train.state, "blocked");
    assert.ok(state.train.stores.ios.submittedAt, "the rejection records the submission");
    w.now += 31 * MIN;
    const s = await step(w, state);
    assert.equal(s.action.id, "train:900:ios:status");
  });

  it("doesn't watch a build mismatch after a retried App Review block", async () => {
    const { w, state } = await blockedOnReview("REJECTED");
    await retryTrain(state, ctxFor(w));
    assert.equal(state.train.state, "releasing");
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "WAITING_FOR_REVIEW", build: "93" },
    });
    assert.equal(state.train.state, "blocked");
    assert.match(state.train.blockedReason, /carries build 93/);
    assert.equal(state.train.blockedCause, null);
    w.now += 31 * MIN;
    assert.equal((await step(w, state)).action, null);
  });

  it("finishes a resume whose board move failed on the next pass", async () => {
    const { w, state } = await blockedOnReview("DEVELOPER_REJECTED");
    w.moveFails.add("Releasing");
    await assert.rejects(
      record(w, state, {
        op: "status",
        platform: "ios",
        id: "train:900:ios:status",
        res: { appStoreState: "WAITING_FOR_REVIEW", build: "92" },
      }),
      /board unavailable/,
    );
    assert.equal(state.train.state, "releasing");
    assert.equal(state.train.stores.ios.state, "WAITING_FOR_REVIEW", "the result is applied");
    assert.ok(state.train.reviewResume, "the resume is still pending");
    assert.equal(w.status(900), "Blocked");
    await step(w, state);
    assert.equal(w.status(900), "Releasing");
    assert.equal(state.train.reviewResume, null);
    assert.equal(w.posted.filter((p) => p.body.includes("Release train resumed")).length, 1);
  });

  it("doesn't watch App Store Connect for a block App Review didn't cause", async () => {
    const { w, state } = await releasing();
    const r = await step(w, state);
    await record(w, state, {
      op: "promote",
      platform: "ios",
      id: r.action.id,
      res: { build: "92", submitted: true },
    });
    w.now += 31 * MIN;
    await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "WAITING_FOR_REVIEW", build: "93" },
    });
    assert.equal(state.train.state, "blocked");
    assert.doesNotMatch(w.posted.at(-1).body, /resumes by itself/);
    w.now += 31 * MIN;
    const s = await step(w, state);
    assert.equal(s.action, null);
  });

  it("asks for a manual release once a version waits for the developer", async () => {
    const { w, state } = await releasing();
    state.train.stores.ios = { submittedAt: "x", attempts: 0 };
    for (let i = 0; i < 4; i++) {
      await record(w, state, {
        op: "status",
        platform: "ios",
        id: "train:900:ios:status",
        res: { appStoreState: "PENDING_DEVELOPER_RELEASE", build: "92" },
      });
    }
    assert.equal(w.posted.filter((p) => p.body.includes("waiting for a manual release")).length, 1);
    assert.equal(state.train.state, "releasing");
  });

  it("reads App Store Connect, never re-promotes, after an unverified submission", async () => {
    const { w, state } = await releasing();
    const r = await record(w, state, {
      op: "promote",
      platform: "ios",
      id: "train:900:ios:promote",
      res: { platform: "ios", version: "1.7.1", build: "92", submitted: "unverified" },
    });
    assert.match(r.logs.join("\n"), /could not verify the submission/);
    const s = await step(w, state);
    assert.equal(s.action.commandLine, "pnpm release:status:ios version:1.7.1");
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: s.action.id,
      res: { appStoreState: "WAITING_FOR_REVIEW", build: "92" },
    });
    assert.ok(state.train.stores.ios.submittedAt, "the status read recorded the submission");
    assert.equal(state.train.state, "releasing");
  });

  it("checks App Store Connect after a failed promote before submitting again", async () => {
    const { w, state } = await releasing();
    let r = await record(w, state, {
      op: "promote",
      platform: "ios",
      rc: 1,
      id: "train:900:ios:promote",
    });
    assert.match(r.logs.join("\n"), /the ios store lane failed \(attempt 1\/3\): exit 1/);
    let s = await step(w, state);
    assert.equal(s.action.commandLine, "pnpm release:status:ios version:1.7.1");
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: s.action.id,
      res: { appStoreState: "WAITING_FOR_REVIEW", build: "92" },
    });
    assert.ok(state.train.stores.ios.submittedAt, "it had been submitted after all");
    // macOS: failed promote, then App Store Connect shows it unsubmitted → promote again.
    await record(w, state, {
      op: "promote",
      platform: "macos",
      rc: 0,
      id: "train:900:macos:promote",
    });
    s = await step(w, state);
    assert.equal(s.action.op, "status");
    await record(w, state, {
      op: "status",
      platform: "macos",
      id: s.action.id,
      res: { appStoreState: "PREPARE_FOR_SUBMISSION", build: null },
    });
    s = await step(w, state);
    assert.equal(s.action.op, "promote");
    assert.equal(s.action.platform, "macos");
    r = await record(w, state, { op: "promote", platform: "macos", rc: 1, id: s.action.id });
    await record(w, state, { op: "promote", platform: "macos", rc: 1, id: s.action.id });
    assert.equal(state.train.state, "blocked");
    assert.match(state.train.blockedReason, /the macos store lane failed 3 time\(s\)/);
  });

  it("blocks when App Store Connect carries another build", async () => {
    const { w, state } = await releasing();
    state.train.stores.ios = { submittedAt: "x", attempts: 0 };
    await record(w, state, {
      op: "status",
      platform: "ios",
      id: "train:900:ios:status",
      res: { appStoreState: "IN_REVIEW", build: "91" },
    });
    assert.match(state.train.blockedReason, /carries build 91, not the candidate 92/);
  });

  it("finds an Android promote that happened despite a failed lane", async () => {
    const { w, state } = await releasing();
    state.train.stores.ios = { submittedAt: "x", lastPollAt: new Date(w.now).toISOString() };
    state.train.stores.macos = { submittedAt: "x", lastPollAt: new Date(w.now).toISOString() };
    await record(w, state, {
      op: "promote",
      platform: "android",
      rc: 124,
      id: "train:900:android:promote",
    });
    const s = await step(w, state);
    assert.equal(s.action.commandLine, "pnpm release:status:android");
    await record(w, state, {
      op: "status",
      platform: "android",
      id: s.action.id,
      res: {
        track: "production",
        releases: [{ versionCodes: [95], status: "inProgress", userFraction: 0.2 }],
      },
    });
    assert.ok(state.train.stores.android.promotedAt);
    assert.equal(state.rollouts[0].rollout, 0.2);
    assert.equal(state.rollouts[0].halted, false);
    assert.equal(state.rollouts[0].nextStepAt, new Date(w.now + 24 * HOUR).toISOString());
    w.now += 24 * HOUR;
    assert.equal((await step(w, state)).action.id, "rollout:95:0.5", "an active rollout steps");
  });

  it("records a promote it finds halted on Play as halted, and never raises it", async () => {
    const { w, state } = await releasing();
    state.train.stores.ios = { submittedAt: "x", lastPollAt: new Date(w.now).toISOString() };
    state.train.stores.macos = { submittedAt: "x", lastPollAt: new Date(w.now).toISOString() };
    await record(w, state, {
      op: "promote",
      platform: "android",
      rc: 124,
      id: "train:900:android:promote",
    });
    const s = await step(w, state);
    assert.equal(s.action.commandLine, "pnpm release:status:android");
    const out = await record(w, state, {
      op: "status",
      platform: "android",
      id: s.action.id,
      res: {
        track: "production",
        releases: [{ versionCodes: [95], status: "halted", userFraction: 0.2 }],
      },
    });
    assert.ok(state.train.stores.android.promotedAt, "it was promoted: never promoted again");
    assert.equal(state.train.stores.android.status, "halted");
    assert.equal(state.rollouts[0].halted, true);
    assert.ok(state.rollouts[0].haltedAt);
    assert.equal(state.rollouts[0].nextStepAt, null);
    assert.match(
      out.logs.join("\n"),
      /versionCode 95 is halted on Google Play \(outside the train\); the train no longer raises it/,
    );
    assert.match(
      w.issues.get(900).body,
      /\| ⛔ Halted at 20% \| Resume it in the Play Console\. \|/,
    );
    w.now += 48 * HOUR;
    const r = await step(w, state);
    assert.ok(!String(r.action?.id ?? "").startsWith("rollout:95"), "never a step of it");
  });

  it("records a release Play reports completed as complete", async () => {
    const { w, state } = await releasing();
    state.train.stores.android = { attempts: 1, verify: true };
    await record(w, state, {
      op: "status",
      platform: "android",
      id: "train:900:android:status",
      res: {
        track: "production",
        releases: [{ versionCodes: [95], status: "completed", userFraction: 0.5 }],
      },
    });
    assert.ok(state.rollouts[0].completedAt);
    assert.equal(state.rollouts[0].rollout, 1);
    assert.equal(state.rollouts[0].nextStepAt, null);
  });

  it("blocks after three failed Vercel promotes, and records one that already happened", async () => {
    let { w, state } = await releasing();
    const done = (s) => {
      s.train.stores.ios = { releasedAt: "x" };
      s.train.stores.macos = { releasedAt: "x" };
      s.train.stores.android = { promotedAt: "x" };
    };
    done(state);
    w.promoteResult = { ok: false, status: 500, error: "HTTP 500" };
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "releasing");
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    assert.match(
      state.train.blockedReason,
      /the Vercel promote of dpl_new failed 3 time\(s\): HTTP 500/,
    );
    ({ w, state } = await releasing());
    done(state);
    w.prodSha = state.train.cutSha;
    const r = await step(w, state);
    assert.equal(r.action.did, "web already live");
    assert.equal(w.promotes.length, 0);
  });

  it("never re-cuts once approved", async () => {
    const { w, state, sha } = await releasing();
    w.addCard(44);
    w.commit({ files: ["apps/mobile/late.ts"] });
    const r = await step(w, state);
    assert.equal(r.action.type, "store-lane");
    assert.equal(state.train.cutSha, sha);
    assert.ok(!state.train.cards.includes(44), "a later card waits for the next train");
  });

  it("moves the train's cards to Releasing at approval, once; a later card stays in On Beta", async () => {
    const { w, state } = await releasing();
    assert.equal(w.status(40), "Releasing");
    assert.equal(state.train.cardColumns[40], "Releasing");
    assert.ok(w.issues.get(40).labels.includes("status:releasing"));
    w.addCard(41);
    await step(w, state);
    await step(w, state);
    assert.equal(w.status(41), "On Beta", "not in this train");
    assert.equal(w.moves.filter(([n]) => n === 40).length, 1, "a settled card isn't moved again");
  });

  it("moves the cards of a train approved before cardColumns existed on its next tick", async () => {
    const { w, state } = await releasing();
    w.drag(40, "On Beta");
    state.train.cardColumns = {};
    const r = await step(w, state);
    assert.equal(r.action.type, "store-lane");
    assert.equal(w.status(40), "Releasing");
    assert.match(r.logs.join("\n"), /moved #40 to Releasing with release train #900/);
  });

  it("swaps the card's status label, and retries only the label when that fails", async () => {
    const w = shippingWorld();
    w.issues.get(40).labels.push("status:on-beta");
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    w.labelThrows = new Set([40]);
    let r = await step(w, state);
    assert.equal(state.train.state, "releasing");
    assert.equal(w.status(40), "Releasing", "the board move stands");
    assert.match(r.logs.join("\n"), /moving #40 to Releasing failed: HTTP 502/);
    assert.equal(state.train.cardColumns[40], undefined, "not settled without its label");
    r = await step(w, state);
    assert.deepEqual(w.issues.get(40).labels, ["status:releasing"]);
    assert.equal(w.moves.filter(([n]) => n === 40).length, 1, "the board isn't written again");
    assert.equal(state.train.cardColumns[40], "Releasing");
  });

  it("retries a failed card move next tick without holding the train", async () => {
    const { w, state } = await releasing();
    w.drag(40, "On Beta");
    state.train.cardColumns = {};
    w.moveFails.add("Releasing");
    let r = await step(w, state);
    assert.equal(r.action.type, "store-lane", "the train goes on");
    assert.match(r.logs.join("\n"), /moving #40 to Releasing failed: .*trying again next tick/);
    assert.equal(w.status(40), "On Beta");
    r = await step(w, state);
    assert.equal(w.status(40), "Releasing");
  });

  it("leaves a card a person moved elsewhere where it is", async () => {
    const { w, state } = await releasing();
    w.drag(40, "Blocked");
    state.train.cardColumns = {};
    const r = await step(w, state);
    assert.equal(w.status(40), "Blocked");
    assert.match(r.logs.join("\n"), /#40 is in Blocked; left there, not moved to Releasing/);
    assert.equal(state.train.cardColumns[40], "Releasing", "not looked up again");
  });

  it("leaves a paused or claimed card alone until the label comes off", async () => {
    for (const label of ["factory-pause", "driver:interactive"]) {
      const { w, state } = await releasing();
      w.drag(40, "On Beta");
      state.train.cardColumns = {};
      w.issues.get(40).labels.push(label);
      let r = await step(w, state);
      assert.equal(w.status(40), "On Beta", label);
      assert.match(r.logs.join("\n"), new RegExp(`#40 has ${label}; not moved to Releasing`));
      r = await step(w, state);
      assert.doesNotMatch(r.logs.join("\n"), /#40 has/, "logged once");
      w.issues.get(40).labels = [];
      await step(w, state);
      assert.equal(w.status(40), "Releasing", label);
    }
  });

  it("keeps the cards in Releasing when an approved train blocks", async () => {
    const { w, state } = await releasing();
    state.train.state = "blocked";
    state.train.blockedFrom = "releasing";
    await step(w, state);
    assert.equal(w.status(40), "Releasing");
  });

  it("moves no card in a dry run", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    const r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.equal(state.train.state, "releasing");
    assert.equal(w.status(40), "On Beta");
    assert.match(r.logs.join("\n"), /DRY RUN: a real run would move #40 to Releasing/);
  });

  it("only logs the store lanes in a dry run", async () => {
    const { w, state } = await releasing();
    const dry = { FACTORY_TRAIN_DRY_RUN: "1" };
    state.train.simulated = true;
    const r = await step(w, state, dry);
    assert.equal(r.action, null);
    const text = r.logs.join("\n");
    assert.match(text, /DRY RUN: would run `pnpm release:promote:ios build_number:92/);
    assert.match(text, /DRY RUN: would run `pnpm release:promote build_number:112/);
    assert.match(
      text,
      /DRY RUN: would run `pnpm release:promote:android version_code:95 rollout:0\.2/,
    );
    const again = await step(w, state, dry);
    assert.doesNotMatch(again.logs.join("\n"), /would run/, "each is logged once");
  });

  it("re-cuts a dry run's train with real candidates once the dry run ends", async () => {
    const { w, state } = await releasing();
    state.train.simulated = true;
    const r = await step(w, state);
    assert.equal(r.action.did, "ended the dry run");
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.approval, null);
    assert.equal(w.status(900), "On Beta");
    assert.equal(w.status(40), "On Beta", "its cards go back to On Beta with it");
    assert.match(w.posted.at(-1).body, /The dry run is over/);
  });

  it("finishes even if one issue keeps refusing comments, after three tries", async () => {
    const { w, state } = await releasing();
    state.train.stores = {
      ios: { releasedAt: "x" },
      macos: { releasedAt: "x" },
      android: { promotedAt: "x" },
      web: { promotedAt: "x" },
    };
    w.commentThrows = new Set([50]);
    for (let i = 0; i < 2; i++) {
      const r = await step(w, state);
      assert.equal(r.action, null);
      assert.ok(state.train, "retried next tick");
    }
    assert.equal(w.pushedTags.length, 4, "tags pushed once, not per retry");
    const r = await step(w, state);
    assert.match(r.logs.join("\n"), /gave up announcing \/ closing #50 after 3 failures/);
    assert.equal(state.train, null);
    assert.equal(w.commentsOn(40).length, 1, "the card was announced once");
  });

  it("repairs a released card's label on the retry after a failed swap", async () => {
    const { w, state } = await releasing();
    state.train.stores = {
      ios: { releasedAt: "x" },
      macos: { releasedAt: "x" },
      android: { promotedAt: "x" },
      web: { promotedAt: "x" },
    };
    w.labelThrows = new Set([40]);
    await step(w, state);
    assert.equal(w.status(40), "Released", "the move stands");
    assert.ok(state.train, "the finish retries the card");
    await step(w, state);
    assert.deepEqual(w.issues.get(40).labels, ["status:released"]);
    assert.equal(w.moves.filter(([n, s]) => n === 40 && s === "Released").length, 1);
    assert.equal(w.commentsOn(40).length, 1, "announced once");
  });

  it("still moves a card it gave up announcing out of Releasing", async () => {
    const { w, state } = await releasing();
    assert.equal(w.status(40), "Releasing");
    state.train.stores = {
      ios: { releasedAt: "x" },
      macos: { releasedAt: "x" },
      android: { promotedAt: "x" },
      web: { promotedAt: "x" },
    };
    w.commentThrows = new Set([40]);
    for (let i = 0; i < 3; i++) await step(w, state);
    assert.equal(state.train, null);
    assert.equal(w.status(40), "Released", "no later train looks in Releasing");
  });
});

// ── Every tick ──────────────────────────────────────────────────────────────

describe("next: the Play rollout, halts and phased-release ops", () => {
  function withRollout() {
    const w = makeWorld();
    const state = bootState(w);
    state.rollouts.push({
      versionCode: 95,
      rollout: 0.2,
      nextStepAt: new Date(w.now + 24 * HOUR).toISOString(),
      halted: false,
      completedAt: null,
      sha: w.base,
      issue: 900,
    });
    return { w, state };
  }

  it("raises the rollout on its timer: 20% → 50% → 100%, then stops", async () => {
    const { w, state } = withRollout();
    assert.equal((await step(w, state)).action, null);
    w.now += 24 * HOUR;
    let r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:rollout:android version_code:95 rollout:0.5");
    assert.equal(r.action.id, "rollout:95:0.5");
    assert.equal(r.action.sha, w.base);
    await record(w, state, {
      op: "rollout",
      platform: "android",
      id: r.action.id,
      res: { versionCode: 95, rollout: 0.5 },
    });
    assert.equal(state.rollouts[0].rollout, 0.5);
    assert.equal((await step(w, state)).action, null);
    w.now += 24 * HOUR;
    r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:rollout:android version_code:95 rollout:1");
    await record(w, state, {
      op: "rollout",
      platform: "android",
      id: r.action.id,
      res: { versionCode: 95, rollout: 1, status: "completed" },
    });
    assert.ok(state.rollouts[0].completedAt);
    w.now += 48 * HOUR;
    assert.equal((await step(w, state)).action, null);
  });

  it("follows FACTORY_TRAIN_PLAY_STEPS and FACTORY_TRAIN_PLAY_STEP_H", async () => {
    const { w, state } = withRollout();
    const env = { FACTORY_TRAIN_PLAY_STEPS: "0.2,0.35,1", FACTORY_TRAIN_PLAY_STEP_H: "6" };
    state.rollouts[0].nextStepAt = new Date(w.now).toISOString();
    let r = await step(w, state, env);
    assert.equal(r.action.id, "rollout:95:0.35", "the next of the custom steps");
    await record(w, state, {
      op: "rollout",
      platform: "android",
      id: r.action.id,
      res: { versionCode: 95, rollout: 0.35 },
      env,
    });
    assert.equal(state.rollouts[0].completedAt, null, "still rolling out");
    assert.equal(Date.parse(state.rollouts[0].nextStepAt) - w.now, 6 * HOUR);
    w.now += 6 * HOUR - MIN;
    assert.equal((await step(w, state, env)).action, null, "not due before 6 h");
    w.now += MIN;
    r = await step(w, state, env);
    assert.equal(r.action.id, "rollout:95:1", "due at 6 h");
    await record(w, state, {
      op: "rollout",
      platform: "android",
      id: r.action.id,
      res: { versionCode: 95, rollout: 1 },
      env,
    });
    assert.ok(state.rollouts[0].completedAt);
  });

  it("stalls a rollout after repeated failures, with one comment, until retry", async () => {
    const { w, state } = withRollout();
    w.now += 24 * HOUR;
    for (let i = 0; i < 3; i++) {
      const r = await step(w, state);
      assert.equal(r.action?.id, "rollout:95:0.5", `attempt ${i + 1}`);
      await record(w, state, { op: "rollout", platform: "android", rc: 1, id: r.action.id });
      w.now += 31 * MIN;
    }
    assert.equal(state.rollouts[0].stalled, true);
    assert.equal(
      w.posted.filter((p) => p.issue === 900 && p.body.includes("is stuck at 20%")).length,
      1,
    );
    assert.equal((await step(w, state)).action, null);
    const out = await retryTrain(state, ctxFor(w));
    assert.match(out.retried.join("\n"), /versionCode 95 resumes/);
    assert.equal((await step(w, state)).action.id, "rollout:95:0.5");
  });

  it("halts a rollout before anything else, and never steps a halted one", async () => {
    const { w, state } = withRollout();
    w.now += 24 * HOUR;
    const out = haltAndroid(state, ctxFor(w), "95");
    assert.equal(out.haltPending, true);
    assert.match(out.next, /release-train\.sh/);
    let r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:halt:android version_code:95");
    assert.equal(r.action.id, "halt:95");
    await record(w, state, { op: "halt", platform: "android", rc: 1, id: "halt:95" });
    assert.equal((await step(w, state)).action.id, "halt:95", "a failed halt is retried");
    await record(w, state, {
      op: "halt",
      platform: "android",
      id: "halt:95",
      res: { versionCode: 95, status: "halted" },
    });
    assert.equal(state.rollouts[0].halted, true);
    assert.equal(state.rollouts[0].haltPending, false);
    r = await step(w, state);
    assert.equal(r.action, null);
    assert.throws(() => haltAndroid(state, ctxFor(w), "96"), /no tracked Google Play rollout/);
    assert.throws(() => haltAndroid(state, ctxFor(w), "x"), /requires --version-code/);
  });

  it("queues an Apple phased-release pause and runs it at the released commit", async () => {
    const { w, state } = withRollout();
    state.rollouts = [];
    state.lastProd.mobile.version = "1.7.1";
    const q = queueApplePhased(state, ctxFor(w), { platform: "ios", action: "pause" });
    assert.deepEqual(q.queued, { id: "1", platform: "ios", action: "pause", version: "1.7.1" });
    let r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:phased:ios action:pause version:1.7.1");
    assert.equal(r.action.sha, w.base);
    await record(w, state, { op: "phased", platform: "ios", id: r.action.id, res: { ok: true } });
    assert.deepEqual(state.ops, []);
    queueApplePhased(state, ctxFor(w), { platform: "macos", action: "resume", version: "0.5.0" });
    r = await step(w, state);
    assert.equal(r.action.commandLine, "pnpm release:phased action:resume version:0.5.0");
    assert.throws(() =>
      queueApplePhased(state, ctxFor(w), { platform: "android", action: "pause" }),
    );
    assert.throws(() =>
      queueApplePhased(state, ctxFor(w), { platform: "ios", action: "complete" }),
    );
  });

  it("records a phased-release pause and resume on the train's released store", async () => {
    const { w, state } = withRollout();
    state.rollouts = [];
    state.train = {
      ...emptyTrain({ issue: 900, openedAt: new Date(w.now).toISOString() }),
      state: "releasing",
      cutSha: w.base,
      approval: { at: "a", sha: w.base },
      platforms: { web: true, mobile: true, desktop: true },
      versions: { mobile: "1.7.1", desktop: "0.5.1" },
      stores: {
        ios: {
          state: "READY_FOR_SALE",
          releasedAt: "2026-12-13T17:27:54Z",
          phasedRelease: { state: "ACTIVE", currentDayNumber: 1 },
        },
      },
    };
    w.issues.set(900, { number: 900, title: "Release", body: "", state: "OPEN", labels: [] });
    const ctx = ctxFor(w);
    const pause = queueApplePhased(state, ctx, { platform: "ios", action: "pause" });
    assert.equal(pause.queued.version, "1.7.1");
    const id = pause.queued.id;
    await record(w, state, { op: "phased", platform: "ios", id: `op:${id}`, res: { ok: true } });
    assert.equal(state.train.stores.ios.phasedRelease.state, "PAUSED");
    assert.equal(state.train.stores.ios.phasedRelease.currentDayNumber, 1);
    assert.match(w.issues.get(900).body, /phased release \*\*paused\*\*/, "the body shows it now");
    const resume = queueApplePhased(state, ctx, { platform: "ios", action: "resume" });
    await record(w, state, {
      op: "phased",
      platform: "ios",
      id: `op:${resume.queued.id}`,
      res: { ok: true },
    });
    assert.equal(state.train.stores.ios.phasedRelease.state, "ACTIVE");
    assert.equal(state.train.stores.ios.phasedRelease.wasPaused, true);
    assert.match(w.issues.get(900).body, /resumed after a pause/);
    // An op on another version (the previous release) leaves the train alone.
    const old = queueApplePhased(state, ctx, {
      platform: "ios",
      action: "pause",
      version: "1.7.0",
    });
    await record(w, state, {
      op: "phased",
      platform: "ios",
      id: `op:${old.queued.id}`,
      res: { ok: true },
    });
    assert.equal(state.train.stores.ios.phasedRelease.state, "ACTIVE");
  });

  it("logs ops and steps in a dry run without running them", async () => {
    const { w, state } = withRollout();
    w.now += 24 * HOUR;
    const r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.equal(r.action, null);
    assert.match(
      r.logs.join("\n"),
      /DRY RUN: would run `pnpm release:rollout:android version_code:95 rollout:0\.5`/,
    );
  });

  it("skips a step in a no-root pass", async () => {
    const { w, state } = withRollout();
    w.now += 24 * HOUR;
    assert.equal((await step(w, state, {}, { noRoot: true })).action, null);
  });
});

describe("next: the post-release version bump", () => {
  function pending(over = {}) {
    const w = makeWorld();
    const state = bootState(w);
    state.lastProd.mobile.version = "1.7.1";
    state.lastProd.desktop.version = "0.5.1";
    state.pendingBump = {
      kind: "patch",
      reason: "post-release",
      apps: ["mobile", "desktop"],
      pr: null,
      targets: null,
      trainIssue: 900,
      markers: {},
      ...over,
    };
    w.addIssue(900, { state: "CLOSED" });
    return { w, state };
  }

  it("opens it, waits, merges it when green, and clears it", async () => {
    const { w, state } = pending();
    let r = await step(w, state);
    assert.equal(r.action.did, "opened the post-release bump PR");
    assert.deepEqual(w.bumpOpens[0].bumps, { mobile: "1.7.2", desktop: "0.5.2" });
    assert.equal(w.bumpOpens[0].reason, "post-release");
    r = await step(w, state);
    assert.match(r.logs.join("\n"), /waiting for the post-release version bump PR #501/);
    w.bumpChecks.set(501, { state: "OPEN", ready: true, headSha: hex(0xb001) });
    r = await step(w, state);
    assert.equal(r.action.did, "merged the post-release bump PR");
    assert.deepEqual(w.bumpMerges[0].expect, { mobile: "1.7.2", desktop: "0.5.2" });
    assert.equal(state.pendingBump, null);
  });

  it("drops an app main already moved past, and the whole bump when nothing is left", async () => {
    let { w, state } = pending();
    w.commit({ versions: { mobile: "1.8.0" } });
    await step(w, state);
    assert.deepEqual(w.bumpOpens[0].bumps, { desktop: "0.5.2" });
    ({ w, state } = pending());
    w.commit({ versions: { mobile: "1.7.2", desktop: "0.5.2" } });
    const r = await step(w, state);
    assert.equal(r.action.did, "post-release bump not needed");
    assert.equal(state.pendingBump, null);
  });

  it("clears it once merged or closed by hand", async () => {
    let { w, state } = pending({ pr: 77, targets: { mobile: "1.7.2" } });
    w.bumpChecks.set(77, { state: "MERGED" });
    await step(w, state);
    assert.equal(state.pendingBump, null);
    ({ w, state } = pending({ pr: 77, targets: { mobile: "1.7.2" } }));
    w.bumpChecks.set(77, { state: "CLOSED" });
    const r = await step(w, state);
    assert.match(
      r.logs.join("\n"),
      /closed without merging; the next train's pre-cut bump covers it/,
    );
    assert.equal(state.pendingBump, null);
  });

  it("comments once on the last Release issue when it needs the operator", async () => {
    const { w, state } = pending({ pr: 77, targets: { mobile: "1.7.2" } });
    w.bumpChecks.set(77, {
      state: "OPEN",
      ready: false,
      requiredChecks: "red",
      checksDetail: "ci: fail",
      mergeable: true,
      openThreads: 0,
      diffOk: true,
      refsOk: true,
    });
    await step(w, state);
    await step(w, state);
    const c = w.posted.filter((p) => p.issue === 900);
    assert.equal(c.length, 1);
    assert.match(c[0].body, /can't be merged automatically:\*\* required checks red/);
    assert.ok(state.pendingBump, "left for the operator");
  });

  it("keeps retrying a refused merge, comments once at the cap, and still merges once GitHub accepts", async () => {
    const { w, state } = pending({ pr: 77, targets: { mobile: "1.7.2" } });
    w.bumpChecks.set(77, { state: "OPEN", ready: true, headSha: hex(0xb001) });
    w.bumpMergeThrows = "GitHub refused the merge";
    for (let i = 0; i < 4; i++) await step(w, state);
    assert.equal(w.bumpMerges.length, 4, "still tries every tick");
    const c = w.posted.filter(
      (p) => p.issue === 900 && p.body.includes("Merging the post-release"),
    );
    assert.equal(c.length, 1);
    assert.match(c[0].body, /PR #77 failed 3 times\*\* \(GitHub refused the merge\)/);
    assert.ok(state.pendingBump, "the next train still waits");
    w.bumpMergeThrows = null;
    assert.equal((await step(w, state)).action.did, "merged the post-release bump PR");
    assert.equal(state.pendingBump, null);
  });

  it("clears a refused bump once it is closed by hand", async () => {
    const { w, state } = pending({ pr: 77, targets: { mobile: "1.7.2" } });
    w.bumpChecks.set(77, { state: "OPEN", ready: true, headSha: hex(0xb001) });
    w.bumpMergeThrows = "GitHub refused the merge";
    for (let i = 0; i < 3; i++) await step(w, state);
    w.bumpChecks.set(77, { state: "CLOSED" });
    await step(w, state);
    assert.equal(state.pendingBump, null);
  });

  it("gives up on a bump PR it can't open, with one comment", async () => {
    const { w, state } = pending();
    w.bumpOpenThrows = "push rejected";
    await step(w, state);
    await step(w, state);
    assert.ok(state.pendingBump);
    const r = await step(w, state);
    assert.equal(r.action.did, "gave up on the post-release bump PR");
    assert.equal(state.pendingBump, null);
    assert.equal(w.posted.filter((p) => p.body.includes("could not be opened")).length, 1);
  });

  it("only logs in a dry run", async () => {
    const { w, state } = pending();
    const r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.equal(w.bumpOpens.length, 0);
    assert.match(
      r.logs.join("\n"),
      /DRY RUN: would open the post-release version bump PR \(mobile 1\.7\.2, desktop 0\.5\.2\)/,
    );
  });
});

describe("next: the Vercel drift check", () => {
  it("turns auto-assignment back off, comments once on the open train, and is throttled", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    w.autoAssign = true;
    w.now += DRIFT_CHECK_MS;
    let r = await step(w, state);
    assert.match(r.logs.join("\n"), /auto-assignment was ON .*turned it off/);
    assert.equal(w.autoAssign, false);
    assert.equal(w.posted.filter((p) => p.body.includes("auto-assignment was back on")).length, 1);
    const calls = w.ensureCalls.length;
    await step(w, state);
    assert.equal(w.ensureCalls.length, calls, "throttled within DRIFT_CHECK_MS");
    w.autoAssign = true;
    w.now += DRIFT_CHECK_MS;
    await step(w, state);
    assert.equal(
      w.posted.filter((p) => p.body.includes("auto-assignment was back on")).length,
      1,
      "one comment per train",
    );
  });

  it("records webStaged for the support pipeline once auto-assignment is off; set-enabled 0 keeps it", async (t) => {
    const w = shippingWorld();
    const state = bootState(w);
    assert.equal(state.webStaged, false);
    await step(w, state);
    w.now += DRIFT_CHECK_MS;
    await step(w, state);
    assert.equal(state.webStaged, true, "auto-assignment found off");
    // Turning the train off leaves auto-assignment off, so web is still staged.
    const dir = mkdtempSync(join(tmpdir(), "release-train-staged-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "release-train.json");
    await saveTrainState(state, file);
    await main(["set-enabled", "--value", "0", "--state-file", file], {
      env: {},
      deps: depsFor(w),
    });
    const back = await loadTrainState(file);
    assert.equal(back.enabled, false);
    assert.equal(back.webStaged, true);
    // A dry run never turns auto-assignment off, so it never records it.
    const w2 = makeWorld();
    const s2 = bootState(w2);
    w2.autoAssign = true;
    await step(w2, s2, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.equal(s2.webStaged, false);
  });

  it("says so when auto-assignment stays on, and that notice never hides a later one", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    w.now += DRIFT_CHECK_MS;
    const ctx = ctxFor(w);
    ctx.deps.vercel.ensureStaged = async () => ({ wasOn: true, isOn: true });
    await runNext(state, ctx);
    assert.match(ctx.logs.join("\n"), /ERROR: Vercel auto-assignment is still ON/);
    const still = w.posted.filter((p) => p.body.includes("could not turn it off"));
    assert.equal(still.length, 1);
    assert.match(still[0].body, /may go to drafto\.eu without approval/);
    assert.doesNotMatch(still[0].body, /turned it off again/);
    assert.ok(still[0].body.includes(markerFor(`${state.train.id}:drift-still-on`)));
    // Later it is found on again, and this time turning it off works.
    w.autoAssign = true;
    w.now += DRIFT_CHECK_MS;
    await step(w, state);
    const fixed = w.posted.filter((p) => p.body.includes("turned it off again"));
    assert.equal(fixed.length, 1, "posted under its own marker");
    assert.ok(fixed[0].body.includes(markerFor(`${state.train.id}:drift`)));
  });

  it("only reports in a dry run, and survives a Vercel error", async () => {
    const w = makeWorld();
    const state = bootState(w);
    w.autoAssign = true;
    let r = await step(w, state, { FACTORY_TRAIN_DRY_RUN: "1" });
    assert.match(r.logs.join("\n"), /DRY RUN: Vercel auto-assignment is ON/);
    assert.equal(w.autoAssign, true);
    const w2 = makeWorld();
    const s2 = bootState(w2);
    w2.deps = null;
    const ctx = ctxFor(w2);
    ctx.deps.vercel.ensureStaged = async () => {
      throw new Error("VERCEL_RELEASE_TOKEN is not set");
    };
    await runNext(s2, ctx);
    assert.match(
      ctx.logs.join("\n"),
      /WARNING: the Vercel auto-assignment check failed: VERCEL_RELEASE_TOKEN is not set/,
    );
    r = null;
  });
});

describe("unstage-web: handing drafto.eu back to auto-assignment", () => {
  function stagedWorld() {
    const w = shippingWorld();
    const state = bootState(w);
    state.enabled = false;
    state.webStaged = true;
    w.autoAssign = false;
    return { w, state };
  }

  it("turns auto-assignment on, promotes main's head, reads it back, then clears webStaged", async () => {
    const { w, state } = stagedWorld();
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    const out = await unstageWeb(state, ctxFor(w));
    assert.deepEqual(w.autoAssignSets, [true]);
    assert.deepEqual(
      w.promotes.map((p) => p.id),
      ["dpl_head"],
    );
    assert.equal(w.prodSha, head);
    assert.equal(out.webStaged, false);
    assert.equal(out.promoted, true);
    assert.equal(state.webStaged, false);
    assert.equal(out.warnings, undefined);
  });

  it("keeps webStaged when the promote isn't confirmed, or main has no deployment yet", async () => {
    const { w, state } = stagedWorld();
    await assert.rejects(unstageWeb(state, ctxFor(w)), /no Vercel production deployment yet/);
    assert.equal(state.webStaged, true);
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "BUILDING", sha: head });
    await assert.rejects(unstageWeb(state, ctxFor(w)), /BUILDING, not READY/);
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    w.promoteResult = { ok: false, accepted: true, pending: true, error: "not confirmed" };
    await assert.rejects(unstageWeb(state, ctxFor(w)), /was not confirmed: not confirmed/);
    assert.equal(state.webStaged, true, "still staged");
  });

  // Vercel skips a head that leaves apps/web alone, like the version bump.
  function skippedHeadWorld() {
    const { w, state } = stagedWorld();
    const parent = w.head();
    w.deployments.set(parent, {
      id: "dpl_parent",
      url: "p.vercel.app",
      state: "READY",
      sha: parent,
    });
    const head = w.commit({ files: ["apps/mobile/package.json"] });
    return { w, state, parent, head };
  }

  it("promotes a web-equivalent ancestor's deployment when Vercel skipped main's head", async () => {
    const { w, state, parent } = skippedHeadWorld();
    const out = await unstageWeb(state, ctxFor(w));
    assert.deepEqual(
      w.promotes.map((p) => p.id),
      ["dpl_parent"],
    );
    assert.equal(out.viaSha, parent);
    assert.equal(out.deploymentId, "dpl_parent");
    assert.equal(out.promoted, true);
    assert.equal(state.webStaged, false);
  });

  it("skips the promote when drafto.eu already serves that ancestor", async () => {
    const { w, state, parent } = skippedHeadWorld();
    w.prodSha = parent;
    const dry = await unstageWeb(state, ctxFor(w, { FACTORY_TRAIN_DRY_RUN: "1" }));
    assert.match(dry.would, /from ancestor [0-9a-f]{12}, same web files/);
    const out = await unstageWeb(state, ctxFor(w));
    assert.deepEqual(w.promotes, []);
    assert.equal(out.promoted, false);
    assert.equal(out.viaSha, parent);
    assert.equal(state.webStaged, false);
  });

  it("falls back to a web-equivalent ancestor when main's head deployment was CANCELED", async () => {
    const { w, state, parent, head } = skippedHeadWorld();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "CANCELED", sha: head });
    const out = await unstageWeb(state, ctxFor(w));
    assert.equal(out.viaSha, parent);
    assert.deepEqual(
      w.promotes.map((p) => p.id),
      ["dpl_parent"],
    );
    assert.equal(state.webStaged, false);
  });

  it("skips the promote when drafto.eu already serves main, and warns while the train is on", async () => {
    const { w, state } = stagedWorld();
    state.enabled = true;
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    w.prodSha = head;
    const out = await unstageWeb(state, ctxFor(w));
    assert.equal(out.promoted, false);
    assert.deepEqual(w.promotes, []);
    assert.equal(state.webStaged, false);
    assert.match(out.warnings.join("\n"), /keep the factory paused/);
  });

  it("refuses while a tick is running, before it changes anything", async () => {
    const { w, state } = stagedWorld();
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    w.runnerPid = 4711;
    await assert.rejects(
      unstageWeb(state, ctxFor(w)),
      /a release-train tick is running \(pid 4711\); wait for it to exit/,
    );
    assert.equal(w.autoAssignSets, undefined);
    assert.deepEqual(w.promotes, []);
    assert.equal(state.webStaged, true);
    w.runnerPid = null;
    const out = await unstageWeb(state, ctxFor(w));
    assert.equal(out.webStaged, false);
  });

  it("refuses while the train is on and the factory isn't paused", async () => {
    const { w, state } = stagedWorld();
    state.enabled = true;
    w.factoryPaused = false;
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    await assert.rejects(unstageWeb(state, ctxFor(w)), /the factory isn't paused/);
    assert.equal(w.autoAssignSets, undefined);
    assert.equal(state.webStaged, true);
    state.enabled = false;
    const out = await unstageWeb(state, ctxFor(w));
    assert.equal(out.webStaged, false, "with the train off, no pause is needed");
  });

  it("changes nothing in a dry run", async () => {
    const { w, state } = stagedWorld();
    const head = w.head();
    w.deployments.set(head, { id: "dpl_head", url: "h.vercel.app", state: "READY", sha: head });
    const out = await unstageWeb(state, ctxFor(w, { FACTORY_TRAIN_DRY_RUN: "1" }));
    assert.equal(out.dryRun, true);
    assert.equal(w.autoAssignSets, undefined);
    assert.deepEqual(w.promotes, []);
    assert.equal(state.webStaged, true);
  });
});

// ── Blocked, retry, reset ───────────────────────────────────────────────────

describe("blocked trains", () => {
  async function blockedBuilding() {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    return { w, state };
  }

  it("moves the issue to Blocked with one comment, and stays put", async () => {
    const { w, state } = await blockedBuilding();
    assert.equal(w.status(900), "Blocked");
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(
      r.logs.join("\n"),
      /is blocked: .* \(`node scripts\/lib\/release-train\.mjs retry`\)/,
    );
    assert.equal(w.posted.filter((p) => p.body.includes("Release train blocked")).length, 1);
  });

  it("resumes as collecting when dragged back to On Beta before approval", async () => {
    const { w, state } = await blockedBuilding();
    w.drag(900, "On Beta");
    const r = await step(w, state);
    assert.equal(r.action.did, "resumed from blocked");
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.blockedReason, null);
  });

  it("retry returns to where it blocked, with fresh attempts, and re-dispatches", async () => {
    const { w, state } = await blockedBuilding();
    const out = await retryTrain(state, ctxFor(w));
    assert.deepEqual(out.retried, ["release train #900 → building"]);
    assert.equal(state.train.state, "building");
    assert.equal(state.train.lanes.mobile.attempts, 0);
    assert.equal(w.status(900), "On Beta");
    const r = await step(w, state);
    assert.deepEqual(r.action.lanes, ["mobile", "desktop"]);
    assert.equal(r.action.logKeys.mobile.endsWith("-mobile-a1"), true);
  });

  it("an approved, blocked train ignores the drag and resumes releasing on retry", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    await record(w, state, { op: "promote", platform: "ios", rc: 1, id: "train:900:ios:promote" });
    await record(w, state, { op: "promote", platform: "ios", rc: 1, id: "train:900:ios:promote" });
    await record(w, state, { op: "promote", platform: "ios", rc: 1, id: "train:900:ios:promote" });
    assert.equal(state.train.state, "blocked");
    w.drag(900, "On Beta");
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    await retryTrain(state, ctxFor(w));
    assert.equal(state.train.state, "releasing");
    assert.equal(w.status(900), "Releasing");
    assert.equal(state.train.stores.ios.attempts, 0);
  });

  it("retry with nothing to do says so; reset-train forgets the train and explains the next steps", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    assert.deepEqual((await retryTrain(state, ctxFor(w))).retried, [
      "nothing to retry: no blocked train, no stalled rollout and no failed halt",
    ]);
    await step(w, state);
    const out = await resetTrain(state, ctxFor(w));
    assert.equal(out.reset, true);
    assert.equal(out.issue, 900);
    assert.match(out.next[0], /the next tick adopts it/);
    assert.equal(state.train, null);
    assert.equal((await resetTrain(state, ctxFor(w))).reset, false);
    await step(w, state);
    assert.equal(state.train.issue, 900, "the open issue is adopted, not duplicated");
    assert.equal(w.created.length, 1);
  });
});

describe("reset-train and the cards of an approved train", () => {
  async function approved() {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    assert.equal(w.status(40), "Releasing");
    return { w, state };
  }

  it("moves them back to On Beta, where the next train collects them", async () => {
    const { w, state } = await approved();
    const out = await resetTrain(state, ctxFor(w));
    assert.deepEqual(out.cardsBack, [40]);
    assert.equal(w.status(40), "On Beta");
    assert.equal(out.next.length, 3, "nothing to drag by hand");
    await step(w, state);
    assert.ok(state.train.cards.includes(40));
  });

  it("checks every card on the board, including a move whose record wasn't saved", async () => {
    const { w, state } = await approved();
    state.train.cardColumns = {};
    const out = await resetTrain(state, ctxFor(w));
    assert.deepEqual(out.cardsBack, [40]);
    assert.equal(w.status(40), "On Beta");
    assert.deepEqual(w.issues.get(40).labels, ["status:on-beta"]);
  });

  it("leaves a card a person moved elsewhere, and doesn't report it as returned", async () => {
    const { w, state } = await approved();
    w.drag(40, "Blocked");
    const out = await resetTrain(state, ctxFor(w));
    assert.deepEqual(out.cardsBack, []);
    assert.equal(w.status(40), "Blocked");
    assert.equal(out.next.length, 3);
  });

  it("names a card whose label swap failed after the move", async () => {
    const { w, state } = await approved();
    w.labelThrows = new Set([40]);
    const out = await resetTrain(state, ctxFor(w));
    assert.deepEqual(out.cardsBack, [40]);
    assert.equal(w.status(40), "On Beta");
    assert.match(out.next.at(-1), /Give #40 the status:on-beta label/);
  });

  it("names the cards to drag by hand when a move fails", async () => {
    const { w, state } = await approved();
    w.moveFails.add("On Beta");
    const out = await resetTrain(state, ctxFor(w));
    assert.equal(state.train, null, "the train is forgotten anyway");
    assert.deepEqual(out.cardsBack, []);
    assert.match(out.next.at(-1), /Drag #40 from Releasing back to On Beta/);
    assert.equal(w.status(40), "Releasing");
  });
});

// ── Record edge cases ───────────────────────────────────────────────────────

describe("record-store-lane", () => {
  it("ignores results for a train that is not releasing or not open", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await step(w, state);
    const r = await record(w, state, {
      op: "promote",
      platform: "ios",
      id: "train:900:ios:promote",
    });
    assert.equal(r.recorded, false);
    const other = await record(w, state, {
      op: "promote",
      platform: "ios",
      id: "train:1:ios:promote",
    });
    assert.equal(other.recorded, false);
    await assert.rejects(
      () => record(w, state, { op: "status", platform: "ios", id: "train:900:ios:promote" }),
      /does not match/,
    );
    await assert.rejects(
      () => record(w, state, { op: "x", platform: "ios", id: "weird:1" }),
      /unknown store-lane id/,
    );
    assert.equal(
      (await record(w, state, { op: "halt", platform: "android", id: "halt:1" })).recorded,
      false,
    );
  });
});

// ── Operator commands ───────────────────────────────────────────────────────

describe("bootstrap", () => {
  function tagged() {
    const w = makeWorld();
    const older = w.base;
    const newer = w.commit({ files: ["apps/mobile/x.ts"] });
    w.tag("mobile@1.7.0+ios.80", older);
    w.tag("mobile@1.7.0+android.88", newer);
    w.tag("desktop@0.5.0+100", older);
    return { w, older, newer };
  }
  const opts = {
    webSha: null,
    mobileVersion: "1.7.0",
    iosBuild: "80",
    androidVersionCode: "88",
    desktopVersion: "0.5.0",
    macosBuild: "100",
  };

  it("fills lastProd from the release tags, the mobile commit being the older build's", async () => {
    const { w, older } = tagged();
    const state = emptyTrainState();
    const out = await bootstrap(state, ctxFor(w), { ...opts, webSha: older });
    assert.equal(state.bootstrapped, true);
    assert.equal(state.lastProd.web.sha, older);
    assert.deepEqual(
      { ...state.lastProd.mobile, at: null },
      {
        version: "1.7.0",
        iosVersion: "1.7.0",
        androidVersion: "1.7.0",
        sha: older,
        iosBuild: 80,
        androidVersionCode: 88,
        at: null,
      },
      "iOS (older) lacks Android's newer commit: it is still unreleased on mobile",
    );
    assert.equal(state.lastProd.desktop.sha, older);
    assert.equal(out.tags.ios, "mobile@1.7.0+ios.80");
  });

  it("takes each mobile store's own version after a partial release, recording the higher one", async () => {
    const w = makeWorld();
    const older = w.base;
    const newer = w.commit({ files: ["apps/mobile/x.ts"] });
    w.tag("mobile@1.7.1+ios.92", newer);
    w.tag("mobile@1.7.0+android.88", older);
    w.tag("desktop@0.5.0+100", older);
    const state = emptyTrainState();
    const out = await bootstrap(state, ctxFor(w), {
      ...opts,
      webSha: older,
      mobileVersion: undefined,
      iosVersion: "1.7.1",
      iosBuild: "92",
      androidVersion: "1.7.0",
      androidVersionCode: "88",
    });
    const m = state.lastProd.mobile;
    assert.equal(m.version, "1.7.1", "the next train's version goes past both stores");
    assert.equal(m.iosVersion, "1.7.1");
    assert.equal(m.androidVersion, "1.7.0");
    assert.equal(m.sha, older, "the older build's commit stays the mobile baseline");
    assert.equal(m.iosBuild, 92);
    assert.equal(m.androidVersionCode, 88);
    assert.equal(out.tags.ios, "mobile@1.7.1+ios.92");
    assert.equal(out.tags.android, "mobile@1.7.0+android.88");
  });

  it("takes --mobile-version alone for both stores, and refuses no mobile version at all", async () => {
    const { w, older } = tagged();
    const state = emptyTrainState();
    const out = await bootstrap(state, ctxFor(w), { ...opts, webSha: older });
    assert.equal(state.lastProd.mobile.iosVersion, "1.7.0");
    assert.equal(state.lastProd.mobile.androidVersion, "1.7.0");
    assert.equal(out.tags.android, "mobile@1.7.0+android.88");
    await assert.rejects(
      () =>
        bootstrap(emptyTrainState(), ctxFor(w), {
          ...opts,
          webSha: older,
          mobileVersion: undefined,
        }),
      /bootstrap requires --mobile-version \(or --ios-version and --android-version\)/,
    );
    await assert.rejects(
      () =>
        bootstrap(emptyTrainState(), ctxFor(w), {
          ...opts,
          webSha: older,
          mobileVersion: undefined,
          iosVersion: "1.7.0",
        }),
      /bootstrap requires --mobile-version/,
    );
  });

  it("pause-apple --platform ios defaults to the iOS store's own version", async () => {
    const w = makeWorld();
    const older = w.base;
    const newer = w.commit({ files: ["apps/mobile/x.ts"] });
    w.tag("mobile@1.7.0+ios.80", older);
    w.tag("mobile@1.7.1+android.89", newer);
    w.tag("desktop@0.5.0+100", older);
    const state = emptyTrainState();
    await bootstrap(state, ctxFor(w), {
      ...opts,
      webSha: older,
      mobileVersion: undefined,
      iosVersion: "1.7.0",
      androidVersion: "1.7.1",
      androidVersionCode: "89",
    });
    assert.equal(state.lastProd.mobile.version, "1.7.1");
    const q = queueApplePhased(state, ctxFor(w), { platform: "ios", action: "pause" });
    assert.equal(q.queued.version, "1.7.0");
  });

  it("takes Android's commit when Android is the older build, so iOS-only fixes stay unreleased", async () => {
    const w = makeWorld();
    const older = w.base;
    const newer = w.commit({ subject: "fix(mobile): ios crash", files: ["apps/mobile/x.ts"] });
    w.tag("mobile@1.7.0+ios.80", newer);
    w.tag("mobile@1.7.0+android.88", older);
    w.tag("desktop@0.5.0+100", older);
    const state = emptyTrainState();
    await bootstrap(state, ctxFor(w), { ...opts, webSha: newer });
    assert.equal(state.lastProd.mobile.sha, older);
    // The commit only iOS has is still mobile work for the next train.
    state.enabled = true;
    await step(w, state);
    assert.equal(state.train.platforms.mobile, true);
  });

  it("takes the merge base of builds on diverged commits, and refuses unrelated ones", async () => {
    const { w, older, newer } = tagged();
    const ctx = ctxFor(w);
    ctx.deps.repo.isAncestor = async () => false;
    const state = emptyTrainState();
    await bootstrap(state, ctx, { ...opts, webSha: newer });
    assert.equal(state.lastProd.mobile.sha, older, "the fake history's merge base");
    assert.match(ctx.logs.join("\n"), /diverged commits; the mobile baseline is their merge base/);
    const ctx2 = ctxFor(w);
    ctx2.deps.repo.isAncestor = async () => false;
    ctx2.deps.repo.mergeBase = async () => null;
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctx2, { ...opts, webSha: newer }),
      /share no history/,
    );
  });

  it("can take the web commit from Vercel", async () => {
    const { w, newer } = tagged();
    w.prodSha = newer;
    const state = emptyTrainState();
    await bootstrap(state, ctxFor(w), { ...opts, webFromVercel: true });
    assert.equal(state.lastProd.web.sha, newer);
    assert.equal(state.lastProd.web.deploymentId, "dpl_live");
  });

  it("takes the web commit drafto.eu still serves while a promote's alias job is pending", async () => {
    const { w, older, newer } = tagged();
    // Vercel already names the newer deployment as production, but drafto.eu
    // still serves the one it moves from.
    w.prodSha = older;
    w.prodDeploymentId = "dpl_from";
    const ctx = ctxFor(w);
    ctx.deps.vercel.getProject = async () => ({
      autoAssignCustomDomains: false,
      productionDeploymentId: "dpl_to",
      productionSha: newer,
    });
    const state = emptyTrainState();
    await bootstrap(state, ctx, { ...opts, webFromVercel: true });
    assert.equal(state.lastProd.web.sha, older);
    assert.equal(state.lastProd.web.deploymentId, "dpl_from");
  });

  it("refuses --web-from-vercel after a failed alias job (what serves is unknown)", async () => {
    const { w } = tagged();
    const ctx = ctxFor(w);
    ctx.deps.vercel.currentProduction = async () => ({ sha: null, deploymentId: null });
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctx, { ...opts, webFromVercel: true }),
      /no production commit/,
    );
  });

  it("refuses a missing tag, a bad version or build, no web commit, and an open train", async () => {
    const { w, older } = tagged();
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctxFor(w), { ...opts, webSha: older, iosBuild: "81" }),
      /no tag mobile@1\.7\.0\+ios\.81/,
    );
    await assert.rejects(() =>
      bootstrap(emptyTrainState(), ctxFor(w), { ...opts, webSha: older, mobileVersion: "1.7" }),
    );
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctxFor(w), { ...opts, webSha: older, macosBuild: "x" }),
      /build number/,
    );
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctxFor(w), { ...opts }),
      /--web-sha <sha> or --web-from-vercel/,
    );
    await assert.rejects(
      () => bootstrap(emptyTrainState(), ctxFor(w), { ...opts, webSha: hex(0xdead) }),
      /unknown commit/,
    );
    await assert.rejects(
      () =>
        bootstrap(emptyTrainState(), ctxFor(w), {
          ...opts,
          webSha: older,
          desktopVersion: undefined,
        }),
      /--desktop-version/,
    );
    const s = emptyTrainState();
    s.train = { issue: 1 };
    await assert.rejects(
      () => bootstrap(s, ctxFor(w), { ...opts, webSha: older }),
      /reset-train first/,
    );
  });
});

describe("promote-web (operator override)", () => {
  it("refuses before approval, promotes the web candidate after it even with stores pending", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    await assert.rejects(() => promoteWebNow(state, ctxFor(w)), /needs an approved release train/);
    w.drag(900, "Approved");
    await step(w, state);
    const out = await promoteWebNow(state, ctxFor(w));
    assert.equal(out.deploymentId, "dpl_new");
    assert.equal(state.train.stores.web.override, true);
    assert.deepEqual(w.promotes, [{ id: "dpl_new", dryRun: false }]);
    assert.deepEqual(await promoteWebNow(state, ctxFor(w)).then((o) => o.already), true);
  });

  it("only checks in a dry run, and reports a refused promote", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    const dry = await promoteWebNow(state, ctxFor(w, { FACTORY_TRAIN_DRY_RUN: "1" }));
    assert.equal(dry.dryRun, true);
    assert.deepEqual(w.promotes, [{ id: "dpl_new", dryRun: true }]);
    w.promoteResult = { ok: false, error: "deployment dpl_new is BUILDING, not READY" };
    await assert.rejects(() => promoteWebNow(state, ctxFor(w)), /BUILDING, not READY/);
  });

  it("never acts on a dry run's approval once the dry run is unset", async () => {
    const w = shippingWorld();
    const dry = { FACTORY_TRAIN_DRY_RUN: "1" };
    const state = bootState(w);
    await settle(w, state, dry);
    const sha = state.train.cutSha;
    w.deployments.set(sha, { id: "dpl_new", url: "n.vercel.app", state: "READY", sha });
    await settle(w, state, dry);
    assert.equal(state.train.state, "ready");
    w.drag(900, "Approved");
    await step(w, state, dry);
    assert.deepEqual(state.train.approval, { at: new Date(w.now).toISOString(), sha });
    assert.equal(state.train.simulated, true);
    assert.equal(state.train.candidates.web.deploymentId, "dpl_new", "a real deployment");
    // FACTORY_TRAIN_DRY_RUN unset, no real tick yet: the rehearsal approval
    // must not reach Vercel.
    await assert.rejects(
      () => promoteWebNow(state, ctxFor(w)),
      /approved in a dry run; that approval was a rehearsal/,
    );
    assert.deepEqual(
      w.promotes.filter((p) => !p.dryRun),
      [],
      "no real promote",
    );
    assert.equal(state.train.stores.web?.promotedAt ?? null, null);
    const checked = await promoteWebNow(state, ctxFor(w, dry));
    assert.equal(checked.dryRun, true, "a dry-run promote-web still only checks");
    assert.deepEqual(
      w.promotes.filter((p) => !p.dryRun),
      [],
    );
    // The next real tick ends the simulation; only a fresh approval of the
    // re-cut train lets promote-web through again.
    assert.equal((await step(w, state)).action.did, "ended the dry run");
    await assert.rejects(() => promoteWebNow(state, ctxFor(w)), /needs an approved release train/);
  });

  it("keeps a failed manual promote's attempt on disk, and blocks at the cap", async (t) => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    const file = join(tempDir(t, "release-train-promote-"), "release-train.json");
    await saveTrainState(state, file);
    w.promoteResult = { ok: false, error: "HTTP 500" };
    const promote = () =>
      main(["promote-web", "--state-file", file], {
        env: { FACTORY_TRAIN: "1" },
        deps: depsFor(w),
      });
    await assert.rejects(promote, /the Vercel promote failed: HTTP 500/);
    let train = (await loadTrainState(file)).train;
    assert.equal(train.stores.web.attempts, 1);
    assert.equal(train.stores.web.lastError, "HTTP 500");
    await assert.rejects(promote, /the Vercel promote failed: HTTP 500/);
    assert.equal((await loadTrainState(file)).train.stores.web.attempts, 2);
    await assert.rejects(promote, /the train is blocked/);
    train = (await loadTrainState(file)).train;
    assert.equal(train.stores.web.attempts, 3);
    assert.equal(train.state, "blocked");
    assert.equal(train.blockedPlatform, "web");
  });

  it("refuses an approval that isn't for the train's cut", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    state.train.approval = { ...state.train.approval, sha: "dead".repeat(10) };
    await assert.rejects(
      () => promoteWebNow(state, ctxFor(w)),
      /approval is for deaddeaddead, not its cut/,
    );
    assert.deepEqual(w.promotes, []);
    state.train.approval.sha = state.train.cutSha;
    assert.equal((await promoteWebNow(state, ctxFor(w))).deploymentId, "dpl_new");
    assert.deepEqual(w.promotes, [{ id: "dpl_new", dryRun: false }]);
  });
});

// ── Review fixes ────────────────────────────────────────────────────────────

function rolloutWorld(...entries) {
  const w = makeWorld();
  const state = bootState(w);
  const base = {
    versionCode: 95,
    rollout: 0.2,
    nextStepAt: new Date(w.now + 24 * HOUR).toISOString(),
    halted: false,
    completedAt: null,
    sha: w.base,
    issue: 900,
  };
  for (const e of entries.length ? entries : [{}]) state.rollouts.push({ ...base, ...e });
  return { w, state };
}

describe("halts that fail, and rollouts Play no longer has", () => {
  it("gives up a halt that keeps failing, frees the root step, and retry re-arms it", async () => {
    const { w, state } = rolloutWorld();
    haltAndroid(state, ctxFor(w), "95");
    queueApplePhased(state, ctxFor(w), { platform: "ios", action: "pause" });
    for (let i = 1; i <= 3; i++) {
      const r = await step(w, state);
      assert.equal(r.action?.id, "halt:95", `attempt ${i}: the halt goes first`);
      await record(w, state, { op: "halt", platform: "android", rc: 1, id: "halt:95" });
    }
    const r95 = state.rollouts[0];
    assert.equal(r95.haltPending, false);
    assert.equal(r95.haltFailed, true);
    assert.equal(r95.halted, true, "the train still never raises it");
    const told = w.posted.filter(
      (p) => p.issue === 900 && p.body.includes("versionCode 95 failed 3 times"),
    );
    assert.equal(told.length, 1);
    assert.match(told[0].body, /Halt it in the Play Console now/);
    assert.equal((await step(w, state)).action.id, "op:1", "the queued pause gets the root step");
    state.ops = [];
    w.now += 48 * HOUR;
    assert.equal((await step(w, state)).action, null, "a halt that gave up stays given up");
    const out = await retryTrain(state, ctxFor(w));
    assert.match(out.retried.join("\n"), /halt of the Google Play rollout of versionCode 95/);
    assert.equal((await step(w, state)).action.id, "halt:95");
  });

  it("saves a given-up halt before its notice; a failed post never re-arms the halt", async (t) => {
    const dir = tempDir(t, "release-train-halt-");
    const file = join(dir, "release-train.json");
    const { w, state } = rolloutWorld();
    const cap = parseKnobs({}).storeMaxAttempts;
    Object.assign(state.rollouts[0], { halted: true, haltPending: true, haltAttempts: cap - 1 });
    await saveTrainState(state, file);
    const env = { FACTORY_TRAIN: "1" };
    const deps = depsFor(w);
    const post = deps.github.comment;
    const atPost = [];
    deps.github.comment = async (n) => {
      atPost.push((await loadTrainState(file)).rollouts[0]);
      throw new Error(`HTTP 502 on #${n}`);
    };
    const rec = await main(
      [
        "record-store-lane",
        "--op",
        "halt",
        "--platform",
        "android",
        "--rc",
        "1",
        "--id",
        "halt:95",
        "--state-file",
        file,
      ],
      { env, deps },
    );
    assert.equal(rec.recorded, true, "a failed notice doesn't fail the record");
    assert.match(
      rec.log.join("\n"),
      /WARNING: could not post the halt-failed notice for versionCode 95 on #900 \(HTTP 502 on #900\)/,
    );
    assert.equal(atPost.length, 1);
    assert.equal(atPost[0].haltPending, false, "on disk before the post");
    assert.equal(atPost[0].haltFailed, true);
    let back = await loadTrainState(file);
    assert.equal(back.rollouts[0].haltPending, false);
    assert.equal(back.rollouts[0].haltFailed, true);
    assert.equal(back.rollouts[0].haltRounds, 1);
    assert.equal(back.rollouts[0].markers?.["halt-failed:95:1"], undefined);
    // GitHub still down: the next tick tries the notice again, never the halt.
    let next = await main(["next", "--state-file", file, "--no-root", "0"], { env, deps });
    assert.equal(next.action, null, "no halt:95 root step");
    assert.match(next.log.join("\n"), /could not post the halt-failed notice/);
    assert.equal(atPost.length, 2);
    // GitHub back: the notice goes out once, and the halt stays given up.
    deps.github.comment = post;
    next = await main(["next", "--state-file", file, "--no-root", "0"], { env, deps });
    assert.equal(next.action, null);
    const told = w.posted.filter((p) => p.issue === 900 && p.body.includes("failed 3 times"));
    assert.equal(told.length, 1);
    back = await loadTrainState(file);
    assert.ok(back.rollouts[0].markers["halt-failed:95:1"]);
    assert.equal(back.rollouts[0].haltPending, false);
    await main(["next", "--state-file", file, "--no-root", "0"], { env, deps });
    assert.equal(w.posted.length, 1, "posted once");
  });

  it("saves a stalled rollout before its notice, and posts a failed notice later", async () => {
    const { w, state } = rolloutWorld();
    const cap = parseKnobs({}).storeMaxAttempts;
    w.now += 24 * HOUR;
    const savesAtPost = [];
    let savesBefore = 0;
    for (let i = 1; i <= cap; i++) {
      const r = await step(w, state);
      assert.equal(r.action?.id, "rollout:95:0.5", `attempt ${i}`);
      if (i === cap) {
        savesBefore = w.saves;
        w.commentThrows = {
          has: () => {
            savesAtPost.push(w.saves);
            return true;
          },
        };
      }
      const out = await record(w, state, {
        op: "rollout",
        platform: "android",
        rc: 1,
        id: r.action.id,
      });
      if (i === cap) {
        assert.equal(out.recorded, true);
        assert.match(
          out.logs.join("\n"),
          /WARNING: could not post the rollout-stalled notice for versionCode 95 on #900/,
        );
      }
      w.now += 31 * MIN;
    }
    assert.equal(state.rollouts[0].stalled, true);
    assert.equal(savesAtPost.length, 1);
    assert.ok(savesAtPost[0] > savesBefore, "the stall was saved before the post");
    assert.equal(w.posted.length, 0);
    w.commentThrows = null;
    const r = await step(w, state);
    assert.equal(r.action, null, "a stalled rollout takes no step");
    const stuck = w.posted.filter((p) => p.issue === 900 && p.body.includes("is stuck at 20%"));
    assert.equal(stuck.length, 1);
    assert.ok(state.rollouts[0].markers["rollout-stalled:95:0.2"]);
    await step(w, state);
    assert.equal(w.posted.length, 1, "posted once");
  });

  it("ends a halt and a rollout Play refuses as not on the production track", async () => {
    let { w, state } = rolloutWorld();
    haltAndroid(state, ctxFor(w), "95");
    assert.equal((await step(w, state)).action.id, "halt:95");
    const out = await record(w, state, {
      op: "halt",
      platform: "android",
      rc: 1,
      id: "halt:95",
      log: "[12:00:01]: [!] Version code 95 is not on the production track — there is nothing to halt\n",
    });
    assert.match(out.logs.join("\n"), /not on the Google Play production track: there is nothing/);
    assert.equal(state.rollouts[0].haltPending, false);
    assert.ok(state.rollouts[0].supersededAt);
    assert.equal((await step(w, state)).action, null, "no retry of a halt Play can't do");

    ({ w, state } = rolloutWorld());
    w.now += 24 * HOUR;
    const r = await step(w, state);
    assert.equal(r.action.id, "rollout:95:0.5");
    await record(w, state, {
      op: "rollout",
      platform: "android",
      rc: 1,
      id: r.action.id,
      log: "[!] Version code 95 is not on the production track — promote it first\n",
    });
    assert.ok(state.rollouts[0].supersededAt);
    assert.equal(state.rollouts[0].stalled, false);
    w.now += 24 * HOUR;
    assert.equal((await step(w, state)).action, null);
    assert.equal(w.posted.length, 0, "no 'stuck' alert about a release that is gone");
    assert.throws(
      () => haltAndroid(state, ctxFor(w), "95"),
      /no longer on the Google Play production track/,
    );
  });

  it("stops raising a rollout Play reports halted or complete", async () => {
    for (const [msg, done] of [
      ["Version code 95 is halted on production. Resuming it is a deliberate step", "halted"],
      ["Version code 95 is already rolled out to everyone (completed)", "completedAt"],
    ]) {
      const { w, state } = rolloutWorld();
      w.now += 24 * HOUR;
      const r = await step(w, state);
      await record(w, state, {
        op: "rollout",
        platform: "android",
        rc: 1,
        id: r.action.id,
        log: `[!] ${msg}\n`,
      });
      assert.ok(state.rollouts[0][done], msg);
      assert.equal(state.rollouts[0].attempts ?? 0, 0, "not counted as a failed step");
      w.now += 24 * HOUR;
      assert.equal((await step(w, state)).action, null);
    }
  });

  it("retires an older train's unfinished rollout when a newer one promotes on Play", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    state.rollouts.push(
      {
        versionCode: 90,
        rollout: 0.5,
        nextStepAt: new Date(w.now + 2 * HOUR).toISOString(),
        halted: false,
        completedAt: null,
        sha: w.base,
        issue: 800,
      },
      { versionCode: 89, rollout: 1, completedAt: "x", sha: w.base, issue: 799 },
    );
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    assert.equal(state.train.state, "releasing");
    const out = await record(w, state, {
      op: "promote",
      platform: "android",
      id: "train:900:android:promote",
      res: { versionCode: 95, rollout: 0.2, status: "inProgress", superseded: [90] },
    });
    const old = state.rollouts.find((r) => r.versionCode === 90);
    assert.ok(old.supersededAt);
    assert.equal(old.supersededBy, 95);
    assert.match(out.logs.join("\n"), /versionCode 90 is over: versionCode 95 replaced it/);
    assert.equal(state.rollouts.find((r) => r.versionCode === 89).supersededAt, undefined);
    w.now += 3 * HOUR;
    const r = await step(w, state);
    assert.ok(r.action.id.startsWith("train:900:"), "never a step of versionCode 90");
    assert.throws(() => haltAndroid(state, ctxFor(w), "90"), /versionCode 95 replaced it/);
    assert.doesNotMatch((await retryTrain(state, ctxFor(w))).retried.join("\n"), /90/);
  });

  it("keeps an older rollout a status read still finds on the track", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    const later = new Date(w.now + 24 * HOUR).toISOString();
    for (const versionCode of [90, 88]) {
      state.rollouts.push({
        versionCode,
        rollout: 0.5,
        nextStepAt: later,
        sha: w.base,
        issue: 800,
      });
    }
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    await record(w, state, {
      op: "status",
      platform: "android",
      id: "train:900:android:status",
      res: {
        track: "production",
        releases: [
          { versionCodes: [95], status: "inProgress", userFraction: 0.2 },
          { versionCodes: [90], status: "halted", userFraction: 0.5 },
        ],
      },
    });
    assert.ok(state.train.stores.android.promotedAt);
    assert.equal(state.rollouts.find((r) => r.versionCode === 90).supersededAt, undefined);
    assert.ok(state.rollouts.find((r) => r.versionCode === 88).supersededAt);
  });

  it("holds a rollout's steps while its Release issue has factory-pause, but not a halt", async () => {
    let { w, state } = rolloutWorld();
    w.addIssue(900, { labels: ["release-train", "factory-pause"], state: "CLOSED" });
    w.now += 24 * HOUR;
    let r = await step(w, state);
    assert.equal(r.action, null);
    assert.match(r.logs.join("\n"), /versionCode 95 is held \(factory-pause on #900\)/);
    w.issues.get(900).labels = ["release-train"];
    assert.equal((await step(w, state)).action.id, "rollout:95:0.5");

    ({ w, state } = rolloutWorld());
    w.addIssue(900, { labels: ["release-train", "factory-pause"], state: "CLOSED" });
    haltAndroid(state, ctxFor(w), "95");
    r = await step(w, state);
    assert.equal(r.action.id, "halt:95", "the emergency stop still runs");
  });
});

describe("queued ops with no tick to run them", () => {
  it("next --ops-only runs the queued halt with the train off, and nothing else", async () => {
    // 96's step is due now (T0 is the world's clock).
    const { w, state } = rolloutWorld(
      {},
      { versionCode: 96, nextStepAt: new Date(T0).toISOString() },
    );
    state.enabled = false;
    const out = haltAndroid(state, ctxFor(w), "95");
    assert.match(out.warnings[0], /the release train is off .*so no tick runs it/);
    assert.match(out.next, /no tick will run .*release-train\.sh run-ops/);
    const off = { FACTORY_TRAIN: "0" };
    let ctx = ctxFor(w, off, { opsOnly: true });
    assert.equal((await runNext(state, ctx)).id, "halt:95");
    await record(w, state, {
      op: "halt",
      platform: "android",
      id: "halt:95",
      res: { versionCode: 95, status: "halted" },
    });
    ctx = ctxFor(w, off, { opsOnly: true });
    assert.equal(await runNext(state, ctx), null, "no rollout step, though 96's is due");
    assert.match(ctx.logs.join("\n"), /no queued halt or phased-release op to run/);
    assert.equal((await step(w, state)).action.id, "rollout:96:0.5", "a tick would step it");
  });

  it("warns when a dry run would never run the op; says nothing when a tick will", () => {
    const { w, state } = rolloutWorld();
    const out = haltAndroid(state, ctxFor(w, { FACTORY_TRAIN_DRY_RUN: "1" }), "95");
    assert.match(out.warnings.join("\n"), /FACTORY_TRAIN_DRY_RUN is on/);
    const q = queueApplePhased(state, ctxFor(w), { platform: "ios", action: "pause" });
    assert.equal(q.warnings, undefined);
    assert.match(q.next, /^the next release-train tick runs the ios phased-release pause/);
    state.enabled = false;
    const q2 = queueApplePhased(state, ctxFor(w), { platform: "ios", action: "resume" });
    assert.match(q2.warnings[0], /the release train is off/);
  });

  it("skips the ops of a root release-train.sh found in use, and runs the other root's", async () => {
    const { w, state } = rolloutWorld();
    state.enabled = false;
    state.rollouts[0].haltPending = true;
    queueApplePhased(state, ctxFor(w), { platform: "macos", action: "pause", version: "0.5.0" });
    const off = { FACTORY_TRAIN: "0" };
    const a = await runNext(state, ctxFor(w, off, { opsOnly: true, skipRoots: ["mobile"] }));
    assert.match(a.id, /^op:/, "the macOS pause runs while the mobile root is busy");
    assert.ok(state.rollouts[0].haltPending, "the halt stays queued");
    const b = await runNext(
      state,
      ctxFor(w, off, { opsOnly: true, skipRoots: ["mobile", "desktop"] }),
    );
    assert.equal(b, null, "nothing runs when both roots are busy");
  });

  it("parseSkipRoots takes mobile and desktop only", () => {
    assert.deepEqual(parseSkipRoots(undefined), []);
    assert.deepEqual(parseSkipRoots("mobile, desktop"), ["mobile", "desktop"]);
    assert.throws(() => parseSkipRoots("mobile,web"), /unknown root web/);
  });

  it("main(): --skip-roots reaches the ops pass", async (t) => {
    const dir = tempDir(t, "release-train-skip-");
    const file = join(dir, "release-train.json");
    const { w, state } = rolloutWorld();
    state.enabled = false;
    state.rollouts[0].haltPending = true;
    await saveTrainState(state, file);
    const out = await main(
      ["next", "--ops-only", "1", "--skip-roots", "mobile", "--state-file", file],
      { env: {}, deps: depsFor(w) },
    );
    assert.equal(out.action, null, "the halt's root is busy, so nothing runs");
  });

  it("main(): next --ops-only 1 needs no FACTORY_TRAIN", async (t) => {
    const dir = tempDir(t, "release-train-ops-");
    const file = join(dir, "release-train.json");
    const { w, state } = rolloutWorld();
    state.enabled = false;
    state.rollouts[0].haltPending = true;
    await saveTrainState(state, file);
    const out = await main(["next", "--ops-only", "1", "--state-file", file], {
      env: {},
      deps: depsFor(w),
    });
    assert.equal(out.action.id, "halt:95");
    const tick = await main(["next", "--state-file", file], { env: {}, deps: depsFor(w) });
    assert.equal(tick.action, null, "a plain tick with the train off does nothing");
  });
});

describe("the cut after a version bump", () => {
  const green = {
    state: "OPEN",
    ready: true,
    requiredChecks: "green",
    openThreads: 0,
    diffOk: true,
    refsOk: true,
    mergeable: true,
    headSha: hex(0xb001),
  };

  it("works the train out again at the merge commit: what merged meanwhile ships with it", async () => {
    const w = makeWorld();
    w.addCard(40, "mobile card");
    w.commit({ subject: "feat(mobile): offline search", files: ["apps/mobile/s.ts"] });
    const state = bootState(w);
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    assert.deepEqual(state.train.platforms, { web: false, mobile: true, desktop: false });
    // While the bump PR's checks run, a web card merges, closing a support issue.
    w.addCard(41, "web card");
    w.support.set(51, { title: "web bug", state: "closed", stateReason: "completed" });
    w.commit({ subject: "fix(web): bug", body: "Fixes #51", files: ["apps/web/src/x.ts"] });
    w.bumpChecks.set(501, green);
    const r = await step(w, state);
    assert.equal(r.action.did, "cut");
    assert.equal(state.train.cutSha, w.head(), "the bump's merge commit, on top of the fix");
    assert.deepEqual(state.train.platforms, { web: true, mobile: true, desktop: false });
    assert.deepEqual(state.train.cards, [40, 41]);
    assert.deepEqual(state.train.supportIssues, [51]);
    assert.deepEqual(state.train.supportPlatforms[51], ["web"]);
    assert.deepEqual(state.train.versions, { mobile: "1.8.0", desktop: null });
    assert.match(r.logs.join("\n"), /web changes merged to main while the version bump PR #501/);
  });

  it("checks an app that joined during the bump, and re-cuts when it needs a bump too", async () => {
    for (const [released, want] of [
      ["0.5.0", "building"],
      ["0.5.1", "collecting"],
    ]) {
      const w = makeWorld();
      w.addCard(40);
      w.commit({ subject: "feat(mobile): x", files: ["apps/mobile/s.ts"] });
      const state = bootState(w);
      state.lastProd.desktop.version = released;
      await step(w, state);
      w.ownerComment(900, "/cut");
      await step(w, state);
      assert.equal(state.train.state, "bumping");
      w.commit({ subject: "fix(desktop): y", files: ["apps/desktop/d.ts"] });
      w.bumpChecks.set(501, green);
      const r = await step(w, state);
      assert.equal(state.train.state, want, `desktop live at ${released}`);
      if (want === "building") {
        assert.deepEqual(state.train.versions, { mobile: "1.8.0", desktop: "0.5.1" });
        assert.equal(state.train.platforms.desktop, true);
      } else {
        assert.equal(r.action.did, "re-cut");
        assert.match(w.posted.at(-1).body, /desktop needs a version bump of its own/);
        assert.equal(state.train.cutRequested, true, "the operator's /cut still stands");
      }
    }
  });

  it("re-reads a planned app at the squash cut: a feat merged meanwhile turns its patch into a minor", async () => {
    const w = makeWorld();
    w.commit({ subject: "fix(mobile): crash", files: ["apps/mobile/a.ts"] });
    const state = bootState(w);
    state.lastProd.mobile.version = "1.7.1";
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    assert.deepEqual(w.bumpOpens[0].bumps, { mobile: "1.7.2" });
    // While the patch bump PR waits for its checks, a feat for mobile merges.
    w.commit({ subject: "feat(mobile): offline search", files: ["apps/mobile/s.ts"] });
    w.bumpChecks.set(501, green);
    const r = await step(w, state);
    assert.equal(r.action.did, "re-cut", "never ships the feat as 1.7.2");
    assert.equal(state.train.state, "collecting");
    assert.match(
      w.posted.at(-1).body,
      /mobile \(1\.7\.2 at [0-9a-f]{12}\) now needs a further minor version bump/,
    );
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    assert.deepEqual(w.bumpOpens[1].bumps, { mobile: "1.8.0" }, "the next cut opens the minor");
  });

  it("re-reads a planned app's version at the squash cut when another PR changed it", async () => {
    const w = makeWorld();
    w.commit({ subject: "fix(mobile): crash", files: ["apps/mobile/a.ts"] });
    w.commit({ subject: "fix(desktop): y", files: ["apps/desktop/d.ts"] });
    const state = bootState(w);
    state.lastProd.mobile.version = "1.7.1";
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "bumping");
    assert.deepEqual(state.train.versions, { mobile: "1.7.2", desktop: "0.5.1" });
    w.commit({
      subject: "chore(desktop): 0.6.0",
      files: ["apps/desktop/package.json"],
      versions: { desktop: "0.6.0" },
    });
    w.bumpChecks.set(501, green);
    const r = await step(w, state);
    assert.equal(r.action.did, "cut");
    assert.deepEqual(state.train.versions, { mobile: "1.7.2", desktop: "0.6.0" });
    assert.match(
      r.logs.join("\n"),
      /desktop is 0\.6\.0 at the cut [0-9a-f]{12}, not the planned 0\.5\.1/,
    );
  });
});

describe("adopting a Release issue after reset-train", () => {
  it("posts the new train's own comments, and never replays an earlier train's /cut", async () => {
    const w = shippingWorld();
    w.addIssue(777, { labels: ["release-train"], status: "On Beta" });
    w.ownerComment(777, "/cut");
    w.ownerComment(777, `🚂 **Release candidates are ready.** ${markerFor("ready:0")}`);
    w.ownerComment(777, `🚂 **Release candidates are ready.** ${markerFor("0badc0de:ready:0")}`);
    w.commit({ files: ["apps/web/late.ts"], time: Math.floor((w.now - 10 * MIN) / 1000) });
    w.ci = "failed";
    const state = bootState(w);
    let r = await step(w, state);
    assert.equal(state.train.issue, 777);
    assert.match(r.logs.join("\n"), /ignoring 1 \/cut comment\(s\) an earlier train left on #777/);
    r = await step(w, state);
    assert.equal(state.train.state, "collecting", "neither the quiet period nor CI is skipped");
    assert.equal(state.train.cutRequested, false);
    assert.equal(w.posted.filter((p) => p.body.includes("Cutting now")).length, 0);
    w.now += 3 * HOUR;
    w.ci = "green";
    await toReady(w, state);
    const ready = w.posted.filter(
      (p) => p.issue === 777 && p.body.includes("Release candidates are ready"),
    );
    assert.equal(ready.length, 1, "posted, despite the earlier trains' ready:0 markers");
    assert.ok(ready[0].body.includes(markerFor(`${state.train.id}:ready:0`)));
  });
});

describe("a lane that built but didn't tag", () => {
  async function untagged() {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    w.tag("mobile@1.7.1+ios.92", state.train.cutSha);
    await step(w, state);
    assert.equal(state.train.state, "blocked");
    return { w, state };
  }

  it("reads the tags again after retry, so a tag pushed by hand needs no rebuild", async () => {
    const { w, state } = await untagged();
    w.tag("mobile@1.7.1+android.95", state.train.cutSha);
    await retryTrain(state, ctxFor(w));
    const r = await step(w, state);
    assert.match(
      r.logs.join("\n"),
      /mobile candidates, tagged after the lane ran: mobile@1\.7\.1\+ios\.92, mobile@1\.7\.1\+android\.95/,
    );
    assert.deepEqual(state.train.candidates.android, {
      versionCode: 95,
      tag: "mobile@1.7.1+android.95",
    });
    const next = await step(w, state);
    assert.deepEqual(next.action.lanes, ["desktop"], "only the lane that never ran");
  });

  it("builds the lane again when its tags are still missing", async () => {
    const { w, state } = await untagged();
    await retryTrain(state, ctxFor(w));
    const r = await step(w, state);
    assert.match(r.logs.join("\n"), /are still missing for android; building it again/);
    assert.deepEqual(r.action.lanes, ["mobile", "desktop"]);
  });
});

describe("a block whose board move failed", () => {
  it("finishes the move next tick, and never reads the old column as a drag back", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    w.moveFails.add("Blocked");
    await assert.rejects(() => step(w, state), /board unavailable/);
    assert.equal(state.train.state, "blocked", "saved before the move");
    assert.equal(w.status(900), "On Beta");
    assert.equal(w.posted.filter((p) => p.body.includes("Release train blocked")).length, 0);
    const r = await step(w, state);
    assert.equal(r.action, null);
    assert.equal(state.train.state, "blocked", "not resumed as collecting");
    assert.equal(w.status(900), "Blocked");
    assert.equal(w.posted.filter((p) => p.body.includes("Release train blocked")).length, 1);
    w.drag(900, "On Beta");
    assert.equal((await step(w, state)).action.did, "resumed from blocked");
  });
});

describe("an Approved column from before the candidates", () => {
  it("moves an adopted issue whose move to On Beta failed back, instead of approving", async () => {
    const w = shippingWorld();
    w.addIssue(777, { labels: ["release-train"], status: "Approved" });
    w.moveFails.add("On Beta");
    const state = bootState(w);
    await assert.rejects(() => step(w, state), /board unavailable/);
    assert.equal(state.train.issue, 777, "the train is saved before the move");
    assert.equal(w.status(777), "Approved");
    await toReady(w, state);
    assert.equal(state.train.approval, null);
    assert.equal(w.status(777), "On Beta");
    assert.equal(w.posted.filter((p) => p.body.includes("Moved back to On Beta")).length, 1);
    w.drag(777, "Approved");
    assert.equal((await step(w, state)).action.did, "approved");
  });

  it("ignores a drag to Approved made while the candidates were building", async () => {
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    const sha = state.train.cutSha;
    w.drag(900, "Approved");
    w.deployments.set(sha, { id: "dpl_new", url: "n.vercel.app", state: "READY", sha });
    await dispatched(w, state, "mobile", { pid: 111, rc: 0 });
    await dispatched(w, state, "desktop", { pid: 222, rc: 0 });
    w.tag("mobile@1.7.1+ios.92", sha);
    w.tag("mobile@1.7.1+android.95", sha);
    w.tag("desktop@0.5.1+112", sha);
    await settle(w, state);
    assert.equal(state.train.state, "ready");
    assert.equal(state.train.approval, null);
    assert.equal(w.status(900), "On Beta");
  });
});

describe("gate labels cover what they were added for", () => {
  it("takes prod-migrated off when a re-cut adds a migration; one added for the new list stays", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/1_a.sql"] });
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    assert.ok(state.train.gateLabels["prod-migrated"].covers);
    w.commit({ files: ["supabase/migrations/2_b.sql"] });
    assert.equal((await step(w, state)).action.did, "re-cut");
    assert.ok(w.issues.get(900).labels.includes("prod-migrated"), "kept until the new cut");
    await settle(w, state);
    assert.equal(state.train.state, "building");
    assert.deepEqual(state.train.migrations, [
      "supabase/migrations/1_a.sql",
      "supabase/migrations/2_b.sql",
    ]);
    assert.ok(!w.issues.get(900).labels.includes("prod-migrated"));
    const c = w.posted.filter((p) => p.body.includes("Removed `prod-migrated`"));
    assert.equal(c.length, 1);
    assert.match(c[0].body, /- `supabase\/migrations\/2_b\.sql`/);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    await step(w, state);
    assert.ok(w.issues.get(900).labels.includes("prod-migrated"), "added after the cut: kept");
  });

  it("keeps the label across a re-cut that leaves the migration list as it was", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/1_a.sql"] });
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    w.commit({ files: ["apps/desktop/late.ts"] });
    assert.equal((await step(w, state)).action.did, "re-cut");
    await settle(w, state);
    assert.equal(state.train.state, "building");
    assert.ok(w.issues.get(900).labels.includes("prod-migrated"));
    assert.deepEqual(w.labelsRemoved, []);
  });

  it("takes prod-migrated off when a re-cut changes a migration's SQL under the same name", async () => {
    const w = shippingWorld();
    w.commit({
      files: ["supabase/migrations/1_a.sql"],
      contents: { "supabase/migrations/1_a.sql": "create table a ();" },
    });
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    const covered = state.train.gateLabels["prod-migrated"].covers;
    assert.ok(covered);
    // A fix PR edits the migration's SQL before approval: the name is unchanged.
    w.commit({
      files: ["supabase/migrations/1_a.sql"],
      contents: { "supabase/migrations/1_a.sql": "create table a (id int);" },
    });
    assert.equal((await step(w, state)).action.did, "re-cut");
    await settle(w, state);
    assert.equal(state.train.state, "building");
    assert.deepEqual(state.train.migrations, ["supabase/migrations/1_a.sql"]);
    assert.notEqual(state.train.migrationsHash, covered);
    assert.ok(!w.issues.get(900).labels.includes("prod-migrated"), "the edited SQL isn't covered");
    assert.deepEqual(w.labelsRemoved, [[900, "prod-migrated"]]);
    const c = w.posted.filter((p) => p.body.includes("Removed `prod-migrated`"));
    assert.equal(c.length, 1);
    assert.match(c[0].body, /its SQL changed/);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    await step(w, state);
    assert.ok(w.issues.get(900).labels.includes("prod-migrated"), "added for the new SQL: kept");
  });

  it("a label added before the cut vouches for nothing listed yet", async () => {
    const w = shippingWorld();
    w.commit({
      files: ["supabase/migrations/1_a.sql"],
      time: Math.floor((w.now - 10 * MIN) / 1000),
    });
    const state = bootState(w);
    await step(w, state);
    w.issues.get(900).labels.push("prod-migrated");
    await step(w, state);
    assert.equal(state.train.state, "collecting");
    assert.equal(state.train.gateLabels["prod-migrated"].covers, null);
    w.now += 3 * HOUR;
    await settle(w, state);
    assert.equal(state.train.state, "building");
    assert.deepEqual(w.labelsRemoved, [[900, "prod-migrated"]]);
  });

  it("takes off a label added while the cutting tick ran, before the body listed the cut", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/1_a.sql"] });
    const state = bootState(w);
    await step(w, state);
    assert.equal(state.train.state, "collecting");
    assert.match(w.issues.get(900).body, /No migrations/);
    // The operator adds prod-migrated after this tick read the issue, while
    // the tick works out the cut: the body they saw still said "No migrations".
    const ctx = ctxFor(w);
    const diffAddedNames = ctx.deps.repo.diffAddedNames;
    ctx.deps.repo.diffAddedNames = async (...a) => {
      w.issues.get(900).labels.push("prod-migrated");
      return diffAddedNames(...a);
    };
    assert.equal((await runNext(state, ctx)).did, "cut");
    assert.match(w.issues.get(900).body, /1_a\.sql/);
    assert.equal(state.train.gateLabels["prod-migrated"].covers, null, "vouches for nothing");
    await step(w, state);
    assert.deepEqual(w.labelsRemoved, [[900, "prod-migrated"]]);
    assert.equal(w.posted.filter((p) => p.body.includes("Removed `prod-migrated`")).length, 1);
    assert.ok(!w.issues.get(900).labels.includes("prod-migrated"));
  });

  it("accepts a label added after the body showed the cut's migrations", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/migrations/1_a.sql"] });
    const state = bootState(w);
    await step(w, state);
    await step(w, state);
    assert.equal(state.train.state, "building");
    assert.match(w.issues.get(900).body, /1_a\.sql/);
    w.issues.get(900).labels.push("prod-migrated");
    await toReady(w, state);
    assert.ok(state.train.gateLabels["prod-migrated"].covers);
    w.drag(900, "Approved");
    assert.equal((await step(w, state)).action.did, "approved");
    assert.deepEqual(w.labelsRemoved, []);
  });

  it("takes hosted-config-applied off when config.toml changes again", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/config.toml"], contents: { "supabase/config.toml": "v1" } });
    const state = bootState(w);
    await toReady(w, state);
    w.issues.get(900).labels.push("hosted-config-applied");
    await step(w, state);
    w.commit({ files: ["supabase/config.toml"], contents: { "supabase/config.toml": "v2" } });
    assert.equal((await step(w, state)).action.did, "re-cut");
    await settle(w, state);
    assert.deepEqual(w.labelsRemoved, [[900, "hosted-config-applied"]]);
    assert.equal(
      w.posted.filter((p) => p.body.includes("Removed `hosted-config-applied`")).length,
      1,
    );
  });

  // Through main(), which saves only after a normal return: what a failed
  // tick leaves on disk.
  async function tickFile(w, file) {
    return main(["next", "--state-file", file], { env: { FACTORY_TRAIN: "1" }, deps: depsFor(w) });
  }
  async function tickUntilFails(w, file) {
    for (let i = 0; i < 20; i++) {
      try {
        await tickFile(w, file);
      } catch (err) {
        return err;
      }
    }
    throw new Error("the cut never failed");
  }

  it("fails the cut when a migration's SQL can't be read, and fingerprints it once it can", async (t) => {
    const w = shippingWorld();
    const mig = "supabase/migrations/1_a.sql";
    w.commit({ files: [mig] });
    w.showFileThrows.add(mig);
    const file = join(tempDir(t, "release-train-mig-"), "release-train.json");
    await saveTrainState(bootState(w), file);
    assert.match((await tickUntilFails(w, file)).message, /unable to read/);
    let train = (await loadTrainState(file)).train;
    assert.equal(train.state, "collecting");
    assert.equal(train.cutSha, null);
    assert.equal(train.migrationsHash ?? null, null, "no fingerprint of unread SQL");
    w.showFileThrows.clear();
    for (let i = 0; i < 20 && train.state !== "building"; i++) {
      await tickFile(w, file);
      train = (await loadTrainState(file)).train;
    }
    assert.equal(train.state, "building");
    assert.match(train.migrationsHash, /^[0-9a-f]+$/);
  });

  it("fingerprints a config.toml git reports absent as deleted", async () => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/config.toml"] });
    w.deletedFiles.add("supabase/config.toml");
    const state = bootState(w);
    await settle(w, state);
    assert.equal(state.train.state, "building");
    assert.equal(state.train.hostedConfig, true);
    assert.equal(state.train.hostedConfigHash, "deleted");
  });

  it("fails the cut when a present config.toml can't be read, instead of calling it deleted", async (t) => {
    const w = shippingWorld();
    w.commit({ files: ["supabase/config.toml"] });
    w.showFileThrows.add("supabase/config.toml");
    const file = join(tempDir(t, "release-train-cfg-"), "release-train.json");
    await saveTrainState(bootState(w), file);
    assert.match((await tickUntilFails(w, file)).message, /unable to read/);
    const train = (await loadTrainState(file)).train;
    assert.equal(train.cutSha, null);
    assert.equal(train.hostedConfigHash ?? null, null, "never recorded as deleted");
  });
});

describe("a failed Release issue body edit loses no record", () => {
  // deps whose body edit fails, after noting what the state file held then.
  function failingBody(w, file) {
    const deps = depsFor(w);
    const seen = [];
    deps.github.editBody = async () => {
      seen.push(await loadTrainState(file));
      throw new Error("HTTP 502 from api.github.com");
    };
    return { deps, seen };
  }

  it("record-dispatch saves the started build before the body edit, and still records it", async (t) => {
    const file = join(tempDir(t, "release-train-sync-"), "release-train.json");
    const w = shippingWorld();
    const state = bootState(w);
    await settle(w, state);
    assert.equal(state.train.state, "building");
    state.train.bodyHash = null; // the body is due a rewrite
    await saveTrainState(state, file);
    const { deps, seen } = failingBody(w, file);
    const logPath = "/logs/release-train/beta-lane-mobile-k.log";
    const output = {
      dispatched: [{ id: "mobile", pid: 111, logPath, exitPath: `${logPath}.exit` }],
      failed: [],
      skipped: [],
    };
    const out = await main(
      [
        "record-dispatch",
        "--lane",
        "mobile",
        "--json",
        JSON.stringify(output),
        "--sha",
        state.train.cutSha,
        "--state-file",
        file,
      ],
      { env: {}, deps },
    );
    assert.equal(out.recorded, true);
    assert.equal(out.started, true);
    assert.match(out.log.join("\n"), /WARNING: could not update Release issue #900's body/);
    assert.equal(seen.length, 1, "the edit was tried");
    for (const s of [seen[0], await loadTrainState(file)]) {
      assert.equal(s.train.lanes.mobile.pid, 111);
      assert.equal(s.train.lanes.mobile.exitPath, `${logPath}.exit`);
      assert.equal(s.train.lanes.mobile.attempts, 1);
    }
    // The next tick waits for that build instead of dispatching it again.
    w.alive.add(111);
    w.mtimes.set(logPath, w.now);
    const next = await main(["next", "--state-file", file], {
      env: { FACTORY_TRAIN: "1" },
      deps: depsFor(w),
    });
    assert.deepEqual(next.action.lanes, ["desktop"]);
  });

  it("record-store-lane saves a store submission before the body edit, so it is never resubmitted", async (t) => {
    const file = join(tempDir(t, "release-train-sync-"), "release-train.json");
    const w = shippingWorld();
    const state = bootState(w);
    await toReady(w, state);
    w.drag(900, "Approved");
    await step(w, state);
    assert.equal(state.train.state, "releasing");
    state.train.bodyHash = null;
    await saveTrainState(state, file);
    const recordLane = async (deps, { op, platform, res }) => {
      deps.proc.readTail = () => result(res);
      return main(
        [
          "record-store-lane",
          "--op",
          op,
          "--platform",
          platform,
          "--rc",
          "0",
          "--log",
          "/logs/x.log",
          "--id",
          `train:900:${platform}:${op}`,
          "--state-file",
          file,
        ],
        { env: {}, deps },
      );
    };
    let { deps, seen } = failingBody(w, file);
    let out = await recordLane(deps, {
      op: "promote",
      platform: "ios",
      res: { platform: "ios", version: "1.7.1", build: "92", submitted: true },
    });
    assert.equal(out.recorded, true);
    assert.match(out.log.join("\n"), /WARNING: could not update Release issue #900's body/);
    assert.ok(seen[0].train.stores.ios.submittedAt, "on disk before the GitHub call");
    assert.ok((await loadTrainState(file)).train.stores.ios.submittedAt);
    const next = await main(["next", "--state-file", file], {
      env: { FACTORY_TRAIN: "1" },
      deps: depsFor(w),
    });
    assert.equal(next.action.id, "train:900:macos:promote", "iOS is not submitted again");

    ({ deps, seen } = failingBody(w, file));
    const s = await loadTrainState(file);
    s.train.bodyHash = null;
    await saveTrainState(s, file);
    out = await recordLane(deps, {
      op: "promote",
      platform: "android",
      res: { platform: "android", versionCode: 95, rollout: 0.2, status: "inProgress" },
    });
    assert.equal(out.recorded, true);
    for (const st of [seen[0], await loadTrainState(file)]) {
      assert.ok(st.train.stores.android.promotedAt);
      assert.equal(st.rollouts.length, 1);
      assert.equal(st.rollouts[0].versionCode, 95);
    }
  });
});

// ── CLI ─────────────────────────────────────────────────────────────────────

describe("CLI", () => {
  const scratch = (t) => tempDir(t, "release-train-cli-");
  const run = (args, env = {}) =>
    spawnSync("node", [CLI, ...args], { encoding: "utf8", env: hermeticEnv(env) });

  it("next with the train off prints a null action and still writes nothing it shouldn't", (t) => {
    const dir = scratch(t);
    const file = join(dir, "logs", "release-train.json");
    const r = run(["next", "--state-file", file]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.action, null);
    assert.match(out.log.join("\n"), /off/);
  });

  it("set-enabled writes enabled for the support pipeline; status reads it", (t) => {
    const dir = scratch(t);
    const file = join(dir, "release-train.json");
    let r = run(["set-enabled", "--value", "1", "--state-file", file]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { enabled: true });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).enabled, true);
    r = run(["status", "--state-file", file]);
    assert.equal(JSON.parse(r.stdout).enabled, true);
    r = run(["set-enabled", "--value", "yes", "--state-file", file]);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr).error, /--value must be 0 or 1/);
  });

  it("prints {error} and exits 1 on an unknown subcommand or a missing flag", (t) => {
    const dir = scratch(t);
    let r = run(["nope", "--state-file", join(dir, "s.json")]);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr).error, /Unknown subcommand: nope/);
    r = run(["record-dispatch", "--state-file", join(dir, "s.json")]);
    assert.match(JSON.parse(r.stderr).error, /requires --lane/);
    r = run([
      "record-store-lane",
      "--op",
      "promote",
      "--platform",
      "ios",
      "--rc",
      "x",
      "--state-file",
      join(dir, "s.json"),
    ]);
    assert.match(JSON.parse(r.stderr).error, /--rc must be an exit code/);
    r = run(["halt-android", "--version-code", "95", "--state-file", join(dir, "s.json")]);
    assert.match(JSON.parse(r.stderr).error, /no tracked Google Play rollout/);
  });

  it("runs a subcommand through main() with injected deps, holding the lock", async (t) => {
    const dir = scratch(t);
    const file = join(dir, "release-train.json");
    const w = makeWorld();
    const s = bootState(w);
    s.rollouts.push({ versionCode: 95, rollout: 0.2, nextStepAt: "x", sha: w.base });
    await saveTrainState(s, file);
    const out = await main(["halt-android", "--version-code", "95", "--state-file", file], {
      env: {},
      deps: depsFor(w),
    });
    assert.equal(out.haltPending, true);
    const back = await loadTrainState(file);
    assert.equal(back.rollouts[0].haltPending, true);
    assert.equal(existsSync(`${file}.lock`), false);
    const next = await main(["next", "--state-file", file, "--no-root", "0"], {
      env: { FACTORY_TRAIN: "1" },
      deps: depsFor(w),
    });
    assert.equal(next.action.id, "halt:95");
    const logPath = join(dir, "halt.log");
    writeFileSync(logPath, 'DRAFTO_RESULT {"versionCode":95,"status":"halted"}\n');
    const deps = depsFor(w);
    deps.proc.readTail = (p) => readFileSync(p, "utf8");
    const rec = await main(
      [
        "record-store-lane",
        "--op",
        "halt",
        "--platform",
        "android",
        "--rc",
        "0",
        "--log",
        logPath,
        "--id",
        "halt:95",
        "--state-file",
        file,
      ],
      { env: {}, deps },
    );
    assert.equal(rec.recorded, true);
    assert.equal((await loadTrainState(file)).rollouts[0].halted, true);
  });
});

describe("unreleasedCommits", () => {
  const mk = (sha, files) => ({ sha, body: `fix: ${sha}`, files });
  it("scans each platform's range when the baselines diverged", async () => {
    // X ─ W ─────────── H(merge) ─ C   main; W: web+desktop baseline
    //  └─ M1 ─ M ──────┘                M: mobile baseline (a branch tag)
    const sets = { W: new Set(["M1", "M", "H", "C"]), M: new Set(["W", "H", "C"]) };
    const logs = {
      W: [
        mk("C", ["apps/web/x.ts"]),
        mk("M", ["apps/mobile/b.ts"]),
        mk("M1", ["apps/mobile/b.ts"]),
      ],
      M: [mk("C", ["apps/web/x.ts"]), mk("W", ["apps/mobile/a.ts"])],
    };
    const calls = [];
    const repo = {
      revListSet: async (b) => sets[b],
      commits: async (b) => (calls.push(b), logs[b]),
    };
    const state = { lastProd: { web: { sha: "W" }, mobile: { sha: "M" }, desktop: { sha: "W" } } };
    const r = await unreleasedCommits(state, { deps: { repo } }, "C");
    assert.deepEqual(calls, ["W", "M"]);
    assert.deepEqual(
      r.commits.map((c) => c.sha),
      ["C", "M", "M1", "W"],
    );
    // W's mobile change is scanned and counted for mobile; M1/M (outside
    // mobile's range) are not. Scanning only W's range would give ["apps/web/x.ts"].
    assert.deepEqual(trainFilesFromCommits(r.commits, r.inRange).mobile, [
      "apps/web/x.ts",
      "apps/mobile/a.ts",
    ]);
  });
  it("reads one range on a linear history", async () => {
    const sets = { A: new Set(["B", "C"]), B: new Set(["C"]) };
    const calls = [];
    const repo = {
      revListSet: async (b) => sets[b],
      commits: async (b) => (calls.push(b), [mk("C", []), mk("B", [])]),
    };
    const state = { lastProd: { web: { sha: "B" }, mobile: { sha: "A" }, desktop: { sha: "B" } } };
    await unreleasedCommits(state, { deps: { repo } }, "C");
    assert.deepEqual(calls, ["A"]);
  });
});

// ── The default adapters ────────────────────────────────────────────────────

describe("createGitRepo (real git, local repo only)", () => {
  // Git plumbing variables a hook sets. The fixture's spawnSync and
  // createGitRepo's execFile both inherit process.env; left in place, `init`,
  // `commit`, `tag` and `checkout` would act on the invoking repository.
  const PLUMBING = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
  ];
  const scrubbed = () => {
    const env = { ...process.env };
    for (const k of PLUMBING) delete env[k];
    return env;
  };
  // A decoy repository that a planted GIT_DIR / GIT_INDEX_FILE point at, as a
  // hook would. If a git call escaped the scrub, the decoy would get the
  // fixture's commits, tags or branches, and `after` fails.
  let decoy;
  let decoyHead;
  const planted = {};
  let saved;
  before(() => {
    decoy = mkdtempSync(join(tmpdir(), "release-train-decoy-"));
    const g = (...a) => {
      const r = spawnSync(
        "git",
        [
          "-C",
          decoy,
          "-c",
          "user.email=d@d",
          "-c",
          "user.name=d",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...a,
        ],
        { env: scrubbed(), encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    g("init", "-q", "-b", "main", "--object-format=sha1");
    writeFileSync(join(decoy, "decoy.txt"), "decoy\n");
    g("add", "decoy.txt");
    g("commit", "-q", "-m", "decoy");
    decoyHead = g("rev-parse", "HEAD");
    for (const k of ["GIT_DIR", "GIT_INDEX_FILE"]) planted[k] = process.env[k];
    process.env.GIT_DIR = join(decoy, ".git");
    process.env.GIT_INDEX_FILE = join(decoy, ".git", "index");
  });
  after(() => {
    for (const [k, v] of Object.entries(planted)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const g = (...a) =>
      spawnSync("git", ["-C", decoy, ...a], { env: scrubbed(), encoding: "utf8" }).stdout.trim();
    try {
      assert.equal(g("rev-parse", "HEAD"), decoyHead);
      assert.equal(g("tag", "--list"), "");
      assert.equal(g("branch", "--list", "side"), "");
    } finally {
      rmSync(decoy, { recursive: true, force: true });
    }
  });
  beforeEach(() => {
    saved = Object.fromEntries(PLUMBING.map((k) => [k, process.env[k]]));
    for (const k of PLUMBING) delete process.env[k];
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  function repo(t) {
    const dir = tempDir(t, "release-train-git-");
    const g = (...args) => {
      const r = spawnSync(
        "git",
        [
          "-C",
          dir,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          ...args,
        ],
        {
          encoding: "utf8",
        },
      );
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    // SHA-1 like the real repository: createGitRepo accepts 40-hex IDs only, and GIT_DEFAULT_HASH / init.defaultObjectFormat could make this sha256.
    g("init", "-q", "-b", "main", "--object-format=sha1");
    const commit = (file, msg, date) => {
      const f = join(dir, file);
      spawnSync("mkdir", ["-p", dirname(f)]);
      writeFileSync(f, `${msg}\n`);
      g("add", "-A");
      if (date) process.env.GIT_COMMITTER_DATE = date;
      try {
        g("commit", "-q", "-m", msg);
      } finally {
        if (date) delete process.env.GIT_COMMITTER_DATE;
      }
      return g("rev-parse", "HEAD");
    };
    return { dir, g, commit };
  }

  it("reads commits with their bodies and files, ranges, diffs, tags and ancestry", async (t) => {
    const { dir, g, commit } = repo(t);
    const a = commit("apps/mobile/package.json", "base");
    const b = commit("apps/mobile/src/a.ts", "fix: crash\n\nFixes #50");
    const c = commit("supabase/migrations/1_x.sql", "feat(web): table");
    g("tag", "mobile@1.7.1+ios.92", b);
    const r = createGitRepo({ repoRoot: dir });
    assert.equal(await r.revParse("HEAD"), c);
    assert.equal(await r.revParse("nope"), null);
    const commits = await r.commits(a, c);
    assert.deepEqual(
      commits.map((x) => [x.sha, x.files]),
      [
        [c, ["supabase/migrations/1_x.sql"]],
        [b, ["apps/mobile/src/a.ts"]],
      ],
    );
    assert.match(commits[1].body, /Fixes #50/);
    assert.deepEqual([...(await r.revListSet(a, c))].sort(), [b, c].sort());
    assert.deepEqual(await r.diffNames(a, c), [
      "apps/mobile/src/a.ts",
      "supabase/migrations/1_x.sql",
    ]);
    assert.deepEqual(await r.diffAddedNames(a, c, "supabase/migrations/"), [
      "supabase/migrations/1_x.sql",
    ]);
    assert.deepEqual(await r.subjects(a, c, ["supabase/"]), ["feat(web): table"]);
    assert.deepEqual(await r.revList(c, 2), [c, b]);
    assert.match(await r.showFile(a, "apps/mobile/package.json"), /base/);
    assert.equal(await r.fileExists(a, "apps/mobile/package.json"), true);
    assert.equal(await r.fileExists(c, "supabase/migrations/1_x.sql"), true);
    assert.equal(await r.fileExists(a, "supabase/migrations/1_x.sql"), false, "added later");
    assert.equal(await r.fileExists(c, "supabase/config.toml"), false, "never committed");
    assert.deepEqual(await r.tagsPointingAt(b, "mobile@*"), ["mobile@1.7.1+ios.92"]);
    assert.deepEqual(await r.tagsPointingAt(c, "mobile@*"), []);
    assert.equal(await r.tagCommit("mobile@1.7.1+ios.92"), b);
    assert.equal(await r.tagCommit("mobile@9.9.9+ios.1"), null);
    assert.equal(await r.isAncestor(a, c), true);
    assert.equal(await r.isAncestor(c, a), false);
    assert.ok(Number.isInteger(await r.commitTime(c)));
    assert.equal(await r.createTag("prod/ios@1.7.1+92", c), true);
    assert.equal(await r.createTag("prod/ios@1.7.1+92", c), false, "idempotent");
    await assert.rejects(() => r.createTag("prod/ios@1.7.1+92", a), /already points at/);
    assert.deepEqual(await r.tagsNewestFirst("prod/*"), ["prod/ios@1.7.1+92"]);
    g("checkout", "-q", "-b", "side", b);
    const d = commit("apps/mobile/side.ts", "fix: side");
    g("checkout", "-q", "main");
    assert.equal(await r.mergeBase(c, d), b, "diverged: their common ancestor");
    assert.equal(await r.mergeBase(a, c), a, "an ancestor: itself");
    assert.equal(await r.mergeBase(hex(0xdead), c), null);
    await r.fetchTags(); // no origin: best-effort, never throws
    await assert.rejects(() => r.fetchMain());
  });

  it("reads a squash-merged PR's head: its last change to the files, and whether the cut has them", async (t) => {
    const cfg = "supabase/config.toml";
    const paths = [cfg, "supabase/templates"];
    const { dir, g } = repo(t);
    const o = repo(t);
    g("remote", "add", "origin", o.dir);
    const read = createGitRepo({ repoRoot: dir });
    o.commit(cfg, "v1");
    o.g("checkout", "-q", "-b", "pr");
    o.commit("supabase/templates/recovery.html", "polish", "2026-12-23T10:00:00Z");
    const head = o.commit("apps/web/x.ts", "later, elsewhere", "2026-12-23T11:00:00Z");
    o.g("update-ref", "refs/pull/41/head", head);
    o.g("checkout", "-q", "main");
    o.g("merge", "-q", "--squash", "pr");
    o.g("commit", "-q", "-m", "feat: polish (#41)");
    const merge = o.g("rev-parse", "HEAD");
    const same = o.commit("apps/web/y.ts", "unrelated");
    const edited = o.commit("supabase/templates/recovery.html", "edited");
    g("fetch", "-q", "origin", "main");
    const at = (cut) => read.prHeadFiles({ number: 41, head, merge, cut, paths });
    const changedAt = Date.parse("2026-12-23T10:00:00Z");
    assert.deepEqual(await at(same), { changedAt, cutMatches: true });
    assert.deepEqual(await at(edited), { changedAt, cutMatches: false });
    await assert.rejects(() => read.prHeadFiles({ number: 99, head, merge, cut: same, paths }));
  });

  it("lists every landing on main that changed the paths: merges, renames away and quoted names too", async (t) => {
    const { dir, g, commit } = repo(t);
    const base = commit("supabase/templates/old.html", "base");
    const named = commit("supabase/templates/réinit.html", "a name git quotes");
    g("mv", "supabase/templates/old.html", "retired.html");
    g("commit", "-q", "-m", "renamed away");
    const renamed = g("rev-parse", "HEAD");
    commit("apps/web/x.ts", "elsewhere");
    g("checkout", "-q", "-b", "side");
    const inner = commit("supabase/config.toml", "config");
    g("checkout", "-q", "main");
    commit("apps/web/y.ts", "main moves on");
    g("merge", "-q", "--no-ff", "-m", "Merge side", "side");
    const merge = g("rev-parse", "HEAD");
    const got = await createGitRepo({ repoRoot: dir }).landings(base, merge, [
      "supabase/config.toml",
      "supabase/templates",
    ]);
    assert.deepEqual(got, [merge, renamed, named]);
    assert.ok(!got.includes(inner), "the merge stands for its branch's commits");
  });
});

describe("createGithub (gh calls, exec injected)", () => {
  it("shapes its gh calls and parses their output", async () => {
    const calls = [];
    _setExecFileForTests(async (cmd, args) => {
      calls.push([cmd, ...args]);
      const sub = args.slice(0, 2).join(" ");
      if (sub === "issue create")
        return { stdout: "https://github.com/JakubAnderwald/drafto/issues/912\n" };
      if (sub === "issue list")
        return { stdout: JSON.stringify([{ number: 7, title: "Release train" }]) };
      if (sub === "issue view") {
        return {
          stdout: JSON.stringify({
            number: 7,
            title: "t",
            state: "OPEN",
            labels: [{ name: "release-train" }],
          }),
        };
      }
      if (args[0] === "api" && args[2].includes("/comments")) {
        return {
          stdout: JSON.stringify([
            { id: 1, body: "/cut", author_association: "OWNER", created_at: "x" },
          ]),
        };
      }
      if (args[0] === "api" && args[2].includes("labels=support")) {
        return {
          stdout: JSON.stringify([
            { number: 5, title: "bug", state: "closed", state_reason: "completed" },
            { number: 6, title: "pr", pull_request: {} },
          ]),
        };
      }
      return { stdout: "" };
    });
    try {
      const gh = createGithub();
      assert.equal(
        await gh.createIssue({
          title: "T",
          body: "B",
          labels: ["release-train"],
          project: "Drafto Factory",
        }),
        912,
      );
      assert.deepEqual(calls[0], [
        "gh",
        "issue",
        "create",
        "--repo",
        "JakubAnderwald/drafto",
        "--title",
        "T",
        "--body",
        "B",
        "--label",
        "release-train",
        "--project",
        "Drafto Factory",
      ]);
      assert.deepEqual(await gh.openIssuesWithLabel("release-train"), [
        { number: 7, title: "Release train" },
      ]);
      assert.deepEqual(await gh.issue(7), {
        number: 7,
        title: "t",
        state: "OPEN",
        labels: ["release-train"],
      });
      assert.deepEqual(await gh.comments(7), [
        { id: 1, body: "/cut", authorAssociation: "OWNER", createdAt: "x" },
      ]);
      const support = await gh.supportIssues();
      assert.deepEqual([...support.keys()], [5], "PRs are left out");
      assert.deepEqual(support.get(5), { title: "bug", state: "closed", stateReason: "completed" });
      await gh.close(7);
      assert.deepEqual(calls.at(-1), [
        "gh",
        "issue",
        "close",
        "7",
        "--repo",
        "JakubAnderwald/drafto",
        "--reason",
        "completed",
      ]);
      await gh.comment(7, "hi");
      assert.deepEqual(calls.at(-1), [
        "gh",
        "issue",
        "comment",
        "7",
        "--repo",
        "JakubAnderwald/drafto",
        "--body",
        "hi",
      ]);
      await gh.swapLabels(7, "status:releasing", ["status:on-beta", "status:approved"]);
      assert.deepEqual(calls.at(-1), [
        "gh",
        "issue",
        "edit",
        "7",
        "--repo",
        "JakubAnderwald/drafto",
        "--add-label",
        "status:releasing",
        "--remove-label",
        "status:on-beta",
        "--remove-label",
        "status:approved",
      ]);
    } finally {
      _setExecFileForTests(null);
    }
  });

  it("finds the PR a commit on main was merged by, and when it got its label", async () => {
    const calls = [];
    const pr = (o) => ({
      number: 41,
      merged_at: "x",
      merge_commit_sha: "abc",
      base: { ref: "main" },
      head: { sha: "def" },
      labels: [{ name: "hosted-config-applied" }],
      ...o,
    });
    let list = [];
    const label = (at, name = "hosted-config-applied", event = "labeled") => ({
      event,
      label: { name },
      created_at: at,
    });
    const events = [
      label("2026-12-23T10:00:00Z"),
      label("2026-12-23T11:00:00Z", "hosted-config-applied", "unlabeled"),
      label("2026-12-23T12:00:00Z"),
      label("2026-12-23T13:00:00Z", "other"),
    ];
    _setExecFileForTests(async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: JSON.stringify(args[1].endsWith("/pulls") ? list : events) };
    });
    try {
      const gh = createGithub();
      for (const other of [
        { merged_at: null },
        { merge_commit_sha: "zzz" },
        { base: { ref: "feat/x" } },
      ]) {
        list = [pr(other)];
        assert.equal(await gh.mergedPr("abc"), null, JSON.stringify(other));
      }
      list = [pr({ number: 40, merge_commit_sha: "zzz" }), pr()];
      assert.deepEqual(await gh.mergedPr("abc"), {
        number: 41,
        headSha: "def",
        labels: ["hosted-config-applied"],
      });
      assert.deepEqual(calls.at(-1), [
        "gh",
        "api",
        "repos/JakubAnderwald/drafto/commits/abc/pulls",
      ]);
      assert.equal(
        await gh.labelledAt(41, "hosted-config-applied"),
        Date.parse("2026-12-23T12:00:00Z"),
      );
      assert.equal(await gh.labelledAt(41, "never"), null);
    } finally {
      _setExecFileForTests(null);
    }
  });

  it("throws on a create without an issue URL, and on a failed gh", async () => {
    _setExecFileForTests(async (cmd, args) => {
      if (args[1] === "create") return { stdout: "oops" };
      throw Object.assign(new Error("x"), { code: 1, stderr: "HTTP 502 bad gateway" });
    });
    try {
      const gh = createGithub();
      await assert.rejects(() => gh.createIssue({ title: "T", body: "B" }), /printed no issue URL/);
      await assert.rejects(() => gh.issue(1), /gh issue view failed: HTTP 502/);
    } finally {
      _setExecFileForTests(null);
    }
  });
});

describe("card-scope (CLI)", () => {
  it("classifies a file list from a path, with no state file or lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "card-scope-"));
    try {
      const f = join(dir, "files");
      writeFileSync(f, "scripts/a.sh\ndocs/b.md\n");
      const out = await main(["card-scope", "--files-file", f], {
        env: { DRAFTO_RELEASE_TRAIN_STATE_FILE: join(dir, "missing.json") },
        deps: {},
      });
      assert.deepEqual(out, {
        platforms: { web: false, mobile: false, desktop: false },
        appChange: false,
      });
      assert.ok(!existsSync(join(dir, "missing.json")), "no state written");
      writeFileSync(f, "apps/mobile/x.ts\n");
      assert.equal((await main(["card-scope", "--files-file", f], { deps: {} })).appChange, true);
      await assert.rejects(main(["card-scope"], { deps: {} }), /requires --files-file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
