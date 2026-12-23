import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs the real support-agent.sh over an escalation and the operator's reply.
// Zoho is a fetch stub backed by a JSON file; claude and gh are stub scripts on
// the temporary HOME's PATH. No network, no git, no real mailbox.

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN = "admin@example.com";

const FAKE_ZOHO = `
import fs from "node:fs";
const DB = process.env.FAKE_DB;
const json = (data) => new Response(JSON.stringify({ data }), { status: 200 });
globalThis.fetch = async (input, init = {}) => {
  const url = String(input).split("?")[0];
  const db = JSON.parse(fs.readFileSync(DB, "utf8"));
  const save = () => fs.writeFileSync(DB, JSON.stringify(db));
  const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : {};
  if (url.includes("/oauth/"))
    return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
  if (url.endsWith("/folders")) return json([{ folderName: "Inbox", folderId: "IN" }]);
  if (url.endsWith("/labels")) {
    if (init.method !== "POST") return json(db.labels);
    const label = { displayName: body.displayName, labelId: body.displayName };
    db.labels.push(label);
    save();
    return json(label);
  }
  if (url.endsWith("/messages/view")) return json(db.messages);
  if (url.endsWith("/header")) return json({ headerContent: "From: x\\r\\n" });
  if (url.endsWith("/attachmentinfo")) return json({ attachments: [], inline: [] });
  if (url.endsWith("/content")) return json({ content: db.html[url.split("/").at(-2)] });
  if (url.endsWith("/updatemessage")) {
    for (const m of db.messages) if (body.messageId.includes(m.messageId)) m.labelId.push(...body.labelId);
    save();
    return json({});
  }
  if (url.endsWith("/messages") && init.method === "POST") {
    db.sent.push(body);
    save();
    return json({ messageId: "S" });
  }
  throw new Error("unexpected request: " + url);
};
`;

const FAKE_CLAUDE = `#!/bin/bash
echo call >> "$FAKE_DB.claude"
printf 'A support thread has been escalated.\\n\\nReason: test\\n' > "$HOME/body.txt"
node scripts/lib/zoho-cli.mjs send --to ${ADMIN} --subject "[Drafto Support] NeedsHuman: Hi" --body-file "$HOME/body.txt" >/dev/null
echo "thread=M1 action=escalated issue=-"
`;

describe("support-agent.sh: escalate, then close by reply", () => {
  let root;
  let db;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "support-escalation-"));
    db = join(root, "db.json");
    for (const dir of ["home/.local/bin", "home/drafto-secrets", "repo/logs"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    cpSync(join(scriptsDir, "support-agent.sh"), join(root, "repo/scripts/support-agent.sh"));
    cpSync(
      join(scriptsDir, "support-agent-prompt.md"),
      join(root, "repo/scripts/support-agent-prompt.md"),
    );
    cpSync(join(scriptsDir, "lib"), join(root, "repo/scripts/lib"), { recursive: true });
    writeFileSync(join(root, "fake-zoho.mjs"), FAKE_ZOHO);
    writeFileSync(join(root, "home/.local/bin/claude"), FAKE_CLAUDE, { mode: 0o755 });
    writeFileSync(join(root, "home/.local/bin/gh"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(root, "home/drafto-secrets/support-env.sh"),
      `SUPPORT_ADMIN_EMAIL=${ADMIN}\n`,
    );
    writeFileSync(
      join(root, "home/drafto-secrets/zoho-oauth.json"),
      JSON.stringify({
        client_id: "x",
        client_secret: "x",
        refresh_token: "x",
        account_id: "1",
        primary_email: "support@drafto.eu",
        datacenter: "eu",
      }),
      { mode: 0o600 },
    );
    writeDb({
      labels: [],
      sent: [],
      html: { M1: "<div>First line</div><div>Last line</div>" },
      messages: [
        {
          messageId: "M1",
          folderId: "IN",
          fromAddress: "c@example.com",
          subject: "Hi",
          labelId: [],
        },
      ],
    });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const readDb = () => JSON.parse(readFileSync(db, "utf8"));
  const writeDb = (value) => writeFileSync(db, JSON.stringify(value));
  const claudeCalls = () => readFileSync(`${db}.claude`, "utf8").trim().split("\n").length;
  function tick() {
    const home = join(root, "home");
    const r = spawnSync(
      "/bin/bash",
      [join(root, "repo/scripts/support-agent.sh"), "--auto-classify", "--phase", "G"],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: root,
          HOME: home,
          ZOHO_OAUTH_PATH: join(home, "drafto-secrets/zoho-oauth.json"),
          NODE_OPTIONS: `--import ${pathToFileURL(join(root, "fake-zoho.mjs")).href}`,
          FAKE_DB: db,
          SUPPORT_AUTOPULL: "0",
        },
      },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  }

  it("sends the full message with a code, then `done` closes it in one tick", () => {
    tick();
    const [mail] = readDb().sent;
    assert.match(mail.subject, /^\[Drafto Support\] NeedsHuman: Hi \[ref:[0-9a-f]{16}\]$/);
    assert.match(mail.content, /^Reply "done"/);
    assert.match(mail.content, /Message:\nFirst line\n+Last line\n$/);

    const state = readDb();
    state.html.R1 = `<div>done</div><p>Ann | ${ADMIN}</p><div>On x &lt;support@drafto.eu&gt; wrote:</div>`;
    state.messages.unshift({
      messageId: "R1",
      folderId: "IN",
      fromAddress: ADMIN,
      subject: `Re: ${mail.subject}`,
      labelId: [],
    });
    writeDb(state);

    // M1 is still in this tick's listing: it must not be escalated again.
    const out = tick();
    assert.match(out, /Escalation reply R1: done/);
    assert.match(out, /Skipping M1: closed by an escalation reply/);
    assert.equal(claudeCalls(), 1);
    assert.equal(readDb().sent.length, 1);
    for (const m of readDb().messages) assert.deepEqual(m.labelId, ["Drafto/Support/Resolved"]);

    assert.match(tick(), /0 pending Zoho threads/);
  });
});
