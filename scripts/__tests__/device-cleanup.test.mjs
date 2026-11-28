// Unit tests for scripts/lib/device-cleanup.mjs — the device lane's clean-up
// of its dev account (ADR-0106, update 2026-11-28). Supabase is a fake behind
// an injected fetch (helpers/fake-supabase.mjs): nothing here reaches a
// network.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLEANUP_LIMITS,
  DEV_ORIGIN,
  STALE_AFTER_MS,
  cleanDeviceAccount,
  inRunRange,
  selectCleanup,
  staleName,
  supabaseTarget,
} from "../lib/device-cleanup.mjs";
import { DEV_REF, MEDIA_FIXTURE, PROD_REF, readDeviceKnobs } from "../lib/device-lane.mjs";
import { PROMPT_FILE } from "../lib/device-scenario.mjs";
import { FAKE_TOKEN, fakeSupabase, uuidFor } from "./helpers/fake-supabase.mjs";

const EMAIL = "device-lane@example.com";
const PASSWORD = "Sup3r-Secret-Pw!42";
const ACCOUNT = { email: EMAIL, password: PASSWORD };
const ANON = "anon-dev-key";
const ENV_TEXT = [
  `EXPO_PUBLIC_SUPABASE_URL=https://${DEV_REF}.supabase.co`,
  `EXPO_PUBLIC_SUPABASE_ANON_KEY=${ANON}`,
  // The app's own fallback is in the dev .env too; only the Supabase URL counts.
  "EXPO_PUBLIC_API_URL=https://drafto.eu",
  "",
].join("\n");
const NOW = Date.parse("2026-11-28T12:00:00Z");
const RUN = { first: 1795736228, last: 1795736231 };
const FRESH = new Date(NOW - 60_000).toISOString();
const OLD = new Date(NOW - STALE_AFTER_MS - 60_000).toISOString();

function jwt(claims) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}.sig`;
}

function envWith(url, key = ANON) {
  return `EXPO_PUBLIC_SUPABASE_URL=${url}\nEXPO_PUBLIC_SUPABASE_ANON_KEY=${key}\n`;
}

let nextId = 100;
function nb(name, updatedAt = FRESH) {
  return { id: uuidFor(nextId++), name, updated_at: updatedAt };
}
function note(notebook, title, updatedAt = FRESH, extra = {}) {
  return {
    id: uuidFor(nextId++),
    notebook_id: notebook.id,
    title,
    updated_at: updatedAt,
    ...extra,
  };
}

async function clean(sb, over = {}, deps = {}) {
  const logs = [];
  const r = await cleanDeviceAccount(
    { account: ACCOUNT, envText: ENV_TEXT, range: RUN, stale: true, ...over },
    { fetch: sb.fetch, nowMs: () => NOW, log: (l) => logs.push(l), ...deps },
  );
  return { r, logs };
}

describe("the dev-only target", () => {
  it("takes the dev project's https origin and its anon key", () => {
    assert.deepEqual(supabaseTarget(ENV_TEXT), { url: DEV_ORIGIN, anonKey: ANON });
    assert.equal(DEV_ORIGIN, `https://${DEV_REF}.supabase.co`);
    assert.deepEqual(supabaseTarget(envWith(`https://${DEV_REF}.supabase.co/`)).url, DEV_ORIGIN);
    // A key that is a JWT for the dev project passes.
    const devKey = jwt({ ref: DEV_REF, role: "anon" });
    assert.equal(supabaseTarget(envWith(DEV_ORIGIN, devKey)).anonKey, devKey);
  });

  it("refuses prod, drafto.eu, another project and anything but the bare origin", () => {
    const cases = [
      [envWith(`https://${PROD_REF}.supabase.co`), "prod"],
      [envWith(`https://${DEV_REF}.supabase.co/?x=${PROD_REF}`), "prod"],
      [envWith("https://api.drafto.eu"), "prod"],
      [envWith(`https://${DEV_REF}.drafto.eu`), "prod"],
      [envWith(DEV_ORIGIN, `key-for-${PROD_REF}`), "prod"],
      [envWith(DEV_ORIGIN, jwt({ ref: "someotherref", role: "anon" })), "key-not-dev"],
      [envWith("https://abcdefghijklmnopqrst.supabase.co"), "not-dev"],
      [envWith(`http://${DEV_REF}.supabase.co`), "not-dev"],
      [envWith(`https://${DEV_REF}.supabase.co.evil.example`), "not-dev"],
      [envWith(`https://${DEV_REF}.supabase.co:8443`), "not-dev"],
      [envWith(`https://${DEV_REF}.supabase.co/rest/v1`), "not-dev"],
      [envWith(`https://user@${DEV_REF}.supabase.co`), "not-dev"],
      [envWith("not a url"), "bad-url"],
      ["", "no-url"],
      [`EXPO_PUBLIC_SUPABASE_URL=${DEV_ORIGIN}\n`, "no-anon-key"],
    ];
    for (const [text, problem] of cases) {
      assert.deepEqual(supabaseTarget(text), { problem }, text);
    }
  });

  it("a refused target makes no request at all", async () => {
    for (const envText of [
      envWith(`https://${PROD_REF}.supabase.co`),
      envWith("https://drafto.eu"),
    ]) {
      const sb = fakeSupabase({
        email: EMAIL,
        password: PASSWORD,
        notebooks: [nb("NB 1795736228")],
      });
      const { r } = await clean(sb, { envText });
      assert.equal(sb.requests.length, 0);
      assert.equal(r.notebooks, 0);
      assert.match(r.errors[0], /^refused: the env's Supabase target is not dev \(prod\)$/);
    }
  });
});

