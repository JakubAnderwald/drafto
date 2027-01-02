// scripts/lib/store-texts.mjs (ADR-0132): the pure rules for the texts a
// release train ships to the stores.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LISTING_FILES,
  WHATS_NEW_LIMITS,
  collectEdits,
  draftInput,
  draftInputKey,
  effectiveWhatsNew,
  generalDraft,
  listingDiff,
  listingFromFiles,
  listingLinks,
  normaliseText,
  parseDraftOutput,
  parseStoreRead,
  parseWhatsNewCommand,
  payloadFile,
  platformPayload,
  platformProblems,
  renderTextsSection,
  textsHash,
  whatsNewProblem,
} from "../lib/store-texts.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoFiles = Object.fromEntries(
  Object.entries(LISTING_FILES).map(([app, byLang]) => [
    app,
    Object.fromEntries(
      Object.entries(byLang).map(([l, f]) => [
        l,
        JSON.parse(readFileSync(resolve(REPO, f), "utf8")),
      ]),
    ),
  ]),
);

const comment = (id, body, authorAssociation = "OWNER") => ({ id, body, authorAssociation });

// Texts with nothing wrong: the store holds the repo's listing and an older "What's New".
function goodTexts() {
  const listing = listingFromFiles(repoFiles);
  const store = {};
  const drafts = {};
  for (const p of ["ios", "android", "macos"]) {
    store[p] = {
      version: "1.0.0",
      editable: false,
      listing: structuredClone(listing[p]),
      whatsNew: {},
      previousVersion: "0.9.0",
      previousWhatsNew: Object.fromEntries(Object.keys(listing[p]).map((l) => [l, "Old."])),
    };
    drafts[p] = { en: `New on ${p}.`, pl: `Nowe na ${p}.` };
  }
  const texts = {
    cutSha: "a".repeat(40),
    listing,
    store,
    reads: {},
    drafts,
    draftKey: "k1",
    edits: {},
    links: {},
  };
  texts.links = Object.fromEntries(
    listingLinks(texts, ["ios", "android", "macos"]).map((u) => [u, 200]),
  );
  return texts;
}

describe("the repo's listing texts", () => {
  it("gives each store its own language codes and fields", () => {
    const l = listingFromFiles(repoFiles);
    assert.deepEqual(Object.keys(l.ios), ["en-US", "pl"]);
    assert.deepEqual(Object.keys(l.macos), ["en-US", "pl"]);
    assert.deepEqual(Object.keys(l.android), ["en-US", "pl-PL"]);
    assert.deepEqual(Object.keys(l.android["pl-PL"]), [
      "title",
      "shortDescription",
      "fullDescription",
    ]);
  });

  it("macOS has its own description and shares the name, subtitle and privacy link with iOS", () => {
    const l = listingFromFiles(repoFiles);
    for (const f of ["name", "subtitle", "privacyUrl"])
      assert.equal(l.macos["en-US"][f], l.ios["en-US"][f]);
    assert.notEqual(l.macos["en-US"].description, l.ios["en-US"].description);
    assert.match(l.macos.pl.description, /Skróty klawiszowe/);
  });

  it("the repo's texts have no problem of their own", () => {
    const t = goodTexts();
    for (const p of ["ios", "android", "macos"]) assert.deepEqual(platformProblems(t, p), []);
  });
});

describe("parseStoreRead", () => {
  it("keeps only known fields and well-formed languages", () => {
    const r = parseStoreRead("ios", {
      platform: "ios",
      texts: {
        version: "1.1.0",
        editable: true,
        listing: { "en-US": { name: " Drafto \r\n", demoPassword: "x" }, "../x": { name: "y" } },
        whatsNew: { "en-US": "Hi  \r\nthere " },
      },
    });
    assert.deepEqual(Object.keys(r.listing), ["en-US"]);
    assert.equal(r.listing["en-US"].name, "Drafto");
    assert.equal("demoPassword" in r.listing["en-US"], false);
    assert.equal(r.whatsNew["en-US"], "Hi\nthere");
  });
  it("keeps every kind of store language code, so one the repo lacks is reported", () => {
    const codes = ["zh-Hans", "zh-CN", "es-419", "fil", "pt-BR"];
    const r = parseStoreRead("ios", {
      platform: "ios",
      texts: { listing: Object.fromEntries(codes.map((c) => [c, {}])) },
    });
    assert.deepEqual(Object.keys(r.listing), codes);
    const t = goodTexts();
    t.store.ios.listing["zh-Hans"] = {};
    assert.match(platformProblems(t, "ios").join(), /has zh-Hans, and the repo has no/);
  });
  it("refuses another platform's result and one without texts", () => {
    assert.equal(parseStoreRead("ios", { platform: "macos", texts: {} }), null);
    assert.equal(parseStoreRead("ios", { platform: "ios" }), null);
    assert.equal(parseStoreRead("ios", null), null);
  });
});

