#!/usr/bin/env node
// Follow-up issues (ADR-0114): any factory stage can propose a new factory
// issue, and the factory files it. A session never runs `gh issue create`
// itself. It ends its output with a block:
//
//   BEGIN DRAFTO FOLLOWUP
//   [{"title": "...", "body": "### What\n...", "why": "asked:<commentId>" | "out-of-scope"}]
//   END DRAFTO FOLLOWUP
//
// and bash hands that output to `file` below. Each proposal must pass the same
// checks a /split sub-card does (factory-split.mjs: the issue form's six
// headings in order, no marker, no HTML comment), the spec gate a Ready card
// meets (specMissingSection), and the verification lanes' secret scan
// (scanLaneText). A proposal that passes is filed with a hidden marker keyed
// on its source card and title, put on the board (where the board's
// "Item added to project" workflow leaves it in Backlog, which the factory
// ignores), labelled factory-followup, and announced on the source card in a
// marked comment that never reads as operator feedback.
//
// Dedup: before filing, the last day's issues (at least the 100 newest) and a
// search are checked for the marker, so a retried or repeated run never files
// the same follow-up twice, and one the operator closed is never filed again.
// A source card gets at most FOLLOWUP_DAILY_CAP follow-ups a day.
//
// CLI (called from scripts/factory-agent.sh):
//   file --issue <n> --stage <stage> --output <file> [--dry-run 0|1]
//        [--pending-dir <dir>]
//                    Files the follow-ups in <file> (a session's whole output
//                    or just its block). Prints a JSON summary. When GitHub
//                    can't be read, the block is saved under <pending-dir>
//                    for retry-pending, so a gh hiccup doesn't lose it.
//   reject --issue <n> --stage <stage> --reason <code> [--dry-run 0|1]
//        [--pending-dir <dir>]
//                    Notes on <n> that a proposal was dropped before it reached
//                    `file`, for one of REJECT_REASONS (the device lane's own
//                    secret scan), in the lane's fixed words.
//   retry-pending --pending-dir <dir> [--dry-run 0|1]
//                    Files what `file` saved and posts the notes a gh failure
//                    left unposted, dropping entries over a day old.
//   extract --in <file> --out <file>
//                    Writes only the last follow-up block (sentinels included)
//                    to <out> when <in> has one; prints 1 or 0.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { parseSpec } from "./factory-bundle.mjs";
import {
  checkIssueTitle,
  checkSpecBody,
  defangMentions,
  lastSentinelBlock,
  oneLine,
  parseBlockJson,
} from "./factory-split.mjs";
import { ghTimeoutMs } from "./gh-timeout.mjs";
import { isMainModule } from "./is-main.mjs";
import { specMissingSection } from "./issue-gates.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { readSecretValue, scanLaneText } from "./verify-report.mjs";

export const FOLLOWUP_BEGIN = "BEGIN DRAFTO FOLLOWUP";
export const FOLLOWUP_END = "END DRAFTO FOLLOWUP";
export const FOLLOWUP_PREFIX = "drafto-factory-followup:";
export const FOLLOWUP_NOTE_PREFIX = "drafto-factory-followup-note:";
export const FOLLOWUP_LABEL = "factory-followup";
export const FOLLOWUP_MAX = 2;
export const FOLLOWUP_MAX_UNTRUSTED = 1;
export const FOLLOWUP_DAILY_CAP = 4;
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RECENT_PER_PAGE = 100;
// Pages of recent issues read to cover the last day; a day busier than this
// counts as a reached cap (fail closed).
const RECENT_MAX_PAGES = 10;
const DEFAULT_REPO = "JakubAnderwald/drafto";

