// The release train's store-text step (ADR-0132), driven through
// release-train.mjs against the fake world: reading the stores, drafting, the
// operator's edits, the approval, refusals and held platforms.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordDraft } from "../lib/release-train.mjs";
import { emptyTrainState, normaliseTrainState } from "../lib/release-train-state.mjs";
import { LISTING_FILES, listingFromFiles } from "../lib/store-texts.mjs";
import {
  HOUR,
  bootState,
  ctxFor,
  dispatched,
  record,
  settle,
  shippingWorld,
  step,
} from "./helpers/release-train-world.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ON = { FACTORY_TRAIN_TEXTS: "1" };
const DRY = { ...ON, FACTORY_TRAIN_DRY_RUN: "1" };
const PLATFORMS = ["ios", "android", "macos"];
const files = Object.values(LISTING_FILES).flatMap((byLang) => Object.values(byLang));
const contents = Object.fromEntries(files.map((f) => [f, readFileSync(join(REPO, f), "utf8")]));
const listing = listingFromFiles({
  mobile: {
    en: JSON.parse(contents[LISTING_FILES.mobile.en]),
    pl: JSON.parse(contents[LISTING_FILES.mobile.pl]),
  },
  desktop: {
    en: JSON.parse(contents[LISTING_FILES.desktop.en]),
    pl: JSON.parse(contents[LISTING_FILES.desktop.pl]),
  },
});

function world() {
  const w = shippingWorld();
  w.issues.get(40).body = "What the card does.";
  w.support.set(50, { title: "crash on open", state: "closed", stateReason: "completed" });
  w.commit({ subject: "fix: listing", body: "Closes #40", files, contents });
  return w;
}

const storeRead = (platform, over = {}) => ({
  platform,
  texts: {
    version: "1.7.0",
    editable: false,
    listing: listing[platform],
    whatsNew: {},
    previousVersion: "1.7.0",
    previousWhatsNew: { "en-US": "Old." },
    ...over,
  },
});

const draftsFor = (platforms, tag = "") =>
  JSON.stringify(
    Object.fromEntries(
      platforms.map((p) => [p, { en: `New on ${p}${tag}.`, pl: `Nowe na ${p}${tag}.` }]),
    ),
  );

async function draft(w, state, action, output, rc = 0) {
  const ctx = ctxFor(w, ON);
  const out = await recordDraft(state, ctx, { key: action.key, rc, output });
  return { ...out, logs: ctx.logs };
}

// To "the candidates are built": the next action is the text step's first.
async function toBuilt(w, state, { ios = 92, env = ON } = {}) {
  await settle(w, state, env);
  assert.equal(state.train.state, "building");
  const sha = state.train.cutSha;
  w.deployments.set(sha, { id: `dpl_${ios}`, url: "drafto-new.vercel.app", state: "READY", sha });
  await dispatched(w, state, "mobile", { pid: ios, rc: 0 });
  await dispatched(w, state, "desktop", { pid: ios + 1000, rc: 0 });
  w.tag(`mobile@1.7.1+ios.${ios}`, sha);
  w.tag(`mobile@1.7.1+android.${ios + 3}`, sha);
  w.tag(`desktop@0.5.1+${ios + 20}`, sha);
}

// Runs the text step to its end. → the draft-texts action, or null when no
// new draft was needed.
async function throughTexts(w, state, { reads = {}, tag } = {}) {
  let drafted = null;
  for (let i = 0; i < 8; i++) {
    const { action } = await settle(w, state, ON);
    if (action?.type === "store-lane" && action.op === "texts") {
      const res = reads[action.platform] ?? storeRead(action.platform);
      await record(w, state, { ...action, res, env: ON });
    } else if (action?.type === "draft-texts") {
      drafted = action;
      await draft(w, state, action, draftsFor(action.input.platforms, tag));
    } else {
      assert.equal(action, null);
      return drafted;
    }
  }
  throw new Error("the text step didn't settle");
}

async function toReadyWithTexts(opts) {
  const w = world();
  const state = bootState(w);
  await toBuilt(w, state);
  const drafted = await throughTexts(w, state, opts);
  assert.equal(state.train.state, "ready");
  return { w, state, drafted, n: state.train.issue };
}

