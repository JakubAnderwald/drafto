// Unit tests for scripts/lib/device-lane.mjs — the factory's device lane
// (ADR-0099). Every exec (git, pnpm, gradle, xcodebuild, emulator, adb,
// simctl, maestro, gh) goes through injected fakes, so nothing here touches a
// device or builds anything. The ledger, run dirs, locks and build roots are
// real files in a temp dir.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  androidBuildArgs as androidBuildArgsForJdk,
  findJdkHomes,
  jdkMajor,
  DEV_REF,
  EMULATOR_SERIAL,
  INVALID_API_URL,
  OUTPUT_FILE,
  PROD_REF,
  STOP_REQUEST_FILE,
  androidApkPath,
  attemptsFor,
  buildEnv,
  buildExpoValues,
  classifyDeviceRun,
  checkHostStall,
  makeChecks,
  onRunCap,
  lateText,
  HOST_STALL_GRACE_MS,
  deviceAccountProblem,
  deviceLockPath,
  deviceRootFor,
  devEnvProblem,
  emulatorArgs,
  ensureNative,
  filterJunit,
  iosAppPath,
  judgeArtifact,
  ledgerPath,
  loadLedger,
  lockHolder,
  maestroArgs,
  main,
  parseArgv,
  readDeviceKnobs,
  releasePidLock,
  renderOutput,
  renderSecrets,
  runHousekeeping,
  runStart,
  initialOutput,
  runStatus,
  runStop,
  runSupervise,
  saveLedger,
  stoppedRunOutcome,
  takePidLock,
  PGIDS_FILE,
  SIGN_IN_PRELUDE,
  SIGN_IN_PRELUDE_STEPS,
  WARMUP_FLOW,
  LANGUAGE_CHECK_FLOW,
  flowDependsOnEarlier,
  killLingeringGroups,
  isAdbDrop,
  countAdbDrop,
  isSetupFlow,
  warmUpYaml,
  ensureDeviceWorktrees,
  installEnv,
  killGroup,
  killRecordedGroups,
  readGroups,
  runSelftestBuild,
  checkArtifact,
  guardedRun,
  mutateLedger,
  runSimUdid,
  ANDROID_MEDIA_PATH,
  MEDIA_FIXTURE,
  Interrupt,
} from "../lib/device-lane.mjs";
import { signInCleanStepsIosYaml } from "../lib/device-sign-in.mjs";
import { parseAllDocuments } from "yaml";

import {
  LANGUAGE_CHECK_FILE,
  POLISH_TEXTS,
  SIGN_IN_FAILED,
  firstLanguageTag,
  languageNote,
  polishCheckYaml,
  setSimLanguage,
  signInFailureLine,
} from "../lib/device-language.mjs";
import { flowNeedsSignIn } from "../lib/device-plan.mjs";
import { FAKE_USER_ID, fakeSupabase, uuidFor } from "./helpers/fake-supabase.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const PASSWORD = "Sup3r-Secret-Pw!42";
const EMAIL = "device-lane@example.com";
const EMU_PID = 5000;
const SUP_PID = 4242;
const TICK_PID = 1111;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const DEV_ENV_TEXT = [
  `EXPO_PUBLIC_SUPABASE_URL=https://${DEV_REF}.supabase.co`,
  "EXPO_PUBLIC_SUPABASE_ANON_KEY=anon-dev-key",
  "EXPO_PUBLIC_API_URL=https://drafto.eu",
  "",
].join("\n");
const GOOD_CONFIG = JSON.stringify({
  name: "Drafto",
  extra: { supabaseUrl: `https://${DEV_REF}.supabase.co`, apiUrl: INVALID_API_URL },
  android: { intentFilters: [{ data: [{ host: "drafto.eu" }] }] },
});
const PASS_XML = `<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" device="${EMULATOR_SERIAL}" tests="1" failures="0" time="95">
    <testcase id="android-all" name="android-all" classname="android-all" time="95.2" status="SUCCESS">
      <properties>
        <property name="tag" value="qa-10668"/>
      </properties>
    </testcase>
  </testsuite>
</testsuites>
`;
const FAIL_XML = `<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="Test Suite" device="emulator-5580" tests="1" failures="1" time="40">
    <testcase id="ios-all" name="ios-all" classname="ios-all" time="40.4" status="ERROR">
      <failure>Element not found: Text matching regex: Signed in as ${EMAIL} &amp; more
    at maestro.Orchestra.assert(Orchestra.kt:123)</failure>
    </testcase>
  </testsuite>
</testsuites>
`;

let tmp;
let h;

function makeHarness() {
  tmp = mkdtempSync(path.join(tmpdir(), "device-lane-"));
  const volume = path.join(tmp, "vol");
  const repoRoot = path.join(tmp, "repo");
  const home = path.join(tmp, "home");
  const sdk = path.join(tmp, "sdk");
  const javaHome = path.join(tmp, "jdk");
  for (const d of [volume, repoRoot, home, sdk, javaHome]) mkdirSync(d, { recursive: true });
  mkdirSync(path.join(repoRoot, "apps", "mobile"), { recursive: true });
  writeFileSync(path.join(repoRoot, "apps", "mobile", ".env"), DEV_ENV_TEXT);
  mkdirSync(path.join(repoRoot, "logs", "factory"), { recursive: true });
  const udid = "11111111-2222-3333-4444-555555555555";
  writeFileSync(
    path.join(repoRoot, "logs", "factory", "device-config.json"),
    JSON.stringify({ iosSimUdid: udid }),
  );
  const account = path.join(home, "device-account.env");
  writeFileSync(account, `E2E_TEST_EMAIL=${EMAIL}\nE2E_TEST_PASSWORD=${PASSWORD}\n`, {
    mode: 0o600,
  });
  chmodSync(account, 0o600);
  const env = {
    HOME: home,
    PATH: "/fakebin",
    FACTORY_DEVICE_VOLUME: volume,
    DRAFTO_BUILDS_VOLUME_DIR: volume,
    FACTORY_DEVICE_ACCOUNT_FILE: account,
    FACTORY_DEVICE_JAVA_HOME: javaHome,
    FACTORY_ANDROID_SDK: sdk,
  };
  const knobs = readDeviceKnobs(env);
  mkdirSync(knobs.dataDir, { recursive: true });
  writeFileSync(knobs.keystore, "keystore");
  mkdirSync(path.join(knobs.avdHome, "drafto-factory.avd"), { recursive: true });
  writeFileSync(path.join(knobs.avdHome, "drafto-factory.ini"), "");
  for (const p of ["android", "ios"]) {
    mkdirSync(path.join(deviceRootFor(knobs, p), "apps", "mobile"), { recursive: true });
    // The flows as the PR head has them (the lane reads them for sign-in needs).
    cpSync(
      path.join(REPO, "apps", "mobile", "e2e"),
      path.join(deviceRootFor(knobs, p), "apps", "mobile", "e2e"),
      {
        recursive: true,
      },
    );
  }
  const state = {
    tmp,
    volume,
    repoRoot,
    home,
    env,
    knobs,
    udid,
    account,
    memory: 1,
    volFree: 400,
    rootFree: 100,
    alive: new Set(),
    aliveGroups: new Set(),
    procs: [],
    calls: [],
    spawns: [],
    kills: [],
    gitCalls: [],
    prView: { state: "OPEN", headRefOid: SHA, files: [{ path: "apps/mobile/e2e/ios-all.yaml" }] },
    column: "Testing",
    apkContents: Buffer.from(`hermes bundle https://${DEV_REF}.supabase.co drafto.eu`),
    appConfig: GOOD_CONFIG,
    junit: PASS_XML,
    expoHash: null,
    onRun: null,
    brokenWorktrees: new Set(),
    repairFixes: false,
    javaHomeFound: null,
    clock: Date.now(),
    // What the language check after a failed sign-in finds on the screen.
    appInPolish: false,
  };
  const ok = (stdout = "") => ({ code: 0, stdout, timedOut: false });
  // The dev device account, behind the clean-up's injected fetch. `at` is how
  // many execs had run when the request went out, for ordering checks.
  state.supabase = fakeSupabase({ email: EMAIL, password: PASSWORD });
  state.fetches = [];
  const deps = {
    env,
    fs: nodeFs,
    fetch: (url, init) => {
      state.fetches.push({ url: String(url), at: state.calls.length });
      return state.supabase.fetch(url, init);
    },
    pid: TICK_PID,
    now: () => new Date(state.clock).toISOString(),
    nowMs: () => state.clock,
    sleep: async () => {},
    isExecutable: () => true,
    isPidAlive: (pid) => state.alive.has(pid),
    psCommand: async (pid) =>
      pid === SUP_PID ? `node device-lane.mjs _supervise ${state.runId ?? ""}` : "",
    listProcesses: async () => state.procs,
    groupAlive: (pgid) => state.alive.has(pgid) || state.aliveGroups.has(pgid),
    killGraceMs: 5,
    kill: (pid, signal) => {
      // Signal 0 only asks whether the process (or group) still exists.
      if (signal === 0) {
        const id = Math.abs(pid);
        return state.alive.has(id) || state.aliveGroups.has(id);
      }
      state.kills.push({ pid, signal });
      return true;
    },
    memoryPressure: async () => state.memory,
    freeDiskGb: async (dir) => (dir === volume ? state.volFree : state.rootFree),
    gh: async (args) =>
      args[0] === "pr"
        ? ok(JSON.stringify(state.prView))
        : { code: 1, stdout: "", timedOut: false },
    git: async (args, opts) => {
      state.gitCalls.push({ args, cwd: opts?.cwd });
      if (args[0] === "show") return ok("appId: eu.drafto.mobile\n---\n");
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
        return state.brokenWorktrees.has(opts?.cwd)
          ? { code: 128, stdout: "", timedOut: false }
          : ok("true\n");
      }
      if (args[0] === "rev-parse") return ok(`${SHA}\n`);
      if (args[0] === "worktree" && args[1] === "repair") {
        if (state.repairFixes) state.brokenWorktrees.delete(args[2]);
        return ok();
      }
      if (args[0] === "worktree" && args[1] === "add") {
        mkdirSync(path.join(args.at(-2), "apps", "mobile"), { recursive: true });
        state.brokenWorktrees.delete(args.at(-2));
        return ok();
      }
      return ok();
    },
    cardColumn: async () => state.column,
    expoFingerprint: async () => state.expoHash,
    exec: async (cmd, args) => {
      state.calls.push({ cmd, args: [...args] });
      if (cmd === "/usr/libexec/java_home") {
        return state.javaHomeFound
          ? { code: 0, stdout: `${state.javaHomeFound}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "Unable to find any JVMs" };
      }
      return { code: 0, stdout: "", stderr: 'openjdk version "21.0.4"' };
    },
    spawnDetached: async (command, args, opts) => {
      state.spawns.push({ command, args: [...args], env: opts.env });
      if (path.basename(command) === "emulator") {
        state.alive.add(EMU_PID);
        return { ok: true, pid: EMU_PID };
      }
      return { ok: true, pid: SUP_PID };
    },
    run: async (cmd, args, opts = {}) => {
      state.calls.push({ cmd, args: [...args], env: opts.env, cwd: opts.cwd });
      if (state.onRun) {
        const r = await state.onRun(cmd, args, opts);
        if (r) return r;
      }
      const base = path.basename(cmd);
      if (base === "git") return args.includes("rev-parse") ? ok(`${SHA}\n`) : ok();
      if (base === "pnpm") {
        if (args[0] === "exec")
          mkdirSync(path.join(opts.cwd, args[args.indexOf("--platform") + 1]), { recursive: true });
        return ok();
      }
      if (base === "pod") {
        mkdirSync(path.join(opts.cwd, "Pods"), { recursive: true });
        return ok();
      }
      if (cmd === "./gradlew") {
        const apk = path.join(opts.cwd, "app/build/outputs/apk/release/app-release.apk");
        mkdirSync(path.dirname(apk), { recursive: true });
        writeFileSync(apk, "apk");
        return ok();
      }
      if (base === "xcodebuild") {
        const app = path.join(
          args[args.indexOf("-derivedDataPath") + 1],
          "Build/Products/Release-iphonesimulator/Drafto.app",
        );
        mkdirSync(path.join(app, "EXConstants.bundle"), { recursive: true });
        writeFileSync(path.join(app, "EXConstants.bundle", "app.config"), state.appConfig);
        writeFileSync(path.join(app, "main.jsbundle"), state.apkContents);
        return ok();
      }
      if (base === "unzip") {
        if (args.length === 2) {
          writeFileSync(opts.stdoutFile, state.apkContents);
          return ok();
        }
        return ok(state.appConfig);
      }
      if (base === "adb") {
        if (args.includes("get-state")) return { code: 1, stdout: "", timedOut: false };
        if (args.includes("getprop")) return ok("1\n");
        if (args.includes("emu")) {
          state.alive.delete(EMU_PID);
          return ok();
        }
        if (args.includes("screencap")) {
          writeFileSync(opts.stdoutFile, PNG);
          return ok();
        }
        return ok();
      }
      if (base === "xcrun") {
        if (args.includes("io")) writeFileSync(args.at(-1), PNG);
        if (args.includes("list")) {
          return ok(
            JSON.stringify({
              devices: {
                ios27: [{ udid: state.udid, state: state.simBooted ? "Booted" : "Shutdown" }],
              },
            }),
          );
        }
        return ok();
      }
      if (base === "maestro" && args[3].endsWith(LANGUAGE_CHECK_FILE) && !state.appInPolish) {
        return { code: 1, stdout: "", timedOut: false };
      }
      if (base === "maestro") {
        writeFileSync(args[args.indexOf("--output") + 1], state.junit);
        return ok();
      }
      return ok();
    },
  };
  state.deps = deps;
  return state;
}

beforeEach(() => {
  h = makeHarness();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function start(extra = {}) {
  const r = await runStart(
    { issue: "874", pr: "926", sha: SHA, repoRoot: h.repoRoot, ...extra },
    h.deps,
  );
  if (r.started) h.runId = r.runId;
  return r;
}

/** Start, then run the supervisor in-process as the spawned pid would. */
async function startAndSupervise(extra = {}) {
  const r = await start(extra);
  assert.equal(r.started, true, JSON.stringify(r));
  h.deps.pid = SUP_PID;
  h.alive.add(SUP_PID);
  const output = await runSupervise({ runDir: r.runDir }, { deps: h.deps });
  return { r, output, runDir: r.runDir };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function callsOf(base) {
  return h.calls.filter((c) => path.basename(c.cmd) === base);
}

function emuKilled() {
  return callsOf("adb").some((c) => c.args.includes("emu") && c.args.includes("kill"));
}

describe("runStart deferrals and refusals", () => {
  it("defers under memory pressure", async () => {
    h.memory = 2;
    assert.equal((await start()).reason, "deferred:memory");
  });

  it("defers when the volume or the root disk is short", async () => {
    h.volFree = 24;
    assert.equal((await start()).reason, "deferred:disk");
    h.volFree = 400;
    h.rootFree = 7;
    assert.equal((await start()).reason, "deferred:disk");
  });

  it("defers when the volume isn't mounted", async () => {
    rmSync(h.volume, { recursive: true, force: true });
    const r = await start();
    assert.equal(r.reason, "deferred:disk");
    assert.equal(r.volume, "missing");
  });

  it("defers while a beta build lock holds a live pid, not a dead one", async () => {
    const lock = path.join(h.volume, "drafto-beta-mobile.lock");
    writeFileSync(lock, "777\n");
    h.alive.add(777);
    assert.equal((await start()).reason, "deferred:beta-build");
    h.alive.delete(777);
    assert.equal((await start()).started, true);
  });

  it("defers while another run holds the slot or the device lock", async () => {
    const first = await start();
    assert.equal(first.started, true);
    assert.equal((await start()).reason, "deferred:busy");
    // A slot freed by hand, but the device lock still held by a live supervisor.
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    ledger.inFlight = null;
    await saveLedger(ledger, ledgerPath(h.repoRoot));
    h.alive.add(SUP_PID);
    assert.equal((await start()).reason, "deferred:busy");
  });

  it("enforces the attempt cap unless --force-attempt", async () => {
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    ledger.attempts["874"] = { [SHA]: 2 };
    await saveLedger(ledger, ledgerPath(h.repoRoot));
    const r = await start();
    assert.equal(r.reason, "attempts");
    const forced = await start({ forceAttempt: true });
    assert.equal(forced.started, true);
    assert.equal(forced.attempt, 3);
  });

  it("refuses when the PR head moved or the PR closed", async () => {
    h.prView = { ...h.prView, headRefOid: OTHER_SHA };
    assert.equal((await start()).reason, "head-moved");
    h.prView = { ...h.prView, headRefOid: SHA, state: "CLOSED" };
    assert.equal((await start()).reason, "head-moved");
  });

  it("refuses a web-only PR unless platforms are named", async () => {
    h.prView.files = [{ path: "apps/web/src/app/page.tsx" }];
    assert.equal((await start()).reason, "not-applicable");
    const r = await start({ platforms: "android" });
    assert.equal(r.started, true);
    assert.deepEqual(r.platforms, { android: { flows: ["apps/mobile/e2e/android-all.yaml"] } });
  });

  it("refuses an account file that isn't mode 600", async () => {
    chmodSync(h.account, 0o644);
    const r = await start();
    assert.equal(r.reason, "account");
    assert.equal(r.problem, "mode");
  });

  it("starts #926 on iOS only and hands the device lock to the supervisor", async () => {
    const r = await start();
    assert.equal(r.started, true);
    assert.deepEqual(r.platforms, { ios: { flows: ["apps/mobile/e2e/ios-all.yaml"] } });
    const spawn = h.spawns[0];
    assert.equal(path.basename(spawn.command), "nice");
    assert.deepEqual(spawn.args.slice(0, 2), ["-n", "10"]);
    assert.ok(spawn.args.includes("_supervise"));
    assert.equal(lockHolder(deviceLockPath(h.knobs), h.deps).pid, SUP_PID);
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight.pid, SUP_PID);
    assert.equal(attemptsFor(ledger, "874", SHA), 1);
    const metaText = readFileSync(path.join(r.runDir, "meta.json"), "utf8");
    assert.ok(!metaText.includes(PASSWORD));
    // The supervisor's environment is the allowlist: no account values.
    assert.ok(!JSON.stringify(spawn.env).includes(PASSWORD));
  });
});

describe("artifact check", () => {
  it("accepts a dev config with the .invalid API URL, even with drafto.eu elsewhere", () => {
    assert.deepEqual(judgeArtifact({ readOk: true, prodFound: false, configText: GOOD_CONFIG }), {
      ok: true,
      problem: null,
    });
  });

  it("refuses the prod ref, a missing dev ref, and any other API URL", () => {
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: true, configText: GOOD_CONFIG }).problem,
      "prod-ref",
    );
    const noDev = GOOD_CONFIG.replaceAll(DEV_REF, "someotherref");
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: noDev }).problem,
      "no-dev-ref",
    );
    const devUrl = `https://${DEV_REF}.supabase.co`;
    const prodApi = JSON.stringify({
      extra: { supabaseUrl: devUrl, apiUrl: "https://drafto.eu" },
    });
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: prodApi }).problem,
      "api-url",
    );
    const noApi = JSON.stringify({ extra: { supabaseUrl: devUrl } });
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: noApi }).problem,
      "api-url",
    );
    // A dev ref somewhere else doesn't make the client's URL a dev one.
    const otherUrl = JSON.stringify({
      extra: {
        supabaseUrl: "https://someotherref.supabase.co",
        apiUrl: INVALID_API_URL,
        note: DEV_REF,
      },
    });
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: otherUrl }).problem,
      "supabase-url",
    );
    const noUrl = JSON.stringify({ extra: { apiUrl: INVALID_API_URL, note: DEV_REF } });
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: noUrl }).problem,
      "supabase-url",
    );
    assert.equal(
      judgeArtifact({ readOk: true, prodFound: false, configText: null }).problem,
      "no-app-config",
    );
    assert.equal(
      judgeArtifact({ readOk: false, prodFound: false, configText: GOOD_CONFIG }).problem,
      "unreadable",
    );
  });

  it("a prod ref in the APK: unavailable:artifact-not-dev, nothing installs or boots", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.apkContents = Buffer.from(`bundle https://${PROD_REF}.supabase.co`);
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.android.state, "unavailable:artifact-not-dev");
    assert.equal(h.spawns.filter((s) => path.basename(s.command) === "emulator").length, 0);
    assert.ok(!callsOf("adb").some((c) => c.args.includes("install")));
    assert.ok(!callsOf("maestro").length);
  });

  it("an iOS app whose config has the drafto.eu API URL is refused", async () => {
    h.appConfig = JSON.stringify({ extra: { supabaseUrl: DEV_REF, apiUrl: "https://drafto.eu" } });
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.ios.state, "unavailable:artifact-not-dev");
    assert.ok(!callsOf("xcrun").some((c) => c.args.includes("install")));
  });
});

describe("dev env", () => {
  it("devEnvProblem and buildExpoValues fail closed", () => {
    assert.equal(devEnvProblem(DEV_ENV_TEXT), null);
    assert.equal(devEnvProblem(`${DEV_ENV_TEXT}X=${PROD_REF}\n`), "prod-ref");
    assert.equal(devEnvProblem("EXPO_PUBLIC_SUPABASE_URL=https://x.supabase.co\n"), "no-dev-ref");
    assert.equal(devEnvProblem(""), "missing");
    const values = buildExpoValues(DEV_ENV_TEXT);
    assert.equal(values.EXPO_PUBLIC_API_URL, INVALID_API_URL);
    assert.equal(values.EXPO_PUBLIC_E2E_PROBES, "1");
    assert.throws(() => buildExpoValues(`EXPO_PUBLIC_X=${PROD_REF}`));
  });

  it("buildEnv signs with the factory keystore and leaks nothing from the parent env", () => {
    const env = buildEnv(
      { ...h.env, GH_TOKEN: "gh-secret", ANDROID_KEYSTORE_PASSWORD: "release-pw" },
      {
        bins: { node: process.execPath, pnpm: "/fakebin/pnpm" },
        knobs: h.knobs,
        platform: "android",
        expoValues: buildExpoValues(DEV_ENV_TEXT),
      },
    );
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.ANDROID_KEYSTORE_PATH, h.knobs.keystore);
    assert.equal(env.ANDROID_KEYSTORE_PASSWORD, "android");
    assert.equal(env.EXPO_PUBLIC_API_URL, INVALID_API_URL);
    assert.ok(!JSON.stringify(env).includes("drafto-secrets"));
  });

  it("removes .env.production and other env files from the build root", async () => {
    const mobile = path.join(deviceRootFor(h.knobs, "ios"), "apps", "mobile");
    writeFileSync(path.join(mobile, ".env.production"), `X=${PROD_REF}`);
    writeFileSync(path.join(mobile, ".env.local"), "X=1");
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.ios.state, "done");
    assert.ok(!existsSync(path.join(mobile, ".env.production")));
    assert.ok(!existsSync(path.join(mobile, ".env.local")));
    assert.equal(readFileSync(path.join(mobile, ".env"), "utf8"), DEV_ENV_TEXT);
  });

  it("refuses a source .env with the prod ref before installing anything", async () => {
    writeFileSync(
      path.join(h.repoRoot, "apps", "mobile", ".env"),
      `EXPO_PUBLIC_SUPABASE_URL=https://${PROD_REF}.supabase.co\n`,
    );
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.ios.state, "unavailable:env-not-dev");
    assert.equal(callsOf("pnpm").length, 0);
  });
});

describe("native fingerprint", () => {
  function ctxFor(platform) {
    const runDir = path.join(h.tmp, "run");
    mkdirSync(runDir, { recursive: true });
    return {
      deps: h.deps,
      meta: {
        knobs: h.knobs,
        bins: { pnpm: "/fakebin/pnpm", pod: "/fakebin/pod" },
        paths: { betaLocks: [] },
      },
      status: { child: null },
      platDir: runDir,
      checkpoint: async () => {},
      interruptReason: async () => null,
      log: () => {},
      platform,
    };
  }

  it("runs prebuild on a mismatch and skips it when the fingerprint matches", async () => {
    const root = deviceRootFor(h.knobs, "android");
    const ctx = ctxFor("android");
    const values = buildExpoValues(DEV_ENV_TEXT);
    const first = await ensureNative(ctx, root, "android", values, {});
    assert.equal(first.cached, false);
    assert.equal(callsOf("pnpm").filter((c) => c.args.includes("prebuild")).length, 1);
    assert.equal(
      readFileSync(path.join(root, "apps/mobile/android/local.properties"), "utf8"),
      `sdk.dir=${h.knobs.androidSdk}\n`,
    );
    const second = await ensureNative(ctx, root, "android", values, {});
    assert.equal(second.cached, true);
    assert.equal(callsOf("pnpm").filter((c) => c.args.includes("prebuild")).length, 1);
    // A changed native input (here: an env value) prebuilds again.
    await ensureNative(ctx, root, "android", { ...values, EXPO_PUBLIC_X: "1" }, {});
    assert.equal(callsOf("pnpm").filter((c) => c.args.includes("prebuild")).length, 2);
  });

  it("uses @expo/fingerprint's hash when it has one, and pod-installs iOS", async () => {
    const root = deviceRootFor(h.knobs, "ios");
    const ctx = ctxFor("ios");
    h.expoHash = "abc123abc123abc123";
    const values = buildExpoValues(DEV_ENV_TEXT);
    await ensureNative(ctx, root, "ios", values, {});
    assert.equal(callsOf("pod").length, 1);
    assert.equal((await ensureNative(ctx, root, "ios", values, {})).cached, true);
    h.expoHash = "def456def456def456";
    assert.equal((await ensureNative(ctx, root, "ios", values, {})).cached, false);
  });
});

