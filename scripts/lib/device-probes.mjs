// The device lane's probes (ADR-0106, update 2026-11-28): a fixed catalogue
// of host-side checks a scenario sequence (device-sequence.mjs) may ask the
// supervisor for between its Maestro flows.
//
// Issue #867 needed checks that Maestro can't make: the iOS attachment cache's
// backup-exclusion flag (`xattr`), whether the cache is gone after a sign-out
// (`files`), the app's own log ("Failed to exclude a folder from backups:"),
// and an Android Auto Backup round trip (`bmgr` and a reinstall). The scenario
// session still never runs a host command: it names a probe from this
// catalogue with a validated path or text, and the supervisor runs it. So:
//   - only the four probes below exist, and none takes a command;
//   - a path is a short relative path under the app's own data roots, matched
//     against PROBE_PATH_RE, with no `..` segment, and on iOS it is resolved
//     inside the app's data container and realpath-checked to stay there;
//   - every command is an argv array (never a host shell string). Android's
//     `adb shell` joins its words for the device's sh, which is why a path
//     may only hold characters that sh treats as plain text;
//   - what comes back is filtered like the lane's other text (emails
//     redacted, the secret scan, capped at PROBE_OUTPUT_MAX) before the
//     session or a report sees it;
//   - `xattr` lists attribute names only, never their values.
//
// Pure except runProbe, which takes its IO (exec, fs) injected.

import * as nodeFs from "node:fs";
import path from "node:path";

import { scanLaneText } from "./verify-report.mjs";

export const APP_ID = "eu.drafto.mobile";
export const PROBE_NAMES = Object.freeze(["files", "xattr", "log", "backup-restore"]);
export const PROBE_OUTPUT_MAX = 4096;
export const PROBE_EXCERPT_MAX = 200;
export const PROBE_PATH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
export const PROBE_TEXT_MAX = 80;
// The app's own data, relative to its container (iOS) or data dir (Android).
export const PROBE_ROOTS = Object.freeze({
  ios: Object.freeze(["Documents", "Library"]),
  android: Object.freeze(["files", "shared_prefs", "cache"]),
});
export const LOCAL_TRANSPORT = "com.android.localtransport/.LocalTransport";
// Android's data dir for the app, for the `su` fallback below.
export const ANDROID_DATA_DIR = `/data/data/${APP_ID}`;
export const XATTR_BIN = "/usr/bin/xattr";
export const PLUTIL_BIN = "/usr/bin/plutil";
const MAX_LIST_DEPTH = 3;
const MAX_LIST_ENTRIES = 200;
const MAX_LOG_LINES = 5;
const MAX_COUNT = 100_000;
const QUICK_MS = 30_000;
const MINUTE_MS = 60_000;
export const NO_SUCH_FILE = "No such file or directory";

