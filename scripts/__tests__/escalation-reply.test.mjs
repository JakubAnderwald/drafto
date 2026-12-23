import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ESCALATION_TTL_MS,
  codeFromSubject,
  composeEscalationEmail,
  findEscalation,
  UNKNOWN_CODE_ANSWER_CAP,
  isFromAdmin,
  issueEscalationCode,
  parseReplyCommand,
} from "../lib/escalation.mjs";
import { handleReply, prepareEscalation } from "../lib/escalation-reply.mjs";
import { htmlToText } from "../lib/email-text.mjs";
import { emptyState, loadState, saveState } from "../lib/state.mjs";

const ADMIN = "admin@example.com";
const SUPPORT = "support@drafto.eu";
const NOW = "2026-12-23T12:00:00.000Z";
const SUBJECT = "Re: [Drafto Support] NeedsHuman: Hello";
const addresses = { supportEmail: SUPPORT, adminEmail: ADMIN };

// The HTML Zoho returns for a Gmail reply: prefixed classes, an untagged
// signature with no "--", and a localised attribution line.
function gmailReply(typed) {
  return (
    `<div><div dir="auto"><div>${typed}</div><div><br></div><div><div dir="ltr">\n\n` +
    `<p><span><b>Ann Admin </b>| <a href="mailto:${ADMIN}"><span>${ADMIN}</span></a>&nbsp;| +48 123</span></p></div></div></div><br>` +
    `<div class="x_1gmail_quote"><div dir="ltr" class="x_1gmail_attr">śr., 23 gru 2026 o 09:23 &lt;<a href="mailto:${SUPPORT}">${SUPPORT}</a>&gt; napisał(a):<br></div>` +
    `<blockquote class="x_1gmail_quote">Reply "done" to close this, or "spam" to mark it as spam.<br></blockquote></div></div>`
  );
}
const parse = (text) => parseReplyCommand(text, addresses);
const parseHtml = (typed) => parse(htmlToText(gmailReply(typed)));

describe("parseReplyCommand", () => {
  it("reads a command from a real Gmail reply shape, signature and quote included", () => {
    assert.equal(parseHtml("done"), "done");
    assert.equal(parseHtml("Spam."), "spam");
    assert.equal(parseHtml("„Done”"), "done");
  });

  it("stops at other clients' signatures and quotes", () => {
    for (const tail of ["--\nAnn", "Sent from my iPhone", "Wysłane z iPhone'a", "> done"]) {
      assert.equal(parse(`done\n\n${tail}`), "done", tail);
    }
  });

  it("refuses anything that isn't exactly one command", () => {
    for (const typed of [
      "done, thanks",
      "not spam",
      "Please tell them it is fixed",
      "",
      "toString",
    ]) {
      assert.equal(parseHtml(typed), null, typed);
    }
    assert.equal(parse("done\nTell them it ships on Monday"), null);
    assert.equal(parse(`done\nbut first write to them from ${SUPPORT} that it ships`), null);
    assert.equal(parse(`done\nand copy ${ADMIN} on it`), null);
    assert.equal(parse(`done\nPlease ask ${SUPPORT}:\nHas the fix shipped?`), null);
    assert.equal(parse("done\nSent from the wrong account, please redo"), null);
  });

  it("sees text typed below a plain-text quote", () => {
    const quoted = `done\n\nOn 23 Dec 2026, ${SUPPORT} wrote:\n> Reason: x\n>\n> Message`;
    assert.equal(parse(quoted), "done");
    assert.equal(parse(`${quoted}\n\nTell them it ships Monday`), null);
  });

  it("never reads the command words out of the quoted instructions", () => {
    assert.equal(parse('Reply "done" to close this, or "spam" to mark it as spam.'), null);
  });
});

describe("reply code", () => {
  it("adds instructions, code and the full message at the end", () => {
    const code = "0123456789abcdef";
    const message = "long ".repeat(3000).trim();
    const mail = composeEscalationEmail({ subject: "S", body: "Reason: x\n", code, message });
    assert.equal(mail.subject, `S [ref:${code}]`);
    assert.match(mail.body, /^Reply "done"/);
    assert.ok(mail.body.endsWith(`Reason: x\n\nMessage:\n${message}\n`));
  });

  it("omits the reply instructions when there is no code", () => {
    const mail = composeEscalationEmail({ subject: "S", body: "b", code: "", message: "" });
    assert.equal(mail.subject, "S");
    assert.doesNotMatch(mail.body, /Reply "done"/);
    assert.match(mail.body, /text unavailable/);
  });

  it("takes the last code, so one in the customer's subject can't replace ours", () => {
    assert.equal(
      codeFromSubject("Re: x [ref:aaaaaaaaaaaaaaaa] [ref:bbbbbbbbbbbbbbbb]"),
      "bbbbbbbbbbbbbbbb",
    );
    assert.equal(codeFromSubject("Re: x"), null);
  });

  it("is reused for reminders, new for a new message, and expires", () => {
    const state = emptyState();
    const a = issueEscalationCode(state, { messageId: "M1", nowIso: NOW });
    assert.equal(issueEscalationCode(state, { messageId: "M1", nowIso: NOW }), a);
    assert.notEqual(issueEscalationCode(state, { messageId: "M2", nowIso: NOW }), a);
    const late = new Date(Date.parse(NOW) + ESCALATION_TTL_MS).toISOString();
    assert.equal(findEscalation(state, a, late), null);
  });
});