describe("selection", () => {
  it("the run range: inside and at both edges, never outside or another shape", () => {
    for (const name of ["NB 1795736228", "NB2R 1795736230", "Note 1795736231", "A b 1795736229"]) {
      assert.equal(inRunRange(name, RUN), true, name);
    }
    for (const name of [
      "NB 1795736227",
      "NB 1795736232",
      "NB 17957362280", // 11 digits
      "NB1795736228", // no space
      "1795736228", // no name before it
      "NB 1795736228 copy",
      "NB 1795736228\n",
      "",
      null,
    ]) {
      assert.equal(inRunRange(name, RUN), false, String(name));
    }
    assert.equal(inRunRange("NB 1795736228", null), false);
  });

  it("the stale names: a 10–13 digit timestamp after a name and a space", () => {
    for (const name of ["NB 1795736228", "E2E Test Note 1764000000000", "XPlat NB 179573622812"]) {
      assert.equal(staleName(name), true, name);
    }
    for (const name of [
      "NB 179573622",
      "NB 17957362281234",
      "Untitled",
      "NB1795736228",
      "1795736228",
    ]) {
      assert.equal(staleName(name), false, name);
    }
  });

  it("a stale notebook with a note touched since the cutoff stays", () => {
    const old = nb("NB 1700000000", OLD);
    const busy = nb("NB 1700000001", OLD);
    const pick = selectCleanup(
      { notebooks: [old, busy], notes: [note(busy, "Untitled", FRESH)] },
      { range: null, stale: true, cutoffMs: NOW - STALE_AFTER_MS },
    );
    assert.deepEqual(pick.staleNotebooks, [old.id]);
    assert.deepEqual(pick.runNotebooks, []);
  });
});