const body = (w, n) => w.issues.get(n).body;
const lastComment = (w, n) => w.commentsOn(n).at(-1).body;
const promoteResult = {
  ios: { platform: "ios", build: "92", submitted: true },
  macos: { platform: "macos", build: "112", submitted: true },
  android: { platform: "android", versionCode: 95, rollout: 0.2, status: "inProgress" },
};

describe("the text step before the approval", () => {
  it("reads each store once, drafts once, and only then calls the candidates ready", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    for (const platform of PLATFORMS) {
      const { action } = await settle(w, state, ON);
      assert.equal(action.op, "texts");
      assert.equal(action.platform, platform);
      assert.equal(action.sha, state.train.cutSha);
      assert.equal(state.train.state, "building");
      assert.equal(
        w.commentsOn(state.train.issue).some((c) => /ready/.test(c.body)),
        false,
      );
      await record(w, state, { ...action, res: storeRead(platform), env: ON });
    }
    const { action } = await settle(w, state, ON);
    assert.equal(action.type, "draft-texts");
    await draft(w, state, action, draftsFor(PLATFORMS));
    assert.equal((await settle(w, state, ON)).action, null);
    assert.equal(state.train.state, "ready");
    assert.match(body(w, state.train.issue), /New on macos\./);
    assert.match(body(w, state.train.issue), /Nowe na android\./);
  });

  it("the drafting input names what reaches each platform, and no support issue's body", async () => {
    const { drafted } = await toReadyWithTexts();
    const { input } = drafted;
    assert.deepEqual(input.platforms, PLATFORMS);
    assert.deepEqual(input.cards, [
      { title: "feat card", body: "What the card does.", platforms: PLATFORMS },
    ]);
    assert.deepEqual(input.supportFixes, [
      { title: "crash on open", platforms: ["ios", "android"] },
    ]);
    assert.ok(input.commits.ios.includes("fix: crash on open"));
    assert.equal(input.commits.macos.includes("fix: crash on open"), false);
    assert.equal(input.previous.ios.en, "Old.");
  });

  it("a card its squash commit doesn't close is found through the merged PR", async () => {
    for (const pr of [
      { headRef: "factory/issue-CARD", body: "" },
      { headRef: "feat/x", body: "Closes #CARD" },
    ]) {
      const w = world();
      const state = bootState(w);
      await toBuilt(w, state);
      const card = state.train.cards[0];
      const named = (s) => s.replace("CARD", String(card));
      for (const c of w.history) {
        if (!new RegExp(`closes #${card}\\b`, "i").test(c.body)) continue;
        c.body = c.body.replace(/closes #\d+/i, `Refs #${card}`);
        w.prs.set(c.sha, { number: 1, headRef: named(pr.headRef), body: named(pr.body) });
      }
      const { input } = await throughTexts(w, state);
      assert.deepEqual(input.cards, [
        { title: "feat card", body: "What the card does.", platforms: PLATFORMS },
      ]);
    }
  });

  it("a card closed by one commit still gets the app another commit's PR names it for", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    const card = state.train.cards[0];
    const at = w.history.findIndex((c) => new RegExp(`closes #${card}\\b`, "i").test(c.body));
    const all = w.history[at];
    const only = (app) => all.files.filter((f) => f.startsWith(`apps/${app}/`));
    // The card's one commit becomes a mobile commit that closes it; the rest of
    // the range holds a desktop commit whose PR names it.
    const other = w.history.find(
      (c, i) => i !== at && c.files.some((f) => /^apps\/mobile/.test(f)),
    );
    all.files = only("mobile").length ? only("mobile") : ["apps/mobile/src/a.ts"];
    other.files = ["apps/desktop/src/a.ts"];
    other.body = `Refs #${card}`;
    w.prs.set(other.sha, { number: 1, headRef: `factory/issue-${card}`, body: "" });
    const { input } = await throughTexts(w, state);
    assert.deepEqual(input.cards[0].platforms, PLATFORMS);
  });

  it("a draft that is refused is tried again later, then the general text stands in", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    for (const p of PLATFORMS)
      await record(w, state, {
        op: "texts",
        platform: p,
        res: storeRead(p),
        env: ON,
        id: `train:${state.train.issue}:${p}:texts`,
      });
    // The reads above were recorded before the step began, so it reads again.
    for (let i = 0; i < 3; i++) {
      let { action } = await settle(w, state, ON);
      while (action?.op === "texts") {
        await record(w, state, { ...action, res: storeRead(action.platform), env: ON });
        ({ action } = await settle(w, state, ON));
      }
      assert.equal(action.type, "draft-texts");
      await draft(w, state, action, "I can't do that");
      if (i < 2) assert.equal((await settle(w, state, ON)).action, null);
      assert.equal(state.train.state, "building");
      w.now += HOUR;
    }
    assert.equal((await settle(w, state, ON)).action, null);
    assert.equal(state.train.state, "ready");
    assert.match(body(w, state.train.issue), /Bug fixes and small improvements\./);
  });

  it("a draft for another cut is ignored", async () => {
    const { w, state } = await toReadyWithTexts();
    const r = await draft(w, state, { key: "f".repeat(16) }, draftsFor(PLATFORMS, " late"));
    assert.equal(r.recorded, false);
    assert.doesNotMatch(JSON.stringify(state.train.texts), /late/);
  });

  it("a store that can't be read holds its platform, not the train", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    for (let i = 0; i < 6; i++) {
      const { action } = await settle(w, state, ON);
      if (action?.op !== "texts") break;
      const bad = action.platform === "macos";
      await record(w, state, {
        ...action,
        rc: bad ? 1 : 0,
        res: bad ? null : storeRead(action.platform),
        env: ON,
      });
    }
    await throughTexts(w, state, { reads: { macos: { platform: "macos" } } });
    assert.equal(state.train.state, "ready");
    assert.match(
      body(w, state.train.issue),
      /macOS can't be submitted yet:\*\*\n\n- the store's current texts couldn't be read/,
    );
  });

  it("a dry run drafts and shows the texts, and reads or writes no store", async () => {
    const w = world();
    const state = bootState(w);
    const { action } = await settle(w, state, DRY);
    assert.equal(action, null);
    const second = await settle(w, state, DRY);
    void second;
    w.deployments.set(state.train.cutSha, {
      id: "d",
      url: "u",
      state: "READY",
      sha: state.train.cutSha,
    });
    const { action: a } = await settle(w, state, DRY);
    assert.equal(a.type, "draft-texts");
    const ctx = ctxFor(w, DRY);
    await recordDraft(state, ctx, { key: a.key, rc: 0, output: draftsFor(PLATFORMS) });
    assert.equal((await settle(w, state, DRY)).action, null);
    assert.equal(state.train.state, "ready");
    assert.match(body(w, state.train.issue), /New on ios\./);
    assert.match(body(w, state.train.issue), /dry run doesn't read the stores/);
    w.drag(state.train.issue, "Approved");
    await settle(w, state, DRY);
    assert.equal(w.written.size, 0);
    assert.deepEqual(state.train.textsHeld, {});
  });

  it("FACTORY_TRAIN_TEXTS=0 leaves the train as it is without the feature", async () => {
    const w = world();
    const state = bootState(w);
    const env = { FACTORY_TRAIN_TEXTS: "0" };
    await toBuilt(w, state, { env });
    assert.equal((await settle(w, state, env)).action, null);
    assert.equal(state.train.state, "ready");
    assert.doesNotMatch(body(w, state.train.issue), /What's New|Store listing/);
    w.drag(state.train.issue, "Approved");
    const { action } = await settle(w, state, env);
    assert.equal(action.op, "promote");
    assert.equal(
      action.args.some((a) => a.startsWith("texts:")),
      false,
    );
  });
});

