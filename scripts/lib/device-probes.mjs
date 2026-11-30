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
//     inside the app's data container and realpath-checked to stay there. On
//     Android `run-as` holds it to the app's uid; the `su` fallback a
//     release build needs is used only on a path whose real path is exactly
//     the app's data dir joined with it (suTarget: no symlink on the way);
//   - every command is an argv array (never a host shell string). Android's
//     `adb shell` joins its words for the device's sh, which is why a path
//     may only hold characters that sh treats as plain text;
//   - what comes back is filtered like the lane's other text (emails
//     redacted, the secret scan, capped at PROBE_OUTPUT_MAX) before the
//     session or a report sees it;
//   - a harness failure is never an answer: on Android a listing counts
//     only when `find`/`ls` exited 0, or exited non-zero printing only its
//     own "No such file or directory" for the probed path. An adb drop (exit
//     1, nothing on stdout), a run-as or find error, or a `su` readlink that
//     fails for any reason `ls -d` doesn't confirm as a missing path is ERROR
//     or "unavailable: …", so `absent` and `countAtMost` never pass on an
//     output that listed nothing (inspectionProblem, suTarget);
//   - `xattr` lists attribute names only, never their values;
//   - a probe's verdict is taken on its whole output (emails redacted), not
//     on the capped excerpt, and an output the secret scan matches gives no
//     verdict and no count at all (ERROR, withheld): a session can't use
//     `expect` or a count to test for a string it isn't shown;
//   - Android's `log` reads only the app's own lines (its tags, its pid),
//     never other processes';
//   - `backup-restore` puts the app back: a reinstall that fails is tried
//     again, uncapped, and the result says when the app is still missing
//     (appMissing), so the supervisor stops using the device.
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
// An iOS listing walks at most this many entries; past it there's no verdict.
export const MAX_WALK_ENTRIES = 20_000;
const MAX_LOG_LINES = 5;
// A probe's detail (its verdict, or why it failed): filtered like its output.
const PROBE_DETAIL_MAX = 400;
const MAX_COUNT = 100_000;
const QUICK_MS = 30_000;
const MINUTE_MS = 60_000;
const INSTALL_MS = 5 * MINUTE_MS;
// A backup round trip isn't started with less of a session left than its
// planned steps' timeouts add up to (30 s + 30 s + 3 min of bmgr, a 2-minute
// uninstall, a 5-minute install, two 30 s listings). The recovery reinstall
// after a failed install isn't in it: like the install it is never cut short,
// so it can run up to INSTALL_MS past the session's deadline (see
// backupRestore). Putting the app back comes before the cap.
export const BACKUP_RESTORE_MIN_MS = 12 * MINUTE_MS;
// The app's React Native log tags on Android: its JavaScript (console.*)
// and React Native's own. Any of the app's processes in the sequence wrote
// them; the current process's other lines come by its pid.
export const ANDROID_LOG_TAGS = Object.freeze(["ReactNativeJS", "ReactNative"]);
export const NO_SUCH_FILE = "No such file or directory";

