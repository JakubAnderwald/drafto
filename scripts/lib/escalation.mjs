// Pure rules for escalation emails and the operator's one-word replies to them
// (ADR-0126). No IO: escalation-reply.mjs does the Zoho calls and state writes.
//
// Each escalation email carries `[ref:<code>]` in its subject. The code is
// random and kept in support-state.json, so a reply with a forged From address
// can't close anything: only someone who received the email knows the code. It
// sits in the subject because every mail client keeps the subject in a reply,
// while some drop the quoted text.

import { randomBytes } from "node:crypto";

export const ESCALATION_SUBJECT_PREFIX = "[Drafto Support] NeedsHuman:";
export const ESCALATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// Replies without a valid code are answered this often per 24h. Anyone can
// forge one, so an unlimited answer would let them flood the operator.
export const UNKNOWN_CODE_ANSWER_CAP = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const CODE_RE = /^[0-9a-f]{16}$/;
const REF_RE = /\[ref:([0-9a-f]{16})\]/g;

// What each reply word does to the original message.
export const REPLY_LABELS = {
  done: "Drafto/Support/Resolved",
  spam: "Drafto/Support/Spam",
};

export function isEscalationCode(code) {
  return typeof code === "string" && CODE_RE.test(code);
}

// The last ref wins: the code goes at the end of the subject, after the
// customer's own subject, which could contain a made-up one.
export function codeFromSubject(subject) {
  const refs = [...String(subject ?? "").matchAll(REF_RE)];
  return refs.length > 0 ? refs[refs.length - 1][1] : null;
}

function bareAddress(value) {
  const raw = String(value ?? "");
  return (raw.match(/<([^<>]+)>/)?.[1] ?? raw).trim().toLowerCase();
}

export function isFromAdmin(fromAddress, adminEmail) {
  const admin = bareAddress(adminEmail);
  return admin !== "" && bareAddress(fromAddress) === admin;
}

export function hasEscalationSubject(subject) {
  return String(subject ?? "").includes(ESCALATION_SUBJECT_PREFIX);
}

// Add the reply instructions, the code and the customer's full message to the
// email the agent wrote. Done here, not by the model, so the message is
// verbatim and the instructions appear only when a reply would work.
export function composeEscalationEmail({ subject, body, code, message }) {
  const hasCode = isEscalationCode(code);
  const intro = hasCode
    ? 'Reply "done" to close this, or "spam" to mark it as spam.\n' +
      "Your reply goes to the support agent, never to the customer.\n\n"
    : "";
  const quoted = String(message ?? "").trim() || "(text unavailable, open it in Zoho)";
  return {
    subject: hasCode ? `${subject} [ref:${code}]` : subject,
    body: `${intro}${String(body).trimEnd()}\n\nMessage:\n${quoted}\n`,
  };
}

export function unwrapEmail(content) {
  return String(content ?? "")
    .replace(/^<email>/, "")
    .replace(/<\/email>$/, "");
}

// The newest message on the thread that support@ did not send itself.
export function latestCustomerMessage(bundle) {
  const own = bareAddress(bundle?.config?.oauthUserEmail);
  return (bundle?.thread?.messages ?? []).filter((m) => bareAddress(m?.fromAddress) !== own).at(-1);
}

export function messageText(message) {
  if (typeof message?.content === "string") return unwrapEmail(message.content);
  return message?.summary
    ? `${message.summary}\n[preview only: the full text could not be read]`
    : "";
}

const TRAILER_RES = [
  /^>/,
  /^--$/,
  /^_{5,}$/,
  /^-{2,}\s*(original message|forwarded message)/i,
  /^(sent from (my|outlook|gmail|mail)|get outlook|wysłane z|wysłano z)\b/iu,
  /^(reply "done" to close this|a support thread has been escalated)/,
];

// A client's line above the quote: "On <date>, … <support@…> wrote:" in English
// or Polish, or a "From:" header line. An address and a colon alone aren't
// enough: "ask support@…:" is an instruction.
function isAttribution(line, supportEmail) {
  const support = bareAddress(supportEmail);
  if (support === "" || !line.includes(support)) return false;
  return /^(from|od):/.test(line) || /\d.*(wrote|napisa).*:$|(wrote|napisa).*\d.*:$/u.test(line);
}

// The operator's signature has no `--` separator: it is one line with their own
// address, alone or between bars ("Name | address | phone").
function isSignature(line, adminEmail) {
  const admin = bareAddress(adminEmail);
  return admin !== "" && line.includes(admin) && (line === admin || line.includes("|"));
}