describe("whatsNewProblem", () => {
  it("names a missing, too long and repeated text", () => {
    assert.equal(whatsNewProblem("ios", " \n"), "missing");
    assert.match(whatsNewProblem("android", "x".repeat(501)), /501 characters.*500/);
    assert.equal(whatsNewProblem("ios", "x".repeat(4000)), null);
    assert.match(whatsNewProblem("ios", "x".repeat(4001)), /4000/);
    assert.match(whatsNewProblem("ios", "Same. ", "Same."), /identical/);
    assert.equal(whatsNewProblem("ios", "New.", "Old."), null);
  });
});

describe("parseDraftOutput", () => {
  const good = { ios: { en: "• A", pl: "• B" } };
  const parse = (v, prev) =>
    parseDraftOutput(typeof v === "string" ? v : JSON.stringify(v), ["ios"], prev);
  it("accepts the JSON, bare or fenced", () => {
    assert.deepEqual(parse(good), { ok: true, drafts: good });
    assert.deepEqual(parse("```json\n" + JSON.stringify(good) + "\n```").drafts, good);
  });
  for (const [what, value, re] of [
    ["prose", "Here you go", /not one JSON object/],
    ["an array", [], /not one JSON object/],
    ["another platform", { ...good, web: { en: "a", pl: "b" } }, /unexpected platform: web/],
    ["a missing language", { ios: { en: "a" } }, /no ios pl text/],
    ["an empty text", { ios: { en: "", pl: "b" } }, /missing/],
    ["an issue number", { ios: { en: "Fixes #12", pl: "b" } }, /issue number/],
    ["a link", { ios: { en: "See https://x.y", pl: "b" } }, /a link/],
    ["an email", { ios: { en: "Ask a@b.co", pl: "b" } }, /email/],
    ["markup", { ios: { en: "<script>", pl: "b" } }, /markup/],
  ]) {
    it(`refuses ${what}`, () => {
      const r = parse(value);
      assert.equal(r.ok, false);
      assert.match(r.reason, re);
    });
  }
  it("refuses the previous version's text", () => {
    assert.match(parse(good, { ios: { en: "• A" } }).reason, /identical/);
  });
});

describe("generalDraft", () => {
  it("never repeats the previous version's text", () => {
    const first = generalDraft(["ios"]);
    const second = generalDraft(["ios"], first);
    for (const lang of ["en", "pl"]) {
      assert.ok(second.ios[lang]);
      assert.notEqual(second.ios[lang], first.ios[lang]);
    }
  });
});

