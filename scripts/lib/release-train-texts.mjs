// The release train's store-text step (ADR-0132): between "the candidates are
// built" and the operator's approval it reads the stores, has "What's New"
// drafted, takes the operator's edits and checks the links; at the approval it
// records what each platform submits. scripts/lib/store-texts.mjs has the rules
// and the rendering, and release-train.mjs calls the functions below and does
// the board moves, comments and saves.
//
// Nothing here writes to a store or runs an LLM. Reading a store is a
// store-lane action, and drafting is a {type: "draft-texts"} action, both run
// by scripts/release-train.sh.

import path from "node:path";
import { extractIssueRefs } from "./github-sync.mjs";
import {
  isVersionBumpCommit,
  storePlatformsOf,
  trainPlatformTriggers,
} from "./release-train-decide.mjs";
import {
  LISTING_FILES,
  STORE_LOCALES,
  TEXT_LANGS,
  collectEdits,
  draftInput,
  draftInputKey,
  editKey,
  generalDraft,
  listingFromFiles,
  listingLinks,
  parseDraftOutput,
  parseStoreRead,
  payloadFile,
  platformPayload,
  effectiveWhatsNew,
  normaliseText,
  platformProblems,
  sha256,
  shippedLangs,
  textsHash,
} from "./store-texts.mjs";

const MIN = 60_000;
// Checks in a row a link that worked must fail before it counts as broken.
const LINK_MISSES = 3;
// The most steps in a row that links in doubt may hold the train. Links that
// fail in turns would otherwise never reach LINK_MISSES.
const LINK_DOUBT_STEPS = 6;
// How many saved texts per platform a train remembers as its own.
const SAVED_MAX = 20;
const APP_OF = Object.freeze({ ios: "mobile", android: "mobile", macos: "desktop" });

export function emptyTexts() {
  return {
    cutSha: null,
    listing: {},
    store: {},
    // platform → {at, attempts, error}: the read-only store lane's record.
    reads: {},
    draftInput: null,
    draftKey: null,
    // The key <drafts> were made from; a draft is due while it isn't draftKey.
    draftsKey: null,
    drafts: {},
    draftAttempts: 0,
    draftAt: null,
    draftError: null,
    edits: {},
    links: {},
    // url → checks in a row that failed on a link not known to be broken.
    linkMisses: {},
    // Steps in a row that ended with a link in doubt.
    linkDoubts: 0,
    linksAt: null,
    shownHash: null,
    // True when the issue was dragged to Approved before it showed these texts.
    unseenDrag: false,
  };
}

export const textsOn = (train, ctx) =>
  Boolean(ctx.knobs.texts) && storePlatformsOf(train.platforms).length > 0;

export const heldPlatforms = (train) =>
  storePlatformsOf(train.platforms).filter((p) => train.textsHeld?.[p]);

// The platforms whose texts still wait for an approval.
export const openPlatforms = (train) =>
  train.approval ? heldPlatforms(train) : storePlatformsOf(train.platforms);

export const draftsReady = (train) =>
  Boolean(train.texts?.draftKey) && train.texts.draftsKey === train.texts.draftKey;

export const currentTextsHash = (train) =>
  train.texts ? textsHash(train.texts, openPlatforms(train)) : null;

// After a re-cut the operator's edits and the last drafts stay; what was read
// or shown for the old cut doesn't count any more.
export function textsForRecut(texts) {
  if (!texts) return null;
  const { edits, drafts, draftsKey } = texts;
  return { ...emptyTexts(), edits, drafts, draftsKey };
}

// ── The drafting input ──────────────────────────────────────────────────────

// The apps each issue number in <numbers> reaches, from the commits that close
// it. A squash commit often doesn't name its card ("Refs #1", or nothing), so
// the merged PR of such a commit is asked: it names its card in its body and its
// branch.
async function appsByIssue(ctx, range, numbers) {
  const wanted = new Set(numbers);
  const out = new Map();
  if (!wanted.size) return out;
  const add = (refs, apps) => {
    for (const n of refs) {
      if (wanted.has(n)) out.set(n, new Set([...(out.get(n) ?? []), ...apps]));
    }
  };
  const unnamed = [];
  for (const c of range.commits) {
    const apps = ["mobile", "desktop"].filter(
      (a) => range.inRange[a]?.has(c.sha) && trainPlatformTriggers(c.files ?? [], a).length > 0,
    );
    if (!apps.length) continue;
    const refs = extractIssueRefs(String(c.body ?? ""));
    if (refs.some((n) => wanted.has(n))) add(refs, apps);
    else if (!isVersionBumpCommit(c)) unnamed.push({ sha: c.sha, apps });
  }
  for (const { sha, apps } of unnamed) {
    const pr = await ctx.deps.github.mergedPr(sha);
    if (!pr) continue;
    const branch = /^factory\/issue-(\d+)$/.exec(pr.headRef ?? "");
    add([...extractIssueRefs(pr.body ?? ""), ...(branch ? [Number(branch[1])] : [])], apps);
  }
  return out;
}