const PROBES = Object.freeze({
  files: { platforms: ["ios", "android"], needs: "path" },
  xattr: { platforms: ["ios"], needs: "path" },
  log: { platforms: ["ios", "android"], needs: "text" },
  "backup-restore": { platforms: ["android"], needs: null },
});
const STEP_KEYS = Object.freeze(["probe", "path", "text", "expect", "label"]);
const EXPECT_TEXT_KEYS = Object.freeze(["contains", "absent"]);
const EXPECT_COUNT_KEYS = Object.freeze(["countAtLeast", "countAtMost"]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Why <s> isn't a usable probe text (1..80 printable characters, one line), or null. */
export function textProblem(s, what = "text") {
  if (typeof s !== "string") return `${what} must be a string`;
  if (s.length < 1 || s.length > PROBE_TEXT_MAX) {
    return `${what} must be 1 to ${PROBE_TEXT_MAX} characters`;
  }
  if (/[\u0000-\u001f\u007f]/.test(s)) return `${what} must be printable, on one line`;
  if (s.includes("${")) return `${what} may not hold \${…}`;
  return null;
}

/** Why <p> isn't a probe path for <platform>, or null. */
export function pathProblem(p, platform) {
  if (typeof p !== "string" || !PROBE_PATH_RE.test(p)) {
    return "path must be 1 to 120 letters, digits, `.`, `_`, `-` and `/`";
  }
  if (p.startsWith("/")) return "path is relative to the app's data (no leading `/`)";
  const segs = p.split("/");
  if (segs.includes("..")) return "path may not hold a `..` segment";
  if (segs.some((s) => s === "" || s === ".")) return "path may not hold an empty or `.` segment";
  const roots = PROBE_ROOTS[platform] ?? [];
  if (!roots.includes(segs[0])) {
    return `path must start with ${roots.map((r) => `${r}/`).join(" or ")} on ${platform}`;
  }
  return null;
}

/**
 * Why a sequence's probe step can't run on <platform>: [] when it can.
 * <step> is the step's mapping ({probe, path?, text?, expect?, label?}).
 */
export function validateProbe(step, platform) {
  const out = [];
  if (!isPlainObject(step)) return ["a probe step must be a mapping"];
  const name = step.probe;
  const spec = typeof name === "string" && Object.hasOwn(PROBES, name) ? PROBES[name] : null;
  if (!spec) return [`\`probe\` must be one of ${PROBE_NAMES.join(", ")}`];
  if (!spec.platforms.includes(platform)) {
    return [`probe ${name} isn't available on ${platform === "ios" ? "iOS" : "Android"}`];
  }
  for (const key of Object.keys(step)) {
    if (!STEP_KEYS.includes(key)) out.push(`\`${key}\` isn't allowed in a probe step`);
  }
  if (spec.needs === "path") {
    if (!Object.hasOwn(step, "path")) out.push(`probe ${name} needs a \`path\``);
    else {
      const why = pathProblem(step.path, platform);
      if (why) out.push(why);
    }
  } else if (Object.hasOwn(step, "path")) out.push(`probe ${name} takes no \`path\``);
  if (spec.needs === "text") {
    if (!Object.hasOwn(step, "text")) out.push(`probe ${name} needs a \`text\``);
    else {
      const why = textProblem(step.text);
      if (why) out.push(why);
    }
  } else if (Object.hasOwn(step, "text")) out.push(`probe ${name} takes no \`text\``);
  if (Object.hasOwn(step, "label")) {
    const why = textProblem(step.label, "label");
    if (why) out.push(why);
  }
  if (Object.hasOwn(step, "expect")) out.push(...expectProblems(step.expect));
  return out;
}

function expectProblems(expect) {
  if (!isPlainObject(expect) || Object.keys(expect).length === 0) {
    return ["`expect` must be a mapping of contains, absent, countAtLeast and countAtMost"];
  }
  const out = [];
  for (const [key, v] of Object.entries(expect)) {
    if (EXPECT_TEXT_KEYS.includes(key)) {
      const why = textProblem(v, `expect.${key}`);
      if (why) out.push(why);
    } else if (EXPECT_COUNT_KEYS.includes(key)) {
      if (!Number.isInteger(v) || v < 0 || v > MAX_COUNT) {
        out.push(`expect.${key} must be a whole number from 0 to ${MAX_COUNT}`);
      }
    } else {
      out.push(`expect.${key} isn't allowed (only contains, absent, countAtLeast, countAtMost)`);
    }
  }
  return out;
}

/** The step's line in a result or a report: its label, or what it probes. */
export function probeLabel(step) {
  if (typeof step?.label === "string" && step.label) return step.label;
  const what = step?.path ?? (typeof step?.text === "string" ? JSON.stringify(step.text) : "");
  return `probe ${step?.probe}${what ? ` ${what}` : ""}`;
}

// ── commands ────────────────────────────────────────────────────────────────

/** `xcrun simctl get_app_container <udid> eu.drafto.mobile data`. */
export function containerCommand(ctx) {
  return {
    label: "simctl get_app_container",
    cmd: ctx.bins.xcrun,
    args: ["simctl", "get_app_container", ctx.udid, APP_ID, "data"],
    timeoutMs: QUICK_MS,
  };
}

/** `log show --start` takes the host's local time. */
export function iosLogTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

/** logcat's `-T` in its epoch form, which has no space for adb to split on. */
export function androidLogTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${s}.${String(Math.floor(ms % 1000)).padStart(3, "0")}`;
}

function adb(ctx, args, timeoutMs = QUICK_MS, label = args.join(" ")) {
  return { label, cmd: ctx.bins.adb, args: ["-s", ctx.serial, ...args], timeoutMs };
}

// An inspection inside the app's data dir. `2>&1` is one more word for the
// device's sh (adb shell joins its words), so "No such file or directory"
// comes back on stdout, where the expectation can see it.
function runAs(ctx, words, label) {
  return adb(ctx, ["shell", "run-as", APP_ID, ...words, "2>&1"], QUICK_MS, label);
}

/**
 * The argv steps for <step> ({label, cmd, args, timeoutMs}, in order), for
 * the probes that are commands. iOS `files` is listed in node (listInside)
 * and has none. <ctx>: {platform, bins: {adb, xcrun, xattr}, serial, udid,
 * target (iOS: the realpath-checked host path), apk, startMs, processName}.
 */
export function probeCommands(step, ctx) {
  const { platform } = ctx;
  switch (step.probe) {
    case "files":
      if (platform === "ios") return [];
      return [
        runAs(ctx, ["find", step.path, "-maxdepth", String(MAX_LIST_DEPTH)], `find ${step.path}`),
      ];
    case "xattr":
      // Names only: no -l, no -p.
      return [
        {
          label: `xattr ${step.path}`,
          cmd: ctx.bins.xattr ?? XATTR_BIN,
          args: [ctx.target],
          timeoutMs: QUICK_MS,
        },
      ];
    case "log":
      if (platform === "ios") {
        return [
          {
            label: "log show",
            cmd: ctx.bins.xcrun,
            args: [
              "simctl",
              "spawn",
              ctx.udid,
              "log",
              "show",
              "--start",
              iosLogTime(ctx.startMs),
              "--style",
              "compact",
              "--info",
              "--predicate",
              `process == "${ctx.processName}"`,
            ],
            timeoutMs: 2 * MINUTE_MS,
          },
        ];
      }
      // Since the sequence started, every process: the app restarts during a
      // sequence (a sign-in does), so one pid would miss its earlier runs.
      return [
        adb(
          ctx,
          ["logcat", "-d", "-v", "brief", "-T", androidLogTime(ctx.startMs)],
          MINUTE_MS,
          "logcat",
        ),
      ];
    case "backup-restore":
      return [
        adb(ctx, ["shell", "bmgr", "transport", LOCAL_TRANSPORT], QUICK_MS, "bmgr transport"),
        adb(ctx, ["shell", "bmgr", "enable", "true"], QUICK_MS, "bmgr enable"),
        adb(ctx, ["shell", "bmgr", "backupnow", APP_ID], 3 * MINUTE_MS, "bmgr backupnow"),
        adb(ctx, ["uninstall", APP_ID], 2 * MINUTE_MS, "uninstall"),
        // Installed, not launched: Auto Backup restores at install time.
        adb(ctx, ["install", "-r", ctx.apk], 5 * MINUTE_MS, "install -r"),
        runAs(ctx, ["ls", "shared_prefs"], "ls shared_prefs"),
        runAs(ctx, ["ls", "files"], "ls files"),
      ];
    default:
      return [];
  }
}

/** `bmgr list transports`, and the restore of the transport it marked with `*`. */
export function listTransportsCommand(ctx) {
  return adb(ctx, ["shell", "bmgr", "list", "transports"], QUICK_MS, "bmgr list transports");
}

/** The transport `bmgr list transports` marks as selected (`  * name`), or null. */
export function selectedTransport(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*\*\s*(\S+)\s*$/.exec(line);
    if (m && /^[A-Za-z0-9._/-]{1,200}$/.test(m[1])) return m[1];
  }
  return null;
}

export function restoreTransportCommand(ctx, transport) {
  return adb(ctx, ["shell", "bmgr", "transport", transport], QUICK_MS, "bmgr transport (restore)");
}

// A release build isn't debuggable, and `run-as` refuses it. The lane's AVD
// is a google_apis image, whose `su` runs a command as root: the same fixed
// inspection, on the app's own data dir.
function isNotDebuggable(text) {
  return /not debuggable/i.test(String(text ?? ""));
}

function suFallback(command, ctx) {
  const i = command.args.indexOf("run-as");
  if (i === -1) return null;
  const words = command.args.slice(i + 2, -1);
  // The words' one path ("files/x", "shared_prefs"), under the data dir.
  const pathAt = words[0] === "find" ? 1 : words[0] === "ls" ? 1 : -1;
  if (pathAt === -1) return null;
  const abs = [...words];
  abs[pathAt] = `${ANDROID_DATA_DIR}/${words[pathAt]}`;
  return adb(ctx, ["shell", "su", "0", ...abs, "2>&1"], command.timeoutMs, `${command.label} (su)`);
}

function stripDataDir(text) {
  return String(text ?? "")
    .split(`${ANDROID_DATA_DIR}/`)
    .join("");
}

// ── the iOS container ───────────────────────────────────────────────────────

function safeRealpath(fs, p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function inside(abs, dir) {
  return abs === dir || abs.startsWith(`${dir}${path.sep}`);
}

/**
 * <rel> under the container <container> (already a real path), resolved:
 * {real} when it exists and its real path stays inside, {missing: true}
 * when it doesn't exist, {escape: true} when it leads out (a symlink).
 */
export function resolveInContainer(fs, container, rel) {
  const joined = path.join(container, rel);
  if (!inside(joined, container)) return { escape: true };
  const real = safeRealpath(fs, joined);
  if (!real) {
    // A dangling symlink is still a way out: check what exists of the path.
    try {
      fs.lstatSync(joined);
    } catch {
      return { missing: true };
    }
    return { escape: true };
  }
  return inside(real, container) ? { real } : { escape: true };
}

/**
 * The entries under <real> (depth ≤ 3), as paths relative to <container>:
 * `name/` for a directory, `name <bytes>` for a file, `name -> (link)` for a
 * symlink (never followed). {text, count}: count is the entries under it.
 */
export function listInside(fs, container, real) {
  const lines = [];
  let count = 0;
  const rel = (p) => path.relative(container, p) || ".";
  const describe = (p, st) => {
    if (st.isSymbolicLink()) return `${rel(p)} -> (link)`;
    if (st.isDirectory()) return `${rel(p)}/`;
    return `${rel(p)} ${st.size}`;
  };
  const top = fs.lstatSync(real);
  lines.push(describe(real, top));
  const walk = (dir, depth) => {
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (count >= MAX_LIST_ENTRIES) return;
      const p = path.join(dir, n);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      count += 1;
      lines.push(describe(p, st));
      if (st.isDirectory() && depth < MAX_LIST_DEPTH) walk(p, depth + 1);
    }
  };
  if (top.isDirectory()) walk(real, 1);
  if (count >= MAX_LIST_ENTRIES) lines.push(`… (first ${MAX_LIST_ENTRIES} entries)`);
  return { text: lines.join("\n"), count };
}

// ── output ──────────────────────────────────────────────────────────────────

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Lane text as the session or a report may see it: emails redacted, control
 * characters (but newlines and tabs) blanked, the lane's secret scan (with
 * the device account's password), capped at <max> characters. A hit
 * withholds the whole text. device-scenario.mjs's summary goes through it too.
 */
export function filterLaneText(text, secrets = {}, max = PROBE_OUTPUT_MAX) {
  let t = String(text ?? "")
    .replace(EMAIL_RE, "[email]")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .trim();
  const pw = secrets.password;
  const hits = scanLaneText(t, { devicePassword: typeof pw === "string" ? pw : "" });
  if (typeof pw === "string" && pw.length >= 4 && t.includes(pw)) hits.push("password");
  if (hits.length) return `[withheld: matched ${[...new Set(hits)].join(", ")}]`;
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  return t;
}

/** A probe's output, filtered (filterLaneText) and capped at PROBE_OUTPUT_MAX. */
export function filterProbeOutput(text, secrets = {}) {
  return filterLaneText(text, secrets, PROBE_OUTPUT_MAX);
}

/** A short one-line excerpt of filtered output, for a report's step line. */
export function probeExcerpt(filtered) {
  const lines = String(filtered ?? "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 3);
  let s = lines.join(" | ");
  if (s.length > PROBE_EXCERPT_MAX) s = `${s.slice(0, PROBE_EXCERPT_MAX - 1)}…`;
  return s;
}

/**
 * <expect> ({contains?, absent?, countAtLeast?, countAtMost?}) against a
 * probe's output ({text, count}). All of them must hold. No expect passes.
 */
export function evaluateExpect(output, expect) {
  const text = String(output?.text ?? "");
  const count = Number.isInteger(output?.count) ? output.count : null;
  if (!isPlainObject(expect) || Object.keys(expect).length === 0) {
    return { pass: true, detail: "ran" };
  }
  const parts = [];
  let pass = true;
  const check = (ok, detail) => {
    if (!ok) pass = false;
    parts.push(detail);
  };
  if (Object.hasOwn(expect, "contains")) {
    const s = String(expect.contains);
    check(text.includes(s), `${JSON.stringify(s)} ${text.includes(s) ? "present" : "not found"}`);
  }
  if (Object.hasOwn(expect, "absent")) {
    const s = String(expect.absent);
    check(!text.includes(s), `${JSON.stringify(s)} ${text.includes(s) ? "present" : "absent"}`);
  }
  for (const [key, op, notOp, holds] of [
    ["countAtLeast", "≥", "<", (c, n) => c >= n],
    ["countAtMost", "≤", ">", (c, n) => c <= n],
  ]) {
    if (!Object.hasOwn(expect, key)) continue;
    const n = expect[key];
    if (count === null) check(false, `no count to compare with ${op} ${n}`);
    else check(holds(count, n), `count ${count} ${holds(count, n) ? op : notOp} ${n}`);
  }
  return { pass, detail: parts.join("; ") };
}

// ── running one probe ───────────────────────────────────────────────────────

function exitText(r) {
  if (r?.timedOut) return "timed out";
  return `exited ${r?.code ?? "?"}`;
}

function ran(r) {
  return r && !r.timedOut && r.code !== 127;
}

/**
 * The iOS data container's real path, resolved once per sequence (kept on
 * <ctx>.cache). null when simctl can't name a directory.
 */
async function iosContainer(ctx, { exec, fs }) {
  if (ctx.cache?.container) return ctx.cache.container;
  const c = containerCommand(ctx);
  const r = await exec(c.cmd, c.args, { timeoutMs: c.timeoutMs });
  const p = String(r?.stdout ?? "").trim();
  if (r?.code !== 0 || !path.isAbsolute(p) || p.includes("\n")) return null;
  const real = safeRealpath(fs, p);
  let ok = false;
  try {
    ok = Boolean(real) && fs.statSync(real).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) return null;
  if (ctx.cache) ctx.cache.container = real;
  return real;
}

/** The app's executable name, for the iOS log predicate: Info.plist, else the .app's name. */
async function iosProcessName(ctx, { exec }) {
  if (ctx.cache?.processName) return ctx.cache.processName;
  let name = ctx.app ? path.basename(ctx.app, ".app") : "Drafto";
  if (ctx.app) {
    const plutil = ctx.bins.plutil ?? PLUTIL_BIN;
    const r = await exec(
      plutil,
      ["-extract", "CFBundleExecutable", "raw", "-o", "-", path.join(ctx.app, "Info.plist")],
      { timeoutMs: QUICK_MS },
    );
    const got = String(r?.stdout ?? "").trim();
    if (r?.code === 0 && /^[A-Za-z0-9._ -]{1,60}$/.test(got)) name = got;
  }
  if (!/^[A-Za-z0-9._ -]{1,60}$/.test(name)) name = "Drafto";
  if (ctx.cache) ctx.cache.processName = name;
  return name;
}

/** One inspection command, with the `su` fallback for a non-debuggable app. */
async function inspect(command, ctx, exec) {
  let r = await exec(command.cmd, command.args, { timeoutMs: command.timeoutMs });
  let text = String(r?.stdout ?? "");
  if (ran(r) && isNotDebuggable(text)) {
    const su = suFallback(command, ctx);
    if (su) {
      r = await exec(su.cmd, su.args, { timeoutMs: su.timeoutMs });
      text = stripDataDir(r?.stdout ?? "");
    }
  }
  return { r, text };
}

// Lines of `find` output that are entries under <p> (not <p> itself, not an error).
function findCount(text, p) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l !== p && l.startsWith(`${p}/`)).length;
}

/**
 * Run one probe step. <ctx>: {platform, bins, serial | udid, apk, app,
 * startMs, secrets, cache, deadlineMs?, nowMs?}. <io>: {exec(cmd, args,
 * {timeoutMs}) → {code, stdout, timedOut}, fs}. Returns {status: PASS | FAIL
 * | ERROR, detail, output (filtered), excerpt, count}. Never throws.
 */
export async function runProbe(step, ctx, { exec, fs = nodeFs }) {
  const secrets = ctx.secrets ?? {};
  // A session's deadline cuts each command's timeout.
  const capped = (cmdExec) => async (cmd, args, opts) => {
    let timeoutMs = opts.timeoutMs;
    if (ctx.deadlineMs != null && ctx.nowMs) {
      timeoutMs = Math.max(1000, Math.min(timeoutMs, ctx.deadlineMs - ctx.nowMs()));
    }
    return cmdExec(cmd, args, { ...opts, timeoutMs });
  };
  const run = capped(exec);
  const done = (raw, extra = {}) => {
    const output = filterProbeOutput(raw.text, secrets);
    const verdict = evaluateExpect({ text: output, count: raw.count ?? null }, step.expect);
    return {
      status: verdict.pass ? "PASS" : "FAIL",
      detail: verdict.detail,
      output,
      excerpt: probeExcerpt(output),
      count: raw.count ?? null,
      ...extra,
    };
  };
  const error = (detail, text = "") => {
    const output = filterProbeOutput(text, secrets);
    return { status: "ERROR", detail, output, excerpt: probeExcerpt(output), count: null };
  };
  try {
    if (validateProbe(step, ctx.platform).length) return error("the probe isn't valid here");
    if (step.probe === "files" || step.probe === "xattr") {
      if (ctx.platform === "ios") {
        const container = await iosContainer(ctx, { exec: run, fs });
        if (!container) return error("simctl couldn't name the app's data container");
        const at = resolveInContainer(fs, container, step.path);
        if (at.escape) return error(`${step.path} leads out of the app's data container`);
        if (at.missing) return done({ text: `${step.path}: ${NO_SUCH_FILE}`, count: 0 });
        if (step.probe === "files") return done(listInside(fs, container, at.real));
        const [c] = probeCommands(step, { ...ctx, target: at.real });
        const r = await run(c.cmd, c.args, { timeoutMs: c.timeoutMs });
        if (!ran(r) || r.code !== 0) return error(`xattr ${exitText(r)}`, r?.stdout);
        const names = String(r.stdout ?? "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        return done({ text: names.join("\n") || "(no attributes)", count: names.length });
      }
      const [c] = probeCommands(step, ctx);
      const { r, text } = await inspect(c, ctx, run);
      if (!ran(r)) return error(`find ${exitText(r)}`, text);
      return done({ text: text.trim() || "(empty)", count: findCount(text, step.path) });
    }
    if (step.probe === "log") {
      const lctx =
        ctx.platform === "ios"
          ? { ...ctx, processName: await iosProcessName(ctx, { exec: run }) }
          : ctx;
      const [c] = probeCommands(step, lctx);
      const r = await run(c.cmd, c.args, { timeoutMs: c.timeoutMs });
      if (!ran(r) || r.code !== 0) return error(`${c.label} ${exitText(r)}`);
      // Only the matching lines leave this function: the rest of the log
      // never reaches the scan, the session or a report.
      const hits = String(r.stdout ?? "")
        .split(/\r?\n/)
        .filter((l) => l.includes(step.text));
      const text = [
        `${hits.length} matching line${hits.length === 1 ? "" : "s"}`,
        ...hits.slice(0, MAX_LOG_LINES).map((l) => l.trim()),
      ].join("\n");
      return done({ text, count: hits.length });
    }
    if (step.probe === "backup-restore") return await backupRestore(step, ctx, run, done, error);
    return error("unknown probe");
  } catch (err) {
    return error(`the probe failed (${String(err?.message ?? err).slice(0, 120)})`);
  }
}