describe("the operator's /whatsnew", () => {
  it("takes the text below the command", () => {
    assert.deepEqual(parseWhatsNewCommand(comment(7, "/whatsnew iOS PL\r\n\r\n• Raz\r\n• Dwa ")), {
      platform: "ios",
      lang: "pl",
      text: "• Raz\n• Dwa",
      commentId: 7,
    });
  });
  it("counts only the repo owner's own comments", () => {
    const body = "/whatsnew ios en\nHi";
    for (const a of ["MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE", null])
      assert.equal(parseWhatsNewCommand(comment(1, body, a)), null);
    assert.equal(
      parseWhatsNewCommand(comment(1, `${body}\n<!-- drafto-release-train:x -->`)),
      null,
    );
  });
  it("ignores other platforms, languages and a command that isn't first", () => {
    for (const body of [
      "/whatsnew web en\nHi",
      "/whatsnew ios de\nHi",
      "Try\n/whatsnew ios en\nHi",
    ])
      assert.equal(parseWhatsNewCommand(comment(1, body)), null);
  });
  it("the last comment wins, and an empty one goes back to the draft", () => {
    const list = [comment(1, "/whatsnew ios en\nOne"), comment(2, "/whatsnew ios en\nTwo")];
    assert.equal(collectEdits(list, {}, "k")["ios:en"].text, "Two");
    assert.deepEqual(collectEdits([...list, comment(3, "/whatsnew ios en")], {}, "k"), {});
  });
  it("an edit remembers the draft it was written against, until its text changes", () => {
    const list = [comment(1, "/whatsnew ios en\nOne")];
    const a = collectEdits(list, {}, "k1");
    assert.equal(collectEdits(list, a, "k2")["ios:en"].draftKey, "k1");
    const changed = [comment(1, "/whatsnew ios en\nOne more")];
    assert.equal(collectEdits(changed, a, "k2")["ios:en"].draftKey, "k2");
  });
});

describe("effectiveWhatsNew", () => {
  it("prefers the edit, then a hand-typed text, then the draft", () => {
    const t = goodTexts();
    assert.equal(effectiveWhatsNew(t, "ios", "pl").source, "draft");
    t.store.ios.editable = true;
    t.store.ios.whatsNew = { pl: "Ręcznie.", "en-US": "Old." };
    assert.deepEqual(effectiveWhatsNew(t, "ios", "pl"), { text: "Ręcznie.", source: "store" });
    // App Store Connect copied the previous version's text: nobody typed it.
    assert.equal(effectiveWhatsNew(t, "ios", "en").source, "draft");
    t.edits["ios:pl"] = { text: "Moje.", commentId: 1, draftKey: "k1" };
    assert.deepEqual(effectiveWhatsNew(t, "ios", "pl"), { text: "Moje.", source: "edit" });
  });
});

