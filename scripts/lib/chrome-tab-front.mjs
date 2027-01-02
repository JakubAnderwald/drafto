// Brings one Chrome tab to the front of its window, for the browser guard's
// PostToolUse hook (browser-guard.mjs) after a resize_window. ADR-0122.
//
// Why this exists: Chrome resizes only the tab in front of its window. A
// background tab keeps the size it had when it was last in front, though the
// extension still reports it as visible, and tabs_create_mcp and navigate don't
// bring a tab to the front. Once a tab is in front it takes the window's size
// at once and follows every later resize. So after a resize_window on a tab
// the runner owns, the guard fronts that tab here, and the runner then checks
// the width (factory-browser-prompt.md).
//
// What it runs, and only this: /usr/bin/osascript with FRONT_TAB_SCRIPT, a
// fixed AppleScript, and the tab id as its only argument (`on run argv`). The
// id never goes into the script text, and an id that isn't 1-16 digits (and a
// safe integer) is refused before anything runs. The script:
//   - does nothing unless Google Chrome is already running (`is running`
//     doesn't launch an app), so it never starts Chrome;
//   - never calls `activate`, so Chrome doesn't come forward and keyboard
//     focus stays where it is; only the visible tab of one window changes;
//   - reads each window's tab ids in one call and sets `active tab index` on
//     the window that holds the wanted tab.
// Chrome's AppleScript tab ids are the extension's tabIds (measured for two
// tabs on the Mac mini, not documented). If that ever stops holding, the
// script finds nothing and returns not-found, and the runner falls back to a
// new tab. The ids are compared as numbers: they exceed AppleScript's integer
// range and arrive as reals, Chrome's dictionary declares them as text, and a
// real turned into text is locale-dependent ("1,264169916E+9").
//
// The first call from a new process raises macOS's Automation prompt ("… wants
// to control Google Chrome"). Under launchd nobody answers it, so the call
// runs into the timeout; once the prompt is declined, osascript fails with
// -1743. The runbook's "Resizing and the front tab" covers the one-time grant.
//
// Returns { ok: true, result: "fronted" | "not-found" | "chrome-not-running" }
// or { ok: false, reason: "automation-denied" | "timeout" | "osascript-failed" }.
// A refused tab id is "osascript-failed" too. Never throws: the guard's post
// hook carries this out after the state is written, and a failure here only
// gets logged.

import { execFileSync as nodeExecFileSync } from "node:child_process";

export const OSASCRIPT = "/usr/bin/osascript";

// Well inside the post hook's 15-second timeout.
export const FRONT_TIMEOUT_MS = 5000;

export const FRONT_TAB_SCRIPT = `on run argv
	set wanted to (item 1 of argv) as number
	if application "Google Chrome" is running then
		tell application "Google Chrome"
			repeat with w in windows
				set ids to id of every tab of w
				repeat with i from 1 to count of ids
					set hit to false
					try
						set hit to ((item i of ids) as number) = wanted
					end try
					if hit then
						set active tab index of w to i
						return "fronted"
					end if
				end repeat
			end repeat
		end tell
		return "not-found"
	end if
	return "chrome-not-running"
end run`;

const RESULTS = new Set(["fronted", "not-found", "chrome-not-running"]);
const TAB_ID_RE = /^[0-9]{1,16}$/;

// The tab id as the digit string osascript receives, or null when it isn't a
// non-negative safe integer of 1-16 digits (as a number or a string).
function tabIdArg(tabId) {
  let s;
  if (typeof tabId === "number") {
    if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
    s = String(tabId);
  } else if (typeof tabId === "string") {
    s = tabId;
  } else {
    return null;
  }
  if (!TAB_ID_RE.test(s) || !Number.isSafeInteger(Number(s))) return null;
  return s;
}

function failureReason(err) {
  if (err === null || typeof err !== "object") return "osascript-failed";
  const text = [err.stderr, err.message]
    .map((v) => (typeof v === "string" ? v : Buffer.isBuffer(v) ? v.toString("utf8") : ""))
    .join("\n");
  if (/-1743\b/.test(text)) return "automation-denied";
  if (err.code === "ETIMEDOUT" || err.killed === true || typeof err.signal === "string") {
    return "timeout";
  }
  return "osascript-failed";
}

/**
 * Brings tab `tabId` to the front of its Chrome window. See the header for
 * what runs and what each result means. Never throws.
 */
export function bringTabToFront(
  tabId,
  { execFileSync = nodeExecFileSync, timeoutMs = FRONT_TIMEOUT_MS } = {},
) {
  try {
    const arg = tabIdArg(tabId);
    if (arg === null) return { ok: false, reason: "osascript-failed" };
    const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : FRONT_TIMEOUT_MS;
    let out;
    try {
      out = execFileSync(OSASCRIPT, ["-e", FRONT_TAB_SCRIPT, arg], {
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return { ok: false, reason: failureReason(err) };
    }
    const result = (Buffer.isBuffer(out) ? out.toString("utf8") : String(out ?? "")).trim();
    if (RESULTS.has(result)) return { ok: true, result };
    return { ok: false, reason: "osascript-failed" };
  } catch {
    return { ok: false, reason: "osascript-failed" };
  }
}
