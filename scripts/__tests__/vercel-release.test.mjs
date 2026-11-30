import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  API,
  DEFAULT_TOKEN_FILE,
  TOKEN_KEY,
  VERCEL_PROJECT_ID,
  VERCEL_TEAM_ID,
  VercelApiError,
  _setFetchForTests,
  currentProduction,
  currentProductionSha,
  ensureStaged,
  findProductionDeploymentForSha,
  getDeployment,
  getProject,
  loadToken,
  normalizeDeployment,
  pickDeploymentForSha,
  promote,
  promoteStatus,
  redact,
  runCli,
  setAutoAssign,
} from "../lib/vercel-release.mjs";

const MODULE = fileURLToPath(new URL("../lib/vercel-release.mjs", import.meta.url));
const TOKEN = "tok_TESTSECRET_abcdefghijkl";
const OPTS = { token: TOKEN };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";

// ── fake fetch ──────────────────────────────────────────────────────────────

function response(status, body) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

// Headers arrived with `status`, but the body read fails (the connection
// dropped mid-body). The error carries the token, to check it is redacted.
function unreadable(status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => {
      throw new Error(`socket hang up ${TOKEN}`);
    },
  };
}

// Routes are matched in order on "METHOD /path"; each handler gets the parsed
// URL and init and returns a response (or throws to simulate a transport error).
function installFetch(routes) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    const u = new URL(url);
    const call = {
      method: init.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      url,
    };
    calls.push(call);
    for (const [route, handler] of routes) {
      const [method, path] = route.split(" ");
      if (method === init.method && path === u.pathname) return handler(call);
    }
    return response(404, { error: { code: "not_found", message: `no route ${key(call)}` } });
  });
  return calls;
}

function key(call) {
  return `${call.method} ${call.path}`;
}

const PROJECT_PATH = `/v9/projects/${VERCEL_PROJECT_ID}`;

function project({ auto = false, prodId = "dpl_prod1", prodSha = null, aliasRequest = null } = {}) {
  return {
    id: VERCEL_PROJECT_ID,
    name: "drafto",
    ...(auto === "omit" ? {} : { autoAssignCustomDomains: auto }),
    targets: prodId
      ? { production: { id: prodId, ...(prodSha ? { meta: { githubCommitSha: prodSha } } : {}) } }
      : {},
    ...(aliasRequest ? { lastAliasRequest: aliasRequest } : {}),
  };
}

// The project's `lastAliasRequest`, as Vercel reports it with rollbackInfo=true.
// `at` is Vercel's `requestedAt`.
function aliasJob(
  jobStatus,
  { to = "dpl_cand1", from = "dpl_prod1", type = "promote", at = 1000 } = {},
) {
  return { type, jobStatus, toDeploymentId: to, fromDeploymentId: from, requestedAt: at };
}

// A clock that only moves when promote() sleeps, so a confirmation wait runs
// instantly and its reads can be counted.
function fakeClock() {
  const c = { t: 0, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.sleeps.push(ms);
    c.t += ms;
  };
  return c;
}

function listItem({
  uid,
  sha = SHA,
  state = "READY",
  created = 1000,
  target = "production",
  url = `${uid}.vercel.app`,
  field = "readyState",
}) {
  return { uid, url, [field]: state, created, target, meta: { githubCommitSha: sha } };
}

function deployment({
  id = "dpl_cand1",
  state = "READY",
  target = "production",
  projectId = VERCEL_PROJECT_ID,
  sha = SHA,
} = {}) {
  return {
    id,
    url: `${id}.vercel.app`,
    readyState: state,
    target,
    projectId,
    createdAt: 5,
    meta: { githubCommitSha: sha },
  };
}

beforeEach(() => _setFetchForTests(null));
afterEach(() => _setFetchForTests(null));

// ── constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("pins the drafto project, team and API origin", () => {
    assert.equal(VERCEL_PROJECT_ID, "prj_5Llt3Mdkmc72QjJ0F8j6QtCMauwJ");
    assert.equal(VERCEL_TEAM_ID, "team_1utS89QccF7dqf7W6v1fbS9Q");
    assert.equal(API, "https://api.vercel.com");
    assert.equal(TOKEN_KEY, "VERCEL_RELEASE_TOKEN");
    assert.match(DEFAULT_TOKEN_FILE, /drafto-secrets\/vercel-release\.env$/);
  });
});

// ── loadToken ───────────────────────────────────────────────────────────────

describe("loadToken", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vercel-release-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function tokenFile(text, mode = 0o600) {
    const file = join(dir, "vercel-release.env");
    writeFileSync(file, text);
    chmodSync(file, mode);
    return file;
  }

  const noFs = {
    statSync() {
      throw new Error("file must not be read when the env var is set");
    },
    readFileSync() {
      throw new Error("file must not be read when the env var is set");
    },
  };

  it("prefers the environment and never touches the file", () => {
    assert.equal(loadToken({ env: { [TOKEN_KEY]: TOKEN }, file: "/nope", fs: noFs }), TOKEN);
  });

  it("trims whitespace around an env token", () => {
    assert.equal(loadToken({ env: { [TOKEN_KEY]: `  ${TOKEN}\n` }, fs: noFs }), TOKEN);
  });

  it("refuses a malformed env token without echoing it", () => {
    const bad = "has space inside-secretvalue";
    assert.throws(
      () => loadToken({ env: { [TOKEN_KEY]: bad }, fs: noFs }),
      (err) => /malformed/.test(err.message) && !err.message.includes("secretvalue"),
    );
  });

  it("falls back to the file when the env var is empty", () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`);
    assert.equal(loadToken({ env: { [TOKEN_KEY]: "" }, file }), TOKEN);
  });

  it("parses `export` and quotes, ignoring comments and other keys", () => {
    const file = tokenFile(`# release token\nOTHER=x\nexport ${TOKEN_KEY}="${TOKEN}"\n`);
    assert.equal(loadToken({ env: {}, file }), TOKEN);
  });

  it("accepts a stricter mode than 600", () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`, 0o400);
    assert.equal(loadToken({ env: {}, file }), TOKEN);
  });

  it("refuses a group/world-readable file and never prints the value", () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`, 0o644);
    assert.throws(
      () => loadToken({ env: {}, file }),
      (err) =>
        /must be mode 600/.test(err.message) &&
        /644/.test(err.message) &&
        !err.message.includes(TOKEN),
    );
  });

  it("refuses a group-writable file", () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`, 0o620);
    assert.throws(() => loadToken({ env: {}, file }), /must be mode 600/);
  });

  it("names the key and file when neither is there", () => {
    const file = join(dir, "missing.env");
    assert.throws(
      () => loadToken({ env: {}, file }),
      (err) => err.message.includes(TOKEN_KEY) && err.message.includes(file),
    );
  });

  it("refuses a directory", () => {
    const sub = join(dir, "adir");
    mkdirSync(sub);
    assert.throws(() => loadToken({ env: {}, file: sub }), /not a regular file/);
  });

  it("refuses a file without the key", () => {
    const file = tokenFile("SOMETHING_ELSE=abc\n");
    assert.throws(() => loadToken({ env: {}, file }), new RegExp(`has no ${TOKEN_KEY}`));
  });

  it("refuses an empty value", () => {
    const file = tokenFile(`${TOKEN_KEY}=\n`);
    assert.throws(() => loadToken({ env: {}, file }), new RegExp(`has no ${TOKEN_KEY}`));
  });

  it("refuses a malformed value in the file without echoing it", () => {
    const file = tokenFile(`${TOKEN_KEY}=short\n`);
    assert.throws(
      () => loadToken({ env: {}, file }),
      (err) => /malformed/.test(err.message) && !err.message.includes("=short"),
    );
  });

  it("reports an unreadable file", () => {
    const fs = {
      statSync: () => ({ isFile: () => true, mode: 0o100600 }),
      readFileSync: () => {
        throw new Error("EACCES");
      },
    };
    assert.throws(() => loadToken({ env: {}, file: "/x", fs }), /unreadable/);
  });

  it("is what the API calls use when no token is passed", async () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`);
    const calls = installFetch([["GET " + PROJECT_PATH, () => response(200, project())]]);
    await getProject({ env: {}, file });
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  });

  it("makes an API call fail before any request when the token is unusable", async () => {
    const file = tokenFile(`${TOKEN_KEY}=${TOKEN}\n`, 0o644);
    const calls = installFetch([]);
    await assert.rejects(getProject({ env: {}, file }), /must be mode 600/);
    assert.equal(calls.length, 0);
  });
});

