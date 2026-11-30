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
  BACKUP_RESTORE_MIN_MS,
  LOCAL_TRANSPORT,
  NO_SUCH_FILE,
  PROBE_NAMES,
  MAX_WALK_ENTRIES,
  PROBE_OUTPUT_MAX,
  androidLogTime,
  bmgrProblem,
  evaluateExpect,
  filterProbeOutput,
  iosLogTime,
  listInside,
  parsePid,
  pathProblem,
  probeCommands,
  resolveInContainer,
  runProbe,
  selectedTransport,
  textProblem,
  validateProbe,
} from "../lib/device-probes.mjs";

const ok = (stdout = "") => ({ code: 0, stdout, timedOut: false });
// pidof's own answer when the app isn't running: exit 1, nothing printed.
const NOT_RUNNING = { code: 1, stdout: "", timedOut: false };
const ANDROID = { platform: "android", bins: { adb: "/sdk/adb" }, serial: "emulator-5580" };
const IOS = {
  platform: "ios",
  bins: { xcrun: "/usr/bin/xcrun", xattr: "/usr/bin/xattr", plutil: "/usr/bin/plutil" },
  udid: "11111111-2222-3333-4444-555555555555",
};

/** What bmgr prints when each of backup-restore's steps works. */
function bmgrOk(args) {
  if (args.includes("transport")) return ok(`Selected transport ${args.at(-1)}\n`);
  if (args.includes("enable")) return ok("Backup Manager now enabled\n");
  if (args.includes("backupnow")) {
    return ok(
      `Running incremental backup for 1 requested packages.\nPackage ${APP_ID} with result: Success\nBackup finished with result: Success\n`,
    );
  }
  return ok("Success\n");
}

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
    // backup-restore has no count, so a count expectation could never hold.
    for (const key of ["countAtLeast", "countAtMost"]) {
      assert.match(
        bad({ probe: "backup-restore", expect: { [key]: 0 } }, "android"),
        /backup-restore has no count/,
      );
    }
    assert.equal(bad({ probe: "backup-restore", expect: { contains: "x" } }, "android"), "");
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

