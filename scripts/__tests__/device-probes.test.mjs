// Unit tests for scripts/lib/device-probes.mjs — the device lane's fixed
// catalogue of host-side probes (ADR-0106, update 2026-11-28). Every command
// goes through an injected exec, so nothing here touches a device; the iOS
// container is a real temp dir.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  APP_ID,
  LOCAL_TRANSPORT,
  NO_SUCH_FILE,
  PROBE_NAMES,
  PROBE_OUTPUT_MAX,
  androidLogTime,
  evaluateExpect,
  filterProbeOutput,
  iosLogTime,
  pathProblem,
  probeCommands,
  resolveInContainer,
  runProbe,
  selectedTransport,
  validateProbe,
} from "../lib/device-probes.mjs";

const ok = (stdout = "") => ({ code: 0, stdout, timedOut: false });
const ANDROID = { platform: "android", bins: { adb: "/sdk/adb" }, serial: "emulator-5580" };
const IOS = {
  platform: "ios",
  bins: { xcrun: "/usr/bin/xcrun", xattr: "/usr/bin/xattr", plutil: "/usr/bin/plutil" },
  udid: "11111111-2222-3333-4444-555555555555",
};

/** A fake exec that answers by a matcher and records every call. */
function fakeExec(answer) {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], timeoutMs: opts?.timeoutMs });
    return (await answer(cmd, args)) ?? ok();
  };
  return { exec, calls };
}