// ── redact ──────────────────────────────────────────────────────────────────

describe("redact", () => {
  it("masks the token and any bearer credential", () => {
    assert.equal(redact(`a ${TOKEN} b`, TOKEN), "a [redacted] b");
    assert.equal(
      redact("Authorization: Bearer abc123xyz", null),
      "Authorization: Bearer [redacted]",
    );
    assert.equal(redact(undefined, TOKEN), "");
  });
});

// ── normalizeDeployment / pickDeploymentForSha ──────────────────────────────

describe("normalizeDeployment", () => {
  it("normalises list items (uid, created, readyState)", () => {
    assert.deepEqual(normalizeDeployment(listItem({ uid: "dpl_a", created: 7 })), {
      id: "dpl_a",
      url: "dpl_a.vercel.app",
      state: "READY",
      createdAt: 7,
      sha: SHA,
      target: "production",
      projectId: null,
    });
  });

  it("normalises single deployments (id, createdAt) and lower-case state", () => {
    const d = normalizeDeployment({ ...deployment({ state: "building" }) });
    assert.equal(d.id, "dpl_cand1");
    assert.equal(d.state, "BUILDING");
    assert.equal(d.createdAt, 5);
    assert.equal(d.projectId, VERCEL_PROJECT_ID);
  });

  it("falls back to `state` and to UNKNOWN", () => {
    assert.equal(
      normalizeDeployment(listItem({ uid: "dpl_s", field: "state", state: "ERROR" })).state,
      "ERROR",
    );
    assert.equal(normalizeDeployment({ uid: "dpl_x" }).state, "UNKNOWN");
    assert.equal(normalizeDeployment(null), null);
  });
});

describe("pickDeploymentForSha", () => {
  it("returns null when nothing matches", () => {
    assert.equal(pickDeploymentForSha([listItem({ uid: "dpl_a", sha: OTHER_SHA })], SHA), null);
    assert.equal(pickDeploymentForSha(undefined, SHA), null);
  });

  it("picks the newest READY match over a newer failed one", () => {
    const got = pickDeploymentForSha(
      [
        listItem({ uid: "dpl_old", created: 1 }),
        listItem({ uid: "dpl_new", created: 3, state: "ERROR" }),
        listItem({ uid: "dpl_mid", created: 2 }),
      ],
      SHA,
    );
    assert.equal(got.id, "dpl_mid");
  });

  it("picks the newest match when none is READY", () => {
    const got = pickDeploymentForSha(
      [
        listItem({ uid: "dpl_a", created: 1, state: "ERROR" }),
        listItem({ uid: "dpl_b", created: 2, state: "BUILDING" }),
      ],
      SHA,
    );
    assert.equal(got.id, "dpl_b");
    assert.equal(got.state, "BUILDING");
  });

  it("ignores preview deployments and other projects", () => {
    const got = pickDeploymentForSha(
      [
        listItem({ uid: "dpl_preview", created: 9, target: "preview" }),
        { ...listItem({ uid: "dpl_other", created: 8 }), projectId: "prj_other" },
        listItem({ uid: "dpl_ok", created: 1 }),
      ],
      SHA,
    );
    assert.equal(got.id, "dpl_ok");
  });

  it("matches a short SHA by prefix, case-insensitively", () => {
    assert.equal(
      pickDeploymentForSha([listItem({ uid: "dpl_a" })], SHA.slice(0, 12).toUpperCase()).id,
      "dpl_a",
    );
  });

  it("needs a full 40-char SHA to match exactly", () => {
    assert.equal(
      pickDeploymentForSha([listItem({ uid: "dpl_a", sha: SHA.slice(0, 39) })], SHA),
      null,
    );
  });
});

// ── getProject ──────────────────────────────────────────────────────────────

describe("getProject", () => {
  it("GETs the project with the team and bearer token", async () => {
    const calls = installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project({ auto: false, prodId: "dpl_p" }))],
    ]);
    const got = await getProject(OPTS);
    assert.deepEqual(got, {
      autoAssignCustomDomains: false,
      productionDeploymentId: "dpl_p",
      productionSha: null,
      lastAliasRequest: null,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.ok(calls[0].url.startsWith(`${API}${PROJECT_PATH}?`));
    assert.equal(calls[0].query.teamId, VERCEL_TEAM_ID);
    assert.equal(calls[0].query.rollbackInfo, "true");
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].body, undefined);
  });

  it("reads the last alias request (promote job), status lower-cased", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ aliasRequest: aliasJob("IN-PROGRESS") })),
      ],
    ]);
    assert.deepEqual((await getProject(OPTS)).lastAliasRequest, {
      type: "promote",
      jobStatus: "in-progress",
      fromDeploymentId: "dpl_prod1",
      toDeploymentId: "dpl_cand1",
      requestedAt: 1000,
    });
  });

  it("reads the production SHA when Vercel includes it", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ prodSha: SHA }))]]);
    assert.equal((await getProject(OPTS)).productionSha, SHA);
  });

  it("treats a missing autoAssignCustomDomains as on (Vercel's default)", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ auto: "omit" }))]]);
    assert.equal((await getProject(OPTS)).autoAssignCustomDomains, true);
  });

  it("reports no production deployment as null", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ prodId: null }))]]);
    assert.equal((await getProject(OPTS)).productionDeploymentId, null);
  });

  it("throws VercelApiError with the status and Vercel's error code on non-2xx", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () => response(403, { error: { code: "forbidden", message: "Not authorized" } }),
      ],
    ]);
    await assert.rejects(getProject(OPTS), (err) => {
      assert.ok(err instanceof VercelApiError);
      assert.equal(err.status, 403);
      assert.match(err.message, /HTTP 403: forbidden: Not authorized/);
      return true;
    });
  });

  it("redacts the token when the error body echoes it", async () => {
    installFetch([
      ["GET " + PROJECT_PATH, () => response(401, `invalid token ${TOKEN} (Bearer ${TOKEN})`)],
    ]);
    await assert.rejects(getProject(OPTS), (err) => {
      assert.equal(err.status, 401);
      assert.ok(!err.message.includes(TOKEN));
      assert.match(err.message, /\[redacted\]/);
      return true;
    });
  });

  it("redacts the token from a transport error", async () => {
    _setFetchForTests(async () => {
      throw new Error(`socket hang up while sending ${TOKEN}`);
    });
    await assert.rejects(getProject(OPTS), (err) => {
      assert.ok(err instanceof VercelApiError);
      assert.equal(err.status, null);
      assert.ok(!err.message.includes(TOKEN));
      return true;
    });
  });

  it("refuses a 2xx body that is not JSON", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, "<html>")]]);
    await assert.rejects(getProject(OPTS), /not JSON/);
  });

  it("refuses a 2xx whose body could not be read, token redacted", async () => {
    installFetch([["GET " + PROJECT_PATH, () => unreadable(200)]]);
    await assert.rejects(getProject(OPTS), (err) => {
      assert.ok(err instanceof VercelApiError);
      assert.equal(err.status, null);
      assert.match(err.message, /body could not be read/);
      assert.ok(!err.message.includes(TOKEN));
      return true;
    });
  });

  it("keeps the HTTP status of a non-2xx whose body could not be read", async () => {
    installFetch([["GET " + PROJECT_PATH, () => unreadable(503)]]);
    await assert.rejects(getProject(OPTS), (err) => {
      assert.ok(err instanceof VercelApiError);
      assert.equal(err.status, 503);
      assert.match(err.message, /HTTP 503/);
      return true;
    });
  });

  it("bounds a long error body", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(500, "x".repeat(5000))]]);
    await assert.rejects(getProject(OPTS), (err) => err.message.length < 400);
  });
});