describe("textProblem: printable text only", () => {
  it("refuses bidi overrides and isolates, zero-width and other format characters", () => {
    for (const ch of [
      "\u202e",
      "\u2066",
      "\u2069",
      "\u200b",
      "\u200f",
      "\ufeff",
      "\u2028",
      "\u2029",
      "\ue000",
    ]) {
      assert.match(textProblem(`present: ${ch}SSAP`, "label"), /printable/, JSON.stringify(ch));
      assert.ok(
        validateProbe({ probe: "log", text: "x", label: `a${ch}b` }, "ios").length,
        JSON.stringify(ch),
      );
      assert.ok(
        validateProbe({ probe: "log", text: "x", expect: { contains: `a${ch}b` } }, "ios").length,
      );
    }
    assert.equal(textProblem("Läuft — ok é 日本", "label"), null);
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
    // Android: the app's React Native tags only, plus its pid when it runs.
    const tagsOnly = probeCommands({ probe: "log", text: "x" }, { ...ANDROID, startMs });
    assert.equal(tagsOnly.length, 1);
    assert.deepEqual(tagsOnly[0].args, [
      "-s",
      "emulator-5580",
      "logcat",
      "-d",
      "-v",
      "brief",
      "-T",
      androidLogTime(startMs),
      "-s",
      "ReactNativeJS:V",
      "ReactNative:V",
    ]);
    const [, byPid] = probeCommands(
      { probe: "log", text: "x" },
      { ...ANDROID, startMs, pid: 4321 },
    );
    assert.deepEqual(byPid.args.slice(2), [
      "logcat",
      "-d",
      "-v",
      "brief",
      "-T",
      androidLogTime(startMs),
      "--pid",
      "4321",
    ]);
    assert.equal(androidLogTime(startMs), `${Math.floor(startMs / 1000)}.007`);
    assert.equal(parsePid("4321\n"), 4321);
    assert.equal(parsePid("4321 999\n"), 4321);
    assert.equal(parsePid(""), null);
    assert.equal(parsePid("pidof: not found"), null);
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

  it("bmgr's output, not its exit status, says whether a step worked", () => {
    const sel = `Selected transport ${LOCAL_TRANSPORT} (formerly com.google.android.gms/.backup.BackupTransportService)`;
    assert.equal(bmgrProblem("bmgr transport", sel), null);
    assert.match(
      bmgrProblem(
        "bmgr transport",
        `Unknown transport '${LOCAL_TRANSPORT}' specified; no changes made.`,
      ),
      /didn't select the local transport \(Unknown transport/,
    );
    assert.match(bmgrProblem("bmgr transport", ""), /no output/);
    assert.equal(bmgrProblem("bmgr enable", "Backup Manager now enabled"), null);
    assert.match(bmgrProblem("bmgr enable", "Backup Manager now disabled"), /didn't enable/);
    const good = [
      "Running incremental backup for 1 requested packages.",
      `Package ${APP_ID} with result: Success`,
      "Backup finished with result: Success",
    ].join("\n");
    assert.equal(bmgrProblem("bmgr backupnow", good), null);
    assert.match(
      bmgrProblem(
        "bmgr backupnow",
        `Package ${APP_ID} with result: Backup is not allowed\nBackup finished with result: Success`,
      ),
      /didn't report a successful backup \(Package eu\.drafto\.mobile with result: Backup is not allowed\)/,
    );
    assert.match(
      bmgrProblem(
        "bmgr backupnow",
        `Package ${APP_ID} with result: Success\nBackup finished with result: Transport error`,
      ),
      /Transport error/,
    );
    // Another package's success isn't this app's.
    assert.ok(
      bmgrProblem(
        "bmgr backupnow",
        "Package eu.drafto.mobileX with result: Success\nBackup finished with result: Success",
      ),
    );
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
  });

  it("files: expect and the count read every entry, not only the 200 shown", async () => {
    const big = path.join(container, "Documents", "attachment-cache", "many");
    mkdirSync(big);
    for (let i = 0; i < 250; i += 1)
      writeFileSync(path.join(big, `f${String(i).padStart(3, "0")}`), "");
    const { exec } = fakeExec(simctl);
    const run = (expect) =>
      runProbe({ probe: "files", path: "Documents/attachment-cache", expect }, ctx(), { exec });
    // Sorted, f249 is well past the 200th entry.
    const absent = await run({ absent: "many/f249" });
    assert.equal(absent.status, "FAIL", absent.detail);
    assert.doesNotMatch(absent.output, /f249/);
    assert.match(absent.output, /first 200 of 254 entries shown/);
    assert.equal((await run({ contains: "many/f249" })).status, "PASS");
    const count = await run({ countAtMost: 200 });
    assert.equal(count.status, "FAIL");
    assert.equal(count.count, 254);
  });

  it("files: a tree past the walk limit gives no verdict", async () => {
    const r = listInside(
      {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true, size: 0 }),
        readdirSync: () => Array.from({ length: 30 }, (_, i) => `d${i}`),
      },
      "/c",
      "/c/Documents",
    );
    assert.equal(r.tooMany, true);
    assert.equal(r.count, null);
    assert.ok(MAX_WALK_ENTRIES < 30 ** 3);
  });

  it("resolves the container for every probe: a clearState reinstall gives the app a new one", async () => {
    // Maestro's iOS clearState reinstalls the app: the next probe must read
    // the new container, never the old (deleted) one.
    const second = path.join(tmp, "Data", "Application", "DEF");
    mkdirSync(path.join(second, "Documents", "attachment-cache"), { recursive: true });
    writeFileSync(path.join(second, "Documents", "attachment-cache", "new.jpg"), "1");
    let current = container;
    const { exec, calls } = fakeExec((cmd, args) =>
      args[1] === "get_app_container" ? ok(`${current}\n`) : null,
    );
    const c = ctx();
    const step = { probe: "files", path: "Documents/attachment-cache" };
    const first = await runProbe(step, c, { exec });
    assert.match(first.output, /img\.jpg/);
    rmSync(container, { recursive: true, force: true });
    current = second;
    const after = await runProbe(step, c, { exec });
    assert.equal(after.status, "PASS");
    assert.match(after.output, /new\.jpg/);
    assert.doesNotMatch(after.output, /No such file/);
    assert.equal(calls.filter((x) => x.args[1] === "get_app_container").length, 2);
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

  it("a path the supervisor can't look up is an ERROR, never a missing path", async () => {
    const target = path.join(container, "Documents", "attachment-cache");
    const denied = (p) => {
      const err = new Error(`EACCES: permission denied, ${p}`);
      err.code = "EACCES";
      return err;
    };
    // realpath and lstat both refuse: a directory on the way can't be searched.
    const fs = {
      ...nodeFs,
      realpathSync: (p) => {
        if (p === target) throw denied(p);
        return nodeFs.realpathSync(p);
      },
      lstatSync: (p) => {
        if (p === target) throw denied(p);
        return nodeFs.lstatSync(p);
      },
    };
    assert.match(
      resolveInContainer(fs, container, "Documents/attachment-cache").error,
      /couldn't be looked up \(EACCES\)/,
    );
    // An ordinary missing path is still missing.
    assert.deepEqual(resolveInContainer(fs, container, "Documents/none"), { missing: true });
    const { exec } = fakeExec(simctl);
    const r = await runProbe(
      { probe: "files", path: "Documents/attachment-cache", expect: { countAtMost: 0 } },
      ctx(),
      { exec, fs },
    );
    assert.equal(r.status, "ERROR");
    assert.equal(r.count, null);
    assert.match(r.detail, /EACCES/);
    // A realpath that refuses while lstat works is no escape and no missing path either.
    const fs2 = {
      ...nodeFs,
      realpathSync: (p) => {
        if (p === target) throw denied(p);
        return nodeFs.realpathSync(p);
      },
    };
    assert.match(resolveInContainer(fs2, container, "Documents/attachment-cache").error, /EACCES/);
  });

  it("files: a directory or entry it can't read leaves no count and no verdict", async () => {
    const cache = path.join(container, "Documents", "attachment-cache");
    const sub = path.join(cache, "u1");
    const denied = (p) => {
      const err = new Error(`EACCES: permission denied, ${p}`);
      err.code = "EACCES";
      return err;
    };
    const unreadableDir = {
      ...nodeFs,
      readdirSync: (p, ...rest) => {
        if (p === sub) throw denied(p);
        return nodeFs.readdirSync(p, ...rest);
      },
    };
    const unstatable = {
      ...nodeFs,
      lstatSync: (p) => {
        if (p === path.join(sub, "img.jpg")) throw denied(p);
        return nodeFs.lstatSync(p);
      },
    };
    for (const fs of [unreadableDir, unstatable]) {
      const list = listInside(fs, container, cache);
      assert.match(list.incomplete, /couldn't be read \(EACCES\)/);
      assert.equal(list.count, null);
      const { exec } = fakeExec(simctl);
      for (const expect of [{ countAtMost: 0 }, { absent: "img.jpg" }]) {
        const r = await runProbe(
          { probe: "files", path: "Documents/attachment-cache", expect },
          ctx(),
          { exec, fs },
        );
        assert.equal(r.status, "ERROR", JSON.stringify(expect));
        assert.equal(r.count, null);
        assert.match(r.detail, /couldn't be read \(EACCES\); no verdict/);
      }
    }
    // An entry gone between readdir and lstat isn't there: it isn't listed,
    // and the listing still counts.
    const gone = {
      ...nodeFs,
      lstatSync: (p) => {
        if (p === path.join(sub, "img.jpg")) {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        }
        return nodeFs.lstatSync(p);
      },
    };
    const g = listInside(gone, container, cache);
    assert.equal(g.incomplete, undefined);
    assert.doesNotMatch(g.verdictText, /img\.jpg/);
    // An empty directory that reads is an empty listing.
    const empty = path.join(container, "Documents", "empty");
    mkdirSync(empty);
    const e = listInside(nodeFs, container, empty);
    assert.equal(e.count, 0);
    assert.equal(e.incomplete, undefined);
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
    // A secret anywhere in the app's log withholds the whole result, with no
    // count and no verdict: whether it is withheld never depends on `text`.
    assert.equal(r.status, "ERROR");
    assert.equal(r.count, null);
    assert.match(r.output, /^\[withheld: matched github-token\]$/);
    assert.match(r.detail, /no verdict/);
    const other = await runProbe({ probe: "log", text: "no such line" }, ctx(), { exec });
    assert.equal(other.status, "ERROR");
    assert.equal(other.count, null);
    const show = calls.find((c) => c.args.includes("show"));
    assert.equal(show.args.at(-1), 'process == "Drafto"');
  });

  it("log shows a few matching lines and counts them all", async () => {
    const log = [
      "Timestamp Ty Process[PID:TID]",
      ...Array.from(
        { length: 7 },
        (_, i) =>
          `2026-11-28 10:00:0${i} Df Drafto[1:2] Failed to exclude a folder from backups: ${i}`,
      ),
      "2026-11-28 10:00:09 Df Drafto[1:2] something else",
    ].join("\n");
    const { exec } = fakeExec((cmd, args) =>
      args.includes("show") ? ok(log) : cmd.endsWith("plutil") ? ok("Drafto\n") : null,
    );
    const r = await runProbe(
      { probe: "log", text: "Failed to exclude a folder from backups", expect: { countAtMost: 0 } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "FAIL");
    assert.equal(r.count, 7);
    assert.match(r.output, /^7 matching lines\n/);
    assert.equal(r.output.split("\n").length, 6);
    assert.doesNotMatch(r.output, /something else/);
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

  // A release build: run-as refuses, and root resolves the path first.
  const DATA = "/data/data/eu.drafto.mobile";
  const notDebuggable = ok("run-as: package not debuggable: eu.drafto.mobile\n");
  /**
   * An exec for the su fallback: <real> maps a readlink -f argument to its
   * real path (null: readlink fails, and `ls -d` says it's missing).
   */
  const suExec = (real, listing = "") =>
    fakeExec((cmd, args) => {
      if (args.includes("run-as")) return notDebuggable;
      if (args.includes("-d")) {
        const p = args.at(-2);
        return { code: 1, stdout: `ls: ${p}: No such file or directory\n`, timedOut: false };
      }
      if (args.includes("readlink")) {
        const p = args.at(-1);
        return Object.hasOwn(real, p)
          ? real[p] === null
            ? { code: 1, stdout: "", timedOut: false }
            : ok(`${real[p]}\n`)
          : ok(`${p}\n`);
      }
      if (args.includes("su")) return ok(listing);
      return null;
    });

  it("falls back to su on the app's data dir when run-as refuses a release build", async () => {
    const { exec, calls } = suExec({}, `${DATA}/files\n${DATA}/files/x.db\n`);
    const r = await runProbe({ probe: "files", path: "files" }, ctx(), { exec });
    assert.equal(r.status, "PASS", r.detail);
    assert.equal(r.output, "files\nfiles/x.db");
    assert.equal(r.count, 1);
    // The data dir and the path resolved as root, then find on the real path.
    assert.deepEqual(
      calls.slice(1).map((c) => c.args.slice(2)),
      [
        ["shell", "su", "0", "readlink", "-f", DATA],
        ["shell", "su", "0", "readlink", "-f", `${DATA}/files`],
        ["shell", "su", "0", "find", `${DATA}/files`, "-maxdepth", "3", "2>&1"],
      ],
    );
  });

  it("su: a path through a symlink, or out of the data dir, is refused before anything lists it", async () => {
    // files/attachment-cache/x -> /data: root would list /data/system.
    for (const real of ["/data/system", `${DATA}/files/elsewhere`]) {
      const { exec, calls } = suExec({ [`${DATA}/files/attachment-cache/x/system`]: real });
      const r = await runProbe(
        { probe: "files", path: "files/attachment-cache/x/system", expect: { absent: "y" } },
        ctx(),
        { exec },
      );
      assert.equal(r.status, "ERROR");
      assert.match(r.detail, /leads through a symlink or out of the app's data dir/);
      assert.ok(!calls.some((c) => c.args.includes("find") && c.args.includes("su")));
    }
  });

  it("su: a resolved data dir (a /data/user/0 link) is compared real path to real path", async () => {
    const U = "/data/user/0/eu.drafto.mobile";
    const { exec, calls } = suExec(
      { [DATA]: U, [`${DATA}/files`]: `${U}/files` },
      `${U}/files\n${U}/files/a.jpg\n`,
    );
    const r = await runProbe({ probe: "files", path: "files" }, ctx(), { exec });
    assert.equal(r.status, "PASS", r.detail);
    assert.equal(r.output, "files\nfiles/a.jpg");
    assert.ok(calls.at(-1).args.includes(`${U}/files`));
  });

  it("su: a missing parent reads No such file; su that can't resolve the data dir is unavailable", async () => {
    const missing = suExec({ [`${DATA}/files/gone/deeper`]: null });
    const r = await runProbe(
      { probe: "files", path: "files/gone/deeper", expect: { contains: NO_SUCH_FILE } },
      ctx(),
      { exec: missing.exec },
    );
    assert.equal(r.status, "PASS", r.detail);
    assert.equal(r.count, 0);
    // No su at all: never an `absent` pass on an empty output.
    const noSu = suExec({ [DATA]: null });
    const r2 = await runProbe(
      { probe: "files", path: "files", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec: noSu.exec },
    );
    assert.equal(r2.status, "ERROR");
    assert.match(r2.detail, /^unavailable: su couldn't resolve the app's data dir/);
  });

  // A failure of adb, run-as or find is never an empty listing: `absent` and
  // `countAtMost` would pass on nothing (#867's "the cache wasn't restored").
  it("files: a failed adb, run-as or find is an ERROR, not an empty listing", async () => {
    const step = {
      probe: "files",
      path: "files",
      expect: { absent: "attachment-cache", countAtMost: 0 },
    };
    for (const answer of [
      { code: 1, stdout: "", timedOut: false }, // adb: device offline (stderr)
      { code: 1, stdout: "run-as: unknown package: eu.drafto.mobile\n", timedOut: false },
      { code: 1, stdout: "find: files/x: Permission denied\nfiles\n", timedOut: false },
      // "No such file" for another path isn't this path missing.
      { code: 1, stdout: "find: files/other: No such file or directory\n", timedOut: false },
      { code: 255, stdout: "", timedOut: false },
      { code: null, stdout: "", timedOut: true },
      // exit 0 with no listing: find always prints its start path.
      ok(""),
    ]) {
      const r = await runProbe(step, ctx(), { exec: fakeExec(() => answer).exec });
      assert.equal(r.status, "ERROR", JSON.stringify(answer));
      assert.equal(r.count, null);
    }
    const r = await runProbe(
      { probe: "files", path: "files/attachment-cache", expect: { countAtMost: 0 } },
      ctx(),
      { exec: fakeExec(() => ({ code: 1, stdout: "", timedOut: false })).exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^find files\/attachment-cache exited 1 with no output/);
    // find's own "No such file" for the probed path, toybox or GNU, is an answer.
    for (const line of [
      "find: files/attachment-cache: No such file or directory",
      "find: ‘files/attachment-cache’: No such file or directory",
    ]) {
      const missing = await runProbe(
        { probe: "files", path: "files/attachment-cache", expect: { countAtMost: 0 } },
        ctx(),
        { exec: fakeExec(() => ({ code: 1, stdout: `${line}\n`, timedOut: false })).exec },
      );
      assert.equal(missing.status, "PASS", line);
    }
  });

  it("su: a failed find as root is an ERROR, not an empty listing", async () => {
    const { exec } = fakeExec((cmd, args) => {
      if (args.includes("run-as")) return notDebuggable;
      if (args.includes("readlink")) return ok(`${args.at(-1)}\n`);
      if (args.includes("find")) return { code: 1, stdout: "", timedOut: false };
      return null;
    });
    const r = await runProbe(
      { probe: "files", path: "files", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^find files exited 1/);
  });

  it("su: a readlink that fails for any reason but the path missing is unavailable, never No such file", async () => {
    const step = {
      probe: "files",
      path: "files/attachment-cache",
      expect: { contains: NO_SUCH_FILE, countAtMost: 0 },
    };
    const target = `${DATA}/files/attachment-cache`;
    const cases = [
      // readlink of the path times out, or adb drops on it.
      { readlink: { code: null, stdout: "", timedOut: true }, lsd: null },
      { readlink: { code: 127, stdout: "", timedOut: false }, lsd: null },
      // readlink fails silently, and the ls -d that would say why fails too.
      {
        readlink: { code: 1, stdout: "", timedOut: false },
        lsd: { code: 1, stdout: "", timedOut: false },
      },
      {
        readlink: { code: 1, stdout: "", timedOut: false },
        lsd: { code: null, stdout: "", timedOut: true },
      },
      {
        readlink: { code: 1, stdout: "", timedOut: false },
        lsd: { code: 1, stdout: `ls: ${target}: Permission denied\n`, timedOut: false },
      },
      // ls -d finds it after all: not missing either.
      { readlink: { code: 1, stdout: "", timedOut: false }, lsd: ok(`${target}\n`) },
    ];
    for (const { readlink, lsd } of cases) {
      const { exec, calls } = fakeExec((cmd, args) => {
        if (args.includes("run-as")) return notDebuggable;
        if (args.includes("-d")) return lsd;
        if (args.includes("readlink")) return args.at(-1) === DATA ? ok(`${DATA}\n`) : readlink;
        return ok("should not run\n");
      });
      const r = await runProbe(step, ctx(), { exec });
      assert.equal(r.status, "ERROR", JSON.stringify({ readlink, lsd }));
      assert.match(r.detail, /^unavailable: su couldn't resolve files\/attachment-cache/);
      assert.ok(!calls.some((c) => c.args.includes("find") && c.args.includes("su")));
    }
    // Only ls -d's own "No such file" for the path says it's missing.
    const { exec, calls } = suExec({ [target]: null });
    const r = await runProbe(step, ctx(), { exec });
    assert.equal(r.status, "PASS", r.detail);
    assert.deepEqual(calls.at(-1).args.slice(2), ["shell", "su", "0", "ls", "-d", target, "2>&1"]);
  });

  it("backup-restore: a listing that fails (not a missing dir) fails the round trip", async () => {
    const { exec } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("run-as") && args.includes("shared_prefs")) {
        return {
          code: 1,
          stdout: "ls: shared_prefs: No such file or directory\n",
          timedOut: false,
        };
      }
      if (args.includes("run-as")) return { code: 1, stdout: "", timedOut: false };
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^ls files exited 1 with no output/);
    assert.match(
      r.output,
      /ls shared_prefs: exited 1\nls: shared_prefs: No such file or directory/,
    );
    assert.match(r.output, /bmgr transport \(restore\): exited 0/);
  });

  it("backup-restore's listings go through the same su containment; a refused one is an ERROR", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("run-as")) return notDebuggable;
      if (args.includes("readlink")) {
        // files is a link to /data.
        return ok(args.at(-1) === `${DATA}/files` ? "/data\n" : `${args.at(-1)}\n`);
      }
      if (args.includes("su")) return ok("WebViewChromiumPrefs.xml\n");
      return bmgrOk(args);
    });
    // The refusal's text holds no "attachment-cache": an `absent` check
    // would pass on it if it counted as a listing.
    const r = await runProbe(
      { probe: "backup-restore", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^files leads through a symlink/);
    assert.match(r.output, /WebViewChromiumPrefs\.xml/);
    assert.match(r.output, /bmgr transport \(restore\): exited 0/);
    const su = calls.filter((c) => c.args.includes("su") && c.args.includes("ls"));
    assert.deepEqual(
      su.map((c) => c.args.slice(-2)),
      [[`${DATA}/shared_prefs`, "2>&1"]],
    );
  });

  it("backup-restore: a refused listing stops the steps after it, like files reports it", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("run-as")) return notDebuggable;
      if (args.includes("readlink")) {
        // shared_prefs is a link out of the data dir.
        return ok(args.at(-1) === `${DATA}/shared_prefs` ? "/data/system\n" : `${args.at(-1)}\n`);
      }
      if (args.includes("su")) return ok("x\n");
      return bmgrOk(args);
    });
    const r = await runProbe(
      { probe: "backup-restore", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^shared_prefs leads through a symlink/);
    assert.match(r.output, /not run: ls files/);
    assert.ok(!calls.some((c) => c.args.includes("ls") && c.args.includes("files")));
    // The same refusal from `files` alone is an ERROR too.
    const f = await runProbe(
      { probe: "files", path: "shared_prefs", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(f.status, "ERROR");
  });

  it("backup-restore changes nothing while the selected transport is unknown", async () => {
    for (const list of [
      { code: null, stdout: "", timedOut: true },
      { code: 1, stdout: "", timedOut: false },
      ok("  com.android.localtransport/.LocalTransport\n"),
    ]) {
      const { exec, calls } = fakeExec((cmd, args) =>
        args.includes("list") ? list : bmgrOk(args),
      );
      const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
      assert.equal(r.status, "ERROR");
      assert.match(r.detail, /^unavailable: bmgr list transports .*nothing was changed/);
      assert.equal(calls.length, 1);
    }
    // A local transport already selected needs no restore.
    const { exec, calls } = fakeExec((cmd, args) =>
      args.includes("list") ? ok(`  * ${LOCAL_TRANSPORT}\n`) : bmgrOk(args),
    );
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "PASS", r.detail);
    assert.ok(
      !calls.some((c) => c.args.includes("transport") && c.args.at(-1) !== LOCAL_TRANSPORT),
    );
  });

  it("backup-restore: a transport bmgr didn't put back is an ERROR, after the probe's own failure", async () => {
    const T = "com.google.android.gms/.backup.Transport";
    const restore = (failBackup) =>
      fakeExec((cmd, args) => {
        if (args.includes("list")) return ok(`  * ${T}\n`);
        if (args.includes("transport") && args.at(-1) === T) {
          return ok(`Unknown transport '${T}' specified; no changes made.\n`);
        }
        if (failBackup && args.includes("backupnow")) {
          return ok(`Package ${APP_ID} with result: Transport error\n`);
        }
        if (args.includes("ls")) return ok("x\n");
        return bmgrOk(args);
      });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec: restore(false).exec });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^the backup transport .* wasn't put back \(Unknown transport/);
    const both = await runProbe({ probe: "backup-restore" }, ctx(), { exec: restore(true).exec });
    assert.equal(both.status, "ERROR");
    assert.match(
      both.detail,
      /^bmgr backupnow didn't report a successful backup.*; also the backup transport .* wasn't put back/,
    );
    // bmgr naming another transport isn't a restore either.
    const other = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok(`  * ${T}\n`);
      if (args.includes("transport") && args.at(-1) === T) {
        return ok(`Selected transport ${LOCAL_TRANSPORT} (formerly ${LOCAL_TRANSPORT})\n`);
      }
      if (args.includes("ls")) return ok("x\n");
      return bmgrOk(args);
    });
    const o = await runProbe({ probe: "backup-restore" }, ctx(), { exec: other.exec });
    assert.equal(o.status, "ERROR");
    assert.match(o.detail, /wasn't put back/);
  });

  it("a probe's detail is filtered like its output: bmgr's words never carry a secret out", async () => {
    const token = `ghp_${"d".repeat(30)}`;
    const { exec } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args.includes("backupnow")) {
        return ok(`Package ${APP_ID} with result: error ${token} lane.user@example.com\n`);
      }
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.doesNotMatch(r.detail, /ghp_/);
    assert.match(r.detail, /^\[withheld: /);
    const mail = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args.includes("backupnow")) {
        return ok(`Package ${APP_ID} with result: error for lane.user@example.com\n`);
      }
      return bmgrOk(args);
    });
    const m = await runProbe({ probe: "backup-restore" }, ctx(), { exec: mail.exec });
    assert.match(m.detail, /error for \[email\]/);
    assert.doesNotMatch(m.detail, /lane\.user/);
  });

  it("log: a pidof that leaves the app's process unknown is an ERROR, not a tag-only read", async () => {
    for (const pidof of [
      { code: null, stdout: "", timedOut: true },
      { code: 127, stdout: "", timedOut: false },
      { code: 1, stdout: "error: closed\n", timedOut: false },
      ok("not-a-pid\n"),
    ]) {
      const { exec, calls } = fakeExec((cmd, args) =>
        args.includes("pidof") ? pidof : ok("W/ReactNativeJS( 1200): other\n"),
      );
      const r = await runProbe(
        { probe: "log", text: "Failed", expect: { countAtMost: 0 } },
        ctx(),
        { exec },
      );
      assert.equal(r.status, "ERROR", JSON.stringify(pidof));
      assert.match(r.detail, /^pidof /);
      assert.equal(r.count, null);
      assert.ok(!calls.some((c) => c.args.includes("logcat")));
    }
  });

  it("log reads only the app's own lines: its React Native tags and its pid", async () => {
    const T = "Failed to exclude a folder from backups";
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("pidof")) return ok("4321\n");
      if (args.includes("--pid")) {
        return ok(`W/ReactNativeJS( 4321): ${T}: now\nE/DraftoNative( 4321): ${T}: native\n`);
      }
      // The tag-filtered log: an earlier process of the app, and the running
      // one again (its lines come by pid, not twice).
      if (args.includes("-s") && args.includes("ReactNativeJS:V")) {
        return ok(
          `W/ReactNativeJS( 1200): ${T}: before the restart\nW/ReactNativeJS( 4321): ${T}: now\n`,
        );
      }
      return ok(`I/system_server( 99): ${T}\n`);
    });
    const r = await runProbe({ probe: "log", text: T, expect: { countAtMost: 0 } }, ctx(), {
      exec,
    });
    assert.equal(r.status, "FAIL");
    assert.equal(r.count, 3);
    assert.doesNotMatch(r.output, /system_server/);
    // Never the whole device log: every logcat names the app's tags or pid.
    const logcats = calls.filter((c) => c.args.includes("logcat"));
    assert.equal(logcats.length, 2);
    for (const c of logcats) {
      assert.ok(c.args.includes("-T"));
      assert.ok(c.args.includes("--pid") || c.args.includes("ReactNativeJS:V"));
    }
  });

  it("log with the app not running reads only its React Native tags", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("pidof")) return NOT_RUNNING;
      return ok("W/ReactNativeJS( 1200): hello\n");
    });
    const r = await runProbe({ probe: "log", text: "hello", expect: { countAtLeast: 1 } }, ctx(), {
      exec,
    });
    assert.equal(r.status, "PASS");
    assert.ok(!calls.some((c) => c.args.includes("--pid")));
  });

  it("a withheld output gives no count and no verdict, whatever `text` is", async () => {
    const token = `ghp_${"b".repeat(30)}`;
    const { exec } = fakeExec((cmd, args) =>
      args.includes("pidof") ? NOT_RUNNING : ok(`W/ReactNativeJS( 1): Authorization ${token}\n`),
    );
    for (const text of ["ghp_b", "zzz-not-there"]) {
      const r = await runProbe({ probe: "log", text, expect: { countAtLeast: 1 } }, ctx(), {
        exec,
      });
      assert.equal(r.status, "ERROR", text);
      assert.equal(r.count, null);
      assert.doesNotMatch(r.detail, /count/);
      assert.match(r.output, /^\[withheld:/);
    }
  });

  it("log matches `text` against the redacted line, so a count can't reveal an e-mail", async () => {
    const { exec } = fakeExec((cmd, args) =>
      args.includes("pidof")
        ? NOT_RUNNING
        : ok("W/ReactNativeJS( 1): signed in as lane.user@example.com\n"),
    );
    // A guessed prefix of the address finds nothing: the session never sees
    // the raw line, so neither the count nor the verdict may read it.
    for (const text of ["lane.user@ex", "lane.user", "example.com", "other@ex"]) {
      const r = await runProbe({ probe: "log", text, expect: { countAtLeast: 1 } }, ctx(), {
        exec,
      });
      assert.equal(r.status, "FAIL", text);
      assert.equal(r.count, 0, text);
      assert.match(r.output, /^0 matching lines$/, text);
    }
    // What the session is shown still matches, with the address redacted.
    const shown = await runProbe(
      { probe: "log", text: "signed in as [email]", expect: { countAtLeast: 1 } },
      ctx(),
      { exec },
    );
    assert.equal(shown.status, "PASS");
    assert.equal(shown.count, 1);
    assert.match(shown.output, /signed in as \[email\]/);
    assert.doesNotMatch(shown.output, /lane\.user/);
  });

  it("absent and contains read the whole output, not the capped one", async () => {
    // find's output isn't sorted: the entry the check is about can come after
    // the 4 KB the session is shown.
    const filler = Array.from({ length: 300 }, (_, i) => `files/a-long-entry-name-${i}.json`);
    const { exec } = fakeExec(() => ok(["files", ...filler, "files/attachment-cache"].join("\n")));
    const r = await runProbe(
      { probe: "files", path: "files", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.output.length, PROBE_OUTPUT_MAX);
    assert.doesNotMatch(r.output, /attachment-cache/);
    assert.equal(r.status, "FAIL");
    assert.match(r.detail, /"attachment-cache" present/);
    const c = await runProbe(
      { probe: "files", path: "files", expect: { contains: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(c.status, "PASS");
  });

  it("an output the secret scan matches never passes an absent check", async () => {
    const { exec } = fakeExec(() =>
      ok(`files\nfiles/attachment-cache\nfiles/ghp_${"c".repeat(30)}\n`),
    );
    const r = await runProbe(
      { probe: "files", path: "files", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.equal(r.count, null);
  });

  it("backup-restore runs its steps in order and puts the transport back", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.google.android.gms/.backup.Transport\n");
      if (args.includes("shared_prefs")) return ok("RCTAsyncLocalStorage.xml\n");
      if (args.includes("ls")) return ok("SQLite\n");
      return bmgrOk(args);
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
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /bmgr backupnow exited 1/);
    const seq = calls.map((c) => c.args.slice(2).join(" "));
    assert.ok(!seq.some((s) => s.startsWith("uninstall")), "no uninstall after a failed backup");
    assert.equal(seq.at(-1), "shell bmgr transport com.google.android.gms/.backup.Transport");
    assert.match(r.output, /not run: uninstall, install -r, ls shared_prefs, ls files/);
  });

  it("backup-restore restores the transport when a step throws, and reinstalls the app", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args[2] === "uninstall") throw new Error("adb died");
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    const seq = calls.map((c) => c.args.slice(2).join(" "));
    assert.deepEqual(seq.slice(-2), [
      "install -r /b/app-release.apk",
      "shell bmgr transport com.example/.T",
    ]);
    assert.equal(r.appMissing, undefined);
    assert.match(r.detail, /adb died/);
  });

  it("a step that throws and a reinstall that fails still report the app missing", async () => {
    const { exec } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args[2] === "install") throw new Error("adb gone");
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.equal(r.appMissing, true);
  });

  it("bmgr reporting a failed backup with exit 0 stops the round trip before the uninstall", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args.includes("backupnow")) {
        return ok(
          `Package ${APP_ID} with result: Transport error\nBackup finished with result: Transport error\n`,
        );
      }
      return bmgrOk(args);
    });
    const r = await runProbe(
      { probe: "backup-restore", expect: { absent: "attachment-cache" } },
      ctx(),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(
      r.detail,
      /didn't report a successful backup \(Package eu\.drafto\.mobile with result: Transport error\)/,
    );
    assert.ok(!calls.some((c) => c.args[2] === "uninstall"));
  });

  it("an unknown transport (exit 0) is a failure, not a backup", async () => {
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args.includes("transport") && args.includes(LOCAL_TRANSPORT)) {
        return ok(`Unknown transport '${LOCAL_TRANSPORT}' specified; no changes made.\n`);
      }
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /didn't select the local transport/);
    assert.ok(!calls.some((c) => c.args.includes("backupnow")));
  });

  it("a failed reinstall is tried again, to its own timeout, and the app is back", async () => {
    let installs = 0;
    const { exec, calls } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args[2] === "install") {
        installs += 1;
        return installs === 1
          ? { code: 1, stdout: "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n", timedOut: false }
          : ok("Success\n");
      }
      return bmgrOk(args);
    });
    // The round trip starts with just enough of the session left, and the
    // backup then takes the session to 10 s before its cap: the session's
    // cap binds for every command after it (the restore of the transport is
    // cut to 10 s), yet the uninstall, the install and the recovery still get
    // their own full timeouts.
    let now = 0;
    const deadlineMs = BACKUP_RESTORE_MIN_MS + 1000;
    const r = await runProbe({ probe: "backup-restore" }, ctx({ deadlineMs, nowMs: () => now }), {
      exec: async (cmd, args, opts) => {
        const out = await exec(cmd, args, opts);
        if (args.includes("backupnow")) now = deadlineMs - 10_000;
        return out;
      },
    });
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /install -r exited 1/);
    assert.equal(r.appMissing, undefined);
    assert.match(r.output, /^install -r \(recovery\): exited 0$/m);
    const inst = calls.filter((c) => c.args[2] === "install");
    assert.equal(inst.length, 2);
    for (const c of inst) assert.equal(c.timeoutMs, 5 * 60_000);
    assert.equal(calls.find((c) => c.args[2] === "uninstall").timeoutMs, 2 * 60_000);
    // The cap does bind: the commands that take it are cut to what's left.
    assert.equal(calls.at(-1).args.at(-1), "com.example/.T");
    assert.equal(calls.at(-1).timeoutMs, 10_000);
  });

  it("a reinstall that times out twice reports the app missing", async () => {
    const { exec } = fakeExec((cmd, args) => {
      if (args.includes("list")) return ok("  * com.example/.T\n");
      if (args[2] === "install") return { code: null, stdout: "", timedOut: true };
      return bmgrOk(args);
    });
    const r = await runProbe({ probe: "backup-restore" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.equal(r.appMissing, true);
    assert.match(r.detail, /the app is no longer installed/);
  });

  it("isn't started with too little of the session left", async () => {
    const { exec, calls } = fakeExec((cmd, args) => bmgrOk(args));
    const r = await runProbe(
      { probe: "backup-restore" },
      ctx({ deadlineMs: BACKUP_RESTORE_MIN_MS - 1, nowMs: () => 0 }),
      { exec },
    );
    assert.equal(r.status, "ERROR");
    assert.match(r.detail, /^unavailable: less than 12 minutes/);
    assert.equal(calls.length, 0);
  });

  it("a probe for the other platform never runs a command", async () => {
    const { exec, calls } = fakeExec(() => null);
    const r = await runProbe({ probe: "xattr", path: "files/x" }, ctx(), { exec });
    assert.equal(r.status, "ERROR");
    assert.equal(calls.length, 0);
  });
});