async function buildDraftInput(train, ctx, platforms, range) {
  // A support issue is a support fix below, whatever board column it is in.
  const numbers = (train.cards ?? []).filter((n) => !(train.supportIssues ?? []).includes(n));
  const reach = await appsByIssue(ctx, range, numbers);
  const cards = [];
  for (const n of numbers) {
    const apps = reach.get(n);
    const on = platforms.filter((p) => apps?.has(APP_OF[p]));
    if (!on.length) continue;
    const { title, body, labels } = await ctx.deps.github.issueText(n);
    // Its body can quote a customer.
    cards.push({ title, body: labels.includes("support") ? "" : body, platforms: on });
  }
  const supportFixes = (train.supportIssues ?? [])
    .map((n) => ({
      title: train.supportTitles?.[n] ?? "",
      platforms: platforms.filter((p) => (train.supportPlatforms?.[n] ?? []).includes(APP_OF[p])),
    }))
    .filter((s) => s.platforms.length);
  const subjects = {};
  for (const p of platforms) {
    subjects[p] = range.commits
      .filter(
        (c) =>
          range.inRange[APP_OF[p]]?.has(c.sha) &&
          !isVersionBumpCommit(c) &&
          trainPlatformTriggers(c.files ?? [], APP_OF[p]).length > 0,
      )
      .map((c) => String(c.body ?? "").split("\n")[0]);
  }
  return draftInput({ platforms, cards, supportFixes, subjects });
}

// The repo's listing texts at the cut. A file that is missing or broken leaves
// its platform without texts, which platformProblems reports.
async function readListing(ctx, sha) {
  const files = {};
  for (const [app, byLang] of Object.entries(LISTING_FILES)) {
    files[app] = {};
    for (const [lang, file] of Object.entries(byLang)) {
      try {
        files[app][lang] = JSON.parse(await ctx.deps.repo.showFile(sha, file));
      } catch (err) {
        ctx.log(`WARNING: could not read the store texts in ${file}: ${err.message}`);
      }
    }
  }
  return listingFromFiles(files);
}

// ── The step ────────────────────────────────────────────────────────────────

// The platform to read now. First those still owed a first read, so a store
// that keeps failing holds up neither the others nor the draft. Once there are
// drafts, also one whose reads kept failing, or with a problem the operator may
// have fixed in the store, when its last read is old.
function dueRead(train, ctx, platforms) {
  const { texts } = train;
  const attempts = (p) => texts.reads[p]?.attempts ?? 0;
  const first = platforms.find((p) => !texts.store[p] && attempts(p) < ctx.knobs.storeMaxAttempts);
  if (first || !draftsReady(train)) return first;
  return platforms.find((p) => {
    const age = ctx.nowMs() - (Date.parse(texts.reads[p]?.at ?? "") || 0);
    if (age < ctx.knobs.pollMin * MIN) return false;
    return !texts.store[p] || train.textsHeld?.[p] || platformProblems(texts, p).length > 0;
  });
}

const readsSettled = (train, ctx, platforms) =>
  platforms.every(
    (p) =>
      train.texts.store[p] || (train.texts.reads[p]?.attempts ?? 0) >= ctx.knobs.storeMaxAttempts,
  );

function previousTexts(texts, platforms) {
  const out = {};
  for (const p of platforms) {
    const held = texts.store[p]?.previousWhatsNew ?? {};
    out[p] = Object.fromEntries(TEXT_LANGS.map((l) => [l, held[STORE_LOCALES[p][l]] ?? ""]));
  }
  return out;
}