// ── findProductionDeploymentForSha ──────────────────────────────────────────

describe("findProductionDeploymentForSha", () => {
  it("queries production deployments of the project for the SHA", async () => {
    const calls = installFetch([
      [
        "GET /v7/deployments",
        () =>
          response(200, {
            deployments: [listItem({ uid: "dpl_c", created: 9 })],
            pagination: { next: null },
          }),
      ],
    ]);
    const got = await findProductionDeploymentForSha(SHA, OPTS);
    assert.deepEqual(got, {
      id: "dpl_c",
      url: "dpl_c.vercel.app",
      state: "READY",
      createdAt: 9,
      sha: SHA,
      target: "production",
      projectId: null,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].query, {
      teamId: VERCEL_TEAM_ID,
      projectId: VERCEL_PROJECT_ID,
      target: "production",
      sha: SHA,
      limit: "100",
    });
  });

  it("filters client-side even if the API ignored the SHA filter", async () => {
    installFetch([
      [
        "GET /v7/deployments",
        () =>
          response(200, {
            deployments: [
              listItem({ uid: "dpl_other", sha: OTHER_SHA, created: 10 }),
              listItem({ uid: "dpl_mine", created: 2 }),
            ],
          }),
      ],
    ]);
    assert.equal((await findProductionDeploymentForSha(SHA, OPTS)).id, "dpl_mine");
  });

  it("returns null when no deployment exists for the SHA", async () => {
    installFetch([["GET /v7/deployments", () => response(200, { deployments: [] })]]);
    assert.equal(await findProductionDeploymentForSha(SHA, OPTS), null);
  });

  it("walks pages with `until` and stops at the page limit", async () => {
    const calls = installFetch([
      [
        "GET /v7/deployments",
        (call) =>
          response(200, {
            deployments: [listItem({ uid: `dpl_p${calls.length}`, sha: OTHER_SHA })],
            pagination: { next: 1000 - calls.length },
          }),
      ],
    ]);
    assert.equal(await findProductionDeploymentForSha(SHA, OPTS), null);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].query.until, undefined);
    assert.equal(calls[1].query.until, "999");
    assert.equal(calls[2].query.until, "998");
  });

  it("finds a match on a later page", async () => {
    const calls = installFetch([
      [
        "GET /v7/deployments",
        () =>
          calls.length === 1
            ? response(200, {
                deployments: [listItem({ uid: "dpl_x", sha: OTHER_SHA })],
                pagination: { next: 50 },
              })
            : response(200, { deployments: [listItem({ uid: "dpl_y" })], pagination: {} }),
      ],
    ]);
    assert.equal((await findProductionDeploymentForSha(SHA, OPTS)).id, "dpl_y");
    assert.equal(calls.length, 2);
  });

  it("sends no server-side sha filter for a short SHA but still matches it", async () => {
    const calls = installFetch([
      ["GET /v7/deployments", () => response(200, { deployments: [listItem({ uid: "dpl_s" })] })],
    ]);
    assert.equal((await findProductionDeploymentForSha(SHA.slice(0, 12), OPTS)).id, "dpl_s");
    assert.equal(calls[0].query.sha, undefined);
  });

  it("normalises the state from `state` when readyState is absent", async () => {
    installFetch([
      [
        "GET /v7/deployments",
        () =>
          response(200, {
            deployments: [listItem({ uid: "dpl_e", field: "state", state: "CANCELED" })],
          }),
      ],
    ]);
    assert.equal((await findProductionDeploymentForSha(SHA, OPTS)).state, "CANCELED");
  });

  it("refuses something that is not a SHA before any request", async () => {
    const calls = installFetch([]);
    for (const bad of [
      "",
      "main",
      "abc",
      "0123456789abcdef0123456789abcdef012345678",
      "zzzzzzz",
      42,
    ]) {
      await assert.rejects(findProductionDeploymentForSha(bad, OPTS), /not a commit SHA/);
    }
    assert.equal(calls.length, 0);
  });

  it("propagates a non-2xx list response", async () => {
    installFetch([["GET /v7/deployments", () => response(500, { error: { message: "boom" } })]]);
    await assert.rejects(findProductionDeploymentForSha(SHA, OPTS), /HTTP 500: boom/);
  });
});

// ── getDeployment ───────────────────────────────────────────────────────────

describe("getDeployment", () => {
  it("GETs /v13/deployments/<id>", async () => {
    const calls = installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
    ]);
    const got = await getDeployment("dpl_cand1", OPTS);
    assert.equal(got.id, "dpl_cand1");
    assert.equal(got.state, "READY");
    assert.equal(got.sha, SHA);
    assert.equal(calls[0].query.teamId, VERCEL_TEAM_ID);
  });

  it("refuses an id that is not dpl_…", async () => {
    const calls = installFetch([]);
    for (const bad of ["", "abc", "dpl_", "dpl_a/../x", "https://x.vercel.app", null]) {
      await assert.rejects(getDeployment(bad, OPTS), /not a Vercel deployment id/);
    }
    assert.equal(calls.length, 0);
  });

  it("throws on 404", async () => {
    installFetch([]);
    await assert.rejects(getDeployment("dpl_nope", OPTS), (err) => err.status === 404);
  });
});

// ── promote ─────────────────────────────────────────────────────────────────

const ALIASES_PATH = `/v1/projects/${VERCEL_PROJECT_ID}/promote/aliases`;

