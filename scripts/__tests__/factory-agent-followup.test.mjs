import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// factory-agent.sh's side of follow-up issues (ADR-0114): the wrapper every
// stage calls once its session's output is in, the pending retry, the device
// lane's per-run filing, and the call sites themselves. The real functions run
// under /bin/bash with `set -euo pipefail`. factory-followup.mjs is replaced
// by a fake that records its argv (SCRIPT_DIR points at a temp tree): the
// real one files public issues, and is covered by factory-followup.test.mjs.

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentPath = join(scriptsDir, "factory-agent.sh");
const script = readFileSync(agentPath, "utf8");

const extract = (name) =>
  `eval "$(awk '/^${name}\\(\\)/{f=1} f{print} f&&/^}/{exit}' "${agentPath}")"`;
const FNS = [
  "followup_file_from_output",
  "followup_secret_args",
  "followup_retry_pending",
  "followup_note_rejected",
  "device_file_followup_issues",
  "verify_device_account_file",
];
const q = (s) => JSON.stringify(s);

const FAKE = `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + "\\n");
const i = args.indexOf("--output");
const text = i === -1 ? "" : readFileSync(args[i + 1], "utf8");
if (process.env.FAKE_FAIL === "1") { process.stderr.write("boom\\n"); process.exit(1); }
process.stdout.write(JSON.stringify({ filed: text.includes("fix: one") ? [{ number: 960 }] : [] }) + "\\n");
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "factory-followup-bash-"));
  mkdirSync(join(dir, "lib"), { recursive: true });
  writeFileSync(join(dir, "lib", "factory-followup.mjs"), FAKE);
  return dir;
}

function run(dir, body, env = {}) {
  const snippet = `set -euo pipefail
${FNS.map(extract).join("\n")}
SCRIPT_DIR=${q(dir)}
LOG_FILE=${q(join(dir, "agent.log"))}
FOLLOWUP_PENDING_DIR=${q(join(dir, "pending"))}
FACTORY_BROWSER_ACCOUNT_FILE=${q(join(dir, "acct.env"))}
FACTORY_VERIFY_BYPASS_FILE=${q(join(dir, "missing-bypass.env"))}
FACTORY_BROWSER_SIGNIN_KEY_FILE=""
log() { echo "[log] $*" >>"$LOG_FILE"; }
logerr() { echo "[logerr] $*" >>"$LOG_FILE"; }
${body}
`;
  const r = spawnSync("/bin/bash", ["-c", snippet], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: dir,
      FAKE_CALLS: join(dir, "calls"),
      ...env,
    },
  });
  const calls = existsSync(join(dir, "calls"))
    ? readFileSync(join(dir, "calls"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  const log = existsSync(join(dir, "agent.log"))
    ? readFileSync(join(dir, "agent.log"), "utf8")
    : "";
  return { ...r, calls, log };
}

const WITH_BLOCK =
  'Did it.\nBEGIN DRAFTO FOLLOWUP\n[{"title":"fix: one"}]\n  END DRAFTO FOLLOWUP\r\nissue=488 action=noop pr=-\n';

describe("followup_file_from_output", () => {
  it("hands output with a block to factory-followup.mjs file, with the secret files", () => {
    const dir = setup();
    try {
      writeFileSync(join(dir, "out.txt"), WITH_BLOCK);
      writeFileSync(join(dir, "acct.env"), "FACTORY_BROWSER_PASSWORD=x\n");
      const r = run(
        dir,
        `followup_file_from_output 488 revise ${q(join(dir, "out.txt"))}; echo "rc=$?"`,
        {
          DRY_RUN: "0",
        },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "rc=0\n", "nothing on stdout: callers may run it inside $(...)");
      assert.deepEqual(r.calls, [
        [
          "file",
          "--issue",
          "488",
          "--stage",
          "revise",
          "--output",
          join(dir, "out.txt"),
          "--dry-run",
          "0",
          "--pending-dir",
          join(dir, "pending"),
          "--account-file",
          join(dir, "acct.env"),
          // A secret file that doesn't exist was never seen: passed as "".
          "--bypass-file",
          "",
          "--signin-key-file",
          "",
          // No FACTORY_DEVICE_ACCOUNT_FILE: no session saw a device password.
          "--device-account-file",
          "",
        ],
      ]);
      assert.match(r.log, /Issue #488: filed follow-up issue\(s\) #960 \(revise\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips output with no block, an empty file, and FACTORY_FOLLOWUP=0", () => {
    const dir = setup();
    try {
      writeFileSync(
        join(dir, "plain.txt"),
        "issue=1 action=noop pr=-\nEND DRAFTO FOLLOWUP is mentioned inline\n",
      );
      writeFileSync(join(dir, "empty.txt"), "");
      writeFileSync(join(dir, "out.txt"), WITH_BLOCK);
      const r = run(
        dir,
        `followup_file_from_output 1 plan ${q(join(dir, "plain.txt"))}