describe("supervisor", () => {
  it("writes device-output.json to the contract and a shots manifest", async () => {
    h.prView.files = [{ path: "packages/shared/src/x.ts" }];
    const { output, runDir } = await startAndSupervise();
    const disk = readJson(path.join(runDir, OUTPUT_FILE));
    assert.deepEqual(disk, output);
    assert.deepEqual(Object.keys(disk).sort(), [
      "cleanup",
      "finishedAt",
      "issue",
      "mode",
      "platforms",
      "pr",
      "runEpochs",
      "runId",
      "sha",
      "startedAt",
      "trigger",
      "version",
    ]);
    assert.equal(disk.version, 1);
    assert.equal(disk.issue, 874);
    assert.equal(disk.pr, 926);
    assert.equal(disk.sha, SHA);
    assert.equal(disk.mode, "smoke");
    assert.equal(disk.trigger, "testing");
    assert.match(disk.finishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(Object.keys(disk.platforms), ["android", "ios"]);
    for (const p of ["android", "ios"]) {
      const entry = disk.platforms[p];
      assert.deepEqual(Object.keys(entry).sort(), ["build", "flows", "state", "verdict"]);
      assert.equal(entry.state, "done");
      assert.equal(entry.verdict, "PASS");
      assert.equal(typeof entry.build.cached, "boolean");
      assert.equal(typeof entry.build.durationS, "number");
      assert.equal(entry.flows.length, 1);
      assert.deepEqual(Object.keys(entry.flows[0]).sort(), [
        "durationS",
        "failure",
        "name",
        "status",
      ]);
      assert.equal(entry.flows[0].name, `${p}-all.yaml`);
      assert.equal(entry.flows[0].status, "PASS");
      assert.equal(entry.flows[0].failure, null);
    }
    const shots = readJson(path.join(runDir, "evidence", "shots.json"));
    assert.equal(shots.length, 2);
    assert.deepEqual(shots[0].file, "device-android/01-android-all.png");
    assert.match(shots[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(shots[0].pass, "final");
    assert.equal(shots[1].platform, "ios");
    assert.ok(existsSync(path.join(runDir, "evidence", "device-ios", "01-ios-all.png")));
    // Android ran before iOS, and its emulator was down before the simulator booted.
    const order = h.calls
      .map((c, i) => ({ c, i }))
      .filter(
        ({ c }) =>
          (path.basename(c.cmd) === "adb" && c.args.includes("emu")) ||
          (path.basename(c.cmd) === "xcrun" && c.args.includes("boot")),
      );
    assert.ok(order.length >= 2);
    assert.ok(order[0].c.args.includes("emu"));
    // The run ended cleanly: exit.json, the lock released, private/ gone.
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.interrupt, null);
    assert.equal(exit.error, null);
    assert.equal(existsSync(deviceLockPath(h.knobs)), false);
    assert.equal(existsSync(path.join(runDir, "private")), false);
  });

  it("never puts the password in argv, a log or the output; Maestro gets it by env", async () => {
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    const { runDir } = await startAndSupervise();
    const maestro = callsOf("maestro");
    // Per platform: the warm-up, then the smoke flow.
    assert.equal(maestro.length, 4);
    for (const c of maestro) {
      assert.equal(c.env.MAESTRO_E2E_TEST_PASSWORD, PASSWORD);
      assert.ok(c.args.includes(`E2E_TEST_EMAIL=${EMAIL}`));
      assert.ok(c.args.some((a) => /^RUN_ID=\d{10}$/.test(a)));
    }
    for (const c of h.calls) {
      assert.ok(!c.args.some((a) => String(a).includes(PASSWORD)), `${c.cmd} argv`);
      if (path.basename(c.cmd) !== "maestro") {
        assert.ok(!JSON.stringify(c.env ?? {}).includes(PASSWORD), `${c.cmd} env`);
      }
    }
    for (const s of h.spawns) {
      assert.ok(!s.args.some((a) => String(a).includes(PASSWORD)));
      assert.ok(!JSON.stringify(s.env ?? {}).includes(PASSWORD));
    }
    for (const f of ["supervisor.log", OUTPUT_FILE, "meta.json", "exit.json"]) {
      const text = existsSync(path.join(runDir, f))
        ? readFileSync(path.join(runDir, f), "utf8")
        : "";
      assert.ok(!text.includes(PASSWORD), f);
    }
  });

  it("maestroArgs has no password slot at all", () => {
    const args = maestroArgs({
      deviceId: "x",
      flowPath: "f",
      junit: "j",
      rawDir: "/r",
      runEpoch: 1,
      email: EMAIL,
    });
    assert.ok(!args.join(" ").includes("PASSWORD"));
  });

  it("a FAIL flow reports FAIL with a filtered first line", async () => {
    h.junit = FAIL_XML;
    const { output } = await startAndSupervise();
    const ios = output.platforms.ios;
    assert.equal(ios.verdict, "FAIL");
    assert.equal(ios.flows[0].status, "FAIL");
    assert.equal(
      ios.flows[0].failure,
      "Element not found: Text matching regex: Signed in as [email] & more",
    );
  });

  it("a flow that throws: the device is still shut down", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") throw new Error("boom");
      return null;
    };
    const { output, runDir } = await startAndSupervise();
    assert.ok(emuKilled());
    assert.equal(output.platforms.android.state, "failed:error");
    assert.equal(readJson(path.join(runDir, "exit.json")).error, "boom");
    assert.equal(existsSync(deviceLockPath(h.knobs)), false);
  });

  it("a boot that fails stops the emulator and doesn't reach Maestro", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.onRun = (cmd, args) =>
      path.basename(cmd) === "adb" && args.includes("getprop")
        ? { code: 1, stdout: "", timedOut: false }
        : null;
    let t = 0;
    h.deps.nowMs = () => h.clock + (t += 60_000);
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.android.state, "failed:boot-timeout");
    assert.ok(emuKilled());
    assert.equal(callsOf("maestro").length, 0);
  });

  it("critical memory pressure mid-run stops it (retry:memory) and shuts the device down", async () => {
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") h.memory = 4;
      return null;
    };
    const { output, runDir } = await startAndSupervise();
    assert.equal(output.platforms.android.state, "stopped:memory");
    assert.equal(output.platforms.ios.state, "stopped:memory");
    assert.ok(emuKilled());
    assert.ok(!callsOf("xcrun").some((c) => c.args.includes("boot")));
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.deepEqual(classifyDeviceRun({ exit, output }), {
      state: "retry:memory",
      refund: "attempt",
    });
  });

  it("a beta lock appearing mid-build stops the run (retry:beta-build)", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "xcodebuild") {
        writeFileSync(path.join(h.volume, "drafto-beta-mobile.lock"), "888\n");
        h.alive.add(888);
      }
      return null;
    };
    const { output, runDir } = await startAndSupervise();
    assert.equal(output.platforms.ios.state, "stopped:beta-build");
    const exit = readJson(path.join(runDir, "exit.json"));
    // The run yields to the beta and its attempt is given back: it retries later.
    assert.deepEqual(classifyDeviceRun({ exit, output }), {
      state: "retry:beta-build",
      refund: "attempt",
    });
    assert.ok(callsOf("xcrun").some((c) => c.args.includes("shutdown")));
  });

  it("a stop signal mid-flow: the reason from stop-request.json, devices down", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") {
        writeFileSync(
          path.join(runDir, STOP_REQUEST_FILE),
          JSON.stringify({ reason: "head-moved" }),
        );
        process.emit("SIGTERM");
      }
      return null;
    };
    const r = await start();
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:head-moved");
    assert.ok(emuKilled());
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.terminated, true);
    assert.deepEqual(classifyDeviceRun({ exit, output }), {
      state: "stopped:head-moved",
      refund: "attempt",
    });
  });

  it("a step returning over 10 min past deadlineAt is a host stall, not the time limit", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") {
        const { deadlineAt } = readJson(path.join(runDir, "meta.json"));
        h.clock = Date.parse(deadlineAt) + (15 * 60 + 41) * 60_000;
      }
      return null;
    };
    const r = await start();
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:host-stall");
    assert.equal(output.platforms.android.hostStall.lateMin, 941);
    assert.equal(output.hostStall.by, "step");
    assert.equal(output.hostStall.lateMin, 941);
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.interrupt, "stopped:host-stall");
    assert.deepEqual(exit.hostStall, output.hostStall);
    assert.match(
      readFileSync(path.join(runDir, "supervisor.log"), "utf8"),
      /host stall: a step returned 15 h 41 m late \(deadline \S+, now \S+\)/,
    );
    assert.ok(emuKilled());
    assert.deepEqual(classifyDeviceRun({ exit, output }), {
      state: "timeout:host-stall",
      refund: "none",
    });
  });

  it("an adb drop in a step that returns past the grace window is still counted", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd, args, opts) => {
      if (path.basename(cmd) !== "maestro") return null;
      const { deadlineAt } = readJson(path.join(runDir, "meta.json"));
      h.clock = Date.parse(deadlineAt) + (15 * 60 + 41) * 60_000;
      appendFileSync(opts.stdoutFile, "java.io.IOException: device offline\n");
      return { code: 1, stdout: "", timedOut: false };
    };
    const r = await start({ platforms: "android" });
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:host-stall");
    assert.equal(output.platforms.android.adbDrops.total, 1);
  });

  it("a stop signal landing past the grace window reads as a host stall", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") {
        const { deadlineAt } = readJson(path.join(runDir, "meta.json"));
        h.clock = Date.parse(deadlineAt) + HOST_STALL_GRACE_MS + 60_000;
        process.emit("SIGTERM");
      }
      return null;
    };
    const r = await start();
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:host-stall");
    assert.equal(output.hostStall.by, "signal");
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(classifyDeviceRun({ exit, output }).state, "timeout:host-stall");
  });

  it("a stop signal 9 min past deadlineAt stays an ordinary stop", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro") {
        const { deadlineAt } = readJson(path.join(runDir, "meta.json"));
        h.clock = Date.parse(deadlineAt) + 9 * 60_000;
        process.emit("SIGTERM");
      }
      return null;
    };
    const r = await start();
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:signal");
    assert.equal(output.hostStall, undefined);
    assert.equal(readJson(path.join(runDir, "exit.json")).hostStall, null);
  });

  it("a missing AVD, keystore or simulator is unavailable, not a failure", async () => {
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    rmSync(h.knobs.keystore);
    writeFileSync(path.join(h.repoRoot, "logs", "factory", "device-config.json"), "{}");
    const { output } = await startAndSupervise();
    assert.equal(output.platforms.android.state, "unavailable:no-keystore");
    assert.equal(output.platforms.ios.state, "unavailable:no-simulator");
    assert.equal(
      classifyDeviceRun({ exit: { interrupt: null, error: null }, output }).state,
      "unavailable",
    );
  });

  it("signs Android with injected signing and the emulator stays on port 5580", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    await startAndSupervise();
    const gradle = h.calls.find((c) => c.cmd === "./gradlew");
    assert.ok(gradle.args.includes(`-Pandroid.injected.signing.store.file=${h.knobs.keystore}`));
    assert.ok(gradle.args.includes("-PreactNativeArchitectures=arm64-v8a"));
    assert.equal(gradle.env.GRADLE_USER_HOME, h.knobs.gradleHome);
    assert.equal(gradle.env._JAVA_OPTIONS, "--enable-native-access=ALL-UNNAMED");
    assert.equal(gradle.env.EXPO_PUBLIC_API_URL, INVALID_API_URL);
    const emu = h.spawns.find((s) => path.basename(s.command) === "emulator");
    assert.deepEqual(emu.args, emulatorArgs());
    assert.equal(emu.env.ANDROID_AVD_HOME, h.knobs.avdHome);
    for (const c of callsOf("adb")) {
      assert.deepEqual(c.args.slice(0, 2), ["-s", EMULATOR_SERIAL], c.args.join(" "));
    }
    assert.ok(existsSync(androidApkPath(deviceRootFor(h.knobs, "android"))));
    assert.ok(!existsSync(iosAppPath(deviceRootFor(h.knobs, "ios"))));
  });
});

describe("housekeeping and stop", () => {
  it("stops a running run whose PR head moved, refunding the attempt", async () => {
    const r = await start();
    h.alive.add(SUP_PID);
    h.prView = { ...h.prView, headRefOid: OTHER_SHA };
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.state, "terminated");
    assert.equal(out.reason, "head-moved");
    assert.ok(h.kills.some((k) => k.pid === -SUP_PID && k.signal === "SIGTERM"));
    assert.deepEqual(readJson(path.join(r.runDir, STOP_REQUEST_FILE)), { reason: "head-moved" });
    // The slot stays, marked stopping, until the supervisor has gone.
    let ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight.stopping.reason, "head-moved");
    assert.equal(attemptsFor(ledger, "874", SHA), 1);
    assert.equal((await start()).reason, "deferred:busy");
    assert.equal((await runHousekeeping({ repoRoot: h.repoRoot }, h.deps)).state, "stopping");
    // It shut down and wrote exit.json: finalised, refunded once.
    h.alive.delete(SUP_PID);
    writeFileSync(
      path.join(r.runDir, "exit.json"),
      JSON.stringify({ interrupt: "stopped:head-moved" }),
    );
    const done = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(done.state, "stopped");
    assert.equal(done.escalated, false);
    ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight, null);
    assert.equal(attemptsFor(ledger, "874", SHA), 0);
    assert.equal(ledger.last["874"].state, "stopped:head-moved");
  });

  it("a stopped supervisor that doesn't exit is SIGKILLed and cleaned up after", async () => {
    const r = await start();
    h.alive.add(SUP_PID);
    const out = await runStop({ repoRoot: h.repoRoot, issue: "874", reason: "stop" }, h.deps);
    assert.equal(out.state, "stopping");
    // Still wedged five minutes later: SIGKILLed, but it stays alive (stuck
    // in I/O), so the slot stays reserved and nothing is cleaned up or refunded.
    const later = (min) => new Date(h.clock + min * 60_000).toISOString();
    const kill = await runHousekeeping({ repoRoot: h.repoRoot, now: later(6) }, h.deps);
    assert.equal(kill.state, "stopping");
    assert.equal(kill.escalated, true);
    assert.equal(h.kills.filter((k) => k.pid === -SUP_PID && k.signal === "SIGKILL").length, 1);
    assert.ok(!emuKilled());
    let ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight.stopping.killedAt, later(6).replace(/\.\d{3}Z$/, "Z"));
    assert.equal(attemptsFor(ledger, "874", SHA), 1);
    assert.equal(
      (await runHousekeeping({ repoRoot: h.repoRoot, now: later(7) }, h.deps)).state,
      "stopping",
    );
    assert.equal(h.kills.filter((k) => k.pid === -SUP_PID && k.signal === "SIGKILL").length, 1);
    // It has really exited: cleaned up after, finalised, refunded once.
    h.alive.delete(SUP_PID);
    const done = await runHousekeeping({ repoRoot: h.repoRoot, now: later(8) }, h.deps);
    assert.equal(done.state, "stopped");
    assert.equal(done.escalated, true);
    assert.ok(emuKilled());
    ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight, null);
    assert.equal(attemptsFor(ledger, "874", SHA), 0);
  });

  it("stops a run whose card left Testing / In Test, keeping the attempt spent", async () => {
    await start();
    h.alive.add(SUP_PID);
    h.column = "Released";
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.reason, "left-column");
    assert.equal(out.refund, "none");
    assert.equal(attemptsFor(await loadLedger(ledgerPath(h.repoRoot)), "874", SHA), 1);
  });

  it("leaves a healthy run running, also in In Test", async () => {
    await start();
    h.alive.add(SUP_PID);
    h.column = "In Test";
    assert.equal((await runHousekeeping({ repoRoot: h.repoRoot }, h.deps)).state, "running");
  });

  it("collects a finished run", async () => {
    const { runDir } = await startAndSupervise();
    h.alive.delete(SUP_PID);
    h.deps.pid = TICK_PID;
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.state, "done");
    assert.equal(out.outcome, "done:PASS");
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight, null);
    assert.equal(ledger.last["874"].runDir, runDir);
  });

  it("a supervisor that died: devices stopped by port and UDID, retry:lost", async () => {
    await start();
    h.procs = [
      { pid: 9001, command: `qemu-system-aarch64 -avd drafto-factory -port 5580 -no-window` },
      { pid: 9002, command: "qemu-system-aarch64 -port 5554" },
    ];
    h.alive.add(9001);
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.outcome, "retry:lost");
    assert.ok(emuKilled());
    assert.ok(callsOf("xcrun").some((c) => c.args.includes("shutdown") && c.args.includes(h.udid)));
    assert.deepEqual(out.devices.emulator.stopped, [9001]);
    assert.ok(!h.kills.some((k) => Math.abs(k.pid) === 9002));
  });

  it("idle housekeeping reaps a dead device lock and a leftover booted simulator", async () => {
    writeFileSync(deviceLockPath(h.knobs), "31337\n");
    h.simBooted = true;
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.state, "idle");
    assert.equal(out.reaped.lock, true);
    assert.ok(out.reaped.devices);
    assert.ok(callsOf("xcrun").some((c) => c.args.includes("shutdown")));
  });

  it("stop releases the slot with a refund", async () => {
    const r = await start();
    h.alive.add(SUP_PID);
    const out = await runStop({ repoRoot: h.repoRoot, issue: "874", reason: "stop" }, h.deps);
    assert.equal(out.state, "stopping");
    assert.equal(out.refund, "attempt");
    assert.ok(existsSync(path.join(r.runDir, STOP_REQUEST_FILE)));
    assert.ok((await loadLedger(ledgerPath(h.repoRoot))).inFlight.stopping);
    h.alive.delete(SUP_PID);
    const done = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(done.state, "stopped");
    assert.equal((await loadLedger(ledgerPath(h.repoRoot))).inFlight, null);
  });

  it("a stop at the device lane's ceiling (hold-cap) gives the attempt back", async () => {
    await start();
    h.alive.add(SUP_PID);
    const out = await runStop({ repoRoot: h.repoRoot, issue: "874", reason: "hold-cap" }, h.deps);
    assert.equal(out.state, "stopping");
    assert.equal(out.refund, "attempt");
    h.alive.delete(SUP_PID);
  });

  const STALL_EXIT = {
    interrupt: "stopped:host-stall",
    timedOut: true,
    hostStall: { by: "signal", lateMin: 941 },
  };

  it("a stalled run the overdue SIGTERM reached, then a hold-cap stop: recorded as the stall", async () => {
    const r = await start();
    h.alive.add(SUP_PID);
    const at = (min) => new Date(Date.parse(r.deadlineAt) + min * 60_000).toISOString();
    // The first tick after the wake: the overdue SIGTERM, no exit.json yet.
    const first = await runHousekeeping({ repoRoot: h.repoRoot, now: at(941) }, h.deps);
    assert.equal(first.state, "overdue");
    assert.equal(first.signal, "SIGTERM");
    // Later in the same tick the card is promoted at its device ceiling.
    const stop = await runStop(
      { repoRoot: h.repoRoot, issue: "874", reason: "hold-cap", now: at(941) },
      h.deps,
    );
    assert.equal(stop.state, "stopping");
    // The supervisor found the stall and wrote it to exit.json.
    h.alive.delete(SUP_PID);
    writeFileSync(path.join(r.runDir, "exit.json"), JSON.stringify(STALL_EXIT));
    const done = await runHousekeeping({ repoRoot: h.repoRoot, now: at(946) }, h.deps);
    assert.equal(done.state, "stopped");
    assert.equal(done.outcome, "timeout:host-stall");
    assert.equal(done.refund, "none");
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight, null);
    assert.equal(ledger.last["874"].state, "timeout:host-stall");
    // A timeout variant: the attempt stays spent.
    assert.equal(attemptsFor(ledger, "874", SHA), 1);
  });

  it("a hold-cap stop of a stalled run whose supervisor already exited: recorded as the stall", async () => {
    const r = await start();
    writeFileSync(path.join(r.runDir, "exit.json"), JSON.stringify(STALL_EXIT));
    const out = await runStop({ repoRoot: h.repoRoot, issue: "874", reason: "hold-cap" }, h.deps);
    assert.equal(out.state, "stopped");
    assert.equal(out.outcome, "timeout:host-stall");
    assert.equal(out.refund, "none");
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.last["874"].state, "timeout:host-stall");
    assert.equal(attemptsFor(ledger, "874", SHA), 1);
  });

  it("stoppedRunOutcome: only a host stall in exit.json overrides the stop", () => {
    assert.deepEqual(stoppedRunOutcome(null, "hold-cap", "attempt"), {
      state: "stopped:hold-cap",
      refund: "attempt",
    });
    assert.deepEqual(stoppedRunOutcome({ interrupt: "stopped:hold-cap" }, "hold-cap", "attempt"), {
      state: "stopped:hold-cap",
      refund: "attempt",
    });
    assert.deepEqual(
      stoppedRunOutcome({ interrupt: "failed:timeout", timedOut: true }, "hold-cap", "attempt"),
      { state: "stopped:hold-cap", refund: "attempt" },
    );
    assert.deepEqual(stoppedRunOutcome(STALL_EXIT, "hold-cap", "attempt"), {
      state: "timeout:host-stall",
      refund: "none",
    });
    assert.deepEqual(
      stoppedRunOutcome({ hostStall: { by: "run-cap", lateMin: 30 } }, "left-column", "none"),
      { state: "timeout:host-stall", refund: "none" },
    );
  });
});

describe("host stall (fake clock)", () => {
  const deadlineAt = "2026-12-01T10:00:00Z";
  const fakeCtx = (lateMin) => {
    const lines = [];
    const kills = [];
    return {
      lines,
      kills,
      ctx: {
        meta: { deadlineAt },
        status: { timedOut: false, terminated: false, child: { pid: 4242 }, session: null },
        output: {},
        deps: {
          nowMs: () => Date.parse(deadlineAt) + lateMin * 60_000,
          kill: (pid, sig) => {
            kills.push([pid, sig]);
            return true;
          },
          groupAlive: () => false,
          isPidAlive: () => false,
          killGraceMs: 1,
        },
        log: (l) => lines.push(l),
      },
    };
  };

  it("the run cap firing 15 h 41 m late records a host stall and logs the gap", () => {
    const { ctx, lines, kills } = fakeCtx(15 * 60 + 41);
    onRunCap(ctx);
    assert.equal(ctx.status.timedOut, true);
    assert.equal(ctx.status.hostStall.by, "run-cap");
    assert.equal(ctx.status.hostStall.lateMin, 941);
    assert.equal(ctx.status.hostStall.deadlineAt, deadlineAt);
    assert.deepEqual(ctx.output.hostStall, ctx.status.hostStall);
    assert.deepEqual(lines, [
      `host stall: the run cap fired 15 h 41 m late (deadline ${deadlineAt}, now 2026-12-02T01:41:00.000Z)`,
    ]);
    assert.ok(kills.some(([pid]) => pid === -4242));
  });

  it("the run cap firing 9 min late is the plain time limit", () => {
    const { ctx, lines } = fakeCtx(9);
    onRunCap(ctx);
    assert.equal(ctx.status.timedOut, true);
    assert.equal(ctx.status.hostStall, undefined);
    assert.equal(ctx.output.hostStall, undefined);
    assert.deepEqual(lines, ["run cap reached; stopping the run"]);
  });

  it("checkHostStall: the first detection sticks; no deadline, no stall", () => {
    const { ctx, lines } = fakeCtx(30);
    assert.equal(checkHostStall(ctx, "step"), true);
    assert.equal(checkHostStall(ctx, "signal"), true);
    assert.equal(ctx.status.hostStall.by, "step");
    assert.equal(lines.length, 1);
    const none = fakeCtx(30).ctx;
    none.meta = {};
    assert.equal(checkHostStall(none, "step"), false);
    assert.equal(HOST_STALL_GRACE_MS, 10 * 60_000);
    assert.equal(lateText(941), "15 h 41 m");
    assert.equal(lateText(12), "12 m");
  });

  it("a run cap that fired in time stays the time limit when a later check is late", async () => {
    const { ctx } = fakeCtx(11);
    ctx.watchHostStall = true;
    ctx.status.timedOut = true;
    makeChecks(ctx);
    assert.equal(await ctx.interruptReason(), "failed:timeout");
    assert.equal(ctx.status.hostStall, undefined);
  });

  it("a check more than 10 min past the deadline, with no cap fired, is a stall", async () => {
    const { ctx, lines } = fakeCtx(11);
    ctx.watchHostStall = true;
    makeChecks(ctx);
    assert.equal(await ctx.interruptReason(), "stopped:host-stall");
    assert.equal(ctx.status.hostStall.by, "check");
    assert.equal(ctx.status.hostStall.lateMin, 11);
    assert.match(lines[0], /^host stall: the supervisor noticed its deadline 11 m late /);
  });

  it("only the check after a step records 'a step returned'", async () => {
    const { ctx, lines } = fakeCtx(11);
    ctx.watchHostStall = true;
    makeChecks(ctx);
    await assert.rejects(ctx.checkpoint("step"), /stopped:host-stall/);
    assert.equal(ctx.status.hostStall.by, "step");
    assert.match(lines[0], /^host stall: a step returned 11 m late /);
  });

  it("a running step's poll that finds the stall records a plain check, not a step", async () => {
    const { ctx, lines, kills } = fakeCtx(0);
    let clock = Date.parse(deadlineAt) - 60_000;
    ctx.deps.nowMs = () => clock;
    ctx.deps.memoryPressure = async () => 1;
    ctx.meta.paths = { betaLocks: [] };
    ctx.watchHostStall = true;
    ctx.pollMs = 5;
    ctx.deps.run = async (cmd, args, opts) => {
      opts.onChild?.({ pid: 8200 });
      // The host sleeps mid-step, past the deadline; the step is still running.
      clock = Date.parse(deadlineAt) + (15 * 60 + 41) * 60_000;
      await new Promise((res) => setTimeout(res, 60));
      return { code: 0, stdout: "", timedOut: false };
    };
    makeChecks(ctx);
    await assert.rejects(guardedRun(ctx, "/bin/maestro", [], {}), /stopped:host-stall/);
    assert.equal(ctx.status.hostStall.by, "check");
    assert.equal(ctx.status.hostStall.lateMin, 941);
    assert.match(lines[0], /^host stall: the supervisor noticed its deadline 15 h 41 m late /);
    assert.ok(kills.some(([pid]) => pid === -8200));
  });

  it("a selftest (no run cap, no watchHostStall) never reads as a stall", async () => {
    const { ctx } = fakeCtx(200);
    ctx.meta.paths = { betaLocks: [] };
    ctx.deps.memoryPressure = async () => 1;
    makeChecks(ctx);
    assert.equal(await ctx.interruptReason(), null);
    assert.equal(ctx.status.hostStall, undefined);
  });
});

describe("classifyDeviceRun", () => {
  const output = (verdicts) => ({
    platforms: Object.fromEntries(
      verdicts.map(([p, state, verdict]) => [p, { state, verdict, flows: [] }]),
    ),
  });
  it("maps end states", () => {
    assert.deepEqual(classifyDeviceRun({ exit: null, attemptsUsed: 1 }), {
      state: "retry:lost",
      refund: "none",
    });
    assert.deepEqual(classifyDeviceRun({ exit: null, attemptsUsed: 2 }), {
      state: "unavailable:lost",
      refund: "none",
    });
    assert.equal(classifyDeviceRun({ exit: { interrupt: "failed:timeout" } }).state, "timeout");
    assert.equal(
      classifyDeviceRun({ exit: { interrupt: "failed:timeout", timedOut: true, hostStall: null } })
        .state,
      "timeout",
    );
    assert.deepEqual(classifyDeviceRun({ exit: { interrupt: "stopped:host-stall" } }), {
      state: "timeout:host-stall",
      refund: "none",
    });
    assert.deepEqual(classifyDeviceRun({ exit: { interrupt: "stopped:left-column" } }), {
      state: "stopped:left-column",
      refund: "none",
    });
    assert.equal(classifyDeviceRun({ exit: { error: "x" } }).state, "failed:error");
    // The factory's own stops (a hand-back, feedback, verification off) give
    // the attempt back, so a card back in Testing on the same commit runs again.
    for (const why of [
      "ci-red",
      "not-reviewed",
      "threads",
      "feedback",
      "verification-off",
      "conflict",
    ]) {
      assert.deepEqual(classifyDeviceRun({ exit: { interrupt: `stopped:${why}` } }), {
        state: `stopped:${why}`,
        refund: "attempt",
      });
    }
    // The card reaching the device lane's ceiling in Testing (hold-cap,
    // FACTORY_VERIFY_DEVICE_HOLD_MAX_MIN) isn't the card's doing either: the
    // attempt is given back, and the stop sticks (no retry state).
    assert.deepEqual(classifyDeviceRun({ exit: { interrupt: "stopped:hold-cap" } }), {
      state: "stopped:hold-cap",
      refund: "attempt",
    });
    // Nor is a fail-open promotion after a broken decision (decide-error).
    assert.deepEqual(classifyDeviceRun({ exit: { interrupt: "stopped:decide-error" } }), {
      state: "stopped:decide-error",
      refund: "attempt",
    });
    assert.equal(
      classifyDeviceRun({
        exit: {},
        output: output([
          ["ios", "done", "PASS"],
          ["android", "done", "FAIL"],
        ]),
      }).state,
      "done:FAIL",
    );
    assert.equal(
      classifyDeviceRun({
        exit: {},
        output: output([
          ["ios", "done", "PASS"],
          ["android", "failed:build", null],
        ]),
      }).state,
      "done:ERROR",
    );
    assert.equal(
      classifyDeviceRun({
        exit: {},
        output: output([
          ["ios", "done", "PASS"],
          ["android", "unavailable:no-avd", null],
        ]),
      }).state,
      "done:PASS",
    );
  });
});

