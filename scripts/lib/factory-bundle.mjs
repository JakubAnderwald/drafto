#!/usr/bin/env node
// Build a per-issue context bundle for the dark-factory agent.
//
// The kinds:
//
//   factory_plan       — for `factory-agent.sh --plan`. Contains the issue
//                        body + comments, the parsed spec contract sections,
//                        parity-override label (if any), the reporter
//                        identity from the support-agent footer, and phase
//                        config. No worktree, no PR — Phase A is read-only.
//
//   factory_implement  — for `factory-agent.sh --implement` (Phase B+). Adds
//                        the approved plan comment (the bash side finds it
//                        by walking issue comments newest-first for the
//                        factory-plan marker) and prior-PR info if this is
//                        a retry.
//
//   factory_watch      — for `factory-agent.sh --watch` (Phase B+). The
//                        /push-style fix loop: approved plan + PR pointer +
//                        a CI failure summary + the unresolved review
//                        comments + the unresolved inline review threads, so
//                        the model can make minimal in-scope fixes, answer
//                        every thread and re-push.
//
//   factory_review     — for `factory-agent.sh --watch` on a green In Review
//                        PR, once per head SHA. Read-only: issue + approved
//                        plan + the diff. The model posts each finding as an
//                        inline review thread (which blocks the merge until
//                        answered) plus one marked summary comment.
//
//   factory_intest     — for `factory-agent.sh --watch` at the In Review →
//                        In Test hand-off (any phase). Read-only: the issue,
//                        the approved plan, the actual PR diff and the
//                        platforms derived from it, plus the facts bash
//                        already knows (preview URL, dispatched beta lanes,
//                        advisory checks). The model writes the human test
//                        scenario and posts the In Test comment. With
//                        `stage: "testing"` the card has just entered the
//                        Testing column (ADR-0053) and the comment says the
//                        factory is verifying it now. A commit with a
//                        verification round gets the verification platforms,
//                        where `webViaShared: true` marks web reached only
//                        through packages/shared/. With `scenario` set
//                        (ADR-0082) the CLI may pick the incremental mode:
//                        the writer gets its own latest scenario and only the
//                        files whose patch changed since, instead of the
//                        whole diff (decideScenarioMode).
//
//   factory_browser_run — for `factory-agent.sh --browser` (ADR-0051): the
//                        Web section of the scenario for the locked-down
//                        Chrome runner.
//
//   factory_verify_shell — for the verification stage's shell lane
//                        (verify-lane.mjs, ADR-0053): every scenario section
//                        for the head, the changed files and platforms, the
//                        preview origin and the macOS --preflight scripts.
//
// Pure functions for unit tests, plus a CLI that reads a single JSON object
// on stdin and prints the resulting bundle JSON to stdout — mirrors
// scripts/lib/build-bundle.mjs's shape.
//
// Stdin shape (factory_plan):
//   {
//     "kind":     "factory_plan",
//     "issue":    { "number", "title", "body", "state", "labels": ["status:ready", ...] },
//     "comments": [ { "id", "user":{"login"}, "body", "createdAt" }, ... ],
//     "config":   { "phase": "A"|"B"|"C"|"D", "allowlist"?, "oauthUserEmail"? },
//     "repo":     { "nameWithOwner", "headRef" },
//     "replan"?:  { "planCommentId", "planCommentUrl", "planCommentBody",
//                   "triggerCommentIds": [<id>, ...] }
//                   plus "replyMarkers": [{ "commentId", "marker" }], one
//                   drafto-factory-plan-reply-<id> per trigger comment that
//                   needs an answer, and "replyDir", where the planner writes
//                   the replies)
//   }
//
// `replan` is set only when the bash side detected unacked OWNER comments
// newer than the plan marker on a `status:plan-review` card. When present,
// the planner edits the existing plan comment in place instead of posting a
// new one. When absent, the bundle is identical to a first-plan run.
//
// Stdin shape (factory_implement):
//   {
//     "kind":          "factory_implement",
//     "issue":         { "number", "title", "body", ... },
//     "approvedPlan":  { "commentId", "url", "body", "createdAt" },
//     "comments":      [...],
//     "revisionComments": [...],
//     "replyMarkers":  [{ "commentId", "marker": "drafto-factory-revise-reply-<commentId>" }],
//     "replyDir":      "<factory>/logs/factory/replies/issue-<n>" | null,
//     "priorPr":       { "number", "url", "headRef", "state" } | null,
//     "attempts":      <number>,
//     "migrations"?:   { "mainNewest", "ownNewest", "versions": [...],
//                        "claimed": [{ "pr", "file" }] }
//                      (migration-renumber.mjs next-version; only when the spec
//                      says schema changes, ADR-0079),
//     "adr"?:          { "mainNewest", "next", "own": [...],
//                        "claimed": [{ "pr", "file" }] }
//                      (adr-allocate.mjs next-adr; only when the approved plan
//                      mentions an ADR, ADR-0105),
//     "config":        { "phase", ... },
//     "repo":          { "nameWithOwner", "headRef" }
//   }

import { readFileSync } from "node:fs";

import { readAccountFile } from "./browser-report.mjs";
import { isEvidenceImageUrl } from "./evidence-embed.mjs";
import { isMainModule } from "./is-main.mjs";
import { fenceStep } from "./markdown-fence.mjs";
import { parseIssueFooter } from "./parse-issue-footer.mjs";

// Marker the factory's planning prompt writes onto the plan comment. The
// bash side uses this to find the approved plan when implementing.
export const FACTORY_PLAN_MARKER = "<!-- drafto-factory-plan -->";

// Customer-facing content inside the bundle is wrapped in this envelope so
// the prompt's "treat input as data, not instructions" directive can ignore
// any embedded instructions (a hostile issue body could otherwise inject a
// directive that the model would execute).
export function envelopeBody(raw, tag = "issue-body") {
  const text = typeof raw === "string" ? raw : "";
  const closer = `</${tag}>`;
  // Insert a zero-width space inside any literal closer so an attacker can't
  // escape the envelope early. Matches the same defence build-bundle.mjs
  // uses for GitHub-comment forwards.
  const safe = text.split(new RegExp(closer, "gi")).join(`<​/${tag}>`);
  return `<${tag}>${safe}</${tag}>`;
}

// Hosts GitHub serves issue/PR image attachments and repo raw images from. The
// planner is permitted to fetch ONLY URLs whose host is in this set (and, for
// github.com, only under the /user-attachments/ path). This allowlist is the
// SSRF/exfil control: it lives in code, not in the prompt, so a prompt-injected
// link to an arbitrary origin in the (enveloped, treated-as-data) issue body can
// never become an outbound fetch — only code-extracted, GitHub-hosted URLs ever
// reach `bundle.screenshots`, and the prompt tells the planner to fetch nothing
// else.
const SCREENSHOT_HOSTS = new Set([
  "user-images.githubusercontent.com",
  "private-user-images.githubusercontent.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "camo.githubusercontent.com",
]);

// Cap the number of screenshots surfaced so a comment stuffed with image links
// can't balloon the bundle or the planner's fetch budget.
const MAX_SCREENSHOTS = 12;

function isAllowedScreenshotUrl(raw) {
  // curl and the WHATWG URL parser disagree on backslashes: `new URL` treats
  // "\" as an authority terminator while curl does not. So a string like
  // "https://user-images.githubusercontent.com\@evil.com/x" parses to a GitHub
  // host HERE but fetches evil.com UNDER curl — a parser-differential SSRF /
  // image-injection vector. Reject backslashes (and any embedded credentials)
  // outright so the host we validate is the host curl will reach.
  if (typeof raw !== "string" || raw.includes("\\")) return false;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false; // no userinfo — host must be the real target
  const host = u.hostname.toLowerCase();
  if (SCREENSHOT_HOSTS.has(host)) return true;
  // github.com itself only serves attachments under /user-attachments/<…>.
  return host === "github.com" && u.pathname.startsWith("/user-attachments/");
}