// Checks the listing's links. One slow answer must not hold a release, so a link
// not known to be broken becomes broken only after LINK_MISSES failures in a
// row, one per step. → true while such a link is in doubt.
async function refreshLinks(train, ctx, platforms) {
  const { texts } = train;
  const urls = listingLinks(texts, platforms);
  const misses = (texts.linkMisses ??= {});
  const settled = urls.every((u) => texts.links[u] === 200 && !misses[u]);
  const age = ctx.nowMs() - (Date.parse(texts.linksAt ?? "") || 0);
  if (settled && age < ctx.knobs.pollMin * MIN) return false;
  const checked = await Promise.all(urls.map(async (u) => [u, await ctx.deps.linkStatus(u)]));
  const links = {};
  const patient = (texts.linkDoubts ?? 0) + 1 < LINK_DOUBT_STEPS;
  for (const [u, status] of checked) {
    const was = texts.links[u];
    const broken = was !== undefined && was !== 200;
    if (status !== 200 && !broken && patient && (misses[u] ?? 0) + 1 < LINK_MISSES) {
      misses[u] = (misses[u] ?? 0) + 1;
      if (was !== undefined) links[u] = was;
      ctx.log(`${u} ${status ? `answers ${status}` : "doesn't answer"}; checking it again`);
      continue;
    }
    delete misses[u];
    links[u] = status;
  }
  texts.links = links;
  texts.linksAt = ctx.iso();
  const inDoubt = urls.some((u) => misses[u]);
  texts.linkDoubts = inDoubt ? (texts.linkDoubts ?? 0) + 1 : 0;
  return inDoubt;
}

// Drafts that repeat the previous version's text, which was read only after
// they were made, are drafted again.
function dropRepeatedDrafts(train, ctx, platforms, previous) {
  const { texts } = train;
  if (!draftsReady(train)) return;
  const repeats = platforms.some((p) =>
    TEXT_LANGS.some((l) => {
      const draft = normaliseText(texts.drafts[p]?.[l]);
      return draft !== "" && draft === normaliseText(previous[p][l]);
    }),
  );
  if (!repeats) return;
  texts.draftsKey = null;
  ctx.log("a What's New draft repeats the previous version's text; drafting again");
}

// Brings train.texts up to date for the platforms still waiting for approval.
// → {action, waiting}: an action for the runner, or null; `waiting` while a
// store read or the draft is outstanding. `readStore(platform)` returns the
// read lane's action (null in a pass without a build root) and `range()` the
// unreleased commits.
export async function prepareTexts(train, ctx, { readStore, range }) {
  const platforms = openPlatforms(train);
  const texts = (train.texts ??= emptyTexts());
  if (texts.cutSha !== train.cutSha) {
    texts.listing = await readListing(ctx, train.cutSha);
    texts.draftInput = await buildDraftInput(train, ctx, platforms, await range());
    texts.draftKey = draftInputKey(texts.draftInput);
    texts.cutSha = train.cutSha;
  }
  // A dry run reads no store, so its issue shows the texts without comparing.
  if (!ctx.dryRun) {
    const due = dueRead(train, ctx, platforms);
    const action = due ? readStore(due) : null;
    if (action) return { action, waiting: true };
    if (!readsSettled(train, ctx, platforms)) return { action: null, waiting: true };
    dropRepeatedDrafts(train, ctx, platforms, previousTexts(texts, platforms));
  }
  if (!draftsReady(train)) {
    const previous = previousTexts(texts, platforms);
    if (texts.draftAttempts >= ctx.knobs.storeMaxAttempts) {
      ctx.log(
        `drafting "What's New" failed ${texts.draftAttempts} time(s) (${texts.draftError}); using the general text`,
      );
      texts.drafts = { ...texts.drafts, ...generalDraft(platforms, previous) };
      texts.draftsKey = texts.draftKey;
      texts.draftInput = null;
    } else {
      const age = ctx.nowMs() - (Date.parse(texts.draftAt ?? "") || 0);
      if (texts.draftAttempts > 0 && age < ctx.knobs.pollMin * MIN)
        return { action: null, waiting: true };
      texts.draftInput ??= await buildDraftInput(train, ctx, platforms, await range());
      return {
        action: {
          type: "draft-texts",
          issue: train.issue,
          key: texts.draftKey,
          input: { ...texts.draftInput, previous },
        },
        waiting: true,
      };
    }
  }
  texts.edits = collectEdits(
    await ctx.deps.github.comments(train.issue),
    texts.edits,
    texts.draftKey,
  );
  return { action: null, waiting: await refreshLinks(train, ctx, platforms) };
}

// ── Recording what the runner did ───────────────────────────────────────────

// The read-only store lane's result. `saved` holds the hashes of the "What's
// New" texts trains saved on this platform (noteSavedTexts): a store text among
// them wasn't typed by a person.
export function recordTextsRead(train, ctx, { platform, rc, result, where, saved = [] }) {
  const { texts } = train;
  const read = rc === 0 ? parseStoreRead(platform, result) : null;
  const before = texts.reads[platform]?.attempts ?? 0;
  if (read) {
    read.own = Object.keys(read.whatsNew).filter((l) => saved.includes(sha256(read.whatsNew[l])));
    texts.store[platform] = read;
    texts.reads[platform] = { at: ctx.iso(), attempts: 0, error: null };
    ctx.log(`read the ${platform} store texts`);
    return;
  }
  const error = rc === 0 ? "no usable DRAFTO_RESULT line" : `exit ${rc}`;
  texts.reads[platform] = { at: ctx.iso(), attempts: before + 1, error };
  ctx.log(`reading the ${platform} store texts failed (${error}, attempt ${before + 1})${where}`);
}