describe("filterJunit", () => {
  it("a passing Maestro 2.x report", () => {
    const r = filterJunit(PASS_XML);
    assert.deepEqual(r.cases, [
      { name: "android-all", status: "PASS", durationS: 95, failure: null },
    ]);
    assert.deepEqual(r.lines, ["PASS android-all (95s)"]);
  });

  it("a failure: first line only, entities decoded, emails redacted", () => {
    const r = filterJunit(FAIL_XML);
    assert.equal(r.cases[0].status, "FAIL");
    assert.equal(
      r.cases[0].failure,
      "Element not found: Text matching regex: Signed in as [email] & more",
    );
    assert.ok(!r.lines.join("\n").includes(EMAIL));
  });

  it("withholds a line carrying the password or a secret pattern", () => {
    const xml = `<testsuite><testcase name="x" status="ERROR"><failure><![CDATA[typed ${PASSWORD} into field]]></failure></testcase>
      <testcase name="y" status="ERROR"><failure message="key dk_0123456789abcdef0123 leaked"/></testcase></testsuite>`;
    const r = filterJunit(xml, { secrets: { password: PASSWORD } });
    assert.match(r.cases[0].failure, /^\[withheld: matched .*password/);
    assert.match(r.cases[1].failure, /^\[withheld: matched /);
    assert.ok(!JSON.stringify(r).includes(PASSWORD));
  });

  it("older shapes: no status attribute, an <error> child, a self-closed case", () => {
    const xml = `<testsuite>
      <testcase name="a" time="1.4"/>
      <testcase name="b" time="2"><failure message="Assertion is false"/></testcase>
      <testcase name='c' time='3'><error>Device disconnected</error></testcase>
      <testcase name="d" status="CANCELED"/>
    </testsuite>`;
    const r = filterJunit(xml);
    assert.deepEqual(
      r.cases.map((c) => [c.name, c.status, c.failure]),
      [
        ["a", "PASS", null],
        ["b", "FAIL", "Assertion is false"],
        ["c", "ERROR", "Device disconnected"],
        ["d", "ERROR", null],
      ],
    );
  });

  it("caps the lines", () => {
    const xml = Array.from(
      { length: 250 },
      (_, i) => `<testcase name="t${i}" status="SUCCESS"/>`,
    ).join("");
    const r = filterJunit(xml);
    assert.equal(r.lines.length, 200);
    assert.equal(r.lines.at(-1), "… 51 more");
  });

  it("garbage in, nothing out", () => {
    assert.deepEqual(filterJunit("not xml"), { cases: [], lines: [] });
    assert.deepEqual(filterJunit(""), { cases: [], lines: [] });
  });
});

describe("pid locks", () => {
  it("take, re-enter, refuse a live holder, reap a dead one, release", () => {
    const lock = path.join(h.tmp, "x.lock");
    h.alive.add(1);
    assert.deepEqual(takePidLock(lock, 1, h.deps), { ok: true });
    assert.deepEqual(takePidLock(lock, 1, h.deps), { ok: true });
    h.alive.add(2);
    assert.deepEqual(takePidLock(lock, 2, h.deps), { ok: false, holder: 1 });
    h.alive.delete(1);
    assert.deepEqual(takePidLock(lock, 2, h.deps), { ok: true });
    assert.equal(releasePidLock(lock, 3, h.deps), false);
    assert.equal(existsSync(lock), true);
    assert.equal(releasePidLock(lock, 2, h.deps), true);
    assert.equal(existsSync(lock), false);
  });
});

describe("flows read the password through the env fallback", () => {
  const E2E = path.join(REPO, "apps", "mobile", "e2e");
  const FALLBACK =
    "${typeof E2E_TEST_PASSWORD !== 'undefined' ? E2E_TEST_PASSWORD : MAESTRO_E2E_TEST_PASSWORD}";

  // Every static subflow a flow names: `runFlow: x.yaml` and `file: x.yaml`
  // (under `- runFlow:`), quoted or not, with or without a trailing comment.
  // A `runFlow:` with neither a path nor a nested block is a parse gap.
  function runFlowTargets(file) {
    const lines = readFileSync(file, "utf8").split("\n");
    const targets = [];
    const ref = /^\s*(?:-\s*)?(runFlow|file):\s*(?:(["'])(.*?)\2|([^\s#"']*))\s*(?:#.*)?$/;
    for (const line of lines) {
      if (/^\s*#/.test(line)) continue;
      const m = ref.exec(line);
      if (!m) continue;
      const target = m[3] ?? m[4];
      if (!target) {
        assert.equal(m[1], "runFlow", `${path.relative(REPO, file)}: empty ${m[1]}`);
        continue; // `- runFlow:` with a nested file:/commands: block
      }
      if (target.includes("${")) continue; // dynamic: not a static target
      assert.match(target, /\.ya?ml$/, `${path.relative(REPO, file)}: ${line.trim()}`);
      targets.push(path.resolve(path.dirname(file), target));
    }
    return targets;
  }

  function closure(start) {
    const seen = new Set();
    const queue = [start];
    while (queue.length) {
      const f = queue.shift();
      if (seen.has(f)) continue;
      assert.ok(existsSync(f), `subflow not found: ${path.relative(REPO, f)}`);
      seen.add(f);
      queue.push(...runFlowTargets(f));
    }
    return [...seen];
  }

  it("the traversal reads quoted targets and fails on a missing one", () => {
    const dir = path.join(h.tmp, "flows");
    mkdirSync(path.join(dir, "helpers"), { recursive: true });
    writeFileSync(path.join(dir, "helpers", "a.yaml"), "appId: x\n---\n- launchApp\n");
    writeFileSync(path.join(dir, "helpers", "b.yaml"), "appId: x\n---\n- launchApp\n");
    writeFileSync(
      path.join(dir, "top.yaml"),
      "appId: x\n---\n- runFlow: \"helpers/a.yaml\" # quoted\n- runFlow:\n    file: 'helpers/b.yaml'\n",
    );
    // One target per quoted form: each must be found on its own.
    assert.deepEqual(closure(path.join(dir, "top.yaml")).sort(), [
      path.join(dir, "helpers", "a.yaml"),
      path.join(dir, "helpers", "b.yaml"),
      path.join(dir, "top.yaml"),
    ]);
    writeFileSync(path.join(dir, "bad.yaml"), "appId: x\n---\n- runFlow: helpers/missing.yaml\n");
    assert.throws(() => closure(path.join(dir, "bad.yaml")), /subflow not found/);
  });

  for (const top of ["ios-all.yaml", "android-all.yaml", "09-password-visibility.yaml"]) {
    it(`${top} and every flow it runs`, () => {
      const files = closure(path.join(E2E, top));
      assert.ok(files.length >= 1);
      for (const file of files) {
        for (const line of readFileSync(file, "utf8").split("\n")) {
          if (/^\s*#/.test(line) || !/\bE2E_TEST_PASSWORD\b/.test(line)) continue;
          if (!/inputText/.test(line)) continue;
          assert.ok(line.includes(FALLBACK), `${path.relative(REPO, file)}: ${line.trim()}`);
        }
        assert.ok(
          !/\$\{E2E_TEST_PASSWORD\}/.test(readFileSync(file, "utf8").replace(/^\s*#.*$/gm, "")),
          file,
        );
      }
    });
  }
});

describe("CLI", () => {
  it("parseArgv takes value-less switches", () => {
    assert.deepEqual(
      parseArgv(["--issue", "1", "--force-attempt", "--platform", "ios", "--build"]),
      {
        issue: "1",
        platform: "ios",
        "force-attempt": true,
        build: true,
      },
    );
  });

  it("render prints the follow-up comment from device-output.json", async () => {
    const { runDir } = await startAndSupervise();
    const out = await main(["render", "--run-dir", runDir], h.deps);
    assert.match(out.text, /^🏭 \*\*Device lane results\*\* for `[0-9a-f]{12}` \(PR #\d+\)/);
    assert.match(out.text, /\| iOS \(simulator\) \| ran \| PASS \| 1\/1 flows passed/);
    assert.match(out.text, /- PASS `ios-all.yaml`/);
    assert.match(
      out.text,
      /<!-- drafto-factory-device-report -->\n<!-- drafto-factory-device-sha:[0-9a-f]{40}:[^ ]+ -->\n$/,
    );
    assert.equal(renderOutput(null), "No device-output.json in this run dir.\n");
  });

  it("render scans for the account password the run used, with no FACTORY_DEVICE_ACCOUNT_FILE set", async () => {
    const { runDir } = await startAndSupervise();
    const outFile = path.join(runDir, "device-output.json");
    const output = readJson(outFile);
    output.platforms.ios.flows[0].failure = `typed ${PASSWORD} into the note`;
    writeFileSync(outFile, JSON.stringify(output));
    const { FACTORY_DEVICE_ACCOUNT_FILE: _unset, ...env } = h.env;
    assert.deepEqual(renderSecrets(env, h.deps.fs, runDir), { devicePassword: PASSWORD });
    const out = await main(["render", "--run-dir", runDir], { ...h.deps, env });
    assert.ok(!out.text.includes(PASSWORD));
    assert.match(out.text, /report withheld/);

    // An account-backed run whose account file is gone can't be checked: null.
    rmSync(h.account);
    assert.deepEqual(renderSecrets(env, h.deps.fs, runDir), { devicePassword: null });
    // A run dir that says nothing about its account, with no file configured: null.
    assert.deepEqual(renderSecrets(env, h.deps.fs, path.join(h.tmp, "nope")), {
      devicePassword: null,
    });
    // Only a run that signed in to no account (a selftest) needs no check.
    const meta = readJson(path.join(runDir, "meta.json"));
    writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({ ...meta, needsAccount: false, paths: { ...meta.paths, accountFile: null } }),
    );
    assert.deepEqual(renderSecrets(env, h.deps.fs, runDir), { devicePassword: "" });
  });

  it("start validates its argv", async () => {
    await assert.rejects(
      main(["start", "--issue", "1", "--pr", "2", "--sha", "abc"], h.deps),
      /40-hex/,
    );
    await assert.rejects(
      main(["start", "--issue", "1", "--pr", "2", "--sha", SHA, "--platforms", "web"], h.deps),
      /--platforms/,
    );
  });

  it("account problems are reported without values", () => {
    assert.equal(deviceAccountProblem(h.account), null);
    writeFileSync(h.account, "E2E_TEST_EMAIL=a@b.c\n", { mode: 0o600 });
    assert.equal(deviceAccountProblem(h.account), "no-password");
    assert.equal(deviceAccountProblem(path.join(h.tmp, "nope")), "missing");
  });
});

describe("review fixes", () => {
  it("pnpm install runs without NODE_ENV=production; prebuild and the build keep it", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    await startAndSupervise();
    const installs = callsOf("pnpm").filter((c) => c.args[0] === "install");
    assert.ok(installs.length >= 1);
    for (const c of installs) assert.equal(c.env.NODE_ENV, undefined);
    const prebuild = callsOf("pnpm").find((c) => c.args.includes("prebuild"));
    assert.equal(prebuild.env.NODE_ENV, "production");
    assert.equal(h.calls.find((c) => c.cmd === "./gradlew").env.NODE_ENV, "production");
    assert.equal(installEnv({ NODE_ENV: "production", A: "1" }).NODE_ENV, undefined);
  });

  it("a flow the PR deletes is never run, but still makes the PR applicable", async () => {
    h.prView.files = [
      { path: "apps/mobile/e2e/10-swipe-hint.yaml", changeType: "DELETED" },
      { path: "apps/mobile/e2e/11-sign-out-confirm.yaml", changeType: "MODIFIED" },
    ];
    const r = await start();
    assert.equal(r.started, true);
    assert.deepEqual(r.platforms.ios.flows, [
      "apps/mobile/e2e/ios-all.yaml",
      "apps/mobile/e2e/11-sign-out-confirm.yaml",
    ]);
    assert.ok(r.reasons.some((x) => /10-swipe-hint\.yaml is deleted/.test(x)));
  });

  describe("build worktrees", () => {
    const opts = () => ({ repoRoot: h.repoRoot, sha: SHA, platforms: ["android"], knobs: h.knobs });
    const root = () => deviceRootFor(h.knobs, "android");
    const gitOps = () => h.gitCalls.map((c) => c.args.slice(0, 2).join(" "));

    it("leaves a usable root alone and never prunes", async () => {
      await ensureDeviceWorktrees(opts(), h.deps);
      assert.ok(!gitOps().includes("worktree add"));
      assert.ok(!h.gitCalls.some((c) => c.args.includes("prune")));
    });

    it("repairs a root whose registration was pruned", async () => {
      h.brokenWorktrees.add(root());
      h.repairFixes = true;
      writeFileSync(path.join(root(), "keep.txt"), "x");
      await ensureDeviceWorktrees(opts(), h.deps);
      assert.ok(h.gitCalls.some((c) => c.args.join(" ") === `worktree repair ${root()}`));
      assert.ok(!gitOps().includes("worktree add"));
      assert.ok(existsSync(path.join(root(), "keep.txt")));
    });

    it("starts the root over when repair doesn't help, adding with --force", async () => {
      h.brokenWorktrees.add(root());
      writeFileSync(path.join(root(), "keep.txt"), "x");
      await ensureDeviceWorktrees(opts(), h.deps);
      const add = h.gitCalls.find((c) => c.args[0] === "worktree" && c.args[1] === "add");
      assert.deepEqual(add.args, ["worktree", "add", "--force", "--detach", root(), SHA]);
      assert.ok(!existsSync(path.join(root(), "keep.txt")));
      assert.ok(!h.gitCalls.some((c) => c.args.includes("prune")));
    });
  });

  describe("process groups", () => {
    it("records a step's group while it runs and clears it after", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
      let during = null;
      let runDir;
      h.onRun = (cmd, args, opts) => {
        if (cmd === "./gradlew") {
          opts.onChild?.({ pid: 7100 });
          during = readGroups(nodeFs, runDir);
        }
        return null;
      };
      const r = await start();
      runDir = r.runDir;
      h.deps.pid = SUP_PID;
      await runSupervise({ runDir }, { deps: h.deps });
      assert.deepEqual(during["child:7100"], {
        pid: 7100,
        match: "gradlew",
        markers: [h.knobs.volume],
      });
      assert.deepEqual(during.emulator, undefined);
      assert.equal(existsSync(path.join(runDir, PGIDS_FILE)), false);
    });

    it("killRecordedGroups signals only leaders that are still the recorded process", async () => {
      const runDir = path.join(h.tmp, "rd");
      mkdirSync(runDir);
      writeFileSync(
        path.join(runDir, PGIDS_FILE),
        JSON.stringify({
          child: { pid: 7000, match: "gradlew" },
          emulator: { pid: 7001, match: "drafto-factory" },
          other: { pid: 7002, match: "xcodebuild" },
          dead: { pid: 7003, match: "maestro" },
        }),
      );
      for (const pid of [7000, 7001, 7002]) h.alive.add(pid);
      h.deps.psCommand = async (pid) =>
        ({
          7000: "/bin/sh ./gradlew assembleRelease",
          7001: "qemu-system -avd drafto-factory -port 5580",
          7002: "vim",
        })[pid] ?? "";
      const killed = await killRecordedGroups(runDir, "SIGKILL", h.deps);
      assert.deepEqual(killed, [7000, 7001]);
      assert.deepEqual(h.kills, [
        { pid: -7000, signal: "SIGKILL" },
        { pid: -7001, signal: "SIGKILL" },
      ]);
    });

    it("housekeeping kills a dead supervisor's recorded groups", async () => {
      const r = await start();
      writeFileSync(
        path.join(r.runDir, PGIDS_FILE),
        JSON.stringify({ child: { pid: 7200, match: "xcodebuild" } }),
      );
      h.alive.add(7200);
      h.deps.psCommand = async (pid) => (pid === 7200 ? "/usr/bin/xcodebuild -workspace" : "");
      const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
      assert.equal(out.outcome, "retry:lost");
      assert.deepEqual(out.groups, [7200]);
      assert.ok(h.kills.some((k) => k.pid === -7200 && k.signal === "SIGKILL"));
    });

    it("housekeeping kills an overdue supervisor's recorded groups too", async () => {
      const r = await start();
      h.alive.add(SUP_PID);
      h.alive.add(7300);
      writeFileSync(
        path.join(r.runDir, PGIDS_FILE),
        JSON.stringify({ emulator: { pid: 7300, match: "drafto-factory" } }),
      );
      const base = h.deps.psCommand;
      h.deps.psCommand = async (pid) => (pid === 7300 ? "emulator -avd drafto-factory" : base(pid));
      const at = (min) => new Date(Date.parse(r.deadlineAt) + min * 60_000).toISOString();
      // The first tick to find it overdue SIGTERMs, even 25 min past.
      const first = await runHousekeeping({ repoRoot: h.repoRoot, now: at(25) }, h.deps);
      assert.equal(first.state, "overdue");
      assert.equal(first.signal, "SIGTERM");
      assert.ok(h.kills.some((k) => k.pid === -SUP_PID && k.signal === "SIGTERM"));
      assert.ok(h.kills.some((k) => k.pid === -7300 && k.signal === "SIGTERM"));
      assert.ok(!h.kills.some((k) => k.signal === "SIGKILL"));
      // Still there five minutes later: SIGKILL, to its recorded groups too.
      h.kills.length = 0;
      const out = await runHousekeeping({ repoRoot: h.repoRoot, now: at(30) }, h.deps);
      assert.equal(out.state, "overdue");
      assert.equal(out.signal, "SIGKILL");
      assert.ok(h.kills.some((k) => k.pid === -SUP_PID && k.signal === "SIGKILL"));
      assert.ok(h.kills.some((k) => k.pid === -7300 && k.signal === "SIGKILL"));
    });

    it("a wedged supervisor the ticks find overdue in time is SIGKILLed at 20 min, as before", async () => {
      const r = await start();
      h.alive.add(SUP_PID);
      const at = (min) => new Date(Date.parse(r.deadlineAt) + min * 60_000).toISOString();
      const signals = [];
      for (const min of [10, 15, 20]) {
        signals.push(
          (await runHousekeeping({ repoRoot: h.repoRoot, now: at(min) }, h.deps)).signal,
        );
      }
      assert.deepEqual(signals, ["SIGTERM", "SIGTERM", "SIGKILL"]);
      const ledger = await loadLedger(ledgerPath(h.repoRoot));
      assert.equal(ledger.inFlight.overdueAt, at(10).replace(/\.\d{3}Z$/, "Z"));
    });

    it("after a host stall the first overdue tick SIGTERMs, so the run is collected as a stall", async () => {
      const r = await start();
      h.alive.add(SUP_PID);
      // 15 h 41 m past the deadline: pollRun alone would SIGKILL.
      const at = (min) => new Date(Date.parse(r.deadlineAt) + min * 60_000).toISOString();
      const first = await runHousekeeping({ repoRoot: h.repoRoot, now: at(941) }, h.deps);
      assert.equal(first.signal, "SIGTERM");
      assert.ok(!h.kills.some((k) => k.signal === "SIGKILL"));
      // A tick under STOP_ESCALATE_MS later still doesn't SIGKILL.
      const again = await runHousekeeping({ repoRoot: h.repoRoot, now: at(945) }, h.deps);
      assert.equal(again.signal, "SIGTERM");
      assert.ok(!h.kills.some((k) => k.signal === "SIGKILL"));
      // The supervisor wound down and wrote exit.json: a host stall, not lost.
      h.alive.delete(SUP_PID);
      writeFileSync(
        path.join(r.runDir, "exit.json"),
        JSON.stringify({
          interrupt: "stopped:host-stall",
          timedOut: true,
          hostStall: { by: "run-cap", lateMin: 941 },
        }),
      );
      const done = await runHousekeeping({ repoRoot: h.repoRoot, now: at(946) }, h.deps);
      assert.equal(done.outcome, "timeout:host-stall");
      const ledger = await loadLedger(ledgerPath(h.repoRoot));
      assert.equal(ledger.inFlight, null);
      assert.equal(ledger.last["874"].state, "timeout:host-stall");
    });

    it("a dry-run housekeeping of an overdue run neither signals nor records it", async () => {
      const r = await start();
      h.alive.add(SUP_PID);
      const now = new Date(Date.parse(r.deadlineAt) + 25 * 60_000).toISOString();
      const out = await runHousekeeping({ repoRoot: h.repoRoot, now, dryRun: true }, h.deps);
      assert.equal(out.state, "overdue");
      assert.equal(out.signal, "SIGKILL");
      assert.deepEqual(h.kills, []);
      assert.equal((await loadLedger(ledgerPath(h.repoRoot))).inFlight.overdueAt, undefined);
    });

    it("stop kills the recorded groups when the supervisor is already gone", async () => {
      const r = await start();
      writeFileSync(
        path.join(r.runDir, PGIDS_FILE),
        JSON.stringify({ child: { pid: 7400, match: "maestro" } }),
      );
      h.alive.add(7400);
      h.deps.psCommand = async (pid) => (pid === 7400 ? "java -jar maestro test" : "");
      const out = await runStop({ repoRoot: h.repoRoot, issue: "874" }, h.deps);
      assert.equal(out.signalled, false);
      assert.deepEqual(out.groups, [7400]);
    });

    it("killGroup escalates to SIGKILL after the grace period, only if still alive", async () => {
      h.alive.add(7500);
      killGroup(h.deps, { pid: 7500 }, 5);
      killGroup(h.deps, { pid: 7501 }, 5);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(h.kills, [
        { pid: -7500, signal: "SIGTERM" },
        { pid: -7501, signal: "SIGTERM" },
        { pid: -7500, signal: "SIGKILL" },
      ]);
    });

    it("killGroup SIGKILLs a group whose leader exited but whose members live on", async () => {
      h.aliveGroups.add(7600); // gradle's wrapper gone, its forked daemon still building
      await killGroup(h.deps, { pid: 7600 }, 5);
      assert.deepEqual(h.kills, [
        { pid: -7600, signal: "SIGTERM" },
        { pid: -7600, signal: "SIGKILL" },
      ]);
    });

    it("the supervisor kills a lingering step group before forgetting it, but leaves the emulator", async () => {
      const runDir = path.join(h.repoRoot, "lingering");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        path.join(runDir, PGIDS_FILE),
        JSON.stringify({
          child: { pid: 7700, match: "gradle" },
          emulator: { pid: 7701, match: "qemu" },
        }),
      );
      h.aliveGroups.add(7700);
      h.aliveGroups.add(7701);
      assert.deepEqual(await killLingeringGroups(runDir, h.deps), [7700]);
      assert.deepEqual(h.kills, [{ pid: -7700, signal: "SIGKILL" }]);
    });

    it("selftest --build: Ctrl-C stops the step and still shuts the emulator down", async () => {
      const before = process.listenerCount("SIGINT");
      let signalled = false;
      h.onRun = async (cmd, args, opts) => {
        if (path.basename(cmd) !== "maestro" || signalled) return null;
        signalled = true;
        // A running step: it ends only once the handler has signalled its group.
        opts.onChild?.({ pid: 7650 });
        h.alive.add(7650);
        process.emit("SIGINT");
        const hit = () => h.kills.some((k) => k.pid === -7650 && k.signal === "SIGTERM");
        for (let i = 0; i < 200 && !hit(); i++) await new Promise((res) => setTimeout(res, 5));
        h.alive.delete(7650);
        return { code: 143, stdout: "", timedOut: false };
      };
      const out = await runSelftestBuild({ repoRoot: h.repoRoot, platform: "android" }, h.deps);
      assert.equal(out.ok, false);
      assert.equal(out.platform.state, "stopped:signal");
      assert.ok(h.kills.some((k) => k.pid === -7650 && k.signal === "SIGTERM"));
      assert.ok(emuKilled());
      assert.equal(process.listenerCount("SIGINT"), before);
      assert.equal(existsSync(deviceLockPath(h.knobs)), false);
    });
  });

  describe("java for Maestro", () => {
    it("an iOS-only run needs java too", async () => {
      delete h.env.FACTORY_DEVICE_JAVA_HOME;
      const r = await start();
      assert.equal(r.reason, "java-missing");
    });

    it("falls back to java_home, and Maestro on iOS gets JAVA_HOME", async () => {
      delete h.env.FACTORY_DEVICE_JAVA_HOME;
      h.javaHomeFound = "/Library/Java/JavaVirtualMachines/jdk-21/Contents/Home";
      await startAndSupervise();
      const maestro = callsOf("maestro");
      assert.ok(maestro.length >= 1);
      for (const c of maestro) {
        assert.equal(c.env.JAVA_HOME, h.javaHomeFound);
        assert.ok(c.env.PATH.startsWith(`${h.javaHomeFound}/bin:`));
      }
    });
  });

  describe("sign-in before flows that need it", () => {
    const flowText = (rel) => readFileSync(path.join(REPO, "apps", "mobile", "e2e", rel), "utf8");

    it("knows which repo flows start signed in, signed out, or sign themselves in", () => {
      const needs = [
        "02-create-notebook.yaml",
        "03-create-edit-note.yaml",
        "04-trash-restore.yaml",
        "11-sign-out-confirm.yaml",
        "search.yaml",
        "ios-only/search.yaml",
        "ios-only/07-attach-image.yaml",
      ];
      const not = [
        "01-login.yaml",
        "06-forgot-password.yaml",
        "09-password-visibility.yaml",
        "10-swipe-hint.yaml",
        "12-signup-email.yaml",
        "13-polish.yaml",
        "ios-all.yaml",
        "android-all.yaml",
        "ios-only/08-fab-above-home-indicator.yaml",
        "android-only/07-auth-callback-link.yaml",
        "android-only/11-dark-nav-bar.yaml",
      ];
      for (const f of needs) assert.equal(flowNeedsSignIn(flowText(f)), true, f);
      for (const f of not) assert.equal(flowNeedsSignIn(flowText(f)), false, f);
      assert.equal(
        flowNeedsSignIn("appId: x\n# device-lane: no-sign-in\n---\n- launchApp\n"),
        false,
      );
      assert.equal(
        flowNeedsSignIn("appId: x\n# device-lane: needs-sign-in\n---\n- clearKeychain\n"),
        true,
      );
      assert.equal(flowNeedsSignIn(""), true);
    });

    it("signs in before 02 but not before a signed-out flow, with one RUN_ID for the run", async () => {
      h.prView.files = [
        { path: "apps/mobile/e2e/02-create-notebook.yaml" },
        { path: "apps/mobile/e2e/06-forgot-password.yaml" },
      ];
      const { output } = await startAndSupervise({ platforms: "ios" });
      const flows = callsOf("maestro").map((c) =>
        path.relative(deviceRootFor(h.knobs, "ios"), c.args[3]),
      );
      assert.deepEqual(flows, [
        WARMUP_FLOW,
        "apps/mobile/e2e/ios-all.yaml",
        SIGN_IN_PRELUDE,
        "apps/mobile/e2e/02-create-notebook.yaml",
        "apps/mobile/e2e/06-forgot-password.yaml",
      ]);
      const runIdOf = (flow) =>
        callsOf("maestro")
          .find((c) => c.args[3].endsWith(flow))
          .args.find((a) => a.startsWith("RUN_ID="));
      // The smoke flow keeps the base RUN_ID; 02 and 06 each get a fresh one,
      // so 02's notebook can't collide with the smoke flow's "NB <RUN_ID>".
      const ids = ["ios-all.yaml", "02-create-notebook.yaml", "06-forgot-password.yaml"].map(
        runIdOf,
      );
      assert.equal(new Set(ids).size, 3);
      for (const id of ids) assert.match(id, /^RUN_ID=\d{10}$/);
      const prelude = readFileSync(
        path.join(deviceRootFor(h.knobs, "ios"), SIGN_IN_PRELUDE),
        "utf8",
      );
      // On iOS the prelude runs the supervisor's steps, written beside it.
      assert.ok(prelude.includes("file: .device-lane-sign-in-steps.yaml"));
      assert.ok(prelude.includes("MAESTRO_E2E_TEST_PASSWORD"));
      assert.ok(!prelude.includes(PASSWORD));
      const steps = readFileSync(
        path.join(deviceRootFor(h.knobs, "ios"), SIGN_IN_PRELUDE_STEPS),
        "utf8",
      );
      assert.equal(steps, signInCleanStepsIosYaml());
      assert.ok(!steps.includes(PASSWORD));
      assert.deepEqual(
        output.platforms.ios.flows.map((f) => f.name),
        ["ios-all.yaml", "02-create-notebook.yaml", "06-forgot-password.yaml"],
      );
    });

    it("a failed sign-in marks the flow ERROR without running it", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
      h.onRun = (cmd, args) =>
        path.basename(cmd) === "maestro" && args[3].endsWith(SIGN_IN_PRELUDE)
          ? { code: 1, stdout: "", timedOut: false }
          : null;
      const { output } = await startAndSupervise({ platforms: "ios" });
      const row = output.platforms.ios.flows[1];
      assert.equal(row.status, "ERROR");
      assert.match(row.failure, /sign-in before this flow failed/);
      assert.ok(!callsOf("maestro").some((c) => c.args[3].endsWith("02-create-notebook.yaml")));
      assert.equal(output.platforms.ios.verdict, "ERROR");
    });

    it("a failed sign-in's row names the step it stopped at; an earlier run's output isn't read", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
      const debugOf = (args) => args[args.indexOf("--debug-output") + 1];
      const commands = (dir, label) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "commands-(.device-lane-sign-in.yaml).json"),
          JSON.stringify([
            {
              command: { tapOnElement: { selector: { idRegex: "email-input" }, label } },
              metadata: {
                status: "FAILED",
                evaluatedCommand: { inputTextCommand: { text: PASSWORD } },
              },
            },
          ]),
        );
      };
      h.onRun = (cmd, args) => {
        if (path.basename(cmd) !== "maestro") return null;
        // The smoke flow leaves a stale sign-in output behind: it must be cleared.
        if (args[3].endsWith("ios-all.yaml")) commands(debugOf(args), "stale step");
        if (args[3].endsWith(SIGN_IN_PRELUDE)) {
          assert.equal(
            existsSync(path.join(debugOf(args), "commands-(.device-lane-sign-in.yaml).json")),
            false,
          );
          commands(debugOf(args), "tap the email field");
          return { code: 1, stdout: "", timedOut: false };
        }
        return null;
      };
      const { output } = await startAndSupervise({ platforms: "ios" });
      const row = output.platforms.ios.flows[1];
      assert.equal(row.status, "ERROR");
      assert.equal(
        row.failure,
        'the lane\'s sign-in before this flow failed: stopped at "tap the email field"',
      );
      assert.ok(!JSON.stringify(output).includes(PASSWORD));
    });

    it("warms Maestro up before the first flow, and a failed warm-up only logs", async () => {
      h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
      h.onRun = (cmd, args) =>
        path.basename(cmd) === "maestro" && args[3].endsWith(WARMUP_FLOW)
          ? { code: 1, stdout: "", timedOut: false }
          : null;
      const { output } = await startAndSupervise({ platforms: "ios" });
      const flows = callsOf("maestro").map((c) => path.basename(c.args[3]));
      assert.deepEqual(flows, [
        path.basename(WARMUP_FLOW),
        path.basename(WARMUP_FLOW),
        "ios-all.yaml",
      ]);
      assert.equal(output.platforms.ios.flows[0].name, "ios-all.yaml");
      const yaml = warmUpYaml();
      assert.match(yaml, /^appId: eu\.drafto\.mobile$/m);
      assert.match(yaml, /^- launchApp:$/m);
      assert.match(yaml, /^    clearState: true$/m);
      assert.ok(!/E2E_TEST|runScript|runFlow/.test(yaml));
    });

    it("retries an Android flow once when the device dropped off adb, and says so if it still fails", async () => {
      h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
      let smokeRuns = 0;
      h.onRun = (cmd, args, opts) => {
        if (path.basename(cmd) !== "maestro" || !args[3].endsWith("android-all.yaml")) return null;
        smokeRuns += 1;
        writeFileSync(opts.stdoutFile, "java.io.IOException: device offline\n");
        return { code: 1, stdout: "", timedOut: false };
      };
      const { output } = await startAndSupervise({ platforms: "android" });
      assert.equal(smokeRuns, 2);
      assert.match(output.platforms.android.flows[0].failure, /after one retry for an adb drop/);
    });

    it("never treats an iOS failure as an adb drop", async () => {
      h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
      let smokeRuns = 0;
      h.onRun = (cmd, args, opts) => {
        if (path.basename(cmd) !== "maestro" || !args[3].endsWith("ios-all.yaml")) return null;
        smokeRuns += 1;
        writeFileSync(opts.stdoutFile, "device 'ABCD' not found\n");
        return { code: 1, stdout: "", timedOut: false };
      };
      const { output } = await startAndSupervise({ platforms: "ios" });
      assert.equal(smokeRuns, 1);
      assert.doesNotMatch(output.platforms.ios.flows[0].failure ?? "", /adb drop/);
    });

    // A fake Maestro that appends to its log, as runStep does: drops in the
    // warm-up's first attempt, the sign-in prelude and the smoke flow's first
    // try. The smoke flow's retry reuses its log and passes.
    const dropOnce = () => {
      const seen = new Set();
      return (cmd, args, opts) => {
        if (path.basename(cmd) !== "maestro") return null;
        const flow = path.basename(args[3]);
        const dropping = [
          path.basename(WARMUP_FLOW),
          path.basename(SIGN_IN_PRELUDE),
          "android-all.yaml",
          "ios-all.yaml",
        ].includes(flow);
        if (!dropping || seen.has(flow)) {
          appendFileSync(opts.stdoutFile, "ok\n");
          return { code: 0, stdout: "", timedOut: false };
        }
        seen.add(flow);
        appendFileSync(opts.stdoutFile, "java.io.IOException: device offline\n");
        const code = flow === path.basename(SIGN_IN_PRELUDE) ? 0 : 1;
        return { code, stdout: "", timedOut: false };
      };
    };

    it("counts every Android adb drop of the run, setup steps apart, a retry's log once", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
      h.onRun = dropOnce();
      const { output } = await startAndSupervise({ platforms: "android" });
      assert.deepEqual(output.platforms.android.adbDrops, { total: 3, setup: 2 });
    });

    it("never counts an adb drop on iOS", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
      h.onRun = dropOnce();
      const { output } = await startAndSupervise({ platforms: "ios" });
      assert.equal(output.platforms.ios.adbDrops, undefined);
    });

    it("counts a drop in a scenario's .reset.yaml or sign-in wrapper as a setup step", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "adb-drops-"));
      const log = path.join(dir, "step.log");
      const lines = [];
      const ctx = {
        deps: { fs: nodeFs },
        log: (l) => lines.push(l),
        output: { platforms: { android: {} } },
        save: () => {},
      };
      writeFileSync(log, "device offline\n");
      assert.equal(countAdbDrop(ctx, path.join(dir, ".reset.yaml"), log, 0), true);
      // The same bytes again, from where the next call started: nothing new.
      assert.equal(countAdbDrop(ctx, path.join(dir, ".reset.yaml"), log, 15), false);
      appendFileSync(log, "adb: device 'emulator-5580' not found\n");
      assert.equal(countAdbDrop(ctx, path.join(dir, "helpers/sign-in.yaml"), log, 15), true);
      appendFileSync(log, "device offline\n");
      assert.equal(countAdbDrop(ctx, path.join(dir, "flows/01-x.yaml"), log, 53), true);
      assert.deepEqual(ctx.output.platforms.android.adbDrops, { total: 3, setup: 2 });
      assert.equal(lines.length, 3);
      assert.match(lines[0], /adb drop in \.reset\.yaml \(a setup step\); 1 this run/);
      assert.equal(isSetupFlow("/root/apps/mobile/e2e/02-create-notebook.yaml"), false);
      assert.equal(isSetupFlow(`/root/${WARMUP_FLOW}`), true);
    });

    it("a flow that depends on an earlier one shares the smoke flow's RUN_ID", () => {
      assert.equal(
        flowDependsOnEarlier("appId: x\n# Depends on: 02-create-notebook (NB <RUN_ID> exists)\n"),
        true,
      );
      assert.equal(flowDependsOnEarlier("appId: x\n# Pass -e RUN_ID=<timestamp>\n"), false);
      assert.equal(
        flowDependsOnEarlier("appId: x\n# Depends on: 01-login (user is logged in)\n"),
        false,
      );
      const real = readFileSync(
        path.join(REPO, "apps/mobile/e2e/03-create-edit-note.yaml"),
        "utf8",
      );
      assert.equal(flowDependsOnEarlier(real), true);
    });

    it("recognises Maestro's adb-drop signatures only", () => {
      assert.equal(
        isAdbDrop("Command failed (host:transport:emulator-5580): device offline"),
        true,
      );
      assert.equal(isAdbDrop("adb: device 'emulator-5580' not found"), true);
      assert.equal(isAdbDrop('Assertion is false: "Saved" is visible'), false);
      assert.equal(isAdbDrop(""), false);
    });
  });

  it("housekeeping reaps old selftest run dirs", async () => {
    const runRoot = path.join(h.repoRoot, "logs", "factory", "device", "runs");
    const old = path.join(runRoot, "selftest-android-20260101T000000Z");
    const recent = path.join(runRoot, "selftest-ios-20261120T000000Z");
    mkdirSync(old, { recursive: true });
    mkdirSync(path.join(recent, "private"), { recursive: true });
    const longAgo = new Date(h.clock - 40 * 24 * 60 * 60_000);
    utimesSync(old, longAgo, longAgo);
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.deepEqual(out.reaped.runDirs, [old]);
    assert.deepEqual(out.reaped.privateDirs, [recent]);
    assert.equal(existsSync(old), false);
  });
});

