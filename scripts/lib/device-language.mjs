// The device lane's language (ADR-0106): the lane's flows and sign-in helpers
// match English texts, and the apps follow the device's language.
//
//   - iOS: `simctl erase` gives a simulator the host's languages, so on a
//     Polish Mac the app opens in Polish. setSimLanguage writes English into
//     the simulator's global preferences between the erase and the boot, so
//     the whole system starts in English, its dialogs included.
//   - Android: the emulator doesn't take the host's language. It is only read.
//   - Both: languageNote reads the booted device's language back, and
//     signInFailureLine says when the app itself is showing Polish.

import path from "node:path";

export const DEVICE_LANGUAGE = "en-US";
const DEVICE_LOCALE = "en_US";
const PLUTIL = "/usr/bin/plutil";
const GLOBAL_PREFERENCES = "Library/Preferences/.GlobalPreferences.plist";

export const LANGUAGE_CHECK_FILE = ".device-lane-language.yaml";
// The check waits 5 s for a text, plus Maestro's own start. A hung Maestro must
// not cost a whole flow timeout on top of the sign-in's.
export const LANGUAGE_CHECK_MS = 2 * 60_000;
export const SIGN_IN_FAILED = "the lane's sign-in before this flow failed";
// What the app shows in Polish where the sign-in looks for "Log In" and
// "Notebooks" (auth.loginTitle and notebooks.title in @drafto/shared's
// catalogue). Android's tab is the bare title, iOS adds ", karta, 1 z 3".
export const POLISH_TEXTS = Object.freeze(["Logowanie", "Notatniki"]);

/**
 * English as the only language of the shut-down simulator whose data is at
 * <dataPath> (`simctl list devices -j`). <exec>(cmd, args) resolves to
 * {code, timedOut}. Returns null when set, else why not.
 */
export async function setSimLanguage(exec, { udid, dataPath }) {
  if (
    typeof dataPath !== "string" ||
    !path.isAbsolute(dataPath) ||
    !dataPath.endsWith(`/${udid}/data`)
  ) {
    return "simctl gave no data path";
  }
  const file = path.join(dataPath, GLOBAL_PREFERENCES);
  for (const [key, ...value] of [
    ["AppleLanguages", "-json", JSON.stringify([DEVICE_LANGUAGE])],
    ["AppleLocale", "-string", DEVICE_LOCALE],
  ]) {
    const r = await exec(PLUTIL, ["-replace", key, ...value, file]);
    if (r.code !== 0 || r.timedOut) return `plutil couldn't set ${key}`;
  }
  return null;
}

/** The first language tag in `defaults read`'s array or a getprop value, or null. */
export function firstLanguageTag(text) {
  return (
    /(?<![A-Za-z0-9])[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*(?![A-Za-z0-9])/.exec(text ?? "")?.[0] ??
    null
  );
}

/** The booted device's language tag, or null when it can't be read. */
export async function readDeviceLanguage(exec, { platform, bins, deviceId }) {
  const read = async (cmd, args) => {
    const r = await exec(cmd, args);
    return r.code === 0 && !r.timedOut ? firstLanguageTag(r.stdout) : null;
  };
  if (platform === "ios") {
    return read(bins.xcrun, [
      "simctl",
      "spawn",
      deviceId,
      "defaults",
      "read",
      "-g",
      "AppleLanguages",
    ]);
  }
  // persist.sys.locale is empty until someone picks a language.
  const prop = (name) => read(bins.adb, ["-s", deviceId, "shell", "getprop", name]);
  return (await prop("persist.sys.locale")) ?? (await prop("ro.product.locale"));
}

/** A note for the platform's result when its device isn't in English, else null. */
export function languageNote(tag) {
  if (!tag || /^en(?:[-_]|$)/i.test(tag)) return null;
  return `the device's language is ${tag}, not English; the flows match English texts`;
}

/** Passes only when the app shows Polish. No launch and no account: it reads the screen as it is. */
export function polishCheckYaml() {
  return [
    "appId: eu.drafto.mobile",
    "---",
    "# Written by the factory's device lane (device-language.mjs) after a failed",
    "# sign-in: is the app in Polish?",
    "- extendedWaitUntil:",
    `    visible: "(${POLISH_TEXTS.join("|")}).*"`,
    "    timeout: 5000",
    "",
  ].join("\n");
}

/**
 * The failure line for a sign-in that failed, shared by the repo flows and a
 * scenario's runs: the step it stopped at when known (<detail>,
 * device-sign-in.mjs signInFailureDetail), then whether the app is in Polish.
 * <run>(file) runs the check flow written to <file> on the device, for at most
 * LANGUAGE_CHECK_MS, and resolves to Maestro's {code, timedOut}. After a
 * sign-in that <timedOut> nothing runs: a Maestro or a device that hangs would
 * hang the check too. A check file that can't be written is logged (<log>) and
 * costs only the check, never the failure line. What <run> throws (a stop)
 * goes through.
 */
export async function signInFailureLine({ detail = null, fs, file, run, log, timedOut }) {
  const line = detail ? `${SIGN_IN_FAILED}: ${detail}` : SIGN_IN_FAILED;
  if (timedOut) return line;
  try {
    fs.writeFileSync(file, polishCheckYaml(), { mode: 0o600 });
  } catch (err) {
    log(`language check skipped: its flow couldn't be written (${err.code ?? err.message})`);
    return line;
  }
  const r = await run(file);
  return r.code === 0 && !r.timedOut
    ? `${line}${detail ? ";" : ":"} the app is in Polish, not English`
    : line;
}