// In a plain-text reply the quoted lines start with ">", so text typed below
// them can be told apart. In HTML mail it can't, and isn't read.
function hasTextBelowQuote(lines) {
  const rest = lines.filter(Boolean);
  return rest[0]?.startsWith(">") === true && rest.some((line) => !line.startsWith(">"));
}

// The word the operator typed, or null unless it is exactly one known command
// above the signature and the quoted email. Any other text means "not a
// command", so words meant for a customer are never taken as "done".
export function parseReplyCommand(text, { supportEmail, adminEmail } = {}) {
  const lines = String(text ?? "")
    .split("\n")
    .map((raw) =>
      raw
        .replace(/[\u200b\u00a0]/gu, " ")
        .trim()
        .toLowerCase(),
    );
  const end = lines.findIndex(
    (line) =>
      TRAILER_RES.some((re) => re.test(line)) ||
      isAttribution(line, supportEmail) ||
      isSignature(line, adminEmail),
  );
  const typed = (end === -1 ? lines : lines.slice(0, end)).filter(Boolean);
  if (typed.length !== 1) return null;
  if (end !== -1) {
    const quoteStart = lines[end].startsWith(">") ? end : end + 1;
    if (hasTextBelowQuote(lines.slice(quoteStart))) return null;
  }
  const word = typed[0].replace(/^["'„”“]+|["'„”“.!]+$/gu, "");
  return Object.hasOwn(REPLY_LABELS, word) ? word : null;
}

function prune(entries, isoOf, nowIso) {
  const now = Date.parse(nowIso);
  return Object.fromEntries(
    Object.entries(entries ?? {}).filter(([, v]) => now - Date.parse(isoOf(v)) < ESCALATION_TTL_MS),
  );
}

function pruned(state, nowIso) {
  state.escalations = {
    codes: prune(state.escalations?.codes, (v) => v?.issuedAt, nowIso),
    handledReplies: prune(state.escalations?.handledReplies, (v) => v, nowIso),
    unknownCodeAnswers: (state.escalations?.unknownCodeAnswers ?? []).filter(
      (at) => Date.parse(nowIso) - Date.parse(at) < DAY_MS,
    ),
  };
  return state.escalations;
}

// One code per customer message, reused by the daily reminders, so a reply to
// any of them works. A new customer message gets its own code: "done" on an
// older email must not close a message the operator hasn't seen.
export function issueEscalationCode(
  state,
  { messageId, threadId = null, nowIso = new Date().toISOString() },
) {
  if (!messageId) throw new Error("messageId required");
  const { codes } = pruned(state, nowIso);
  const known = Object.entries(codes).find(([, v]) => v.messageId === String(messageId));
  const code = known?.[0] ?? randomBytes(8).toString("hex");
  codes[code] = {
    messageId: String(messageId),
    threadId: threadId ? String(threadId) : null,
    issuedAt: nowIso,
  };
  return code;
}

export function findEscalation(state, code, nowIso = new Date().toISOString()) {
  const { codes } = pruned(state, nowIso);
  return isEscalationCode(code) && Object.hasOwn(codes, code) ? codes[code] : null;
}

export function wasReplyHandled(state, messageId) {
  return Object.hasOwn(state.escalations?.handledReplies ?? {}, String(messageId));
}

export function recordHandledReply(state, messageId, nowIso = new Date().toISOString()) {
  pruned(state, nowIso).handledReplies[String(messageId)] = nowIso;
}

// Whether a reply without a valid code may still be answered. Counts it if so.
export function takeUnknownCodeAnswer(state, nowIso = new Date().toISOString()) {
  const { unknownCodeAnswers } = pruned(state, nowIso);
  if (unknownCodeAnswers.length >= UNKNOWN_CODE_ANSWER_CAP) return false;
  unknownCodeAnswers.push(nowIso);
  return true;
}

// The cooldown that spaces out reminders also delays new mail on the same
// thread, so closing an escalation ends it. Not when a newer message on the
// thread was escalated since: the cooldown is that one's by then.
export function clearCooldown(state, { threadId, messageId, issuedAt }) {
  const superseded = Object.values(state.escalations?.codes ?? {}).some(
    (v) =>
      threadId && v.threadId === threadId && v.messageId !== messageId && v.issuedAt > issuedAt,
  );
  const entry = state.threads?.[threadId ?? messageId];
  if (entry && !superseded) entry.lastAdminNotificationAt = null;
}