describe("JDK toolchains for gradle", () => {
  let home;
  beforeEach(() => {
    home = nodeFs.mkdtempSync(path.join(tmpdir(), "device-jdk-"));
  });
  afterEach(() => nodeFs.rmSync(home, { recursive: true, force: true }));

  function makeJdk(dir, version) {
    nodeFs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    nodeFs.writeFileSync(path.join(dir, "bin", "java"), "");
    nodeFs.writeFileSync(path.join(dir, "release"), `JAVA_VERSION="${version}"\n`);
    return dir;
  }

  it("reads the major version from a JDK's release file", () => {
    assert.equal(jdkMajor(nodeFs, makeJdk(path.join(home, "a"), "17.0.17")), 17);
    assert.equal(jdkMajor(nodeFs, makeJdk(path.join(home, "b"), "1.8.0_392")), 8);
    assert.equal(jdkMajor(nodeFs, path.join(home, "missing")), null);
  });

  it("finds gradle-provisioned JDKs, the java home and explicit paths, without duplicates", () => {
    const provisioned = makeJdk(
      path.join(
        home,
        ".gradle",
        "jdks",
        "eclipse_adoptium-17",
        "jdk-17.0.17+10",
        "Contents",
        "Home",
      ),
      "17.0.17",
    );
    const jbr = makeJdk(path.join(home, "jbr"), "21.0.9");
    const extra = makeJdk(path.join(home, "extra"), "24");
    nodeFs.mkdirSync(path.join(home, ".gradle", "jdks", "broken"), { recursive: true });
    const homes = findJdkHomes({ home, javaHome: jbr, jdkPaths: [extra, jbr] }, nodeFs);
    assert.deepEqual(homes.slice(0, 3), [extra, jbr, provisioned]);
    assert.equal(new Set(homes).size, homes.length);
  });

  it("turns toolchain auto-download off and names the installed JDKs", () => {
    const knobs = { keystore: "/k/debug.keystore" };
    const args = androidBuildArgsForJdk(knobs, ["/jdk17", "/jbr 21"]);
    assert.ok(args.includes("-Porg.gradle.java.installations.auto-download=false"));
    assert.ok(args.includes("-Porg.gradle.java.installations.paths=/jdk17,/jbr 21"));
    const none = androidBuildArgsForJdk(knobs, []);
    assert.ok(!none.some((a) => a.startsWith("-Porg.gradle.java.installations.paths=")));
  });
});

describe("review round 3", () => {
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  function stepCtx(extra = {}) {
    return {
      deps: h.deps,
      status: { child: null },
      checkpoint: async () => {},
      interruptReason: async () => null,
      pollMs: 5,
      recordGroups: true,
      runDir: h.tmp,
      log: () => {},
      ...extra,
    };
  }
  const step = (pid, ms) => async (cmd, args, opts) => {
    opts.onChild?.({ pid });
    await sleep(ms);
    return { code: 0, stdout: "", timedOut: false };
  };

  describe("guardedRun", () => {
    it("a probe that resolves after its step ended never touches the next step", async () => {
      let calls = 0;
      const ctx = stepCtx({
        interruptReason: async () => {
          if (++calls > 1) return null;
          await sleep(40); // a slow memory probe, started during step A
          return "stopped:memory";
        },
      });
      h.deps.run = step(8001, 15);
      await guardedRun(ctx, "/bin/a", [], {});
      h.deps.run = step(8002, 80);
      const b = await guardedRun(ctx, "/bin/b", [], {});
      assert.equal(b.code, 0);
      assert.ok(!h.kills.some((k) => Math.abs(k.pid) === 8002), JSON.stringify(h.kills));
    });

    it("a probe that resolves while its step runs interrupts that step", async () => {
      let calls = 0;
      const ctx = stepCtx({
        interruptReason: async () => (++calls === 1 ? "stopped:memory" : null),
      });
      h.deps.run = step(8003, 60);
      await assert.rejects(guardedRun(ctx, "/bin/a", [], {}), /stopped:memory/);
      assert.ok(h.kills.some((k) => k.pid === -8003 && k.signal === "SIGTERM"));
    });

    it("keeps a step's group on record until its members are gone", async () => {
      const ctx = stepCtx();
      h.aliveGroups.add(8100); // the leader exits, a forked daemon stays
      h.deps.run = step(8100, 1);
      const kill = h.deps.kill;
      h.deps.kill = () => true; // a member that survives even SIGKILL (for now)
      await guardedRun(ctx, "/bin/gradlew", [], {});
      assert.deepEqual(readGroups(nodeFs, h.tmp)["child:8100"], { pid: 8100, match: "gradlew" });
      // Gone once SIGKILL lands: the record is dropped.
      h.deps.kill = (pid, sig) => {
        if (sig === "SIGKILL") h.aliveGroups.delete(Math.abs(pid));
        return kill(pid, sig);
      };
      h.deps.run = step(8101, 1);
      h.aliveGroups.add(8101);
      await guardedRun(ctx, "/bin/xcodebuild", [], {});
      assert.equal(readGroups(nodeFs, h.tmp)["child:8101"], undefined);
      assert.ok(h.kills.some((k) => k.pid === -8101 && k.signal === "SIGKILL"));
    });
  });

  it("an iOS artifact with an unreadable directory is refused, not half-scanned", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root reads everything");
    const app = path.join(h.tmp, "Drafto.app");
    mkdirSync(path.join(app, "EXConstants.bundle"), { recursive: true });
    writeFileSync(path.join(app, "EXConstants.bundle", "app.config"), GOOD_CONFIG);
    const ctx = { deps: h.deps, meta: { bins: {} }, rawDir: h.tmp, cwd: h.tmp };
    assert.deepEqual(await checkArtifact(ctx, "ios", app), { ok: true, problem: null });
    const hidden = path.join(app, "Frameworks");
    mkdirSync(hidden);
    writeFileSync(path.join(hidden, "x.js"), `https://${PROD_REF}.supabase.co`);
    chmodSync(hidden, 0o000);
    try {
      assert.deepEqual(await checkArtifact(ctx, "ios", app), { ok: false, problem: "unreadable" });
    } finally {
      chmodSync(hidden, 0o700);
    }
  });

  describe("ledger", () => {
    it("mutateLedger waits for another live process's lock, however old it is", async () => {
      const file = ledgerPath(h.repoRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      // A slow live owner (our parent, which is certainly alive) with an old lock.
      writeFileSync(`${file}.pidlock`, `${process.ppid}\n`);
      const old = new Date(Date.now() - 10 * 60_000);
      utimesSync(`${file}.pidlock`, old, old);
      let done = false;
      const p = mutateLedger(file, (l) => {
        l.last.x = 1;
        done = true;
        return true;
      });
      await sleep(80);
      assert.equal(done, false);
      assert.equal(readFileSync(`${file}.pidlock`, "utf8"), `${process.ppid}\n`);
      rmSync(`${file}.pidlock`);
      await p;
      assert.equal(done, true);
      assert.equal((await loadLedger(file)).last.x, 1);
      assert.equal(existsSync(`${file}.pidlock`), false);
    });

    it("takes over a lock whose owner is dead", async () => {
      const file = ledgerPath(h.repoRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      const dead = spawnSync("/usr/bin/true").pid;
      writeFileSync(`${file}.pidlock`, `${dead}\n`);
      assert.equal(await mutateLedger(file, () => true), true);
      assert.equal(existsSync(`${file}.pidlock`), false);
    });

    it("concurrent mutations in one process never lose an update", async () => {
      const file = ledgerPath(h.repoRoot);
      await Promise.all(
        Array.from({ length: 20 }, () =>
          mutateLedger(file, (l) => {
            l.last.n = (l.last.n ?? 0) + 1;
            return true;
          }),
        ),
      );
      assert.equal((await loadLedger(file)).last.n, 20);
    });

    it("a lock take that throws gives the reservation back", async () => {
      const lock = deviceLockPath(h.knobs);
      const real = h.deps.fs;
      h.deps.fs = new Proxy(real, {
        get(target, key) {
          if (key === "writeFileSync") {
            return (f, ...rest) => {
              if (String(f).startsWith(lock)) throw new Error("EROFS: read-only file system");
              return target.writeFileSync(f, ...rest);
            };
          }
          return target[key];
        },
      });
      const r = await start();
      assert.equal(r.reason, "start-failed");
      const ledger = await loadLedger(ledgerPath(h.repoRoot));
      assert.equal(ledger.inFlight, null);
      assert.equal(attemptsFor(ledger, "874", SHA), 0);
      h.deps.fs = real;
      assert.equal((await start()).started, true);
    });
  });

  it("idle housekeeping holds the device lock from the probe through the stop", async () => {
    h.simBooted = true;
    h.alive.add(9999);
    h.alive.add(TICK_PID); // the housekeeping process itself
    let tookDuringProbe = null;
    h.onRun = (cmd, args) => {
      if (path.basename(cmd) === "xcrun" && args.includes("list")) {
        tookDuringProbe = takePidLock(deviceLockPath(h.knobs), 9999, h.deps).ok;
      }
      return null;
    };
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(tookDuringProbe, false);
    assert.ok(out.reaped.devices);
    assert.equal(existsSync(deviceLockPath(h.knobs)), false);
  });

  it("housekeeping keeps private/ of a run made with FACTORY_DEVICE_KEEP_RAW=1", async () => {
    const runRoot = path.join(h.repoRoot, "logs", "factory", "device", "runs");
    const keep = path.join(runRoot, "874-aaaaaaaaaaaa-20261120T000000Z");
    const drop = path.join(runRoot, "874-aaaaaaaaaaaa-20261121T000000Z");
    for (const d of [keep, drop]) mkdirSync(path.join(d, "private"), { recursive: true });
    writeFileSync(path.join(keep, "meta.json"), JSON.stringify({ knobs: { keepRaw: true } }));
    writeFileSync(path.join(drop, "meta.json"), JSON.stringify({ knobs: { keepRaw: false } }));
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.deepEqual(out.reaped.privateDirs, [drop]);
    assert.ok(existsSync(path.join(keep, "private")));
  });

  it("a lost run's simulator comes from its meta.json, not today's config", async () => {
    const r = await start();
    assert.equal(runSimUdid(nodeFs, r.runDir), h.udid);
    const other = "99999999-8888-7777-6666-555555555555";
    writeFileSync(
      path.join(h.repoRoot, "logs", "factory", "device-config.json"),
      JSON.stringify({ iosSimUdid: other }),
    );
    const out = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(out.outcome, "retry:lost");
    const shutdowns = callsOf("xcrun").filter((c) => c.args.includes("shutdown"));
    assert.ok(shutdowns.some((c) => c.args.includes(h.udid)));
    assert.ok(!shutdowns.some((c) => c.args.includes(other)));
  });

  it("a PR that deletes the smoke flow: the platform is unavailable, nothing builds", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml", changeType: "DELETED" }];
    const { r, output } = await startAndSupervise();
    assert.deepEqual(r.platforms, { ios: { flows: [], unavailable: "no-smoke-flow" } });
    assert.equal(output.platforms.ios.state, "unavailable:no-smoke-flow");
    assert.equal(callsOf("xcodebuild").length, 0);
    assert.equal(callsOf("pnpm").length, 0);
  });

  it("a flow whose header can't be read at the head isn't run", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/10-swipe-hint.yaml" }];
    const git = h.deps.git;
    h.deps.git = async (args, opts) =>
      args[0] === "show" ? { code: 128, stdout: "", timedOut: false } : git(args, opts);
    const r = await start({ platforms: "ios" });
    assert.deepEqual(r.platforms.ios.flows, ["apps/mobile/e2e/ios-all.yaml"]);
    assert.ok(r.reasons.some((x) => /10-swipe-hint\.yaml skipped .*tags couldn't be read/.test(x)));
  });

  it("flowNeedsSignIn ignores a password named only in a trailing comment", () => {
    const flow = 'appId: x\n---\n- launchApp\n- inputText: "search" # E2E_TEST_PASSWORD\n';
    assert.equal(flowNeedsSignIn(flow), true);
    const real =
      "appId: x\n---\n- launchApp\n- inputText: \"${typeof E2E_TEST_PASSWORD !== 'undefined' ? E2E_TEST_PASSWORD : MAESTRO_E2E_TEST_PASSWORD}\" # sign in\n";
    assert.equal(flowNeedsSignIn(real), false);
  });
});

describe("review round 4", () => {
  it("judgeArtifact compares the parsed Supabase origin", () => {
    const cfg = (supabaseUrl) =>
      JSON.stringify({ extra: { supabaseUrl, apiUrl: INVALID_API_URL }, note: DEV_REF });
    const judge = (u) => judgeArtifact({ readOk: true, prodFound: false, configText: cfg(u) });
    assert.equal(judge(`https://${DEV_REF}.supabase.co`).ok, true);
    assert.equal(judge(`https://${DEV_REF}.supabase.co/`).ok, true);
    assert.equal(judge(`https://${DEV_REF}.evil.example`).problem, "supabase-url");
    assert.equal(judge(`https://${DEV_REF}.supabase.co.evil.example`).problem, "supabase-url");
    assert.equal(judge(`http://${DEV_REF}.supabase.co`).problem, "supabase-url");
    assert.equal(judge("not a url").problem, "supabase-url");
  });

  it("an unavailable platform needs neither its tools nor a build root", async () => {
    h.prView.files = [
      { path: "apps/mobile/e2e/ios-all.yaml", changeType: "DELETED" },
      { path: "packages/shared/src/x.ts" },
    ];
    const iosRoot = deviceRootFor(h.knobs, "ios");
    rmSync(iosRoot, { recursive: true, force: true });
    h.deps.isExecutable = (p) => !p.endsWith("/pod"); // no CocoaPods on this host
    const r = await start();
    assert.equal(r.started, true, JSON.stringify(r));
    assert.deepEqual(r.platforms.ios, { flows: [], unavailable: "no-smoke-flow" });
    assert.ok(!h.gitCalls.some((c) => c.args.includes(iosRoot)), "no iOS worktree");
    assert.equal(existsSync(iosRoot), false);
  });

  it("the reservation re-checks the attempt budget under the ledger lock", async () => {
    // Another start for this head spends the last attempt while this one
    // reads the PR.
    const gh = h.deps.gh;
    h.deps.gh = async (args) => {
      const ledger = await loadLedger(ledgerPath(h.repoRoot));
      ledger.attempts["874"] = { [SHA]: 2 };
      await saveLedger(ledger, ledgerPath(h.repoRoot));
      return gh(args);
    };
    const r = await start();
    assert.equal(r.reason, "attempts");
    assert.equal(r.attempts, 2);
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight, null);
    assert.equal(attemptsFor(ledger, "874", SHA), 2);
    assert.equal((await start({ forceAttempt: true })).started, true);
  });

  describe("retained groups whose leader exited", () => {
    function record(runDir, groups) {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(path.join(runDir, PGIDS_FILE), JSON.stringify(groups));
    }

    it("killRecordedGroups recognises a leaderless group by its members", async () => {
      const runDir = path.join(h.tmp, "rd2");
      record(runDir, {
        "child:7800": { pid: 7800, match: "gradlew", markers: [h.volume] },
        "child:7900": { pid: 7900, match: "xcodebuild", markers: [h.volume] },
      });
      // 7800: the wrapper is gone, its daemon (under the volume) still runs.
      // 7900: a group with members that are not ours (unverified): left alone.
      h.aliveGroups.add(7800);
      h.aliveGroups.add(7900);
      h.procs = [
        {
          pid: 7801,
          pgid: 7800,
          command: `java -cp ${h.volume}/drafto-device/gradle/x GradleDaemon`,
        },
        { pid: 7901, pgid: 7900, command: "/usr/bin/vim notes.txt" },
      ];
      assert.deepEqual(await killRecordedGroups(runDir, "SIGKILL", h.deps), [7800]);
      assert.deepEqual(h.kills, [{ pid: -7800, signal: "SIGKILL" }]);
    });

    it("a lost run's leftover group is retried by later housekeeping and forgotten once gone", async () => {
      const r = await start();
      record(r.runDir, { "child:7800": { pid: 7800, match: "gradlew", markers: [h.volume] } });
      h.aliveGroups.add(7800);
      // Its member survives this pass (stuck), so the record stays.
      h.procs = [{ pid: 7801, pgid: 7800, command: `java ${h.volume}/x GradleDaemon` }];
      const first = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
      assert.equal(first.outcome, "retry:lost");
      assert.ok(h.kills.some((k) => k.pid === -7800 && k.signal === "SIGKILL"));
      assert.ok(readGroups(nodeFs, r.runDir)["child:7800"]);
      // Next pass: killed again, still there; then gone: the record goes too.
      h.kills.length = 0;
      const second = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
      assert.deepEqual(second.reaped.groups, [7800]);
      assert.ok(existsSync(path.join(r.runDir, PGIDS_FILE)));
      h.aliveGroups.delete(7800);
      h.procs = [];
      await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
      assert.equal(existsSync(path.join(r.runDir, PGIDS_FILE)), false);
    });
  });

  it("a stop that lands while start is attaching keeps the slot and stops the supervisor", async () => {
    const spawn = h.deps.spawnDetached;
    let stopOut = null;
    h.deps.spawnDetached = async (command, args, opts) => {
      const r = await spawn(command, args, opts);
      if (args.includes("_supervise")) {
        // The supervisor exists but isn't attached yet (pid null in the ledger).
        stopOut = await runStop({ repoRoot: h.repoRoot, issue: "874", reason: "stop" }, h.deps);
      }
      return r;
    };
    const r = await start();
    assert.equal(stopOut.state, "stopping");
    assert.equal(r.started, false);
    assert.equal(r.reason, "stopped");
    assert.ok(h.kills.some((k) => k.pid === -SUP_PID && k.signal === "SIGTERM"));
    const ledger = await loadLedger(ledgerPath(h.repoRoot));
    assert.equal(ledger.inFlight.pid, SUP_PID);
    assert.equal(ledger.inFlight.stopping.reason, "stop");
    // Finalised once the supervisor is seen gone.
    h.runId = r.runId;
    h.alive.add(SUP_PID);
    assert.equal((await runHousekeeping({ repoRoot: h.repoRoot }, h.deps)).state, "stopping");
    h.alive.delete(SUP_PID);
    const done = await runHousekeeping({ repoRoot: h.repoRoot }, h.deps);
    assert.equal(done.state, "stopped");
    assert.equal((await loadLedger(ledgerPath(h.repoRoot))).inFlight, null);
  });

  it("a smoke flow tagged for the host, or unreadable, makes its platform unavailable", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    const git = h.deps.git;
    h.deps.git = async (args, opts) =>
      args[0] === "show"
        ? { code: 0, stdout: "appId: x\ntags: [requires-host-offline]\n---\n", timedOut: false }
        : git(args, opts);
    const { r, output } = await startAndSupervise();
    assert.deepEqual(r.platforms.ios, { flows: [], unavailable: "smoke-flow-needs-host" });
    assert.equal(output.platforms.ios.state, "unavailable:smoke-flow-needs-host");
    assert.equal(callsOf("xcodebuild").length, 0);
    assert.equal(callsOf("maestro").length, 0);
  });
});

// ── phase (b): the scenario's mobile steps (device-scenario.mjs) ────────────

