// The release train's fake world, shared by release-train.test.mjs and
// release-train-texts.test.mjs: git history, GitHub issues and comments, the
// factory board, Vercel, the version-bump PRs and the candidate lanes'
// processes. Nothing here touches the network, a store or Vercel.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runNext,
  createContext,
  recordDispatch,
  recordStoreLane,
} from "../../lib/release-train.mjs";
import { emptyTrainState } from "../../lib/release-train-state.mjs";
import { parseKnobs } from "../../lib/release-train-decide.mjs";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const hex = (i) => i.toString(16).padStart(40, "0");
export const T0 = Date.parse("2026-11-28T12:00:00.000Z");

// A temp dir removed when test <t> ends, passed or failed.
export function tempDir(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export function globRe(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
}

// ── The fake world ──────────────────────────────────────────────────────────

export function makeWorld() {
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
    // The store texts: a link's status (200 by default) and the files written.
    links: new Map(),
    linkReads: [],
    written: new Map(),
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

export function depsFor(w) {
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
      issueText: async (n) => ({
        title: w.issues.get(n).title,
        body: w.issues.get(n).body,
        labels: w.issues.get(n).labels,
      }),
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
    linkStatus: async (url) => {
      w.linkReads.push(url);
      return w.links.get(url) ?? 200;
    },
    writeFile: (file, text) => w.written.set(file, text),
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

export function ctxFor(w, env = {}, { noRoot = false, opsOnly = false, skipRoots = [] } = {}) {
  return createContext({
    deps: depsFor(w),
    // The store texts (ADR-0132) have their own tests: release-train-texts.test.mjs.
    knobs: parseKnobs({ FACTORY_TRAIN: "1", FACTORY_TRAIN_TEXTS: "0", ...env }),
    noRoot,
    opsOnly,
    skipRoots,
    save: async () => {
      w.saves++;
    },
    logDir: "/logs/release-train",
  });
}

export async function step(w, state, env = {}, opts = {}) {
  const ctx = ctxFor(w, env, opts);
  const action = await runNext(state, ctx);
  return { action, logs: ctx.logs };
}

// Steps until something other than `continue` comes back.
export async function settle(w, state, env = {}, opts = {}) {
  const dids = [];
  for (let i = 0; i < 20; i++) {
    const r = await step(w, state, env, opts);
    if (r.action?.type !== "continue") return { ...r, dids };
    dids.push(r.action.did);
  }
  throw new Error(`no settle: ${dids.join(" → ")}`);
}

export function bootState(w) {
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

export const result = (obj) => `noise\nDRAFTO_RESULT ${JSON.stringify(obj)}\n`;

// `log`: the lane's raw output instead of a DRAFTO_RESULT line (a refusal).
export async function record(
  w,
  state,
  { op, platform, rc = 0, res = null, log = null, id, env = {} },
) {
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

export async function dispatched(w, state, lane, { pid, rc = null } = {}) {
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
export function shippingWorld() {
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
export async function toReady(w, state, env = {}) {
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