/**
 * Android's Auto Backup round trip: the local transport, a backup, the app
 * uninstalled and the lane's APK installed again (not launched), then what
 * was restored. The transport selected before is put back whatever happens.
 * A failing backup, uninstall or install stops the steps after it.
 */
async function backupRestore(step, ctx, run, done, error) {
  const lines = [];
  const list = listTransportsCommand(ctx);
  const before = await run(list.cmd, list.args, { timeoutMs: list.timeoutMs });
  const previous = ran(before) && before.code === 0 ? selectedTransport(before.stdout) : null;
  let failed = null;
  try {
    const steps = probeCommands(step, ctx);
    for (const [i, c] of steps.entries()) {
      const inspection = c.label.startsWith("ls ");
      const { r, text } = inspection
        ? await inspect(c, ctx, run)
        : { r: await run(c.cmd, c.args, { timeoutMs: c.timeoutMs }), text: null };
      const out = String(text ?? r?.stdout ?? "").trim();
      lines.push(`${c.label}: ${exitText(r)}`, ...(out ? [out] : []));
      if (!inspection && (!ran(r) || r.code !== 0)) {
        failed = `${c.label} ${exitText(r)}`;
        const left = steps.slice(i + 1).map((x) => x.label);
        if (left.length) lines.push(`not run: ${left.join(", ")}`);
        break;
      }
    }
  } finally {
    if (previous && previous !== LOCAL_TRANSPORT) {
      const c = restoreTransportCommand(ctx, previous);
      const r = await run(c.cmd, c.args, { timeoutMs: c.timeoutMs });
      lines.push(`${c.label}: ${exitText(r)}`);
    } else if (!previous) {
      lines.push("the previous transport couldn't be read; left on the local transport");
    }
  }
  if (failed) return error(failed, lines.join("\n"));
  return done({ text: lines.join("\n"), count: null });
}