describe("cleanDeviceAccount", () => {
  it("removes this run's and the stale data, keeps everything else", async () => {
    const run1 = nb("NB 1795736228");
    const run2 = nb("NB2 1795736231");
    const outside = nb("NB 1795736232"); // a later run's: fresh, outside the range
    const staleNb = nb("Attach NB 1764000000", OLD);
    const freshTs = nb("Search NB 1795000000"); // a timestamp, but touched today
    const plain = nb("My notebook", OLD);
    const kept = nb("Inbox");
    const notes = [
      note(run1, "Note 1795736228"),
      note(run1, "Untitled"),
      note(kept, "Note 1795736229"), // this run's note in a notebook that stays
      note(kept, "Note 1795736230", FRESH, { is_trashed: true }), // trashed: still goes
      note(kept, "OffNote 1764000001000", OLD), // stale, 13 digits
      note(kept, "Untitled", OLD),
      note(outside, "Note 1795736232"),
      note(staleNb, "Attach 1764000000", OLD),
    ];
    const sb = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [run1, run2, outside, staleNb, freshTs, plain, kept],
      notes,
    });
    const { r } = await clean(sb);
    assert.deepEqual(r.errors, []);
    assert.equal(r.notebooks, 3);
    // run1's two (cascade), staleNb's one (cascade), and three in `kept`.
    assert.equal(r.notes, 6);
    assert.equal(r.left, 0);
    assert.deepEqual(sb.db.notebooks.map((n) => n.name).sort(), [
      "Inbox",
      "My notebook",
      "NB 1795736232",
      "Search NB 1795000000",
    ]);
    assert.deepEqual(sb.db.notes.map((n) => n.title).sort(), ["Note 1795736232", "Untitled"]);
    // Every query is the account's own, and the stale deletes re-apply the cutoff.
    for (const q of sb.requests.filter((x) => x.url.includes("/rest/v1/"))) {
      assert.match(q.url, /user_id=eq\./, q.url);
      assert.equal(q.headers.Authorization, `Bearer ${FAKE_TOKEN}`);
    }
    const deletes = sb.requests.filter((x) => x.method === "DELETE");
    assert.ok(deletes.some((d) => d.url.includes("updated_at=lt.")));
    assert.ok(deletes.every((d) => d.headers.Prefer === "return=representation"));
    // Signed out at the end, this session only.
    assert.ok(sb.requests.at(-1).url.endsWith("/auth/v1/logout?scope=local"));
  });

  it("without --stale, only the run's range", async () => {
    const run1 = nb("NB 1795736228");
    const staleNb = nb("NB 1764000000", OLD);
    const sb = fakeSupabase({ email: EMAIL, password: PASSWORD, notebooks: [run1, staleNb] });
    const { r } = await clean(sb, { stale: false });
    assert.equal(r.notebooks, 1);
    assert.deepEqual(
      sb.db.notebooks.map((n) => n.id),
      [staleNb.id],
    );
    // And with no range, only the stale set.
    const sb2 = fakeSupabase({ email: EMAIL, password: PASSWORD, notebooks: [run1, staleNb] });
    const { r: r2 } = await clean(sb2, { range: null });
    assert.equal(r2.notebooks, 1);
    assert.deepEqual(
      sb2.db.notebooks.map((n) => n.id),
      [run1.id],
    );
  });

  it("pages by id, and stops at the page cap with an error", async () => {
    const notebooks = Array.from({ length: 5 }, (_, i) => nb(`NB ${RUN.first + (i % 4)}`));
    const sb = fakeSupabase({ email: EMAIL, password: PASSWORD, notebooks });
    const { r } = await clean(sb, { limits: { pageSize: 2 } });
    assert.equal(r.notebooks, 5);
    const lists = sb.requests.filter((x) => x.method === "GET" && x.url.includes("/notebooks?"));
    assert.equal(lists.length, 4, "three full or partial pages and an empty one");
    assert.ok(lists[1].url.includes(`id=gt.${notebooks[1].id}`));
    assert.ok(lists.every((x) => x.url.includes("limit=2") && x.url.includes("order=id.asc")));

    const sb2 = fakeSupabase({ email: EMAIL, password: PASSWORD, notebooks });
    const { r: r2 } = await clean(sb2, { limits: { pageSize: 2, maxPages: 2 } });
    assert.ok(r2.errors.includes("list notebooks: stopped after 4 rows"), JSON.stringify(r2));
    assert.equal(r2.notebooks, 4);
  });

  it("deletes in chunks and at most maxDeletes rows, counting the rest as left", async () => {
    const notebooks = [nb("NB 1795736228"), nb("NB 1795736229"), nb("NB 1795736230")];
    const sb = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks,
      notes: [note(notebooks[2], "Note 1795736231")],
    });
    const { r, logs } = await clean(sb, { limits: { maxDeletes: 2, deleteChunk: 1 } });
    assert.equal(r.notebooks, 2);
    assert.equal(r.left, 2, "one notebook and its note");
    assert.equal(sb.requests.filter((x) => x.method === "DELETE").length, 2);
    assert.equal(sb.db.notebooks.length, 1);
    assert.ok(
      logs.some((l) => /2 left for the next run/.test(l)),
      logs.join("\n"),
    );
    assert.equal(CLEANUP_LIMITS.maxDeletes, 500);
  });

  it("a dry run lists names and deletes nothing", async () => {
    const staleNb = nb("NB 1764000000", OLD);
    const sb = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [staleNb],
      notes: [note(staleNb, "Note 1764000000", OLD)],
    });
    const { r } = await clean(sb, { range: null, dryRun: true, names: true });
    assert.equal(r.dryRun, true);
    assert.deepEqual(r.names, { notebooks: ["NB 1764000000"], notes: ["Note 1764000000"] });
    assert.equal(r.notebooks, 1);
    assert.equal(r.notes, 1);
    assert.equal(sb.requests.filter((x) => x.method === "DELETE").length, 0);
    assert.equal(sb.db.notebooks.length, 1);
  });

  it("the password and the token never leave the sign-in body", async () => {
    const sb = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [nb("NB 1795736228")],
      onRequest: ({ method }) =>
        method === "DELETE" ? { ok: false, status: 500, json: async () => ({}) } : null,
    });
    const { r, logs } = await clean(sb, { names: true });
    const text = JSON.stringify(r) + logs.join("\n");
    assert.ok(!text.includes(PASSWORD));
    assert.ok(!text.includes(FAKE_TOKEN));
    for (const q of sb.requests) {
      assert.ok(!q.url.includes(PASSWORD) && !q.url.includes(FAKE_TOKEN), q.url);
      if (!q.url.includes("/auth/v1/token")) assert.ok(!String(q.body ?? "").includes(PASSWORD));
    }
    const signIn = sb.requests.find((q) => q.url.includes("/auth/v1/token"));
    assert.equal(signIn.method, "POST");
    assert.ok(signIn.url.endsWith("/auth/v1/token?grant_type=password"));
    assert.equal(signIn.headers.apikey, ANON);
    assert.deepEqual(JSON.parse(signIn.body), { email: EMAIL, password: PASSWORD });
  });

  it("HTTP and network errors are collected, never thrown", async () => {
    // A wrong password: the sign-in's status only, not GoTrue's message.
    const sb = fakeSupabase({ email: EMAIL, password: "other" });
    const { r } = await clean(sb);
    assert.deepEqual(r.errors, ["sign-in: HTTP 400"]);
    assert.ok(!sb.requests.some((q) => q.url.includes("/rest/v1/")));

    // A failed delete: the error, and the other deletes still go.
    const a = nb("NB 1795736228");
    const b = nb("NB 1764000000", OLD);
    const sb2 = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [a, b],
      onRequest: ({ method, url }) =>
        method === "DELETE" && url.searchParams.get("id") === `in.(${a.id})`
          ? { ok: false, status: 500, json: async () => ({ message: `secret ${PASSWORD}` }) }
          : null,
    });
    const { r: r2 } = await clean(sb2);
    assert.deepEqual(r2.errors, ["delete notebooks: HTTP 500"]);
    assert.equal(r2.notebooks, 1);

    // A fetch that throws, and a listing that answers with garbage.
    const boom = async () => {
      throw new Error(`connect ECONNREFUSED ${PASSWORD}`);
    };
    const { r: r3 } = await clean({ fetch: boom });
    assert.deepEqual(r3.errors, ["sign-in: network error"]);
    const sb4 = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      onRequest: ({ method }) =>
        method === "GET" ? { ok: true, status: 200, json: async () => ({ not: "a list" }) } : null,
    });
    const { r: r4 } = await clean(sb4);
    assert.deepEqual(r4.errors, ["list notebooks: unreadable response"]);
    assert.ok(!sent(sb4, "DELETE"));
  });

  it("stops at its time cap with one error", async () => {
    const sb = fakeSupabase({ email: EMAIL, password: PASSWORD, notebooks: [nb("NB 1795736228")] });
    let t = NOW;
    const { r } = await clean(sb, { timeoutMs: 1000 }, { nowMs: () => (t += 600) });
    assert.deepEqual(r.errors, ["timed out"]);
    assert.equal(sb.db.notebooks.length, 1);
  });

  it("refuses without an account or a fetch", async () => {
    const sb = fakeSupabase({ email: EMAIL, password: PASSWORD });
    assert.deepEqual((await clean(sb, { account: null })).r.errors, ["no device account"]);
    assert.deepEqual((await clean({ fetch: null })).r.errors, ["no fetch"]);
  });
});

function sent(sb, method) {
  return sb.requests.some((q) => q.method === method);
}

describe("the scenario prompt's claims hold", () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const prompt = readFileSync(PROMPT_FILE, "utf8").replace(/\s+/g, " ");

  it("a seeded photo: the fixture exists and seeding is on by default", () => {
    assert.match(prompt, /photo library holds a photo the supervisor put there/);
    assert.ok(existsSync(path.join(repo, MEDIA_FIXTURE)), MEDIA_FIXTURE);
    assert.equal(readDeviceKnobs({}).seedMedia, true);
  });

  it("the supervisor's clean-up of RUN_ID data, with flows still deleting their own", () => {
    assert.match(
      prompt,
      /the supervisor also removes the notebooks and notes named with this run's `\$\{RUN_ID\}`s/,
    );
    assert.match(prompt, /a flow still deletes what it creates/);
    assert.equal(readDeviceKnobs({}).cleanup, true);
  });
});