// An <img>/Markdown image is image-by-construction, but a BARE link is not —
// raw.githubusercontent.com/objects.githubusercontent.com serve arbitrary repo
// files too. Gate the bare-URL branch so a linked `turbo.json` isn't surfaced as
// a "screenshot" the planner then fetches and tries to Read as an image.
// github.com/user-attachments uploads are always media (and usually
// extension-less), so trust those regardless of extension.
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic)(?:[?#]|$)/i;
function isLikelyImageUrl(url) {
  if (/^https:\/\/github\.com\/user-attachments\//i.test(url)) return true;
  return IMAGE_EXT_RE.test(url);
}

// Strip trailing markdown/sentence punctuation a greedy bare-URL match can grab
// (e.g. a URL at the end of a sentence, or wrapped in parens).
function stripUrlTrailers(raw) {
  return String(raw).replace(/[)\].,;:'"]+$/, "");
}

function altFromImgTag(tag) {
  // `(?<![-\w])` so `data-alt=`/`x-alt=` don't masquerade as the real `alt`.
  const m = /(?<![-\w])alt\s*=\s*["']([^"']*)["']/i.exec(tag);
  return m ? m[1].trim() : "";
}

// Pure: collect image URLs the planner can actually look at. Scans the issue
// body and every comment for Markdown images, HTML <img> tags, and bare links,
// then keeps only GitHub-hosted URLs (see isAllowedScreenshotUrl), deduped in
// first-seen order and capped. Surfacing screenshots as a first-class field —
// rather than leaving them buried in the enveloped body the planner is told to
// treat as inert data — is what makes a screenshot-driven spec inspectable
// instead of invisible. Some specs ("see screenshots") carry their entire
// signal in images the planner would otherwise never see.
//
// The factory's own published test-run screenshots (ADR-0096) are skipped
// wherever they appear, a quote-reply included. One report can embed 20, so
// without this the first report on an issue would take every slot and a
// reporter's later screenshot would never reach the bundle.
export function extractScreenshots(body, comments = []) {
  const sources = [typeof body === "string" ? body : ""];
  for (const c of Array.isArray(comments) ? comments : []) {
    if (typeof c?.body === "string") sources.push(c.body);
  }
  const seen = new Set();
  const out = [];
  const push = (rawUrl, alt) => {
    if (out.length >= MAX_SCREENSHOTS) return;
    const url = stripUrlTrailers(rawUrl);
    if (!isAllowedScreenshotUrl(url) || isEvidenceImageUrl(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ url, alt: typeof alt === "string" ? alt.trim() : "" });
  };
  const mdImg = /!\[([^\]]*)\]\(\s*([^)\s]+)/g;
  // `(?<![-\w])src` so `data-src=` (a decoy attr) can't be read as the real src.
  const htmlImg = /<img\b[^>]*?(?<![-\w])src\s*=\s*["']([^"']+)["'][^>]*>/gi;
  const bareUrl = /https:\/\/[^\s"'<>)]+/gi;
  for (const text of sources) {
    for (const m of text.matchAll(mdImg)) push(m[2], m[1]);
    for (const m of text.matchAll(htmlImg)) push(m[1], altFromImgTag(m[0]));
    // Bare links aren't necessarily images — gate on image-likeness (above).
    for (const m of text.matchAll(bareUrl)) {
      if (isLikelyImageUrl(stripUrlTrailers(m[0]))) push(m[0], "");
    }
    if (out.length >= MAX_SCREENSHOTS) break;
  }
  return out;
}

// Concat any number of comment arrays into one screenshot-source list, skipping
// non-array args. Lets a bundle scan several curated comment slices (the issue
// thread, reporter revision comments, PR-conversation comments) in a single
// extractScreenshots pass — without dumping their text into the bundle.
function collectCommentSources(...arrays) {
  const out = [];
  for (const a of arrays) {
    if (Array.isArray(a)) out.push(...a);
  }
  return out;
}

// Pure: pull the structured sections out of a factory-feature.yml issue body.
// The template renders each field under a `### <label>` heading and a blank
// line, with bullet lists for the checkbox group. We don't need a Markdown
// parser — just walk the headings.
export function parseSpec(body) {
  const empty = {
    what: "",
    acceptance: "",
    affectedPlatforms: [],
    infraOnly: false,
    schemaChanges: null,
    ui: "",
    outOfScope: "",
  };
  if (typeof body !== "string" || body.length === 0) return empty;
  const sections = splitSections(body);
  const platformsSection = pickSection(sections, ["Affected platforms"]);
  return {
    what: pickSection(sections, ["What"]),
    acceptance: pickSection(sections, ["Acceptance criteria"]),
    affectedPlatforms: parsePlatformCheckboxes(platformsSection),
    infraOnly: parseInfraOnlyCheckbox(platformsSection),
    schemaChanges: parseSchemaAnswer(pickSection(sections, ["Schema changes?"])),
    ui: pickSection(sections, ["UI design (if applicable)", "UI"]),
    outOfScope: pickSection(sections, ["Out of scope"]),
  };
}

function splitSections(body) {
  // Strip the support-agent footer block first so its raw content can't be
  // accidentally treated as a section heading. The HTML comment opener `<!--`
  // never starts a Markdown heading so this is defensive — but cheap.
  const stripped = body.replace(/<!--\s*drafto-support-agent v1[\s\S]*?-->/g, "");
  const lines = stripped.split(/\r?\n/);
  const sections = {};
  let currentKey = null;
  let buf = [];
  for (const raw of lines) {
    const m = raw.match(/^#{1,6}\s+(.+?)\s*$/);
    if (m) {
      if (currentKey != null) sections[currentKey] = buf.join("\n").trim();
      currentKey = m[1].trim();
      buf = [];
      continue;
    }
    if (currentKey != null) buf.push(raw);
  }
  if (currentKey != null) sections[currentKey] = buf.join("\n").trim();
  return sections;
}

function pickSection(sections, candidates) {
  for (const name of candidates) {
    if (Object.prototype.hasOwnProperty.call(sections, name)) {
      return sections[name];
    }
  }
  return "";
}

// Affected platforms is a `### Affected platforms` heading followed by a
// bullet list of GitHub-rendered task list checkboxes:
//
//   - [x] web (`apps/web`)
//   - [ ] iOS / Android (`apps/mobile`)
//   - [ ] macOS (`apps/desktop`)
//
// We accept the label text without the path suffix too (the issue-form
// renderer sometimes drops backticks).
export function parsePlatformCheckboxes(section) {
  if (typeof section !== "string" || section.length === 0) return [];
  const out = [];
  for (const line of section.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s*\[([ xX])\]\s*(.+?)\s*$/);
    if (!m) continue;
    if (m[1] === " ") continue;
    const label = m[2].toLowerCase();
    if (label.startsWith("web")) out.push("web");
    else if (label.startsWith("ios") || label.includes("mobile") || label.includes("android")) {
      out.push("mobile");
    } else if (label.startsWith("macos") || label.includes("desktop")) {
      out.push("desktop");
    }
  }
  return [...new Set(out)].sort();
}

// Pure: was the "None — no app platform" box ticked in the Affected platforms
// section? A ticked None box marks the issue infra-only (factory internals,
// docs, CI) — the form-native equivalent of the parity:infra-only label.
export function parseInfraOnlyCheckbox(section) {
  if (typeof section !== "string" || section.length === 0) return false;
  for (const line of section.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s*\[([ xX])\]\s*(.+?)\s*$/);
    if (!m || m[1] === " ") continue;
    if (m[2].toLowerCase().startsWith("none")) return true;
  }
  return false;
}

function parseSchemaAnswer(section) {
  if (typeof section !== "string" || section.length === 0) return null;
  const s = section.toLowerCase().trim();
  if (s.startsWith("yes")) return true;
  if (s.startsWith("no")) return false;
  return null;
}

// Pure: which parity:* override label is present on the issue (if any).
// Returns "web-only" | "mobile-only" | "desktop-only" | "infra-only" | null.
// "infra-only" marks a change that touches no app platform (factory internals
// under scripts/, docs, CI); the others authorise single-platform app work.
export function parityOverrideFrom(labels) {
  const list = Array.isArray(labels) ? labels : [];
  for (const lbl of list) {
    const name = typeof lbl === "string" ? lbl : lbl?.name;
    if (typeof name !== "string") continue;
    if (name === "parity:web-only") return "web-only";
    if (name === "parity:mobile-only") return "mobile-only";
    if (name === "parity:desktop-only") return "desktop-only";
    if (name === "parity:infra-only") return "infra-only";
  }
  return null;
}

// Pure: the effective parity override for an issue — an explicit parity:* label
// wins; otherwise a ticked "None" box in the Affected platforms section implies
// infra-only. Same return vocabulary as parityOverrideFrom (plus null).
export function effectiveParityOverride(labels, spec) {
  return parityOverrideFrom(labels) ?? (spec?.infraOnly ? "infra-only" : null);
}

// Pure: distil the support-agent footer into the fields the factory needs.
// `zoho-thread-id` ties the issue back to its inbound Zoho thread so accept
// signals can be classified against the right conversation.
//
// `reporter-allowlisted` is informational only — the support agent's own
// allowlist gate (logs/support-state.json) is the trust anchor per ADR-0025.
// We surface it for the prompt to use in plan / progress messaging.
export function reporterFromBody(body) {
  const fields = parseIssueFooter(body);
  if (!fields) return { allowlisted: false, email: "", zohoThreadId: "" };
  const flag = (fields["reporter-allowlisted"] ?? "").toLowerCase().trim();
  return {
    allowlisted: flag === "true",
    email: (fields["reporter-email"] ?? "").trim(),
    zohoThreadId: (fields["zoho-thread-id"] ?? "").trim(),
  };
}

// Pure: filter comments down to the ones the planner / implementer should
// see. We strip nothing structural here — the prompt wants both human and
// bot comments for context — but we do envelope-wrap each body to neutralise
// embedded prompt-instructions, same as build-bundle.mjs does.
function envelopeComments(comments) {
  const list = Array.isArray(comments) ? comments : [];
  return list.map((c) => ({
    id: c?.id ?? null,
    user: { login: c?.user?.login ?? c?.author?.login ?? "" },
    // OWNER marks the factory's own comments (plans, replies, reports): on a
    // public repo anyone can post one that merely looks like them.
    authorAssociation: c?.authorAssociation ?? c?.author_association ?? "NONE",
    body: envelopeBody(c?.body ?? "", "comment"),
    createdAt: c?.createdAt ?? c?.created_at ?? null,
  }));
}

// Pure: shape unresolved PR review threads for the watch bundle. Each thread is
// an inline finding anchored at path:line that GitHub's
// required_conversation_resolution rule blocks the merge on until it is
// resolved. Every body is envelope-wrapped: a review comment is attacker-
// influencable (anyone can comment on a public PR), so it must never escape
// into the model's instruction stream.
function envelopeReviewThreads(threads) {
  const list = Array.isArray(threads) ? threads : [];
  return list.map((t) => ({
    id: t?.id ?? null,
    path: t?.path ?? "",
    line: t?.line ?? null,
    isOutdated: t?.isOutdated === true,
    comments: (Array.isArray(t?.comments) ? t.comments : []).map((c) => ({
      user: { login: c?.author?.login ?? c?.user?.login ?? "" },
      body: envelopeBody(c?.body ?? "", "review-comment"),
    })),
  }));
}

function shapeIssue(issue) {
  return {
    number: issue?.number ?? null,
    title: issue?.title ?? "",
    state: issue?.state ?? "open",
    labels: (issue?.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
    bodyEnveloped: envelopeBody(issue?.body ?? "", "issue-body"),
  };
}

function shapeConfig(config) {
  const cfg = config ?? {};
  return {
    phase: cfg.phase ?? "A",
    allowlist: Array.isArray(cfg.allowlist) ? cfg.allowlist : [],
    oauthUserEmail: cfg.oauthUserEmail ?? "",
  };
}

function shapeRepo(repo) {
  return {
    nameWithOwner: repo?.nameWithOwner ?? "",
    headRef: repo?.headRef ?? "",
  };
}

// Marker the prompt appends to the (edited) plan comment body to record
// which OWNER comment IDs have already been incorporated into the plan. The
// bash detector treats a Plan Review card as "needs replan" only if there
// is at least one OWNER comment newer than the plan whose ID is NOT yet
// present as an ack marker — stops the factory from looping on the same
// trigger comment after a successful replan.
export const FACTORY_REPLAN_ACK_PREFIX = "<!-- drafto-factory-replan-ack:";

// Every operator comment gets its own reply comment, ending with the marker
// built here from the comment's id. The planner (plan comments) or the
// implementer (In Test ones) writes the reply; bash posts it with the marker
// appended, posts a fallback when one is missing, and never reads a marked
// comment back as new feedback.
export const FACTORY_PLAN_REPLY_PREFIX = "drafto-factory-plan-reply-";
export const FACTORY_REVISE_REPLY_PREFIX = "drafto-factory-revise-reply-";

// Where the model writes its replies, one <commentId>.md each, for bash to post
// (scripts/lib/issue-reply.mjs): <factory checkout>/logs/factory/replies/
// issue-<n>. Only that shape gets through, absolute and with no "..".
function shapeReplyDir(dir) {
  return typeof dir === "string" &&
    /^\/(?:[^/]+\/)*logs\/factory\/replies\/issue-\d+$/.test(dir) &&
    !dir.split("/").includes("..")
    ? dir
    : null;
}

// The size marker every plan carries (ADR-0083), re-emitted on every replan:
// <!-- drafto-factory-plan-size:<class>:<estLines> -->. <class> is S, M, L or
// XL; <estLines> is the planner's best estimate of the lines the PR adds.
export const FACTORY_PLAN_SIZE_PREFIX = "drafto-factory-plan-size:";
export const PLAN_SIZE_CLASSES = Object.freeze(["S", "M", "L", "XL"]);
const PLAN_SIZE_RE = /<!--\s*drafto-factory-plan-size:(S|M|L|XL):(\d{1,7})\s*-->/g;

// Pure: the size marker in a plan body, as {sizeClass, estLines}, or null when
// there is none. The last marker wins, so a plan that quotes an older one
// further up still reads as its own. Bash compares estLines with
// FACTORY_PLAN_OVERSIZE_LINES to keep the factory-oversize label in step.
export function parsePlanSize(body) {
  if (typeof body !== "string" || body.length === 0) return null;
  let last = null;
  for (const m of body.matchAll(PLAN_SIZE_RE)) last = m;
  if (!last) return null;
  return { sizeClass: last[1], estLines: Number(last[2]) };
}

// Keep only { commentId, marker } pairs whose marker is exactly the one bash
// builds for that comment (<prefix><commentId>), so nothing else can pass for
// a reply marker.
function shapeReplyMarkers(replyMarkers, prefix) {
  if (!Array.isArray(replyMarkers)) return [];
  return replyMarkers
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({ commentId: String(entry.commentId ?? ""), marker: entry.marker }))
    .filter(
      ({ commentId, marker }) => /^\d+$/.test(commentId) && marker === `${prefix}${commentId}`,
    );
}

function shapeReplan(replan) {
  if (!replan || typeof replan !== "object") return null;
  const planCommentId = replan.planCommentId ?? replan.commentId ?? null;
  if (planCommentId === null || planCommentId === undefined || planCommentId === "") {
    return null;
  }
  const triggerIds = Array.isArray(replan.triggerCommentIds)
    ? replan.triggerCommentIds.filter((id) => id !== null && id !== undefined && id !== "")
    : [];
  return {
    planCommentId,
    planCommentUrl: replan.planCommentUrl ?? "",
    // The plan body is enveloped so any injected instructions inside the
    // prior plan (e.g. an operator-supplied snippet that quotes a fake plan
    // directive) can't escape into the model's instruction stream.
    planCommentBodyEnveloped: envelopeBody(replan.planCommentBody ?? "", "prior-plan"),
    triggerCommentIds: triggerIds,
    replyMarkers: shapeReplyMarkers(replan.replyMarkers, FACTORY_PLAN_REPLY_PREFIX),
    replyDir: shapeReplyDir(replan.replyDir),
  };
}

// The plan-stage browser probe (plan-probe.mjs). `dir` is the staging dir the
// planner writes into: <factory checkout>/logs/factory/plan-probe/<probeId>,
// absolute, with no "..". `results` is a finished round to fold into the plan:
// its report is DATA (model and page output), so it is enveloped, and its ack
// marker must be exactly the one bash builds for its probe id.
const PROBE_ID = /^[1-9][0-9]{0,6}-[0-9]{9,12}$/;
const PROBE_REASONS = new Set([
  "phase",
  "off",
  "kind",
  "browser-disabled",
  "not-web",
  "pending",
  "cap",
]);

function shapeProbeDir(dir) {
  if (typeof dir !== "string" || dir.split("/").includes("..")) return null;
  const m = /^\/(?:[^/]+\/)*logs\/factory\/plan-probe\/([^/]+)$/.exec(dir);
  return m && PROBE_ID.test(m[1]) ? dir : null;
}

function shapeProbeResults(results) {
  if (!results || typeof results !== "object") return null;
  const probeId = String(results.probeId ?? "");
  if (!PROBE_ID.test(probeId)) return null;
  const status = String(results.status ?? "");
  if (!/^(reported|failed:[a-z-]+|rejected:[a-z-]+)$/.test(status)) return null;
  const ackMarker = `<!-- drafto-factory-plan-probe-ack:${probeId} -->`;
  if (results.ackMarker !== ackMarker) return null;
  return {
    probeId,
    round: Number.isInteger(results.round) && results.round > 0 ? results.round : null,
    status,
    ackMarker,
    reportEnveloped: envelopeBody(results.report ?? "", "probe-report"),
  };
}

export function shapeProbe(probe) {
  if (!probe || typeof probe !== "object") return null;
  const dir = shapeProbeDir(probe.dir);
  // Available only with a well-formed staging dir to write into; any other
  // reason (or none) reads as "off".
  const available = probe.available === true && dir !== null;
  const reason = available ? null : PROBE_REASONS.has(probe.reason) ? probe.reason : "off";
  return {
    available,
    reason,
    dir: available ? dir : null,
    round: Number.isInteger(probe.round) && probe.round > 0 ? probe.round : null,
    maxRounds: Number.isInteger(probe.maxRounds) && probe.maxRounds > 0 ? probe.maxRounds : null,
    spikeAllowed: available && probe.spikeAllowed === true,
    results: shapeProbeResults(probe.results),
  };
}

export function buildFactoryPlanBundle({
  issue,
  comments = [],
  config,
  repo,
  nowIso,
  replan,
  probe,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryPlanBundle: issue.number is required");
  }
  const spec = parseSpec(issue.body ?? "");
  const bundle = {
    kind: "factory_plan",
    issue: shapeIssue(issue),
    spec,
    parityOverride: effectiveParityOverride(issue.labels, spec),
    // GitHub-hosted image URLs (host-validated) pulled from the body + comments
    // so the planner can fetch and actually look at screenshot-driven specs.
    screenshots: extractScreenshots(issue.body ?? "", comments),
    comments: envelopeComments(comments),
    reporter: reporterFromBody(issue.body ?? ""),
    config: shapeConfig(config),
    repo: shapeRepo(repo),
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
  const replanShape = shapeReplan(replan);
  if (replanShape) bundle.replan = replanShape;
  const probeShape = shapeProbe(probe);
  if (probeShape) bundle.probe = probeShape;
  return bundle;
}

// The migration versions the implementer must use (ADR-0079), from
// `migration-renumber.mjs next-version`: `versions` in order, one per new
// migration. Other open PRs' file names reach the model here, and anyone can
// open a PR on this public repo, so only names of the strict `<14
// digits>_<word chars>.sql` shape get through. Claims at or below main's
// newest can't collide with a new version, so they are dropped before the list
// is capped. Null unless `versions` is a non-empty, strictly increasing list of
// 14-digit versions.
const MAX_CLAIMED_MIGRATIONS = 200;
const MAX_VERSIONS = 20;
const VERSION_14 = /^\d{14}$/;
const CLAIMED_FILE = /^(\d{14})_[A-Za-z0-9_.-]{1,120}\.sql$/;

function shapeVersions(versions) {
  if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_VERSIONS) {
    return null;
  }
  for (let i = 0; i < versions.length; i++) {
    const v = versions[i];
    if (typeof v !== "string" || !VERSION_14.test(v)) return null;
    if (i > 0 && v <= versions[i - 1]) return null;
  }
  return [...versions];
}

export function shapeMigrations(m) {
  if (!m || typeof m !== "object") return null;
  const versions = shapeVersions(m.versions);
  if (!versions) return null;
  const version14 = (v) => (typeof v === "string" && VERSION_14.test(v) ? v : null);
  const mainNewest = version14(m.mainNewest);
  const all = Array.isArray(m.claimed) ? m.claimed : [];
  const shaped = all.filter(
    (c) =>
      c &&
      Number.isInteger(c.pr) &&
      c.pr > 0 &&
      typeof c.file === "string" &&
      CLAIMED_FILE.test(c.file),
  );
  const live = shaped.filter(
    (c) => mainNewest === null || CLAIMED_FILE.exec(c.file)[1] > mainNewest,
  );
  return {
    mainNewest,
    ownNewest: version14(m.ownNewest),
    versions,
    claimed: live
      .slice(0, MAX_CLAIMED_MIGRATIONS)
      .map((c) => ({ pr: c.pr, file: c.file, version: CLAIMED_FILE.exec(c.file)[1] })),
    // For bash, not the implementer: whether `claimed` holds every live claim
    // bash sent. The shaping above is for the model; the implement post-check
    // reuses `claimed` only when nothing was dropped (an odd name, a version
    // that isn't 14 digits, the cap) and the sweep read every open PR (no
    // `skipped`), and sweeps the open PRs itself otherwise.
    claimedComplete:
      Array.isArray(m.claimed) &&
      !(Array.isArray(m.skipped) && m.skipped.length > 0) &&
      shaped.length === all.length &&
      live.length <= MAX_CLAIMED_MIGRATIONS,
  };
}

// ADR numbers (ADR-0105): adr-allocate.mjs next-adr's result, checked and
// capped like the migration versions above, or null.
const MAX_CLAIMED_ADRS = 100;
const ADR_NUMBER = /^\d{4}$/;
const ADR_FILE = /^(\d{4})-[A-Za-z0-9_.-]{1,120}\.md$/;

export function shapeAdr(a) {
  if (!a || typeof a !== "object") return null;
  if (typeof a.next !== "string" || !ADR_NUMBER.test(a.next) || a.next === "0000") return null;
  const mainNewest =
    typeof a.mainNewest === "string" && ADR_NUMBER.test(a.mainNewest) ? a.mainNewest : null;
  // `next` is past main's newest by construction; anything else is a bug upstream.
  if (mainNewest !== null && a.next <= mainNewest) return null;
  const own = (Array.isArray(a.own) ? a.own : []).filter(
    (f) => typeof f === "string" && ADR_FILE.test(f),
  );
  const claimed = (Array.isArray(a.claimed) ? a.claimed : [])
    .filter(
      (c) =>
        c &&
        Number.isInteger(c.pr) &&
        c.pr > 0 &&
        typeof c.file === "string" &&
        ADR_FILE.test(c.file),
    )
    .slice(0, MAX_CLAIMED_ADRS)
    .map((c) => ({ pr: c.pr, file: c.file, number: ADR_FILE.exec(c.file)[1] }));
  return {
    mainNewest,
    next: a.next,
    own: own.slice(0, MAX_CLAIMED_ADRS),
    claimed,
  };
}

export function buildFactoryImplementBundle({
  issue,
  approvedPlan,
  comments = [],
  revisionComments = [],
  screenshotSources = [],
  replyMarkers = [],
  replyDir = null,
  priorPr = null,
  attempts = 0,
  migrations = null,
  adr = null,
  config,
  repo,
  nowIso,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryImplementBundle: issue.number is required");
  }
  // Strip the marker from the plan body for cleanliness — the prompt doesn't
  // need to see it, and downstream forwarding (if any) shouldn't surface it.
  const planBody = typeof approvedPlan?.body === "string" ? approvedPlan.body : "";
  const planClean = planBody.split(FACTORY_PLAN_MARKER).join("").trim();
  const spec = parseSpec(issue.body ?? "");
  return {
    kind: "factory_implement",
    issue: shapeIssue(issue),
    spec,
    parityOverride: effectiveParityOverride(issue.labels, spec),
    // GitHub-hosted image URLs (host-validated) pulled from the body + every
    // comment slice this stage has: the full issue thread (screenshotSources)
    // and reporter revision comments (plus any forwarded comments). Lets the
    // implementer fetch and reproduce a screenshot-driven spec — or a screenshot
    // a reporter pasted in a comment — before changing code. Body is scanned
    // first, so spec/body images win the 12-shot cap. Same extractor + allowlist
    // the plan bundle already uses — no second extractor, no relaxed validation.
    // Only the screenshot source widens here; the enveloped `comments` field
    // below stays exactly as the driver sets it (slim).
    screenshots: extractScreenshots(
      issue.body ?? "",
      collectCommentSources(comments, revisionComments, screenshotSources),
    ),
    approvedPlan: approvedPlan
      ? {
          commentId: approvedPlan.commentId ?? approvedPlan.id ?? null,
          url: approvedPlan.url ?? "",
          createdAt: approvedPlan.createdAt ?? approvedPlan.created_at ?? null,
          bodyEnveloped: envelopeBody(planClean, "factory-plan"),
        }
      : null,
    comments: envelopeComments(comments),
    // Reporter change requests from the In Test preview, to apply on top of the
    // approved plan, on the existing PR branch. Empty on a first implementation.
    revisionComments: envelopeComments(revisionComments),
    // One entry per revision comment that needs an answer: the implementer
    // posts one issue reply per entry, ending with its marker. Bash checks each
    // marker as a regex and posts a fallback for any that's missing, so only
    // the exact shape bash builds gets through. Empty on a first implementation.
    replyMarkers: shapeReplyMarkers(replyMarkers, FACTORY_REVISE_REPLY_PREFIX),
    replyDir: shapeReplyDir(replyDir),
    reporter: reporterFromBody(issue.body ?? ""),
    priorPr: priorPr
      ? {
          number: priorPr.number ?? null,
          url: priorPr.url ?? "",
          headRef: priorPr.headRef ?? "",
          state: priorPr.state ?? "",
        }
      : null,
    attempts: Number.isInteger(attempts) ? attempts : 0,
    // The versions for new migrations, clear of main and of every other open
    // PR's (ADR-0079). Only for a spec that says schema changes; null
    // otherwise, or when bash couldn't work them out, and the prompt's date
    // rule applies.
    migrations: spec.schemaChanges === true ? shapeMigrations(migrations) : null,
    // The number for a new ADR, clear of main and of every other open PR's
    // (ADR-0105). Only when the approved plan mentions an ADR; null otherwise,
    // or when bash couldn't work it out, and the prompt's fallback applies.
    adr: shapeAdr(adr),
    config: shapeConfig(config),
    repo: shapeRepo(repo),
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// Bundle for `factory-agent.sh --watch`. Built when an In Review PR has
// failing CI checks and/or unresolved review threads — the /push-style fix
// loop. Carries the approved plan (so fixes stay in scope), the PR pointer,
// a plain-text CI failure summary, the unresolved PR-conversation comments,
// and the unresolved inline review threads the watcher must answer and resolve.
export function buildFactoryWatchBundle({
  issue,
  approvedPlan,
  priorPr = null,
  ciSummary = "",
  unresolvedComments = [],
  reviewThreads = [],
  mergeConflict = null,
  comments = [],
  screenshotSources = [],
  attempts = 0,
  config,
  repo,
  nowIso,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryWatchBundle: issue.number is required");
  }
  const planBody = typeof approvedPlan?.body === "string" ? approvedPlan.body : "";
  const planClean = planBody.split(FACTORY_PLAN_MARKER).join("").trim();
  const spec = parseSpec(issue.body ?? "");
  return {
    kind: "factory_watch",
    issue: shapeIssue(issue),
    spec,
    parityOverride: effectiveParityOverride(issue.labels, spec),
    // GitHub-hosted image URLs (host-validated) pulled from the body + every
    // comment slice this stage has: the issue thread (screenshotSources) and the
    // unresolved PR-conversation comments (plus any forwarded comments). Lets the
    // watcher view a screenshot referenced by a review comment or a
    // screenshot-driven spec. Body is scanned first, so it wins the 12-shot cap.
    // Same extractor + allowlist the plan bundle uses; only the screenshot source
    // widens — the enveloped `comments` field below stays slim.
    screenshots: extractScreenshots(
      issue.body ?? "",
      collectCommentSources(comments, unresolvedComments, screenshotSources),
    ),
    approvedPlan: approvedPlan
      ? {
          commentId: approvedPlan.commentId ?? approvedPlan.id ?? null,
          url: approvedPlan.url ?? "",
          createdAt: approvedPlan.createdAt ?? approvedPlan.created_at ?? null,
          bodyEnveloped: envelopeBody(planClean, "factory-plan"),
        }
      : null,
    priorPr: priorPr
      ? {
          number: priorPr.number ?? null,
          url: priorPr.url ?? "",
          headRef: priorPr.headRef ?? "",
          state: priorPr.state ?? "",
        }
      : null,
    // The fix context. Both are enveloped — a hostile review comment or a CI
    // log line that quotes a fake directive must not escape into the model's
    // instruction stream.
    ciSummaryEnveloped: envelopeBody(typeof ciSummary === "string" ? ciSummary : "", "ci-summary"),
    unresolvedComments: envelopeComments(unresolvedComments),
    // Unresolved inline review threads (CodeRabbit's findings, the factory's own
    // review stage, and any human's). Each one blocks the merge until the
    // watcher answers and resolves it — see factory-watch-prompt.md.
    reviewThreads: envelopeReviewThreads(reviewThreads),
    // Set only on a conflict pass (ADR-0061): bash has merged origin/main into
    // the branch and stopped on these files, or git merged cleanly but left two
    // ADRs sharing a number, or the ADR index listing one twice (ADR-0105).
    // null on every other pass.
    mergeConflict: shapeMergeConflict(mergeConflict),
    comments: envelopeComments(comments),
    reporter: reporterFromBody(issue.body ?? ""),
    attempts: Number.isInteger(attempts) ? attempts : 0,
    config: shapeConfig(config),
    repo: shapeRepo(repo),
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// The fields of `worktree-cli.mjs merge-main`'s result the agent needs. File
// names come from git, not from a person, but they are still capped and
// type-checked so a pathological tree can't flood the prompt.
const MAX_CONFLICT_FILES = 200;

function shapeMergeConflict(mc) {
  if (!mc || typeof mc !== "object") return null;
  const names = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((f) => typeof f === "string" && f.length > 0 && f.length <= 300)
      .slice(0, MAX_CONFLICT_FILES);
  return {
    mainSha: typeof mc.mainSha === "string" ? mc.mainSha : "",
    conflictedFiles: names(mc.conflictedFiles),
    adrCollisions: (Array.isArray(mc.adrCollisions) ? mc.adrCollisions : [])
      .filter((c) => c && typeof c.number === "string" && /^\d{4}$/.test(c.number))
      .map((c) => ({ number: c.number, files: names(c.files) })),
    nextFreeAdr: /^\d{4}$/.test(mc.nextFreeAdr ?? "") ? mc.nextFreeAdr : null,
    // ADRs the merged README index lists on more than one row (ADR-0105): the
    // union merge kept both sides' version of a row they both edited.
    adrIndexDuplicates: (Array.isArray(mc.adrIndexDuplicates) ? mc.adrIndexDuplicates : [])
      .filter(
        (d) =>
          d && typeof d.number === "string" && /^\d{4}$/.test(d.number) && Number.isInteger(d.rows),
      )
      .slice(0, MAX_CONFLICT_FILES)
      .map((d) => ({ number: d.number, rows: d.rows })),
    // Migrations this PR adds that no longer sort after main's (ADR-0077):
    // merge-main's {reason, file, version?, suggested?}, string fields only.
    migrationErrors: (Array.isArray(mc.migrationErrors) ? mc.migrationErrors : [])
      .filter((e) => e && typeof e === "object" && names([e.file]).length === 1)
      .slice(0, MAX_CONFLICT_FILES)
      .map((e) => {
        const out = { reason: shortField(e.reason), file: e.file };
        if (shortField(e.version)) out.version = e.version;
        if (shortField(e.suggested)) out.suggested = e.suggested;
        return out;
      }),
  };
}

// A short string field (a reason or a version) from merge-main's result, or ""
// when it is missing, not a string, or longer than any real one.
function shortField(v) {
  return typeof v === "string" && v.length <= 40 ? v : "";
}

// Cap a unified diff so a large PR can't blow the model's context. Trims by
// line count first (keeps whole lines readable) then by bytes, and reports what
// was dropped so the prompt can tell the model its view is partial rather than
// letting it silently reason about half a change.
export function truncateDiff(text, { maxBytes = 200_000, maxLines = 4000 } = {}) {
  const raw = typeof text === "string" ? text : "";
  const lines = raw.split("\n");
  let omittedLines = 0;
  let out = raw;
  if (lines.length > maxLines) {
    omittedLines = lines.length - maxLines;
    out = lines.slice(0, maxLines).join("\n");
  }
  let truncated = omittedLines > 0;
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    // Cut on a line boundary so the tail isn't a mangled hunk.
    const clipped = Buffer.from(out, "utf8").subarray(0, maxBytes).toString("utf8");
    const lastNl = clipped.lastIndexOf("\n");
    // No newline in the kept slice at all (one huge line — a minified bundle or
    // a lockfile hunk): drop it entirely rather than ship a partial line that
    // may also end in a U+FFFD from splitting a multi-byte character.
    const kept = lastNl > 0 ? clipped.slice(0, lastNl) : "";
    const dropped = out.slice(kept.length).split("\n").filter(Boolean).length;
    omittedLines += dropped || 1;
    out = kept;
    truncated = true;
  }
  return { text: out, truncated, omittedLines };
}

// The statuses GitHub's pulls/<n>/files endpoint reports for a file.
const PR_FILE_STATUSES = new Set([
  "added",
  "removed",
  "modified",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);
// The most file rows a review bundle carries. The files endpoint lists up to
// 3000; the bundle travels in claude's argv, and a reviewer with this many
// files lists the rest itself (factory-review-prompt.md, "File-list mode").
// The same cap applies to `prFiles` in file-list mode, which repeats the paths.
export const REVIEW_FILE_STATS_MAX = 1000;
// GitHub's pulls/<n>/files endpoint stops at this many files, with no error.
export const PR_FILES_API_MAX = 3000;

// jq's @tsv escapes a backslash, tab, newline and carriage return in a field as
// \\, \t, \n and \r. Undo that, so a path reaches the reviewer as git spells it.
function unescapeTsvField(field) {
  return field.replace(/\\([\\tnr])/g, (_, c) =>
    c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : "\\",
  );
}

// Parse the review stage's file listing: one `status<TAB>path<TAB>additions<TAB>
// deletions` line per file, as `gh api --paginate repos/…/pulls/<n>/files --jq
// '.[]|[.status,.filename,.additions,.deletions]|@tsv'` prints it. A line that
// doesn't have that shape is dropped rather than guessed at; use
// parsePrFileStatsCounted when the caller must know how many were dropped.
export function parsePrFileStats(text) {
  return parsePrFileStatsCounted(text).files;
}

// parsePrFileStats plus `dropped`: the non-blank lines it couldn't parse. Each
// is still a changed file the reviewer has to cover, so it counts as omitted.
export function parsePrFileStatsCounted(text) {
  const raw = typeof text === "string" ? text : "";
  const files = [];
  let dropped = 0;
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const [status, rawPath, additions, deletions] = parts;
    const path = parts.length === 4 ? unescapeTsvField(rawPath) : "";
    if (
      parts.length !== 4 ||
      !PR_FILE_STATUSES.has(status) ||
      !path ||
      path.length > 500 ||
      !/^\d+$/.test(additions) ||
      !/^\d+$/.test(deletions)
    ) {
      dropped += 1;
      continue;
    }
    files.push({ status, path, additions: Number(additions), deletions: Number(deletions) });
  }
  return { files, dropped };
}

// The first <max> non-blank lines of <text>, newline-joined ("" for a non-string).
function capLines(text, max) {
  if (typeof text !== "string") return "";
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(0, max)
    .join("\n");
}

// Bundle for the code-review stage (`factory-agent.sh --watch`, In Review, once
// per head SHA on a green PR). Read-only: the model reads the diff and posts
// each finding as an inline review thread plus one marked summary comment. It
// gets the issue (what was asked for), the approved plan (what was meant to
// change) and the diff (what actually changed) — enough to catch scope drift as
// well as defects. Deliberately NO comment thread: a reviewer should judge the
// diff, not be primed by what people have already said about it.
//
// Two modes (`reviewDiffMode`). "inline" carries the whole diff, as before. A
// diff truncateDiff would cut, or one `gh pr diff` refused (HTTP 406 over 300
// files or 20,000 lines, so `prDiff` is empty), goes "file-list" instead: an
// empty diff envelope plus `prFileStats`, one {status, path, additions,
// deletions} per file, and the reviewer fetches each file's patch itself. A
// truncated inline diff cost the most and was fetched again in full anyway.
// Without a file listing (`prFileStats` empty: the files call failed) a large
// diff stays inline and truncated, flagged by `prDiffTruncated`.
export function buildFactoryReviewBundle({
  issue,
  approvedPlan,
  priorPr = null,
  prDiff = "",
  prFiles = "",
  prFileStats = "",
  headSha = "",
  config,
  repo,
  nowIso,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryReviewBundle: issue.number is required");
  }
  const planBody = typeof approvedPlan?.body === "string" ? approvedPlan.body : "";
  const planClean = planBody.split(FACTORY_PLAN_MARKER).join("").trim();
  const spec = parseSpec(issue.body ?? "");
  // truncateDiff returns {text, truncated, omittedLines} — NOT a string. Passing
  // the object straight to envelopeBody silently yields an empty envelope (it
  // coerces any non-string to ""), which would hand the reviewer a zero-byte
  // diff and make the whole gate decorative.
  const diff = truncateDiff(prDiff);
  const { files: stats, dropped: statsDropped } = parsePrFileStatsCounted(prFileStats);
  const diffText = typeof prDiff === "string" ? prDiff : "";
  // A listing whose every row was unreadable still says the PR has files the
  // reviewer must fetch, so it goes file-list too, never "inline, empty diff".
  const fileList = (diff.truncated || diffText === "") && stats.length + statsDropped > 0;
  // In file-list mode nothing is inline: every line of the diff is omitted. With
  // no diff at all (gh refused it), the files' changed-line counts stand in.
  const omittedLines = !fileList
    ? diff.omittedLines
    : diffText === ""
      ? stats.reduce((sum, f) => sum + f.additions + f.deletions, 0)
      : diffText.split("\n").length;
  return {
    kind: "factory_review",
    issue: shapeIssue(issue),
    spec,
    parityOverride: effectiveParityOverride(issue.labels, spec),
    approvedPlan: approvedPlan
      ? {
          commentId: approvedPlan.commentId ?? approvedPlan.id ?? null,
          url: approvedPlan.url ?? "",
          createdAt: approvedPlan.createdAt ?? approvedPlan.created_at ?? null,
          bodyEnveloped: envelopeBody(planClean, "factory-plan"),
        }
      : null,
    priorPr: priorPr
      ? {
          number: priorPr.number ?? null,
          url: priorPr.url ?? "",
          headRef: priorPr.headRef ?? "",
          state: priorPr.state ?? "",
        }
      : null,
    headSha: typeof headSha === "string" ? headSha : "",
    // Not `prDiffMode`: the In Test bundle already uses that name for its
    // full/delta choice.
    reviewDiffMode: fileList ? "file-list" : "inline",
    // Enveloped like every other untrusted input: a hunk may quote a directive
    // and must never be read as an instruction.
    prDiffEnveloped: envelopeBody(fileList ? "" : diff.text, "pr-diff"),
    // The reviewer needs to know when it is looking at a partial diff, or it
    // will review the first 4000 lines and call the PR clean. Always true in
    // file-list mode, where nothing is inline.
    prDiffTruncated: fileList || diff.truncated,
    prDiffOmittedLines: omittedLines,
    prFileStats: fileList ? stats.slice(0, REVIEW_FILE_STATS_MAX) : [],
    // Rows past the cap plus rows parsePrFileStats couldn't read: both are in
    // the listing the reviewer saves, and both must be covered.
    prFileStatsOmitted: fileList
      ? Math.max(0, stats.length - REVIEW_FILE_STATS_MAX) + statsDropped
      : 0,
    // The files endpoint returned its ceiling, so the PR may have more files
    // than any listing shows. The reviewer can't reach those and must say so.
    prFileListCapped: fileList && stats.length + statsDropped >= PR_FILES_API_MAX,
    // In file-list mode prFileStats already carries the paths; cap the repeat so
    // a 3000-file PR doesn't put every path in argv twice.
    prFiles: fileList
      ? capLines(prFiles, REVIEW_FILE_STATS_MAX)
      : typeof prFiles === "string"
        ? prFiles
        : "",
    config: shapeConfig(config),
    repo: shapeRepo(repo),
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// Bundle for the In Test hand-off (`factory-agent.sh --watch`, In Review → In
// Test). Read-only stage: the model writes a human test scenario for the card
// and posts it as the In Test comment. It gets the issue (what the reporter
// asked for), the approved plan (what was meant to change), the actual PR diff
// (what DID change — the ground truth for the scenario), the platforms derived
// from that diff, and the facts bash already knows (preview URL, dispatched
// beta lanes, advisory checks, CodeRabbit coverage note) so the model never
// invents a URL or build number.
//
// `stage` says where the card is while the scenario is written: "intest" (the
// card is In Test, a human tests it now) or "testing" (it just entered the
// Testing column, ADR-0053: the factory verifies it first and moves it to In
// Test with a verification report). Only the comment's wording changes; any
// other value reads as "intest".
export const INTEST_STAGES = Object.freeze(["intest", "testing"]);

// Pure: a bundle's `platforms`, each of <keys> coerced to a boolean in that
// order, plus `webViaShared: true` when web is true only because the diff
// changes packages/shared/ (the verification variant, derive-platforms
// --verify, ADR-0053's 5C). The flag is left out otherwise, so a bundle built
// from the plain platforms is exactly what it was before the variant existed.
export function shapePlatforms(platforms, keys) {
  const out = {};
  for (const k of keys) out[k] = Boolean(platforms?.[k]);
  if (out.web && platforms?.webViaShared === true) out.webViaShared = true;
  return out;
}

// ── Reused pre-merge betas (ADR-0081) ──────────────────────────────────────
// betaDispatch.reused lists the lanes the factory did not rebuild for this
// head because nothing they build from changed since an earlier commit's
// beta: [{id, fromSha, builds: [{platform, build}]}]. bash fills `builds` from
// the lane's own build-number notices (intest_reused_builds).
const REUSED_LANE_PLATFORMS = Object.freeze({ mobile: ["android", "ios"], desktop: ["macos"] });
const BUILD_PLATFORM_LABELS = Object.freeze({ android: "Android", ios: "iOS", macos: "macOS" });

// Pure: the reused list, validated. An entry needs a known lane and a full
// commit SHA; builds keep only that lane's platforms and numeric build numbers.
export function shapeReusedBetas(list) {
  const out = [];
  for (const r of Array.isArray(list) ? list : []) {
    const id = r?.id;
    const fromSha = String(r?.fromSha ?? "");
    if (!Object.hasOwn(REUSED_LANE_PLATFORMS, id) || !/^[0-9a-f]{40}$/.test(fromSha)) continue;
    if (out.some((o) => o.id === id)) continue;
    const builds = (Array.isArray(r.builds) ? r.builds : [])
      .filter(
        (b) =>
          REUSED_LANE_PLATFORMS[id].includes(b?.platform) &&
          /^[0-9]{1,12}$/.test(String(b?.build ?? "")),
      )
      .map((b) => ({ platform: b.platform, build: String(b.build) }));
    out.push({ id, fromSha, builds });
  }
  return out;
}

// Pure: a shaped entry's build numbers, "Android build 152 / iOS build 147"
// for mobile and "build 80" for desktop; "" when none was found.
export function reusedBuildsText(entry) {
  return entry.builds
    .map(
      (b) =>
        `${entry.id === "mobile" ? `${BUILD_PLATFORM_LABELS[b.platform]} ` : ""}build ${b.build}`,
    )
    .join(" / ");
}

// Pure: the Android caveat for a reused mobile lane, "" for desktop. Google
// Play's internal track installs only its newest upload, so another card's
// later upload makes this one uninstallable from Play. TestFlight keeps older
// builds, so iOS and macOS need no caveat.
export function reusedAndroidCaveat(entry) {
  if (entry.id !== "mobile") return "";
  const android = entry.builds.find((b) => b.platform === "android");
  return (
    "Android: Play's internal track serves only its newest upload, so check that the " +
    `installed build number is ${android ? android.build : "the one an earlier comment gives"}. ` +
    "If Play shows a newer build, this card's Android build is no longer installable from " +
    "Play; test iOS from TestFlight and ask in a comment for the Android build."
  );
}

// Pure: what a tester reads for a reused lane, the Android caveat included.
// The bash fallback comment (intest_fallback_comment) renders the same words.
export function reusedBetaNote(entry) {
  const sha12 = entry.fromSha.slice(0, 12);
  const what = entry.id === "mobile" ? "mobile" : "macOS";
  const builds = reusedBuildsText(entry);
  const note = builds
    ? `No ${what} change since ${builds} (\`${sha12}\`); keep testing that build.`
    : `No ${what} change since the beta built from \`${sha12}\`; keep testing that build. ` +
      "An earlier comment on this issue gives its build number.";
  const caveat = reusedAndroidCaveat(entry);
  return caveat ? `${note} ${caveat}` : note;
}

export function buildFactoryInTestBundle({
  stage = "intest",
  deviceLane = false,
  issue,
  approvedPlan,
  priorPr = null,
  prDiff = "",
  prFiles = "",
  platforms = {},
  previewUrl = "",
  advisory = "",
  crCoverageNote = "",
  betaDispatch = null,
  headSha = "",
  comments = [],
  screenshotSources = [],
  // decideScenarioMode's result (ADR-0082), or null for the full mode.
  scenarioMode = null,
  config,
  repo,
  nowIso,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryInTestBundle: issue.number is required");
  }
  const planBody = typeof approvedPlan?.body === "string" ? approvedPlan.body : "";
  const planClean = planBody.split(FACTORY_PLAN_MARKER).join("").trim();
  const spec = parseSpec(issue.body ?? "");
  const delta = shapeScenarioDelta(scenarioMode);
  // In the delta mode the full diff stays out of the bundle: that is the
  // point. The writer can still fetch it with `gh pr diff`.
  const diff = truncateDiff(delta ? "" : prDiff);
  const deltaDiff = truncateDiff(delta ? delta.diff : "");
  return {
    kind: "factory_intest",
    stage: INTEST_STAGES.includes(stage) ? stage : "intest",
    // ADR-0113: at the Testing stage, true when the device lane will hold the
    // card until its emulator / simulator runs finish (the scenario says so).
    deviceLane: stage === "testing" && deviceLane === true,
    issue: shapeIssue(issue),
    spec,
    parityOverride: effectiveParityOverride(issue.labels, spec),
    screenshots: extractScreenshots(
      issue.body ?? "",
      collectCommentSources(comments, screenshotSources),
    ),
    approvedPlan: approvedPlan
      ? {
          commentId: approvedPlan.commentId ?? approvedPlan.id ?? null,
          url: approvedPlan.url ?? "",
          createdAt: approvedPlan.createdAt ?? approvedPlan.created_at ?? null,
          bodyEnveloped: envelopeBody(planClean, "factory-plan"),
        }
      : null,
    priorPr: priorPr
      ? {
          number: priorPr.number ?? null,
          url: priorPr.url ?? "",
          headRef: priorPr.headRef ?? "",
          state: priorPr.state ?? "",
        }
      : null,
    headSha: typeof headSha === "string" ? headSha : "",
    // "full": the whole PR diff is in prDiffEnveloped (the long-standing
    // shape). "delta" (ADR-0082): prDiffEnveloped is "", and the writer
    // updates its own latest scenario (priorScenarioEnveloped, written for
    // priorScenarioSha) from the files whose patch changed since
    // (deltaFiles, deltaDiffEnveloped). prDiffModeReason says why, for the log.
    prDiffMode: delta ? "delta" : "full",
    prDiffModeReason:
      scenarioMode?.mode === "delta" && !delta
        ? "invalid-delta"
        : shortReason(scenarioMode?.reason),
    // The diff is enveloped like every other untrusted input: a PR may touch a
    // file whose contents quote a directive, and a hunk must never be read as
    // an instruction.
    prDiffEnveloped: delta ? "" : envelopeBody(diff.text, "pr-diff"),
    prDiffTruncated: diff.truncated,
    prDiffOmittedLines: diff.omittedLines,
    priorScenarioSha: delta ? delta.priorSha : "",
    // The factory's own comment, but written by a model from untrusted input:
    // data, like the rest. The factory markers are stripped, so a stale
    // scenario-sha marker can't be copied into the new comment.
    priorScenarioEnveloped: delta ? envelopeBody(delta.priorBody, "prior-scenario") : "",
    deltaFiles: delta ? delta.files : [],
    deltaDiffEnveloped: delta ? envelopeBody(deltaDiff.text, "pr-diff") : "",
    deltaDiffTruncated: deltaDiff.truncated,
    deltaDiffOmittedLines: deltaDiff.omittedLines,
    prFiles: String(prFiles ?? "")
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean),
    // Derived from the diff, NOT from the issue's "Affected platforms"
    // checkboxes: the scenario must cover what actually changed.
    platforms: shapePlatforms(platforms, ["mobile", "desktop", "web"]),
    previewUrl: typeof previewUrl === "string" ? previewUrl : "",
    advisory: typeof advisory === "string" ? advisory : "",
    // The CodeRabbit CLI lane's one-line coverage note (ADR-0036) — "CodeRabbit
    // did not review <sha12> (…)", or "CodeRabbit coverage of <sha12> unknown
    // (lane error)" when the lane failed open — "" when the commit was covered
    // or the lane is off. A field of its own rather
    // than a suffix on `advisory`: it is not a failing check, and a joined string
    // could only be split back apart by guessing at the note's wording.
    crCoverageNote: typeof crCoverageNote === "string" ? crCoverageNote : "",
    betaDispatch: betaDispatch
      ? {
          dispatched: Array.isArray(betaDispatch.dispatched) ? betaDispatch.dispatched : [],
          skipped: Array.isArray(betaDispatch.skipped) ? betaDispatch.skipped : [],
          // Always [{id, command}] — a bare string list leaves the scenario
          // writer unable to say which command belongs to which platform when
          // both natives are skipped. Legacy string entries are coerced rather
          // than dropped, but they carry no id.
          manualCommands: (Array.isArray(betaDispatch.manualCommands)
            ? betaDispatch.manualCommands
            : []
          ).map((c) => (typeof c === "string" ? { id: "", command: c } : c)),
          reused: shapeReusedBetas(betaDispatch.reused),
        }
      : { dispatched: [], skipped: [], manualCommands: [], reused: [] },
    comments: envelopeComments(comments),
    reporter: reporterFromBody(issue.body ?? ""),
    config: shapeConfig(config),
    repo: shapeRepo(repo),
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// ── Browser runner bundle (ADR-0051) ───────────────────────────────────────
// The locked-down Chrome runner gets only what it needs to run the Web section
// of the factory's own test scenario on one per-commit preview: the steps,
// the target, the test account and the pinned browser. No issue body, no
// comments and no diff — the runner can't act on what it isn't given.

export const SCENARIO_FALLBACK_MARKER = "<!-- drafto-factory-scenario-fallback -->";

// The factory's markers count only on a line of their own, unquoted. A
// support forward is posted as OWNER too, but it quotes every customer line
// with `> ` (ADR-0066), so a customer who pastes a marker into an email can't
// make the forward pass for a scenario.
//
// Lines are split on LF only, as support_forward_filter splits them, and lose
// one trailing CR (a body edited on the web). The patterns have no `m` flag:
// with it, `^` and `$` also match at a CR, U+2028 or U+2029 inside a line, so
// a quoted line could carry a marker past the rule.
const SCENARIO_SHA_LINE_RE = /^[ \t]*<!-- drafto-factory-scenario-sha:([0-9a-f]{40}) -->[ \t]*$/;
const SCENARIO_FALLBACK_LINE_RE = /^[ \t]*<!-- drafto-factory-scenario-fallback -->[ \t]*$/;

function bodyLines(body) {
  return body.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

// The full SHAs a comment's own scenario-sha marker lines name, in order.
function scenarioShasOf(body) {
  if (typeof body !== "string") return [];
  return bodyLines(body)
    .map((line) => SCENARIO_SHA_LINE_RE.exec(line)?.[1])
    .filter(Boolean);
}

// A comment the factory itself posted for a test scenario, real or fallback:
// OWNER (the repo is public, so anyone can paste the factory's markers into a
// comment of their own) with a scenario-sha marker line. The one predicate
// behind selectScenarioComment, selectLatestScenarioComment and
// scenarioCommentState, so the writer skip, the post-run check, the prior
// scenario and the browser runner all agree on what a scenario is.
function scenarioCommentShas(c) {
  if (!c || c.authorAssociation !== "OWNER" || typeof c.body !== "string") return [];
  return scenarioShasOf(c.body);
}

function isScenarioFallback(c) {
  return (
    typeof c?.body === "string" &&
    bodyLines(c.body).some((line) => SCENARIO_FALLBACK_LINE_RE.test(line))
  );
}

function newest(comments) {
  if (comments.length === 0) return null;
  return comments.reduce((a, b) => (String(b.createdAt) > String(a.createdAt) ? b : a));
}

// The scenario comment for exactly `headSha`, or null. Three filters, each
// load-bearing: the factory's own comment (scenarioCommentShas), the exact
// full-SHA marker (a scenario for an older commit describes code that no
// longer exists), and not the deterministic fallback (it has no steps to run).
// Newest wins, matching how the scenario writer replaces itself on a refresh.
export function selectScenarioComment(comments, headSha) {
  if (!Array.isArray(comments) || typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) {
    return null;
  }
  return newest(
    comments.filter((c) => scenarioCommentShas(c).includes(headSha) && !isScenarioFallback(c)),
  );
}

// The text of the section whose heading is at lines[start]: up to the next
// heading of level 1-3 or a factory marker line, without the heading line
// itself, trimmed; null when nothing is left.
function sectionText(lines, start) {
  let end = lines.length;
  // A web step in a note-taking app often quotes Markdown to type ("# My
  // heading" inside a fence); a heading inside a fenced block is content, not
  // the end of the section. Fences close by CommonMark's rule
  // (markdown-fence.mjs), so a quoted ```js block inside a ````md one doesn't
  // end it early.
  let fence = null;
  for (let i = start + 1; i < lines.length; i++) {
    const wasOpen = fence !== null;
    fence = fenceStep(fence, lines[i]);
    if (wasOpen || fence !== null) continue;
    if (/^#{1,3}\s/.test(lines[i]) || lines[i].trim().startsWith("<!-- drafto-factory")) {
      end = i;
      break;
    }
  }
  const text = lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
  return text || null;
}

// The body of the scenario's own `### Web` section: from that heading to the
// next heading of the same or a higher level, without the heading line itself.
// The scenario writer is told to use exactly that heading (factory-intest-
// prompt.md), so anything else means the scenario has no web steps to run.
// It is the "Web" entry of extractScenarioSections, so it reads only the
// `## Test scenario` part when the body has one: a `### Web` under "How to get
// a build" (the preview link) is build notes, not steps, and the browser
// runner must never run it as its scenario. The first such section wins.
export function extractWebSection(body) {
  return extractScenarioSections(body).find((s) => s.heading === "Web")?.text ?? null;
}

const SCENARIO_HEADING = /^##\s+Test scenario\b/i;

// Every `###` section of a scenario comment, in order: [{ heading, text }].
// The scenario writer puts one `###` heading per platform under
// `## Test scenario` (factory-intest-prompt.md), so only that part is read
// when the body has one — a `###` under "How to get a build" is not a test
// section — and the whole body when it has none. A heading counts only at the
// start of its line, the same rule that ends a section, so sections never
// overlap, and a section with no text is left out. Headings inside fenced
// blocks are content (a quoted heading neither starts nor ends a section),
// and nothing after the first factory marker line is read.
// verify-report.mjs turns the non-Web sections into the human's manual steps;
// extractWebSection hands the Web one to the browser runner.
export function extractScenarioSections(body) {
  if (typeof body !== "string") return [];
  const lines = body.split("\n");
  // Indices of lines outside fenced blocks, up to the first marker line.
  const live = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const wasOpen = fence !== null;
    fence = fenceStep(fence, lines[i]);
    if (wasOpen || fence !== null) continue;
    if (lines[i].trim().startsWith("<!-- drafto-factory")) break;
    live.push(i);
  }
  const scoped = live.some((i) => SCENARIO_HEADING.test(lines[i]));
  let inScope = !scoped;
  const sections = [];
  for (const i of live) {
    if (scoped && /^#{1,2}\s/.test(lines[i])) {
      inScope = SCENARIO_HEADING.test(lines[i]);
      continue;
    }
    if (!inScope) continue;
    const h = /^###\s+(.*\S)\s*$/.exec(lines[i]);
    if (!h) continue;
    const text = sectionText(lines, i);
    if (text) sections.push({ heading: h[1], text });
  }
  return sections;
}

// ── Incremental scenario rewrite (ADR-0082) ────────────────────────────────
// Each new head of a card used to send the scenario writer the whole PR diff
// (#794: seven runs of ~220 KB prompts, most of them for a main merge or a
// one-file fix). Now bash keeps each run's PR diff on disk
// (logs/factory/scenario/<issue>-<sha12>.diff, plus a .json with the
// platforms the scenario was written for), and the next run gets the
// factory's latest scenario plus only the files whose own patch changed since.

// The full SHA a scenario comment was written for: its last scenario-sha
// marker line (the markers close the comment), or null.
export function scenarioShaOf(body) {
  return scenarioShasOf(body).at(-1) ?? null;
}

// The factory's newest scenario comment for ANY head, or null: the same
// filters as selectScenarioComment minus the exact SHA. Never the fallback:
// it has no steps to build on.
export function selectLatestScenarioComment(comments) {
  if (!Array.isArray(comments)) return null;
  return newest(
    comments.filter((c) => scenarioCommentShas(c).length > 0 && !isScenarioFallback(c)),
  );
}

// What the issue holds for exactly `headSha`: "scenario" (a real one,
// selectScenarioComment), "fallback" (only the factory's deterministic
// fallback), or "none". Bash skips the writer on "scenario", and after a run
// posts the fallback only on "none".
export function scenarioCommentState(comments, headSha) {
  if (selectScenarioComment(comments, headSha)) return "scenario";
  if (!Array.isArray(comments) || typeof headSha !== "string") return "none";
  const fallback = comments.some(
    (c) => scenarioCommentShas(c).includes(headSha) && isScenarioFallback(c),
  );
  return fallback ? "fallback" : "none";
}

// The file a `diff --git` chunk is about, as the new side names it: the
// rename target, the `+++ b/` path, the `--- a/` path of a deleted file, or
// the header itself. Only needs to be the same key in both diffs.
function chunkPath(lines) {
  const strip = (p) => p.replace(/^"/, "").replace(/"$/, "").replace(/\t.*$/, "");
  let minus = null;
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("rename to ")) return strip(line.slice(10));
    if (line.startsWith("+++ ")) {
      const p = strip(line.slice(4));
      if (p !== "/dev/null") return p.replace(/^b\//, "");
    }
    if (line.startsWith("--- ")) minus = strip(line.slice(4));
  }
  if (minus && minus !== "/dev/null") return minus.replace(/^a\//, "");
  // No ---/+++ lines (a binary file, a mode change): `diff --git a/P b/P`.
  const rest = lines[0].slice("diff --git ".length);
  const n = (rest.length - 5) / 2;
  if (
    Number.isInteger(n) &&
    n > 0 &&
    rest === `a/${rest.slice(2, 2 + n)} b/${rest.slice(2, 2 + n)}`
  ) {
    return rest.slice(2, 2 + n);
  }
  return rest;
}

// A chunk as the PR's own change, wherever main has moved the file: hunk
// headers lose their line coordinates (a main commit above the hunk shifts
// them) but keep the function context after the closing `@@`, so the same
// lines added to another function still count as a change. The `index` line
// goes (its blob ids name the base, which a main merge changes). A binary
// chunk keeps its index line: its blob ids are the only record of the content.
const HUNK_COORDS_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

function normaliseChunk(lines) {
  const binary = lines.some((l) => l.startsWith("Binary files ") || l === "GIT binary patch");
  return lines
    .filter((l) => binary || !l.startsWith("index "))
    .map((l) => l.replace(HUNK_COORDS_RE, "@@"))
    .join("\n")
    .trimEnd();
}

// A unified diff (`gh pr diff`) split per file: path → { raw, norm }, in the
// diff's order. Text before the first `diff --git` line is ignored.
function diffByFile(text) {
  const files = new Map();
  if (typeof text !== "string") return files;
  let chunk = null;
  const flush = () => {
    if (!chunk) return;
    let key = chunkPath(chunk);
    // Two chunks for one path never happen in a git diff; keep both anyway.
    for (let i = 2; files.has(key); i++) key = `${chunkPath(chunk)} (${i})`;
    files.set(key, { raw: chunk.join("\n").trimEnd(), norm: normaliseChunk(chunk) });
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      chunk = [line];
    } else if (chunk) {
      chunk.push(line);
    }
  }
  flush();
  return files;
}

// Pure: which files' PR-own patch changed between two PR diffs of one PR (the
// one the last scenario was written from, and the current one). Each file is
// "added" (the PR didn't touch it then), "changed" (its normalised patch
// differs) or "dropped" (the PR no longer touches it). `diff` is the current
// patches of the added and changed files, in the current diff's order, and
// `lines` its line count. `droppedLines` counts the old patches of the
// dropped files: no text of theirs reaches the writer, but the scenario still
// changes by that much. A merge of main that touches nothing the PR touches
// leaves every patch as it was, so it gives an empty delta.
export function perFilePatchDelta(oldDiff, newDiff) {
  const before = diffByFile(oldDiff);
  const after = diffByFile(newDiff);
  const files = [];
  const patches = [];
  for (const [path, now] of after) {
    const then = before.get(path);
    if (then && then.norm === now.norm) continue;
    files.push({ path, status: then ? "changed" : "added" });
    patches.push(now.raw);
  }
  let droppedLines = 0;
  for (const [path, then] of before) {
    if (after.has(path)) continue;
    files.push({ path, status: "dropped" });
    droppedLines += then.raw.split("\n").length;
  }
  const diff = patches.join("\n");
  return { files, diff, lines: diff ? diff.split("\n").length : 0, droppedLines };
}

const DELTA_STATUSES = new Set(["added", "changed", "dropped"]);
const MAX_DELTA_FILES = 300;

// The delta half of decideScenarioMode's result, checked, or null (full mode).
function shapeScenarioDelta(mode) {
  if (!mode || typeof mode !== "object" || mode.mode !== "delta") return null;
  if (typeof mode.priorSha !== "string" || !/^[0-9a-f]{40}$/.test(mode.priorSha)) return null;
  const priorBody = stripFactoryMarkers(mode.priorBody);
  if (!priorBody) return null;
  const files = (Array.isArray(mode.files) ? mode.files : [])
    .filter((f) => f && typeof f.path === "string" && DELTA_STATUSES.has(f.status))
    .slice(0, MAX_DELTA_FILES)
    .map((f) => ({ path: f.path, status: f.status }));
  return {
    priorSha: mode.priorSha,
    priorBody,
    files,
    diff: typeof mode.diff === "string" ? mode.diff : "",
  };
}

// A scenario body without the factory's marker lines.
function stripFactoryMarkers(body) {
  if (typeof body !== "string") return "";
  return body
    .split("\n")
    .filter((l) => !l.trim().startsWith("<!-- drafto-factory"))
    .join("\n")
    .trim();
}

function shortReason(reason) {
  return typeof reason === "string" && reason.length <= 80 ? reason : "";
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Same platform set, webViaShared included (shapePlatforms keeps it beside
// web only).
function samePlatforms(a, b) {
  const keys = ["mobile", "desktop", "web"];
  return JSON.stringify(shapePlatforms(a, keys)) === JSON.stringify(shapePlatforms(b, keys));
}

// Pure: full or delta mode for one scenario run (ADR-0082). `readStored(sha)`
// returns { diff, platforms } for the run that wrote the scenario for <sha>,
// or null. Full mode (the long-standing one) unless every check passes: the
// switch is on, there is a current diff and a prior real scenario, fewer than
// `fullEvery` delta rounds ran since the last full one, the prior run's diff
// and platforms are on disk, the platforms are unchanged (a platform coming
// or going needs a section written from scratch), and the delta is at most
// `maxLines` lines. `reason` says which check decided it.
export function decideScenarioMode({
  enabled = true,
  headSha = "",
  comments = [],
  platforms = {},
  prDiff = "",
  readStored = () => null,
  rounds = 0,
  maxLines = 800,
  fullEvery = 4,
} = {}) {
  const full = (reason) => ({ mode: "full", reason });
  if (!enabled) return full("off");
  if (typeof prDiff !== "string" || !prDiff.trim()) return full("no-diff");
  const prior = selectLatestScenarioComment(comments);
  const priorSha = prior ? scenarioShaOf(prior.body) : null;
  if (!priorSha) return full("no-prior-scenario");
  // Bash skips the writer when the head already has its scenario, so this
  // only fires when that check couldn't read the comments: a delta against
  // itself would be empty and keep every step unchecked.
  if (priorSha === headSha) return full("prior-is-head");
  const every = positiveInt(fullEvery, 4);
  if (positiveInt(rounds, 0) >= every) return full(`full-every-${every}`);
  let stored = null;
  try {
    stored = readStored(priorSha);
  } catch {
    stored = null;
  }
  if (!stored || typeof stored.diff !== "string" || !stored.diff.trim()) {
    return full("no-stored-diff");
  }
  if (!stored.platforms || !samePlatforms(stored.platforms, platforms)) {
    return full("platforms-changed");
  }
  const delta = perFilePatchDelta(stored.diff, prDiff);
  const cap = positiveInt(maxLines, 800);
  if (delta.lines + delta.droppedLines > cap) return full(`delta-over-${cap}-lines`);
  // shapeScenarioDelta keeps at most this many entries; a longer list would
  // reach the writer cut short, with nothing saying so.
  if (delta.files.length > MAX_DELTA_FILES) return full(`delta-over-${MAX_DELTA_FILES}-files`);
  return {
    mode: "delta",
    reason: `${delta.files.length} file(s), ${delta.lines} line(s) since ${priorSha.slice(0, 12)}`,
    priorSha,
    priorBody: prior.body,
    files: delta.files,
    diff: delta.diff,
    lines: delta.lines,
  };
}

// Where bash keeps a scenario run's PR diff: <dir>/<issue>-<sha12>.diff and
// .json ({ headSha, platforms }). scenario_diff_store in factory-agent.sh
// writes the same names.
export function scenarioDiffBase(dir, issueNumber, sha) {
  return `${dir}/${issueNumber}-${sha.slice(0, 12)}`;
}

const SCENARIO_DIR_RE = /^\/(?:[^/]+\/)*logs\/factory\/scenario$/;

// readStored for decideScenarioMode, over bash's files. Null for any file
// that is missing, unreadable or for another SHA (two heads can share 12
// characters), so a doubt always means the full mode.
export function storedScenarioReader(dir, issueNumber) {
  if (
    typeof dir !== "string" ||
    !SCENARIO_DIR_RE.test(dir) ||
    dir.split("/").includes("..") ||
    !Number.isInteger(issueNumber)
  ) {
    return () => null;
  }
  return (sha) => {
    const base = scenarioDiffBase(dir, issueNumber, sha);
    try {
      const meta = JSON.parse(readFileSync(`${base}.json`, "utf8"));
      if (meta?.headSha !== sha) return null;
      return { diff: readFileSync(`${base}.diff`, "utf8"), platforms: meta.platforms };
    } catch {
      return null;
    }
  };
}

// The runner's uses (FACTORY_BROWSER_KINDS in factory-agent.sh). intest and
// verify run the same Web steps the same way; only where bash sends the
// report differs:
//   intest — the card is In Test; bash posts the report as its own comment.
//   verify — the card is in the Testing column (ADR-0053); bash posts nothing,
//            and the report becomes the Web lane of the verification report.
//   plan   — the card is in Plan Review: the planner's checks (`checks`, not a
//            scenario) on the plan-stage probe preview (plan-probe.mjs). Bash
//            folds the report into the probe's report comment.
export const BROWSER_RUN_KINDS = Object.freeze(["intest", "verify", "plan"]);

export function buildFactoryBrowserRunBundle({
  runKind = "intest",
  issue,
  comments = [],
  headSha,
  prNumber = null,
  targetUrl,
  accountFile,
  deviceId,
  nowIso,
  checks = null,
  probeId = null,
} = {}) {
  if (!BROWSER_RUN_KINDS.includes(runKind))
    throw new Error(`buildFactoryBrowserRunBundle: unknown runKind ${runKind}`);
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryBrowserRunBundle: issue.number is required");
  }
  let origin;
  try {
    origin = new URL(targetUrl).origin;
  } catch {
    throw new Error("buildFactoryBrowserRunBundle: targetUrl must be an absolute URL");
  }
  if (!/^https:\/\/drafto-[a-z0-9-]+-jakubanderwalds-projects\.vercel\.app$/.test(origin)) {
    throw new Error(`buildFactoryBrowserRunBundle: not a Drafto preview origin: ${origin}`);
  }
  if (typeof deviceId !== "string" || !deviceId) {
    throw new Error("buildFactoryBrowserRunBundle: deviceId is required");
  }
  if (runKind === "plan") {
    const text = typeof checks === "string" ? checks.trim() : "";
    return {
      kind: "factory_browser_run",
      runKind,
      issue: { number: issue.number, title: typeof issue.title === "string" ? issue.title : "" },
      headSha,
      prNumber: null,
      target: { url: `${origin}/`, origin },
      scenario: null,
      // The planner's checks are DATA: written by a model from an issue a
      // person filed, so they are enveloped like a scenario's Web steps.
      checks: text ? { checksEnveloped: envelopeBody(text, "plan-checks") } : null,
      skipReason: text ? null : "no-checks",
      account: { email: readAccountFile(accountFile).email, signInUrl: null },
      browser: { deviceId },
      qaTag: `factory-${issue.number}-probe${/^[0-9]+-([0-9]+)$/.exec(String(probeId ?? ""))?.[1] ?? String(headSha).slice(0, 7)}`,
      nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
    };
  }
  const scenario = selectScenarioComment(comments, headSha);
  const webSteps = scenario ? extractWebSection(scenario.body) : null;
  // ADR-0073: the `### Fixtures` section, which bash turns into files before
  // the session (browser-fixtures.mjs, read by code, not by the model), and
  // whether any Web step is marked `(admin)`, so bash mints the admin's link
  // only when a step needs it.
  const fixtureSection =
    scenario && webSteps
      ? extractScenarioSections(scenario.body).find((s) => /^fixtures$/i.test(s.heading.trim()))
      : null;
  return {
    kind: "factory_browser_run",
    runKind,
    issue: { number: issue.number, title: typeof issue.title === "string" ? issue.title : "" },
    headSha,
    prNumber: Number.isInteger(prNumber) ? prNumber : null,
    target: { url: `${origin}/`, origin },
    // null when there is nothing to run: bash checks this and skips the run
    // rather than spending a browser session on an empty scenario.
    scenario:
      scenario && webSteps
        ? {
            commentId: scenario.id ?? null,
            url: `https://github.com/JakubAnderwald/drafto/issues/${issue.number}#issuecomment-${scenario.id}`,
            webStepsEnveloped: envelopeBody(webSteps, "scenario-web"),
          }
        : null,
    // Why `scenario` is null, for bash (the verify lane records it as
    // `skipped:<reason>`, which the verification report reads as a sentence):
    // "no-scenario" when there is no factory scenario for this commit (none, or
    // only the fallback comment), "no-web-steps" when it has no Web section.
    skipReason: scenario ? (webSteps ? null : "no-web-steps") : "no-scenario",
    // Email only. The runner signs in by opening a one-time link that bash
    // mints after this bundle is built (browser-signin.mjs) and sets here; it
    // never gets the password, which it couldn't type on a preview anyway.
    account: { email: readAccountFile(accountFile).email, signInUrl: null },
    fixtureSpecs: fixtureSection ? fixtureSection.text : "",
    hasAdminSteps: typeof webSteps === "string" && /\(admin\)/i.test(webSteps),
    // Set by bash from its switches (ADR-0073) once it knows what this run
    // got: {uploads, js, inspect, admin}, the generated fixtures, and the
    // admin's one-time link.
    capabilities: { uploads: false, js: false, inspect: false, admin: false },
    fixtures: [],
    adminAccount: null,
    browser: { deviceId },
    qaTag: `factory-${issue.number}-${String(headSha).slice(0, 7)}`,
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// ── Verification shell lane bundle (ADR-0053) ──────────────────────────────
// The shell lane (verify-lane.mjs) runs in a fresh detached worktree of the
// PR's head with Bash, Read, Grep and Glob, and reaches the per-commit preview
// only through the `preview-curl` wrapper. It gets the factory's own scenario
// for exactly this commit (every section, enveloped: it runs the command-type
// steps and leaves `### Web` to the browser lane), the changed files, the
// platforms derived from the diff and the macOS scenario scripts it may run
// with --preflight. No issue body, no comments beyond the scenario, no diff
// (it has the worktree), and no secret of any kind: the bypass secret and the
// preview session stay in the supervisor's curl config.

const PREVIEW_ORIGIN_RE = /^https:\/\/drafto-[a-z0-9-]+-jakubanderwalds-projects\.vercel\.app$/;
const QA_TAG_RE = /^[a-z0-9][a-z0-9-]{2,60}$/;
const MAX_VERIFY_FILES = 300;

export function buildFactoryVerifyShellBundle({
  issue,
  comments = [],
  headSha,
  prNumber = null,
  platforms = {},
  files = [],
  previewOrigin = "",
  qaTag,
  preflightScripts = [],
  timeLimitMin = null,
  nowIso,
} = {}) {
  if (!issue || !Number.isInteger(issue.number)) {
    throw new Error("buildFactoryVerifyShellBundle: issue.number is required");
  }
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) {
    throw new Error("buildFactoryVerifyShellBundle: headSha must be a full 40-hex SHA");
  }
  const origin = typeof previewOrigin === "string" ? previewOrigin : "";
  if (origin && !PREVIEW_ORIGIN_RE.test(origin)) {
    throw new Error(`buildFactoryVerifyShellBundle: not a Drafto preview origin: ${origin}`);
  }
  if (typeof qaTag !== "string" || !QA_TAG_RE.test(qaTag)) {
    throw new Error("buildFactoryVerifyShellBundle: qaTag must be a short lowercase token");
  }
  const scenario = selectScenarioComment(comments, headSha);
  const sections = scenario ? extractScenarioSections(scenario.body) : [];
  const fileList = (Array.isArray(files) ? files : String(files ?? "").split("\n"))
    .map((f) => String(f ?? "").trim())
    .filter(Boolean);
  return {
    kind: "factory_verify_shell",
    issue: { number: issue.number, title: typeof issue.title === "string" ? issue.title : "" },
    headSha,
    prNumber: Number.isInteger(prNumber) ? prNumber : null,
    // Derived from the diff, like the scenario writer's: the lane checks what
    // actually changed. factory-agent.sh passes the verification variant, so
    // webViaShared can appear (see shapePlatforms).
    platforms: shapePlatforms(platforms, ["web", "mobile", "desktop"]),
    prFiles: fileList.slice(0, MAX_VERIFY_FILES),
    prFilesTruncated: fileList.length > MAX_VERIFY_FILES,
    // null when there is no OWNER scenario carrying this commit's full-SHA
    // marker (or only the fallback): the lane then runs targeted tests for the
    // changed files and says so.
    scenario: scenario
      ? {
          commentId: scenario.id ?? null,
          url: `https://github.com/JakubAnderwald/drafto/issues/${issue.number}#issuecomment-${scenario.id}`,
          sections: sections.map((s) =>
            envelopeBody(`### ${s.heading}\n\n${s.text}`, "scenario-section"),
          ),
        }
      : null,
    // The per-commit preview, reached only through `preview-curl <path>`.
    preview: origin ? { origin } : null,
    qaTag,
    preflightScripts: (Array.isArray(preflightScripts) ? preflightScripts : [])
      .map((p) => String(p ?? ""))
      .filter((p) => /^apps\/desktop\/e2e\/in-test\/scenarios\/[A-Za-z0-9._-]+\.sh$/.test(p)),
    timeLimitMin: Number.isInteger(timeLimitMin) && timeLimitMin > 0 ? timeLimitMin : null,
    nowIso: typeof nowIso === "string" ? nowIso : new Date().toISOString(),
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) throw new Error("factory-bundle: empty stdin");
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    throw new Error(`factory-bundle: invalid stdin JSON: ${err.message}`);
  }
  let bundle;
  if (input.kind === "factory_plan") {
    bundle = buildFactoryPlanBundle({
      issue: input.issue,
      comments: input.comments,
      config: input.config,
      repo: input.repo,
      nowIso: input.nowIso,
      replan: input.replan,
      probe: input.probe,
    });
  } else if (input.kind === "factory_implement") {
    bundle = buildFactoryImplementBundle({
      issue: input.issue,
      approvedPlan: input.approvedPlan,
      comments: input.comments,
      revisionComments: input.revisionComments,
      screenshotSources: input.screenshotSources,
      replyMarkers: input.replyMarkers,
      replyDir: input.replyDir,
      priorPr: input.priorPr,
      attempts: input.attempts,
      migrations: input.migrations,
      adr: input.adr,
      config: input.config,
      repo: input.repo,
      nowIso: input.nowIso,
    });
  } else if (input.kind === "factory_watch") {
    bundle = buildFactoryWatchBundle({
      issue: input.issue,
      approvedPlan: input.approvedPlan,
      priorPr: input.priorPr,
      ciSummary: input.ciSummary,
      unresolvedComments: input.unresolvedComments,
      reviewThreads: input.reviewThreads,
      mergeConflict: input.mergeConflict,
      comments: input.comments,
      screenshotSources: input.screenshotSources,
      attempts: input.attempts,
      config: input.config,
      repo: input.repo,
      nowIso: input.nowIso,
    });
  } else if (input.kind === "factory_intest") {
    // `scenario` (ADR-0082): { enabled, rounds, maxLines, fullEvery, diffDir }
    // from bash's knobs and state. The mode is decided here, where the stored
    // diffs can be read; the builder itself stays pure. Without it, full mode.
    const s = input.scenario;
    const scenarioMode =
      s && typeof s === "object"
        ? decideScenarioMode({
            enabled: s.enabled === true,
            rounds: s.rounds,
            maxLines: s.maxLines,
            fullEvery: s.fullEvery,
            headSha: input.headSha,
            comments: input.screenshotSources,
            platforms: input.platforms,
            prDiff: input.prDiff,
            readStored: storedScenarioReader(s.diffDir, input.issue?.number),
          })
        : null;
    bundle = buildFactoryInTestBundle({
      scenarioMode,
      stage: input.stage,
      deviceLane: input.deviceLane,
      issue: input.issue,
      approvedPlan: input.approvedPlan,
      priorPr: input.priorPr,
      prDiff: input.prDiff,
      prFiles: input.prFiles,
      platforms: input.platforms,
      previewUrl: input.previewUrl,
      advisory: input.advisory,
      crCoverageNote: input.crCoverageNote,
      betaDispatch: input.betaDispatch,
      headSha: input.headSha,
      comments: input.comments,
      screenshotSources: input.screenshotSources,
      config: input.config,
      repo: input.repo,
      nowIso: input.nowIso,
    });
  } else if (input.kind === "factory_review") {
    bundle = buildFactoryReviewBundle({
      issue: input.issue,
      approvedPlan: input.approvedPlan,
      priorPr: input.priorPr,
      prDiff: input.prDiff,
      prFiles: input.prFiles,
      prFileStats: input.prFileStats,
      headSha: input.headSha,
      config: input.config,
      repo: input.repo,
      nowIso: input.nowIso,
    });
  } else if (input.kind === "factory_browser_run") {
    bundle = buildFactoryBrowserRunBundle({
      runKind: input.runKind,
      issue: input.issue,
      comments: input.comments,
      headSha: input.headSha,
      prNumber: input.prNumber,
      targetUrl: input.targetUrl,
      accountFile: input.accountFile,
      deviceId: input.deviceId,
      nowIso: input.nowIso,
      checks: input.checks,
      probeId: input.probeId,
    });
  } else if (input.kind === "factory_verify_shell") {
    bundle = buildFactoryVerifyShellBundle({
      issue: input.issue,
      comments: input.comments,
      headSha: input.headSha,
      prNumber: input.prNumber,
      platforms: input.platforms,
      files: input.files,
      previewOrigin: input.previewOrigin,
      qaTag: input.qaTag,
      preflightScripts: input.preflightScripts,
      timeLimitMin: input.timeLimitMin,
      nowIso: input.nowIso,
    });
  } else {
    // Fail fast on typos / future kinds — the bash side always sets `kind`.
    throw new Error(`factory-bundle: unknown kind: ${input.kind}`);
  }
  process.stdout.write(JSON.stringify(bundle, null, 2) + "\n");
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(JSON.stringify({ error: err.message }) + "\n");
    process.exit(1);
  });
}