// The drafting call's output. → {recorded, changed}: `changed` lists what a
// re-cut's new drafts did to texts the issue already showed.
export function recordDraftOutput(train, ctx, { key, rc, output }) {
  const texts = train?.texts;
  if (!texts || texts.draftKey !== key || draftsReady(train)) return { recorded: false };
  const platforms = texts.draftInput.platforms;
  const parsed =
    rc === 0
      ? parseDraftOutput(output, platforms, previousTexts(texts, platforms))
      : { ok: false, reason: `exit ${rc}` };
  texts.draftAt = ctx.iso();
  if (!parsed.ok) {
    texts.draftAttempts += 1;
    texts.draftError = parsed.reason;
    ctx.log(`drafting "What's New" failed (attempt ${texts.draftAttempts}): ${parsed.reason}`);
    return { recorded: true, changed: [] };
  }
  const changed = [];
  for (const p of texts.draftsKey ? platforms : []) {
    for (const lang of TEXT_LANGS) {
      const was = texts.drafts[p]?.[lang];
      if (!was || was === parsed.drafts[p][lang]) continue;
      changed.push({ platform: p, lang, kept: Boolean(texts.edits[editKey(p, lang)]) });
    }
  }
  Object.assign(texts, {
    drafts: { ...texts.drafts, ...parsed.drafts },
    draftsKey: key,
    draftInput: null,
    draftAttempts: 0,
    draftError: null,
  });
  ctx.log(`drafted "What's New" for ${platforms.join(", ")}`);
  return { recorded: true, changed };
}

// ── Approval ────────────────────────────────────────────────────────────────

// Records the texts of each open platform as approved, or holds the platform
// back with the reasons. → {approved: [...], held: [...]}
export function approveTexts(train, ctx) {
  const out = { approved: [], held: [] };
  const platforms = openPlatforms(train);
  for (const p of platforms) {
    const reasons = platformProblems(train.texts, p, { compare: !ctx.dryRun });
    if (reasons.length) {
      train.textsHeld[p] = { reasons };
      delete train.approvedTexts[p];
      // Read the store again at once: the fix may already be there.
      if (train.texts.reads[p]) train.texts.reads[p].at = null;
      out.held.push(p);
      continue;
    }
    const payload = platformPayload(train.texts, p, train.versions?.[APP_OF[p]]);
    train.approvedTexts[p] = {
      sha256: payloadFile(payload).sha256,
      payload,
      // The languages whose "What's New" a person typed in the store.
      typed: shippedLangs(train.texts, p)
        .filter((l) => effectiveWhatsNew(train.texts, p, l).source === "store")
        .map((l) => STORE_LOCALES[p][l]),
    };
    delete train.textsHeld[p];
    out.approved.push(p);
  }
  return out;
}

// A promote lane refused the approved texts, so nothing was submitted: the
// platform waits for a new approval, on what the store holds now.
export function holdRefused(train, platform, reasons) {
  train.textsHeld[platform] = {
    reasons: reasons.map((r) => String(r).slice(0, 300)),
    refused: true,
  };
  delete train.approvedTexts[platform];
  delete train.texts.store[platform];
  delete train.texts.reads[platform];
}

// Remembers the "What's New" texts a promote lane is about to save, in <state>
// and not in the train: a version whose train was abandoned still holds them,
// and the next train must not take them for a person's.
export function noteSavedTexts(state, train, platform) {
  const { payload, typed = [] } = train.approvedTexts[platform];
  const hashes = Object.entries(payload.locales)
    .filter(([locale]) => !typed.includes(locale))
    .map(([, fields]) => sha256(normaliseText(fields.whatsNew)));
  const before = (state.savedTexts[platform] ?? []).filter((h) => !hashes.includes(h));
  state.savedTexts[platform] = [...before, ...hashes].slice(-SAVED_MAX);
}

// The approved file for <platform>'s promote lane, written where the runner
// tells the lane to look (DRAFTO_STORE_TEXTS_DIR). → its sha256
export function writeApproved(train, ctx, platform) {
  const { sha256, payload } = train.approvedTexts[platform];
  const file = payloadFile(payload);
  if (file.sha256 !== sha256) throw new Error(`the approved ${platform} texts changed on disk`);
  ctx.deps.writeFile(path.join(ctx.logDir, `store-texts-${sha256}.json`), file.json);
  return sha256;
}