describe("promoteStatus", () => {
  function status(projectBody, aliases) {
    return installFetch([
      ["GET " + PROJECT_PATH, () => response(200, projectBody)],
      ["GET " + ALIASES_PATH, () => aliases ?? response(200, { aliases: [], pagination: {} })],
    ]);
  }

  it("is live once production is the deployment and its alias job succeeded", async () => {
    const calls = status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded") }));
    assert.deepEqual(await promoteStatus("dpl_cand1", OPTS), {
      deploymentId: "dpl_cand1",
      productionDeploymentId: "dpl_cand1",
      jobStatus: "succeeded",
      state: "live",
    });
    assert.deepEqual(calls.map(key), ["GET " + PROJECT_PATH]);
    assert.equal(calls[0].query.rollbackInfo, "true");
  });

  it("is live when production is the deployment and Vercel reports no alias job", async () => {
    status(project({ prodId: "dpl_cand1" }));
    assert.equal((await promoteStatus("dpl_cand1", OPTS)).state, "live");
  });

  it("is live when the job was skipped because production already is the deployment", async () => {
    status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob("skipped") }));
    assert.equal((await promoteStatus("dpl_cand1", OPTS)).state, "live");
  });

  for (const job of ["pending", "in-progress"]) {
    it(`is pending while the alias job is ${job}, even if production already names it`, async () => {
      status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob(job) }));
      const got = await promoteStatus("dpl_cand1", OPTS);
      assert.equal(got.state, "pending");
      assert.equal(got.jobStatus, job);
    });
  }

  it("is pending while production is still the old deployment (a 202 still moving)", async () => {
    status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("in-progress") }));
    assert.equal((await promoteStatus("dpl_cand1", OPTS)).state, "pending");
  });

  it("is pending before Vercel has registered the request", async () => {
    status(project({ prodId: "dpl_prod1" }));
    assert.equal((await promoteStatus("dpl_cand1", OPTS)).state, "pending");
    status(
      project({ prodId: "dpl_prod1", aliasRequest: aliasJob("succeeded", { to: "dpl_prod1" }) }),
    );
    const got = await promoteStatus("dpl_cand1", OPTS);
    assert.equal(got.state, "pending");
    assert.equal(got.jobStatus, null);
  });

  it("never reads a job status it does not know as live", async () => {
    status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob("mystery") }));
    assert.equal((await promoteStatus("dpl_cand1", OPTS)).state, "pending");
  });

  it("is failed when the alias job failed, naming the aliases that did not move", async () => {
    const calls = status(
      project({ prodId: "dpl_cand1", aliasRequest: aliasJob("failed") }),
      response(200, {
        aliases: [
          { id: "a1", alias: "drafto.eu", status: "FAILED" },
          {
            id: "a2",
            alias: { alias: "www.drafto.eu", deploymentId: "dpl_prod1" },
            status: "failed",
          },
          { id: "a3", alias: "ok.drafto.eu", status: "completed" },
        ],
        pagination: { count: 3, next: null, prev: null },
      }),
    );
    const got = await promoteStatus("dpl_cand1", OPTS);
    assert.equal(got.state, "failed");
    assert.match(got.reason, /could not move every alias to dpl_cand1/);
    assert.deepEqual(got.failedAliases, [
      { alias: "drafto.eu", status: "failed" },
      { alias: "www.drafto.eu", status: "failed" },
    ]);
    const aliasCall = calls.find((c) => c.path === ALIASES_PATH);
    assert.equal(aliasCall.query.failedOnly, "true");
    assert.equal(aliasCall.query.teamId, VERCEL_TEAM_ID);
  });

  it("is failed when the job was skipped while production stayed elsewhere", async () => {
    status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("skipped") }));
    const got = await promoteStatus("dpl_cand1", OPTS);
    assert.equal(got.state, "failed");
    assert.match(got.reason, /skipped the promote of dpl_cand1; production is dpl_prod1/);
  });

  it("is still failed when the failed aliases can't be read", async () => {
    status(
      project({ aliasRequest: aliasJob("failed") }),
      response(500, { error: { code: "internal" } }),
    );
    const got = await promoteStatus("dpl_cand1", OPTS);
    assert.equal(got.state, "failed");
    assert.equal(got.failedAliases, null);
  });

  it("throws when the project can't be read, and refuses a malformed id", async () => {
    installFetch([]);
    await assert.rejects(promoteStatus("dpl_cand1", OPTS), (err) => err.status === 404);
    await assert.rejects(promoteStatus("prj_x", OPTS), /not a Vercel deployment id/);
  });

  // `prior`: the alias request on record before the promote's POST. A retry
  // promotes the same deployment again; until Vercel registers it, the project
  // still reports the earlier attempt's job.
  describe("with the alias request read before the POST (`prior`)", () => {
    const prior = aliasJob("failed", { at: 1000 });

    it("never reads an earlier request's failed job as failed", async () => {
      const calls = status(
        project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 1000 }) }),
      );
      assert.deepEqual(await promoteStatus("dpl_cand1", { ...OPTS, prior }), {
        deploymentId: "dpl_cand1",
        productionDeploymentId: "dpl_prod1",
        jobStatus: null,
        priorJobStatus: "failed",
        state: "pending",
      });
      assert.equal(calls.filter((c) => c.path === ALIASES_PATH).length, 0);
    });

    it("never reads an earlier request's skipped job as failed", async () => {
      status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("skipped", { at: 1000 }) }));
      const got = await promoteStatus("dpl_cand1", {
        ...OPTS,
        prior: aliasJob("skipped", { at: 1000 }),
      });
      assert.equal(got.state, "pending");
      assert.equal(got.priorJobStatus, "skipped");
    });

    it("is failed when Vercel requested the failed job after `prior`", async () => {
      status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 1001 }) }));
      const got = await promoteStatus("dpl_cand1", { ...OPTS, prior });
      assert.equal(got.state, "failed");
      assert.equal(got.jobStatus, "failed");
      assert.equal(got.priorJobStatus, undefined);
    });

    it("counts every job when there was no alias request before (prior null)", async () => {
      status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 1 }) }));
      assert.equal((await promoteStatus("dpl_cand1", { ...OPTS, prior: null })).state, "failed");
    });

    it("can't attribute a job when either request time is unknown", async () => {
      status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 2000 }) }));
      assert.equal(
        (await promoteStatus("dpl_cand1", { ...OPTS, prior: { requestedAt: null } })).state,
        "pending",
      );
      status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: null }) }));
      assert.equal((await promoteStatus("dpl_cand1", { ...OPTS, prior })).state, "pending");
    });

    for (const [name, before, after] of [
      ["numeric strings", "1000", "2000"],
      ["ISO dates", "2026-11-30T10:00:00Z", "2026-11-30T10:00:01Z"],
    ]) {
      it(`compares Vercel's request times given as ${name}`, async () => {
        status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: after }) }));
        const p = aliasJob("failed", { at: before });
        assert.equal((await promoteStatus("dpl_cand1", { ...OPTS, prior: p })).state, "failed");
        status(project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: before }) }));
        assert.equal((await promoteStatus("dpl_cand1", { ...OPTS, prior: p })).state, "pending");
      });
    }

    it("is live when production is the deployment and its earlier job succeeded", async () => {
      status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded", { at: 1000 }) }));
      const got = await promoteStatus("dpl_cand1", { ...OPTS, prior });
      assert.equal(got.state, "live");
      assert.equal(got.jobStatus, null);
    });

    it("is pending, not live, on an earlier failed job even when production names it", async () => {
      status(project({ prodId: "dpl_cand1", aliasRequest: aliasJob("failed", { at: 1000 }) }));
      assert.equal((await promoteStatus("dpl_cand1", { ...OPTS, prior })).state, "pending");
    });
  });
});