// Each stage that may propose a follow-up, with the words the source-card
// note uses for it. The untrusted ones read page or app content a stranger
// can shape, and never see operator comments: they get one proposal a run,
// and only an out-of-scope one.
export const STAGES = Object.freeze({
  plan: { label: "planning", untrusted: false },
  replan: { label: "replanning", untrusted: false },
  intest: { label: "In Test scenario", untrusted: false },
  testing: { label: "Testing scenario", untrusted: false },
  review: { label: "code review", untrusted: false },
  implement: { label: "implement", untrusted: false },
  revise: { label: "revision", untrusted: false },
  watch: { label: "watch (CI and review fixes)", untrusted: false },
  "browser-intest": { label: "In Test browser run", untrusted: true },
  "browser-verify": { label: "verification browser run", untrusted: true },
  "plan-probe": { label: "plan probe browser run", untrusted: true },
  verify: { label: "verification shell lane", untrusted: true },
  device: { label: "device lane", untrusted: true },
});

function stageInfo(stage) {
  if (!Object.hasOwn(STAGES, stage)) throw new Error(`unknown stage "${stage}"`);
  return STAGES[stage];
}

/** The last follow-up block in <text>, without its sentinels, or null. */
export function extractFollowupBlock(text) {
  return lastSentinelBlock(text, FOLLOWUP_BEGIN, FOLLOWUP_END);
}

/** <text> without any follow-up block, for a report that shows a session's output. */
export function stripFollowupBlocks(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = [];
  let inside = false;
  for (const line of lines) {
    const t = line.trim();
    if (!inside && t === FOLLOWUP_BEGIN) {
      inside = true;
      continue;
    }
    if (inside) {
      if (t === FOLLOWUP_END) inside = false;
      continue;
    }
    out.push(line);
  }
  // An unclosed block is dropped too: nothing after BEGIN is report text.
  return out.join("\n");
}