followup_file_from_output 1 plan ${q(join(dir, "empty.txt"))}
followup_file_from_output 1 plan ${q(join(dir, "nope.txt"))}
FACTORY_FOLLOWUP=0 followup_file_from_output 1 plan ${q(join(dir, "out.txt"))}`,
      );
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.calls, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never fails its caller when the filer does", () => {
    const dir = setup();
    try {
      writeFileSync(join(dir, "out.txt"), WITH_BLOCK);
      const r = run(
        dir,
        `followup_file_from_output 488 watch ${q(join(dir, "out.txt"))}; echo ok`,
        {
          FAKE_FAIL: "1",
        },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "ok\n");
      assert.match(r.log, /WARNING: filing #488's follow-up issues \(watch\) failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("followup_retry_pending and device_file_followup_issues", () => {
  it("retries only when something is pending", () => {
    const dir = setup();
    try {
      let r = run(dir, "followup_retry_pending");
      assert.deepEqual(r.calls, []);
      // A note gh couldn't post counts as pending too.
      mkdirSync(join(dir, "pending"));
      writeFileSync(join(dir, "pending", "note-488-1.md"), "note");
      r = run(dir, "followup_retry_pending", { DRY_RUN: "1" });
      assert.equal(r.calls.length, 1);
      rmSync(join(dir, "pending"), { recursive: true });
      mkdirSync(join(dir, "pending"));
      writeFileSync(join(dir, "pending", "issue-488-revise-1.txt"), WITH_BLOCK);
      r = run(dir, "followup_retry_pending", { DRY_RUN: "1" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.calls[0].slice(0, 5), [
        "retry-pending",
        "--pending-dir",
        join(dir, "pending"),
        "--dry-run",
        "1",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("files each platform's proposal once per device run", () => {
    const dir = setup();
    try {
      const runDir = join(dir, "run");
      mkdirSync(runDir);
      writeFileSync(join(runDir, "followup-issue-android.txt"), WITH_BLOCK);
      writeFileSync(join(runDir, "followup-issue-ios.txt"), WITH_BLOCK);
      // The scan looks for the password of the account the run itself used.
      const acct = join(dir, "device-run.env");
      writeFileSync(acct, "E2E_TEST_PASSWORD=x\n");
      writeFileSync(join(runDir, "meta.json"), JSON.stringify({ paths: { accountFile: acct } }));
      let r = run(dir, `DRY_RUN=0; device_file_followup_issues 488 ${q(runDir)}`, {
        FACTORY_DEVICE_ACCOUNT_FILE: join(dir, "other.env"),
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(
        r.calls.map((c) => [c[4], c[6]]),
        [
          ["device", join(runDir, "followup-issue-android.txt")],
          ["device", join(runDir, "followup-issue-ios.txt")],
        ],
      );
      for (const c of r.calls) assert.equal(c[c.indexOf("--device-account-file") + 1], acct);
      assert.ok(existsSync(join(runDir, "followup-issues.done")));
      r = run(dir, `DRY_RUN=0; device_file_followup_issues 488 ${q(runDir)}`);
      assert.equal(r.calls.length, 2, "the second call files nothing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes a device run's recorded account file as-is, even once it is gone", () => {
    const dir = setup();
    try {
      const runDir = join(dir, "run");
      mkdirSync(runDir);
      writeFileSync(join(runDir, "followup-issue-android.txt"), WITH_BLOCK);
      const gone = join(dir, "removed-after-the-run.env");
      writeFileSync(join(runDir, "meta.json"), JSON.stringify({ paths: { accountFile: gone } }));
      const r = run(dir, `DRY_RUN=0; device_file_followup_issues 488 ${q(runDir)}`);
      assert.equal(r.status, 0, r.stderr);
      // The filer reads it as unreadable and files nothing (fail closed), where
      // "" would have meant "no session saw a device password".
      const c = r.calls[0];
      assert.equal(c[c.indexOf("--device-account-file") + 1], gone);
      // Any other stage: a FACTORY_DEVICE_ACCOUNT_FILE that doesn't exist is "".
      writeFileSync(join(dir, "out.txt"), WITH_BLOCK);
      const other = run(dir, `followup_file_from_output 488 revise ${q(join(dir, "out.txt"))}`, {
        FACTORY_DEVICE_ACCOUNT_FILE: gone,
      });
      const o = other.calls.at(-1);
      assert.equal(o[o.indexOf("--device-account-file") + 1], "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("notes a proposal the device lane's own scan dropped, in fixed words", () => {
    const dir = setup();
    try {
      const runDir = join(dir, "run");
      mkdirSync(runDir);
      writeFileSync(join(runDir, "followup-rejected-ios.txt"), "secret-scan\n");
      const r = run(dir, `DRY_RUN=0; device_file_followup_issues 488 ${q(runDir)}`);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.calls, [
        [
          "reject",
          "--issue",
          "488",
          "--stage",
          "device",
          "--reason",
          "secret-scan",
          "--dry-run",
          "0",
          "--pending-dir",
          join(dir, "pending"),
        ],
      ]);
      assert.match(r.log, /Issue #488: dropped follow-up noted \(device\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("every stage hands its output to the filer", () => {
  const wired = (re) => assert.match(script, re);

  it("plan, replan, In Test, review, implement/revise and watch, on success only", () => {
    wired(
      /cat "\$CLAUDE_OUTPUT_FILE" >>"\$LOG_FILE"\n {4}followup_file_from_output "\$ISSUE_NUM" plan "\$CLAUDE_OUTPUT_FILE"\n/,
    );
    wired(
      /followup_file_from_output "\$ISSUE_NUM" replan "\$CLAUDE_OUTPUT_FILE"\n {4}SUMMARY_LINE=\$\(grep -E '\^issue=\[0-9\]\+ action=\[a-z\]\+ plan-comment=/,
    );
    wired(
      /cat "\$out_file" >>"\$LOG_FILE"\n {4}followup_file_from_output "\$issue_num" "\$\(\[\[ "\$\{INTEST_STAGE:-intest\}" == testing \]\] && echo testing \|\| echo intest\)" "\$out_file"\n/,
    );
    wired(
      /cat "\$out_file" >>"\$LOG_FILE"\n {2}followup_file_from_output "\$issue_num" review "\$out_file"\n/,
    );
    wired(
      /if \[\[ "\$\{IS_REVISION:-0\}" -eq 1 \]\]; then\n {6}followup_file_from_output "\$ISSUE_NUM" revise "\$CLAUDE_OUTPUT_FILE"\n {4}else\n {6}followup_file_from_output "\$ISSUE_NUM" implement "\$CLAUDE_OUTPUT_FILE"/,
    );
    wired(
      /followup_file_from_output "\$ISSUE_NUM" watch "\$CLAUDE_OUTPUT_FILE"\n {6}SUMMARY_LINE=/,
    );
  });

  it("the browser runner (both kinds and the plan probe), the shell lane and the device lane", () => {
    wired(/ran\) followup_file_from_output "\$issue_num" "browser-\$kind" "\$BROWSER_OUT" ;;/);
    wired(/ran\) followup_file_from_output "\$issue_num" plan-probe "\$BROWSER_OUT" ;;/);
    wired(/followup_file_from_output "\$fissue" verify "\$followup"/);
    wired(
      /\[\[ -d "\$run_dir" && ! -e "\$run_dir\/followup.done" \]\] \|\| return 0\n {2}device_file_followup_issues "\$issue_num" "\$run_dir"\n/,
    );
    wired(
      /\n {2}verify_device_housekeeping\n\n {2}# ── 1e\. Pending follow-up issues \(ADR-0114\) ──\n(?: {2}#[^\n]*\n)+ {2}followup_retry_pending\n/,
    );
  });

  it("every stage named at a call site is one factory-followup.mjs knows", async () => {
    const { STAGES } = await import("../lib/factory-followup.mjs");
    const named = [
      ...script.matchAll(/followup_file_from_output "\$\{?\w+\}?" "?([a-z-]+)(?:-\$kind)?"? /g),
    ].map((m) => m[1]);
    assert.ok(named.length >= 9, named.join(","));
    for (const s of named) {
      if (s === "browser") continue;
      assert.ok(Object.hasOwn(STAGES, s), s);
    }
    for (const kind of ["intest", "verify"]) assert.ok(Object.hasOwn(STAGES, `browser-${kind}`));
  });

  it("FACTORY_FOLLOWUP defaults to 1 and falls back to 1 on a bad value", () => {
    wired(
      /FACTORY_FOLLOWUP="\$\{FACTORY_FOLLOWUP:-1\}"\ncase "\$FACTORY_FOLLOWUP" in\n {2}0\|1\) : ;;\n {2}\*\) echo "WARNING: invalid FACTORY_FOLLOWUP=/,
    );
  });
});