describe("promote", () => {
  const PROMOTE_PATH = `/v10/projects/${VERCEL_PROJECT_ID}/promote/dpl_cand1`;

  // The candidate lookup, the project read before the POST (`before`; default:
  // no alias request on record), the POST, and project reads after it that walk
  // `reads` (the last one repeats). A function entry is called for a response.
  function promoteRoutes({
    status = 202,
    before = project(),
    reads,
    aliases,
    post = () => response(status),
  } = {}) {
    let posted = false;
    let n = 0;
    return installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
      [
        "POST " + PROMOTE_PATH,
        () => {
          posted = true;
          return post();
        },
      ],
      [
        "GET " + PROJECT_PATH,
        () => {
          const r = posted ? reads[Math.min(n++, reads.length - 1)] : before;
          return typeof r === "function" ? r() : response(200, r);
        },
      ],
      ["GET " + ALIASES_PATH, () => aliases ?? response(200, { aliases: [] })],
    ]);
  }
  // Project reads after the POST: the confirmation reads.
  function confirmReads(calls) {
    const post = calls.findIndex((c) => c.method === "POST");
    return calls.slice(post + 1).filter((c) => c.path === PROJECT_PATH).length;
  }
  const live = project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded") });
  const moving = project({ prodId: "dpl_prod1", aliasRequest: aliasJob("in-progress") });

  for (const status of [201, 202]) {
    it(`promotes a READY production deployment and confirms it (HTTP ${status})`, async () => {
      const clock = fakeClock();
      const calls = promoteRoutes({ status, reads: [live] });
      assert.deepEqual(await promote("dpl_cand1", { ...OPTS, ...clock }), {
        ok: true,
        status,
        dryRun: false,
        confirmed: true,
      });
      assert.deepEqual(calls.map(key), [
        "GET /v13/deployments/dpl_cand1",
        "GET " + PROJECT_PATH,
        "POST " + PROMOTE_PATH,
        "GET " + PROJECT_PATH,
      ]);
      assert.equal(calls[1].query.rollbackInfo, "true");
      assert.equal(calls[2].query.teamId, VERCEL_TEAM_ID);
      assert.equal(calls[2].headers.Authorization, `Bearer ${TOKEN}`);
      assert.deepEqual(clock.sleeps, []);
    });
  }

  it("is not ok when Vercel accepts (202) but production stays on the old deployment", async () => {
    const clock = fakeClock();
    const calls = promoteRoutes({ reads: [moving] });
    const got = await promote("dpl_cand1", {
      ...OPTS,
      ...clock,
      confirmTimeoutMs: 9_000,
      confirmIntervalMs: 3_000,
    });
    assert.equal(got.ok, false);
    assert.equal(got.accepted, true);
    assert.equal(got.pending, true);
    assert.equal(got.status, 202);
    assert.equal(got.productionDeploymentId, "dpl_prod1");
    assert.equal(got.jobStatus, "in-progress");
    assert.match(got.error, /accepted the promote of dpl_cand1 \(HTTP 202\)/);
    assert.match(got.error, /not confirmed to serve it within 9s/);
    assert.match(got.error, /production is dpl_prod1, alias job in-progress/);
    // One read straight after the POST, then one per interval up to the deadline.
    assert.equal(confirmReads(calls), 4);
    assert.deepEqual(clock.sleeps, [3_000, 3_000, 3_000]);
  });

  it("is not ok while production names it but Vercel is still moving the aliases", async () => {
    const clock = fakeClock();
    promoteRoutes({
      reads: [project({ prodId: "dpl_cand1", aliasRequest: aliasJob("pending") })],
    });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock, confirmTimeoutMs: 0 });
    assert.equal(got.ok, false);
    assert.equal(got.pending, true);
    assert.equal(got.productionDeploymentId, "dpl_cand1");
  });

  it("confirms on a later read once the alias job finishes", async () => {
    const clock = fakeClock();
    const calls = promoteRoutes({ reads: [moving, moving, live] });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock });
    assert.deepEqual(got, { ok: true, status: 202, dryRun: false, confirmed: true });
    assert.equal(confirmReads(calls), 3);
    assert.equal(clock.sleeps.length, 2);
  });

  it("waits a bounded 60 s by default, reading every 3 s", async () => {
    const clock = fakeClock();
    const calls = promoteRoutes({ reads: [moving] });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock });
    assert.equal(got.pending, true);
    assert.equal(clock.t, 60_000);
    assert.ok(clock.sleeps.every((ms) => ms === 3_000));
    assert.equal(confirmReads(calls), 21);
  });

  it("stops at once and reports the aliases when Vercel's alias job fails", async () => {
    const clock = fakeClock();
    promoteRoutes({
      reads: [project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed") })],
      aliases: response(200, { aliases: [{ id: "a1", alias: "drafto.eu", status: "failed" }] }),
    });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock });
    assert.equal(got.ok, false);
    assert.equal(got.accepted, true);
    assert.equal(got.pending, false);
    assert.equal(got.jobStatus, "failed");
    assert.deepEqual(got.failedAliases, [{ alias: "drafto.eu", status: "failed" }]);
    assert.match(got.error, /could not move every alias to dpl_cand1: drafto\.eu \(failed\)/);
    assert.deepEqual(clock.sleeps, []);
  });

  it("keeps looking through a failed project read, and confirms after it", async () => {
    const clock = fakeClock();
    promoteRoutes({ reads: [() => response(503, { error: { code: "unavailable" } }), live] });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock });
    assert.equal(got.ok, true);
    assert.equal(got.confirmed, true);
  });

  it("is pending, never ok, when no project read succeeds; the token stays out", async () => {
    const clock = fakeClock();
    promoteRoutes({
      reads: [() => response(500, { error: { code: "internal", message: `oops ${TOKEN}` } })],
    });
    const got = await promote("dpl_cand1", { ...OPTS, ...clock, confirmTimeoutMs: 3_000 });
    assert.equal(got.ok, false);
    assert.equal(got.pending, true);
    assert.equal(got.productionDeploymentId, null);
    assert.match(got.error, /the project could not be read \(Vercel GET .* HTTP 500/);
    assert.ok(!got.error.includes(TOKEN));
  });

  // A retry promotes the same deployment after an attempt whose alias job
  // failed. Until Vercel registers the retry, the project still reports that
  // failed job, and promote() reads it straight after the POST.
  describe("a retry of a deployment whose earlier promote failed", () => {
    const earlierFailed = project({
      prodId: "dpl_prod1",
      aliasRequest: aliasJob("failed", { at: 1000 }),
    });

    it("never takes the earlier failure for its own, and confirms the retry", async () => {
      const clock = fakeClock();
      const calls = promoteRoutes({
        before: earlierFailed,
        reads: [
          earlierFailed,
          project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded", { at: 2000 }) }),
        ],
      });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock });
      assert.deepEqual(got, { ok: true, status: 202, dryRun: false, confirmed: true });
      assert.equal(confirmReads(calls), 2);
      assert.equal(calls.filter((c) => c.path === ALIASES_PATH).length, 0);
    });

    it("reports the retry's own failure", async () => {
      const clock = fakeClock();
      promoteRoutes({
        before: earlierFailed,
        reads: [
          earlierFailed,
          project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 2000 }) }),
        ],
        aliases: response(200, { aliases: [{ alias: "drafto.eu", status: "failed" }] }),
      });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock });
      assert.equal(got.ok, false);
      assert.equal(got.accepted, true);
      assert.equal(got.pending, false);
      assert.equal(got.jobStatus, "failed");
      assert.match(got.error, /could not move every alias to dpl_cand1: drafto\.eu/);
    });

    it("stays pending, never failed, while Vercel reports only the earlier job", async () => {
      const clock = fakeClock();
      promoteRoutes({ before: earlierFailed, reads: [earlierFailed] });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock, confirmTimeoutMs: 6_000 });
      assert.equal(got.ok, false);
      assert.equal(got.accepted, true);
      assert.equal(got.pending, true);
      assert.equal(got.jobStatus, null);
      assert.match(got.error, /earlier request's alias job for it \(failed\)/);
      assert.deepEqual(clock.sleeps, [3_000, 3_000]);
    });

    it("never takes an earlier skipped job for its own either", async () => {
      const clock = fakeClock();
      const earlierSkipped = project({
        prodId: "dpl_prod1",
        aliasRequest: aliasJob("skipped", { at: 1000 }),
      });
      promoteRoutes({
        before: earlierSkipped,
        reads: [
          earlierSkipped,
          project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded", { at: 2000 }) }),
        ],
      });
      assert.equal((await promote("dpl_cand1", { ...OPTS, ...clock })).ok, true);
    });

    it("POSTs when the read before it fails, but reads no job as failed after it", async () => {
      const clock = fakeClock();
      const calls = promoteRoutes({
        before: () => response(503, { error: { code: "unavailable", message: `x ${TOKEN}` } }),
        reads: [project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 2000 }) })],
      });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock, confirmTimeoutMs: 3_000 });
      assert.equal(calls.filter((c) => c.method === "POST").length, 1);
      assert.equal(got.ok, false);
      assert.equal(got.pending, true);
      assert.match(got.error, /alias job failed for it, which may be an earlier request's/);
      assert.match(got.error, /could not be read before this one: .*HTTP 503/);
      assert.ok(!got.error.includes(TOKEN));
    });

    it("reads an unreadable project body before the POST as an unknown baseline", async () => {
      const clock = fakeClock();
      const calls = promoteRoutes({
        before: () => unreadable(200),
        reads: [project({ prodId: "dpl_prod1", aliasRequest: aliasJob("failed", { at: 1000 }) })],
      });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock, confirmTimeoutMs: 3_000 });
      assert.equal(calls.filter((c) => c.method === "POST").length, 1);
      assert.equal(got.ok, false);
      assert.equal(got.accepted, true);
      assert.equal(got.pending, true);
      assert.equal(got.jobStatus, null);
      assert.match(got.error, /which may be an earlier request's/);
      assert.match(got.error, /could not be read before this one/);
      assert.ok(!got.error.includes(TOKEN));
    });

    it("still confirms after a failed read before the POST", async () => {
      const clock = fakeClock();
      promoteRoutes({ before: () => response(503, {}), reads: [live] });
      const got = await promote("dpl_cand1", { ...OPTS, ...clock });
      assert.deepEqual(got, { ok: true, status: 202, dryRun: false, confirmed: true });
    });
  });

  it("confirms a promote whose 202 body could not be read", async () => {
    const clock = fakeClock();
    promoteRoutes({ post: () => unreadable(202), reads: [live] });
    assert.deepEqual(await promote("dpl_cand1", { ...OPTS, ...clock }), {
      ok: true,
      status: 202,
      dryRun: false,
      confirmed: true,
    });
  });

  it("dry run checks the deployment but never POSTs", async () => {
    const calls = installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
    ]);
    const got = await promote("dpl_cand1", { ...OPTS, dryRun: true });
    assert.equal(got.ok, true);
    assert.equal(got.dryRun, true);
    assert.equal(got.deployment.id, "dpl_cand1");
    assert.deepEqual(calls.map(key), ["GET /v13/deployments/dpl_cand1"]);
  });

  for (const [name, dep, re] of [
    [
      "a deployment that is still building",
      deployment({ state: "BUILDING" }),
      /BUILDING, not READY/,
    ],
    ["a failed deployment", deployment({ state: "ERROR" }), /ERROR, not READY/],
    ["a preview deployment", deployment({ target: null }), /not a production-target/],
    ["a staging-target deployment", deployment({ target: "staging" }), /target staging/],
    ["another project's deployment", deployment({ projectId: "prj_other" }), /another project/],
    [
      "a deployment Vercel names no project for",
      deployment({ projectId: null }),
      /did not say which project/,
    ],
  ]) {
    it(`refuses ${name} without POSTing`, async () => {
      const calls = installFetch([
        ["GET /v13/deployments/dpl_cand1", () => response(200, dep)],
        ["POST " + PROMOTE_PATH, () => response(201)],
      ]);
      const got = await promote("dpl_cand1", OPTS);
      assert.equal(got.ok, false);
      assert.equal(got.status, null);
      assert.match(got.error, re);
      assert.equal(calls.filter((c) => c.method === "POST").length, 0);
    });
  }

  it("refuses even in dry run", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment({ state: "ERROR" }))],
    ]);
    const got = await promote("dpl_cand1", { ...OPTS, dryRun: true });
    assert.equal(got.ok, false);
    assert.equal(got.dryRun, true);
  });

  it("refuses in dry run a deployment Vercel names no project for", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment({ projectId: null }))],
    ]);
    const got = await promote("dpl_cand1", { ...OPTS, dryRun: true });
    assert.equal(got.ok, false);
    assert.equal(got.dryRun, true);
    assert.match(got.error, /did not say which project/);
  });

  it("returns ok:false with the status on a non-2xx promote, token redacted", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
      [
        "POST " + PROMOTE_PATH,
        () => response(409, { error: { code: "conflict", message: `busy ${TOKEN}` } }),
      ],
    ]);
    const got = await promote("dpl_cand1", OPTS);
    assert.equal(got.ok, false);
    assert.equal(got.status, 409);
    assert.match(got.error, /HTTP 409: conflict/);
    assert.ok(!got.error.includes(TOKEN));
  });

  it("returns ok:false when the deployment lookup fails", async () => {
    installFetch([]);
    const got = await promote("dpl_cand1", OPTS);
    assert.equal(got.ok, false);
    assert.equal(got.status, 404);
  });

  it("returns ok:false on a transport error during the POST", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
      [
        "POST " + PROMOTE_PATH,
        () => {
          throw new Error("ECONNRESET");
        },
      ],
    ]);
    const got = await promote("dpl_cand1", OPTS);
    assert.equal(got.ok, false);
    assert.equal(got.status, null);
    assert.match(got.error, /ECONNRESET/);
  });

  it("throws on a malformed id before any request", async () => {
    const calls = installFetch([]);
    await assert.rejects(promote("prj_x", OPTS), /not a Vercel deployment id/);
    assert.equal(calls.length, 0);
  });
});

