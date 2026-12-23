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

export function isEscalationReply({ subject, fromAddress } = {}, adminEmail) {
  const admin = bareAddress(adminEmail);
  return (
    admin !== "" &&
    bareAddress(fromAddress) === admin &&
    String(subject ?? "").includes(ESCALATION_SUBJECT_PREFIX)
  );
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
  /^(sent from|get outlook|wysłane z|wysłano z)\b/iu,
  /^(Reply "done" to close this|A support thread has been escalated)/,
];

// The words the operator typed, or null when they aren't exactly one known
// command. Reading stops at the quoted email or the signature. A line naming
// either address counts as one of those: every client's "On … wrote:" line has
// support@'s address, and the operator's signature has their own but no `--`
// separator. Any other text means "not a command", so words meant for a
// customer are never taken as "done".
export function parseReplyCommand(text, { supportEmail, adminEmail } = {}) {
  const addresses = [supportEmail, adminEmail].map(bareAddress).filter(Boolean);
  const typed = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(/[\u200b\u00a0]/gu, " ").trim();
    const lower = line.toLowerCase();
    if (TRAILER_RES.some((re) => re.test(line)) || addresses.some((a) => lower.includes(a))) break;
    if (line) typed.push(lower);
  }
  if (typed.length !== 1) return null;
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

// The cooldown that spaces out reminders also delays new mail on the same
// thread, so closing an escalation ends it.
export function clearCooldown(state, { threadId, messageId }) {
  const entry = state.threads?.[threadId ?? messageId];
  if (entry) entry.lastAdminNotificationAt = null;
}