function normaliseTitle(title) {
  return String(title ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** The 12-hex key a follow-up's marker carries: its title, normalised. */
export function followupKey(title) {
  return createHash("sha256").update(normaliseTitle(title)).digest("hex").slice(0, 12);
}

export function followupMarker(source, key) {
  return `<!-- ${FOLLOWUP_PREFIX}${source}:${key} -->`;
}

/**
 * Pure: a session's output → the follow-ups it proposes.
 * {ok: true, none: true} when it has no block; {ok: false, reason} when the
 * block can't be read at all; otherwise {ok: true, issues, rejected}, where a
 * proposal that fails a check is listed in `rejected` with its reason and the
 * others still go ahead.
 */
export function parseFollowupOutput(text, { untrusted = false, secrets = {} } = {}) {
  const block = extractFollowupBlock(text);
  if (block === null) return { ok: true, none: true, issues: [], rejected: [] };
  let data;
  try {
    data = parseBlockJson(block);
  } catch {
    return { ok: false, reason: "the follow-up block is not valid JSON" };
  }
  if (data && !Array.isArray(data) && typeof data === "object") data = [data];
  if (!Array.isArray(data)) return { ok: false, reason: "the follow-up block is not a JSON array" };
  const max = untrusted ? FOLLOWUP_MAX_UNTRUSTED : FOLLOWUP_MAX;
  if (data.length === 0) return { ok: true, none: true, issues: [], rejected: [] };
  const issues = [];
  const rejected = [];
  const seen = new Set();
  data.forEach((entry, i) => {
    const label = `follow-up ${i + 1}`;
    const rawTitle = entry && typeof entry.title === "string" ? entry.title.trim() : "";
    const rawBody = entry && typeof entry.body === "string" ? entry.body : "";
    // The secret scan runs on the text exactly as the session wrote it, before
    // any defanging could break a literal match. A rejected proposal is named
    // in a public note: by its title only when that title scanned clean.
    const titleHits = scanLaneText(rawTitle, secrets);
    const shown = titleHits.length ? "" : oneLine(rawTitle);
    const reject = (reason) => rejected.push({ label, title: shown, reason });
    if (i >= max) return reject(`a run may propose at most ${max}`);
    if (!entry || typeof entry !== "object") return reject(`${label} is not an object`);
    const hits = [...new Set([...titleHits, ...scanLaneText(rawBody, secrets)])];
    if (hits.length) return reject(`${label} matched the secret scan (${hits.join(", ")})`);
    const titleProblem = checkIssueTitle(rawTitle, label);
    if (titleProblem) return reject(titleProblem);
    const key = followupKey(rawTitle);
    if (seen.has(key)) return reject("another proposal in this run has the same title");
    seen.add(key);
    const why = entry.why === undefined ? "out-of-scope" : entry.why;
    if (typeof why !== "string" || !/^(out-of-scope|asked:\d{1,20})$/.test(why)) {
      return reject(`${label}'s "why" must be "out-of-scope" or "asked:<comment id>"`);
    }
    if (untrusted && why !== "out-of-scope") {
      return reject("this stage sees no operator comments, so its proposals are out-of-scope only");
    }
    const bodyProblem = checkSpecBody(entry.body, label);
    if (bodyProblem) return reject(bodyProblem);
    const body = defangMentions(entry.body.replace(/\r\n/g, "\n").trim());
    const spec = parseSpec(body);
    const missing = specMissingSection(spec, "");
    if (missing) return reject(`${label} fails the spec gate (missing: ${missing})`);
    issues.push({ title: defangMentions(rawTitle), body, why, key, spec });
  });
  return { ok: true, issues, rejected };
}

/**
 * Pure: a follow-up as bash files it. "Filed from" is a heading of its own,
 * so parseSpec still reads Out of scope as the session wrote it; the hidden
 * marker lets findIssueByMarker recognise the issue later.
 */
export function composeFollowupBody(proposal, { source, stage, repo = DEFAULT_REPO }) {
  const { label } = stageInfo(stage);
  let origin = `Filed by the factory's ${label} stage on #${source}`;
  if (proposal.why.startsWith("asked:")) {
    const id = proposal.why.slice("asked:".length);
    origin += `, as [asked there](https://github.com/${repo}/issues/${source}#issuecomment-${id})`;
  } else {
    origin += ": work it found outside that card's scope";
  }
  return [
    proposal.body.trim(),
    "",
    "### Filed from",
    "",
    `${origin}. It waits in **Backlog**, which the factory ignores: drag it to **Ready** when the factory should plan it.`,
    "",
    followupMarker(source, proposal.key),
  ].join("\n");
}

function ownerIssuesWith(issues, test) {
  return (Array.isArray(issues) ? issues : []).filter(
    (it) =>
      it &&
      !it.pull_request &&
      it.author_association === "OWNER" &&
      Number.isInteger(it.number) &&
      typeof it.body === "string" &&
      it.body.split(/\r?\n/).some((l) => test(l.trim())),
  );
}

/**
 * The lowest-numbered OWNER issue (not a pull request) that carries <marker>
 * on a line of its own, open or closed, or null. The repo is public, so an
 * issue anyone else opened with the marker doesn't count. A closed one does:
 * the operator closed that follow-up, and it isn't filed again.
 */
export function findIssueByMarker(issues, marker, { includeClosed = true } = {}) {
  const hits = ownerIssuesWith(issues, (l) => l === marker)
    .filter((it) => includeClosed || it.state !== "closed")
    .map((it) => it.number)
    .sort((a, b) => a - b);
  return hits.length ? hits[0] : null;
}

/** How many follow-ups of <source> were filed in the day before <nowMs>. */
export function countRecentFollowups(issues, source, nowMs) {
  const prefix = `<!-- ${FOLLOWUP_PREFIX}${source}:`;
  return ownerIssuesWith(issues, (l) => l.startsWith(prefix)).filter((it) => {
    const t = Date.parse(it.created_at ?? "");
    return Number.isFinite(t) && nowMs - t < PENDING_MAX_AGE_MS;
  }).length;
}

// Why a proposal was dropped before the filer saw it, in fixed words: the
// lane's text never reaches the note.
export const REJECT_REASONS = Object.freeze({
  "secret-scan":
    "the proposal matched the device lane's secret scan, so the lane dropped it before filing",
});

/** Pure: the note on the source card, or null when there is nothing new to say. */
export function composeNote({ stage, filed = [], skipped = [], rejected = [], reason = null }) {
  if (!filed.length && !rejected.length && !reason && !skipped.some((s) => s.cap)) return null;
  const { label } = stageInfo(stage);
  const lines = [];
  if (filed.length) {
    lines.push(
      `🏭 **Filed ${filed.length === 1 ? "a follow-up issue" : `${filed.length} follow-up issues`}** from this card's ${label} stage.`,
      "",
    );
    for (const f of filed)
      lines.push(
        `- #${f.number}: ${oneLine(f.title)}${f.board ? "" : " (not on the board yet: add it by hand)"}`,
      );
    lines.push(
      "",
      "Each one waits in **Backlog**, which the factory ignores. Drag it to **Ready** when the factory should plan it, or close it.",
    );
  } else {
    lines.push(`🏭 **Follow-up issue not filed** (${label} stage).`);
  }
  const notFiled = [
    ...(reason ? [{ title: "", reason }] : []),
    ...rejected,
    ...skipped.filter((s) => s.cap),
  ];
  if (notFiled.length) {
    lines.push("", "Not filed:", "");
    for (const r of notFiled) {
      const reason = String(r.reason ?? "");
      const labelled = r.label && !reason.startsWith(r.label);
      const name = r.title ? `"${oneLine(r.title)}": ` : labelled ? `${r.label}: ` : "";
      lines.push(`- ${name}${oneLine(r.reason)}`);
    }
    lines.push(
      "",
      "To get one filed anyway, file it by hand from the session's proposal in the factory log.",
    );
  }
  // The marker carries a hash of the note, so a run that repeats a rejected
  // proposal finds its note already on the card and doesn't post it again.
  const text = lines.join("\n");
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `${text}\n\n<!-- ${FOLLOWUP_NOTE_PREFIX}${hash} -->`;
}

/** The marker line a composed note ends with. */
export function noteMarkerOf(note) {
  return String(note).trim().split("\n").at(-1);
}

const execFileP = promisify(execFile);

async function defaultGh(args) {
  const { stdout } = await execFileP("gh", args, {
    timeout: ghTimeoutMs(),
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function defaultEnsureItem(issueNumber, repo) {
  const { resolveProjectId, ensureItemForIssue } = await import("./factory-project.mjs");
  const projectId = await resolveProjectId({});
  return ensureItemForIssue(projectId, issueNumber, { repo });
}

class LookupError extends Error {}

// The source card's comments as {id, author_association, body}, or null when
// they can't be read. One JSON line per comment, so --paginate needs no slurp.
async function readCardComments(gh, repo, issue) {
  try {
    const out = await gh([
      "api",
      "--paginate",
      `repos/${repo}/issues/${issue}/comments?per_page=100`,
      "--jq",
      ".[] | {id, author_association, body} | @json",
    ]);
    return String(out)
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return null;
  }
}

// The repo's issues created in the day before <nowMs> (and at least the 100
// newest), newest first. {issues, complete}: complete is false when the day
// had more than RECENT_MAX_PAGES pages. Throws LookupError on failure.
async function readRecentIssues(gh, repo, nowMs) {
  const issues = [];
  for (let page = 1; page <= RECENT_MAX_PAGES; page++) {
    let batch;
    try {
      batch = JSON.parse(
        await gh([
          "api",
          `repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=${RECENT_PER_PAGE}&page=${page}`,
        ]),
      );
    } catch (err) {
      throw new LookupError(`couldn't read recent issues: ${oneLine(err.message)}`);
    }
    if (!Array.isArray(batch)) throw new LookupError("couldn't read recent issues: not a list");
    issues.push(...batch);
    const oldest = Date.parse(batch.at(-1)?.created_at ?? "");
    if (batch.length < RECENT_PER_PAGE || !Number.isFinite(oldest)) {
      return { issues, complete: true };
    }
    if (nowMs - oldest >= PENDING_MAX_AGE_MS) return { issues, complete: true };
  }
  return { issues, complete: false };
}

/**
 * Post <note> on <issue> unless an OWNER comment already carries its marker.
 * Returns "already", true when posted, or false when gh failed (the caller
 * keeps the note for retry-pending). <comments> is the card's comments when
 * already read, else they are read here.
 */
export async function postNote({ gh, repo, issue, note, comments, fs = nodeFs }) {
  const seen = comments === undefined ? await readCardComments(gh, repo, issue) : comments;
  const marker = noteMarkerOf(note);
  if (
    (seen ?? []).some(
      (c) => c?.author_association === "OWNER" && String(c.body ?? "").includes(marker),
    )
  ) {
    return "already";
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-followup-note-"));
  const noteFile = path.join(dir, "note.md");
  try {
    fs.writeFileSync(noteFile, note, { mode: 0o600 });
    await gh(["issue", "comment", String(issue), "--repo", repo, "--body-file", noteFile]);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Is <id> an operator's own comment on the card (OWNER, no factory marker)? */
export function isOperatorComment(comments, id) {
  return (Array.isArray(comments) ? comments : []).some(
    (c) =>
      String(c?.id) === String(id) &&
      c.author_association === "OWNER" &&
      typeof c.body === "string" &&
      !c.body.includes("<!-- drafto-factory"),
  );
}

// Issues whose body the search index matches for <marker>'s key. It catches a
// follow-up older than the recent-issues window; a just-filed one may not be
// indexed yet, which the recent list covers. Throws LookupError on failure.
async function searchMarker(gh, repo, source, key) {
  try {
    const out = await gh([
      "api",
      "-X",
      "GET",
      "search/issues",
      "-f",
      `q=repo:${repo} is:issue in:body "${FOLLOWUP_PREFIX}${source}:${key}"`,
      "-f",
      "per_page=20",
    ]);
    const items = JSON.parse(out)?.items;
    return Array.isArray(items) ? items : [];
  } catch (err) {
    throw new LookupError(`couldn't search for an earlier follow-up: ${oneLine(err.message)}`);
  }
}

/**
 * File the follow-ups a session proposed. Never throws for a proposal it
 * can't file: it says why in the note. Throws LookupError when GitHub can't
 * be read before anything was filed (the caller saves the block for a retry).
 */
export async function fileFollowups(
  { issue, stage, text, dryRun = false, repo = DEFAULT_REPO, secrets = {} },
  deps = {},
) {
  const { untrusted } = stageInfo(stage);
  const gh = deps.gh ?? defaultGh;
  const ensureItem = deps.ensureItem ?? defaultEnsureItem;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const fs = deps.fs ?? nodeFs;
  const unreadable = Object.entries(secrets)
    .filter(([, v]) => v === null)
    .map(([k]) => k);
  const parsed = unreadable.length
    ? extractFollowupBlock(text) === null
      ? { ok: true, none: true }
      : {
          ok: false,
          reason: `a secret file couldn't be read (${unreadable.join(", ")}), so the proposal can't be scanned`,
        }
    : parseFollowupOutput(text, { untrusted, secrets });
  const result = { issue, stage, filed: [], skipped: [], rejected: [], dryRun };
  if (parsed.ok && parsed.none) return { ...result, none: true };
  if (!parsed.ok) {
    result.reason = parsed.reason;
  } else {
    result.rejected = parsed.rejected;
  }
  const proposals = parsed.ok ? parsed.issues : [];
  if (dryRun) {
    result.wouldFile = proposals.map((p) => ({
      title: p.title,
      body: composeFollowupBody(p, { source: issue, stage, repo }),
    }));
    result.note = composeNote({ stage, ...result, filed: [] });
    return result;
  }
  let comments;
  if (proposals.length) {
    const { issues: recent, complete } = await readRecentIssues(gh, repo, nowMs);
    const found = [];
    for (const p of proposals) found.push(await searchMarker(gh, repo, issue, p.key));
    // "asked:<id>" claims an operator asked: link it only when that id is the
    // operator's own comment on this card, and otherwise file it as
    // out-of-scope work, which is what an unasked proposal is.
    if (proposals.some((p) => p.why.startsWith("asked:"))) {
      comments = await readCardComments(gh, repo, issue);
      // A failed read is not "no such comment": keep the block for a retry
      // rather than file an operator's request as out-of-scope work.
      if (comments === null) throw new LookupError("couldn't read the card's comments");
      for (const p of proposals) {
        if (p.why.startsWith("asked:") && !isOperatorComment(comments, p.why.slice(6))) {
          p.why = "out-of-scope";
          p.askedUnverified = true;
        }
      }
    }
    // A day too busy to read whole counts as a reached cap: fail closed.
    let count = complete ? countRecentFollowups(recent, issue, nowMs) : FOLLOWUP_DAILY_CAP;
    const capReason = complete
      ? `#${issue} already had ${FOLLOWUP_DAILY_CAP} follow-ups filed in the last day`
      : "the last day's issues were too many to read, so the daily cap couldn't be checked";
    for (const [i, p] of proposals.entries()) {
      const marker = followupMarker(issue, p.key);
      const existing = findIssueByMarker([...recent, ...found[i]], marker);
      if (existing !== null) {
        result.skipped.push({
          title: p.title,
          number: existing,
          reason: `already filed as #${existing}`,
        });
        continue;
      }
      if (count >= FOLLOWUP_DAILY_CAP) {
        result.skipped.push({
          title: p.title,
          cap: true,
          reason: capReason,
        });
        continue;
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-followup-"));
      const bodyFile = path.join(dir, "body.md");
      let url;
      try {
        fs.writeFileSync(bodyFile, composeFollowupBody(p, { source: issue, stage, repo }), {
          mode: 0o600,
        });
        url = await gh([
          "issue",
          "create",
          "--repo",
          repo,
          "--title",
          p.title,
          "--body-file",
          bodyFile,
        ]);
      } catch (err) {
        result.rejected.push({
          title: p.title,
          reason: `gh issue create failed: ${oneLine(err.message)}`,
        });
        continue;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const number = Number(String(url).trim().split("/").pop());
      if (!Number.isInteger(number) || number <= 0) {
        // It may still have been filed: the marker check finds it next time.
        result.rejected.push({ title: p.title, reason: "gh issue create printed no issue number" });
        continue;
      }
      count++;
      const filed = { number, title: p.title, board: true, labelled: true };
      try {
        await gh(["issue", "edit", String(number), "--repo", repo, "--add-label", FOLLOWUP_LABEL]);
      } catch {
        filed.labelled = false;
      }
      try {
        await ensureItem(number, repo);
      } catch {
        filed.board = false;
      }
      result.filed.push(filed);
    }
  }
  const note = composeNote({ stage, ...result });
  if (note) {
    result.noted = await postNote({ gh, repo, issue, note, comments: comments ?? undefined, fs });
    // Once an issue is filed, a replay only finds it by its marker and has
    // nothing new to say: the caller keeps this note for retry-pending.
    if (result.noted === false) result.pendingNote = note;
  }
  return result;
}

/**
 * Note on <issue> that a proposal was dropped before it reached fileFollowups,
 * for <reason> (a REJECT_REASONS code). Same shape as fileFollowups' result.
 */
export async function noteRejected(
  { issue, stage, reason, dryRun = false, repo = DEFAULT_REPO },
  deps = {},
) {
  stageInfo(stage);
  if (!Object.hasOwn(REJECT_REASONS, reason)) throw new Error(`unknown reason "${reason}"`);
  const note = composeNote({ stage, reason: REJECT_REASONS[reason] });
  const result = { issue, stage, filed: [], skipped: [], rejected: [], dryRun, note };
  if (dryRun) return result;
  const gh = deps.gh ?? defaultGh;
  result.noted = await postNote({ gh, repo, issue, note, fs: deps.fs ?? nodeFs });
  if (result.noted === false) result.pendingNote = note;
  return result;
}

const PENDING_RE = /^issue-(\d+)-([a-z-]+)-(\d+)\.txt$/;
const PENDING_NOTE_RE = /^note-(\d+)-(\d+)\.md$/;

/** Save a note gh couldn't post, for retry-pending. Returns the file's path. */
export function savePendingNote(fs, dir, { issue, note, nowMs }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `note-${issue}-${nowMs}.md`);
  fs.writeFileSync(file, note, { mode: 0o600 });
  return file;
}

/** Save <block> for retry-pending. Returns the file's path. */
export function savePending(fs, dir, { issue, stage, block, nowMs }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `issue-${issue}-${stage}-${nowMs}.txt`);
  fs.writeFileSync(file, `${FOLLOWUP_BEGIN}\n${block}\n${FOLLOWUP_END}\n`, { mode: 0o600 });
  return file;
}

/** File what `file` saved under <dir>; entries over a day old are dropped. */
export async function retryPending(
  { dir, dryRun = false, repo = DEFAULT_REPO, secrets = {} },
  deps = {},
) {
  const fs = deps.fs ?? nodeFs;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return { results: [] };
  }
  const results = [];
  for (const name of names) {
    const n = name.match(PENDING_NOTE_RE);
    if (n) {
      const file = path.join(dir, name);
      if (nowMs - Number(n[2]) > PENDING_MAX_AGE_MS) {
        if (!dryRun) fs.rmSync(file, { force: true });
        results.push({ file: name, dropped: "older than a day" });
        continue;
      }
      if (dryRun) {
        results.push({ file: name, dryRun: true });
        continue;
      }
      try {
        const note = fs.readFileSync(file, "utf8");
        const gh = deps.gh ?? defaultGh;
        const noted = await postNote({ gh, repo, issue: Number(n[1]), note, fs });
        if (noted !== false) fs.rmSync(file, { force: true });
        results.push({ file: name, noted });
      } catch (err) {
        results.push({ file: name, error: oneLine(err.message) });
      }
      continue;
    }
    const m = name.match(PENDING_RE);
    if (!m || !Object.hasOwn(STAGES, m[2])) continue;
    const file = path.join(dir, name);
    if (nowMs - Number(m[3]) > PENDING_MAX_AGE_MS) {
      if (!dryRun) fs.rmSync(file, { force: true });
      results.push({ file: name, dropped: "older than a day" });
      continue;
    }
    try {
      const text = fs.readFileSync(file, "utf8");
      const r = await fileFollowups(
        { issue: Number(m[1]), stage: m[2], text, dryRun, repo, secrets },
        deps,
      );
      if (!dryRun) {
        fs.rmSync(file, { force: true });
        if (r.pendingNote) {
          savePendingNote(fs, dir, { issue: Number(m[1]), note: r.pendingNote, nowMs });
        }
      }
      results.push({ file: name, ...r });
    } catch (err) {
      results.push({ file: name, error: oneLine(err.message) });
    }
  }
  return { results };
}

// The literal secrets a stage's session could have seen, from the same files
// and keys verify-report.mjs render reads. A flag given as "" means the
// session never had that secret; a file that can't be read is null, and
// fileFollowups then files nothing (fail closed).
export const SECRET_FILE_FLAGS = Object.freeze({
  "account-file": ["password", "FACTORY_BROWSER_PASSWORD"],
  "bypass-file": ["bypass", "VERCEL_AUTOMATION_BYPASS_SECRET"],
  "signin-key-file": ["signinKey", "DEV_SUPABASE_SERVICE_ROLE_KEY"],
  // The device lane's own dev account (FACTORY_DEVICE_ACCOUNT_FILE, or the
  // file a device run recorded): its password, decoded from any JSON escape.
  "device-account-file": ["devicePassword", "E2E_TEST_PASSWORD"],
});

export function secretsFromFlags(flags) {
  const secrets = {};
  for (const [flag, [name, key]] of Object.entries(SECRET_FILE_FLAGS)) {
    if (!(flag in flags) || flags[flag] === "") continue;
    secrets[name] = readSecretValue(flags[flag], key);
  }
  return secrets;
}

// A note gh couldn't post is saved for retry-pending, and left out of the
// printed summary (which only says where it went).
function keepPendingNote(r, dir) {
  if (!r.pendingNote) return;
  if (dir)
    r.pendingNoteFile = savePendingNote(nodeFs, dir, {
      issue: r.issue,
      note: r.pendingNote,
      nowMs: Date.now(),
    });
  delete r.pendingNote;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { flags } = parseFlags(rest);
  const dryRun = flags["dry-run"] === "1";
  switch (cmd) {
    case "file": {
      const issue = Number(flags.issue);
      if (!Number.isInteger(issue) || issue <= 0) throw new Error("file requires --issue <n>");
      stageInfo(flags.stage);
      if (!flags.output) throw new Error("file requires --output <file>");
      let text;
      try {
        text = nodeFs.readFileSync(flags.output, "utf8");
      } catch (err) {
        throw new Error(`can't read ${flags.output}: ${err.message}`);
      }
      try {
        const r = await fileFollowups({
          issue,
          stage: flags.stage,
          text,
          dryRun,
          secrets: secretsFromFlags(flags),
        });
        keepPendingNote(r, flags["pending-dir"]);
        process.stdout.write(`${JSON.stringify(r)}\n`);
      } catch (err) {
        if (!(err instanceof LookupError) || !flags["pending-dir"]) throw err;
        const saved = savePending(nodeFs, flags["pending-dir"], {
          issue,
          stage: flags.stage,
          block: extractFollowupBlock(text),
          nowMs: Date.now(),
        });
        process.stdout.write(
          `${JSON.stringify({ issue, stage: flags.stage, pending: saved, reason: err.message })}\n`,
        );
      }
      return 0;
    }
    case "reject": {
      const issue = Number(flags.issue);
      if (!Number.isInteger(issue) || issue <= 0) throw new Error("reject requires --issue <n>");
      const r = await noteRejected({ issue, stage: flags.stage, reason: flags.reason, dryRun });
      keepPendingNote(r, flags["pending-dir"]);
      process.stdout.write(`${JSON.stringify(r)}\n`);
      return 0;
    }
    case "retry-pending": {
      if (!flags["pending-dir"]) throw new Error("retry-pending requires --pending-dir <dir>");
      const r = await retryPending({
        dir: flags["pending-dir"],
        dryRun,
        secrets: secretsFromFlags(flags),
      });
      process.stdout.write(`${JSON.stringify(r)}\n`);
      return 0;
    }
    case "extract": {
      if (!flags.in || !flags.out) throw new Error("extract requires --in <file> --out <file>");
      let text = "";
      try {
        text = nodeFs.readFileSync(flags.in, "utf8");
      } catch {
        text = "";
      }
      const block = extractFollowupBlock(text);
      if (block === null) {
        process.stdout.write("0\n");
        return 0;
      }
      nodeFs.writeFileSync(flags.out, `${FOLLOWUP_BEGIN}\n${block}\n${FOLLOWUP_END}\n`, {
        mode: 0o600,
      });
      process.stdout.write("1\n");
      return 0;
    }
    default:
      process.stderr.write(
        "usage: factory-followup.mjs file --issue <n> --stage <s> --output <f> | reject --issue <n> --stage <s> --reason <code> | retry-pending --pending-dir <d> | extract --in <f> --out <f>\n",
      );
      return 2;
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${JSON.stringify({ error: err.message })}\n`);
      process.exitCode = 1;
    },
  );
}