// ── setAutoAssign / ensureStaged ────────────────────────────────────────────

describe("setAutoAssign", () => {
  it("PATCHes autoAssignCustomDomains", async () => {
    const calls = installFetch([
      [
        "PATCH " + PROJECT_PATH,
        (c) => response(200, { autoAssignCustomDomains: c.body.autoAssignCustomDomains }),
      ],
    ]);
    assert.deepEqual(await setAutoAssign(false, OPTS), { autoAssignCustomDomains: false });
    assert.deepEqual(calls[0].body, { autoAssignCustomDomains: false });
    assert.equal(calls[0].headers["Content-Type"], "application/json");
    assert.equal(calls[0].query.teamId, VERCEL_TEAM_ID);
  });

  it("echoes what Vercel answers, else the requested value", async () => {
    installFetch([
      ["PATCH " + PROJECT_PATH, () => response(200, { autoAssignCustomDomains: true })],
    ]);
    assert.equal((await setAutoAssign(false, OPTS)).autoAssignCustomDomains, true);
    installFetch([["PATCH " + PROJECT_PATH, () => response(200, {})]]);
    assert.equal((await setAutoAssign(true, OPTS)).autoAssignCustomDomains, true);
  });

  it("reads an unreadable 2xx PATCH body as the requested value", async () => {
    installFetch([["PATCH " + PROJECT_PATH, () => unreadable(200)]]);
    assert.deepEqual(await setAutoAssign(true, OPTS), { autoAssignCustomDomains: true });
  });

  it("refuses a non-boolean", async () => {
    const calls = installFetch([]);
    for (const bad of ["false", 0, null, undefined]) {
      await assert.rejects(setAutoAssign(bad, OPTS), /boolean/);
    }
    assert.equal(calls.length, 0);
  });

  it("throws on non-2xx", async () => {
    installFetch([
      ["PATCH " + PROJECT_PATH, () => response(400, { error: { code: "bad_request" } })],
    ]);
    await assert.rejects(setAutoAssign(false, OPTS), (err) => err.status === 400);
  });
});