describe("scenario sessions", () => {
  const SESSION_PID = 7777;
  const UUID = "12345678-1234-4123-8123-123456789abc";
  const SECTIONS = [
    { heading: "iOS", text: "1. Create a notebook named NB. Expect it in the list." },
    { heading: "Web", text: "1. Open the preview." },
  ];
  const GOOD_FLOW = [
    "appId: eu.drafto.mobile",
    "---",
    '- tapOn: "Notebooks"',
    '- inputText: "NB ${RUN_ID}"',
    '- assertVisible: "NB ${RUN_ID}"',
    "",
  ].join("\n");
  const BAD_FLOW = [
    "appId: eu.drafto.mobile",
    "---",
    "- inputText: ${MAESTRO_E2E_TEST_PASSWORD}",
    "- runScript: steal.js",
    "",
  ].join("\n");
  const macrotask = () => new Promise((r) => setImmediate(r));

  let dr;
  beforeEach(async () => {
    dr = await import("../lib/device-scenario.mjs");
    h.env.FACTORY_DEVICE_SCENARIO = "1";
    h.env.GH_TOKEN = "ghp_should_never_reach_the_session";
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    h.deps.sleep = macrotask;
    h.deps.randomUUID = () => UUID;
    h.deps.checkGuard = async () => ({ ok: true });
    h.results = [];
    h.sessionEnded = false;
    h.events = [];
  });

  function isSession(args) {
    return String(args[0] ?? "").endsWith("run-claude.mjs");
  }

  /** A fake claude session: writes flows, calls the real device-run wrapper code. */
  function fakeSession({ flows = {}, requests = [], exit = 0, hang = false, summary } = {}) {
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro") {
        h.events.push({ kind: "maestro", flow: args[3], sessionEnded: h.sessionEnded });
        return null;
      }
      if (!isSession(args)) return null;
      h.session = { args: [...args], env: opts.env, cwd: opts.cwd, input: opts.input, opts };
      // The guard's files live in private/, which the run removes at its end.
      const settingsPath = args[args.indexOf("--settings") + 1];
      h.settings = readJson(settingsPath);
      h.guardCfg = readJson(path.join(path.dirname(settingsPath), "guard-config.json"));
      opts.onChild?.({ pid: SESSION_PID });
      for (const [name, text] of Object.entries(flows)) {
        writeFileSync(path.join(opts.cwd, "flows", name), text);
      }
      for (const flow of requests) {
        const r = await dr.deviceRunMain(["--dir", opts.cwd, "--timeout-sec", "60", "--", flow], {
          fs: nodeFs,
          sleep: macrotask,
          nowMs: () => Date.now(),
          pollMs: 0,
        });
        h.results.push(r);
      }
      if (hang) await new Promise((res) => (h.release = res));
      writeFileSync(
        opts.stdoutFile,
        summary ?? "## Scenario steps (ios)\n\n- PASS — create a notebook (`flows/01-nb.yaml`)\n",
      );
      h.sessionEnded = true;
      return { code: exit, timedOut: false, stdout: "" };
    };
  }

  function sessionCalls() {
    return h.calls.filter((c) => isSession(c.args));
  }

  it("starts no session without the knob, or without a section for the platform", async () => {
    fakeSession();
    h.env.FACTORY_DEVICE_SCENARIO = "0";
    let run = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(sessionCalls().length, 0);
    assert.equal(Object.hasOwn(run.output.platforms.ios, "scenarioState"), false);
    assert.equal(Object.hasOwn(run.output.platforms.ios, "scenarioPlanned"), false);
    rmSync(tmp, { recursive: true, force: true });
    h = makeHarness();
    h.env.FACTORY_DEVICE_SCENARIO = "1";
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    fakeSession();
    run = await startAndSupervise({ scenarioSections: [{ heading: "Web", text: "x" }] });
    assert.equal(sessionCalls().length, 0);
    assert.deepEqual(Object.keys(run.output.platforms.ios).sort(), [
      "build",
      "flows",
      "state",
      "verdict",
    ]);
  });

  /** Wrap the fake session: <onStart> runs as the session starts, before its flows. */
  function onSessionStart(onStart) {
    const inner = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (isSession(args)) await onStart(opts);
      return inner(cmd, args, opts);
    };
  }

  it("records scenarioPlanned for a platform with a section, only with the knob on", () => {
    const meta = (scenario, sections) => ({
      order: ["android", "ios"],
      knobs: { scenario },
      scenario: { sections },
      runId: "r",
      sha: SHA,
    });
    let out = initialOutput(meta(true, SECTIONS));
    assert.equal(out.platforms.ios.scenarioPlanned, true);
    assert.equal(Object.hasOwn(out.platforms.android, "scenarioPlanned"), false);
    out = initialOutput(meta(true, [{ heading: "iOS / Android", text: "x" }]));
    assert.equal(out.platforms.android.scenarioPlanned, true);
    assert.equal(out.platforms.ios.scenarioPlanned, true);
    for (const m of [meta(false, SECTIONS), meta(true, [{ heading: "Web", text: "x" }])]) {
      out = initialOutput(m);
      for (const p of ["android", "ios"]) {
        assert.deepEqual(out.platforms[p], {
          state: "running",
          verdict: null,
          build: null,
          flows: [],
        });
      }
    }
  });

  it("keeps the platform running, phase scenario, until its session has ended", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    let snapshot = null;
    let status = null;
    onSessionStart(async (opts) => {
      snapshot = readJson(path.join(path.dirname(opts.cwd), OUTPUT_FILE));
      status = await runStatus({ repoRoot: h.repoRoot }, h.deps);
    });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    // Saved during the session: phase (a)'s rows and verdict, still running.
    const during = snapshot.platforms.ios;
    assert.equal(during.state, "running");
    assert.equal(during.phase, "scenario");
    assert.equal(during.scenarioState, "running");
    assert.equal(during.scenarioPlanned, true);
    assert.equal(during.verdict, "PASS");
    assert.deepEqual(
      during.flows.map((f) => f.name),
      ["ios-all.yaml"],
    );
    assert.equal(snapshot.finishedAt, null);
    assert.deepEqual(status.platforms.ios, {
      state: "running",
      verdict: "PASS",
      flows: 1,
      phase: "scenario",
      scenarioState: "running",
    });
    // Done once it has ended, with no phase left.
    const ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(Object.hasOwn(ios, "phase"), false);
    assert.equal(ios.scenarioState, "done");
    assert.equal(ios.scenarioPlanned, true);
    assert.equal(ios.flows.length, 2);
  });

  it("a stop during the session: done with scenarioState stopped, and the stop still ends the run", async () => {
    fakeSession({ hang: true });
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") h.release?.();
      return kill(pid, signal);
    };
    onSessionStart(async () => {
      h.memory = 4;
    });
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    const ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(Object.hasOwn(ios, "phase"), false);
    assert.equal(ios.scenarioState, "stopped");
    assert.equal(ios.verdict, "PASS");
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.interrupt, "stopped:memory");
    assert.deepEqual(classifyDeviceRun({ exit, output }), {
      state: "retry:memory",
      refund: "attempt",
    });
  });

  // A session that never recorded its end must not leave a finished platform
  // reading as one whose session is still to come (verify-report.mjs).
  it("a scenario module that fails to load: done, scenarioState error, the run failed:error", async () => {
    h.deps.loadScenario = async () => {
      throw new SyntaxError("Unexpected token (bad merge)");
    };
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    const ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(Object.hasOwn(ios, "phase"), false);
    assert.equal(ios.scenarioState, "error");
    assert.equal(ios.verdict, "PASS");
    assert.equal(typeof output.finishedAt, "string");
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.match(exit.error, /bad merge/);
    assert.equal(classifyDeviceRun({ exit, output }).state, "failed:error");
    // Rendered as finished: phase (a)'s results, never "results follow".
    const body = renderOutput(output, { secrets: { devicePassword: "" } });
    assert.match(body, /\| iOS \(simulator\) \| ran \| PASS \|/);
    assert.doesNotMatch(body, /still running/);
  });

  it("a host stall in the session: done, scenarioState stopped, the stall on the platform", async () => {
    h.deps.loadScenario = async () => ({
      runScenario: async (ctx, _p, { res }) => {
        res.scenarioState = "running";
        h.clock = Date.parse(ctx.meta.deadlineAt) + (15 * 60 + 41) * 60_000;
        await ctx.checkpoint("step");
      },
    });
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    const ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(ios.scenarioState, "stopped");
    assert.equal(ios.verdict, "PASS");
    assert.deepEqual(ios.hostStall, output.hostStall);
    assert.equal(ios.hostStall.lateMin, 941);
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.interrupt, "stopped:host-stall");
    assert.equal(classifyDeviceRun({ exit, output }).state, "timeout:host-stall");
    const body = renderOutput(output, { secrets: { devicePassword: "" } });
    assert.match(body, /scenario steps stopped: the host stalled; a step returned 15 h 41 m late/);
  });

  it("a session that throws after it started: scenarioState error, or stopped for a stop", async () => {
    for (const [thrown, want, exitKey] of [
      [new Error("disk full"), "error", "error"],
      [new Interrupt("stopped:memory"), "stopped", "interrupt"],
    ]) {
      rmSync(tmp, { recursive: true, force: true });
      h = makeHarness();
      h.env.FACTORY_DEVICE_SCENARIO = "1";
      h.deps.loadScenario = async () => ({
        runScenario: async (_ctx, _p, { res }) => {
          res.scenarioState = "running";
          throw thrown;
        },
      });
      const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
      const ios = output.platforms.ios;
      assert.equal(ios.state, "done", want);
      assert.equal(Object.hasOwn(ios, "phase"), false, want);
      assert.equal(ios.scenarioState, want);
      assert.ok(readJson(path.join(runDir, "exit.json"))[exitKey], want);
    }
  });

  it("starts the session locked down: the argv shape, a scrubbed env, no password", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const { runDir, output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(sessionCalls().length, 1);
    const { args, env, cwd, input } = h.session;
    assert.equal(cwd, path.join(runDir, "scenario-ios"));
    const claudeArgs = args.slice(1);
    assert.deepEqual(claudeArgs.slice(0, 6), [
      "-p",
      "--no-chrome",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--settings",
    ]);
    const at = (flag) => claudeArgs[claudeArgs.indexOf(flag) + 1];
    assert.ok(path.isAbsolute(at("--settings")));
    assert.ok(!at("--settings").startsWith(cwd), "the guard's files are outside the session's dir");
    assert.equal(at("--permission-mode"), "dontAsk");
    assert.equal(at("--tools"), "Bash,Read,Grep,Glob,Write");
    assert.equal(at("--allowedTools"), "Bash,Read,Grep,Glob,Write");
    assert.equal(at("--session-id"), UUID);
    // meta.json's model, with the knobs' defaults when the env had none.
    assert.equal(at("--model"), "opus[1m]");
    assert.equal(at("--effort"), "xhigh");
    for (const f of ["--dangerously-skip-permissions", "--chrome", "--mcp-config", "--add-dir"]) {
      assert.ok(!claudeArgs.includes(f), f);
    }
    assert.equal(h.settings.permissions.deny.includes("Write"), false);
    assert.ok(h.settings.permissions.deny.includes("Edit"));
    assert.equal(h.guardCfg.mode, "device-scenario");
    assert.equal(h.guardCfg.worktree, cwd);
    // Gone with private/ once the run ends.
    assert.equal(existsSync(at("--settings")), false);
    // The environment: the lane's allowlist, the wrapper's bin dir first on PATH.
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.FACTORY_DEVICE_ACCOUNT_FILE, undefined);
    assert.equal(env.MAESTRO_E2E_TEST_PASSWORD, undefined);
    assert.equal(env.DRAFTO_UNATTENDED, "1");
    assert.ok(env.PATH.startsWith(path.join(cwd, "bin")));
    for (const text of [JSON.stringify(env), input, args.join(" ")]) {
      assert.ok(!text.includes(PASSWORD));
      assert.ok(!text.includes(EMAIL));
    }
    // The prompt carries only this platform's sections, enveloped as data.
    assert.match(input, /<scenario-section>### iOS\n\n1\. Create a notebook/);
    assert.doesNotMatch(input, /Open the preview/);
    // The photo was seeded, and the run-time facts say so.
    assert.match(input, /"galleryPhoto": true/);
    // The directory: examples and helpers copied, the wrapper written.
    assert.ok(existsSync(path.join(cwd, "examples", "02-create-notebook.yaml")));
    // iOS: the supervisor's clean sign-in steps, not the PR head's helper.
    assert.ok(!existsSync(path.join(cwd, "helpers", "sign-in-clean.yaml")));
    assert.equal(
      readFileSync(path.join(cwd, "helpers", "sign-in-clean-steps.yaml"), "utf8"),
      signInCleanStepsIosYaml(),
    );
    assert.match(
      readFileSync(path.join(cwd, "helpers", "sign-in.yaml"), "utf8"),
      /file: sign-in-clean-steps\.yaml/,
    );
    assert.match(
      readFileSync(path.join(cwd, "bin", "device-run"), "utf8"),
      /device-lane\.mjs' device-run --dir '/,
    );
    assert.equal(output.platforms.ios.scenarioState, "done");
  });

  it("tells the session the gallery is empty when no photo was seeded", async () => {
    // Seeding failed: a note on the platform, and galleryPhoto false.
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    h.onRun = (cmd, args, opts) =>
      path.basename(cmd) === "xcrun" && args.includes("addmedia")
        ? { code: 2, stdout: "", timedOut: false }
        : session(cmd, args, opts);
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.deepEqual(output.platforms.ios.notes, ["photo not seeded: simctl addmedia exited 2"]);
    assert.match(h.session.input, /"galleryPhoto": false/);
    // Seeding off: no photo either.
    h.env.FACTORY_DEVICE_SEED_MEDIA = "0";
    h.onRun = session;
    h.session = null;
    rmSync(ledgerPath(h.repoRoot), { force: true });
    await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.session.input, /"galleryPhoto": false/);
  });

  it("an invalid flow gets the validator's errors and Maestro never sees it", async () => {
    fakeSession({ flows: { "01-bad.yaml": BAD_FLOW }, requests: ["flows/01-bad.yaml"] });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(h.results.length, 1);
    assert.equal(h.results[0].exitCode, 1);
    assert.match(h.results[0].text, /REJECTED/);
    assert.match(h.results[0].text, /only \$\{RUN_ID\}/);
    assert.match(h.results[0].text, /runScript: isn't allowed/);
    assert.ok(!callsOf("maestro").some((c) => c.args.some((a) => String(a).includes("01-bad"))));
    // The final pass reports it, without running it.
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-bad.yaml");
    assert.equal(row.status, "ERROR");
    assert.match(row.failure, /rejected by the validator/);
  });

  it("a valid flow runs, signed in, with the password only in Maestro's environment", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const { runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /request 1 \(flows\/01-nb\.yaml\): PASS/);
    assert.match(h.results[0].text, /iter-shots\/1-01-nb\.png/);
    assert.equal(h.results[0].exitCode, 0);
    const scenario = callsOf("maestro").filter((c) =>
      c.cwd?.includes(`${path.sep}snapshots${path.sep}`),
    );
    // Per run (the try and the final pass): a reset, the sign-in, the flow.
    assert.equal(scenario.length, 6);
    for (const c of scenario) {
      assert.equal(c.env.MAESTRO_E2E_TEST_PASSWORD, PASSWORD);
      assert.ok(!c.args.some((a) => String(a).includes(PASSWORD)));
    }
    const flowRuns = scenario.filter((c) =>
      c.args[3].endsWith(`${path.sep}flows${path.sep}01-nb.yaml`),
    );
    assert.equal(flowRuns.length, 2);
    // It ran the snapshot, never the session's own file.
    for (const c of flowRuns) assert.ok(!c.args[3].startsWith(path.join(runDir, "scenario-ios")));
    // Fresh RUN_IDs: the try and the final pass don't share one.
    const ids = flowRuns.map((c) => c.args.find((a) => String(a).startsWith("RUN_ID=")));
    assert.notEqual(ids[0], ids[1]);
    assert.ok(
      scenario.some((c) => c.args[3].endsWith(`${path.sep}helpers${path.sep}sign-in.yaml`)),
    );
  });

  it("the final pass runs only after the session's group is gone, and publishes only its shots", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    // The group outlives the session's leader until the supervisor kills it.
    h.aliveGroups.add(SESSION_PID);
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal !== 0) {
        h.events.push({ kind: "kill", signal });
        h.aliveGroups.delete(SESSION_PID);
      }
      return kill(pid, signal);
    };
    const { runDir, output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const killedAt = h.events.findIndex((e) => e.kind === "kill");
    assert.ok(killedAt >= 0, "the lingering group was killed");
    const finalRuns = h.events
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.kind === "maestro" && e.sessionEnded);
    assert.ok(finalRuns.length > 0);
    for (const { i } of finalRuns) assert.ok(i > killedAt, "no final-pass run before the kill");
    // shots.json: phase (a)'s and the final pass's, nothing from iter-shots.
    const shots = readJson(path.join(runDir, "evidence", "shots.json"));
    assert.deepEqual(
      shots.map((s) => s.file),
      ["device-ios/01-ios-all.png", "device-ios/02-scenario-01-nb.png"],
    );
    assert.ok(shots.every((s) => s.pass === "final"));
    assert.ok(!JSON.stringify(shots).includes("iter-shots"));
    assert.ok(existsSync(path.join(runDir, "scenario-ios", "iter-shots", "1-01-nb.png")));
    const ios = output.platforms.ios;
    assert.deepEqual(
      ios.flows.map((f) => f.name),
      ["ios-all.yaml", "scenario: 01-nb.yaml"],
    );
    assert.equal(ios.verdict, "PASS");
    assert.match(ios.scenarioSummary, /PASS — create a notebook/);
  });

  it("a group that won't die gets no final pass", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW } });
    h.aliveGroups.add(SESSION_PID);
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(output.platforms.ios.scenarioState, "error");
    assert.deepEqual(
      output.platforms.ios.flows.map((f) => f.name),
      ["ios-all.yaml"],
    );
    assert.equal(readJson(path.join(runDir, "evidence", "shots.json")).length, 1);
  });

  it("the run cap refuses the next run, then kills the session's group", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "1";
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/02-nb.yaml"],
      hang: true,
    });
    h.deps.sleep = async () => {
      h.clock += 30_000;
      await macrotask();
    };
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") h.release?.();
      return kill(pid, signal);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /PASS/);
    assert.match(h.results[1].text, /REFUSED/);
    assert.match(h.results[1].text, /runs are used up/);
    assert.ok(h.kills.some((k) => k.pid === -SESSION_PID && k.signal === "SIGTERM"));
    assert.equal(output.platforms.ios.scenarioState, "timeout");
    // The final pass still runs both flows.
    assert.equal(output.platforms.ios.flows.length, 3);
  });

  it("the session cap kills the session's group", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_MIN = "10";
    fakeSession({ hang: true });
    h.deps.sleep = async () => {
      h.clock += 60_000;
      await macrotask();
    };
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") h.release?.();
      return kill(pid, signal);
    };
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.ok(h.kills.some((k) => k.pid === -SESSION_PID && k.signal === "SIGTERM"));
    assert.equal(output.platforms.ios.scenarioState, "timeout");
    assert.equal(output.platforms.ios.state, "done");
    assert.equal(Object.hasOwn(output.platforms.ios, "phase"), false);
    assert.match(
      readFileSync(path.join(runDir, "supervisor.log"), "utf8"),
      /stopping the session \(time cap\)/,
    );
  });

  it("a failed session keeps phase (a)'s results", async () => {
    fakeSession({ exit: 1 });
    let { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    let ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(ios.verdict, "PASS");
    assert.deepEqual(
      ios.flows.map((f) => f.name),
      ["ios-all.yaml"],
    );
    assert.equal(ios.scenarioState, "error");

    h = makeHarness();
    h.env.FACTORY_DEVICE_SCENARIO = "1";
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    h.deps.sleep = macrotask;
    h.deps.checkGuard = async () => ({ ok: true });
    h.onRun = async (cmd, args) => {
      if (isSession(args)) throw new Error("spawn failed");
      return null;
    };
    ({ output } = await startAndSupervise({ scenarioSections: SECTIONS }));
    ios = output.platforms.ios;
    assert.equal(ios.state, "done");
    assert.equal(Object.hasOwn(ios, "phase"), false);
    assert.equal(ios.verdict, "PASS");
    assert.equal(ios.scenarioState, "error");
  });

  it("a session the guard didn't cover: its flows aren't run", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW } });
    h.deps.checkGuard = async () => ({ ok: false, sessionStart: false });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(output.platforms.ios.scenarioState, "error");
    assert.equal(output.platforms.ios.flows.length, 1);
  });

  it("a summary with the password or a secret is withheld", () => {
    assert.match(dr.sanitizeSummary(`typed ${PASSWORD}`, { password: PASSWORD }), /withheld/);
    assert.match(dr.sanitizeSummary(`key dk_${"a".repeat(40)}`), /withheld/);
    assert.equal(dr.sanitizeSummary(`mail ${EMAIL}`), "mail [email]");
    assert.equal(dr.sanitizeSummary("x".repeat(9000)).length, dr.SUMMARY_MAX);
  });

  it("start reads --scenario-file into meta.json; scenario-file writes only mobile sections", async () => {
    const comments = [
      {
        id: 1,
        authorAssociation: "OWNER",
        createdAt: "t",
        body: [
          "## Test scenario",
          "### Web",
          "1. web step",
          "### iOS",
          "1. ios step",
          "### Android",
          "1. android step",
          `<!-- drafto-factory-scenario-sha:${SHA} -->`,
        ].join("\n"),
      },
    ];
    const file = path.join(tmp, "scen.json");
    const out = await main(["scenario-file", "--sha", SHA, "--out", file], {
      ...h.deps,
      readStdin: async () => JSON.stringify(comments),
    });
    assert.deepEqual(out, { written: true, sections: 2 });
    assert.equal(nodeFs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(
      readJson(file).map((s) => s.heading),
      ["iOS", "Android"],
    );
    const none = await main(["scenario-file", "--sha", OTHER_SHA, "--out", file], {
      ...h.deps,
      readStdin: async () => JSON.stringify(comments),
    });
    assert.deepEqual(none, { written: false, sections: 0 });
    assert.equal(existsSync(file), false);

    writeFileSync(file, JSON.stringify([{ heading: "iOS", text: "1. ios step" }, { nope: 1 }]));
    h.env.FACTORY_MODEL = "sonnet";
    h.env.FACTORY_PLAN_EFFORT = "high";
    const r = await start({ scenarioFile: file });
    assert.equal(r.started, true);
    assert.equal(r.scenarioSections, 1);
    const meta = readJson(path.join(r.runDir, "meta.json"));
    assert.deepEqual(meta.scenario, { sections: [{ heading: "iOS", text: "1. ios step" }] });
    // The factory's model and effort, for the supervisor's scrubbed env.
    assert.deepEqual(meta.claude, { effort: "high", model: "sonnet" });
    assert.equal(meta.knobs.scenario, true);
    assert.ok(!JSON.stringify(meta).includes(PASSWORD));
  });

  it("with the knob off, scenario sections change nothing, not even the plan", async () => {
    // The diff selects iOS alone; an Android section would add Android.
    const sections = [{ heading: "Android", text: "1. android step" }];
    h.env.FACTORY_DEVICE_SCENARIO = "0";
    const off = await start({ scenarioSections: sections });
    assert.deepEqual(Object.keys(off.platforms), ["ios"]);
    assert.equal(off.scenarioSections, 0);
    const metaOff = readJson(path.join(off.runDir, "meta.json"));
    assert.equal(Object.hasOwn(metaOff, "scenario"), false);
    assert.equal(Object.hasOwn(metaOff, "claude"), false);
    rmSync(tmp, { recursive: true, force: true });
    h = makeHarness();
    h.env.FACTORY_DEVICE_SCENARIO = "1";
    h.prView.files = [{ path: "apps/mobile/e2e/ios-all.yaml" }];
    const on = await start({ scenarioSections: sections });
    assert.deepEqual(Object.keys(on.platforms).sort(), ["android", "ios"]);
  });

  it("reserves time for a platform still to come: skipped:time", async () => {
    // Both platforms; Android first, with a section, and 80 minutes in all:
    // 80 - 20 (its final pass) - 60 (iOS still to come) leaves no session.
    h.env.FACTORY_DEVICE_RUN_MAX_MIN = "80";
    h.prView.files = [{ path: "packages/shared/src/x.ts" }];
    fakeSession();
    const { output } = await startAndSupervise({
      scenarioSections: [{ heading: "Android", text: "1. android step" }],
    });
    assert.equal(sessionCalls().length, 0);
    assert.equal(output.platforms.android.scenarioState, "skipped:time");
    assert.equal(output.platforms.android.state, "done");
  });

  it("a failed reset is an ERROR, and the flow never runs", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(".reset.yaml")) {
        return { code: 1, timedOut: false, stdout: "" };
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /ERROR\nfailure: the lane's reset before this flow failed/);
    assert.ok(!callsOf("maestro").some((c) => String(c.args[3]).endsWith(`${path.sep}01-nb.yaml`)));
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-nb.yaml");
    assert.equal(row.failure, "the lane's reset before this flow failed");
  });

  it("an adb-drop retry draws a fresh RUN_ID that no later run reuses", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    const sections = [{ heading: "Android", text: "1. step" }];
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/02-nb.yaml"],
    });
    const session = h.onRun;
    let dropped = false;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(`${path.sep}01-nb.yaml`)) {
        if (!dropped) {
          dropped = true;
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: sections });
    const runIds = callsOf("maestro")
      .filter((c) => /flows[/\\]0[12]-nb\.yaml$/.test(String(c.args[3])))
      .map((c) => c.args.find((a) => String(a).startsWith("RUN_ID=")));
    // 01 twice (the drop and the retry) and 02 during the session, then the
    // final pass's two: five runs, five RUN_IDs.
    assert.equal(runIds.length, 5);
    assert.equal(new Set(runIds).size, 5);
  });

  it("the flow's own screenshots come back from Maestro's --test-output-dir", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(`${path.sep}01-nb.yaml`)) {
        const out = args[args.indexOf("--test-output-dir") + 1];
        mkdirSync(path.join(out, "2026-11-26_000000"), { recursive: true });
        writeFileSync(path.join(out, "2026-11-26_000000", "After Create.png"), PNG);
      }
      return session(cmd, args, opts);
    };
    const { runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /- iter-shots\/1-01-nb-1-after-create\.png/);
    assert.ok(
      existsSync(path.join(runDir, "scenario-ios", "iter-shots", "1-01-nb-1-after-create.png")),
    );
    // …and never into the published evidence.
    const shots = readJson(path.join(runDir, "evidence", "shots.json"));
    assert.ok(!JSON.stringify(shots).includes("after-create"));
  });

  it("reserves time only for a later platform that will run", async () => {
    // Android first with a section; iOS planned but with no simulator, so it
    // won't run: 80 - 20 leaves Android a session.
    h.env.FACTORY_DEVICE_RUN_MAX_MIN = "80";
    h.prView.files = [{ path: "packages/shared/src/x.ts" }];
    rmSync(path.join(h.repoRoot, "logs", "factory", "device-config.json"));
    fakeSession();
    const { output } = await startAndSupervise({
      scenarioSections: [{ heading: "Android", text: "1. android step" }],
    });
    assert.equal(sessionCalls().length, 1);
    assert.equal(output.platforms.android.scenarioState, "done");
    assert.equal(output.platforms.ios.state, "unavailable:no-simulator");
  });

  it("the reset gets the adb-drop retry, and fails only after it", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "2";
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/02-nb.yaml", "flows/02-nb.yaml"],
    });
    const session = h.onRun;
    let resets = 0;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(".reset.yaml")) {
        resets += 1;
        // Request 1: a drop, then a pass on the retry. Request 2: a drop on
        // both tries, a real failure. Request 3 and on: passes.
        if (resets === 1 || resets === 3 || resets === 4) {
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: [{ heading: "Android", text: "1. step" }] });
    assert.match(h.results[0].text, /request 1 \(flows\/01-nb\.yaml\): PASS[\s\S]*runs left: 1/);
    assert.match(
      h.results[1].text,
      /ERROR\nfailure: the lane's reset before this flow failed[\s\S]*runs left: 1/,
    );
    assert.match(h.results[2].text, /request 3 \(flows\/02-nb\.yaml\): PASS[\s\S]*runs left: 0/);
  });

  it("a failed reset gives the run back, so the next request still runs", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "1";
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/01-nb.yaml"],
    });
    const session = h.onRun;
    let resets = 0;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(".reset.yaml")) {
        resets += 1;
        if (resets === 1) return { code: 1, timedOut: false, stdout: "" };
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /reset before this flow failed[\s\S]*runs left: 1/);
    assert.match(h.results[1].text, /request 2 \(flows\/01-nb\.yaml\): PASS/);
  });

  // A failed lane sign-in, with Maestro's debug output naming the step.
  const failSignIn = (args, label = "wait for Notebooks") => {
    const dir = args[args.indexOf("--debug-output") + 1];
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "commands-(sign-in.yaml).json"),
      JSON.stringify([
        {
          command: { runFlowCommand: { commands: [] } },
          metadata: { status: "FAILED" },
        },
        {
          command: {
            assertConditionCommand: {
              condition: { visible: { textRegex: "Notebooks" } },
              label,
            },
          },
          metadata: { status: "FAILED" },
        },
      ]),
    );
    return { code: 1, timedOut: false, stdout: "" };
  };
  const isSignIn = (cmd, args) =>
    path.basename(cmd) === "maestro" && String(args[3]).endsWith("/helpers/sign-in.yaml");

  it("a failed lane sign-in names its step and gives the run back twice, then counts", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "2";
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/01-nb.yaml", "flows/01-nb.yaml", "flows/01-nb.yaml"],
    });
    const session = h.onRun;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        if (signIns <= 3) return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const failed =
      /ERROR\nfailure: the lane's sign-in before this flow failed: stopped at "wait for Notebooks"/;
    assert.match(h.results[0].text, failed);
    assert.match(h.results[0].text, /runs left: 2/);
    assert.match(h.results[1].text, failed);
    assert.match(h.results[1].text, /runs left: 2/);
    // The third failure counts.
    assert.match(h.results[2].text, failed);
    assert.match(h.results[2].text, /runs left: 1/);
    assert.match(h.results[3].text, /request 4 \(flows\/01-nb\.yaml\): PASS[\s\S]*runs left: 0/);
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-nb.yaml");
    assert.equal(row.status, "PASS");
  });

  it("the final pass signs in once more when its first sign-in fails, and the flow runs", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: [] });
    const session = h.onRun;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        if (signIns === 1) return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(signIns, 2);
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-nb.yaml");
    assert.equal(row.status, "PASS");
    assert.ok(callsOf("maestro").some((c) => String(c.args[3]).endsWith(`${path.sep}01-nb.yaml`)));
  });

  it("a final-pass row whose sign-in fails twice is an ERROR that names the step", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: [] });
    const session = h.onRun;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        return failSignIn(args, signIns === 1 ? "tap Log in" : "the password field shows dots");
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(signIns, 2);
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-nb.yaml");
    assert.equal(row.status, "ERROR");
    assert.equal(
      row.failure,
      'the lane\'s sign-in before this flow failed: stopped at "the password field shows dots"',
    );
    assert.ok(!callsOf("maestro").some((c) => String(c.args[3]).endsWith(`${path.sep}01-nb.yaml`)));
  });

  it("once a final-pass row's sign-in retry fails too, later rows sign in once", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW }, requests: [] });
    const session = h.onRun;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    // 01-nb: its sign-in and the retry; 02-nb: one sign-in, no retry.
    assert.equal(signIns, 3);
    for (const name of ["01-nb.yaml", "02-nb.yaml"]) {
      const row = output.platforms.ios.flows.find((f) => f.name === `scenario: ${name}`);
      assert.equal(row.status, "ERROR");
      assert.equal(
        row.failure,
        'the lane\'s sign-in before this flow failed: stopped at "wait for Notebooks"',
      );
    }
  });

  it("a final-pass retry that signs in keeps the retry for later rows", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW }, requests: [] });
    const session = h.onRun;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        // Each row's first sign-in fails, and its retry passes.
        if (signIns % 2 === 1) return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(signIns, 4);
    for (const name of ["01-nb.yaml", "02-nb.yaml"]) {
      const row = output.platforms.ios.flows.find((f) => f.name === `scenario: ${name}`);
      assert.equal(row.status, "PASS");
    }
  });

  it("a final-pass retry whose reset fails keeps the sign-in retry for later rows", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW }, requests: [] });
    const session = h.onRun;
    let signIns = 0;
    let retryResets = 0;
    h.onRun = async (cmd, args, opts) => {
      if (isSignIn(cmd, args)) {
        signIns += 1;
        // Each row's first sign-in fails; 02-nb's retry signs in.
        if (signIns <= 2) return failSignIn(args);
      }
      // The retry's reset works in out/reset-retry/.
      const out = String(args[args.indexOf("--test-output-dir") + 1]);
      if (path.basename(cmd) === "maestro" && out.includes(`${path.sep}reset-retry${path.sep}`)) {
        retryResets += 1;
        // 01-nb's retry stops at its reset, so it never signs in again.
        if (retryResets === 1) return { code: 1, timedOut: false, stdout: "" };
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    // 01-nb: one sign-in; 02-nb: its sign-in and the retry's.
    assert.equal(signIns, 3);
    const first = output.platforms.ios.flows.find((f) => f.name === "scenario: 01-nb.yaml");
    assert.equal(first.status, "ERROR");
    assert.equal(first.failure, "the lane's reset before this flow failed");
    const second = output.platforms.ios.flows.find((f) => f.name === "scenario: 02-nb.yaml");
    assert.equal(second.status, "PASS");
  });

  it("a sign-in that fails before an adb-drop retry gives the run back", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "1";
    fakeSession({
      flows: { "01-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-nb.yaml", "flows/01-nb.yaml"],
    });
    const session = h.onRun;
    let flowRuns = 0;
    let signIns = 0;
    h.onRun = async (cmd, args, opts) => {
      const flow = String(args[3]);
      if (path.basename(cmd) === "maestro" && flow.endsWith(`${path.sep}01-nb.yaml`)) {
        flowRuns += 1;
        if (flowRuns === 1) {
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
      }
      if (isSignIn(cmd, args)) {
        signIns += 1;
        // The sign-in before the adb-drop retry fails.
        if (signIns === 2) return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: [{ heading: "Android", text: "1. step" }] });
    assert.match(
      h.results[0].text,
      /ERROR\nfailure: the lane's sign-in before this flow failed: stopped at "wait for Notebooks" \(before its retry for an adb drop\)[\s\S]*runs left: 1/,
    );
    assert.match(h.results[1].text, /request 2 \(flows\/01-nb\.yaml\): PASS[\s\S]*runs left: 0/);
  });

  // An Android final pass where each named flow loses adb on its first run.
  // <failsOn>: the sign-ins (counted over the pass) that fail.
  const finalPassWithDrops = async (names, failsOn) => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    fakeSession({ flows: Object.fromEntries(names.map((n) => [n, GOOD_FLOW])), requests: [] });
    const session = h.onRun;
    const seen = { signIns: 0, dirs: [], flowRuns: {} };
    h.onRun = async (cmd, args, opts) => {
      const flow = path.basename(String(args[3]));
      if (path.basename(cmd) === "maestro" && names.includes(flow)) {
        seen.flowRuns[flow] = (seen.flowRuns[flow] ?? 0) + 1;
        if (seen.flowRuns[flow] === 1) {
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
      }
      if (isSignIn(cmd, args)) {
        seen.signIns += 1;
        const out = String(args[args.indexOf("--debug-output") + 1]);
        seen.dirs.push(path.basename(path.dirname(out)));
        if (failsOn.includes(seen.signIns)) return failSignIn(args);
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({
      scenarioSections: [{ heading: "Android", text: "1. step" }],
    });
    const row = (n) => output.platforms.android.flows.find((f) => f.name === `scenario: ${n}`);
    return { ...seen, row };
  };

  it("the final pass signs in once more when the sign-in before an adb-drop retry fails", async () => {
    const r = await finalPassWithDrops(["01-nb.yaml"], [2]);
    assert.deepEqual(r.dirs, ["sign-in-1", "sign-in-2", "sign-in-retry"]);
    assert.equal(r.flowRuns["01-nb.yaml"], 2);
    assert.equal(r.row("01-nb.yaml").status, "PASS");
  });

  it("a final-pass adb-drop retry whose sign-in fails twice is an ERROR, and later rows sign in once", async () => {
    const r = await finalPassWithDrops(["01-nb.yaml", "02-nb.yaml"], [2, 3, 5]);
    // 02-nb: its first sign-in, then the one before its adb-drop retry only.
    assert.deepEqual(r.dirs, ["sign-in-1", "sign-in-2", "sign-in-retry", "sign-in-1", "sign-in-2"]);
    for (const name of ["01-nb.yaml", "02-nb.yaml"]) {
      assert.equal(r.flowRuns[name], 1);
      assert.equal(r.row(name).status, "ERROR");
      assert.equal(
        r.row(name).failure,
        'the lane\'s sign-in before this flow failed: stopped at "wait for Notebooks" (before its retry for an adb drop)',
      );
    }
  });

  it("a final-pass row signs in again once, whichever of its sign-ins failed", async () => {
    // 01-nb's first sign-in fails and its retry passes; then the sign-in
    // before its adb-drop retry fails, with no retry left for the row.
    const r = await finalPassWithDrops(["01-nb.yaml", "02-nb.yaml"], [1, 3, 5]);
    assert.deepEqual(r.dirs, [
      "sign-in-1",
      "sign-in-retry",
      "sign-in-2",
      "sign-in-1",
      "sign-in-2",
      "sign-in-retry",
    ]);
    assert.equal(r.row("01-nb.yaml").status, "ERROR");
    // No retry failed, so 02-nb still has its own.
    assert.equal(r.row("02-nb.yaml").status, "PASS");
  });

  it("only the answering attempt's screenshots reach the session", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    let flowRuns = 0;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro") {
        const out = args[args.indexOf("--test-output-dir") + 1];
        const flow = String(args[3]);
        mkdirSync(out, { recursive: true });
        if (flow.endsWith("sign-in.yaml")) writeFileSync(path.join(out, "signin-shot.png"), PNG);
        if (flow.endsWith(".reset.yaml")) writeFileSync(path.join(out, "reset-shot.png"), PNG);
        if (flow.endsWith(`${path.sep}01-nb.yaml`) && ++flowRuns === 1) {
          writeFileSync(path.join(out, "first-try.png"), PNG);
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
        if (flow.endsWith(`${path.sep}01-nb.yaml`)) {
          writeFileSync(path.join(out, "second-try.png"), PNG);
        }
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: [{ heading: "Android", text: "1. step" }] });
    const text = h.results[0].text;
    assert.match(text, /iter-shots\/1-01-nb-1-second-try\.png/);
    for (const bad of ["first-try", "signin-shot", "reset-shot"]) {
      assert.ok(!text.includes(bad), bad);
    }
  });

  it("a screenshot over the size cap is left out, and the answer says so", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    h.deps.sipsPath = path.join(tmp, "no-sips");
    const session = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(`${path.sep}01-nb.yaml`)) {
        const out = args[args.indexOf("--test-output-dir") + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(path.join(out, "huge.png"), Buffer.alloc(5 * 1024 * 1024, 1));
      }
      return session(cmd, args, opts);
    };
    const { runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(
      h.results[0].text,
      /screenshots not shown:\n- 1-01-nb-1-huge\.png: larger than 4\.7 MB/,
    );
    assert.match(h.results[0].text, /iter-shots\/1-01-nb\.png/);
    assert.equal(
      existsSync(path.join(runDir, "scenario-ios", "iter-shots", "1-01-nb-1-huge.png")),
      false,
    );
  });

  it("one RUN_ID sequence for the whole run: no two flows share one", async () => {
    h.prView.files = [{ path: "packages/shared/src/x.ts" }];
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    await startAndSupervise({
      scenarioSections: [
        { heading: "Android", text: "1. a" },
        { heading: "iOS", text: "1. i" },
      ],
    });
    const flows = callsOf("maestro").filter((c) =>
      /(android-all|ios-all|01-nb)\.yaml$/.test(String(c.args[3])),
    );
    // Per platform: the smoke flow, the try and the final pass.
    assert.equal(flows.length, 6);
    const ids = flows.map((c) => c.args.find((a) => String(a).startsWith("RUN_ID=")));
    assert.equal(new Set(ids).size, 6);
  });

  it("a flow marked `# device-lane: skip` is runnable but left out of the final pass", async () => {
    const retired = `# device-lane: skip\n${GOOD_FLOW}`;
    fakeSession({
      flows: { "01-old.yaml": retired, "02-nb.yaml": GOOD_FLOW },
      requests: ["flows/01-old.yaml"],
    });
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /PASS/);
    assert.deepEqual(
      output.platforms.ios.flows.map((f) => f.name),
      ["ios-all.yaml", "scenario: 02-nb.yaml"],
    );
    const shots = readJson(path.join(runDir, "evidence", "shots.json"));
    assert.deepEqual(
      shots.map((x) => x.file),
      ["device-ios/01-ios-all.png", "device-ios/02-scenario-02-nb.png"],
    );
  });

  it("runFlow can't name the raw sign-in helper, only its wrapper", async () => {
    const raw = GOOD_FLOW.replace(
      '- tapOn: "Notebooks"',
      "- runFlow: ../helpers/sign-in-clean.yaml",
    );
    const wrapped = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- runFlow: ../helpers/sign-in.yaml");
    fakeSession({
      flows: { "01-raw.yaml": raw, "02-wrapped.yaml": wrapped },
      requests: ["flows/01-raw.yaml", "flows/02-wrapped.yaml"],
    });
    await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /REJECTED/);
    assert.match(h.results[0].text, /sign-in-clean\.yaml.*isn't one of the files runFlow may use/);
    assert.match(h.results[1].text, /request 2 \(flows\/02-wrapped\.yaml\): PASS/);
  });

  it("the reset leaves a no-sign-in flow's app running, and stops it before a sign-in", async () => {
    const noSignIn = GOOD_FLOW.replace("---\n", "---\n# device-lane: no-sign-in\n");
    fakeSession({
      flows: { "01-out.yaml": noSignIn, "02-in.yaml": GOOD_FLOW },
      requests: ["flows/01-out.yaml", "flows/02-in.yaml"],
    });
    const session = h.onRun;
    const resets = [];
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && String(args[3]).endsWith(".reset.yaml")) {
        resets.push(readFileSync(args[3], "utf8"));
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: SECTIONS });
    // The try and the final pass, each: 01 (no sign-in), then 02.
    assert.equal(resets.length, 4);
    for (const [i, text] of resets.entries()) {
      assert.match(text, /- launchApp:\n {4}clearState: true/);
      assert.equal(/- stopApp/.test(text), i % 2 === 1, `reset ${i}`);
    }
  });

  it("a flow that runFlows a retired one is rejected, in the session and in the final pass", async () => {
    const retired = `# device-lane: skip\n${GOOD_FLOW}`;
    const parent = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- runFlow: 01-old.yaml");
    fakeSession({
      flows: { "01-old.yaml": retired, "02-parent.yaml": parent },
      requests: ["flows/02-parent.yaml"],
    });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.match(h.results[0].text, /REJECTED/);
    assert.match(
      h.results[0].text,
      /flows\/02-parent\.yaml: runFlow names flows\/01-old\.yaml, which is marked `# device-lane: skip`/,
    );
    assert.ok(!callsOf("maestro").some((c) => /0[12]-(old|parent)\.yaml$/.test(String(c.args[3]))));
    const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 02-parent.yaml");
    assert.equal(row.status, "ERROR");
    assert.match(row.failure, /rejected by the validator: .*01-old\.yaml, which is marked/);
    assert.equal(row.dispatched, undefined);
    assert.ok(!output.platforms.ios.flows.some((f) => f.name === "scenario: 01-old.yaml"));
  });

  it("marks the final-pass rows the supervisor ran as dispatched", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW, "02-bad.yaml": BAD_FLOW } });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const rows = output.platforms.ios.flows;
    assert.equal(rows.find((f) => f.name === "scenario: 01-nb.yaml").dispatched, true);
    assert.equal(rows.find((f) => f.name === "scenario: 02-bad.yaml").dispatched, undefined);
    // Every final-pass row, run or rejected, says it is one; a repo flow's doesn't.
    assert.equal(rows.find((f) => f.name === "scenario: 01-nb.yaml").scenario, true);
    assert.equal(rows.find((f) => f.name === "scenario: 02-bad.yaml").scenario, true);
    assert.ok(rows.filter((f) => !f.name.startsWith("scenario: ")).every((f) => !f.scenario));
  });

  describe("sequences", () => {
    const SKIP = "# device-lane: skip\n";
    let container;
    beforeEach(() => {
      container = path.join(h.tmp, "sim-container");
      mkdirSync(path.join(container, "Documents", "attachment-cache"), { recursive: true });
      writeFileSync(path.join(container, "Documents", "attachment-cache", "a.jpg"), "123");
    });

    /** fakeSession, plus a simulator that names the app's data container. */
    function withContainer() {
      const session = h.onRun;
      h.onRun = async (cmd, args, opts) => {
        if (path.basename(cmd) === "xcrun" && args[1] === "get_app_container") {
          h.events.push({ kind: "probe", what: "container", sessionEnded: h.sessionEnded });
          return { code: 0, stdout: `${container}\n`, timedOut: false };
        }
        return session(cmd, args, opts);
      };
    }

    const SEQ = [
      "name: cache carries",
      "steps:",
      "  - flow: flows/01-a.yaml",
      "  - probe: files",
      "    path: Documents/attachment-cache",
      "    expect:",
      "      countAtLeast: 1",
      "    label: the image is cached",
      "  - flow: flows/02-b.yaml",
      "",
    ].join("\n");

    function requestCalls(tag) {
      return callsOf("maestro").filter((c) => c.cwd?.includes(`${path.sep}${tag}${path.sep}`));
    }

    it("one reset and one sign-in, then the steps in order with no reset between, as one run", async () => {
      h.env.FACTORY_DEVICE_SCENARIO_RUNS = "3";
      fakeSession({
        flows: {
          "01-a.yaml": `${SKIP}${GOOD_FLOW}`,
          "02-b.yaml": `${SKIP}${GOOD_FLOW}`,
          "03-s.seq.yaml": SEQ,
        },
        requests: ["flows/03-s.seq.yaml"],
      });
      withContainer();
      await startAndSupervise({ scenarioSections: SECTIONS });
      const r = h.results[0];
      assert.match(r.text, /request 1 \(flows\/03-s\.seq\.yaml\): PASS/);
      assert.match(r.text, /1\. PASS flow flows\/01-a\.yaml/);
      assert.match(r.text, /2\. PASS the image is cached — count 1 ≥ 1/);
      assert.match(r.text, /\| Documents\/attachment-cache\/a\.jpg 3/);
      assert.match(r.text, /3\. PASS flow flows\/02-b\.yaml/);
      // One sequence is one run.
      assert.match(r.text, /runs left: 2/);
      const calls = requestCalls("req-1");
      const kinds = calls.map((c) => {
        const f = String(c.args[3]);
        if (f.endsWith(".reset.yaml")) return "reset";
        if (f.endsWith(`helpers${path.sep}sign-in.yaml`)) return "sign-in";
        return path.basename(f);
      });
      // Every Maestro call of the request: one reset, one sign-in, the steps.
      assert.deepEqual(kinds, ["reset", "sign-in", "01-a.yaml", "02-b.yaml"]);
      // The flow steps run from their own snapshots, after the one reset.
      const steps = callsOf("maestro").filter((c) => /req-1-step-\d/.test(String(c.args[3])));
      assert.deepEqual(
        steps.map((c) => path.basename(String(c.args[3]))),
        ["01-a.yaml", "02-b.yaml"],
      );
      const all = h.calls.filter(
        (c) =>
          (path.basename(c.cmd) === "maestro" && String(c.args[3]).includes("req-1")) ||
          (path.basename(c.cmd) === "xcrun" && c.args[1] === "get_app_container"),
      );
      const order = all.map((c) =>
        path.basename(c.cmd) === "xcrun" ? "probe" : path.basename(String(c.args[3])),
      );
      assert.deepEqual(order.slice(0, 5), [
        ".reset.yaml",
        "sign-in.yaml",
        "01-a.yaml",
        "probe",
        "02-b.yaml",
      ]);
      // One RUN_ID for every step: state (and names) carry across.
      const ids = steps.map((c) => c.args.find((a) => String(a).startsWith("RUN_ID=")));
      assert.equal(ids.length, 2);
      assert.match(String(ids[0]), /^RUN_ID=\d{10}$/);
      assert.equal(ids[1], ids[0]);
    });

    it("stops at the first failing step; the rest are NOT RUN", async () => {
      const failing = SEQ.replace("countAtLeast: 1", "countAtLeast: 5");
      fakeSession({
        flows: { "01-a.yaml": GOOD_FLOW, "02-b.yaml": GOOD_FLOW, "03-s.seq.yaml": failing },
        requests: ["flows/03-s.seq.yaml"],
      });
      withContainer();
      const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
      const r = h.results[0];
      assert.equal(r.exitCode, 1);
      assert.match(r.text, /: FAIL/);
      assert.match(r.text, /failure: step 2 \(the image is cached\): count 1 < 5/);
      assert.match(r.text, /3\. NOT RUN flow flows\/02-b\.yaml/);
      assert.ok(!callsOf("maestro").some((c) => /req-1-step-3/.test(String(c.args[3]))));
      const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 03-s.seq.yaml");
      assert.equal(row.status, "FAIL");
      assert.deepEqual(
        row.steps.map((x) => x.status),
        ["PASS", "FAIL", "NOT RUN"],
      );
    });

    it("a step whose checkpoint ends past the session's cap doesn't start: it stays NOT RUN", async () => {
      h.env.FACTORY_DEVICE_SCENARIO_MIN = "10";
      fakeSession({
        flows: { "01-a.yaml": GOOD_FLOW, "02-b.yaml": GOOD_FLOW, "03-s.seq.yaml": SEQ },
        requests: ["flows/03-s.seq.yaml"],
      });
      withContainer();
      // The checkpoint runSequence takes before its second step (the probe)
      // is slow: it ends past the session's 10-minute cap.
      let loopCheckpoints = 0;
      const pressure = h.deps.memoryPressure;
      h.deps.memoryPressure = async () => {
        const frames = String(new Error().stack).split("\n");
        const at = frames.findIndex((f) => /checkpoint/.test(f));
        if (at !== -1 && /\brunSequence\b/.test(frames[at + 1] ?? "") && !h.sessionEnded) {
          loopCheckpoints += 1;
          if (loopCheckpoints === 2) h.clock += 11 * 60_000;
        }
        return pressure();
      };
      await startAndSupervise({ scenarioSections: SECTIONS });
      assert.ok(loopCheckpoints >= 2, `${loopCheckpoints} checkpoints in the sequence's loop`);
      const r = h.results[0];
      assert.match(r.text, /: ERROR/);
      assert.match(r.text, /the session's time ran out before this run finished/);
      assert.match(r.text, /2\. NOT RUN the image is cached/);
      assert.match(r.text, /3\. NOT RUN flow flows\/02-b\.yaml/);
      assert.ok(!h.events.some((e) => e.kind === "probe" && !e.sessionEnded));
    });

    it("the final pass re-runs the sequence after the session, as one row with step lines", async () => {
      fakeSession({
        flows: {
          "01-a.yaml": `${SKIP}${GOOD_FLOW}`,
          "02-b.yaml": `${SKIP}${GOOD_FLOW}`,
          "03-s.seq.yaml": SEQ,
          "04-nb.yaml": GOOD_FLOW,
        },
      });
      withContainer();
      const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
      const ios = output.platforms.ios;
      assert.deepEqual(
        ios.flows.map((f) => f.name),
        ["ios-all.yaml", "scenario: 03-s.seq.yaml", "scenario: 04-nb.yaml"],
      );
      const row = ios.flows[1];
      assert.equal(row.status, "PASS");
      assert.equal(row.dispatched, true);
      // A final-pass row like any other: verify-report.mjs tells it by this.
      assert.equal(row.scenario, true);
      assert.equal(ios.flows[0].scenario, undefined);
      assert.deepEqual(
        row.steps.map((x) => [x.kind, x.label, x.status]),
        [
          ["flow", "flow flows/01-a.yaml", "PASS"],
          ["probe", "the image is cached", "PASS"],
          ["flow", "flow flows/02-b.yaml", "PASS"],
        ],
      );
      assert.equal(row.steps[1].detail, "count 1 ≥ 1");
      assert.match(row.steps[1].excerpt, /Documents\/attachment-cache\//);
      // The probe ran in the final pass only after the session had ended.
      const probes = h.events.filter((e) => e.kind === "probe");
      assert.ok(probes.length > 0 && probes.every((e) => e.sessionEnded));
      const shots = readJson(path.join(runDir, "evidence", "shots.json"));
      assert.deepEqual(
        shots.map((x) => x.file),
        [
          "device-ios/01-ios-all.png",
          "device-ios/02-scenario-03-s.seq.png",
          "device-ios/03-scenario-04-nb.png",
        ],
      );
    });

    it("a sequence whose lane sign-in fails names the step, runs none of its steps, and gives the run back", async () => {
      h.env.FACTORY_DEVICE_SCENARIO_RUNS = "2";
      fakeSession({
        flows: {
          "01-a.yaml": `${SKIP}${GOOD_FLOW}`,
          "02-b.yaml": `${SKIP}${GOOD_FLOW}`,
          "03-s.seq.yaml": SEQ,
        },
        requests: ["flows/03-s.seq.yaml", "flows/03-s.seq.yaml"],
      });
      withContainer();
      const session = h.onRun;
      let signIns = 0;
      h.onRun = async (cmd, args, opts) => {
        if (isSignIn(cmd, args)) {
          signIns += 1;
          if (signIns === 1) return failSignIn(args, "tap Log in");
        }
        return session(cmd, args, opts);
      };
      await startAndSupervise({ scenarioSections: SECTIONS });
      const r = h.results[0];
      assert.match(r.text, /request 1 \(flows\/03-s\.seq\.yaml\): ERROR/);
      assert.match(
        r.text,
        /failure: the lane's sign-in before this flow failed: stopped at "tap Log in"/,
      );
      assert.match(r.text, /1\. NOT RUN flow flows\/01-a\.yaml/);
      assert.ok(!callsOf("maestro").some((c) => /req-1-step-\d/.test(String(c.args[3]))));
      // The run is given back: the next request is the session's first that counts.
      assert.match(r.text, /runs left: 2/);
      assert.match(
        h.results[1].text,
        /request 2 \(flows\/03-s\.seq\.yaml\): PASS[\s\S]*runs left: 1/,
      );
    });

    it("the final pass signs a sequence in once more when its first sign-in fails, and its steps run", async () => {
      fakeSession({
        flows: {
          "01-a.yaml": `${SKIP}${GOOD_FLOW}`,
          "02-b.yaml": `${SKIP}${GOOD_FLOW}`,
          "03-s.seq.yaml": SEQ,
        },
      });
      withContainer();
      const session = h.onRun;
      const debugDirs = [];
      h.onRun = async (cmd, args, opts) => {
        if (isSignIn(cmd, args)) {
          debugDirs.push(args[args.indexOf("--debug-output") + 1]);
          if (debugDirs.length === 1) return failSignIn(args);
        }
        return session(cmd, args, opts);
      };
      const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
      assert.equal(debugDirs.length, 2);
      // The second sign-in writes its own output, not over the first's.
      assert.notEqual(debugDirs[0], debugDirs[1]);
      const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 03-s.seq.yaml");
      assert.equal(row.status, "PASS");
      assert.equal(row.failure, null);
      assert.deepEqual(
        row.steps.map((x) => x.status),
        ["PASS", "PASS", "PASS"],
      );
    });

    it("after a final-pass row's sign-in retry fails too, a sequence signs in once", async () => {
      fakeSession({
        flows: {
          "01-a.yaml": GOOD_FLOW,
          "02-b.yaml": `${SKIP}${GOOD_FLOW}`,
          "03-s.seq.yaml": SEQ,
        },
      });
      withContainer();
      const session = h.onRun;
      let signIns = 0;
      h.onRun = async (cmd, args, opts) => {
        if (isSignIn(cmd, args)) {
          signIns += 1;
          return failSignIn(args);
        }
        return session(cmd, args, opts);
      };
      const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
      // 01-a: its sign-in and the retry; the sequence: one sign-in.
      assert.equal(signIns, 3);
      const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 03-s.seq.yaml");
      assert.equal(row.status, "ERROR");
      assert.match(row.failure, /^the lane's sign-in before this flow failed/);
      assert.deepEqual(
        row.steps.map((x) => x.status),
        ["NOT RUN", "NOT RUN", "NOT RUN"],
      );
    });

    it("Android: backup-restore reinstalls the lane's own APK without launching it", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
      const seq = [
        "steps:",
        "  - flow: flows/01-a.yaml",
        "  - probe: backup-restore",
        "  - probe: files",
        "    path: files",
        "    expect:",
        "      absent: attachment-cache",
        "",
      ].join("\n");
      fakeSession({
        flows: { "01-a.yaml": `${SKIP}${GOOD_FLOW}`, "02-r.seq.yaml": seq },
        requests: ["flows/02-r.seq.yaml"],
      });
      const session = h.onRun;
      h.onRun = async (cmd, args, opts) => {
        const out = (stdout) => ({ code: 0, stdout, timedOut: false });
        if (path.basename(cmd) === "adb" && args.includes("bmgr")) {
          if (args.includes("list")) return out("  * com.example/.Transport\n");
          if (args.includes("transport")) return out(`Selected transport ${args.at(-1)}\n`);
          if (args.includes("enable")) return out("Backup Manager now enabled\n");
          if (args.includes("backupnow")) {
            return out(
              "Package eu.drafto.mobile with result: Success\nBackup finished with result: Success\n",
            );
          }
        }
        if (path.basename(cmd) === "adb" && args.includes("run-as")) {
          // find prints its start path first; ls only what's in it.
          const at = args.indexOf("find");
          return out(at === -1 ? "SQLite\n" : `${args[at + 1]}\n${args[at + 1]}/SQLite\n`);
        }
        return session(cmd, args, opts);
      };
      const { output } = await startAndSupervise({
        scenarioSections: [{ heading: "Android", text: "1. step" }],
      });
      assert.match(h.results[0].text, /request 1 \(flows\/02-r\.seq\.yaml\): PASS/);
      const adb = callsOf("adb").map((c) => c.args.slice(2).join(" "));
      const installs = adb.filter((a) => a.startsWith("install -r"));
      const apk = androidApkPath(deviceRootFor(h.knobs, "android"));
      // The lane's install, then one reinstall per run of the sequence.
      assert.deepEqual(installs, [`install -r ${apk}`, `install -r ${apk}`, `install -r ${apk}`]);
      assert.ok(adb.includes("shell bmgr transport com.example/.Transport"));
      assert.ok(!adb.some((a) => /am start|monkey/.test(a)));
      const row = output.platforms.android.flows.find((f) => f.name === "scenario: 02-r.seq.yaml");
      assert.deepEqual(
        row.steps.map((x) => x.status),
        ["PASS", "PASS", "PASS"],
      );
    });

    it("a rejected sequence runs nothing and uses no run", async () => {
      h.env.FACTORY_DEVICE_SCENARIO_RUNS = "2";
      const bad = "steps:\n  - flow: flows/09-missing.yaml\n  - probe: shell\n    text: ls\n";
      fakeSession({
        flows: { "01-a.yaml": GOOD_FLOW, "03-s.seq.yaml": bad },
        requests: ["flows/03-s.seq.yaml"],
      });
      const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
      assert.match(h.results[0].text, /REJECTED/);
      assert.match(h.results[0].text, /flows\/09-missing\.yaml doesn't exist/);
      assert.match(h.results[0].text, /runs left: 2/);
      assert.ok(!callsOf("maestro").some((c) => c.cwd?.includes(`${path.sep}req-1${path.sep}`)));
      const row = output.platforms.ios.flows.find((f) => f.name === "scenario: 03-s.seq.yaml");
      assert.equal(row.status, "ERROR");
      assert.match(row.failure, /rejected by the validator/);
      // The final pass's row, never run: the session's, not dispatched.
      assert.equal(row.scenario, true);
      assert.equal(row.dispatched, undefined);
    });

    it("a sequence's flow step may not restart the app, even in a flow it runFlows", async () => {
      // examples/ flows start with `- launchApp`, which stops the app first:
      // inside a sequence that would hide a broken "same app run" re-flag.
      h.env.FACTORY_DEVICE_SCENARIO_RUNS = "3";
      const restart = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- launchApp");
      const viaRef = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- runFlow: 04-restart.yaml");
      const keepUp = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- launchApp:\n    stopApp: false\n- runFlow: ../helpers/sign-in-keep.yaml",
      );
      const seq = (step) => `steps:\n  - flow: flows/01-a.yaml\n  - flow: flows/${step}\n`;
      fakeSession({
        flows: {
          "01-a.yaml": GOOD_FLOW,
          "02-restart.yaml": restart,
          "03-via.yaml": viaRef,
          "04-restart.yaml": restart,
          "05-up.yaml": keepUp,
          "06-a.seq.yaml": seq("02-restart.yaml"),
          "07-b.seq.yaml": seq("03-via.yaml"),
          "08-c.seq.yaml": `# device-lane: restarts-app\n${seq("02-restart.yaml")}`,
          "09-d.seq.yaml": seq("05-up.yaml"),
        },
        requests: [
          "flows/06-a.seq.yaml",
          "flows/07-b.seq.yaml",
          "flows/08-c.seq.yaml",
          "flows/09-d.seq.yaml",
          "flows/02-restart.yaml",
        ],
      });
      await startAndSupervise({ scenarioSections: SECTIONS });
      assert.match(h.results[0].text, /REJECTED/);
      assert.match(h.results[0].text, /02-restart\.yaml.*restarts or clears the app/);
      assert.match(h.results[1].text, /REJECTED/);
      assert.match(h.results[1].text, /04-restart\.yaml.*restarts or clears the app/);
      // Rejected sequences use no run; the marked one and the keep-up one run.
      assert.match(h.results[2].text, /request 3 \(flows\/08-c\.seq\.yaml\): PASS/);
      assert.match(h.results[3].text, /request 4 \(flows\/09-d\.seq\.yaml\): PASS/);
      // The same flow on its own is a plain flow, and may restart the app.
      assert.match(h.results[4].text, /request 5 \(flows\/02-restart\.yaml\): PASS/);
    });

    /** Every Maestro command in a helper's command list, nested ones included. */
    function commandsOf(yamlText) {
      const docs = parseAllDocuments(yamlText);
      assert.equal(docs.length, 2);
      for (const d of docs) assert.deepEqual(d.errors, []);
      const out = [];
      const walk = (list) => {
        for (const c of list) {
          if (typeof c === "string") {
            out.push({ name: c, arg: null });
            continue;
          }
          for (const [name, arg] of Object.entries(c)) {
            out.push({ name, arg });
            if (arg && typeof arg === "object" && Array.isArray(arg.commands)) walk(arg.commands);
          }
        }
      };
      walk(docs[1].toJS());
      return out;
    }

    it("writes the keep-state sign-in, which a flow may runFlow, gated on Log In", async () => {
      const keep = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- runFlow: ../helpers/sign-in-keep.yaml",
      );
      const steps = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- runFlow: ../helpers/sign-in-keep-steps.yaml",
      );
      fakeSession({
        flows: { "01-keep.yaml": keep, "02-steps.yaml": steps },
        requests: ["flows/01-keep.yaml", "flows/02-steps.yaml"],
      });
      const { runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
      assert.match(h.results[0].text, /PASS/);
      assert.match(h.results[1].text, /REJECTED/);
      const helpers = path.join(runDir, "scenario-ios", "helpers");
      const wrapper = readFileSync(path.join(helpers, "sign-in-keep.yaml"), "utf8");
      assert.match(wrapper, /- launchApp:\n {4}stopApp: false/);
      assert.match(wrapper, /when:\n {6}visible: "Log In"\n {4}file: sign-in-keep-steps\.yaml/);
      assert.match(wrapper, /SIGN_IN_EMAIL: \$\{E2E_TEST_EMAIL\}/);
      const stepsText = readFileSync(path.join(helpers, "sign-in-keep-steps.yaml"), "utf8");
      assert.equal(stepsText, dr.signInKeepStepsYaml());
      assert.match(h.session.input, /"signInKeep": "\.\.\/helpers\/sign-in-keep\.yaml"/);
    });

    it("the keep-state sign-in never clears, stops or restarts the app, at any depth", () => {
      // Issue #867's "in the same app run": a restart (even the iOS
      // save-password one sign-in-clean.yaml does) would set the flag anyway.
      for (const text of [dr.signInKeepYaml(), dr.signInKeepStepsYaml()]) {
        const cmds = commandsOf(text);
        for (const c of cmds) {
          assert.ok(
            !["clearState", "clearKeychain", "stopApp", "killApp"].includes(c.name),
            c.name,
          );
          if (c.name === "launchApp") assert.deepEqual(c.arg, { stopApp: false });
          if (c.arg && typeof c.arg === "object") {
            assert.ok(
              !Object.hasOwn(c.arg, "clearState") && !Object.hasOwn(c.arg, "clearKeychain"),
            );
          }
        }
      }
      assert.ok(!/^\s*- (stopApp|launchApp)\s*$/m.test(dr.signInKeepStepsYaml()));
    });

    it("the keep-state sign-in erases a form the flow prepared, hides the password, and erases it on failure", () => {
      const cmds = commandsOf(dr.signInKeepStepsYaml());
      const seq = cmds.map((c) =>
        c.name === "tapOn" && c.arg?.id
          ? `tapOn#${c.arg.id}`
          : c.name === "inputText"
            ? `inputText ${c.arg}`
            : c.name,
      );
      const at = (x, from = 0) => seq.indexOf(x, from);
      // The toggle is put back to hidden before anything is typed.
      assert.ok(at("tapOn#password-input-toggle") !== -1);
      assert.ok(at("tapOn#password-input-toggle") < at("inputText ${SIGN_IN_EMAIL}"));
      const toggleWhen = cmds.find(
        (c) => c.name === "runFlow" && c.arg?.when?.visible === "Hide password",
      );
      assert.ok(toggleWhen, "the toggle is tapped only while the password is shown");
      // Each field is emptied right before it is typed: a tap leaves the
      // cursor mid-text, so each round erases, moves to the end on Android
      // and erases again.
      const round = (id) => [`tapOn#${id}`, "eraseText", "runFlow", "pressKey", "eraseText"];
      const email = at("tapOn#email-input");
      assert.deepEqual(seq.slice(email, email + 11), [
        ...round("email-input"),
        ...round("email-input"),
        "inputText ${SIGN_IN_EMAIL}",
      ]);
      const pw = at("tapOn#password-input");
      assert.deepEqual(seq.slice(pw, pw + 12), [
        ...round("password-input"),
        ...round("password-input"),
        "assertNotVisible",
        "inputText ${SIGN_IN_PASSWORD}",
      ]);
      // The password is typed only into a field that shows no dots: never
      // beside text a flow left there.
      const empty =
        cmds[cmds.findIndex((c) => c.name === "inputText" && /PASSWORD/.test(c.arg)) - 1];
      assert.deepEqual(empty.arg, { id: "password-input", text: ".*\u2022.*" });
      const dpad = cmds.find((c) => c.name === "runFlow" && c.arg?.when?.platform === "Android");
      assert.deepEqual(dpad.arg.commands, [{ pressKey: "Remote Dpad Down" }, { eraseText: 100 }]);
      // Each attempt is optional, so the cleanup after it runs whatever
      // command of it failed.
      const retry = parseAllDocuments(dr.signInKeepStepsYaml())[1].toJS()[0].retry.commands;
      assert.equal(retry.length, 2);
      assert.equal(retry[0].runFlow.optional, true);
      // Not on Notebooks after the sign-in: the password is hidden and erased, then it fails.
      const cleanup = retry[1];
      assert.equal(cleanup.runFlow.when.notVisible, "Notebooks");
      const inner = cleanup.runFlow.commands;
      assert.deepEqual(inner.at(-1), { assertVisible: "Notebooks" });
      const erase = inner[0].runFlow.commands;
      assert.equal(inner[0].runFlow.when.visible.id, "password-input");
      assert.equal(erase[0].runFlow.when.visible, "Hide password");
      assert.deepEqual(
        erase.slice(1).map((c) => Object.keys(c)[0]),
        ["tapOn", "eraseText", "runFlow", "tapOn", "eraseText", "runFlow"],
      );
      // iOS's save-password sheet: background and back, never a restart.
      const sheet = cmds.find((c) => c.name === "runFlow" && c.arg?.when?.platform === "iOS");
      assert.deepEqual(sheet.arg.commands, [
        { pressKey: "Home" },
        { launchApp: { stopApp: false } },
      ]);
      assert.equal(sheet.arg.when.notVisible, "Notebooks");
    });

    it("sign-in-keep.yaml runs its steps optional, then erases the password if Log In is still up", () => {
      const body = parseAllDocuments(dr.signInKeepYaml())[1].toJS();
      const steps = body.find((c) => c.runFlow?.file === "sign-in-keep-steps.yaml");
      assert.equal(steps.runFlow.optional, true);
      assert.equal(steps.runFlow.when.visible, "Log In");
      const last = body.at(-1).runFlow;
      assert.equal(last.when.visible.id, "password-input");
      assert.equal(last.commands[0].runFlow.when.visible, "Hide password");
      assert.deepEqual(last.commands.at(-1), { assertVisible: "Notebooks" });
      assert.ok(last.commands.some((c) => c.eraseText === 100));
    });

    it("the session's sign-in wrapper erases the password when the sign-in fails", () => {
      const text = dr.signInWrapperYaml();
      const docs = parseAllDocuments(text);
      const body = docs[1].toJS();
      assert.equal(body[0].runFlow.file, "sign-in-clean.yaml");
      assert.equal(body[0].runFlow.optional, true);
      assert.ok(body[0].runFlow.env.SIGN_IN_PASSWORD);
      assert.equal(body[1].runFlow.when.notVisible, "Notebooks");
      assert.deepEqual(body[1].runFlow.commands.at(-1), { assertVisible: "Notebooks" });
    });

    it("iOS: a PR head without sign-in-clean.yaml still gets sign-in.yaml; the raw steps aren't a runFlow target", async () => {
      rmSync(
        path.join(
          deviceRootFor(h.knobs, "ios"),
          "apps",
          "mobile",
          "e2e",
          "helpers",
          "sign-in-clean.yaml",
        ),
      );
      const plain = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- runFlow: ../helpers/sign-in.yaml");
      const keep = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- runFlow: ../helpers/sign-in-keep.yaml",
      );
      const raw = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- runFlow: ../helpers/sign-in-clean-steps.yaml",
      );
      fakeSession({
        flows: {
          "01-plain.yaml": `# device-lane: no-sign-in\n${plain}`,
          "02-keep.yaml": `# device-lane: no-sign-in\n${keep}`,
          "03-raw.yaml": `# device-lane: no-sign-in\n${raw}`,
        },
        requests: ["flows/01-plain.yaml", "flows/02-keep.yaml", "flows/03-raw.yaml"],
      });
      const { runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
      assert.match(h.results[0].text, /PASS/);
      assert.match(h.results[1].text, /PASS/);
      assert.match(h.results[2].text, /REJECTED/);
      assert.match(
        h.results[2].text,
        /sign-in-clean-steps\.yaml.*isn't one of the files runFlow may use/,
      );
      const helpers = path.join(runDir, "scenario-ios", "helpers");
      assert.ok(existsSync(path.join(helpers, "sign-in.yaml")));
      assert.ok(existsSync(path.join(helpers, "sign-in-clean-steps.yaml")));
      assert.ok(existsSync(path.join(helpers, "sign-in-keep.yaml")));
    });

    it("Android: a PR head without sign-in-clean.yaml: sign-in.yaml isn't a runFlow target, sign-in-keep still is", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
      rmSync(
        path.join(
          deviceRootFor(h.knobs, "android"),
          "apps",
          "mobile",
          "e2e",
          "helpers",
          "sign-in-clean.yaml",
        ),
      );
      const plain = GOOD_FLOW.replace('- tapOn: "Notebooks"', "- runFlow: ../helpers/sign-in.yaml");
      const keep = GOOD_FLOW.replace(
        '- tapOn: "Notebooks"',
        "- runFlow: ../helpers/sign-in-keep.yaml",
      );
      fakeSession({
        flows: {
          "01-plain.yaml": `# device-lane: no-sign-in\n${plain}`,
          "02-keep.yaml": `# device-lane: no-sign-in\n${keep}`,
        },
        requests: ["flows/01-plain.yaml", "flows/02-keep.yaml"],
      });
      const { runDir } = await startAndSupervise({
        scenarioSections: [{ heading: "Android", text: "1. step" }],
      });
      assert.match(h.results[0].text, /REJECTED/);
      assert.match(h.results[0].text, /sign-in\.yaml.*isn't one of the files runFlow may use/);
      assert.match(h.results[1].text, /PASS/);
      const helpers = path.join(runDir, "scenario-android", "helpers");
      assert.ok(!existsSync(path.join(helpers, "sign-in.yaml")));
      // Android never gets the supervisor's iOS steps.
      assert.ok(!existsSync(path.join(helpers, "sign-in-clean-steps.yaml")));
      assert.ok(existsSync(path.join(helpers, "sign-in-keep.yaml")));
      assert.match(h.session.input, /"signIn": null/);
    });

    it("Android: a backup-restore that can't reinstall the app stops the runs; the final pass reinstalls first", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
      h.env.FACTORY_DEVICE_SCENARIO_RUNS = "4";
      const seq = ["steps:", "  - flow: flows/01-a.yaml", "  - probe: backup-restore", ""].join(
        "\n",
      );
      fakeSession({
        flows: {
          "01-a.yaml": `# device-lane: skip\n${GOOD_FLOW}`,
          "02-r.seq.yaml": seq,
          "03-nb.yaml": GOOD_FLOW,
        },
        requests: ["flows/02-r.seq.yaml", "flows/03-nb.yaml"],
      });
      const session = h.onRun;
      let installs = 0;
      let installsBeforeEnd = 0;
      h.onRun = async (cmd, args, opts) => {
        const out = (stdout) => ({ code: 0, stdout, timedOut: false });
        if (path.basename(cmd) === "adb" && args.includes("bmgr")) {
          if (args.includes("list")) return out("  * com.example/.Transport\n");
          if (args.includes("transport")) return out(`Selected transport ${args.at(-1)}\n`);
          if (args.includes("enable")) return out("Backup Manager now enabled\n");
          if (args.includes("backupnow")) {
            return out(
              "Package eu.drafto.mobile with result: Success\nBackup finished with result: Success\n",
            );
          }
        }
        if (path.basename(cmd) === "adb" && args[2] === "install") {
          installs += 1;
          // The lane's own install works; every reinstall in the session fails.
          if (installs > 1 && !h.sessionEnded) {
            installsBeforeEnd += 1;
            return {
              code: 1,
              stdout: "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n",
              timedOut: false,
            };
          }
        }
        return session(cmd, args, opts);
      };
      const { output } = await startAndSupervise({
        scenarioSections: [{ heading: "Android", text: "1. step" }],
      });
      assert.match(h.results[0].text, /request 1 \(flows\/02-r\.seq\.yaml\): ERROR/);
      assert.match(h.results[0].text, /the app is no longer installed/);
      // The next request isn't run: it would fail at the lane's reset.
      assert.match(h.results[1].text, /REFUSED/);
      assert.match(h.results[1].text, /no longer installed/);
      assert.ok(!callsOf("maestro").some((c) => c.cwd?.includes(`${path.sep}req-2${path.sep}`)));
      // The probe's install and its recovery, both failed.
      assert.equal(installsBeforeEnd, 2);
      // The final pass installed the app again before its first row, and ran.
      const rows = output.platforms.android.flows.filter((f) => f.name.startsWith("scenario: "));
      assert.deepEqual(
        rows.map((r) => [r.name, r.status]),
        [
          ["scenario: 02-r.seq.yaml", "PASS"],
          ["scenario: 03-nb.yaml", "PASS"],
        ],
      );
    });

    it("Android: when the final pass can't reinstall the app either, its rows say so and run nothing", async () => {
      h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
      const seq = ["steps:", "  - flow: flows/01-a.yaml", "  - probe: backup-restore", ""].join(
        "\n",
      );
      fakeSession({
        flows: {
          "01-a.yaml": `# device-lane: skip\n${GOOD_FLOW}`,
          "02-r.seq.yaml": seq,
          "03-nb.yaml": GOOD_FLOW,
        },
        requests: ["flows/02-r.seq.yaml"],
      });
      const session = h.onRun;
      let installs = 0;
      h.onRun = async (cmd, args, opts) => {
        const out = (stdout) => ({ code: 0, stdout, timedOut: false });
        if (path.basename(cmd) === "adb" && args.includes("bmgr")) {
          if (args.includes("list")) return out("  * com.example/.Transport\n");
          if (args.includes("transport")) return out(`Selected transport ${args.at(-1)}\n`);
          if (args.includes("enable")) return out("Backup Manager now enabled\n");
          if (args.includes("backupnow")) {
            return out(
              "Package eu.drafto.mobile with result: Success\nBackup finished with result: Success\n",
            );
          }
        }
        if (path.basename(cmd) === "adb" && args[2] === "install") {
          installs += 1;
          if (installs > 1) return { code: 1, stdout: "Failure\n", timedOut: false };
        }
        return session(cmd, args, opts);
      };
      const { output } = await startAndSupervise({
        scenarioSections: [{ heading: "Android", text: "1. step" }],
      });
      const rows = output.platforms.android.flows.filter((f) => f.name.startsWith("scenario: "));
      assert.deepEqual(
        rows.map((r) => r.status),
        ["ERROR", "ERROR"],
      );
      for (const r of rows) {
        assert.match(r.failure, /^not run: the app is no longer installed/);
        assert.equal(r.scenario, true);
        assert.equal(r.dispatched, undefined);
      }
      // Probe install + recovery, then the final pass's two tries.
      assert.equal(installs, 1 + 2 + 2);
      assert.ok(!callsOf("maestro").some((c) => /final/.test(String(c.args[3]))));
    });
  });

  it("Android: the final pass uses both reinstall attempts before its only row is marked not run", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    const seq = ["steps:", "  - flow: flows/01-a.yaml", "  - probe: backup-restore", ""].join("\n");
    fakeSession({
      flows: { "01-a.yaml": `# device-lane: skip\n${GOOD_FLOW}`, "02-r.seq.yaml": seq },
      requests: ["flows/02-r.seq.yaml"],
    });
    const session = h.onRun;
    let installs = 0;
    h.onRun = async (cmd, args, opts) => {
      const out = (stdout) => ({ code: 0, stdout, timedOut: false });
      if (path.basename(cmd) === "adb" && args.includes("bmgr")) {
        if (args.includes("list")) return out("  * com.example/.Transport\n");
        if (args.includes("transport")) return out(`Selected transport ${args.at(-1)}\n`);
        if (args.includes("enable")) return out("Backup Manager now enabled\n");
        if (args.includes("backupnow")) {
          return out(
            "Package eu.drafto.mobile with result: Success\nBackup finished with result: Success\n",
          );
        }
      }
      if (path.basename(cmd) === "adb" && args[2] === "install") {
        installs += 1;
        // The lane's own install works; the probe's install and recovery
        // fail, and so does the final pass's first try. Its second works.
        if (installs >= 2 && installs <= 4) {
          return { code: 1, stdout: "Failure\n", timedOut: false };
        }
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({
      scenarioSections: [{ heading: "Android", text: "1. step" }],
    });
    const rows = output.platforms.android.flows.filter((f) => f.name.startsWith("scenario: "));
    assert.deepEqual(
      rows.map((r) => [r.name, r.status]),
      [["scenario: 02-r.seq.yaml", "PASS"]],
    );
    // Lane, probe + recovery, the final pass's two tries, the row's own probe.
    assert.equal(installs, 1 + 2 + 2 + 1);
  });

  it("the last allowed run starts the grace, even with no further request", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_RUNS = "1";
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"], hang: true });
    h.deps.sleep = async () => {
      h.clock += 30_000;
      await macrotask();
    };
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") h.release?.();
      return kill(pid, signal);
    };
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(h.results.length, 1);
    assert.match(h.results[0].text, /PASS[\s\S]*runs left: 0/);
    const sup = readFileSync(path.join(runDir, "supervisor.log"), "utf8");
    assert.match(sup, /stopping the session \(run cap\)/);
    assert.doesNotMatch(sup, /stopping the session \(time cap\)/);
    assert.equal(output.platforms.ios.scenarioState, "timeout");
  });

  it("the session's setup comes out of its time cap", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_MIN = "10";
    fakeSession({ hang: true });
    const session = h.onRun;
    let sessionAt = null;
    h.onRun = async (cmd, args, opts) => {
      if (isSession(args)) sessionAt = h.clock;
      return session(cmd, args, opts);
    };
    // Five minutes go by between the cap's calculation and the session's start.
    h.deps.randomUUID = () => {
      h.clock += 5 * 60_000;
      return UUID;
    };
    h.deps.sleep = async () => {
      h.clock += 60_000;
      await macrotask();
    };
    let killedAt = null;
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") {
        killedAt ??= h.clock;
        h.release?.();
      }
      return kill(pid, signal);
    };
    await startAndSupervise({ scenarioSections: SECTIONS });
    assert.ok(killedAt != null);
    assert.ok(
      killedAt - sessionAt <= 5 * 60_000,
      `killed ${(killedAt - sessionAt) / 60_000} min in`,
    );
  });

  it("no run is admitted past the session's cap, and a run is cut off at it", async () => {
    h.env.FACTORY_DEVICE_SCENARIO_MIN = "10";
    h.env.FACTORY_DEVICE_FLOW_TIMEOUT_MIN = "20";
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    const timeouts = [];
    h.onRun = async (cmd, args, opts) => {
      const inSnapshot = opts.cwd?.includes(`${path.sep}snapshots${path.sep}`);
      if (path.basename(cmd) === "maestro" && inSnapshot && !h.sessionEnded) {
        timeouts.push(opts.timeoutMs);
        // The first run takes the session past its 10-minute cap: its flow
        // is the call that the cap's timeout cuts off.
        h.clock += 4 * 60_000;
        if (String(args[3]).endsWith(`${path.sep}01-nb.yaml`)) {
          return { code: 1, timedOut: true, stdout: "" };
        }
      }
      return session(cmd, args, opts);
    };
    // A second request, queued beside the first.
    let second = null;
    const sessionWithSecond = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (isSession(args)) {
        writeFileSync(path.join(opts.cwd, "requests", "2.json"), '{"flow":"flows/01-nb.yaml"}');
        second = path.join(opts.cwd, "requests", "2.result.json");
      }
      return sessionWithSecond(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: SECTIONS });
    assert.ok(second);
    assert.match(h.results[0].text, /request 1 \(flows\/01-nb\.yaml\)/);
    // Three steps of 4 minutes: the reset at 10, the sign-in at 6, the flow at 2.
    assert.deepEqual(
      timeouts,
      [10, 6, 2].map((m) => m * 60_000),
    );
    assert.match(h.results[0].text, /the session's time ran out before this run finished/);
    const r2 = JSON.parse(readFileSync(second, "utf8"));
    assert.equal(r2.status, "REFUSED");
    assert.match(r2.errors[0], /time is up/);
  });

  it("a session's failed sign-in says when the app is in Polish", async () => {
    h.appInPolish = true;
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const inner = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      const r = await inner(cmd, args, opts);
      return path.basename(cmd) === "maestro" && args[3].endsWith(`helpers${path.sep}sign-in.yaml`)
        ? { code: 1, stdout: "", timedOut: false }
        : r;
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const line = `${SIGN_IN_FAILED}: the app is in Polish, not English`;
    assert.ok(h.results[0].text.includes(`failure: ${line}`), h.results[0].text);
    const row = output.platforms.ios.flows.find((f) => f.name.startsWith("scenario:"));
    assert.equal(row.status, "ERROR");
    assert.equal(row.failure, line);
  });

  it("a session's failed sign-in keeps its failure line when the check can't be written", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const inner = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      const r = await inner(cmd, args, opts);
      if (path.basename(cmd) !== "maestro") return r;
      if (!args[3].endsWith(`helpers${path.sep}sign-in.yaml`)) return r;
      // A directory in the check file's place: the write throws EISDIR.
      // The final pass's second sign-in finds it there already.
      mkdirSync(path.join(path.dirname(args[3]), "..", LANGUAGE_CHECK_FILE), { recursive: true });
      return { code: 1, stdout: "", timedOut: false };
    };
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    const row = output.platforms.ios.flows.find((f) => f.name.startsWith("scenario:"));
    assert.equal(row.failure, SIGN_IN_FAILED);
    assert.match(
      readFileSync(path.join(runDir, "supervisor.log"), "utf8"),
      /language check skipped: its flow couldn't be written \(EISDIR\)/,
    );
  });

  it("a session's sign-in that timed out runs no language check", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const inner = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      const r = await inner(cmd, args, opts);
      return path.basename(cmd) === "maestro" && args[3].endsWith(`helpers${path.sep}sign-in.yaml`)
        ? { code: 1, stdout: "", timedOut: true }
        : r;
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const row = output.platforms.ios.flows.find((f) => f.name.startsWith("scenario:"));
    assert.equal(row.failure, SIGN_IN_FAILED);
    assert.ok(!callsOf("maestro").some((c) => c.args[3].endsWith("device-lane-language.yaml")));
  });

  it("an adb-drop retry repeats the reset and the sign-in before the flow", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, requests: ["flows/01-nb.yaml"] });
    const session = h.onRun;
    const steps = [];
    let dropped = false;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && !h.sessionEnded) {
        const flow = path.basename(String(args[3]));
        if (/^(\.reset|sign-in|01-nb)\.yaml$/.test(flow)) steps.push(flow);
        if (flow === "01-nb.yaml" && !dropped) {
          dropped = true;
          writeFileSync(opts.stdoutFile, "device offline\n");
          return { code: 1, timedOut: false, stdout: "" };
        }
      }
      return session(cmd, args, opts);
    };
    await startAndSupervise({ scenarioSections: [{ heading: "Android", text: "1. step" }] });
    assert.deepEqual(steps, [
      ".reset.yaml",
      "sign-in.yaml",
      "01-nb.yaml",
      ".reset.yaml",
      "sign-in.yaml",
      "01-nb.yaml",
    ]);
    assert.match(h.results[0].text, /request 1 \(flows\/01-nb\.yaml\): PASS/);
  });

  it("a session that run-claude cut off (exit 124) is a timeout", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW }, exit: 124 });
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    assert.equal(output.platforms.ios.scenarioState, "timeout");
    assert.ok(output.platforms.ios.flows.some((f) => f.name === "scenario: 01-nb.yaml"));
  });

  it("a supervisor error while serving still checks and stops the session's group", async () => {
    fakeSession({ hang: true });
    const session = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (isSession(args)) {
        // A request whose answer can't be written: a directory is in the way.
        writeFileSync(path.join(opts.cwd, "flows", "01-nb.yaml"), GOOD_FLOW);
        writeFileSync(path.join(opts.cwd, "requests", "1.json"), '{"flow":"flows/01-nb.yaml"}');
        mkdirSync(path.join(opts.cwd, "requests", "1.result.json", "x"), { recursive: true });
      }
      return session(cmd, args, opts);
    };
    // The group never dies: the supervisor must keep at it, then give up.
    h.aliveGroups.add(SESSION_PID);
    const kill = h.deps.kill;
    h.deps.kill = (pid, signal) => {
      if (pid === -SESSION_PID && signal === "SIGTERM") h.release?.();
      return kill(pid, signal);
    };
    const { output, runDir } = await startAndSupervise({ scenarioSections: SECTIONS });
    const terms = h.kills.filter((k) => k.pid === -SESSION_PID && k.signal === "SIGTERM");
    assert.ok(terms.length >= 2, `${terms.length} SIGTERMs`);
    assert.equal(output.platforms.ios.scenarioState, "error");
    assert.deepEqual(
      output.platforms.ios.flows.map((f) => f.name),
      ["ios-all.yaml"],
    );
    assert.match(readFileSync(path.join(runDir, "supervisor.log"), "utf8"), /scenario: ios: /);
  });

  it("a final pass that throws after a row leaves a verdict that matches its rows", async () => {
    fakeSession({ flows: { "01-nb.yaml": GOOD_FLOW, "02-nb.yaml": GOOD_FLOW } });
    const session = h.onRun;
    h.onRun = async (cmd, args, opts) => {
      if (path.basename(cmd) === "maestro" && h.sessionEnded) {
        const flow = String(args[3]);
        if (flow.endsWith(`${path.sep}01-nb.yaml`)) return { code: 1, timedOut: false, stdout: "" };
        if (flow.endsWith(`${path.sep}02-nb.yaml`)) throw new Error("disk went away");
      }
      return session(cmd, args, opts);
    };
    const { output } = await startAndSupervise({ scenarioSections: SECTIONS });
    const ios = output.platforms.ios;
    assert.equal(ios.scenarioState, "error");
    assert.deepEqual(
      ios.flows.map((f) => [f.name, f.status]),
      [
        ["ios-all.yaml", "PASS"],
        ["scenario: 01-nb.yaml", "ERROR"],
      ],
    );
    assert.equal(ios.verdict, "ERROR");
  });

  it("reads a whole scenario file whose JSON escapes run past 256 KB, and caps the sections", async () => {
    const lane = await import("../lib/device-lane.mjs");
    const file = path.join(tmp, "big.json");
    const sections = Array.from({ length: 25 }, (_, i) => ({
      heading: i % 2 ? "iOS" : "Android",
      text: "\\".repeat(9000),
    }));
    writeFileSync(file, JSON.stringify(sections));
    assert.ok(nodeFs.statSync(file).size > 256 * 1024);
    const read = lane.readScenarioSections(nodeFs, file);
    assert.equal(read.length, 20);
    assert.ok(read.every((s) => s.text.length === 8000));
    // A file too large to be one the lane wrote is refused whole.
    writeFileSync(
      file,
      `[${'{"heading":"iOS","text":"x"},'.repeat(200_000)}{"heading":"iOS","text":"x"}]`,
    );
    assert.deepEqual(lane.readScenarioSections(nodeFs, file), []);
  });

  it("device-run refuses a path outside flows/ and waits on --wait", async () => {
    const dir = path.join(tmp, "sd");
    mkdirSync(path.join(dir, "requests"), { recursive: true });
    mkdirSync(path.join(dir, "flows"), { recursive: true });
    const opts = { fs: nodeFs, sleep: macrotask, nowMs: () => Date.now(), pollMs: 0 };
    for (const arg of ["../meta.json", "flows/x.yaml", "examples/02-create-notebook.yaml"]) {
      const r = await dr.deviceRunMain(["--dir", dir, "--timeout-sec", "5", "--", arg], opts);
      assert.equal(r.exitCode, 2, arg);
    }
    const missing = await dr.deviceRunMain(
      ["--dir", dir, "--timeout-sec", "5", "--", "flows/01-a.yaml"],
      opts,
    );
    assert.match(missing.text, /doesn't exist/);
    writeFileSync(path.join(dir, "requests", "4.json"), '{"flow":"flows/01-a.yaml"}');
    writeFileSync(
      path.join(dir, "requests", "4.result.json"),
      JSON.stringify({ flow: "flows/01-a.yaml", status: "FAIL", failure: "x", runsLeft: 2 }),
    );
    const waited = await dr.deviceRunMain(
      ["--dir", dir, "--timeout-sec", "5", "--", "--wait", "4"],
      opts,
    );
    assert.equal(waited.exitCode, 1);
    assert.match(waited.text, /request 4 \(flows\/01-a\.yaml\): FAIL\nfailure: x\nruns left: 2/);
  });
});