// counts: whether the probe has a count for countAtLeast / countAtMost.
const PROBES = Object.freeze({
  files: { platforms: ["ios", "android"], needs: "path", counts: true },
  xattr: { platforms: ["ios"], needs: "path", counts: true },
  log: { platforms: ["ios", "android"], needs: "text", counts: true },
  "backup-restore": { platforms: ["android"], needs: null, counts: false },
});
const STEP_KEYS = Object.freeze(["probe", "path", "text", "expect", "label"]);
const EXPECT_TEXT_KEYS = Object.freeze(["contains", "absent"]);
const EXPECT_COUNT_KEYS = Object.freeze(["countAtLeast", "countAtMost"]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Control, format (bidi overrides and isolates, zero-width characters),
// unassigned, private-use and surrogate code points, and line and paragraph
// separators: none of them is printable text, and a label or an expected
// text goes into the PR's report, where a bidi override would reorder the
// supervisor's status after it.
export const UNPRINTABLE_RE = /[\p{C}\p{Zl}\p{Zp}]/u;

/** Why <s> isn't a usable probe text (1..80 printable characters, one line), or null. */
export function textProblem(s, what = "text") {
  if (typeof s !== "string") return `${what} must be a string`;
  if (s.length < 1 || s.length > PROBE_TEXT_MAX) {
    return `${what} must be 1 to ${PROBE_TEXT_MAX} characters`;
  }
  if (UNPRINTABLE_RE.test(s)) {
    return `${what} must be printable, on one line (no control or format characters)`;
  }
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
  if (Object.hasOwn(step, "expect")) out.push(...expectProblems(step.expect, name, spec));
  return out;
}

function expectProblems(expect, name, spec) {
  if (!isPlainObject(expect) || Object.keys(expect).length === 0) {
    return ["`expect` must be a mapping of contains, absent, countAtLeast and countAtMost"];
  }
  const out = [];
  for (const [key, v] of Object.entries(expect)) {
    if (EXPECT_TEXT_KEYS.includes(key)) {
      const why = textProblem(v, `expect.${key}`);
      if (why) out.push(why);
    } else if (EXPECT_COUNT_KEYS.includes(key)) {
      if (!spec.counts) {
        out.push(`probe ${name} has no count: expect.${key} can't hold (use contains or absent)`);
      } else if (!Number.isInteger(v) || v < 0 || v > MAX_COUNT) {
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
      // The app's own lines since the sequence started: its React Native
      // tags (every process of the app in the sequence: a sign-in may have
      // restarted it), and the running process's other lines by its pid.
      // Never another process's log.
      return [
        adb(
          ctx,
          [
            "logcat",
            "-d",
            "-v",
            "brief",
            "-T",
            androidLogTime(ctx.startMs),
            "-s",
            ...ANDROID_LOG_TAGS.map((t) => `${t}:V`),
          ],
          MINUTE_MS,
          "logcat (app tags)",
        ),
        ...(ctx.pid
          ? [
              adb(
                ctx,
                [
                  "logcat",
                  "-d",
                  "-v",
                  "brief",
                  "-T",
                  androidLogTime(ctx.startMs),
                  "--pid",
                  String(ctx.pid),
                ],
                MINUTE_MS,
                "logcat (app pid)",
              ),
            ]
          : []),
      ];
    case "backup-restore":
      return [
        adb(ctx, ["shell", "bmgr", "transport", LOCAL_TRANSPORT], QUICK_MS, "bmgr transport"),
        adb(ctx, ["shell", "bmgr", "enable", "true"], QUICK_MS, "bmgr enable"),
        adb(ctx, ["shell", "bmgr", "backupnow", APP_ID], 3 * MINUTE_MS, "bmgr backupnow"),
        adb(ctx, ["uninstall", APP_ID], 2 * MINUTE_MS, "uninstall"),
        // Installed, not launched: Auto Backup restores at install time.
        installCommand(ctx),
        runAs(ctx, ["ls", "shared_prefs"], "ls shared_prefs"),
        runAs(ctx, ["ls", "files"], "ls files"),
      ];
    default:
      return [];
  }
}

/** `adb install -r <the lane's APK>`: backup-restore's reinstall, and its recovery. */
export function installCommand(ctx, label = "install -r") {
  return adb(ctx, ["install", "-r", ctx.apk], INSTALL_MS, label);
}

/** `adb shell pidof eu.drafto.mobile`: the app's running process, for `log`. */
export function pidofCommand(ctx) {
  return adb(ctx, ["shell", "pidof", APP_ID], QUICK_MS, "pidof");
}

/** The first pid `pidof` printed, or null (the app isn't running). */
export function parsePid(text) {
  const m = /^\s*([1-9][0-9]{0,9})\b/.exec(String(text ?? ""));
  return m ? Number(m[1]) : null;
}

// A `logcat -v brief` line's pid: `W/ReactNativeJS( 1234): …`.
function briefPid(line) {
  const m = /^[A-Z]\/[^(]*\(\s*(\d+)\)/.exec(line);
  return m ? Number(m[1]) : null;
}

/**
 * What a bmgr step's output says went wrong, or null when it reports
 * success. bmgr prints its outcome and exits 0 either way ("Unknown transport
 * '…' specified; no changes made.", "Backup finished with result: Transport
 * error"), so its exit status alone proves nothing.
 */
export function bmgrProblem(label, stdout) {
  const t = String(stdout ?? "");
  const said = () => {
    const line = t
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return line ? ` (${line.slice(0, 120)})` : " (no output)";
  };
  if (label === "bmgr transport") {
    if (/unknown transport|no changes made/i.test(t) || !/selected transport/i.test(t)) {
      return `bmgr transport didn't select the local transport${said()}`;
    }
  } else if (label === "bmgr enable") {
    if (/\bdisabled\b/i.test(t) || !/\benabled\b/i.test(t)) {
      return `bmgr enable didn't enable the Backup Manager${said()}`;
    }
  } else if (label === "bmgr backupnow") {
    const pkg = new RegExp(`Package ${APP_ID.replace(/\./g, "\\.")} with result: Success\\b`);
    if (!pkg.test(t) || !/Backup finished with result: Success\b/.test(t)) {
      const bad = t
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /result:/i.test(l) && !/: Success\b/.test(l));
      return `bmgr backupnow didn't report a successful backup${bad ? ` (${bad.slice(0, 120)})` : said()}`;
    }
  }
  return null;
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

/**
 * Why the restore of <transport> didn't work, or null when bmgr says it
 * selected exactly <transport> ("Selected transport <name>", maybe followed by
 * "(formerly …)"). bmgr exits 0 on "Unknown transport '…' specified; no
 * changes made." too, so the exit status alone proves nothing.
 */
export function restoreProblem(r, transport) {
  const t = String(r?.stdout ?? "");
  const why = (s) => `the backup transport ${transport} wasn't put back (${s})`;
  if (!ran(r) || r.code !== 0) return why(`bmgr transport ${exitText(r)}`);
  const m = /^\s*Selected transport (\S+)/im.exec(t);
  if (/unknown transport|no changes made/i.test(t) || !m || m[1] !== transport) {
    const line = outputLines(t)[0];
    return why(line ? line.slice(0, 120) : "no output");
  }
  return null;
}

// A release build isn't debuggable, and `run-as` refuses it. The lane's AVD
// is a google_apis image, whose `su` runs a command as root: the same fixed
// inspection, on the app's own data dir. Root isn't held to the app's uid the
// way run-as is, and the kernel follows a symlink anywhere in a path, so the
// path is first resolved as root (`readlink -f`) and used only when its real
// path is exactly the app's (real) data dir joined with it: no component of
// it is a symlink, and it can't lead out (suTarget).
function isNotDebuggable(text) {
  return /not debuggable/i.test(String(text ?? ""));
}

/** The inspection's words (after `run-as <app>`, before `2>&1`) and their one path's index. */
function suWords(command) {
  const i = command.args.indexOf("run-as");
  if (i === -1) return null;
  const words = command.args.slice(i + 2, -1);
  const pathAt = words[0] === "find" || words[0] === "ls" ? 1 : -1;
  return pathAt === -1 ? null : { words, pathAt };
}

/** `adb shell su 0 readlink -f <abs>`: <abs>'s real path on the device, as root. */
export function suRealpathCommand(ctx, abs) {
  return adb(ctx, ["shell", "su", "0", "readlink", "-f", abs], QUICK_MS, "readlink -f (su)");
}

/**
 * `adb shell su 0 ls -d <abs> 2>&1`: asked only after `readlink -f <abs>`
 * failed, for ls's own "No such file or directory" (readlink -f fails
 * silently, exactly like adb does when the device drops).
 */
export function suMissingCommand(ctx, abs) {
  return adb(ctx, ["shell", "su", "0", "ls", "-d", abs, "2>&1"], QUICK_MS, "ls -d (su)");
}

/**
 * {real} (an absolute path on one line, exit 0); {failed: code} when it
 * exited non-zero with nothing on stdout, which is readlink -f on a path
 * whose parent is missing, or adb failing (device offline, no device): the
 * caller tells them apart; {error} for anything else (a timeout, a 127, an
 * odd output).
 */
async function suRealpath(ctx, exec, abs) {
  const c = suRealpathCommand(ctx, abs);
  const r = await exec(c.cmd, c.args, { timeoutMs: c.timeoutMs });
  const out = String(r?.stdout ?? "").trim();
  if (!ran(r)) return { error: `${c.label} ${exitText(r)}` };
  if (r.code === 0 && out.startsWith("/") && !/[\r\n]/.test(out)) return { real: out };
  if (r.code !== 0 && out === "") return { failed: r.code };
  return { error: `${c.label} ${exitText(r)} with an unexpected output` };
}

/**
 * Where root may look for <rel> (a validated probe path): {dataDir, real}
 * when <rel>'s real path is exactly <dataDir>/<rel>; {missing} when it
 * doesn't exist: readlink -f failed and `ls -d` then said so itself;
 * {refused} when it leads through a symlink or out of the data dir;
 * {unavailable} when su can't resolve the data dir, or a failure (a timeout,
 * an adb error) leaves it unknown whether <rel> exists. A harness failure is
 * never evidence that a path is missing.
 */
export async function suTarget(ctx, exec, rel) {
  const d = await suRealpath(ctx, exec, ANDROID_DATA_DIR);
  if (!d.real) {
    const why = d.error ?? `readlink -f (su) exited ${d.failed}`;
    return { unavailable: `su couldn't resolve the app's data dir (${why})` };
  }
  const dataDir = d.real;
  const abs = `${ANDROID_DATA_DIR}/${rel}`;
  const p = await suRealpath(ctx, exec, abs);
  if (p.error) return { unavailable: `su couldn't resolve ${rel} (${p.error})` };
  if (p.failed != null) {
    const c = suMissingCommand(ctx, abs);
    const r = await exec(c.cmd, c.args, { timeoutMs: c.timeoutMs });
    const lines = outputLines(r?.stdout);
    if (ran(r) && r.code !== 0 && lines.length === 1 && isMissingLine(lines[0], "ls", abs)) {
      return { missing: true };
    }
    const shown = lines.length ? "" : " with no output";
    return {
      unavailable: `su couldn't resolve ${rel} (readlink -f exited ${p.failed}; ${c.label} ${exitText(r)}${shown})`,
    };
  }
  if (p.real !== `${dataDir}/${rel}`) {
    return { refused: `${rel} leads through a symlink or out of the app's data dir; not listed` };
  }
  return { dataDir, real: p.real };
}

function outputLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** <line> is <tool>'s own "No such file or directory" for <p> (toybox, or GNU's quoted form). */
export function isMissingLine(line, tool, p) {
  const re = new RegExp(`^${escapeRe(tool)}: ['‘"]?${escapeRe(p)}['’"]?: ${NO_SUCH_FILE}$`);
  return re.test(String(line).trim());
}

/**
 * Why an inspection's result (`find`/`ls` on <rel>, after stripDataDir) is
 * neither a listing nor a missing path, or null when it is one of them:
 *   - exit 0 is a listing; `find` always prints its start path, so a find
 *     that doesn't wasn't the one that ran;
 *   - a non-zero exit is a missing path only when every line it printed is
 *     the tool's own "No such file or directory" for <rel>. adb's own
 *     failures (device offline, no device) exit 1 with stdout empty, and
 *     run-as's or find's other errors (unknown package, Permission denied)
 *     aren't a listing: neither may read as an empty one, or an `absent`
 *     or `countAtMost` check would pass on nothing.
 */
export function inspectionProblem(r, text, tool, rel) {
  if (!ran(r)) return `${tool} ${rel} ${exitText(r)}`;
  const lines = outputLines(text);
  if (r.code === 0) {
    if (tool === "find" && !lines.includes(rel)) return `find ${rel} printed no listing of it`;
    return null;
  }
  if (lines.length && lines.every((l) => isMissingLine(l, tool, rel))) return null;
  return `${tool} ${rel} ${exitText(r)}${lines.length ? "" : " with no output"}`;
}

function stripDataDir(text, dataDir = ANDROID_DATA_DIR) {
  let t = String(text ?? "");
  for (const d of new Set([dataDir, ANDROID_DATA_DIR])) t = t.split(`${d}/`).join("");
  return t;
}

// ── the iOS container ───────────────────────────────────────────────────────

function safeRealpath(fs, p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// The errors that say a path isn't there: a component is missing (ENOENT)
// or isn't a directory (ENOTDIR). Anything else (EACCES, EPERM, EIO) leaves
// it unknown whether the path exists.
function isAbsent(err) {
  return err?.code === "ENOENT" || err?.code === "ENOTDIR";
}

function inside(abs, dir) {
  return abs === dir || abs.startsWith(`${dir}${path.sep}`);
}

/**
 * <rel> under the container <container> (already a real path), resolved:
 * {real} when it exists and its real path stays inside, {missing: true}
 * when it doesn't exist, {escape: true} when it leads out (a symlink), and
 * {error} when it can't be looked up (a directory on the way the supervisor
 * may not search): that is never read as a missing path.
 */
export function resolveInContainer(fs, container, rel) {
  const joined = path.join(container, rel);
  if (!inside(joined, container)) return { escape: true };
  let real;
  try {
    real = fs.realpathSync(joined);
  } catch (err) {
    // ELOOP: a symlink loop, which lstat below reads as a link (a way out).
    if (!isAbsent(err) && err?.code !== "ELOOP") {
      return { error: `${rel} couldn't be looked up (${err?.code ?? "error"}); no verdict` };
    }
    // A dangling symlink is still a way out: check what exists of the path.
    try {
      fs.lstatSync(joined);
    } catch (err2) {
      if (isAbsent(err2)) return { missing: true };
      return { error: `${rel} couldn't be looked up (${err2?.code ?? "error"}); no verdict` };
    }
    return { escape: true };
  }
  return inside(real, container) ? { real } : { escape: true };
}

/**
 * The entries under <real> (depth ≤ 3), as paths relative to <container>:
 * `name/` for a directory, `name <bytes>` for a file, `name -> (link)` for a
 * symlink (never followed). {text, count, verdictText}: <text> shows the
 * first MAX_LIST_ENTRIES entries, while <count> and <verdictText> (what
 * `expect` reads) hold every one, as Android's uncapped `find` does. A tree
 * of more than MAX_WALK_ENTRIES entries isn't walked to the end: {tooMany}.
 * A directory that can't be read, or an entry that can't be stat'ed for any
 * reason but being gone, leaves the listing incomplete: {incomplete} and no
 * count or verdict, never a shorter listing. An entry that disappeared
 * between readdir and lstat (ENOENT) is simply no longer there, and isn't
 * listed: the listing is still what exists.
 */
export function listInside(fs, container, real) {
  const lines = [];
  let count = 0;
  let tooMany = false;
  let incomplete = null;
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
    } catch (err) {
      incomplete ??= `${rel(dir)} couldn't be read (${err?.code ?? "error"})`;
      return;
    }
    for (const n of names) {
      if (tooMany || incomplete) return;
      const p = path.join(dir, n);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        incomplete ??= `${rel(p)} couldn't be read (${err?.code ?? "error"})`;
        return;
      }
      if (count >= MAX_WALK_ENTRIES) {
        tooMany = true;
        return;
      }
      count += 1;
      lines.push(describe(p, st));
      if (st.isDirectory() && depth < MAX_LIST_DEPTH) walk(p, depth + 1);
    }
  };
  if (top.isDirectory()) walk(real, 1);
  if (tooMany) return { tooMany: true, count: null, text: "", verdictText: "" };
  if (incomplete) return { incomplete, count: null, text: "", verdictText: "" };
  const shown = lines.slice(0, MAX_LIST_ENTRIES + 1);
  // Second, so the 4 KB cap never cuts it off.
  if (count > MAX_LIST_ENTRIES) {
    shown.splice(1, 0, `… (first ${MAX_LIST_ENTRIES} of ${count} entries shown)`);
  }
  return { text: shown.join("\n"), count, verdictText: lines.join("\n") };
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
  const t = normaliseLaneText(text);
  const hits = laneSecretHits(t, secrets);
  if (hits.length) return withheldText(hits);
  return capText(t, max);
}

/** Lane text with emails redacted and control characters (but newlines and tabs) blanked. */
export function normaliseLaneText(text) {
  return String(text ?? "")
    .replace(EMAIL_RE, "[email]")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .trim();
}

/** The lane's secret scan (with the device account's password) of normalised text. */
export function laneSecretHits(t, secrets = {}) {
  const pw = secrets.password;
  const hits = scanLaneText(t, { devicePassword: typeof pw === "string" ? pw : "" });
  if (typeof pw === "string" && pw.length >= 4 && t.includes(pw)) hits.push("password");
  return [...new Set(hits)];
}

function withheldText(hits) {
  return `[withheld: matched ${hits.join(", ")}]`;
}

function capText(t, max) {
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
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
 * The iOS data container's real path, resolved for each probe: a flow step
 * that clears the app's state (`launchApp: clearState`, the clean sign-in)
 * makes Maestro reinstall the app, which gives it a new container. null when
 * simctl can't name a directory.
 */
async function iosContainer(ctx, { exec, fs }) {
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
  return ok ? real : null;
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

/**
 * One inspection command, with the `su` fallback for a non-debuggable app:
 * {r, text}, plus {refused} or {unavailable} when root may not, or can't,
 * look (suTarget), or {problem} when what came back is neither a listing
 * nor the tool's own "No such file or directory" (inspectionProblem). A
 * path whose parent is missing reads as that "No such file or directory".
 */
async function inspect(command, ctx, exec) {
  const sw = suWords(command);
  const [tool, rel] = sw ? [sw.words[0], sw.words[sw.pathAt]] : [command.label, ""];
  const checked = (r, text) => {
    const problem = sw ? inspectionProblem(r, text, tool, rel) : null;
    return problem ? { r, text, problem } : { r, text };
  };
  const r = await exec(command.cmd, command.args, { timeoutMs: command.timeoutMs });
  const text = String(r?.stdout ?? "");
  if (!ran(r) || !sw || !isNotDebuggable(text)) return checked(r, text);
  const at = await suTarget(ctx, exec, rel);
  if (at.unavailable) return { r, text, unavailable: at.unavailable };
  if (at.refused) return { r, text, refused: at.refused };
  if (at.missing) {
    return { r: { code: 1, stdout: "" }, text: `${tool}: ${rel}: ${NO_SUCH_FILE}` };
  }
  const words = [...sw.words];
  words[sw.pathAt] = at.real;
  const su = adb(
    ctx,
    ["shell", "su", "0", ...words, "2>&1"],
    command.timeoutMs,
    `${command.label} (su)`,
  );
  const sr = await exec(su.cmd, su.args, { timeoutMs: su.timeoutMs });
  return checked(sr, stripDataDir(sr?.stdout ?? "", at.dataDir));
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
 * | ERROR, detail, output (filtered), excerpt, count}, plus appMissing: true
 * when backup-restore left the app uninstalled. Never throws.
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
  // <raw>: {text (what is shown), count, scan? (more text the secret scan
  // covers), verdictText? (what `expect` reads, when it isn't <text>)}. The
  // verdict reads the whole normalised text, never the capped excerpt, and a
  // scan hit gives neither a verdict nor a count.
  // A detail can carry a tool's own words (bmgrProblem quotes bmgr's output):
  // it goes through the same filter as the output before the scenario log, a
  // device-run answer or a report sees it.
  const cleanDetail = (d) => filterLaneText(d, secrets, PROBE_DETAIL_MAX);
  const done = (raw, extra = {}) => {
    const shown = normaliseLaneText(raw.text);
    const hits = laneSecretHits(
      raw.scan == null ? shown : `${shown}\n${normaliseLaneText(raw.scan)}`,
      secrets,
    );
    if (hits.length) {
      const output = withheldText(hits);
      return {
        status: "ERROR",
        detail: "the output matched the secret scan and is withheld; no verdict",
        output,
        excerpt: probeExcerpt(output),
        count: null,
        ...extra,
      };
    }
    const verdictText = raw.verdictText == null ? shown : normaliseLaneText(raw.verdictText);
    const verdict = evaluateExpect({ text: verdictText, count: raw.count ?? null }, step.expect);
    const output = capText(shown, PROBE_OUTPUT_MAX);
    return {
      status: verdict.pass ? "PASS" : "FAIL",
      detail: cleanDetail(verdict.detail),
      output,
      excerpt: probeExcerpt(output),
      count: raw.count ?? null,
      ...extra,
    };
  };
  const error = (detail, text = "", extra = {}) => {
    const output = filterProbeOutput(text, secrets);
    return {
      status: "ERROR",
      detail: cleanDetail(detail),
      output,
      excerpt: probeExcerpt(output),
      count: null,
      ...extra,
    };
  };
  try {
    if (validateProbe(step, ctx.platform).length) return error("the probe isn't valid here");
    if (step.probe === "files" || step.probe === "xattr") {
      if (ctx.platform === "ios") {
        const container = await iosContainer(ctx, { exec: run, fs });
        if (!container) return error("simctl couldn't name the app's data container");
        const at = resolveInContainer(fs, container, step.path);
        if (at.error) return error(at.error);
        if (at.escape) return error(`${step.path} leads out of the app's data container`);
        if (at.missing) return done({ text: `${step.path}: ${NO_SUCH_FILE}`, count: 0 });
        if (step.probe === "files") {
          const list = listInside(fs, container, at.real);
          if (list.tooMany) {
            return error(`more than ${MAX_WALK_ENTRIES} entries under ${step.path}; no verdict`);
          }
          if (list.incomplete) return error(`${list.incomplete}; no verdict`);
          // Every entry is secret-scanned, not only the ones shown.
          return done({ ...list, scan: list.verdictText });
        }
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
      const { text, refused, unavailable, problem } = await inspect(c, ctx, run);
      if (refused) return error(refused);
      if (unavailable) return error(`unavailable: ${unavailable}`, text);
      if (problem) return error(problem, text);
      return done({ text: text.trim() || "(empty)", count: findCount(text, step.path) });
    }
    if (step.probe === "log") {
      const logLines = await appLogLines(ctx, run);
      if (logLines.error) return error(logLines.error);
      // Only the matching lines are shown. The whole app log is scanned, so
      // whether the output is withheld never depends on <text>. <text> is
      // matched against each line as the session would see it (emails
      // redacted, control characters blanked), never the raw line: a count
      // or `expect` on the raw line would let a session guess, a character
      // at a time, an address it is only ever shown as [email].
      const hits = logLines.lines
        .map((l) => normaliseLaneText(l))
        .filter((l) => l.includes(step.text));
      const text = [
        `${hits.length} matching line${hits.length === 1 ? "" : "s"}`,
        ...hits.slice(0, MAX_LOG_LINES),
      ].join("\n");
      return done({
        text,
        count: hits.length,
        scan: logLines.lines.join("\n"),
        verdictText: hits.join("\n"),
      });
    }
    if (step.probe === "backup-restore") {
      return await backupRestore(step, ctx, { run, exec }, done, error);
    }
    return error("unknown probe");
  } catch (err) {
    return error(`the probe failed (${String(err?.message ?? err).slice(0, 120)})`);
  }
}

/**
 * The app's log lines since the sequence started: {lines} or {error}. iOS:
 * `log show` for the app's process. Android: the app's React Native tags (any
 * of its processes), and the running process's other lines by its pid.
 */
async function appLogLines(ctx, run) {
  const split = (t) =>
    String(t ?? "")
      .split(/\r?\n/)
      .filter((l) => l.trim());
  if (ctx.platform === "ios") {
    const [c] = probeCommands(
      { probe: "log" },
      {
        ...ctx,
        processName: await iosProcessName(ctx, { exec: run }),
      },
    );
    const r = await run(c.cmd, c.args, { timeoutMs: c.timeoutMs });
    if (!ran(r) || r.code !== 0) return { error: `${c.label} ${exitText(r)}` };
    return { lines: split(r.stdout) };
  }
  const p = pidofCommand(ctx);
  const pr = await run(p.cmd, p.args, { timeoutMs: p.timeoutMs });
  // Only pidof's own "no such process" (exit 1, nothing printed) means the app
  // isn't running. A timeout, a 127 or an odd output leaves it unknown, and
  // the tags alone would miss the running process's native lines.
  let pid = null;
  if (ran(pr) && pr.code === 0) {
    pid = parsePid(pr.stdout);
    if (!pid) return { error: `${p.label} printed no pid` };
  } else if (!(ran(pr) && pr.code === 1 && String(pr.stdout ?? "").trim() === "")) {
    return { error: `${p.label} ${exitText(pr)}` };
  }
  const [tags, byPid] = probeCommands({ probe: "log" }, { ...ctx, pid });
  const tr = await run(tags.cmd, tags.args, { timeoutMs: tags.timeoutMs });
  if (!ran(tr) || tr.code !== 0) return { error: `${tags.label} ${exitText(tr)}` };
  // The running process's tagged lines come with its pid lines below.
  const lines = split(tr.stdout).filter((l) => !pid || briefPid(l) !== pid);
  if (byPid) {
    const r = await run(byPid.cmd, byPid.args, { timeoutMs: byPid.timeoutMs });
    if (!ran(r) || r.code !== 0) return { error: `${byPid.label} ${exitText(r)}` };
    lines.push(...split(r.stdout).filter((l) => briefPid(l) === pid));
  }
  return { lines };
}

/**
 * Android's Auto Backup round trip: the local transport, a backup, the app
 * uninstalled and the lane's APK installed again (not launched), then what
 * was restored. It doesn't start unless `bmgr list transports` names the
 * transport selected now, since that is what it puts back. Whatever happens:
 *   - the transport selected before is put back, and a restore bmgr doesn't
 *     confirm is an ERROR (after the probe's own failure, if it had one);
 *   - once the uninstall has started, the app is installed again: the
 *     uninstall and the install are never cut short by the session's cap
 *     (the round trip isn't started without BACKUP_RESTORE_MIN_MS of it
 *     left), and an install that fails is tried once more, also to its own
 *     timeout: that recovery can end up to INSTALL_MS past the session's
 *     deadline, which BACKUP_RESTORE_MIN_MS doesn't reserve. If the app is
 *     still missing the result carries appMissing, and the supervisor runs
 *     nothing more on the device until it is back.
 * A bmgr step counts as failed when its output doesn't report success (it
 * exits 0 either way). A failing step stops the steps after it, and so does a
 * listing that containment refused, failed, or left unknown: none of them is
 * a listing.
 */
async function backupRestore(step, ctx, { run, exec }, done, error) {
  if (ctx.deadlineMs != null && ctx.nowMs && ctx.deadlineMs - ctx.nowMs() < BACKUP_RESTORE_MIN_MS) {
    return error(
      `unavailable: less than ${BACKUP_RESTORE_MIN_MS / MINUTE_MS} minutes of the session are left for a backup round trip`,
    );
  }
  const lines = [];
  const list = listTransportsCommand(ctx);
  const before = await run(list.cmd, list.args, { timeoutMs: list.timeoutMs });
  const previous = ran(before) && before.code === 0 ? selectedTransport(before.stdout) : null;
  // Nothing is changed while it's unknown what to put back.
  if (!previous) {
    return error(
      `unavailable: ${list.label} ${exitText(before)} without naming the selected transport; nothing was changed`,
      before?.stdout,
    );
  }
  let failed = null;
  let uninstallStarted = false;
  let installed = false;
  let cleanup = null;
  try {
    const steps = probeCommands(step, ctx);
    for (const [i, c] of steps.entries()) {
      const inspection = c.label.startsWith("ls ");
      const reinstalling = c.label === "uninstall" || c.label === "install -r";
      if (c.label === "uninstall") uninstallStarted = true;
      // The uninstall and the install run to their own timeouts, never the
      // session's cap: cut short, they'd leave the device with no app.
      const runner = reinstalling ? exec : run;
      const { r, text, refused, unavailable, problem } = inspection
        ? await inspect(c, ctx, run)
        : { r: await runner(c.cmd, c.args, { timeoutMs: c.timeoutMs }), text: null };
      const out = String(
        refused ?? (unavailable ? `unavailable: ${unavailable}` : (text ?? r?.stdout ?? "")),
      ).trim();
      lines.push(`${c.label}: ${exitText(r)}`, ...(out ? [out] : []));
      let why = null;
      if (!inspection && (!ran(r) || r.code !== 0)) why = `${c.label} ${exitText(r)}`;
      // A listing that never came back, or that containment refused, isn't
      // an empty one.
      else if (refused) why = refused;
      else if (unavailable) why = `unavailable: ${unavailable}`;
      else if (problem) why = problem;
      else if (c.label.startsWith("bmgr ")) why = bmgrProblem(c.label, r?.stdout);
      if (c.label === "install -r" && !why) installed = true;
      if (why) {
        failed = why;
        const left = steps.slice(i + 1).map((x) => x.label);
        if (left.length) lines.push(`not run: ${left.join(", ")}`);
        break;
      }
    }
  } catch (err) {
    // Caught here, not by runProbe: the result must still say whether the
    // app is installed.
    failed = `the probe failed (${String(err?.message ?? err).slice(0, 120)})`;
  } finally {
    if (uninstallStarted && !installed) installed = await reinstall(ctx, exec, lines);
    if (previous !== LOCAL_TRANSPORT) {
      const c = restoreTransportCommand(ctx, previous);
      try {
        const r = await run(c.cmd, c.args, { timeoutMs: c.timeoutMs });
        const said = String(r?.stdout ?? "").trim();
        lines.push(`${c.label}: ${exitText(r)}`, ...(said ? [said] : []));
        cleanup = restoreProblem(r, previous);
      } catch (err) {
        lines.push(`${c.label}: failed (${String(err?.message ?? err).slice(0, 80)})`);
        cleanup = `the backup transport ${previous} wasn't put back (${c.label} failed)`;
      }
    }
  }
  const extra = uninstallStarted && !installed ? { appMissing: true } : {};
  if (extra.appMissing) {
    failed = `${failed ?? "the reinstall failed"}; the app is no longer installed`;
  }
  // The probe's own failure comes first; a restore that didn't work is said too.
  if (cleanup) failed = failed ? `${failed}; also ${cleanup}` : cleanup;
  if (failed) return error(failed, lines.join("\n"), extra);
  return done({ text: lines.join("\n"), count: null });
}

/**
 * The lane's APK installed again after a failed or interrupted reinstall:
 * one more `install -r`, to its own timeout. true when it worked. Never
 * throws; adds its line to <lines>.
 */
export async function reinstall(ctx, exec, lines = []) {
  const c = installCommand(ctx, "install -r (recovery)");
  try {
    const r = await exec(c.cmd, c.args, { timeoutMs: c.timeoutMs });
    lines.push(`${c.label}: ${exitText(r)}`);
    return ran(r) && r.code === 0;
  } catch (err) {
    lines.push(`${c.label}: failed (${String(err?.message ?? err).slice(0, 80)})`);
    return false;
  }
}