describe("ensureStaged", () => {
  function stagedRoutes({ before, after }) {
    let reads = 0;
    return installFetch([
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ auto: reads++ === 0 ? before : after })),
      ],
      ["PATCH " + PROJECT_PATH, () => response(200, { autoAssignCustomDomains: after })],
    ]);
  }

  it("does nothing when auto-assignment is already off", async () => {
    const calls = stagedRoutes({ before: false, after: false });
    assert.deepEqual(await ensureStaged(OPTS), { wasOn: false, isOn: false });
    assert.deepEqual(calls.map(key), ["GET " + PROJECT_PATH]);
  });

  it("turns it off and reads it back", async () => {
    const calls = stagedRoutes({ before: true, after: false });
    assert.deepEqual(await ensureStaged(OPTS), { wasOn: true, isOn: false });
    assert.deepEqual(calls.map(key), [
      "GET " + PROJECT_PATH,
      "PATCH " + PROJECT_PATH,
      "GET " + PROJECT_PATH,
    ]);
    assert.deepEqual(calls[1].body, { autoAssignCustomDomains: false });
  });

  it("reports isOn when the PATCH did not stick", async () => {
    stagedRoutes({ before: true, after: true });
    assert.deepEqual(await ensureStaged(OPTS), { wasOn: true, isOn: true });
  });

  it("dry run only reports", async () => {
    const calls = stagedRoutes({ before: true, after: false });
    assert.deepEqual(await ensureStaged({ ...OPTS, dryRun: true }), {
      wasOn: true,
      isOn: true,
      dryRun: true,
    });
    assert.deepEqual(calls.map(key), ["GET " + PROJECT_PATH]);
  });

  it("propagates a PATCH failure", async () => {
    installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project({ auto: true }))],
      ["PATCH " + PROJECT_PATH, () => response(403, { error: { code: "forbidden" } })],
    ]);
    await assert.rejects(ensureStaged(OPTS), (err) => err.status === 403);
  });
});

// ── currentProductionSha ────────────────────────────────────────────────────

describe("currentProductionSha", () => {
  it("uses the SHA on the project's production target when present", async () => {
    const calls = installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project({ prodSha: OTHER_SHA }))],
    ]);
    assert.equal(await currentProductionSha(OPTS), OTHER_SHA);
    assert.equal(calls.length, 1);
  });

  it("falls back to the production deployment's meta", async () => {
    const calls = installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project({ prodId: "dpl_prod1" }))],
      ["GET /v13/deployments/dpl_prod1", () => response(200, deployment({ id: "dpl_prod1" }))],
    ]);
    assert.equal(await currentProductionSha(OPTS), SHA);
    assert.deepEqual(calls.map(key), ["GET " + PROJECT_PATH, "GET /v13/deployments/dpl_prod1"]);
  });

  it("is null without a production deployment", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ prodId: null }))]]);
    assert.equal(await currentProductionSha(OPTS), null);
  });

  it("is null when the deployment has no git SHA", async () => {
    installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project())],
      [
        "GET /v13/deployments/dpl_prod1",
        () => response(200, { id: "dpl_prod1", readyState: "READY" }),
      ],
    ]);
    assert.equal(await currentProductionSha(OPTS), null);
  });

  // Production already names the new deployment, but Vercel is still moving
  // drafto.eu's aliases to it: drafto.eu serves the old one.
  for (const job of ["pending", "in-progress", "mystery"]) {
    it(`reports the deployment drafto.eu moves from while the alias job is ${job}`, async () => {
      const calls = installFetch([
        [
          "GET " + PROJECT_PATH,
          () =>
            response(
              200,
              project({ prodId: "dpl_cand1", prodSha: SHA, aliasRequest: aliasJob(job) }),
            ),
        ],
        [
          "GET /v13/deployments/dpl_prod1",
          () => response(200, deployment({ id: "dpl_prod1", sha: OTHER_SHA })),
        ],
      ]);
      assert.equal(await currentProductionSha(OPTS), OTHER_SHA);
      assert.deepEqual(calls.map(key), ["GET " + PROJECT_PATH, "GET /v13/deployments/dpl_prod1"]);
      // The deployment id matches the SHA: the one drafto.eu still serves.
      assert.deepEqual(await currentProduction(OPTS), {
        sha: OTHER_SHA,
        deploymentId: "dpl_prod1",
      });
    });
  }

  it("is null after a failed alias job (which deployment serves is unknown)", async () => {
    const calls = installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({ prodId: "dpl_cand1", prodSha: SHA, aliasRequest: aliasJob("failed") }),
          ),
      ],
    ]);
    assert.equal(await currentProductionSha(OPTS), null);
    assert.equal(calls.length, 1);
  });

  it("is null while moving when Vercel names no valid deployment it moves from", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({
              prodId: "dpl_cand1",
              prodSha: SHA,
              aliasRequest: aliasJob("in-progress", { from: null }),
            }),
          ),
      ],
    ]);
    assert.equal(await currentProductionSha(OPTS), null);
  });

  it("reports the production target once its alias job succeeded", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({ prodId: "dpl_cand1", prodSha: SHA, aliasRequest: aliasJob("succeeded") }),
          ),
      ],
    ]);
    assert.equal(await currentProductionSha(OPTS), SHA);
  });

  it("currentProduction names the production target's id and SHA in the steady state", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({ prodId: "dpl_cand1", prodSha: SHA, aliasRequest: aliasJob("succeeded") }),
          ),
      ],
    ]);
    assert.deepEqual(await currentProduction(OPTS), { sha: SHA, deploymentId: "dpl_cand1" });
  });

  it("currentProduction is all null after a failed alias job", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({ prodId: "dpl_cand1", prodSha: SHA, aliasRequest: aliasJob("failed") }),
          ),
      ],
    ]);
    assert.deepEqual(await currentProduction(OPTS), { sha: null, deploymentId: null });
  });

  it("ignores an unfinished alias job for a deployment that is not production", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () =>
          response(
            200,
            project({
              prodId: "dpl_prod1",
              prodSha: OTHER_SHA,
              aliasRequest: aliasJob("in-progress", { to: "dpl_cand1" }),
            }),
          ),
      ],
    ]);
    assert.equal(await currentProductionSha(OPTS), OTHER_SHA);
  });
});

// ── runCli ──────────────────────────────────────────────────────────────────