describe("device language", () => {
  const is = (c, base, word) => path.basename(c.cmd) === base && c.args.includes(word);
  const dataPath = () => path.join(tmp, "sims", h.udid, "data");
  const listing = () => ({
    code: 0,
    stdout: JSON.stringify({
      devices: { ios27: [{ udid: h.udid, state: "Shutdown", dataPath: dataPath() }] },
    }),
    timedOut: false,
  });
  const failed = { code: 1, stdout: "", timedOut: false };
  const said = (stdout) => ({ code: 0, stdout, timedOut: false });

  /** Every command as usual, with simctl giving a data path and <extra> on top. */
  function withSim(extra = () => null) {
    h.onRun = (cmd, args, opts) => {
      const r = extra(path.basename(cmd), args, opts);
      if (r) return r;
      return path.basename(cmd) === "xcrun" && args.includes("list") ? listing() : null;
    };
  }

  it("iOS: English is written between the erase and the boot, whatever the host's language", async () => {
    withSim();
    await startAndSupervise({ platforms: "ios" });
    const file = path.join(dataPath(), "Library/Preferences/.GlobalPreferences.plist");
    assert.deepEqual(
      callsOf("plutil").map((c) => c.args),
      [
        ["-replace", "AppleLanguages", "-json", '["en-US"]', file],
        ["-replace", "AppleLocale", "-string", "en_US", file],
      ],
    );
    const at = (base, word) => h.calls.findIndex((c) => is(c, base, word));
    const order = [
      at("xcrun", "erase"),
      at("plutil", "AppleLanguages"),
      at("plutil", "AppleLocale"),
      at("xcrun", "boot"),
      at("xcrun", "install"),
    ];
    assert.ok(!order.includes(-1), String(order));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
  });

  it("writes nothing without a data path that is the simulator's own", async () => {
    const exec = async () => assert.fail("nothing may run");
    for (const bad of [undefined, null, "", "relative/U/data", "/x/other/data", "/x/U"]) {
      assert.equal(
        await setSimLanguage(exec, { udid: "U", dataPath: bad }),
        "simctl gave no data path",
      );
    }
  });

  it("a language that can't be set is logged, and the run goes on", async () => {
    withSim((base) => (base === "plutil" ? failed : null));
    const { output, runDir } = await startAndSupervise({ platforms: "ios" });
    assert.equal(output.platforms.ios.verdict, "PASS");
    assert.match(
      readFileSync(path.join(runDir, "supervisor.log"), "utf8"),
      /language wasn't set: plutil couldn't set AppleLanguages/,
    );
  });

  it("a booted device that isn't in English is a note on its platform, never a failure", async () => {
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    withSim((base, args) => {
      if (base === "xcrun" && args.includes("AppleLanguages"))
        return said('(\n    "pl-PL",\n    "sv-PL"\n)\n');
      if (base === "adb" && args.includes("persist.sys.locale")) return said("pl-PL\n");
      return null;
    });
    const { output, runDir } = await startAndSupervise();
    for (const p of ["ios", "android"]) {
      assert.equal(output.platforms[p].verdict, "PASS", p);
      assert.deepEqual(
        output.platforms[p].notes,
        ["the device's language is pl-PL, not English; the flows match English texts"],
        p,
      );
    }
    assert.match(
      renderOutput(output, { runDir, secrets: { devicePassword: PASSWORD } }),
      /language is pl-PL, not English/,
    );
  });

  it("an English or unreadable device gets no note; Android falls back to its build's language", async () => {
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    withSim((base, args) => {
      if (base === "xcrun" && args.includes("AppleLanguages")) return failed;
      if (base === "adb" && args.includes("persist.sys.locale")) return said("\n");
      if (base === "adb" && args.includes("ro.product.locale")) return said("en-US\n");
      return null;
    });
    const { output, runDir } = await startAndSupervise();
    assert.equal(output.platforms.ios.notes, undefined);
    assert.equal(output.platforms.android.notes, undefined);
    const log = readFileSync(path.join(runDir, "supervisor.log"), "utf8");
    assert.match(log, /ios: device language unknown/);
    assert.match(log, /android: device language en-US/);
  });

  it("reads the first tag of either tool's output", () => {
    assert.equal(firstLanguageTag('(\n    "pl-PL",\n    "en-US"\n)'), "pl-PL");
    assert.equal(firstLanguageTag("(\n    en\n)\n"), "en");
    assert.equal(firstLanguageTag("zh-Hans-CN,en-US"), "zh-Hans-CN");
    for (const none of ["", "\n", "1\n", null, undefined]) {
      assert.equal(firstLanguageTag(none), null);
    }
    for (const ok of ["en", "en-GB", "en_US", null]) assert.equal(languageNote(ok), null);
    assert.match(languageNote("pl"), /language is pl, not English/);
  });

  it("a failed sign-in says when the app is in Polish, and only then", async () => {
    for (const polish of [true, false]) {
      h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
      h.appInPolish = polish;
      withSim((base, args) =>
        base === "maestro" && args[3].endsWith(SIGN_IN_PRELUDE) ? failed : null,
      );
      const { output } = await startAndSupervise({ platforms: "ios" });
      assert.equal(
        output.platforms.ios.flows[1].failure,
        polish ? `${SIGN_IN_FAILED}: the app is in Polish, not English` : SIGN_IN_FAILED,
      );
      assert.equal(
        callsOf("maestro").filter((c) => c.args[3].endsWith(LANGUAGE_CHECK_FLOW)).length,
        1,
      );
      rmSync(tmp, { recursive: true, force: true });
      h = makeHarness();
    }
  });

  it("the failure line has the step a sign-in stopped at, then the language", async () => {
    const line = (detail, code, timedOut = false) =>
      signInFailureLine({
        detail,
        fs: { writeFileSync: () => {} },
        file: "/x/check.yaml",
        run: async () => ({ code, timedOut: false }),
        log: () => {},
        timedOut,
      });
    const step = 'stopped at "wait for Log In"';
    assert.equal(
      await line(step, 0),
      `${SIGN_IN_FAILED}: ${step}; the app is in Polish, not English`,
    );
    assert.equal(await line(step, 1), `${SIGN_IN_FAILED}: ${step}`);
    assert.equal(await line(step, 0, true), `${SIGN_IN_FAILED}: ${step}`);
    assert.equal(await line(null, 1), SIGN_IN_FAILED);
  });

  it("a check that can't be written costs only the check: the row and the later flows stay", async () => {
    h.prView.files = ["02-create-notebook", "03-create-edit-note"].map((f) => ({
      path: `apps/mobile/e2e/${f}.yaml`,
    }));
    withSim((base, args) => {
      if (base !== "maestro" || !args[3].endsWith(SIGN_IN_PRELUDE)) return null;
      // A directory in the check file's place: the write throws EISDIR.
      mkdirSync(path.join(path.dirname(args[3]), LANGUAGE_CHECK_FILE), { recursive: true });
      return failed;
    });
    const { output, runDir } = await startAndSupervise({ platforms: "ios" });
    assert.equal(output.platforms.ios.state, "done");
    assert.deepEqual(
      output.platforms.ios.flows.slice(1).map((f) => [f.name, f.failure]),
      [
        ["02-create-notebook.yaml", SIGN_IN_FAILED],
        ["03-create-edit-note.yaml", SIGN_IN_FAILED],
      ],
    );
    assert.ok(!callsOf("maestro").some((c) => c.args[3].endsWith(LANGUAGE_CHECK_FLOW)));
    assert.match(
      readFileSync(path.join(runDir, "supervisor.log"), "utf8"),
      /language check skipped: its flow couldn't be written \(EISDIR\)/,
    );
  });

  it("a stop during the check still ends the run", async () => {
    await assert.rejects(
      signInFailureLine({
        fs: { writeFileSync: () => {} },
        file: "/x/check.yaml",
        run: async () => {
          throw new Interrupt("stopped");
        },
        log: () => assert.fail("a stop is not a skipped check"),
        timedOut: false,
      }),
      Interrupt,
    );
  });

  it("a hung Maestro costs one flow timeout: no check after a timed-out sign-in, a short cap on the check", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
    let timedOut = true;
    let checkMs = null;
    withSim((base, args, opts) => {
      if (base !== "maestro") return null;
      if (args[3].endsWith(SIGN_IN_PRELUDE)) return { ...failed, timedOut };
      if (args[3].endsWith(LANGUAGE_CHECK_FLOW)) checkMs = opts.timeoutMs;
      return null;
    });
    const first = await startAndSupervise({ platforms: "ios" });
    assert.equal(first.output.platforms.ios.flows[1].failure, SIGN_IN_FAILED);
    assert.equal(checkMs, null);
    timedOut = false;
    const inner = h.onRun;
    rmSync(tmp, { recursive: true, force: true });
    h = makeHarness();
    h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
    h.onRun = inner;
    await startAndSupervise({ platforms: "ios" });
    assert.equal(checkMs, 2 * 60_000);
  });

  it("a sign-in that works runs no language check", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/02-create-notebook.yaml" }];
    withSim();
    await startAndSupervise({ platforms: "ios" });
    assert.ok(!callsOf("maestro").some((c) => c.args[3].endsWith(LANGUAGE_CHECK_FLOW)));
  });

  it("the check only reads the screen, for texts the Polish catalogue has", () => {
    const [head, steps] = parseAllDocuments(polishCheckYaml()).map((d) => d.toJS());
    assert.deepEqual(head, { appId: "eu.drafto.mobile" });
    assert.deepEqual(steps, [
      { extendedWaitUntil: { visible: "(Logowanie|Notatniki).*", timeout: 5000 } },
    ]);
    assert.equal(isSetupFlow(`/root/${LANGUAGE_CHECK_FLOW}`), true);
    const messages = (file) =>
      readFileSync(path.join(REPO, "packages/shared/src/i18n/messages/pl", file), "utf8");
    const [title, notebooks] = POLISH_TEXTS;
    assert.ok(messages("auth.ts").includes(`"auth.loginTitle": "${title}"`));
    assert.ok(messages("notes.ts").includes(`"notebooks.title": "${notebooks}"`));
  });
});

