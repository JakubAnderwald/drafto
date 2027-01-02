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
//     finished. "retry" is a close that failed part-way. "not-a-reply" means the mail only
//     looks like one (no valid code, not from the admin) and is ordinary mail. A Zoho failure exits non-zero and
//     leaves the reply unlabelled, so the next tick retries it.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REPLY_LABELS,
  clearCooldown,
  codeFromSubject,
  findEscalation,
  hasEscalationSubject,
  isFromAdmin,
  issueEscalationCode,
  latestCustomerMessage,
  messageText,
  parseReplyCommand,
  recordHandledReply,
  takeUnknownCodeAnswer,
  wasReplyHandled,
} from "./escalation.mjs";
import { isMainModule } from "./is-main.mjs";
import { parseFlags } from "./parse-flags.mjs";
import { isAutoReplyableEnvelope } from "./policy.mjs";
import { loadState, saveState } from "./state.mjs";
import * as zohoCli from "./zoho-cli.mjs";

const REPLY_DONE_LABEL = "Drafto/Support/Resolved";

const CLARIFICATIONS = {
  unclear: 'I act only on a reply that says just "done" (close it) or "spam" (mark it as spam).',
  "unknown-code":
    "I couldn't match your reply to an open escalation: its code is missing or older than 90 days.",
  "wrong-sender":
    "The reply came from another address. I act only on replies from the address this email went to.",
};

function clarification(reason, supportEmail) {
  return [
    "Nothing changed, and your message was not sent to the customer.",
    "",
    CLARIFICATIONS[reason],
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

// The escalated message and the older ones on its thread. A message that
// arrived after the escalation email is left out, so the agent still picks it up.
async function messagesToClose(zoho, { messageId, threadId }) {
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
  return [...ids];
}

// Change a fresh copy: the Zoho calls take seconds, and an operator's state-cli
// command may have written the file meanwhile.
async function updateState(stateFile, change) {
  const state = await loadState(stateFile);
  const result = change(state);
  await saveState(state, stateFile);
  return result;
}

export async function handleReply(
  entry,
  { stateFile, adminEmail, supportEmail, zoho = zohoCli, nowIso = new Date().toISOString() },
) {
  const state = await loadState(stateFile);
  const escalation = findEscalation(state, codeFromSubject(entry.subject), nowIso);
  const fromAdmin = isFromAdmin(entry.fromAddress, adminEmail);
  // A valid code from another address is still a reply to our email, most
  // likely the operator's second account. It quotes the customer's message, so
  // it must not reach Claude either.
  if (!escalation && !(fromAdmin && hasEscalationSubject(entry.subject)))
    return { action: "not-a-reply", closed: [] };

  const messageId = entry.messageId ?? entry.id;
  if (!messageId || !entry.folderId) throw new Error("entry has no messageId or folderId");
  const finish = async (action, closed = []) => {
    await zoho.addMessageLabel(messageId, REPLY_DONE_LABEL);
    return { action, closed };
  };
  if (wasReplyHandled(state, messageId)) return finish("already-handled");

  // An out-of-office reply gets no answer, or the two would mail each other forever.
  const envelope = isAutoReplyableEnvelope(await zoho.getHeaders(entry.folderId, messageId));
  if (!envelope.ok) return finish("ignored-automatic");

  const text = await zoho.getMessageText(entry.folderId, messageId);
  const command = parseReplyCommand(text, { supportEmail, adminEmail });

  if (escalation && fromAdmin && command) {
    const closed = await messagesToClose(zoho, escalation);
    try {
      for (const id of closed) await zoho.addMessageLabel(id, REPLY_LABELS[command]);
      await updateState(stateFile, (fresh) => {
        clearCooldown(fresh, escalation);
        recordHandledReply(fresh, messageId, nowIso);
      });
      return await finish(command, closed);
    } catch (err) {
      // The runner's listing is older than this reply. It needs the ids even
      // now, or it would hand a message just closed back to Claude.
      return { action: "retry", closed, error: err.message };
    }
  }

  const reason = !escalation ? "unknown-code" : !fromAdmin ? "wrong-sender" : "unclear";
  // Counted before sending, so a crash in between can't lift the cap.
  const answer =
    escalation !== null ||
    (await updateState(stateFile, (fresh) => takeUnknownCodeAnswer(fresh, nowIso)));
  if (answer) {
    // Always to the configured admin, never to the reply's own From address.
    await sendClarification(zoho, {
      messageId,
      subject: entry.subject,
      to: adminEmail,
      body: clarification(reason, supportEmail),
    });
  }
  // Saved before labelling, so a failed label can't send the clarification twice.
  await updateState(stateFile, (fresh) => recordHandledReply(fresh, messageId, nowIso));
  return finish(answer ? `clarified-${reason}` : "unknown-code-capped");
}

export async function prepareEscalation(
  bundle,
  { stateFile, messageFile, zoho = zohoCli, nowIso },
) {
  const latest = latestCustomerMessage(bundle);
  const messageId = latest?.messageId ?? latest?.id;
  // Read again: the bundle's copy is capped for the model.
  let text;
  try {
    text = await zoho.getMessageText(latest?.folderId, messageId);
  } catch (err) {
    process.stderr.write(`full message unavailable, using the bundle's: ${err.message}\n`);
    text = messageText(latest);
  }
  await fs.writeFile(messageFile, text, { mode: 0o600 });
  // No customer message on the thread: nothing for a reply to close.
  if (!messageId) return { code: null };
  const threadId = bundle?.thread?.threadId;
  const code = await updateState(stateFile, (state) =>
    issueEscalationCode(state, { messageId, threadId, nowIso }),
  );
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