describe("the operator's edits", () => {
  it("shows an edit, and approves it only with a drag made after that", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.ownerComment(n, "/whatsnew ios en\nMy words.");
    w.drag(n, "Approved");
    await settle(w, state, ON);
    assert.equal(state.train.approval, null);
    assert.equal(w.status(n), "On Beta");
    assert.match(body(w, n), /My words\./);
    assert.match(lastComment(w, n), /texts changed just before the drag/);
    w.drag(n, "Approved");
    await settle(w, state, ON);
    assert.equal(state.train.approvedTexts.ios.payload.locales["en-US"].whatsNew, "My words.");
  });

  it("nobody else's comment changes a text", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.ownerComment(n, "/whatsnew ios en\nEvil.", "NONE");
    w.ownerComment(n, "/whatsnew ios pl\nEvil.", "CONTRIBUTOR");
    await settle(w, state, ON);
    assert.doesNotMatch(body(w, n), /Evil/);
  });

  it("a re-cut keeps the edit, updates the drafts and says what changed", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.ownerComment(n, "/whatsnew ios en\nMy words.");
    await settle(w, state, ON);
    w.commit({ subject: "fix: more", files: ["apps/mobile/src/z.ts", "apps/desktop/src/z.ts"] });
    await toBuilt(w, state, { ios: 93 });
    assert.ok(await throughTexts(w, state, { tag: " two" }));
    assert.equal(state.train.state, "ready");
    const b = body(w, n);
    assert.match(b, /\(your text\)\n\n```text\nMy words\.\n```/);
    assert.match(b, /The new draft:\n\n```text\nNew on ios two\./);
    assert.match(b, /Nowe na ios two\./);
    const said = w.commentsOn(n).find((c) => /re-cut changed/.test(c.body)).body;
    assert.match(said, /iOS, English: your text stays/);
    assert.match(said, /iOS, Polish: new draft/);
  });
});

describe("the approval", () => {
  it("records the shown texts and hands each promote exactly that file", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    for (const platform of ["ios", "macos", "android"]) {
      const { action } = await settle(w, state, ON);
      assert.equal(action.op, "promote");
      assert.equal(action.platform, platform);
      const { sha256 } = state.train.approvedTexts[platform];
      assert.equal(action.args.at(-1), `texts:${sha256}`);
      const written = w.written.get(`/logs/release-train/store-texts-${sha256}.json`);
      assert.equal(createHash("sha256").update(written).digest("hex"), sha256);
      assert.equal(JSON.parse(written).platform, platform);
      // An edit after the approval changes nothing.
      w.ownerComment(n, `/whatsnew ${platform} en\nToo late.`);
      await record(w, state, { ...action, res: promoteResult[platform], env: ON });
    }
    assert.doesNotMatch([...w.written.values()].join(), /Too late/);
    assert.doesNotMatch(body(w, n), /Too late/);
  });

  it("survives a save and load", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    await settle(w, state, ON);
    const again = normaliseTrainState(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(again.train.approvedTexts, state.train.approvedTexts);
    assert.deepEqual(again.train.texts, state.train.texts);
    assert.equal(
      normaliseTrainState({ ...emptyTrainState(), train: { issue: 1 } }).train.texts,
      null,
    );
  });

  it("holds only the platform with a problem, and a new drag releases it once fixed", async () => {
    const { w, state, n } = await toReadyWithTexts();
    // The previous version's text, typed again.
    w.ownerComment(n, "/whatsnew macos en\nOld.");
    await settle(w, state, ON);
    assert.match(
      body(w, n),
      /macOS can't be submitted yet:\*\*\n\n- the English "What's New" is identical/,
    );
    w.drag(n, "Approved");
    let { action } = await settle(w, state, ON);
    assert.deepEqual(Object.keys(state.train.textsHeld), ["macos"]);
    assert.match(lastComment(w, n), /Not submitted: macOS/);
    for (const platform of ["ios", "android"]) {
      assert.equal(action.platform, platform);
      await record(w, state, { ...action, res: promoteResult[platform], env: ON });
      ({ action } = await settle(w, state, ON));
    }
    // The held platform's store is read again, in case it was fixed there.
    assert.equal(action.op, "texts");
    await record(w, state, { ...action, res: storeRead("macos"), env: ON });
    assert.equal((await settle(w, state, ON)).action, null);
    // The approved issue sits in Releasing. The fix alone submits nothing.
    w.ownerComment(n, "/whatsnew macos en\nFixed text.");
    assert.equal((await settle(w, state, ON)).action, null);
    assert.match(body(w, n), /Fixed text\./);
    w.drag(n, "Approved");
    ({ action } = await settle(w, state, ON));
    assert.equal(action.platform, "macos");
    assert.equal(action.op, "promote");
    assert.equal(w.status(n), "Releasing");
    assert.equal(state.train.approvedTexts.macos.payload.locales["en-US"].whatsNew, "Fixed text.");
  });

  it("one failed link check delays the approval and holds nothing", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.links.set("https://drafto.eu/support", 0);
    w.now += HOUR;
    w.drag(n, "Approved");
    assert.equal((await settle(w, state, ON)).action, null);
    assert.equal(state.train.approval, null);
    w.links.delete("https://drafto.eu/support");
    const { action } = await settle(w, state, ON);
    assert.equal(action.op, "promote");
    assert.deepEqual(state.train.textsHeld, {});
  });

  it("links that fail in turns can't hold the train for ever", async () => {
    const { w, state, n } = await toReadyWithTexts();
    const pair = ["https://drafto.eu/support", "https://drafto.eu/pl/pomoc"];
    w.now += HOUR;
    w.drag(n, "Approved");
    let steps = 0;
    while (!state.train.approval && steps < 12) {
      w.links.delete(pair[(steps + 1) % 2]);
      w.links.set(pair[steps % 2], 503);
      await step(w, state, ON);
      steps++;
    }
    assert.ok(state.train.approval, "approved in the end");
    assert.ok(steps <= 7, `${steps} steps`);
    assert.ok(Object.keys(state.train.textsHeld).length > 0, "the link's platforms are held");
    assert.equal(state.train.textsHeld.android, undefined);
  });

  it("a dead link holds the platforms that carry it, and is checked again", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.links.set("https://drafto.eu/pl/pomoc", 404);
    w.now += HOUR;
    for (let i = 0; i < 3; i++) await settle(w, state, ON);
    assert.match(body(w, n), /pomoc\) answers 404, not 200/);
    w.links.delete("https://drafto.eu/pl/pomoc");
    await throughTexts(w, state);
    assert.doesNotMatch(body(w, n), /answers 404/);
  });
});

describe("a promote lane that refuses the texts", () => {
  async function refusedIos() {
    const t = await toReadyWithTexts();
    t.w.drag(t.n, "Approved");
    const { action } = await settle(t.w, t.state, ON);
    await record(t.w, t.state, {
      ...action,
      rc: 1,
      res: { platform: "ios", textsRefused: ["the pl whatsNew was changed in the store"] },
      env: ON,
    });
    return t;
  }

  it("holds that platform with the reason, counts no failure and goes on with the others", async () => {
    const { w, state, n } = await refusedIos();
    assert.equal(state.train.state, "releasing");
    assert.equal(state.train.stores.ios.attempts, 0);
    assert.match(lastComment(w, n), /iOS:\*\*\n\n- the pl whatsNew was changed in the store\./);
    const { action } = await settle(w, state, ON);
    assert.equal(action.platform, "macos");
  });

  it("reads the store again and shows the text typed there before a new drag counts", async () => {
    const { w, state, n } = await refusedIos();
    for (const p of ["macos", "android"]) {
      const { action } = await settle(w, state, ON);
      await record(w, state, { ...action, res: promoteResult[p], env: ON });
    }
    // Dragged before the issue shows the store's new text.
    w.drag(n, "Approved");
    const { action } = await settle(w, state, ON);
    assert.equal(action.op, "texts");
    await record(w, state, {
      ...action,
      res: storeRead("ios", { editable: true, whatsNew: { pl: "Ręcznie." } }),
      env: ON,
    });
    assert.match(body(w, n), /Ręcznie\./);
    assert.equal((await settle(w, state, ON)).action, null);
    assert.equal(w.status(n), "Releasing");
    assert.match(lastComment(w, n), /texts changed just before the drag/);
    await step(w, state, ON);
    w.drag(n, "Approved");
    const again = await settle(w, state, ON);
    assert.equal(again.action.platform, "ios");
    assert.equal(state.train.approvedTexts.ios.payload.locales.pl.whatsNew, "Ręcznie.");
  });

  it("a difference Google Play shows after the release is reported", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    for (const p of ["ios", "macos"]) {
      const { action } = await settle(w, state, ON);
      await record(w, state, { ...action, res: promoteResult[p], env: ON });
    }
    const { action } = await settle(w, state, ON);
    await record(w, state, {
      ...action,
      res: { ...promoteResult.android, textsMismatch: ["the en-US title differs"] },
      env: ON,
    });
    assert.ok(state.train.stores.android.promotedAt);
    assert.match(
      lastComment(w, n),
      /Android's release was committed, but.*\n\n- the en-US title differs/,
    );
  });
});

describe("what the train reads and says again", () => {
  const withGerman = storeRead("android", {
    listing: { ...listing.android, "de-DE": listing.android["en-US"] },
  });

  it("a problem fixed in the store clears by itself, before and after the approval", async () => {
    const { w, state, n } = await toReadyWithTexts({ reads: { android: withGerman } });
    assert.match(body(w, n), /the listing has de-DE/);
    assert.equal((await settle(w, state, ON)).action, null, "not read again at once");
    w.drag(n, "Approved");
    for (const p of ["ios", "macos"]) {
      const { action } = await settle(w, state, ON);
      assert.equal(action.platform, p);
      await record(w, state, { ...action, res: promoteResult[p], env: ON });
    }
    // Held: the store is read again, and the fix is found there.
    const { action } = await settle(w, state, ON);
    assert.equal(action.op, "texts");
    assert.equal(action.platform, "android");
    await record(w, state, { ...action, res: storeRead("android"), env: ON });
    assert.equal((await settle(w, state, ON)).action, null);
    assert.doesNotMatch(body(w, n), /de-DE/);
    assert.match(body(w, n), /Android wasn't submitted, and its texts have no problem now/);
    w.drag(n, "Approved");
    assert.equal((await settle(w, state, ON)).action.op, "promote");
  });

  it("a store that keeps failing holds up neither the other reads nor the draft", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    const ops = [];
    for (let i = 0; i < 12; i++) {
      const { action } = await settle(w, state, ON);
      if (action?.type === "draft-texts") break;
      ops.push(action.platform);
      const bad = action.platform === "ios";
      const res = bad ? null : storeRead(action.platform);
      await record(w, state, { ...action, rc: bad ? 1 : 0, res, env: ON });
      // Every read takes longer than the retry interval.
      w.now += HOUR;
    }
    assert.deepEqual(ops, ["ios", "ios", "ios", "android", "macos"]);
  });

  it("a ready platform with a problem is read again after a while", async () => {
    const { w, state, n } = await toReadyWithTexts({ reads: { android: withGerman } });
    w.now += HOUR;
    await throughTexts(w, state);
    assert.doesNotMatch(body(w, n), /de-DE/);
  });

  it("drafts again when the previous version's text turns out to be the same", async () => {
    const w = world();
    const state = bootState(w);
    await toBuilt(w, state);
    let failing = true;
    const drafts = [];
    for (let i = 0; i < 20; i++) {
      const { action } = await settle(w, state, ON);
      if (!action) {
        if (!failing) break;
        failing = false;
        w.now += HOUR;
      } else if (action.op === "texts") {
        const bad = failing && action.platform === "macos";
        const res = bad
          ? null
          : storeRead(action.platform, { previousWhatsNew: { "en-US": "New on macos." } });
        await record(w, state, { ...action, rc: bad ? 1 : 0, res, env: ON });
      } else {
        drafts.push(action);
        await draft(w, state, action, draftsFor(PLATFORMS, drafts.length > 1 ? " again" : ""));
      }
    }
    assert.equal(drafts.length, 2);
    assert.equal(drafts[1].input.previous.macos.en, "New on macos.");
    assert.deepEqual(drafts[1].input.cards, drafts[0].input.cards);
    assert.match(body(w, state.train.issue), /New on macos again\./);
    assert.doesNotMatch(body(w, state.train.issue), /can't be submitted yet/);
  });

  it("a text an abandoned train saved is not taken for a person's", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    assert.equal((await settle(w, state, ON)).action.platform, "ios");
    const next = normaliseTrainState(JSON.parse(JSON.stringify(state)));
    next.train = null;
    w.issues.get(n).state = "CLOSED";
    w.drag(40, "On Beta");
    w.commit({ subject: "fix: other", files: ["apps/mobile/src/q.ts"] });
    await toBuilt(w, next, { ios: 94 });
    const reads = {
      ios: storeRead("ios", {
        editable: true,
        whatsNew: { "en-US": "New on ios.", pl: "Ręcznie." },
      }),
    };
    await throughTexts(w, next, { reads, tag: " two" });
    const b = body(w, next.train.issue);
    assert.match(b, /iOS, English\*\* \(draft\)\n\n```text\nNew on ios two\./);
    // A person's text stays, with the draft it is used instead of.
    assert.match(b, /iOS, Polish\*\* \(typed by hand in the store\)\n\n```text\nRęcznie\./);
    assert.match(b, /used instead of this draft[^\n]*\n\n```text\nNowe na ios two\./);
  });

  it("a pass that can't promote records no text as saved", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    await settle(w, state, ON, { noRoot: true });
    assert.ok(state.train.approval);
    assert.deepEqual(state.savedTexts, normaliseTrainState({}).savedTexts);
    assert.equal(w.written.size, 0);
    assert.equal((await settle(w, state, ON)).action.op, "promote");
    assert.ok(state.savedTexts.ios.length > 0);
  });

  it("a person's own store text stays theirs after a refused save", async () => {
    const typed = storeRead("ios", { editable: true, whatsNew: { pl: "Ręcznie." } });
    const { w, state, n } = await toReadyWithTexts({ reads: { ios: typed } });
    w.drag(n, "Approved");
    const { action } = await settle(w, state, ON);
    await record(w, state, {
      ...action,
      rc: 1,
      res: { platform: "ios", textsRefused: ["x"] },
      env: ON,
    });
    for (let a; (a = (await settle(w, state, ON)).action);) {
      const res = a.op === "texts" ? typed : promoteResult[a.platform];
      await record(w, state, { ...a, res, env: ON });
    }
    assert.match(body(w, n), /iOS, Polish\*\* \(typed by hand in the store\)/);
  });

  it("a hold whose comment failed is announced by a later tick, once", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    const { action } = await settle(w, state, ON);
    w.commentThrows = new Set([n]);
    const res = { platform: "ios", textsRefused: ["the pl whatsNew was changed"] };
    const out = await record(w, state, { ...action, rc: 1, res, env: ON });
    assert.equal(out.recorded, true);
    assert.match(out.logs.join("\n"), /a later tick posts it/);
    const said = () => w.commentsOn(n).filter((c) => /Not submitted: iOS/.test(c.body)).length;
    assert.equal(said(), 0);
    w.commentThrows = null;
    await settle(w, state, ON);
    await settle(w, state, ON);
    assert.equal(said(), 1);
    assert.deepEqual(state.train.textNotices, []);
  });

  it("doesn't finish the train over a comment that isn't posted yet", async () => {
    const { w, state, n } = await toReadyWithTexts();
    w.drag(n, "Approved");
    await settle(w, state, ON);
    const at = new Date(w.now).toISOString();
    Object.assign(state.train.stores, {
      ios: { submittedAt: at, releasedAt: at },
      macos: { submittedAt: at, releasedAt: at },
      android: { promotedAt: at },
      web: { promotedAt: at, releasedAt: at },
    });
    state.train.textNotices = [{ key: "texts-mismatch:android", body: "a title differs" }];
    w.commentThrows = new Set([n]);
    const { logs } = await step(w, state, ON);
    assert.equal(state.train?.issue, n);
    assert.match(logs.join("\n"), /finishing once its comments/);
    w.commentThrows = null;
    await settle(w, state, ON);
    assert.ok(w.commentsOn(n).some((c) => /a title differs/.test(c.body)));
    assert.notEqual(state.train?.issue, n);
  });

  it("a support issue's body never reaches the drafting input, on the board or not", async () => {
    for (const fixes of [true, false]) {
      const w = world();
      w.addCard(50, "crash on open");
      Object.assign(w.issues.get(50), { body: "customer@example.com wrote", labels: ["support"] });
      if (!fixes) w.support.clear();
      const state = bootState(w);
      await toBuilt(w, state);
      const { input } = await throughTexts(w, state);
      assert.doesNotMatch(JSON.stringify(input), /wrote/);
      assert.equal(JSON.stringify(input).split('"title":"crash on open"').length - 1, 1);
    }
  });
});