describe("media seeding", () => {
  const isAdb = (c, word) => path.basename(c.cmd) === "adb" && c.args.includes(word);
  const isXcrun = (c, word) => path.basename(c.cmd) === "xcrun" && c.args.includes(word);
  const indexOf = (pred) => h.calls.findIndex(pred);
  const SCAN = [
    "shell",
    "content",
    "call",
    "--uri",
    "content://media",
    "--method",
    "scan_volume",
    "--arg",
    "external_primary",
    // The device's shell folds the tool's stderr into the stdout quick() reads.
    "2>&1",
  ];

  it("Android: pushes the fixture into Pictures and scans it, after the install, before the flows", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    const { output } = await startAndSupervise();
    const root = deviceRootFor(h.knobs, "android");
    const push = indexOf((c) => isAdb(c, "push"));
    const scan = indexOf((c) => isAdb(c, "scan_volume"));
    assert.deepEqual(h.calls[push].args, [
      "-s",
      EMULATOR_SERIAL,
      "push",
      path.join(root, MEDIA_FIXTURE),
      ANDROID_MEDIA_PATH,
    ]);
    assert.equal(MEDIA_FIXTURE, "apps/mobile/e2e/fixtures/attachment-photo.jpg");
    assert.equal(ANDROID_MEDIA_PATH, "/sdcard/Pictures/drafto-fixture.jpg");
    assert.deepEqual(h.calls[scan].args, ["-s", EMULATOR_SERIAL, ...SCAN]);
    const install = indexOf((c) => isAdb(c, "install"));
    const maestro = indexOf((c) => path.basename(c.cmd) === "maestro");
    assert.ok(
      install < push && push < scan && scan < maestro,
      `${install} ${push} ${scan} ${maestro}`,
    );
    assert.equal(
      indexOf((c) => isAdb(c, "broadcast")),
      -1,
      "no fallback after a good scan",
    );
    assert.equal(output.platforms.android.notes, undefined);
  });

  it("Android: a failed MediaStore scan falls back to the scan broadcast", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    // `content call` prints its error to stderr and exits 0; with `2>&1` on the
    // device's command line, that text is what stdout holds.
    h.onRun = (cmd, args) =>
      path.basename(cmd) === "adb" && args.includes("scan_volume") && args.at(-1) === "2>&1"
        ? {
            code: 0,
            stdout:
              "Error while accessing provider:media\njava.lang.SecurityException: Permission Denial\n",
            timedOut: false,
          }
        : null;
    const { output } = await startAndSupervise();
    const cast = h.calls.find((c) => isAdb(c, "broadcast"));
    assert.deepEqual(cast.args, [
      "-s",
      EMULATOR_SERIAL,
      "shell",
      "am",
      "broadcast",
      "-a",
      "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
      "-d",
      `file://${ANDROID_MEDIA_PATH}`,
    ]);
    assert.equal(output.platforms.android.notes, undefined);
    assert.equal(output.platforms.android.verdict, "PASS");
  });

  it("iOS: simctl addmedia on the run's simulator, after the install, before the flows", async () => {
    const { output } = await startAndSupervise();
    const root = deviceRootFor(h.knobs, "ios");
    const add = indexOf((c) => isXcrun(c, "addmedia"));
    assert.deepEqual(h.calls[add].args, [
      "simctl",
      "addmedia",
      h.udid,
      path.join(root, MEDIA_FIXTURE),
    ]);
    const install = indexOf((c) => isXcrun(c, "install"));
    const erase = indexOf((c) => isXcrun(c, "erase"));
    const maestro = indexOf((c) => path.basename(c.cmd) === "maestro");
    assert.ok(erase < install && install < add && add < maestro);
    assert.equal(output.platforms.ios.notes, undefined);
  });

  it("a failure is a note on the platform, never a failure, and the report shows it", async () => {
    h.onRun = (cmd, args) =>
      path.basename(cmd) === "xcrun" && args.includes("addmedia")
        ? { code: 2, stdout: "", timedOut: false }
        : null;
    const { output, runDir } = await startAndSupervise();
    const ios = output.platforms.ios;
    assert.deepEqual(ios.notes, ["photo not seeded: simctl addmedia exited 2"]);
    assert.equal(ios.state, "done");
    assert.equal(ios.verdict, "PASS");
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(classifyDeviceRun({ exit, output }).state, "done:PASS");
    const text = renderOutput(output, { runDir, secrets: { devicePassword: PASSWORD } });
    assert.ok(text.includes("photo not seeded: simctl addmedia exited 2"), text);
  });

  it("Android: a push that fails, or a scan and broadcast that both fail, is a note", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    h.onRun = (cmd, args) =>
      path.basename(cmd) === "adb" && (args.includes("scan_volume") || args.includes("broadcast"))
        ? { code: 1, stdout: "", timedOut: false }
        : null;
    const { output } = await startAndSupervise();
    assert.deepEqual(output.platforms.android.notes, [
      "photo pushed but not scanned into the gallery: the broadcast exited 1",
    ]);
    assert.equal(output.platforms.android.verdict, "PASS");
  });

  it("a PR head without the fixture: a note, and nothing is pushed", async () => {
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    rmSync(path.join(deviceRootFor(h.knobs, "android"), MEDIA_FIXTURE));
    const { output } = await startAndSupervise();
    assert.deepEqual(output.platforms.android.notes, [
      "photo not seeded: the PR head has no fixture photo",
    ]);
    assert.equal(
      indexOf((c) => isAdb(c, "push")),
      -1,
    );
    assert.equal(output.platforms.android.state, "done");
  });

  it("FACTORY_DEVICE_SEED_MEDIA=0 seeds nothing", async () => {
    h.env.FACTORY_DEVICE_SEED_MEDIA = "0";
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    const { output } = await startAndSupervise();
    assert.equal(
      indexOf((c) => isAdb(c, "push") || isXcrun(c, "addmedia")),
      -1,
    );
    assert.equal(output.platforms.android.state, "done");
    assert.equal(readDeviceKnobs({ FACTORY_DEVICE_SEED_MEDIA: "0" }).seedMedia, false);
    assert.equal(readDeviceKnobs({}).seedMedia, true);
  });
});