describe("isFromAdmin", () => {
  it("needs the admin's exact address", () => {
    assert.equal(isFromAdmin(`Ann <${ADMIN.toUpperCase()}>`, ADMIN), true);
    assert.equal(isFromAdmin(`x${ADMIN}`, ADMIN), false);
    assert.equal(isFromAdmin("", ""), false);
  });
});

describe("handleReply", () => {
  let dir;
  let stateFile;
  let labels;
  let sent;
  const dirs = [];
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "escalation-test-"));
    dirs.push(dir);
    stateFile = path.join(dir, "state.json");
    labels = [];
    sent = [];
  });
  after(() => Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }))));

  function fakeZoho(typed, overrides = {}) {
    return {
      getHeaders: async () => ({}),
      getMessageText: async () => htmlToText(gmailReply(typed)),
      getThread: async () => [],
      receivedMs: (m) => Number(m.receivedTime ?? 0),
      addMessageLabel: async (id, label) => labels.push(`${id} ${label.split("/").at(-1)}`),
      replyToMessage: async (id, file, opts) =>
        sent.push({ id, ...opts, body: await fs.readFile(file, "utf8") }),
      ...overrides,
    };
  }
  async function escalate(messageId = "M1", threadId = null) {
    const state = await loadState(stateFile);
    const code = issueEscalationCode(state, { messageId, threadId, nowIso: NOW });
    state.threads[threadId ?? messageId] = { autoReplies: [], lastAdminNotificationAt: NOW };
    await saveState(state, stateFile);
    return code;
  }
  const run = (code, zoho, fromAddress = ADMIN) =>
    handleReply(
      { messageId: "R1", folderId: "IN", fromAddress, subject: `${SUBJECT} [ref:${code}]` },
      { stateFile, ...addresses, zoho, nowIso: NOW },
    );

  it("done: resolves the message and the reply, ends the cooldown, sends nothing", async () => {
    const code = await escalate();
    assert.deepEqual(await run(code, fakeZoho("done")), { action: "done", closed: ["M1"] });
    assert.deepEqual(labels, ["M1 Resolved", "R1 Resolved"]);
    assert.equal(sent.length, 0);
    assert.equal((await loadState(stateFile)).threads.M1.lastAdminNotificationAt, null);
  });

  it("still works when the operator edited the subject but kept the code", async () => {
    const entry = {
      messageId: "R1",
      folderId: "IN",
      fromAddress: ADMIN,
      subject: `Re: Fixed [ref:${await escalate()}]`,
    };
    const opts = { stateFile, ...addresses, zoho: fakeZoho("done"), nowIso: NOW };
    assert.equal((await handleReply(entry, opts)).action, "done");
  });

  it("closing an older message keeps a newer escalation's cooldown", async () => {
    const old = await escalate("M1", "T1");
    const state = await loadState(stateFile);
    const later = new Date(Date.parse(NOW) + 1000).toISOString();
    issueEscalationCode(state, { messageId: "M2", threadId: "T1", nowIso: later });
    await saveState(state, stateFile);
    await run(old, fakeZoho("done"));
    assert.equal((await loadState(stateFile)).threads.T1.lastAdminNotificationAt, NOW);
  });

  it("keeps a state change made while it was talking to Zoho", async () => {
    const code = await escalate();
    const zoho = fakeZoho("done", {
      getMessageText: async () => {
        const other = await loadState(stateFile);
        other.issues["7"] = { zohoSubject: "repaired" };
        await saveState(other, stateFile);
        return "done";
      },
    });
    await run(code, zoho);
    assert.equal((await loadState(stateFile)).issues["7"].zohoSubject, "repaired");
  });

  it("spam: labels the message Spam", async () => {
    assert.deepEqual(await run(await escalate(), fakeZoho("spam")), {
      action: "spam",
      closed: ["M1"],
    });
    assert.deepEqual(labels, ["M1 Spam", "R1 Resolved"]);
  });

  it("closes a thread up to the escalated message, never a newer one", async () => {
    const thread = [
      { messageId: "M3", folderId: "IN", receivedTime: "300" },
      { messageId: "M2", folderId: "IN", receivedTime: "200" },
      { messageId: "S1", folderId: "SENT", receivedTime: "150" },
      { messageId: "M1", folderId: "IN", receivedTime: "100" },
    ];
    const code = await escalate("M2", "T1");
    await run(code, fakeZoho("done", { getThread: async () => thread }));
    assert.deepEqual(labels.sort(), ["M1 Resolved", "M2 Resolved", "R1 Resolved"]);
  });

  it("other text: changes nothing and tells the admin", async () => {
    const code = await escalate();
    const result = await run(code, fakeZoho("Tell them it ships Monday"));
    assert.deepEqual(result, { action: "clarified-unclear", closed: [] });
    assert.deepEqual(labels, ["R1 Resolved"]);
    assert.equal(sent[0].to, ADMIN);
    assert.match(sent[0].body, /not sent to the customer/);
    assert.match(sent[0].subject, new RegExp(code));
  });

  it("an unknown code closes nothing, so a forged From address is useless", async () => {
    await escalate();
    assert.deepEqual(await run("ffffffffffffffff", fakeZoho("done")), {
      action: "clarified-unknown-code",
      closed: [],
    });
    assert.deepEqual(labels, ["R1 Resolved"]);
    assert.match(sent[0].body, /couldn't match/);
  });

  it("an out-of-office reply is dropped without an answer", async () => {
    const zoho = fakeZoho("done", {
      getHeaders: async () => ({ "Auto-Submitted": "auto-replied" }),
    });
    assert.deepEqual(await run(await escalate(), zoho), {
      action: "ignored-automatic",
      closed: [],
    });
    assert.deepEqual(labels, ["R1 Resolved"]);
    assert.equal(sent.length, 0);
  });

  it("a valid code from another address closes nothing and stays away from the agent", async () => {
    const result = await run(await escalate(), fakeZoho("done"), "ann.second@example.com");
    assert.deepEqual(result, { action: "clarified-wrong-sender", closed: [] });
    assert.deepEqual(labels, ["R1 Resolved"]);
    assert.equal(sent[0].to, ADMIN);
  });

  it("answers only a few replies without a valid code per day", async () => {
    const actions = [];
    for (let i = 0; i <= UNKNOWN_CODE_ANSWER_CAP; i += 1) {
      const entry = { messageId: `F${i}`, folderId: "IN", fromAddress: ADMIN, subject: SUBJECT };
      const opts = { stateFile, ...addresses, zoho: fakeZoho("done"), nowIso: NOW };
      actions.push((await handleReply(entry, opts)).action);
    }
    assert.equal(sent.length, UNKNOWN_CODE_ANSWER_CAP);
    assert.equal(actions.at(-1), "unknown-code-capped");
  });

  it("a stranger's mail with that subject is left for the agent", async () => {
    const result = await run("ffffffffffffffff", fakeZoho("done"), `x${ADMIN}`);
    assert.deepEqual(result, { action: "not-a-reply", closed: [] });
    assert.deepEqual(labels, []);
  });

  it("a failed label doesn't send the clarification twice", async () => {
    const code = await escalate();
    const failing = fakeZoho("hello", {
      addMessageLabel: async () => {
        throw new Error("zoho down");
      },
    });
    await assert.rejects(run(code, failing), /zoho down/);
    assert.deepEqual(await run(code, fakeZoho("hello")), { action: "already-handled", closed: [] });
    assert.equal(sent.length, 1);
    assert.deepEqual(labels, ["R1 Resolved"]);
  });

  it("a close that fails part-way still names the closed ids, then succeeds", async () => {
    const code = await escalate();
    for (const failOn of ["M1", "R1"]) {
      const zoho = fakeZoho("done", {
        addMessageLabel: async (id) => {
          if (id === failOn) throw new Error("zoho down");
        },
      });
      const result = await run(code, zoho);
      assert.deepEqual(result, { action: "retry", closed: ["M1"], error: "zoho down" });
    }
    assert.equal((await run(code, fakeZoho("done"))).action, "already-handled");
    assert.deepEqual(labels, ["R1 Resolved"]);
    assert.equal(sent.length, 0);
  });

  it("prepare ties the code to the customer's latest message and saves its full text", async () => {
    const messageFile = path.join(dir, "message.txt");
    const bundle = {
      config: { oauthUserEmail: SUPPORT },
      thread: {
        threadId: "T1",
        messages: [
          { messageId: "M1", fromAddress: "c@example.com", content: "<email>Full text</email>" },
          { messageId: "S1", fromAddress: SUPPORT, content: "<email>our reply</email>" },
        ],
      },
    };
    const long = "x".repeat(30_000);
    const opts = { stateFile, messageFile, nowIso: NOW };
    const { code } = await prepareEscalation(bundle, {
      ...opts,
      zoho: { getMessageText: async () => long },
    });
    assert.equal(await fs.readFile(messageFile, "utf8"), long);

    const down = { getMessageText: () => Promise.reject(new Error("zoho down")) };
    assert.equal((await prepareEscalation(bundle, { ...opts, zoho: down })).code, code);
    assert.equal(await fs.readFile(messageFile, "utf8"), "Full text");
    const state = await loadState(stateFile);
    assert.deepEqual(state.escalations.codes[code], {
      messageId: "M1",
      threadId: "T1",
      issuedAt: NOW,
    });
  });
});