describe("validateProbe", () => {
  it("knows exactly four probes, each on its platforms", () => {
    assert.deepEqual(PROBE_NAMES, ["files", "xattr", "log", "backup-restore"]);
    assert.deepEqual(validateProbe({ probe: "files", path: "Documents/x" }, "ios"), []);
    assert.deepEqual(validateProbe({ probe: "files", path: "files/x" }, "android"), []);
    assert.deepEqual(validateProbe({ probe: "xattr", path: "Documents/x" }, "ios"), []);
    assert.deepEqual(validateProbe({ probe: "log", text: "Failed" }, "ios"), []);
    assert.deepEqual(validateProbe({ probe: "log", text: "Failed" }, "android"), []);
    assert.deepEqual(validateProbe({ probe: "backup-restore" }, "android"), []);
    assert.match(validateProbe({ probe: "xattr", path: "files/x" }, "android")[0], /iOS|Android/);
    assert.match(validateProbe({ probe: "backup-restore" }, "ios")[0], /isn't available on iOS/);
    assert.match(validateProbe({ probe: "shell", path: "files" }, "android")[0], /must be one of/);
    assert.match(validateProbe({ probe: "run", command: "ls" }, "android")[0], /must be one of/);
  });

  it("refuses bad paths: `..`, absolute, the wrong root, too long, odd characters", () => {
    for (const [p, platform] of [
      ["Documents/../tmp", "ios"],
      ["../Documents", "ios"],
      ["/Documents/x", "ios"],
      ["/data/data/eu.drafto.mobile/files", "android"],
      ["tmp/x", "ios"],
      ["files/x", "ios"],
      ["Documents/x", "android"],
      ["databases/x", "android"],
      [`Documents/${"a".repeat(120)}`, "ios"],
      ["Documents/a b", "ios"],
      ["Documents/$HOME", "ios"],
      ["files/x;ls", "android"],
      ["files/x`id`", "android"],
      ["files/x|cat", "android"],
      ["files//x", "android"],
      ["files/./x", "android"],
      ["files/", "android"],
      ["", "android"],
      [42, "android"],
    ]) {
      assert.ok(pathProblem(p, platform), `${platform} ${p}`);
      assert.ok(validateProbe({ probe: "files", path: p }, platform).length, `${platform} ${p}`);
    }
    for (const [p, platform] of [
      ["Documents", "ios"],
      ["Library/Caches/x.db", "ios"],
      ["files", "android"],
      ["shared_prefs", "android"],
      ["cache/a-b_c.1", "android"],
    ]) {
      assert.equal(pathProblem(p, platform), null, `${platform} ${p}`);
    }
  });

  it("checks each probe's own keys, text and expectation", () => {
    const bad = (step, platform = "ios") => validateProbe(step, platform).join("; ");
    assert.match(bad({ probe: "files" }), /needs a `path`/);
    assert.match(bad({ probe: "log" }), /needs a `text`/);
    assert.match(bad({ probe: "log", text: "x", path: "Documents" }), /takes no `path`/);
    assert.match(bad({ probe: "files", path: "Documents", text: "x" }), /takes no `text`/);
    assert.match(bad({ probe: "backup-restore", path: "files" }, "android"), /takes no `path`/);
    assert.match(bad({ probe: "log", text: "" }), /1 to 80/);
    assert.match(bad({ probe: "log", text: "x".repeat(81) }), /1 to 80/);
    assert.match(bad({ probe: "log", text: "a\nb" }), /one line/);
    assert.match(bad({ probe: "log", text: "${RUN_ID}" }), /\$\{…\}/);
    assert.match(
      bad({ probe: "files", path: "Documents", command: "rm" }),
      /`command` isn't allowed/,
    );
    assert.match(bad({ probe: "files", path: "Documents", expect: {} }), /`expect` must be/);
    assert.match(
      bad({ probe: "files", path: "Documents", expect: { matches: "x" } }),
      /isn't allowed/,
    );
    assert.match(
      bad({ probe: "files", path: "Documents", expect: { countAtLeast: -1 } }),
      /whole number/,
    );
    assert.match(
      bad({ probe: "files", path: "Documents", expect: { countAtMost: 1.5 } }),
      /whole number/,
    );
    assert.match(bad({ probe: "files", path: "Documents", label: "x\ny" }), /label/);
    assert.equal(
      bad({
        probe: "files",
        path: "Documents",
        label: "ok",
        expect: { contains: "a", absent: "b", countAtLeast: 0, countAtMost: 3 },
      }),
      "",
    );
  });
});

describe("probeCommands: argv only, per probe and platform", () => {
  it("Android files: run-as find, with the path as one word and stderr folded in", () => {
    const [c] = probeCommands({ probe: "files", path: "files/attachment-cache" }, ANDROID);
    assert.equal(c.cmd, "/sdk/adb");
    assert.deepEqual(c.args, [
      "-s",
      "emulator-5580",
      "shell",
      "run-as",
      APP_ID,
      "find",
      "files/attachment-cache",
      "-maxdepth",
      "3",
      "2>&1",
    ]);
    assert.ok(c.timeoutMs > 0);
    assert.deepEqual(probeCommands({ probe: "files", path: "Documents" }, IOS), []);
  });

  it("iOS xattr: names only, on the resolved path", () => {
    const [c] = probeCommands(
      { probe: "xattr", path: "Documents/x" },
      { ...IOS, target: "/c/Documents/x" },
    );
    assert.equal(c.cmd, "/usr/bin/xattr");
    assert.deepEqual(c.args, ["/c/Documents/x"]);
    assert.ok(!c.args.includes("-l") && !c.args.includes("-p"));
  });

  it("log: simctl's log show for the app's process, or logcat since the start", () => {
    const startMs = Date.UTC(2026, 10, 28, 10, 0, 0, 7);
    const [ios] = probeCommands(
      { probe: "log", text: "x" },
      { ...IOS, startMs, processName: "Drafto" },
    );
    assert.equal(ios.cmd, "/usr/bin/xcrun");
    assert.deepEqual(ios.args.slice(0, 5), ["simctl", "spawn", IOS.udid, "log", "show"]);
    assert.equal(ios.args[ios.args.indexOf("--start") + 1], iosLogTime(startMs));
    assert.match(iosLogTime(startMs), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(ios.args.at(-1), 'process == "Drafto"');
    const [android] = probeCommands({ probe: "log", text: "x" }, { ...ANDROID, startMs });
    assert.deepEqual(android.args, [
      "-s",
      "emulator-5580",
      "logcat",
      "-d",
      "-v",
      "brief",
      "-T",
      androidLogTime(startMs),
    ]);
    assert.equal(androidLogTime(startMs), `${Math.floor(startMs / 1000)}.007`);
  });

  it("backup-restore: the local transport, a backup, a reinstall without a launch, the listings", () => {
    const steps = probeCommands({ probe: "backup-restore" }, { ...ANDROID, apk: "/b/app.apk" });
    assert.deepEqual(
      steps.map((c) => c.args.slice(2)),
      [
        ["shell", "bmgr", "transport", LOCAL_TRANSPORT],
        ["shell", "bmgr", "enable", "true"],
        ["shell", "bmgr", "backupnow", APP_ID],
        ["uninstall", APP_ID],
        ["install", "-r", "/b/app.apk"],
        ["shell", "run-as", APP_ID, "ls", "shared_prefs", "2>&1"],
        ["shell", "run-as", APP_ID, "ls", "files", "2>&1"],
      ],
    );
    assert.ok(!JSON.stringify(steps).includes("monkey"), "nothing launches the app");
    assert.ok(!JSON.stringify(steps).includes("am start"));
    assert.equal(
      selectedTransport(
        "    android/com.android.internal.backup.LocalTransport\n  * com.google.android.gms/.backup.BackupTransportService\n",
      ),
      "com.google.android.gms/.backup.BackupTransportService",
    );
    assert.equal(selectedTransport("nothing selected\n"), null);
  });
});

describe("evaluateExpect", () => {
  const out = { text: "a.json\nb.xml", count: 2 };
  it("checks each key, and all of them together", () => {
    assert.deepEqual(evaluateExpect(out, { contains: "a.json" }), {
      pass: true,
      detail: '"a.json" present',
    });
    assert.equal(evaluateExpect(out, { contains: "c" }).pass, false);
    assert.match(evaluateExpect(out, { contains: "c" }).detail, /not found/);
    assert.equal(evaluateExpect(out, { absent: "c" }).pass, true);
    assert.equal(evaluateExpect(out, { absent: "a.json" }).pass, false);
    assert.equal(evaluateExpect(out, { countAtLeast: 2 }).pass, true);
    assert.equal(evaluateExpect(out, { countAtLeast: 3 }).pass, false);
    assert.match(evaluateExpect(out, { countAtLeast: 3 }).detail, /count 2 < 3/);
    assert.equal(evaluateExpect(out, { countAtMost: 2 }).pass, true);
    assert.equal(evaluateExpect(out, { countAtMost: 1 }).pass, false);
    assert.match(evaluateExpect(out, { countAtMost: 1 }).detail, /count 2 > 1/);
    assert.equal(evaluateExpect(out, { contains: "a.json", countAtMost: 1 }).pass, false);
    assert.equal(evaluateExpect({ text: "x", count: null }, { countAtMost: 0 }).pass, false);
    assert.equal(evaluateExpect(out, undefined).pass, true);
  });
});

describe("filterProbeOutput", () => {
  it("caps at 4 KB, redacts e-mail addresses and withholds secrets", () => {
    const big = filterProbeOutput("x".repeat(PROBE_OUTPUT_MAX * 3));
    assert.equal(big.length, PROBE_OUTPUT_MAX);
    assert.ok(big.endsWith("…"));
    assert.equal(filterProbeOutput("owner tester@example.com here"), "owner [email] here");
    assert.match(
      filterProbeOutput(`token ghp_${"a".repeat(30)}`),
      /^\[withheld: matched github-token\]$/,
    );
    assert.match(
      filterProbeOutput("line with hunter2-pass-9", { password: "hunter2-pass-9" }),
      /^\[withheld: matched/,
    );
    assert.equal(filterProbeOutput("a\u0007b\nc"), "a b\nc");
  });
});

describe("runProbe on iOS, against a real container dir", () => {
  let tmp;
  let container;
  let outside;
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "device-probes-")));
    container = path.join(tmp, "Data", "Application", "ABC");
    outside = path.join(tmp, "outside");
    mkdirSync(path.join(container, "Documents", "attachment-cache", "u1"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(container, "Documents", "attachment-cache", "u1", "img.jpg"), "12345");
    writeFileSync(path.join(outside, "secret.txt"), "nope");
    symlinkSync(outside, path.join(container, "Documents", "escape"));
    symlinkSync(outside, path.join(container, "Documents", "attachment-cache", "out-link"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const ctx = () => ({ ...IOS, cache: {}, startMs: Date.now(), app: "/b/Drafto.app" });
  const simctl = (cmd, args) => (args[1] === "get_app_container" ? ok(`${container}\n`) : null);

  it("files lists entries relative to the container, with sizes, never following a link", async () => {
    const { exec, calls } = fakeExec(simctl);
    const c = ctx();
    const r = await runProbe(
      { probe: "files", path: "Documents/attachment-cache", expect: { countAtLeast: 1 } },
      c,
      { exec },
    );
    assert.equal(r.status, "PASS", r.detail);
    assert.match(r.output, /^Documents\/attachment-cache\/$/m);
    assert.match(r.output, /^Documents\/attachment-cache\/u1\/img\.jpg 5$/m);
    assert.match(r.output, /^Documents\/attachment-cache\/out-link -> \(link\)$/m);
    assert.doesNotMatch(r.output, /secret\.txt/);
    assert.equal(r.count, 3);
    assert.deepEqual(calls[0].args, ["simctl", "get_app_container", IOS.udid, APP_ID, "data"]);
    // The container is resolved once per sequence.
    await runProbe({ probe: "files", path: "Documents" }, c, { exec });
    assert.equal(calls.filter((x) => x.args[1] === "get_app_container").length, 1);
  });

  it("a missing path says No such file or directory, which expect can see", async () => {
    const { exec } = fakeExec(simctl);
    const r = await runProbe(
      { probe: "files", path: "Documents/gone", expect: { contains: "No such file" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "PASS");
    assert.equal(r.output, `Documents/gone: ${NO_SUCH_FILE}`);
    const x = await runProbe({ probe: "xattr", path: "Documents/gone" }, ctx(), { exec });
    assert.match(x.output, /No such file or directory/);
  });

  it("refuses a path whose real path leaves the container (a symlink)", async () => {
    const { exec, calls } = fakeExec(simctl);
    for (const probe of ["files", "xattr"]) {
      const r = await runProbe({ probe, path: "Documents/escape" }, ctx(), { exec });
      assert.equal(r.status, "ERROR");
      assert.match(r.detail, /leads out of the app's data container/);
    }
    assert.ok(!calls.some((c) => c.cmd === "/usr/bin/xattr"));
    assert.deepEqual(resolveInContainer(nodeFs, container, "Documents/escape/secret.txt"), {
      escape: true,
    });
    symlinkSync(path.join(outside, "missing"), path.join(container, "Documents", "dangling"));
    assert.deepEqual(resolveInContainer(nodeFs, container, "Documents/dangling"), {
      escape: true,
    });
  });

  it("xattr runs on the resolved path and returns attribute names", async () => {
    const { exec, calls } = fakeExec((cmd, args) =>
      cmd === "/usr/bin/xattr"
        ? ok("com.apple.metadata:com_apple_backup_excludeItem\n")
        : simctl(cmd, args),
    );
    const r = await runProbe(
      {
        probe: "xattr",
        path: "Documents/attachment-cache",
        expect: { contains: "com_apple_backup_excludeItem" },
      },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "PASS");
    assert.equal(r.count, 1);
    const x = calls.find((c) => c.cmd === "/usr/bin/xattr");
    assert.deepEqual(x.args, [path.join(container, "Documents", "attachment-cache")]);
  });

  it("a container simctl can't name is an ERROR, not a pass", async () => {
    const { exec } = fakeExec(() => ({ code: 1, stdout: "", timedOut: false }));
    const r = await runProbe({ probe: "files", path: "Documents" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    const rel = await runProbe({ probe: "files", path: "Documents" }, ctx(), {
      exec: fakeExec(() => ok("relative/path\n")).exec,
    });
    assert.equal(rel.status, "ERROR");
  });

  it("log counts matching lines of the app's process only, and shows a few", async () => {
    const log = [
      "Timestamp Ty Process[PID:TID]",
      "2026-11-28 10:00:01 Df Drafto[1:2] Failed to exclude a folder from backups: x",
      "2026-11-28 10:00:02 Df Drafto[1:2] unrelated ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ].join("\n");
    const { exec, calls } = fakeExec((cmd, args) =>
      args.includes("show") ? ok(log) : cmd.endsWith("plutil") ? ok("Drafto\n") : null,
    );
    const r = await runProbe(
      {
        probe: "log",
        text: "Failed to exclude a folder from backups",
        expect: { countAtMost: 0 },
      },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "FAIL");
    assert.equal(r.count, 1);
    assert.match(r.output, /^1 matching line\n/);
    // Only matching lines leave the probe: the token on another line never does.
    assert.doesNotMatch(r.output, /ghp_|withheld/);
    const show = calls.find((c) => c.args.includes("show"));
    assert.equal(show.args.at(-1), 'process == "Drafto"');
  });
});

describe("runProbe on Android", () => {
  const ctx = (extra = {}) => ({
    ...ANDROID,
    apk: "/b/app-release.apk",
    cache: {},
    startMs: 1_764_324_000_000,
    ...extra,
  });

  it("files: a missing dir reads No such file; a listing counts what's under the path", async () => {
    const missing = fakeExec(() => ({
      code: 1,
      stdout: "find: files/attachment-cache: No such file or directory\n",
      timedOut: false,
    }));
    const r = await runProbe(
      { probe: "files", path: "files/attachment-cache", expect: { contains: "No such file" } },
      ctx(),
      { exec: missing.exec },
    );
    assert.equal(r.status, "PASS");
    assert.equal(r.count, 0);
    const listing = fakeExec(() =>
      ok("files/attachment-cache\nfiles/attachment-cache/u1\nfiles/attachment-cache/u1/a.jpg\n"),
    );
    const r2 = await runProbe(
      { probe: "files", path: "files/attachment-cache", expect: { countAtLeast: 1 } },
      ctx(),
      { exec: listing.exec },
    );
    assert.equal(r2.status, "PASS");
    assert.equal(r2.count, 2);
  });

  it("falls back to su on the app's data dir when run-as refuses a release build", async () => {
    const { exec, calls } = fakeExec((cmd, args) =>
      args.includes("run-as")
        ? ok("run-as: package not debuggable: eu.drafto.mobile\n")
        : args.includes("su")
          ? ok("/data/data/eu.drafto.mobile/files\n/data/data/eu.drafto.mobile/files/x.db\n")
          : null,
    );
    const r = await runProbe({ probe: "files", path: "files" }, ctx(), { exec });
    assert.equal(r.status, "PASS");
    assert.equal(r.output, "files\nfiles/x.db");
    assert.equal(r.count, 1);
    assert.deepEqual(calls[1].args.slice(2), [
      "shell",
      "su",
      "0",
      "find",
      "/data/data/eu.drafto.mobile/files",
      "-maxdepth",
      "3",
      "2>&1",
    ]);
  });

  it("log counts matches in logcat since the sequence started", async () => {
    const { exec, calls } = fakeExec(() =>
      ok("W/ReactNativeJS( 123): Failed to exclude a folder from backups: e\nI/x( 1): y\n"),
    );
    const r = await runProbe(
      { probe: "log", text: "Failed to exclude a folder from backups", expect: { countAtMost: 0 } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "FAIL");
    assert.equal(r.count, 1);
    assert.ok(calls[0].args.includes("-T"));
  });

  it("backup-restore runs its steps in order and puts the transport back", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("shared_prefs")) return ok("RCTAsyncLocalStorage.xml\n");
      if (args.includes("ls")) return ok("SQLite\n");
      return ok("Success\n");
    });
    const r = await runProbe(
      { probe: "backup-restore", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "PASS", r.detail);
    const seq = calls.map((c) => c.args.slice(2).join(" "));
    assert.deepEqual(seq, [
      "shell bmgr list transports",
      `shell bmgr transport ${LOCAL_TRANSPORT}`,
      "shell bmgr enable true",
      `shell bmgr backupnow ${APP_ID}`,
      `uninstall ${APP_ID}`,
      "install -r /b/app-release.apk",
      `shell run-as ${APP_ID} ls shared_prefs 2>&1`,
      `shell run-as ${APP_ID} ls files 2>&1`,
      "shell bmgr transport com.google.android.gms/.backup.Transport",
    ]);
    assert.match(r.output, /^install -r: exited 0$/m);
    assert.match(r.output, /RCTAsyncLocalStorage\.xml/);
  });

  it("backup-restore restores the transport even when a middle step fails, and stops there", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("backupnow"))
        return { code: 1, stdout: "Backup failed\n", timedOut: false };
      return ok("Success\n");
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /bmgr backupnow exited 1/);
    const seq = calls.map((c) => c.args.slice(2).join(" "));
    assert.ok(!seq.some((s) => s.startsWith("uninstall")), "no uninstall after a failed backup");
    assert.equal(seq.at(-1), "shell bmgr transport com.google.android.gms/.backup.Transport");
    assert.match(r.output, /not run: uninstall, install -r, ls shared_prefs, ls files/);
  });

  it("backup-restore restores the transport when a step throws", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args[2] === "uninstall") throw new Error("adb died");
      return ok();
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.equal(calls.at(-1).args.slice(2).join(" "), "shell bmgr transport com.example/.T");
  });

  it("a probe for the other platform never runs a command", async () => {
    const { exec, calls } = fakeExec(() => null);
    const r = await runProbe({ probe: "xattr", path: "files/x" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.equal(calls.length, 0);
  });
});
