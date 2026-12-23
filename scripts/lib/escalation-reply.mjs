#!/usr/bin/env node
// Escalation emails: what support-agent.sh runs before and after the operator
// sees one (ADR-0126). Rules live in escalation.mjs; this file does the IO.
//
//   prepare --state-file <path> --message-file <path>
//     stdin: an inbound_thread bundle. Writes the customer's text to
//     --message-file and prints {code}. The runner exports both, and
//     `zoho-cli send` adds them to the escalation email.
//
//   handle --state-file <path> --admin-email <addr> --support-email <addr>
//     stdin: the list-pending entry of a reply to an escalation email. Acts on
//     "done" / "spam", or emails the operator that nothing changed. No model
//     sees the reply. Prints {action, closed}: `closed` lists the message ids it
//     finished. "not-a-reply" means the mail only looks like one (someone else
//     sent it) and is ordinary support mail. A Zoho failure exits non-zero and
//     leaves the reply unlabelled, so the next tick retries it.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REPLY_LABELS,
  clearCooldown,
  codeFromSubject,
  findEscalation,
  isEscalationReply,
  issueEscalationCode,
  latestCustomerMessage,
  messageText,
  parseReplyCommand,
  recordHandledReply,
  unwrapEmail,
  wasReplyHandled,
} from "./escalation.mjs";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { isAutoReplyableEnvelope } from "./policy.mjs";
import { loadState, saveState } from "./state.mjs";
import * as zohoCli from "./zoho-cli.mjs";

const REPLY_DONE_LABEL = "Drafto/Support/Resolved";

function clarification(escalation, supportEmail) {
  const why = escalation
    ? 'I act only on a reply that says just "done" (close it) or "spam" (mark it as spam).'
    : "I couldn't match your reply to an open escalation: its code is missing or older than 90 days.";
  return [
    "Nothing changed, and your message was not sent to the customer.",
    "",
    why,
    "",
    `To answer the customer, write to them from ${supportEmail} in Zoho.`,
    "",
  ].join("\n");
}

async function sendClarification(zoho, { messageId, subject, to, body }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drafto-escalation-"));
  try {
    const bodyFile = path.join(dir, "body.txt");
    await fs.writeFile(bodyFile, body, { mode: 0o600 });
    await zoho.replyToMessage(messageId, bodyFile, { to, subject });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Label the escalated message and the older ones on its thread. A message that
// arrived after the escalation email stays unlabelled, so the agent still
// picks it up.
async function closeEscalation(zoho, { messageId, threadId }, label) {
  const ids = new Set([messageId]);
  if (threadId) {
    const messages = await zoho.getThread(threadId);
    const target = messages.find((m) => String(m.messageId ?? m.id) === messageId);
    const cutoff = target ? zoho.receivedMs(target) : 0;
    for (const m of messages) {
      const at = zoho.receivedMs(m);
      if (at > 0 && at <= cutoff && m.folderId === target.folderId) {
        ids.add(String(m.messageId ?? m.id));
      }
    }
  }
  for (const id of ids) await zoho.addMessageLabel(id, label);
  return [...ids];
}

export async function handleReply(
  entry,
  { stateFile, adminEmail, supportEmail, zoho = zohoCli, nowIso = new Date().toISOString() },
) {
  if (!isEscalationReply(entry, adminEmail)) return { action: "not-a-reply", closed: [] };
  const messageId = entry.messageId ?? entry.id;
  if (!messageId || !entry.folderId) throw new Error("entry has no messageId or folderId");
  const finish = async (action, closed = []) => {
    await zoho.addMessageLabel(messageId, REPLY_DONE_LABEL);
    return { action, closed };
  };

  const state = await loadState(stateFile);
  if (wasReplyHandled(state, messageId)) return finish("already-handled");

  // An out-of-office reply gets no answer, or the two would mail each other forever.
  const envelope = isAutoReplyableEnvelope(await zoho.getHeaders(entry.folderId, messageId));
  if (!envelope.ok) return finish("ignored-automatic");

  const escalation = findEscalation(state, codeFromSubject(entry.subject), nowIso);
  const text = unwrapEmail(await zoho.getContent(entry.folderId, messageId));
  const command = parseReplyCommand(text, { supportEmail, adminEmail });

  let closed = [];
  if (escalation && command) {
    closed = await closeEscalation(zoho, escalation, REPLY_LABELS[command]);
    clearCooldown(state, escalation);
  } else {
    // Always to the configured admin, never to the reply's own From address.
    await sendClarification(zoho, {
      messageId,
      subject: entry.subject,
      to: adminEmail,
      body: clarification(escalation, supportEmail),
    });
  }
  // Saved before labelling, so a failed label can't send the clarification twice.
  recordHandledReply(state, messageId, nowIso);
  await saveState(state, stateFile);
  return finish(escalation && command ? command : "clarified", closed);
}

export async function prepareEscalation(bundle, { stateFile, messageFile, nowIso }) {
  const latest = latestCustomerMessage(bundle);
  await fs.writeFile(messageFile, messageText(latest), { mode: 0o600 });
  const state = await loadState(stateFile);
  const code = issueEscalationCode(state, {
    messageId: latest?.messageId ?? latest?.id,
    threadId: bundle?.thread?.threadId,
    nowIso,
  });
  await saveState(state, stateFile);
  return { code };
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function required(flags, name) {
  if (!flags[name]) throw new Error(`--${name} required`);
  return flags[name];
}

async function main(argv) {
  const [sub, ...rest] = argv;
  const { flags } = parseFlags(rest);
  const stateFile = required(flags, "state-file");
  switch (sub) {
    case "prepare":
      return prepareEscalation(await readStdinJson(), {
        stateFile,
        messageFile: required(flags, "message-file"),
      });
    case "handle":
      return handleReply(await readStdinJson(), {
        stateFile,
        adminEmail: required(flags, "admin-email"),
        supportEmail: required(flags, "support-email"),
      });
    default:
      throw new Error(`Unknown subcommand: ${sub}`);
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (err) => {
      process.stderr.write(`${JSON.stringify({ error: err.message })}\n`);
      process.exit(1);
    },
  );
}
