import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lib = join(scriptsDir, "lib", "checkout-update.sh");
const runner = readFileSync(join(scriptsDir, "support-agent.sh"), "utf8");

// A hook's GIT_DIR would point these commands at the real repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });

let root;
let origin;
let clone;
let n = 0;
function git(cwd, ...args) {
  const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const r = spawnSync("git", ["-C", cwd, ...id, ...args], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function commit(cwd, text) {
  writeFileSync(join(cwd, "file.txt"), text);
  git(cwd, "add", "file.txt");
  git(cwd, "commit", "-qm", text);
}
function update({ busy = false } = {}) {
  const r = spawnSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail; source "$1"; checkout_in_use() { ${busy ? "true" : "false"}; }; rc=0; fast_forward_checkout "$2" || rc=$?; exit $rc`,
      "bash",
      lib,
      clone,
    ],
    { encoding: "utf8", env },
  );
  return { status: r.status, out: r.stdout.trim() };
}
const head = (cwd) => git(cwd, "rev-parse", "HEAD");

before(() => {
  root = mkdtempSync(join(tmpdir(), "checkout-update-"));
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  n += 1;
  origin = join(root, `origin-${n}`);
  clone = join(root, `clone-${n}`);
  git(root, "init", "-q", "-b", "main", origin);
  commit(origin, "one");
  git(root, "clone", "-q", origin, clone);
});

describe("fast_forward_checkout", () => {
  it("reports a current checkout, then fast-forwards to a new commit", () => {
    assert.equal(update().status, 0);
    commit(origin, "two");
    assert.equal(update().status, 10);
    assert.equal(head(clone), head(origin));
  });

  it("leaves uncommitted work, other branches and local commits alone", () => {
    commit(origin, "two");
    const start = head(clone);

    writeFileSync(join(clone, "file.txt"), "my edit");
    assert.deepEqual(update(), { status: 1, out: "checkout has uncommitted changes" });
    assert.equal(readFileSync(join(clone, "file.txt"), "utf8"), "my edit");
    git(clone, "checkout", "-q", "--", "file.txt");
    writeFileSync(join(clone, "stray.txt"), "untracked");

    git(clone, "checkout", "-q", "-b", "feature");
    assert.deepEqual(update(), { status: 1, out: "checkout is on feature, not main" });
    git(clone, "checkout", "-q", "main");
    assert.equal(head(clone), start);

    commit(clone, "local");
    const local = head(clone);
    assert.match(update().out, /^fast-forward failed/);
    assert.equal(head(clone), local);
  });

  it("waits while a nightly job or release build runs", () => {
    commit(origin, "two");
    assert.equal(update({ busy: true }).status, 1);
    assert.notEqual(head(clone), head(origin));
  });
});

describe("checkout_in_use", () => {
  // The patterns run as grep -E over sample command lines; pgrep -f uses the
  // same extended syntax.
  const patterns = [...readFileSync(lib, "utf8").matchAll(/pgrep -f '([^']+)'/g)].map((m) => m[1]);
  const busy = (command) =>
    patterns.some((p) => spawnSync("grep", ["-qE", p], { input: `${command}\n` }).status === 0);

  it("recognises nightly jobs and release builds", () => {
    assert.equal(patterns.length, 3);
    for (const command of [
      "/bin/bash /Users/x/code/drafto/scripts/nightly-support.sh",
      "node /opt/homebrew/bin/pnpm release:beta",
      "node /opt/homebrew/bin/pnpm run release:beta:ios",
      "ruby /opt/homebrew/bin/bundle exec fastlane mac beta",
      "/usr/local/bin/ruby /x/bin/fastlane ios beta",
    ]) {
      assert.equal(busy(command), true, command);
    }
  });

  it("ignores a claude session whose prompt mentions them", () => {
    for (const command of [
      "claude -p Run bundle exec fastlane mac beta and scripts/nightly-support.sh",
      "node /x/scripts/lib/run-claude.mjs -p pnpm release:beta uses fastlane",
      "node /opt/homebrew/bin/pnpm test",
    ]) {
      assert.equal(busy(command), false, command);
    }
  });
});

describe("support-agent.sh wiring", () => {
  it("updates inside the lock, frees it before restarting, and restarts once", () => {
    const lock = runner.indexOf('echo "$$" > "$LOCK_FILE"');
    const block = runner.slice(runner.indexOf("# ── Self-update"), runner.indexOf("# ── OAuth"));
    assert.ok(lock !== -1 && lock < runner.indexOf("# ── Self-update"));
    assert.match(block, /"\$DRY_RUN" -eq 0/);
    assert.match(block, /SUPPORT_AGENT_REEXECED:-0\}" != "1"/);
    assert.ok(block.indexOf('rm -f "$LOCK_FILE"') < block.indexOf("exec /bin/bash"));
  });

  it("handles an escalation reply before the cooldown check and before Claude", () => {
    const handle = runner.indexOf('escalation-reply.mjs" handle');
    assert.ok(handle !== -1);
    assert.ok(handle < runner.indexOf("LAST_NOTIFIED=$(jq"));
    assert.ok(handle < runner.indexOf('log "Invoking claude for $TRACK_ID'));
    assert.match(
      runner.slice(handle, handle + 1000),
      /if \[\[ "\$REPLY_ACTION" != "not-a-reply" \]\]; then\s+continue/,
    );
  });
});
