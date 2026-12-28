// The store texts a release train ships (ADR-0132): "What's New" for each store
// platform, and the listing texts kept in the repo. Everything here is pure:
// scripts/lib/release-train.mjs does the I/O and keeps the result in
// `train.texts`, and the Fastlane lanes do the store writes.
//
// The parts of `train.texts` used here (release-train-texts.mjs emptyTexts has
// them all):
//   store:   {ios|android|macos: what the read-only lane reported (parseStoreRead)}
//   reads:   {ios|android|macos: {error}}  why there is no such report
//   listing: {ios|android|macos: {<store locale>: {field: text}}}  the repo's, at the cut
//   drafts:  {ios|android|macos: {en, pl}}  the generated "What's New"
//   draftKey: hash of the drafting input
//   edits:   {"<platform>:<lang>": {text, commentId, draftKey}}  the operator's
//   links:   {url: HTTP status, or 0 when it didn't answer}

import { createHash } from "node:crypto";

export const STORE_PLATFORMS = Object.freeze(["ios", "android", "macos"]);
export const TEXT_LANGS = Object.freeze(["en", "pl"]);

// Each store's own name for a language.
export const STORE_LOCALES = Object.freeze({
  ios: Object.freeze({ en: "en-US", pl: "pl" }),
  macos: Object.freeze({ en: "en-US", pl: "pl" }),
  android: Object.freeze({ en: "en-US", pl: "pl-PL" }),
});

export const WHATS_NEW_LIMITS = Object.freeze({ ios: 4000, macos: 4000, android: 500 });

// Listing fields per store, with the store's length limit (null: a link).
const APPLE_FIELDS = Object.freeze({
  name: 30,
  subtitle: 30,
  description: 4000,
  keywords: 100,
  promotionalText: 170,
  supportUrl: null,
  marketingUrl: null,
  privacyUrl: null,
});
// The Apple fields iOS and macOS share, kept per app and not per version page.
const APP_LEVEL_FIELDS = Object.freeze(["name", "subtitle", "privacyUrl"]);
const PLAY_FIELDS = Object.freeze({ title: 30, shortDescription: 80, fullDescription: 4000 });
export const LISTING_FIELDS = Object.freeze({
  ios: APPLE_FIELDS,
  macos: APPLE_FIELDS,
  android: PLAY_FIELDS,
});