describe("runCli", () => {
  it("find --sha", async () => {
    installFetch([
      ["GET /v7/deployments", () => response(200, { deployments: [listItem({ uid: "dpl_f" })] })],
    ]);
    const { out, exitCode } = await runCli(["find", "--sha", SHA], OPTS);
    assert.equal(exitCode, 0);
    assert.equal(out.sha, SHA);
    assert.equal(out.deployment.id, "dpl_f");
  });

  it("find reports a missing deployment as null", async () => {
    installFetch([["GET /v7/deployments", () => response(200, { deployments: [] })]]);
    const { out } = await runCli(["find", "--sha", SHA], OPTS);
    assert.equal(out.deployment, null);
  });

  it("find needs --sha", async () => {
    await assert.rejects(runCli(["find"], OPTS), /Missing value|requires --sha/);
    await assert.rejects(runCli(["find", "--deployment", "dpl_x"], OPTS), /requires --sha/);
  });

  it("status", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ auto: true }))]]);
    const { out, exitCode } = await runCli(["status"], OPTS);
    assert.equal(exitCode, 0);
    assert.deepEqual(out, {
      projectId: VERCEL_PROJECT_ID,
      teamId: VERCEL_TEAM_ID,
      autoAssignCustomDomains: true,
      productionDeploymentId: "dpl_prod1",
      productionSha: null,
      lastAliasRequest: null,
    });
  });

  it("promote succeeds with exit 0 once drafto.eu is confirmed", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
      [`POST /v10/projects/${VERCEL_PROJECT_ID}/promote/dpl_cand1`, () => response(201)],
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded") })),
      ],
    ]);
    const { out, exitCode } = await runCli(["promote", "--deployment", "dpl_cand1"], {
      ...OPTS,
      ...fakeClock(),
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(out, {
      deploymentId: "dpl_cand1",
      ok: true,
      status: 201,
      dryRun: false,
      confirmed: true,
    });
  });

  it("promote exits 1 when Vercel accepted it but drafto.eu was not confirmed", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
      [`POST /v10/projects/${VERCEL_PROJECT_ID}/promote/dpl_cand1`, () => response(202)],
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ aliasRequest: aliasJob("in-progress") })),
      ],
    ]);
    const { out, exitCode } = await runCli(["promote", "--deployment", "dpl_cand1"], {
      ...OPTS,
      ...fakeClock(),
      confirmTimeoutMs: 0,
    });
    assert.equal(exitCode, 1);
    assert.equal(out.ok, false);
    assert.equal(out.accepted, true);
    assert.equal(out.pending, true);
  });

  it("promote-status exits 0 only when the deployment is live", async () => {
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ prodId: "dpl_cand1", aliasRequest: aliasJob("succeeded") })),
      ],
    ]);
    const live = await runCli(["promote-status", "--deployment", "dpl_cand1"], OPTS);
    assert.equal(live.exitCode, 0);
    assert.equal(live.out.state, "live");
    installFetch([
      [
        "GET " + PROJECT_PATH,
        () => response(200, project({ aliasRequest: aliasJob("in-progress") })),
      ],
    ]);
    const pending = await runCli(["promote-status", "--deployment", "dpl_cand1"], OPTS);
    assert.equal(pending.exitCode, 1);
    assert.equal(pending.out.state, "pending");
  });

  it("promote-status needs --deployment and takes no --dry-run", async () => {
    await assert.rejects(runCli(["promote-status"], OPTS), /requires --deployment/);
    await assert.rejects(
      runCli(["promote-status", "--dry-run", "--deployment", "dpl_cand1"], OPTS),
      /--dry-run is only valid/,
    );
  });

  it("promote --dry-run never POSTs", async () => {
    const calls = installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment())],
    ]);
    const { out, exitCode } = await runCli(
      ["promote", "--dry-run", "--deployment", "dpl_cand1"],
      OPTS,
    );
    assert.equal(exitCode, 0);
    assert.equal(out.dryRun, true);
    assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  });

  it("promote exits 1 when it did not promote", async () => {
    installFetch([
      ["GET /v13/deployments/dpl_cand1", () => response(200, deployment({ state: "ERROR" }))],
    ]);
    const { out, exitCode } = await runCli(["promote", "--deployment", "dpl_cand1"], OPTS);
    assert.equal(exitCode, 1);
    assert.equal(out.ok, false);
  });

  it("promote needs --deployment", async () => {
    await assert.rejects(runCli(["promote"], OPTS), /requires --deployment/);
  });

  it("ensure-staged exits 1 only when auto-assignment stays on", async () => {
    installFetch([
      ["GET " + PROJECT_PATH, () => response(200, project({ auto: true }))],
      ["PATCH " + PROJECT_PATH, () => response(200, { autoAssignCustomDomains: true })],
    ]);
    assert.equal((await runCli(["ensure-staged"], OPTS)).exitCode, 1);
    assert.equal((await runCli(["ensure-staged", "--dry-run"], OPTS)).exitCode, 0);
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ auto: false }))]]);
    const { out, exitCode } = await runCli(["ensure-staged"], OPTS);
    assert.equal(exitCode, 0);
    assert.deepEqual(out, { wasOn: false, isOn: false });
  });

  it("current-sha", async () => {
    installFetch([["GET " + PROJECT_PATH, () => response(200, project({ prodSha: SHA }))]]);
    assert.deepEqual((await runCli(["current-sha"], OPTS)).out, { sha: SHA });
  });

  it("rejects --dry-run where it means nothing", async () => {
    for (const sub of ["status", "find", "current-sha"]) {
      await assert.rejects(runCli([sub, "--dry-run"], OPTS), /--dry-run is only valid/);
    }
  });

  it("rejects unknown subcommands and stray arguments", async () => {
    await assert.rejects(runCli(["rollback"], OPTS), /Unknown subcommand: rollback/);
    await assert.rejects(runCli(["status", "extra"], OPTS), /unexpected argument/);
  });

  it("prints usage for no subcommand or --help", async () => {
    for (const argv of [[], ["--help"], ["-h"]]) {
      const got = await runCli(argv, OPTS);
      assert.equal(got.out, null);
      assert.match(got.usage, /^Usage: vercel-release\.mjs/);
    }
  });
});

// ── the real CLI process ────────────────────────────────────────────────────

describe("CLI process", () => {
  let home;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "vercel-release-home-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  // A preload that replaces fetch, so the CLI runs end to end offline. It
  // answers the project read with auto-assignment off and fails everything else.
  function preload() {
    const file = join(home, "fake-fetch.mjs");
    writeFileSync(
      file,
      `globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        const auth = init.headers.Authorization;
        if (auth !== "Bearer ${TOKEN}") return { ok: false, status: 401, text: async () => "bad auth" };
        if (init.method === "GET" && u.pathname === "/v9/projects/${VERCEL_PROJECT_ID}") {
          return { ok: true, status: 200, text: async () => JSON.stringify({ autoAssignCustomDomains: false, targets: { production: { id: "dpl_live", meta: { githubCommitSha: "${SHA}" } } } }) };
        }
        return { ok: false, status: 500, text: async () => "echo ${TOKEN}" };
      };\n`,
    );
    return pathToFileURL(file).href;
  }

  function run(args, { env = {}, withPreload = true } = {}) {
    const cleanEnv = { ...process.env, HOME: home, ...env };
    if (!(TOKEN_KEY in env)) delete cleanEnv[TOKEN_KEY];
    const nodeArgs = withPreload ? ["--import", preload(), MODULE, ...args] : [MODULE, ...args];
    return spawnSync(process.execPath, nodeArgs, { env: cleanEnv, encoding: "utf8" });
  }

  function writeHomeToken(mode) {
    const dir = join(home, "drafto-secrets");
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, "vercel-release.env");
    writeFileSync(file, `export ${TOKEN_KEY}=${TOKEN}\n`);
    chmodSync(file, mode);
  }

  it("runs status with the token from ~/drafto-secrets", () => {
    writeHomeToken(0o600);
    const r = run(["status"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      projectId: VERCEL_PROJECT_ID,
      teamId: VERCEL_TEAM_ID,
      autoAssignCustomDomains: false,
      productionDeploymentId: "dpl_live",
      productionSha: SHA,
      lastAliasRequest: null,
    });
  });

  it("runs current-sha with the token from the environment", () => {
    const r = run(["current-sha"], { env: { [TOKEN_KEY]: TOKEN } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { sha: SHA });
  });

  it("fails with a JSON error when there is no token", () => {
    const r = run(["status"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    const err = JSON.parse(r.stderr.trim());
    assert.match(err.error, /VERCEL_RELEASE_TOKEN is not set/);
  });

  it("refuses a mode-644 token file without leaking the value", () => {
    writeHomeToken(0o644);
    const r = run(["status"]);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr.trim()).error, /must be mode 600/);
    assert.ok(!r.stderr.includes(TOKEN));
    assert.ok(!r.stdout.includes(TOKEN));
  });

  it("redacts the token from an API error that echoes it", () => {
    writeHomeToken(0o600);
    const r = run(["find", "--sha", SHA]);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr.trim()).error, /HTTP 500/);
    assert.ok(!r.stderr.includes(TOKEN));
  });

  it("exits 1 on a promote refusal and prints the result", () => {
    writeHomeToken(0o600);
    const r = run(["promote", "--deployment", "dpl_cand1"]);
    assert.equal(r.status, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.status, 500);
    assert.ok(!r.stdout.includes(TOKEN));
  });

  it("prints usage with no subcommand", () => {
    const r = run([], { withPreload: false });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Usage: vercel-release\.mjs/);
  });

  it("fails on an unknown subcommand", () => {
    const r = run(["delete"], { withPreload: false });
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr.trim()).error, /Unknown subcommand: delete/);
  });
});