describe("platformProblems", () => {
  const only = (mutate, platform = "ios") => {
    const t = goodTexts();
    mutate(t);
    return platformProblems(t, platform);
  };
  it("a language the listing has and the repo doesn't", () => {
    assert.match(only((t) => (t.store.ios.listing.de = {})).join(), /has de, and the repo has no/);
  });
  it("a text identical to the previous version's, in one language", () => {
    const p = only((t) => (t.store.ios.previousWhatsNew.pl = "Nowe na ios."));
    assert.equal(p.length, 1);
    assert.match(p[0], /Polish "What's New" is identical/);
  });
  it("a missing listing text and one over the limit", () => {
    assert.match(
      only((t) => (t.listing.ios.pl.keywords = "")).join(),
      /Polish keywords is missing/,
    );
    assert.match(
      only((t) => (t.listing.android["en-US"].shortDescription = "x".repeat(81)), "android").join(),
      /81 characters.*80/,
    );
  });
  it("a link that isn't 200, only on the platforms that carry it", () => {
    const bad = (t) => (t.links["https://drafto.eu/pl/pomoc"] = 404);
    assert.match(only(bad).join(), /pomoc\) answers 404, not 200/);
    assert.deepEqual(only(bad, "android"), []);
    assert.match(
      only((t) => (t.links["https://drafto.eu/pl/pomoc"] = 0)).join(),
      /doesn't answer, not 200/,
    );
  });
  it("a store that wasn't read, except in a dry run", () => {
    const t = goodTexts();
    delete t.store.ios;
    assert.match(platformProblems(t, "ios").join(), /haven't been read yet/);
    t.reads.ios = { error: "exit 1" };
    assert.match(platformProblems(t, "ios").join(), /couldn't be read \(exit 1\)/);
    assert.deepEqual(platformProblems(t, "ios", { compare: false }), []);
  });
  it("a repo without texts at the cut", () => {
    assert.match(only((t) => (t.listing.ios = {})).join(), /no store texts/);
  });
  it("a listing in one language ships with that language alone", () => {
    const t = goodTexts();
    delete t.listing.macos.pl;
    delete t.store.macos.listing.pl;
    assert.deepEqual(platformProblems(t, "macos"), []);
    assert.deepEqual(Object.keys(platformPayload(t, "macos", "1").locales), ["en-US"]);
  });
});

describe("the approved file", () => {
  it("holds the texts and what the store showed, under its own hash", () => {
    const t = goodTexts();
    const payload = platformPayload(t, "android", null);
    assert.equal(payload.locales["pl-PL"].whatsNew, "Nowe na android.");
    assert.equal(payload.locales["pl-PL"].title, "Drafto");
    assert.equal(payload.seen["en-US"].title, "Drafto");
    const { json, sha256 } = payloadFile(payload);
    assert.equal(createHash("sha256").update(json).digest("hex"), sha256);
    assert.equal(payloadFile(structuredClone(payload)).sha256, sha256);
  });
  it("a later read that failed is a problem until one works", () => {
    const t = goodTexts();
    t.reads = { ios: { at: null, attempts: 1, error: "exit 1" } };
    assert.match(platformProblems(t, "ios").join(), /couldn't be read \(exit 1\)/);
    assert.deepEqual(platformProblems(t, "ios", { compare: false }), []);
    t.reads.ios.error = null;
    assert.deepEqual(platformProblems(t, "ios"), []);
  });
  it("very long texts leave out what the store holds, never what ships", () => {
    const t = goodTexts();
    const long = (c) => c.repeat(4000);
    for (const p of ["ios", "android", "macos"]) {
      const field = p === "android" ? "fullDescription" : "description";
      for (const [locale, fields] of Object.entries(t.listing[p])) {
        fields[field] = long("n");
        t.store[p].listing[locale] = { ...t.store[p].listing[locale], [field]: long("o") };
      }
      for (const lang of ["en", "pl"])
        t.edits[`${p}:${lang}`] = {
          text: `${p}${lang} ${"w".repeat(480)}`,
          commentId: 1,
          draftKey: "k1",
        };
    }
    const md = renderTextsSection(t, ["ios", "android", "macos"]).join("\n");
    assert.ok(md.length < 45_000, `${md.length}`);
    assert.equal(md.includes(long("o")), false);
    assert.equal(md.split(long("n")).length - 1, 6);
    assert.match(md, /Now: another text \(see the store\)/);
  });
  it("knows notes typed in a language the listing doesn't have yet", () => {
    const t = goodTexts();
    delete t.store.android.listing["pl-PL"];
    Object.assign(t.store.android, { editable: true, whatsNew: { "pl-PL": "Ręcznie." } });
    t.edits["android:pl"] = { text: "Moje.", commentId: 1, draftKey: "k1" };
    const payload = platformPayload(t, "android", null);
    assert.equal(payload.locales["pl-PL"].whatsNew, "Moje.");
    assert.deepEqual(payload.seen["pl-PL"], { whatsNew: "Ręcznie." });
    assert.deepEqual(platformProblems(t, "android"), []);
    t.store.android.whatsNew["de-DE"] = "Neu.";
    assert.match(platformProblems(t, "android").join(), /release draft has de-DE notes/);
  });
  it("the shown hash follows the texts and the store, not a link's state", () => {
    const t = goodTexts();
    const before = textsHash(t, ["ios"]);
    t.links["https://drafto.eu/pl"] = 500;
    assert.equal(textsHash(t, ["ios"]), before);
    t.store.ios.listing.pl.subtitle = "x";
    const seen = textsHash(t, ["ios"]);
    assert.notEqual(seen, before);
    t.edits["ios:en"] = { text: "Mine.", commentId: 1, draftKey: "k1" };
    assert.notEqual(textsHash(t, ["ios"]), seen);
  });
});

describe("the Release issue's section", () => {
  const show = (t, p, o) => renderTextsSection(t, p, o).join("\n");
  it("shows every text, how to edit, and only the listing texts that change", () => {
    const t = goodTexts();
    t.store.ios.listing.pl.subtitle = "";
    const s = show(t, ["ios", "android"]);
    assert.match(s, /\*\*iOS, Polish\*\* \(draft\)\n\n```text\nNowe na ios\.\n```/);
    assert.match(s, /`\/whatsnew ios pl`/);
    assert.match(s, /pl: subtitle<\/summary>\n\nNow: empty\./);
    assert.match(s, /\*\*Android:\*\* same as the store\./);
    assert.match(s, /Discard any saved listing draft/);
    assert.deepEqual(
      listingDiff(t, "ios").map((d) => [d.locale, d.field]),
      [["pl", "subtitle"]],
    );
  });
  it("shows and records a shared app text whose language the version page lacks", () => {
    const t = goodTexts();
    delete t.store.macos.listing.pl;
    t.store.macos.appListing = { pl: { name: "Drafto", subtitle: "Stary", privacyUrl: "" } };
    const d = listingDiff(t, "macos").find((x) => x.field === "subtitle");
    assert.equal(d.from, "Stary");
    assert.equal(platformPayload(t, "macos", "1").seen.pl.subtitle, "Stary");
    assert.deepEqual(platformProblems(t, "macos"), []);
  });
  it("a text can't close its own code block", () => {
    const t = goodTexts();
    t.edits["ios:en"] = { text: "a\n```\n# b", commentId: 1, draftKey: "k1" };
    assert.match(show(t, ["ios"]), /````text\na\n```\n# b\n````/);
  });
  it("keeps the edit after a re-cut and shows the new draft", () => {
    const t = goodTexts();
    t.edits["ios:en"] = { text: "Mine.", commentId: 1, draftKey: "k0" };
    const s = show(t, ["ios"]);
    assert.match(s, /\(your text\)\n\n```text\nMine\.\n```/);
    assert.match(s, /The new draft:\n\n```text\nNew on ios\./);
  });
  it("shows a hand-typed text before an edit replaces it", () => {
    const t = goodTexts();
    Object.assign(t.store.ios, { editable: true, whatsNew: { pl: "Ręcznie." } });
    t.edits["ios:pl"] = { text: "Moje.", commentId: 1, draftKey: "k1" };
    assert.match(
      show(t, ["ios"]),
      /replaces the text typed by hand in the store:\n\n```text\nRęcz/,
    );
  });
  it("after approval shows what was approved, whatever is edited later", () => {
    const t = goodTexts();
    const approved = { ios: platformPayload(t, "ios", "1") };
    t.edits["ios:en"] = { text: "Late.", commentId: 9, draftKey: "k1" };
    const s = show(t, ["ios", "macos"], {
      approved,
      held: { macos: { reasons: ["it broke"], refused: true } },
    });
    assert.match(s, /\*\*iOS, English\*\* \(approved\)\n\n```text\nNew on ios\./);
    assert.doesNotMatch(s, /Late\./);
    assert.match(s, /macOS is on hold and wasn't submitted:\*\*\n\n- it broke\./);
  });
  it("is empty before the first cut", () => {
    assert.deepEqual(renderTextsSection(null, ["ios"]), []);
    assert.deepEqual(renderTextsSection({ cutSha: null }, ["ios"]), []);
  });
});

describe("the drafting input", () => {
  const input = draftInput({
    platforms: ["ios", "macos"],
    cards: [{ title: "Card", body: "b".repeat(9000), platforms: ["ios"] }],
    supportFixes: [{ title: "Crash", platforms: ["macos"], body: "a customer's words" }],
    subjects: { ios: ["feat: x"], android: ["feat: only android"] },
  });
  it("names each item's platforms and carries only the train's", () => {
    assert.deepEqual(input.cards[0].platforms, ["ios"]);
    assert.deepEqual(input.commits, { ios: ["feat: x"], macos: [] });
    assert.deepEqual(input.limits, { ios: WHATS_NEW_LIMITS.ios, macos: WHATS_NEW_LIMITS.macos });
    assert.ok(input.cards[0].body.length < 6100);
  });
  it("gives a support fix's title and never its body", () => {
    assert.deepEqual(input.supportFixes, [{ title: "Crash", platforms: ["macos"] }]);
  });
  it("its key follows the content", () => {
    assert.equal(draftInputKey(input), draftInputKey(structuredClone(input)));
    assert.notEqual(draftInputKey(input), draftInputKey({ ...input, cards: [] }));
  });
});

it("normaliseText compares texts the way the stores return them", () => {
  assert.equal(normaliseText(" a \r\nb\t\n\n"), "a\nb");
  assert.equal(normaliseText(null), "");
});