const PLATFORM_LABEL = Object.freeze({ ios: "iOS", android: "Android", macos: "macOS" });
const LANG_LABEL = Object.freeze({ en: "English", pl: "Polish" });
const FIELD_LABEL = Object.freeze({
  name: "name",
  subtitle: "subtitle",
  description: "description",
  keywords: "keywords",
  promotionalText: "promotional text",
  supportUrl: "support link",
  marketingUrl: "marketing link",
  privacyUrl: "privacy link",
  title: "title",
  shortDescription: "short description",
  fullDescription: "full description",
});

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The stores drop trailing blanks and send back "\n" line ends, so texts are
// compared, hashed and saved in this form. store_texts.rb normalise must give
// the same result.
export function normaliseText(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// JSON with sorted keys, so equal content always hashes the same.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObj(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// ── The repo's listing texts ────────────────────────────────────────────────

export const LISTING_FILES = Object.freeze({
  mobile: Object.freeze({
    en: "apps/mobile/store/metadata/en-US.json",
    pl: "apps/mobile/store/metadata/pl-PL.json",
  }),
  desktop: Object.freeze({
    en: "apps/desktop/store/metadata/en-US.json",
    pl: "apps/desktop/store/metadata/pl-PL.json",
  }),
});

// {ios, android, macos} → {<store locale>: {field: text}} from the parsed files
// ({mobile: {en, pl}, desktop: {en, pl}}). App Store Connect keeps one name,
// subtitle and privacy link per language for iOS and macOS together, so macOS
// takes those three from the mobile file.
export function listingFromFiles(files) {
  const out = { ios: {}, android: {}, macos: {} };
  for (const lang of TEXT_LANGS) {
    const mobile = files?.mobile?.[lang];
    const desktop = files?.desktop?.[lang];
    const appLevel = {
      name: normaliseText(mobile?.name),
      subtitle: normaliseText(mobile?.subtitle),
      privacyUrl: normaliseText(mobile?.privacyUrl),
    };
    const version = (src) => ({
      description: normaliseText(src?.description),
      keywords: normaliseText(src?.keywords),
      promotionalText: normaliseText(src?.promotionalText),
      supportUrl: normaliseText(src?.supportUrl),
      marketingUrl: normaliseText(src?.marketingUrl),
    });
    if (mobile) {
      out.ios[STORE_LOCALES.ios[lang]] = { ...appLevel, ...version(mobile) };
      out.android[STORE_LOCALES.android[lang]] = Object.fromEntries(
        Object.keys(PLAY_FIELDS).map((f) => [f, normaliseText(mobile.googlePlay?.[f])]),
      );
    }
    if (desktop) out.macos[STORE_LOCALES.macos[lang]] = { ...appLevel, ...version(desktop) };
  }
  return out;
}

// ── What the read-only lane reports ─────────────────────────────────────────

// The lane's DRAFTO_RESULT, reduced to the fields the train uses:
//   {version, editable, listing: {locale: {field: text}},
//    appListing: {locale: {name, subtitle, privacyUrl}}, whatsNew: {locale: text},
//    previousVersion, previousWhatsNew: {locale: text}}
// `appListing` (Apple only) also has languages the version page doesn't.
// null when it isn't a texts result for <platform>.
export function parseStoreRead(platform, result) {
  if (!isObj(result) || result.platform !== platform || !isObj(result.texts)) return null;
  const t = result.texts;
  const fields = Object.keys(LISTING_FIELDS[platform]);
  const byLocale = (v, pick) =>
    Object.fromEntries(
      Object.entries(isObj(v) ? v : {})
        // Also zh-Hans, es-419 and fil: a language dropped here would only
        // stop the promote lane, after the approval.
        .filter(([l]) => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(l))
        .map(([l, x]) => [l, pick(x)]),
    );
  return {
    version: typeof t.version === "string" ? t.version : null,
    editable: t.editable === true,
    listing: byLocale(t.listing, (x) =>
      Object.fromEntries(fields.map((f) => [f, normaliseText(x?.[f])])),
    ),
    appListing: byLocale(t.appListing, (x) =>
      Object.fromEntries(APP_LEVEL_FIELDS.map((f) => [f, normaliseText(x?.[f])])),
    ),
    whatsNew: byLocale(t.whatsNew, normaliseText),
    previousVersion: typeof t.previousVersion === "string" ? t.previousVersion : null,
    previousWhatsNew: byLocale(t.previousWhatsNew, normaliseText),
  };
}

// ── "What's New" ────────────────────────────────────────────────────────────

// Why <text> can't be a store's "What's New", or null. `previous` is the text
// the previous version has in this language.
export function whatsNewProblem(platform, text, previous = "") {
  const t = normaliseText(text);
  const limit = WHATS_NEW_LIMITS[platform];
  if (t === "") return "missing";
  if (t.length > limit) return `${t.length} characters, over the store's limit of ${limit}`;
  if (previous && t === normaliseText(previous)) return "identical to the previous version's";
  return null;
}

// Things a generated text must never carry into a public listing.
const DRAFT_FORBIDDEN = [
  [/#\d+/, "an issue number"],
  [/https?:\/\//i, "a link"],
  [/[^\s@]+@[^\s@]+\.[^\s@]+/, "an email address"],
  [/<[a-z!/]/i, "markup"],
];

// The drafting call's output → {ok: true, drafts} or {ok: false, reason}. It
// must be one JSON object, {<platform>: {en, pl}}, for exactly <platforms>, and
// no text may repeat <previous>, {<platform>: {en, pl}}. A ```json fence around
// it is accepted.
export function parseDraftOutput(raw, platforms, previous = {}) {
  const body = String(raw ?? "")
    .trim()
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1");
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: "the output is not one JSON object" };
  }
  if (!isObj(parsed)) return { ok: false, reason: "the output is not one JSON object" };
  const extra = Object.keys(parsed).filter((p) => !platforms.includes(p));
  if (extra.length) return { ok: false, reason: `unexpected platform: ${extra.join(", ")}` };
  const drafts = {};
  for (const p of platforms) {
    drafts[p] = {};
    for (const lang of TEXT_LANGS) {
      const value = parsed[p]?.[lang];
      if (typeof value !== "string") return { ok: false, reason: `no ${p} ${lang} text` };
      const text = normaliseText(value);
      const problem = whatsNewProblem(p, text, previous[p]?.[lang]);
      if (problem) return { ok: false, reason: `the ${p} ${lang} text is ${problem}` };
      const bad = DRAFT_FORBIDDEN.find(([re]) => re.test(text));
      if (bad) return { ok: false, reason: `the ${p} ${lang} text holds ${bad[1]}` };
      drafts[p][lang] = text;
    }
  }
  return { ok: true, drafts };
}

// What a release with nothing noticeable says, and what stands in when the
// drafting call keeps failing: the first text the previous version doesn't have.
const GENERAL = Object.freeze({
  en: ["Bug fixes and small improvements.", "Small improvements and bug fixes throughout the app."],
  pl: [
    "Poprawki błędów i drobne ulepszenia.",
    "Drobne ulepszenia i poprawki błędów w całej aplikacji.",
  ],
});

export function generalDraft(platforms, previous = {}) {
  return Object.fromEntries(
    platforms.map((p) => [
      p,
      Object.fromEntries(
        TEXT_LANGS.map((l) => [
          l,
          GENERAL[l].find((t) => !whatsNewProblem(p, t, previous[p]?.[l])),
        ]),
      ),
    ]),
  );
}

// The operator's edit: a comment by the repo OWNER whose first line is
// `/whatsnew <ios|android|macos> <en|pl>` and whose other lines are the text.
// The factory posts as the same account, so its own marked comments don't
// count. → {platform, lang, text, commentId} or null.
export function parseWhatsNewCommand(comment) {
  const body = String(comment?.body ?? "").replace(/\r\n?/g, "\n");
  if (body.includes("drafto-factory") || body.includes("drafto-release-train")) return null;
  if (String(comment?.authorAssociation ?? "") !== "OWNER") return null;
  const m = /^\s*\/whatsnew[ \t]+(ios|android|macos)[ \t]+(en|pl)[ \t]*(?:\n([\s\S]*))?$/i.exec(
    body,
  );
  if (!m) return null;
  return {
    platform: m[1].toLowerCase(),
    lang: m[2].toLowerCase(),
    text: normaliseText(m[3]),
    commentId: comment.id ?? null,
  };
}

export const editKey = (platform, lang) => `${platform}:${lang}`;

// The edits <comments> (oldest first) hold: the last comment for a text wins,
// and an empty one drops the edit. An edit already known with the same comment
// and text keeps the draftKey it was written against, so a re-cut can tell that
// the train changed since.
export function collectEdits(comments, known = {}, draftKey = null) {
  const out = {};
  for (const c of comments ?? []) {
    const cmd = parseWhatsNewCommand(c);
    if (!cmd) continue;
    const key = editKey(cmd.platform, cmd.lang);
    if (cmd.text === "") {
      delete out[key];
      continue;
    }
    const before = known[key];
    const same = before && before.commentId === cmd.commentId && before.text === cmd.text;
    out[key] = {
      text: cmd.text,
      commentId: cmd.commentId,
      draftKey: same ? before.draftKey : draftKey,
    };
  }
  return out;
}

// Text someone typed into the version being prepared: not what App Store
// Connect copied from the previous version, and not what a train saved there
// (`own`, the languages recordTextsRead recognised).
function typedByHand(store, locale) {
  if (!store?.editable || store.own?.includes(locale)) return "";
  const typed = store.whatsNew?.[locale] ?? "";
  return typed && typed !== (store.previousWhatsNew?.[locale] ?? "") ? typed : "";
}

// The "What's New" the train would ship: the operator's edit, else the text
// typed by hand in the store, else the draft. → {text, source}
export function effectiveWhatsNew(texts, platform, lang) {
  const edit = texts?.edits?.[editKey(platform, lang)];
  if (edit) return { text: edit.text, source: "edit" };
  const typed = typedByHand(texts?.store?.[platform], STORE_LOCALES[platform][lang]);
  if (typed) return { text: typed, source: "store" };
  const draft = texts?.drafts?.[platform]?.[lang];
  return draft ? { text: draft, source: "draft" } : { text: "", source: "none" };
}

// The languages <platform> ships: the repo's, plus any other the listing has
// (which the train can't fill, so it is a problem).
export function shippedLangs(texts, platform) {
  const inRepo = texts?.listing?.[platform] ?? {};
  return TEXT_LANGS.filter((l) => inRepo[STORE_LOCALES[platform][l]]);
}

// ── Listing differences and problems ────────────────────────────────────────

// [{locale, field, from, to}] where the repo differs from the store.
export function listingDiff(texts, platform) {
  const repo = texts?.listing?.[platform] ?? {};
  const store = texts?.store?.[platform];
  const out = [];
  for (const [locale, fields] of Object.entries(repo)) {
    for (const [field, to] of Object.entries(fields)) {
      const from = store?.listing?.[locale]?.[field] ?? store?.appListing?.[locale]?.[field] ?? "";
      if (from !== to) out.push({ locale, field, from, to });
    }
  }
  return out;
}

export function listingLinks(texts, platforms) {
  const urls = new Set();
  for (const p of platforms) {
    for (const fields of Object.values(texts?.listing?.[p] ?? {})) {
      for (const [field, value] of Object.entries(fields)) {
        if (LISTING_FIELDS[p][field] === null && value) urls.add(value);
      }
    }
  }
  return [...urls].sort();
}

// Everything that stops <platform> from being submitted, as short sentences
// without a final full stop. [] = ready. `compare: false` (a dry run, which
// reads no store) leaves the store out of it.
export function platformProblems(texts, platform, { compare = true } = {}) {
  const out = [];
  const store = texts?.store?.[platform];
  const listing = texts?.listing?.[platform] ?? {};
  // A failed read also counts when an older one worked: the store may have
  // changed since. The next read that works clears it.
  const error = texts?.reads?.[platform]?.error;
  if (compare && (!store || error)) {
    out.push(
      error
        ? `the store's current texts couldn't be read (${error}); the train tries again`
        : "the store's current texts haven't been read yet",
    );
  }
  if (!shippedLangs(texts, platform).length)
    out.push("the repo has no store texts for it at the cut");
  for (const lang of shippedLangs(texts, platform)) {
    const locale = STORE_LOCALES[platform][lang];
    const { text } = effectiveWhatsNew(texts, platform, lang);
    const problem = whatsNewProblem(platform, text, store?.previousWhatsNew?.[locale]);
    if (problem) out.push(`the ${LANG_LABEL[lang]} "What's New" is ${problem}`);
    for (const [field, limit] of Object.entries(LISTING_FIELDS[platform])) {
      const value = listing[locale]?.[field] ?? "";
      const what = `the ${LANG_LABEL[lang]} ${FIELD_LABEL[field]}`;
      if (value === "") out.push(`${what} is missing in the repo`);
      else if (limit !== null && value.length > limit) {
        out.push(`${what} is ${value.length} characters, over the store's limit of ${limit}`);
      } else if (limit === null) {
        const status = texts?.links?.[value];
        if (status === undefined) out.push(`${what} (${value}) hasn't been checked yet`);
        else if (status !== 200) {
          out.push(
            `${what} (${value}) ${status ? `answers ${status}` : "doesn't answer"}, not 200`,
          );
        }
      }
    }
  }
  for (const locale of Object.keys(store?.listing ?? {})) {
    if (!listing[locale]) out.push(`the listing has ${locale}, and the repo has no texts for it`);
  }
  for (const [locale, text] of Object.entries(store?.whatsNew ?? {})) {
    if (text && !listing[locale] && !store.listing[locale])
      out.push(`the release draft has ${locale} notes, and the repo has no texts for it`);
  }
  return out;
}

// ── What the approval records ───────────────────────────────────────────────

// The approved texts of one platform, exactly what its promote lane saves.
// `seen` is what the store held when the issue showed them: the lane refuses to
// replace anything else, so a text typed there later is never lost unseen.
export function platformPayload(texts, platform, version) {
  const locales = {};
  const store = texts?.store?.[platform];
  const seen = structuredClone(store?.appListing ?? {});
  for (const [locale, fields] of Object.entries(store?.listing ?? {})) {
    seen[locale] = { ...seen[locale], ...fields };
  }
  // A Play draft can hold notes in a language its listing doesn't have yet.
  for (const [locale, whatsNew] of Object.entries(store?.whatsNew ?? {})) {
    seen[locale] = { ...seen[locale], whatsNew };
  }
  for (const lang of shippedLangs(texts, platform)) {
    const locale = STORE_LOCALES[platform][lang];
    locales[locale] = {
      whatsNew: effectiveWhatsNew(texts, platform, lang).text,
      ...texts.listing[platform][locale],
    };
  }
  return { platform, version: version ?? null, locales, seen };
}

// {json, sha256}: the file a promote lane gets, named and checked by its hash.
export function payloadFile(payload) {
  const json = `${canonicalJson(payload)}\n`;
  return { json, sha256: sha256(json) };
}

// A hash of the texts the issue shows for <platforms>: a drag to Approved
// approves only texts the published body already carried.
export function textsHash(texts, platforms) {
  return sha256(canonicalJson(platforms.map((p) => platformPayload(texts, p)))).slice(0, 16);
}

// ── The Release issue's section ─────────────────────────────────────────────

// A fenced block that <text> can't close.
function fenced(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  return [`${fence}text`, text, fence];
}

const SOURCE_NOTE = Object.freeze({
  edit: "your text",
  store: "typed by hand in the store",
  draft: "draft",
  none: "missing",
});

const textTitle = (platform, lang, note) =>
  `**${PLATFORM_LABEL[platform]}, ${LANG_LABEL[lang]}**${note ? ` (${note})` : ""}`;

// What a still open platform would ship.
function proposalLines(texts, platform) {
  const lines = [];
  for (const lang of shippedLangs(texts, platform)) {
    const { text, source } = effectiveWhatsNew(texts, platform, lang);
    lines.push("", textTitle(platform, lang, SOURCE_NOTE[source]));
    if (text) lines.push("", ...fenced(text));
    const draft = texts.drafts?.[platform]?.[lang];
    const edit = texts.edits?.[editKey(platform, lang)];
    if (edit && edit.draftKey !== texts.draftKey && draft) {
      lines.push(
        "",
        "The train changed after you wrote this text, so check that it still fits. The new draft:",
        "",
        ...fenced(draft),
      );
    }
    if (source === "store" && draft) {
      lines.push(
        "",
        "It is used instead of this draft. To use the draft, send it with `/whatsnew`:",
        "",
        ...fenced(draft),
      );
    }
    const typed = typedByHand(texts.store?.[platform], STORE_LOCALES[platform][lang]);
    if (typed && typed !== text) {
      lines.push("", "This replaces the text typed by hand in the store:", "", ...fenced(typed));
    }
  }
  return lines;
}

// What an approved platform ships, whatever changed on the issue since.
function approvedLines(platform, payload) {
  return TEXT_LANGS.flatMap((lang) => {
    const text = payload.locales[STORE_LOCALES[platform][lang]]?.whatsNew;
    return text ? ["", textTitle(platform, lang, "approved"), "", ...fenced(text)] : [];
  });
}

// GitHub takes 65,536 characters in an issue body. A longer texts section leaves
// out what the store holds now; what the approval ships is always shown.
const SECTION_MAX = 45_000;

function listingLines(texts, platform, { withNow }) {
  const diff = listingDiff(texts, platform);
  if (!texts.store?.[platform]) return [];
  if (!diff.length) return ["", `**${PLATFORM_LABEL[platform]}:** same as the store.`];
  const lines = ["", `**${PLATFORM_LABEL[platform]}:** these texts change.`];
  for (const d of diff) {
    lines.push(
      "",
      `<details><summary>${d.locale}: ${FIELD_LABEL[d.field]}</summary>`,
      "",
      !d.from ? "Now: empty." : withNow ? "Now:" : "Now: another text (see the store).",
      ...(d.from && withNow ? ["", ...fenced(d.from)] : []),
      "",
      "After this release:",
      "",
      ...fenced(d.to),
      "",
      "</details>",
    );
  }
  return lines;
}

// The "What's New" and "Store listing" sections. `approved` is
// {platform: payload} and `held` {platform: {reasons, refused}} once the train is
// approved; a platform in neither is still open.
export function renderTextsSection(
  texts,
  platforms,
  { approved = {}, held = {}, compare = true } = {},
) {
  if (!texts?.cutSha || !platforms.length) return [];
  const open = platforms.filter((p) => !approved[p]);
  const lines = ["", "### What's New"];
  if (open.length) {
    lines.push(
      "",
      "Dragging this issue to **Approved** approves these texts too. To change one, comment here with a first line such as `/whatsnew ios pl` (`ios`, `android` or `macos`, then `en` or `pl`) and your text below it. The same line with nothing below it removes your text again. Wait until this section shows your text before you drag.",
    );
  }
  for (const p of platforms) {
    if (approved[p]) {
      lines.push(...approvedLines(p, approved[p]));
      continue;
    }
    // Only the lane knew a refusal's reasons, so they stay until the next
    // approval. The others are worked out again and go once they are fixed.
    const refused = held[p]?.refused ? held[p].reasons : [];
    const problems = [...new Set([...refused, ...platformProblems(texts, p, { compare })])];
    if (held[p] && !problems.length) {
      lines.push(
        "",
        `✅ **${PLATFORM_LABEL[p]} wasn't submitted, and its texts have no problem now.** Drag this issue to **Approved** to submit it.`,
      );
    }
    if (problems.length) {
      lines.push(
        "",
        `⚠️ **${PLATFORM_LABEL[p]} ${held[p] ? "is on hold and wasn't submitted" : "can't be submitted yet"}:**`,
        "",
        ...problems.map((x) => `- ${x}.`),
      );
    }
    lines.push(...proposalLines(texts, p));
  }
  if (!open.length) return lines;
  lines.push("", "### Store listing");
  if (!compare) lines.push("", "_A dry run doesn't read the stores, so nothing is compared here._");
  const listing = (withNow) => open.flatMap((p) => listingLines(texts, p, { withNow }));
  const full = listing(true);
  lines.push(...([...lines, ...full].join("\n").length > SECTION_MAX ? listing(false) : full));
  if (open.includes("android")) {
    lines.push(
      "",
      "Google Play sends every change that is ready in Play Console for review together with this release, and a listing draft saved there can't be shown here. Discard any saved listing draft before you approve.",
    );
  }
  return lines;
}

// Comments about held platforms and re-drafted texts.
export function heldTextsComment(train, platforms) {
  return [
    `⏸️ **Not submitted: ${platforms.map((p) => PLATFORM_LABEL[p]).join(", ")}.** The other platforms go on.`,
    ...platforms.flatMap((p) => [
      "",
      `**${PLATFORM_LABEL[p]}:**`,
      "",
      ...(train.textsHeld?.[p]?.reasons ?? []).map((r) => `- ${r}.`),
    ]),
    "",
    "Fix it (a `/whatsnew` comment changes a text; the store is read again every half hour or so), wait until the issue shows the result, then drag this issue to **Approved** again. drafto.eu waits until every store platform is out.",
  ].join("\n");
}

export function redraftedComment(changed) {
  return [
    '📝 **The re-cut changed the "What\'s New" drafts:**',
    "",
    ...changed.map(
      (c) =>
        `- ${PLATFORM_LABEL[c.platform]}, ${LANG_LABEL[c.lang]}: ${c.kept ? "your text stays; the new draft is shown below it" : "new draft"}.`,
    ),
  ].join("\n");
}

export function textsNotShownComment(column) {
  return `↩️ **The store texts changed just before the drag, so it doesn't count as their approval.** The issue is back in **${column}** and shows the current texts now. Check them, then drag it to **Approved** again.`;
}

export function textsMismatchComment(platform, problems) {
  return [
    `⚠️ **${PLATFORM_LABEL[platform]}'s release was committed, but its texts don't read back as approved:**`,
    "",
    ...problems.map((p) => `- ${p}.`),
    "",
    "Check the release and the listing in the store's console.",
  ].join("\n");
}

// ── The drafting call's input ───────────────────────────────────────────────

const clip = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// The JSON the drafting call reads. Support fixes give their title only: an
// issue body there can quote a customer. `cards`: [{title, body, platforms}],
// `supportFixes`: [{title, platforms}], `subjects`: {<platform>: [subjects]}.
export function draftInput({ platforms, cards = [], supportFixes = [], subjects = {} }) {
  return {
    platforms: [...platforms],
    limits: Object.fromEntries(platforms.map((p) => [p, WHATS_NEW_LIMITS[p]])),
    cards: cards.map((c) => ({
      title: clip(c.title, 200),
      body: clip(c.body, 6000),
      platforms: [...c.platforms],
    })),
    supportFixes: supportFixes.map((s) => ({
      title: clip(s.title, 200),
      platforms: [...s.platforms],
    })),
    commits: Object.fromEntries(
      platforms.map((p) => [p, (subjects[p] ?? []).slice(0, 100).map((x) => clip(x, 200))]),
    ),
  };
}

export function draftInputKey(input) {
  return sha256(canonicalJson(input)).slice(0, 16);
}