describe("dev account clean-up after the run", () => {
  const hoursAgo = (n) => new Date(h.clock - n * 3_600_000).toISOString();
  function seedAccount(extra = {}) {
    const first = Math.floor(h.clock / 1000);
    const run = { id: uuidFor(101), name: `NB ${first}`, updated_at: hoursAgo(0) };
    const later = { id: uuidFor(102), name: `NB ${first + 1}`, updated_at: hoursAgo(0) };
    const earlier = { id: uuidFor(103), name: `NB ${first - 600}`, updated_at: hoursAgo(1) };
    const stale = { id: uuidFor(104), name: "NB 1764000000", updated_at: hoursAgo(30) };
    h.supabase = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [run, later, earlier, stale],
      notes: [
        { id: uuidFor(201), notebook_id: run.id, title: "Untitled", updated_at: hoursAgo(0) },
        {
          id: uuidFor(202),
          notebook_id: earlier.id,
          title: `Note ${first + 1}`,
          updated_at: hoursAgo(0),
          is_trashed: true,
        },
      ],
      attachments: [
        {
          id: uuidFor(251),
          note_id: uuidFor(201),
          file_path: `${FAKE_USER_ID}/${uuidFor(201)}/photo.jpg`,
        },
      ],
      ...extra,
    });
    return { first, run, later, earlier, stale };
  }

  it("runs once the devices are down, removes the run's and stale data, records its epochs", async () => {
    const seeded = seedAccount();
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    const { output, runDir } = await startAndSupervise();
    // The RUN_IDs Maestro got are exactly the range recorded.
    const ids = callsOf("maestro").map((c) => Number(/^RUN_ID=(\d+)$/.exec(c.args.at(-3))?.[1]));
    assert.ok(ids.every(Number.isInteger), JSON.stringify(ids));
    assert.deepEqual(output.runEpochs, { first: Math.min(...ids), last: Math.max(...ids) });
    assert.equal(output.runEpochs.first, seeded.first);
    // `run` and `later` (this run's epochs), `stale` (30 h); `earlier` stays,
    // but this run's (trashed) note in it goes.
    assert.deepEqual(output.cleanup, { notebooks: 3, notes: 2, files: 1, left: 0, errors: [] });
    // The attachment file went before its note, which the bucket's policy needs.
    assert.equal(h.supabase.db.objects.size, 0);
    assert.deepEqual(
      h.supabase.db.notebooks.map((n) => n.id),
      [seeded.earlier.id],
    );
    assert.equal(h.supabase.db.notes.length, 0);
    // Every request went out after the last device was stopped.
    const lastStop = h.calls.findLastIndex(
      (c) =>
        (path.basename(c.cmd) === "adb" && c.args.includes("emu")) ||
        (path.basename(c.cmd) === "xcrun" && c.args.includes("shutdown")),
    );
    assert.ok(h.fetches.length > 0);
    assert.ok(
      h.fetches.every((f) => f.at > lastStop),
      `${lastStop} ${JSON.stringify(h.fetches)}`,
    );
    assert.ok(h.fetches.every((f) => f.url.startsWith(`https://${DEV_REF}.supabase.co/`)));
    assert.deepEqual(readJson(path.join(runDir, OUTPUT_FILE)).cleanup, output.cleanup);
    const log = readFileSync(path.join(runDir, "supervisor.log"), "utf8");
    assert.match(log, /cleanup: removed 3 notebooks, 2 notes and 1 attachment files/);
    for (const f of ["supervisor.log", OUTPUT_FILE]) {
      assert.ok(!readFileSync(path.join(runDir, f), "utf8").includes(PASSWORD), f);
    }
    const text = renderOutput(output, { runDir, secrets: { devicePassword: PASSWORD } });
    assert.ok(
      text.includes(
        "_Cleanup: removed 3 notebooks and 2 notes (with 1 attachment file) from the dev device account._",
      ),
      text,
    );
  });

  it("errors never change the run's verdict", async () => {
    seedAccount({ password: "not-the-account's" });
    const { output, runDir } = await startAndSupervise();
    assert.deepEqual(output.cleanup, {
      notebooks: 0,
      notes: 0,
      files: 0,
      left: 0,
      errors: ["sign-in: HTTP 400"],
    });
    const exit = readJson(path.join(runDir, "exit.json"));
    assert.equal(exit.error, null);
    assert.equal(classifyDeviceRun({ exit, output }).state, "done:PASS");
    // A fetch that throws outright is collected the same way.
    h.deps.fetch = async () => {
      throw new Error("boom");
    };
    h.calls = [];
    rmSync(ledgerPath(h.repoRoot), { force: true });
    const again = await startAndSupervise();
    assert.deepEqual(again.output.cleanup.errors, ["sign-in: network error"]);
    assert.equal(again.output.platforms.ios.verdict, "PASS");
  });

  it("FACTORY_DEVICE_CLEANUP=0 sends nothing", async () => {
    seedAccount();
    h.env.FACTORY_DEVICE_CLEANUP = "0";
    const { output } = await startAndSupervise();
    assert.deepEqual(output.cleanup, { skipped: "off" });
    assert.equal(h.fetches.length, 0);
    assert.equal(h.supabase.db.notebooks.length, 4);
    assert.equal(readDeviceKnobs({}).cleanup, true);
  });

  it("no device booted: nothing to clean, nothing sent", async () => {
    seedAccount();
    h.prView.files = [{ path: "apps/mobile/src/app.tsx" }];
    rmSync(h.knobs.keystore);
    writeFileSync(path.join(h.repoRoot, "logs", "factory", "device-config.json"), "{}");
    const { output } = await startAndSupervise();
    assert.deepEqual(output.cleanup, { skipped: "nothing-ran" });
    assert.equal(output.runEpochs, null);
    assert.equal(h.fetches.length, 0);
  });

  it("a stopped run is still cleaned", async () => {
    seedAccount();
    h.prView.files = [{ path: "apps/mobile/e2e/android-all.yaml" }];
    let runDir;
    h.onRun = (cmd) => {
      if (path.basename(cmd) === "maestro" && runDir) {
        writeFileSync(
          path.join(runDir, STOP_REQUEST_FILE),
          JSON.stringify({ reason: "head-moved" }),
        );
        process.emit("SIGTERM");
      }
      return null;
    };
    const r = await start();
    runDir = r.runDir;
    h.deps.pid = SUP_PID;
    const output = await runSupervise({ runDir }, { deps: h.deps });
    assert.equal(output.platforms.android.state, "stopped:head-moved");
    assert.equal(output.cleanup.notebooks, 2, JSON.stringify(output.cleanup));
  });
});

describe("cleanup CLI", () => {
  const old = () => new Date(h.clock - 30 * 3_600_000).toISOString();
  function seedStale() {
    const stale = { id: uuidFor(301), name: "Attach NB 1764000000", updated_at: old() };
    const fresh = { id: uuidFor(302), name: `NB ${Math.floor(h.clock / 1000)}`, updated_at: old() };
    fresh.updated_at = new Date(h.clock).toISOString();
    h.supabase = fakeSupabase({
      email: EMAIL,
      password: PASSWORD,
      notebooks: [stale, fresh],
      notes: [
        { id: uuidFor(303), notebook_id: stale.id, title: "Attach 1764000000", updated_at: old() },
      ],
    });
  }

  it("--dry-run lists the stale set by name and deletes nothing", async () => {
    seedStale();
    const out = await main(["cleanup", "--stale", "--dry-run", "--repo-root", h.repoRoot], h.deps);
    assert.equal(out.exitCode, 0);
    assert.equal(
      out.text,
      [
        "Dry run: 1 notebook, 1 note and 0 attachment files would be removed from the dev device account (stale: untouched for 24 h).",
        "notebook  Attach NB 1764000000",
        "note      Attach 1764000000",
        "",
      ].join("\n"),
    );
    assert.equal(h.supabase.requests.filter((q) => q.method === "DELETE").length, 0);
    assert.equal(h.supabase.db.notebooks.length, 2);
  });

  it("without --dry-run removes only the stale set; never prints a secret", async () => {
    seedStale();
    const out = await main(["cleanup", "--stale", "--repo-root", h.repoRoot], h.deps);
    assert.match(
      out.text,
      /^Removed 1 notebook, 1 note and 0 attachment files from the dev device account/,
    );
    assert.ok(!out.text.includes(PASSWORD));
    assert.ok(!out.text.includes(EMAIL));
    assert.deepEqual(
      h.supabase.db.notebooks.map((n) => n.id),
      [uuidFor(302)],
    );
  });

  it("refuses while a device run holds the lock; a dry run needs no lock", async () => {
    seedStale();
    const lock = path.join(h.volume, "drafto-device.lock");
    writeFileSync(lock, "4242\n");
    h.alive.add(4242);
    const out = await main(["cleanup", "--stale", "--repo-root", h.repoRoot], h.deps);
    assert.deepEqual(out, {
      text: "device lock: a device run holds it (pid 4242); try again when it ends\n",
      exitCode: 2,
    });
    assert.equal(h.supabase.requests.length, 0);
    assert.equal(readFileSync(lock, "utf8"), "4242\n", "the run's lock is left alone");
    const dry = await main(["cleanup", "--stale", "--dry-run", "--repo-root", h.repoRoot], h.deps);
    assert.equal(dry.exitCode, 0);
    assert.equal(h.supabase.requests.filter((q) => q.method === "DELETE").length, 0);
    // The run ends: the clean-up takes the lock, and gives it back.
    h.alive.delete(4242);
    const done = await main(["cleanup", "--stale", "--repo-root", h.repoRoot], h.deps);
    assert.equal(done.exitCode, 0, done.text);
    assert.equal(h.supabase.db.notebooks.length, 1);
    assert.ok(!existsSync(lock), "released");
  });

  it("needs --stale, and names an account problem without a request", async () => {
    await assert.rejects(main(["cleanup", "--repo-root", h.repoRoot], h.deps), /needs --stale/);
    chmodSync(h.account, 0o644);
    const out = await main(["cleanup", "--stale", "--repo-root", h.repoRoot], h.deps);
    assert.deepEqual(out, { text: "device account file: mode\n", exitCode: 2 });
    assert.equal(h.fetches.length, 0);
  });

  it("parseArgv: a bare --dry-run is a switch, --dry-run 1 still a value", () => {
    assert.equal(parseArgv(["--stale", "--dry-run"])["dry-run"], true);
    assert.equal(parseArgv(["--dry-run", "--stale"])["dry-run"], true);
    assert.equal(parseArgv(["--dry-run", "1"])["dry-run"], "1");
    assert.equal(parseArgv(["--stale"]).stale, true);
  });
});
