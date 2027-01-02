#!/usr/bin/env node
// Guard for the factory's locked-down browser runner (Claude in Chrome).
//
// Why this exists: the factory's browser runner drives the repo owner's own,
// signed-in Chrome profile on the Mac mini, unattended. That profile is logged
// in to drafto.eu (prod), Vercel, GitHub and everything else, and the pages the
// runner reads are untrusted input. The extension's own site permissions did
// not stop navigation to an arbitrary site in `-p --chrome` mode (Wave 0 spike),
// so the hooks below are the real boundary:
//
//   - SessionStart writes a canary record. `claude -p` SILENTLY ignores a
//     settings file that fails validation and runs with no hooks at all, so
//     bash runs `verify` afterwards and turns the browser off if the canary is
//     missing.
//   - PreToolUse decides every Chrome call (decidePre). It fails closed: any
//     exception, unreadable payload, missing config or corrupt state exits 2,
//     and the hook command itself ends in `|| exit 2` so a missing node or
//     guard file blocks too. Claude Code treats ONLY exit 2 as a block; any
//     other non-zero status waves the call through.
//   - PostToolUse learns what the call did (applyPost): that the pinned
//     browser was selected, which tabs are in this session's tab group and
//     what URL each one is on now, and where a screenshot was saved. The tab
//     URLs come from the "Tab Context" block the extension appends to a tab
//     tool's response, which is how a tab that a click took off the allowed
//     origin gets quarantined. A tab tool whose response has no Tab Context
//     leaves its tab unknown, i.e. quarantined, with one exception:
//     resize_window acts on the window, not the page, and its response never
//     has one, so its tab keeps the page it was last confirmed on (ADR-0122).
//
// Two facts measured on the Mac mini on 2026-10-17 (claude 2.1.302) shape the
// hooks:
//
//   (a) A PreToolUse hook that exceeds its `timeout` is treated as ALLOW: the
//       tool call runs and PostToolUse fires. A hung guard would therefore
//       wave every call through. So the pre command runs under a perl
//       `alarm` (PRE_ALARM_SEC) well inside the hook timeout: SIGALRM kills
//       the guard, perl's exit 142 hits `|| exit 2`, and the call is blocked
//       long before Claude Code would give up and allow it.
//   (b) A Chrome call that returns an error (get_page_text with a bad tabId:
//       "Couldn't determine which page…") fires NEITHER PostToolUse NOR
//       PostToolUseFailure, though PreToolUse fired. So pre can never require
//       that post ran for the previous call; an errored call's side effects
//       (a click that navigated, then failed) show up only in the Tab Context
//       of the next call that succeeds. What pre CAN rely on is a post that
//       started: each post marks itself in flight
//       (<stateDir>/<sid>.post-<tool_use_id>.inflight) before touching state
//       and clears the marker only after the state is written or the session
//       is poisoned. A marker that is still there means a post is running or
//       died mid-update (killed by its own timeout), and its quarantine may be
//       missing, so pre denies every call while one exists. There is no
//       staleness timeout on purpose: a leftover marker stops the session.
//
// Rules decidePre applies, in this order:
//   1. a non-Chrome tool is not this guard's business (the matcher only sends
//      Chrome tools here anyway);
//   2. ALWAYS_DENY tools are denied (they are also in permissions.deny);
//   3. a Chrome tool that is not in RUNNER_TOOLS is denied, so a tool a new
//      extension version adds stays off until someone reviews it;
//   4. list_connected_browsers is allowed; select_browser only for the pinned
//      device;
//   5. nothing else runs until a select_browser of the pinned device has
//      succeeded. Without this gate the extension picks a lone connected
//      browser by itself, which could be the MacBook;
//   6. tabs_context_mcp and tabs_create_mcp are allowed;
//   7. navigate needs a tab this session owns and a URL on the allowed origin
//      (exact scheme + host + port; no back/forward, no credentials);
//   8. every other tab tool needs an owned tab that is still on the allowed
//      origin (or on a blank/new-tab page). An owned tab that drifted away is
//      quarantined: only tabs_close_mcp, or a navigate back to the allowed
//      origin, works on it. tabs_close_mcp on the group's anchor (below) is
//      denied while the session owns any other tab;
//   9. computer is limited to actions that act on the page. navigate is not
//      the only way to load a URL: cmd+l / ctrl+l / alt+d / F6 focus the
//      omnibox, after which `type` and Return would load any URL in the
//      owner's signed-in profile with data in it, and a cmd/ctrl/shift-click
//      opens a tab or window this session does not track. Whether the
//      extension's synthetic keys reach Chrome's own accelerators is
//      unverified, so the guard assumes they do: `key` accepts only plain
//      editing and caret keys, a single character, and select-all (cmd+a /
//      ctrl+a / meta+a, to clear a field); every other chord and every
//      function key is denied. No action may carry modifiers, and an action
//      the guard does not know is denied. `type` stays allowed: a denied key
//      never ran, so focus is still on the page element it types into.
//
// The group's anchor (ADR-0122). tabs_context_mcp builds the session's tab
// group around its first tab, and the guard records the lowest tab id that
// call adopts as the group's anchor. Closing the anchor while a newer tab is
// still open loses the group: the next tabs_context_mcp starts a new one, and
// the tabs left in the old group drop out of the session, still open in the
// owner's Chrome. So the runner closes its other tabs newest-first and the
// anchor last, and an anchor that drifted off the allowed origin is navigated
// back rather than closed while other tabs are open. The anchor is cleared
// once its tab is closed or gone from the group, and the next
// tabs_context_mcp that adopts a tab sets a new one.
//
// The guard's one side effect outside its own files: Apple Events to Chrome
// (ADR-0122). Chrome resizes only the tab in front of its window. A
// background tab keeps the size it had when it was last in front, and
// tabs_create_mcp and navigate don't bring a tab to the front, so a
// resize_window on the runner's tab can change nothing it can see. After a
// resize_window on a tab this session owns that is on the allowed origin,
// applyPost emits {front: tabId}, and the post hook runs bringTabToFront
// (chrome-tab-front.mjs): /usr/bin/osascript with a fixed AppleScript that
// makes that tab its window's active tab, the digits-only tab id its only
// argument. It never launches or activates Chrome, so keyboard focus stays
// where it is. It runs in post, not pre: pre runs under the perl alarm and
// only decides, so a slow osascript there would deny the call, while post
// knows the resize ran and where the tab is. It runs after the state is
// written and the in-flight marker removed, so it never holds pre's gate, and
// a failure (Automation not granted, a timeout) is logged as frontFailed and
// changes neither the state nor the session. A read-only run never resizes,
// so it never fronts a tab.
//
// Read-only runs (ADR-0093). A config with `allowUrls` instead of
// `allowOrigins` is the `usage` kind: it reads the Vercel and Supabase usage
// dashboards, in a profile signed in to both with full control. For such a run:
//   - navigate must name one of the configured URLs exactly (https, the
//     provider's host, that path, no query or fragment), and a tab whose page
//     is not one of those paths (any query) is quarantined;
//   - the tools are READONLY_TOOLS only: no find, form_input, network or
//     console readers, resize, or any capability;
//   - computer may only look and move: screenshot, wait, scroll, scroll_to,
//     zoom. No click, hover, typing or key of any kind.
// NEVER_ALLOW_DOMAINS still applies to every allowed origin; only an exact
// allowUrls entry on READONLY_URL_HOSTS can reach vercel.com.
//
// Residual risk the guard cannot close: the Tab Context in a click's response
// can be captured before the navigation it started has committed, so ONE more
// call can land on the new page before the next response reveals it. The
// runner has no tools besides these and its only output is stdout, which
// bash scans for secrets before posting anything. That one call can be a
// screenshot, so each copy is logged with onOrigin, from its own response's
// Tab Context: only a copy of an owned tab on the allowed origin is ever
// published (evidence-images.mjs, ADR-0096).
//
// The decision log never carries tool_input values that can hold a secret
// (form_input's value, computer's text): it records the tool, the tabId, the
// navigate URL (query and fragment redacted) and the verdict.
//
// Decision records: ADR-0051 (docs/adr/0051-factory-browser-runner.md);
// the front tab, resize and close order: ADR-0122
// (docs/adr/0122-browser-runner-front-tab-resize-and-close-order.md).
//
// CLI:
//   node browser-guard.mjs config --out <cfg.json> --device <uuid>
//        --allow-origin <origin> [--allow-origin …] --log-dir <dir>
//        --state-dir <dir> --evidence-dir <dir>
//   node browser-guard.mjs settings --config <cfg.json> --out <settings.json>
//        [--perl <path>]   (default /usr/bin/perl; exit 1 if it is not executable)
//   node browser-guard.mjs hook <session-start|pre|post> --config <cfg.json>
//        (stdin = hook payload; pre exits 0 to allow, 2 + stderr reason to deny;
//        session-start and post always exit 0 and log their errors)
//   node browser-guard.mjs verify --config <cfg.json> --session <uuid>
//        (prints {sessionStart, pre, denied, post, openTabs, droppedTabs,
//        frontFailed, frontFailedReason} as one line; exit 0 iff sessionStart)
//   node browser-guard.mjs allowed-tools   (prints the --allowedTools value)

import { randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { bringTabToFront as defaultBringTabToFront } from "./chrome-tab-front.mjs";
import { isMainModule } from "./is-main.mjs";

export const CHROME_PREFIX = "mcp__claude-in-chrome__";

// Short names. Each one either reaches outside the session's own tab (switch
// browser, keyboard shortcuts that act on the browser), runs code or moves
// files the guard cannot inspect (javascript_tool, file_upload, upload_image),
// or bundles several calls into one the guard would only see as a whole
// (browser_batch). gif_creator writes recordings nobody asked for.
export const ALWAYS_DENY = Object.freeze([
  "switch_browser",
  "javascript_tool",
  "file_upload",
  "upload_image",
  "shortcuts_execute",
  "shortcuts_list",
  "gif_creator",
  "browser_batch",
]);

export const RUNNER_TOOLS = Object.freeze([
  "list_connected_browsers",
  "select_browser",
  "tabs_context_mcp",
  "tabs_create_mcp",
  "tabs_close_mcp",
  "navigate",
  "computer",
  "read_page",
  "find",
  "form_input",
  "get_page_text",
  "read_console_messages",
  "read_network_requests",
  "resize_window",
]);

// Opt-in capabilities (ADR-0073), switched on per run through the guard's
// config, never by default:
//   uploads — file_upload, only for regular files inside the run's fixtures/
//             directory (scripts/lib/browser-fixtures.mjs makes them);
//   js      — javascript_tool, for read-only DOM checks (jsVerdict);
//   inspect — the Bash tool, for exactly one command: dev-inspect (read-only
//             checks of the factory account's data on dev, dev-inspect.mjs).
// upload_image stays denied whatever the config: it uploads screenshots.
export const CAPABILITIES = Object.freeze(["uploads", "js", "inspect"]);
const CAPABILITY_TOOL = Object.freeze({ uploads: "file_upload", js: "javascript_tool" });

// A read-only run's tools (ADR-0093): look at its own tabs, never act on a page.
export const READONLY_TOOLS = Object.freeze([
  "list_connected_browsers",
  "select_browser",
  "tabs_context_mcp",
  "tabs_create_mcp",
  "tabs_close_mcp",
  "navigate",
  "computer",
  "read_page",
  "get_page_text",
]);
// The computer actions a read-only run may take: none of them clicks, types or
// presses a key.
export const READONLY_COMPUTER_ACTIONS = Object.freeze([
  "screenshot",
  "wait",
  "scroll",
  "scroll_to",
  "zoom",
]);
// The only hosts an allowUrls entry may name: the providers' usage dashboards.
export const READONLY_URL_HOSTS = Object.freeze(["vercel.com", "supabase.com"]);

/** Whether the config is a read-only run's (allowUrls, ADR-0093). */
export function isReadOnly(config = null) {
  return Array.isArray(config?.allowUrls) && config.allowUrls.length > 0;
}

function capabilitiesOf(config) {
  return Array.isArray(config?.capabilities) ? config.capabilities : [];
}

/** The Chrome tools this run may use: RUNNER_TOOLS plus its capabilities' tools. */
export function runnerTools(config = null) {
  if (isReadOnly(config)) return [...READONLY_TOOLS];
  const extra = capabilitiesOf(config)
    .map((c) => CAPABILITY_TOOL[c])
    .filter(Boolean);
  return [...RUNNER_TOOLS, ...extra];
}

/** ALWAYS_DENY minus the tools this run's capabilities switch on. */
export function alwaysDeny(config = null) {
  const on = new Set(runnerTools(config));
  return ALWAYS_DENY.filter((t) => !on.has(t));
}

/** Whether the run may use the Bash tool (only for dev-inspect). */
export function allowsInspect(config = null) {
  return capabilitiesOf(config).includes("inspect");
}

/** Whether the run may upload its fixtures (file_upload, and Read in the session for it). */
export function allowsUploads(config = null) {
  return capabilitiesOf(config).includes("uploads");
}

// Pages a tab may sit on without being quarantined. They hold nothing, but
// they are not navigation targets either: navigate accepts only the allowed
// origin.
export const NEUTRAL_URLS = Object.freeze(["", "about:blank", "chrome://newtab/"]);

// Stand-in URLs for a tab whose current page the guard could not confirm.
// Neither parses as an allowed origin nor is neutral, so the tab is
// quarantined until a navigate back to the allowed origin reports where it is.
export const UNKNOWN_URL = "guard:unknown";
export const AMBIGUOUS_URL = "guard:ambiguous";

export const HOOK_MATCHER = `${CHROME_PREFIX}.*`;
export const HOOK_TIMEOUTS = Object.freeze({ sessionStart: 10, pre: 30, post: 15 });

// The pre guard's own deadline, enforced by perl's alarm. It must stay well
// below HOOK_TIMEOUTS.pre, because a timeout that Claude Code enforces itself
// is an allow (fact (a) above). A normal pre run takes ~50 ms.
export const PRE_ALARM_SEC = 20;
export const DEFAULT_PERL_PATH = "/usr/bin/perl";

// `alarm shift` arms SIGALRM, which survives exec, and `exec @ARGV` becomes
// the guard. If exec itself fails (a missing or unexecutable node), perl would
// fall off the end of the script and exit 0, which reads as an allow, so a
// failed exec exits 2 instead.
export const PERL_ALARM_SCRIPT = "alarm shift; exec @ARGV or exit 2";

export const INFLIGHT_REASON =
  "an earlier browser call's result is still being processed; make one browser call at a time";

// Tools whose tab listing may bring a tab into this session's ownership. The
// listing in every other tool's response only updates or drops tabs the
// session already owns, so a page-reading tool can never introduce a tab.
const ADOPTING_TOOLS = new Set(["tabs_context_mcp", "tabs_create_mcp"]);

// Tools that act on one tab and must name it.
const TAB_TOOLS = new Set(
  [...RUNNER_TOOLS, ...Object.values(CAPABILITY_TOOL)].filter(
    (t) =>
      ![
        "list_connected_browsers",
        "select_browser",
        "tabs_context_mcp",
        "tabs_create_mcp",
      ].includes(t),
  ),
);

// computer actions, from the tool's schema. Click-type actions are the ones a
// modifier turns into "open in a new tab/window".
export const COMPUTER_CLICK_ACTIONS = Object.freeze([
  "left_click",
  "right_click",
  "double_click",
  "triple_click",
  "left_click_drag",
  "hover",
  "scroll",
]);
export const COMPUTER_ACTIONS = Object.freeze([
  ...COMPUTER_CLICK_ACTIONS,
  "screenshot",
  "wait",
  "zoom",
  "scroll_to",
  "type",
  "key",
]);

// Key names `key` may press, compared case-insensitively. They edit a field
// or move the caret / page; none of them reaches browser UI.
export const ALLOWED_KEY_NAMES = Object.freeze([
  "enter",
  "return",
  "tab",
  "escape",
  "esc",
  "backspace",
  "delete",
  "space",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
// The only chords: select all, so a field can be cleared before typing.
export const SELECT_ALL_CHORDS = Object.freeze(["cmd+a", "ctrl+a", "meta+a"]);
const FUNCTION_KEY_RE = /^f(?:[1-9]|1\d|2[0-4])$/i;
// One code point that is neither a control/format character nor a separator.
const PRINTABLE_CHAR_RE = /^[^\p{C}\p{Z}]$/u;
const USE_CLICKS = "use clicks on page elements instead";

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Plain http is for a loopback dev server only. No kind uses one today: the
// plan-time use ADR-0051 anticipated became the `plan` kind, which probes a
// Vercel preview (ADR-0071). `localhost` is deliberately absent: 127.0.0.1 is
// a different cookie host, which keeps the owner's own localhost:3000 session
// out of reach.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

// Never an allowed origin, whatever bash passes: the owner is signed in to
// prod on drafto.eu and to the Vercel account on vercel.com. Preview hosts are
// on vercel.app, which this does not touch.
const NEVER_ALLOW_DOMAINS = ["drafto.eu", "vercel.com"];

const MAX_URL_LENGTH = 8192;
const MAX_PRE_PAYLOAD_BYTES = 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 10_000;

// The extension prefixes https:// to anything that does not start with
// http:// or https:// (case-insensitive) — mirror that exactly, so the guard
// judges the URL the extension will actually load.
const HAS_HTTP_SCHEME = /^https?:\/\//i;
const OTHER_SCHEME = /^([a-z][a-z0-9+.-]*):(?!\d)/i;
// Whitespace, control characters and backslashes are where URL parsers
// disagree (WHATWG strips tabs/newlines anywhere and reads `\` as `/`).
// Nothing legitimate needs them unencoded, so refuse them outright.
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f\\]/;

// One tab line of the extension's Tab Context block. Title and URL are
// JSON.stringify'd by the extension, so a page title cannot smuggle in a quote
// or a newline; anything that does not parse as a JSON string literal makes
// the whole block untrusted.
const TAB_LINE_RE = /^\s*•\s*tabId\s+(\d+):\s*("(?:[^"\\]|\\.)*")\s*\(("(?:[^"\\]|\\.)*")\)\s*$/;
const EXECUTED_ON_RE = /^- Executed on tabId: (\d+)$/;

// Claude Code writes save_to_disk screenshots into a 0700 mkdtemp directory
// under os.tmpdir() named claude-chrome-screenshots-XXXXXX, as
// screenshot-<ms>-<n>.<ext>, and reports it in a text block of its own.
const SCREENSHOT_BLOCK_RE = /^Screenshot saved to: (.+)$/;
const SCREENSHOT_NAME_RE = /^screenshot-\d+-\d+\.(?:jpg|png)$/;
const SCREENSHOT_DIR_PREFIX = "claude-chrome-screenshots-";

// ── Tool names and the generated settings ──────────────────────────────────

export function fullToolName(short) {
  return `${CHROME_PREFIX}${short}`;
}

// Read is never on this list, even with uploads: an --allowedTools "Read"
// would allow reading any path.
export function allowedToolsArg(config = null) {
  const tools = runnerTools(config).map(fullToolName);
  if (allowsInspect(config)) tools.push("Bash");
  return tools.join(",");
}

/**
 * The --tools value: "" (Chrome only), plus "Bash" when the run may use
 * dev-inspect and "Read" when it may upload. Claude Code's file_upload
 * takes only files the session may read, and a session without the Read tool
 * may read nothing, whatever its working directories (measured with Claude
 * Code 2.1.323: with --tools "" an upload from an additionalDirectories
 * folder is refused, with --tools "Read" it goes through). The guard denies
 * every Read call (decidePre), so the tool is there for that check only, and
 * uploadDirectories keeps what it may read to the run's fixtures.
 */
export function sessionToolsArg(config = null) {
  const tools = [];
  if (allowsInspect(config)) tools.push("Bash");
  if (allowsUploads(config)) tools.push("Read");
  return tools.join(",");
}

// Claude Code runs hook commands through a shell. Single quotes make every
// character literal except the quote itself, so a path containing one is
// refused rather than escaped: there is no reason for these paths to have
// one, and an escaping bug here would be a command injection.
function shellQuotePath(label, p) {
  if (typeof p !== "string" || p === "") throw new Error(`${label} is required`);
  if (!path.isAbsolute(p)) throw new Error(`${label} must be an absolute path: ${p}`);
  if (p.includes("'")) throw new Error(`${label} must not contain a single quote: ${p}`);
  if (/[\u0000-\u001f\u007f]/.test(p)) {
    throw new Error(`${label} must not contain control characters`);
  }
  return `'${p}'`;
}

/**
 * The directories the runner's session may read: the run's fixtures with the
 * uploads capability, none otherwise. Claude Code's file_upload takes only
 * files the session may read, and the runner's cwd is an empty directory
 * elsewhere, so without this every upload is refused before the guard's own
 * check matters. It adds no other reach: the session has no file tools, and
 * uploadVerdict still decides which files go.
 */
export function uploadDirectories(config = null) {
  const dir = config?.fixturesDir;
  return allowsUploads(config) && typeof dir === "string" && dir ? [dir] : [];
}

/**
 * The --settings object for the runner. One function, so the shape the
 * Wave 0 spike validated is the only shape that ships: absolute node, guard
 * and perl paths (launchd's PATH is not the shell's), a timeout on every hook,
 * the pre guard under its own shorter alarm, hooks explicitly enabled, and
 * the always-denied tools removed from the session through permissions.deny
 * on top of being left out of --allowedTools. With the uploads capability,
 * permissions.additionalDirectories shares the run's fixtures directory
 * (uploadDirectories), and the guard also hooks Read, which it always denies.
 * Read must never be in permissions.deny: file_upload refuses every file
 * while the Read tool is denied for the session.
 */
export function buildGuardSettings({
  nodePath,
  guardPath,
  configPath,
  perlPath = DEFAULT_PERL_PATH,
  config = null,
}) {
  const node = shellQuotePath("nodePath", nodePath);
  const guard = shellQuotePath("guardPath", guardPath);
  const cfg = shellQuotePath("configPath", configPath);
  const perl = shellQuotePath("perlPath", perlPath);
  const command = (mode) => `${node} ${guard} hook ${mode} --config ${cfg}`;
  const alarmed = `${perl} -e '${PERL_ALARM_SCRIPT}' ${PRE_ALARM_SEC} ${command("pre")}`;
  const shared = uploadDirectories(config);
  return {
    disableAllHooks: false,
    permissions: {
      deny: alwaysDeny(config).map(fullToolName),
      ...(shared.length ? { additionalDirectories: shared } : {}),
    },
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: command("session-start"),
              timeout: HOOK_TIMEOUTS.sessionStart,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: HOOK_MATCHER,
          hooks: [
            {
              type: "command",
              // Exit 142 (the alarm), 127 (no perl) or 1 (a crash) would
              // each read as "allow".
              command: `${alarmed} || exit 2`,
              timeout: HOOK_TIMEOUTS.pre,
            },
          ],
        },
        // With the inspect capability the session has Bash, checked by the
        // same guard (bashVerdict): dev-inspect and nothing else.
        ...(allowsInspect(config)
          ? [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: `${alarmed} || exit 2`, timeout: HOOK_TIMEOUTS.pre },
                ],
              },
            ]
          : []),
        // With the uploads capability the session has Read (sessionToolsArg),
        // only so file_upload can take the fixtures; the guard denies every
        // Read call.
        ...(allowsUploads(config)
          ? [
              {
                matcher: "Read",
                hooks: [
                  { type: "command", command: `${alarmed} || exit 2`, timeout: HOOK_TIMEOUTS.pre },
                ],
              },
            ]
          : []),
      ],
      PostToolUse: [
        {
          matcher: HOOK_MATCHER,
          hooks: [{ type: "command", command: command("post"), timeout: HOOK_TIMEOUTS.post }],
        },
      ],
    },
  };
}

// ── URLs ────────────────────────────────────────────────────────────────────

function candidateUrl(raw) {
  return HAS_HTTP_SCHEME.test(raw) ? raw : `https://${raw}`;
}

/**
 * The origin (scheme + host + port) a URL would load, or null when it is not
 * an http(s) URL the guard can reason about: unparsable, carrying userinfo
 * (even an empty `@`), or containing characters parsers disagree on. A URL
 * without a scheme is read as https://, as the extension reads it.
 */
export function normaliseOrigin(url) {
  if (typeof url !== "string" || url === "" || url.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHARS.test(url)) return null;
  const candidate = candidateUrl(url);
  const authority = candidate.slice(candidate.indexOf("//") + 2).split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.origin;
}

function normaliseAllowList(allowOrigins) {
  if (!Array.isArray(allowOrigins)) return [];
  return [...new Set(allowOrigins.map(normaliseOrigin).filter(Boolean))];
}

function verdict(ok, reason) {
  return { ok, reason };
}

/**
 * Why a navigation target is (not) acceptable. Comparing URL().origin
 * handles IDN and punycode look-alikes, trailing dots, ports and schemes:
 * each yields a different origin string. On top of that the URL must be
 * written literally as the allowed origin followed by `/`, `?`, `#` or
 * nothing, so a percent-encoded or numeric host that one parser decodes and
 * another does not is refused instead of trusted.
 */
export function navigationVerdict(url, allowOrigins) {
  if (typeof url !== "string" || url === "") return verdict(false, "navigate needs a url");
  if (/^(back|forward)$/i.test(url.trim())) {
    return verdict(
      false,
      "history navigation (back/forward) is not allowed; navigate to an explicit URL",
    );
  }
  if (url.length > MAX_URL_LENGTH) return verdict(false, "the URL is too long");
  if (UNSAFE_URL_CHARS.test(url)) {
    return verdict(false, "the URL contains whitespace, control characters or a backslash");
  }
  const scheme = OTHER_SCHEME.exec(url)?.[1];
  if (scheme && !HAS_HTTP_SCHEME.test(url)) {
    return verdict(
      false,
      `only http:// and https:// URLs are allowed, not ${scheme.toLowerCase()}:`,
    );
  }
  const origin = normaliseOrigin(url);
  if (!origin) {
    return verdict(
      false,
      "the URL is not an http(s) URL without credentials that the guard can parse",
    );
  }
  const allowed = normaliseAllowList(allowOrigins);
  if (!allowed.includes(origin)) {
    return verdict(
      false,
      `${origin} is not this run's allowed origin (${allowed.join(", ") || "none configured"})`,
    );
  }
  const literal = candidateUrl(url).toLowerCase();
  if (!literal.startsWith(origin) || !["", "/", "?", "#"].includes(literal.charAt(origin.length))) {
    return verdict(false, `write the URL in canonical form, starting exactly with ${origin}`);
  }
  return verdict(true, `on ${origin}`);
}

export function isAllowedNavigation(url, allowOrigins) {
  return navigationVerdict(url, allowOrigins).ok;
}

export function isNeutralUrl(url) {
  return NEUTRAL_URLS.includes(url);
}

function isQuarantinedUrl(url, allowOrigins) {
  return !isNeutralUrl(url) && !isAllowedNavigation(url, allowOrigins);
}

/** origin + pathname of an https URL without credentials, or null. */
function pageKey(url) {
  if (typeof url !== "string" || url === "" || url.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHARS.test(url)) return null;
  const candidate = candidateUrl(url);
  const authority = candidate.slice(candidate.indexOf("//") + 2).split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  return `${parsed.origin}${parsed.pathname}`;
}

function normaliseUrlList(allowUrls) {
  if (!Array.isArray(allowUrls)) return [];
  return [...new Set(allowUrls.filter((u) => typeof u === "string" && pageKey(u) === u))];
}

/**
 * Why a read-only run's navigation target is (not) acceptable: it must be one
 * of the configured URLs, written exactly (no query, fragment or other
 * spelling), so nothing a page or a parser could reinterpret gets through.
 */
export function urlNavigationVerdict(url, allowUrls) {
  if (typeof url !== "string" || url === "") return verdict(false, "navigate needs a url");
  if (/^(back|forward)$/i.test(url.trim())) {
    return verdict(
      false,
      "history navigation (back/forward) is not allowed; navigate to an explicit URL",
    );
  }
  if (url.length > MAX_URL_LENGTH) return verdict(false, "the URL is too long");
  if (UNSAFE_URL_CHARS.test(url)) {
    return verdict(false, "the URL contains whitespace, control characters or a backslash");
  }
  const allowed = normaliseUrlList(allowUrls);
  if (!allowed.includes(candidateUrl(url))) {
    return verdict(
      false,
      `a read-only run may open only these pages, written exactly: ${allowed.join(", ") || "none configured"}`,
    );
  }
  return verdict(true, `on ${candidateUrl(url)}`);
}

/** Whether a read-only run's tab is on one of its pages (any query) or a neutral one. */
function isQuarantinedReadOnly(url, allowUrls) {
  if (isNeutralUrl(url)) return false;
  const key = pageKey(url);
  return key === null || !normaliseUrlList(allowUrls).includes(key);
}

/** Whether the tab's page is outside what this run may be on. */
function isQuarantinedFor(url, config) {
  return isReadOnly(config)
    ? isQuarantinedReadOnly(url, config.allowUrls)
    : isQuarantinedUrl(url, normaliseAllowList(config?.allowOrigins));
}

/** A URL fit for the decision log: query and fragment are replaced by markers. */
export function redactUrl(url) {
  if (typeof url !== "string") return null;
  const cut = url.search(/[?#]/);
  const head = (cut === -1 ? url : url.slice(0, cut)).slice(0, 300);
  if (cut === -1) return head;
  return `${head}${url.includes("?") ? "?…" : ""}${url.includes("#") ? "#…" : ""}`;
}

// ── Config and state ────────────────────────────────────────────────────────

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isTabId(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function isNeverAllowedHost(hostname) {
  return NEVER_ALLOW_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`));
}

/**
 * Validate one configured allow origin. Stricter than normaliseOrigin: the
 * value must already BE an origin in canonical form (no path, query, IDN or
 * percent-encoding), http only for loopback, and never a host the owner is
 * signed in to for real. A bash bug then fails at config time, loudly.
 */
export function parseAllowOrigin(value) {
  if (typeof value !== "string" || value === "") throw new Error("allow origin must be a string");
  if (UNSAFE_URL_CHARS.test(value)) throw new Error(`allow origin has unsafe characters: ${value}`);
  if (!HAS_HTTP_SCHEME.test(value)) {
    throw new Error(`allow origin must start with http:// or https://: ${value}`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`allow origin is not a URL: ${value}`);
  }
  if (parsed.username || parsed.password || value.includes("@")) {
    throw new Error(`allow origin must not carry credentials: ${value}`);
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error(`allow origin must be a bare origin (no path, query or fragment): ${value}`);
  }
  if (value.toLowerCase().replace(/\/$/, "") !== parsed.origin) {
    throw new Error(`allow origin is not in canonical form (expected ${parsed.origin}): ${value}`);
  }
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`plain http is only allowed for 127.0.0.1 or [::1]: ${value}`);
  }
  if (isNeverAllowedHost(parsed.hostname)) {
    throw new Error(`allow origin is a host the owner is signed in to for real: ${value}`);
  }
  return parsed.origin;
}

/**
 * Validate one read-only page (ADR-0093): https, exactly on one of
 * READONLY_URL_HOSTS, a path other than `/`, no query, fragment, credentials
 * or percent-encoding, already in canonical form.
 */
export function parseAllowUrl(value) {
  if (typeof value !== "string" || value === "") throw new Error("allow url must be a string");
  if (UNSAFE_URL_CHARS.test(value) || value.includes("%")) {
    throw new Error(`allow url has unsafe characters: ${value}`);
  }
  if (!value.startsWith("https://"))
    throw new Error(`allow url must start with https://: ${value}`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`allow url is not a URL: ${value}`);
  }
  if (parsed.username || parsed.password || value.includes("@")) {
    throw new Error(`allow url must not carry credentials: ${value}`);
  }
  if (parsed.search || parsed.hash || value.includes("?") || value.includes("#")) {
    throw new Error(`allow url must have no query or fragment: ${value}`);
  }
  if (!READONLY_URL_HOSTS.includes(parsed.hostname) || parsed.port) {
    throw new Error(
      `allow url must be on ${READONLY_URL_HOSTS.join(" or ")} (the usage dashboards): ${value}`,
    );
  }
  if (parsed.pathname === "/")
    throw new Error(`allow url must name a page, not the site: ${value}`);
  if (`${parsed.origin}${parsed.pathname}` !== value) {
    throw new Error(`allow url is not in canonical form: ${value}`);
  }
  return value;
}

function absoluteDir(label, v) {
  if (typeof v !== "string" || v === "") throw new Error(`${label} is required`);
  if (!path.isAbsolute(v)) throw new Error(`${label} must be an absolute path: ${v}`);
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`${label} has control characters`);
  return path.normalize(v);
}

/** Validate a config object; returns the normalised copy or throws. */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) throw new Error("config must be a JSON object");
  if (typeof raw.deviceId !== "string" || !DEVICE_ID_RE.test(raw.deviceId)) {
    throw new Error("config.deviceId must be a UUID");
  }
  const origins = raw.allowOrigins === undefined ? [] : raw.allowOrigins;
  const urls = raw.allowUrls === undefined ? [] : raw.allowUrls;
  if (!Array.isArray(origins) || !Array.isArray(urls)) {
    throw new Error("config.allowOrigins and config.allowUrls must be arrays");
  }
  if (origins.length > 0 === urls.length > 0) {
    throw new Error(
      "config needs exactly one of allowOrigins (a preview run) or allowUrls (a read-only run)",
    );
  }
  const capabilities = raw.capabilities === undefined ? [] : raw.capabilities;
  if (!Array.isArray(capabilities) || capabilities.some((c) => !CAPABILITIES.includes(c))) {
    throw new Error(`config.capabilities must be a list of ${CAPABILITIES.join(", ")}`);
  }
  if (urls.length > 0 && capabilities.length > 0) {
    throw new Error("a read-only run (allowUrls) takes no capabilities");
  }
  const out = {
    deviceId: raw.deviceId,
    ...(urls.length > 0
      ? { allowUrls: [...new Set(urls.map(parseAllowUrl))] }
      : { allowOrigins: [...new Set(origins.map(parseAllowOrigin))] }),
    logDir: absoluteDir("config.logDir", raw.logDir),
    stateDir: absoluteDir("config.stateDir", raw.stateDir),
    evidenceDir: absoluteDir("config.evidenceDir", raw.evidenceDir),
  };
  if (capabilities.length) out.capabilities = [...new Set(capabilities)];
  if (capabilities.includes("uploads")) {
    out.fixturesDir = absoluteDir("config.fixturesDir", raw.fixturesDir);
  }
  return out;
}

export function emptyState() {
  return { selected: false, tabs: {} };
}

/** Validate a state object read from disk; throws on anything unexpected. */
export function validateState(raw) {
  if (!isPlainObject(raw)) throw new Error("state must be a JSON object");
  if (typeof raw.selected !== "boolean") throw new Error("state.selected must be a boolean");
  if (!isPlainObject(raw.tabs)) throw new Error("state.tabs must be an object");
  const tabs = {};
  for (const [id, url] of Object.entries(raw.tabs)) {
    if (!/^\d{1,16}$/.test(id) || typeof url !== "string") {
      throw new Error("state.tabs must map numeric tab ids to URLs");
    }
    tabs[id] = url;
  }
  const out = { selected: raw.selected, tabs };
  // The group's anchor (header comment): optional, so a state written before
  // the field existed still validates. applyPost clears it with its tab, so
  // an anchor that is not one of the session's tabs is a corrupt state.
  if (raw.anchor !== undefined) {
    if (typeof raw.anchor !== "string" || !Object.hasOwn(tabs, raw.anchor)) {
      throw new Error("state.anchor must be the id of one of state.tabs");
    }
    out.anchor = raw.anchor;
  }
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "string") throw new Error("state.updatedAt must be a string");
    out.updatedAt = raw.updatedAt;
  }
  return out;
}

// ── PreToolUse ──────────────────────────────────────────────────────────────

function allow(reason) {
  return { allow: true, reason };
}

function deny(reason) {
  return { allow: false, reason };
}

function owns(state, tabId) {
  return Object.hasOwn(state.tabs, String(tabId));
}

/** Whether tabId is the group's anchor while the session owns another tab. */
function isAnchorWithOthers(state, tabId) {
  const id = String(tabId);
  return state.anchor === id && Object.keys(state.tabs).some((other) => other !== id);
}

/**
 * Decide one PreToolUse call. Pure. Never throws: anything unexpected — a
 * missing config, a malformed state — is a denial.
 */
export function decidePre({ tool, input, config, state }) {
  try {
    return decide({ tool, input, config, state });
  } catch (err) {
    return deny(`the guard failed to evaluate this call (${err.message})`);
  }
}

function decide({ tool, input, config, state }) {
  if (typeof tool !== "string") return deny("the hook payload names no tool");
  if (tool === "Bash") {
    if (!allowsInspect(config)) return deny("Bash is not available to the browser runner");
    const v = bashVerdict(isPlainObject(input) ? input.command : undefined);
    return v.ok ? allow(v.reason) : deny(v.reason);
  }
  // Read is in an uploads run's session only for file_upload's own check
  // (sessionToolsArg); the runner itself reads no files.
  if (tool === "Read") {
    return deny(
      "the browser runner reads no files: Read is on only so file_upload can take the run's fixtures",
    );
  }
  if (!tool.startsWith(CHROME_PREFIX)) return allow("not a Claude in Chrome tool");
  const name = tool.slice(CHROME_PREFIX.length);
  if (alwaysDeny(config).includes(name))
    return deny(`${name} is never allowed for the factory browser runner`);
  if (!runnerTools(config).includes(name)) {
    return deny(
      `${name} is not on the browser runner's tool list (new tools stay off until reviewed)`,
    );
  }

  if (!isPlainObject(config) || typeof config.deviceId !== "string" || !config.deviceId) {
    return deny("the guard has no pinned device configured");
  }
  const readOnly = isReadOnly(config);
  const origins = readOnly ? [] : normaliseAllowList(config.allowOrigins);
  const urls = readOnly ? normaliseUrlList(config.allowUrls) : [];
  if (readOnly ? urls.length === 0 : origins.length === 0) {
    return deny("the guard has no allowed origin configured");
  }
  const st = validateState(state ?? emptyState());
  const args = isPlainObject(input) ? input : {};

  if (name === "list_connected_browsers") return allow("listing browsers");
  if (name === "select_browser") {
    return args.deviceId === config.deviceId
      ? allow("the pinned device")
      : deny(`select_browser is allowed only for the pinned device ${config.deviceId}`);
  }

  if (!st.selected) {
    return deny(
      `select the pinned browser first: call list_connected_browsers, then select_browser ` +
        `with deviceId ${config.deviceId}`,
    );
  }

  if (name === "tabs_context_mcp") return allow("tab context");
  if (name === "tabs_create_mcp") return allow("new tab in this session's group");

  const tabId = args.tabId;
  if (!isTabId(tabId)) {
    return deny(`${name} needs the numeric tabId of a tab this session opened`);
  }
  if (!owns(st, tabId)) {
    return deny(
      `tab ${tabId} is not one this session opened; use tabs_create_mcp or ` +
        `tabs_context_mcp and work only in your own tab`,
    );
  }

  if (name === "navigate") {
    const v = readOnly
      ? urlNavigationVerdict(args.url, urls)
      : navigationVerdict(args.url, origins);
    return v.ok ? allow(v.reason) : deny(v.reason);
  }

  if (name === "tabs_close_mcp" && isAnchorWithOthers(st, tabId)) {
    return deny(
      `tab ${tabId} anchors this session's tab group, and closing it while other tabs are open ` +
        `leaves them outside the group, still open in Chrome; close the other tabs first, ` +
        `newest first, and this one last, or, if it has left the allowed origin, navigate it ` +
        `back to ${(readOnly ? urls : origins).join(" or ")}`,
    );
  }

  const current = st.tabs[String(tabId)];
  if (name !== "tabs_close_mcp" && isQuarantinedFor(current, config)) {
    const where =
      current === UNKNOWN_URL || current === AMBIGUOUS_URL
        ? "the guard could not confirm which page it is on"
        : `it is now on ${normaliseOrigin(current) ?? "a page outside the allowed origin"}`;
    return deny(
      `tab ${tabId} has left the allowed origin (${where}); only tabs_close_mcp, or a ` +
        `navigate back to ${(readOnly ? urls : origins).join(" or ")}, is allowed on it`,
    );
  }

  if (name === "computer") {
    const v = computerVerdict(args);
    if (!v.ok) return deny(v.reason);
    if (readOnly && !READONLY_COMPUTER_ACTIONS.includes(args.action)) {
      return deny(
        `a read-only run may only look and scroll (${READONLY_COMPUTER_ACTIONS.join(", ")}), ` +
          `not ${args.action}`,
      );
    }
  }
  if (name === "file_upload") {
    const v = uploadVerdict(args, config);
    if (!v.ok) return deny(v.reason);
  }
  if (name === "javascript_tool") {
    const v = jsVerdict(args.text);
    if (!v.ok) return deny(v.reason);
  }
  return allow(`tab ${tabId}`);
}

// The one command the inspect capability allows, with plain words only: no
// pipes, separators, redirections, substitutions, quotes or globs.
const BASH_INSPECT_RE = /^dev-inspect(?: [A-Za-z0-9:_./=-]{1,64}){0,8}$/;

/** Whether a Bash command is exactly a dev-inspect call. Reasons never quote it. */
export function bashVerdict(command) {
  if (typeof command !== "string") return verdict(false, "Bash needs a command");
  if (!BASH_INSPECT_RE.test(command)) {
    return verdict(
      false,
      "the browser runner's Bash runs only `dev-inspect <command> [options]`, with plain words",
    );
  }
  return verdict(true, "dev-inspect");
}

/**
 * Whether a file_upload takes only files the run generated: every path a
 * regular file (not a symlink) whose real path is inside the fixtures dir.
 */
export function uploadVerdict(args, config, { fs = { lstatSync, realpathSync } } = {}) {
  const dir = config?.fixturesDir;
  if (typeof dir !== "string" || !dir) return verdict(false, "this run has no fixtures directory");
  const paths = args?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 10) {
    return verdict(false, "file_upload needs 1 to 10 paths from the run's fixtures");
  }
  let root;
  try {
    root = fs.realpathSync(dir);
  } catch {
    return verdict(false, "the run's fixtures directory is missing");
  }
  for (const p of paths) {
    if (typeof p !== "string" || !path.isAbsolute(p)) {
      return verdict(false, "file_upload paths must be absolute paths to the run's fixtures");
    }
    let st;
    let real;
    try {
      st = fs.lstatSync(p);
      real = fs.realpathSync(p);
    } catch {
      return verdict(false, "a file_upload path doesn't exist");
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return verdict(false, "file_upload takes regular files only, not links or folders");
    }
    if (path.dirname(real) !== root) {
      return verdict(false, "file_upload takes only files from the run's fixtures directory");
    }
  }
  return verdict(true, "the run's fixtures");
}

// Page JavaScript that would reach past the page: storage and cookies (the
// session lives there), navigation, other windows, network calls to anything
// but a relative path, and dynamic code. A denylist, so it is defence in
// depth: the app's CSP (ADR-0069), the off-origin tab quarantine and the
// report's secret scan are what actually limit it (ADR-0073).
export const MAX_JS_CHARS = 4096;
const JS_DENY = [
  [/\bdocument\s*\.\s*cookie\b/, "it reads or writes cookies"],
  [
    /\b(?:localStorage|sessionStorage|indexedDB|caches|cookieStore)\b/,
    "it touches browser storage",
  ],
  [/\b(?:location|history)\s*(?:\.\s*\w+\s*)?(?:=(?!=)|\()/, "it navigates the page"],
  [/\blocation\s*\[/, "it navigates the page"],
  [/\bwindow\s*\.\s*open\b|\bopen\s*\(/, "it opens a window"],
  [
    /\b(?:eval|Function|setTimeout|setInterval)\s*\(\s*['"`]|\bnew\s+Function\b|\beval\s*\(/,
    "it runs dynamic code",
  ],
  [/\bimport\s*\(|\bimportScripts\b/, "it loads code"],
  [/\b(?:WebSocket|EventSource|RTCPeerConnection|Worker|SharedWorker)\b/, "it opens a connection"],
  [
    /\bnavigator\s*\.\s*(?:sendBeacon|serviceWorker|clipboard|credentials)\b/,
    "it reaches past the page",
  ],
  [/\bpostMessage\b/, "it messages another context"],
  // No network calls at all: an API check is the shell lane's, and the
  // runner reads the page's own requests with read_network_requests. Any
  // mention of these names counts, so an alias (`const f = fetch`) does too.
  [/\b(?:fetch|XMLHttpRequest|sendBeacon|Request)\b/, "it makes a network request"],
  [/\bdocument\s*\.\s*(?:write|domain)\b/, "it loads or sends somewhere"],
  // An assignment (not a comparison) to an attribute that loads or sends.
  [/\.\s*(?:src|href|action|formAction|srcdoc|data)\s*=(?!=)/, "it loads or sends somewhere"],
  [
    /\bsetAttribute\s*\(\s*['"`](?:src|href|action|formaction|srcdoc|data)['"`]/i,
    "it loads or sends somewhere",
  ],
];
/** Whether page JavaScript stays read-only and on the page. Reasons never quote it. */
export function jsVerdict(code) {
  if (typeof code !== "string" || code.trim() === "") {
    return verdict(false, "javascript_tool needs code");
  }
  if (code.length > MAX_JS_CHARS)
    return verdict(false, `page JavaScript is limited to ${MAX_JS_CHARS} characters`);
  for (const [re, why] of JS_DENY) {
    if (re.test(code)) return verdict(false, `page JavaScript is refused because ${why}`);
  }
  return verdict(true, "read-only page JavaScript");
}

/**
 * Whether a `key` action's text is only plain keys. Reasons never repeat the
 * text: it lands in the decision log, and a model can put anything there.
 */
export function keyVerdict(text) {
  if (typeof text !== "string" || text.trim() === "") {
    return verdict(false, `computer key needs the key(s) to press; ${USE_CLICKS}`);
  }
  for (const token of text.trim().split(/\s+/)) {
    const lower = token.toLowerCase();
    if (ALLOWED_KEY_NAMES.includes(lower) || SELECT_ALL_CHORDS.includes(lower)) continue;
    if (token.includes("+")) {
      return verdict(
        false,
        `computer key refused a key chord: only cmd+a / ctrl+a (select all) is allowed, ` +
          `since other chords can reach browser shortcuts such as the address bar; ${USE_CLICKS}`,
      );
    }
    if (FUNCTION_KEY_RE.test(token)) {
      return verdict(false, `computer key refused a function key (F1–F24); ${USE_CLICKS}`);
    }
    if (PRINTABLE_CHAR_RE.test(token)) continue;
    return verdict(
      false,
      `computer key refused a key name it does not allow (allowed: Enter, Tab, Escape, ` +
        `Backspace, Delete, Space, arrow keys, Home, End, PageUp, PageDown, a single character, ` +
        `cmd+a / ctrl+a); ${USE_CLICKS}`,
    );
  }
  return verdict(true, "plain keys");
}

/** Whether a computer call stays on the page (rule 9 in the header comment). */
export function computerVerdict(input) {
  const args = isPlainObject(input) ? input : {};
  const action = args.action;
  if (typeof action !== "string" || !COMPUTER_ACTIONS.includes(action)) {
    const shown = typeof action === "string" && /^[a-z_]{1,32}$/.test(action) ? action : "that";
    return verdict(false, `computer action ${shown} is not one the guard allows; ${USE_CLICKS}`);
  }
  // The schema documents modifiers for clicks only, but nothing stops a model
  // from sending them on another action, so none may carry them.
  if (args.modifiers !== undefined && args.modifiers !== null && args.modifiers !== "") {
    return verdict(
      false,
      `computer ${action} with modifier keys is not allowed (a modified click can open a tab or ` +
        `window outside this session); use plain clicks on page elements instead`,
    );
  }
  if (action === "key") return keyVerdict(args.text);
  return verdict(true, action);
}

// ── PostToolUse ─────────────────────────────────────────────────────────────

/** tool_response as an array of content blocks, whichever shape it came in. */
function normaliseBlocks(response) {
  if (typeof response === "string") return [{ type: "text", text: response }];
  if (Array.isArray(response)) return response;
  if (isPlainObject(response) && Array.isArray(response.content)) return response.content;
  return [];
}

function recordUrl(map, id, url) {
  if (map.has(id) && map.get(id) !== url) map.set(id, AMBIGUOUS_URL);
  else if (!map.has(id)) map.set(id, url);
}

/**
 * Parse one text block as the extension's Tab Context block:
 *
 *   \n\nTab Context:
 *   - Executed on tabId: 1264169916
 *   - Available tabs:
 *     • tabId 1264169916: "Log in — Drafto" ("https://…vercel.app/login")
 *
 * Returns Map(tabId → url) or null. The block must match line for line; a
 * block that does not is not trusted at all, so a change in the format
 * quarantines tabs instead of leaving stale URLs in place.
 */
export function parseTabContextBlock(text) {
  if (typeof text !== "string") return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i += 1;
  if (lines[i]?.trim() !== "Tab Context:") return null;
  const tabs = new Map();
  let listing = false;
  for (i += 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (!listing && EXECUTED_ON_RE.test(trimmed)) continue;
    if (!listing && trimmed === "- Available tabs:") {
      listing = true;
      continue;
    }
    const m = listing ? TAB_LINE_RE.exec(line) : null;
    if (!m) return null;
    let url;
    try {
      JSON.parse(m[2]);
      url = JSON.parse(m[3]);
    } catch {
      return null;
    }
    const id = Number(m[1]);
    if (!isTabId(id) || typeof url !== "string") return null;
    recordUrl(tabs, String(id), url);
  }
  return listing ? tabs : null;
}

/**
 * The tab ids the response's Tab Context blocks say the tool ran on
 * (`- Executed on tabId: N`), as strings. Only blocks parseTabContextBlock
 * trusts count, so a page's text can't add one.
 */
export function executedOnTabIds(texts) {
  const ids = new Set();
  for (const t of texts) {
    if (!parseTabContextBlock(t)) continue;
    for (const line of t.replace(/\r\n/g, "\n").split("\n")) {
      const m = EXECUTED_ON_RE.exec(line.trim());
      if (m) ids.add(String(Number(m[1])));
    }
  }
  return ids;
}

/** tabs_context_mcp's first text block: {"availableTabs":[{tabId,title,url}],…}. */
export function parseAvailableTabsJson(text) {
  if (typeof text !== "string" || !text.trim().startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.availableTabs)) return null;
  const tabs = new Map();
  for (const t of parsed.availableTabs) {
    if (!isPlainObject(t) || !isTabId(t.tabId)) return null;
    recordUrl(tabs, String(t.tabId), typeof t.url === "string" ? t.url : AMBIGUOUS_URL);
  }
  return tabs;
}

/**
 * Syntactic check of a "Screenshot saved to:" path; null when acceptable.
 * The CLI re-checks on disk (real path, owner, mode, no symlinks) before it
 * copies anything.
 */
export function screenshotSourceProblem(p, { tmpRoots = defaultTmpRoots() } = {}) {
  if (typeof p !== "string" || p === "") return "no path";
  if (/[\u0000-\u001f\u007f]/.test(p)) return "the path has control characters";
  if (!path.isAbsolute(p)) return "the path is not absolute";
  if (path.normalize(p) !== p) return "the path is not normalised";
  if (!SCREENSHOT_NAME_RE.test(path.basename(p))) return "unexpected file name";
  const dir = path.dirname(p);
  if (!path.basename(dir).startsWith(SCREENSHOT_DIR_PREFIX)) return "unexpected directory";
  if (!tmpRoots.some((root) => isStrictlyUnder(dir, root))) return "not under the temp directory";
  return null;
}

function isStrictlyUnder(child, root) {
  if (typeof root !== "string" || !root) return false;
  const base = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return child.startsWith(base) && child.length > base.length;
}

export function defaultTmpRoots() {
  return [...new Set([os.tmpdir(), "/var/folders", "/private/var/folders"])];
}

/**
 * Fold one PostToolUse call into the session state. Pure: returns a new
 * state and the events the CLI acts on (`{copy: path}` for a screenshot,
 * `{front: tabId}` after a resize) or logs. Unknown and failed shapes always
 * move toward less access; resize_window's missing Tab Context is the one
 * exception (header comment, ADR-0122).
 */
export function applyPost({
  tool,
  input,
  responseBlocks,
  config,
  state,
  now = new Date().toISOString(),
  tmpRoots,
}) {
  const prev = validateState(state ?? emptyState());
  const next = {
    selected: prev.selected,
    tabs: { ...prev.tabs },
    ...(prev.anchor === undefined ? {} : { anchor: prev.anchor }),
    updatedAt: now,
  };
  const events = [];
  if (typeof tool !== "string" || !tool.startsWith(CHROME_PREFIX)) return { state: next, events };
  const name = tool.slice(CHROME_PREFIX.length);
  const args = isPlainObject(input) ? input : {};
  const texts = normaliseBlocks(responseBlocks)
    .filter((b) => isPlainObject(b) && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);
  const quarantinedBefore = new Set(
    Object.keys(next.tabs).filter((id) => isQuarantinedFor(next.tabs[id], config)),
  );

  if (name === "select_browser") {
    // Any outcome but a clean select of the pinned device closes the gate.
    const ok =
      typeof config?.deviceId === "string" &&
      args.deviceId === config.deviceId &&
      texts.some((t) => t.trimStart().startsWith("Selected browser"));
    next.selected = ok;
    events.push({ selected: ok });
  }

  // Every listing in one response describes the same tab group at the same
  // moment, so two that disagree about a tab mean one of them is not the
  // extension's: the tab becomes ambiguous (quarantined).
  const listings = texts.map(parseTabContextBlock).filter(Boolean);
  if (name === "tabs_context_mcp") {
    listings.push(...texts.map(parseAvailableTabsJson).filter(Boolean));
  }
  const observed = new Map();
  for (const listing of listings) {
    for (const [id, url] of listing) recordUrl(observed, id, url);
  }

  if (listings.length > 0) {
    // The listing is the whole group: an owned tab missing from it has been
    // closed or moved out, and is no longer this session's.
    for (const id of Object.keys(next.tabs)) {
      if (!observed.has(id)) {
        delete next.tabs[id];
        events.push({ gone: Number(id) });
      }
    }
    const adopted = [];
    for (const [id, url] of observed) {
      if (Object.hasOwn(next.tabs, id)) {
        next.tabs[id] = url;
      } else if (ADOPTING_TOOLS.has(name)) {
        next.tabs[id] = url;
        adopted.push(Number(id));
        events.push({ adopted: Number(id) });
      }
      if (url === AMBIGUOUS_URL && Object.hasOwn(next.tabs, id)) {
        events.push({ ambiguous: Number(id) });
      }
    }
    // The group's anchor (header comment): the first tab of the group
    // tabs_context_mcp builds. tabs_create_mcp only adds to a group. One
    // listing can both drop the old anchor and adopt a new group's tabs, so
    // an anchor this listing just took out of the session counts as none.
    if (
      name === "tabs_context_mcp" &&
      (next.anchor === undefined || !owns(next, next.anchor)) &&
      adopted.length > 0
    ) {
      next.anchor = String(Math.min(...adopted));
    }
  } else if (TAB_TOOLS.has(name) && isTabId(args.tabId) && owns(next, args.tabId)) {
    if (name === "resize_window") {
      // resize_window acts on the window, not the page, and its response
      // never has a Tab Context, so the tab keeps the page it was last
      // confirmed on (ADR-0122). The call reads nothing from the page, so the
      // residual risk in the header comment stays at one call: a navigation
      // that a click or the page's own resize handler started shows up in the
      // next call's Tab Context. pre still refuses a resize on a quarantined
      // tab.
      events.push({ resized: args.tabId });
    } else {
      // Every other successful tab tool reports the tab's page. When it did
      // not, the guard no longer knows where the tab is.
      next.tabs[String(args.tabId)] = UNKNOWN_URL;
      events.push({ unknown: args.tabId });
    }
  }

  if (name === "tabs_close_mcp" && isTabId(args.tabId)) {
    const closed = new RegExp(`^Closed tab ${args.tabId}\\.`);
    if (texts.some((t) => closed.test(t.trim())) && owns(next, args.tabId)) {
      delete next.tabs[String(args.tabId)];
      events.push({ closed: args.tabId });
    }
  }

  // Only computer saves screenshots; a page-reading tool's response is page
  // text, and a page could print a look-alike line.
  if (name === "computer") {
    // Where the tab was when the screenshot was taken, from this response's
    // own Tab Context: only a shot of an owned tab on the allowed origin may
    // be published (ADR-0096). A click's navigation can show up one call
    // late, so a neutral, unknown or off-origin page records false. So does a
    // response whose Tab Context doesn't say the tool ran on the tab asked
    // for (no `- Executed on tabId:` line, or another tab's): the pixels may
    // not be the owned tab's. Only a positive match counts. A read-only run
    // (allowUrls, ADR-0093) has no allowed origin, so its shots record false.
    const executed = executedOnTabIds(texts);
    const sameTab = executed.size > 0 && [...executed].every((id) => id === String(args.tabId));
    const tabUrl =
      isTabId(args.tabId) && owns(next, args.tabId) ? next.tabs[String(args.tabId)] : undefined;
    const origins = isReadOnly(config) ? [] : normaliseAllowList(config?.allowOrigins);
    const onOrigin = sameTab && typeof tabUrl === "string" && isAllowedNavigation(tabUrl, origins);
    for (const t of texts) {
      const m = SCREENSHOT_BLOCK_RE.exec(t.trim());
      if (!m) continue;
      const problem = screenshotSourceProblem(m[1], tmpRoots ? { tmpRoots } : undefined);
      events.push(problem ? { screenshotRejected: problem } : { copy: m[1], onOrigin });
    }
  }

  for (const id of Object.keys(next.tabs)) {
    if (!quarantinedBefore.has(id) && isQuarantinedFor(next.tabs[id], config)) {
      events.push({ quarantined: Number(id) });
    }
  }

  // An anchor whose tab was closed or left the group anchors nothing.
  if (next.anchor !== undefined && !owns(next, next.anchor)) delete next.anchor;

  // Chrome resizes only the tab in front of its window, so after a resize the
  // post hook brings the tab there (header comment, ADR-0122). Only a tab this
  // session owns that is on the allowed origin: never a quarantined or
  // neutral one, and never in a read-only run, which has no allowed origin.
  if (
    name === "resize_window" &&
    !isReadOnly(config) &&
    isTabId(args.tabId) &&
    owns(next, args.tabId) &&
    isAllowedNavigation(next.tabs[String(args.tabId)], normaliseAllowList(config?.allowOrigins))
  ) {
    events.push({ front: args.tabId });
  }
  return { state: next, events };
}

// ── Files ───────────────────────────────────────────────────────────────────

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** temp file + rename, mode 0600, in a 0700 directory. */
export function writeFileAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function loadConfig(file) {
  if (typeof file !== "string" || file === "") throw new Error("--config is required");
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`cannot read config ${file}: ${err.code ?? "not valid JSON"}`);
  }
  return validateConfig(raw);
}

export function sessionPaths(config, sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    throw new Error("the hook payload has no valid session_id");
  }
  return {
    state: path.join(config.stateDir, `${sessionId}.json`),
    poison: path.join(config.stateDir, `${sessionId}.poisoned`),
    lock: path.join(config.stateDir, `${sessionId}.lock`),
    log: path.join(config.logDir, `${sessionId}.jsonl`),
    // In-flight post markers: <sid>.post-<tool_use_id>.inflight. The session
    // id cannot contain a dot, so this prefix never matches another session.
    inflightPrefix: `${sessionId}.post-`,
    inflight: (toolUseId) =>
      path.join(config.stateDir, `${sessionId}.post-${inflightToken(toolUseId)}.inflight`),
  };
}

/** tool_use_id reduced to [A-Za-z0-9_-]; a random token when there is none. */
export function inflightToken(toolUseId) {
  const clean = typeof toolUseId === "string" ? toolUseId.replace(/[^A-Za-z0-9_-]/g, "") : "";
  return clean ? clean.slice(0, 128) : `anon-${randomBytes(8).toString("hex")}`;
}

/** The in-flight post markers that exist for this session right now. */
export function inflightPosts(config, sessionId) {
  const { inflightPrefix } = sessionPaths(config, sessionId);
  let names;
  try {
    names = readdirSync(config.stateDir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return names.filter((n) => n.startsWith(inflightPrefix) && n.endsWith(".inflight"));
}

/** A missing state file is a fresh session; an unreadable one is an error. */
export function readState(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return emptyState();
    throw err;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the session state file is not valid JSON");
  }
  return validateState(raw);
}

function appendLog(file, record) {
  ensureDir(path.dirname(file));
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Parallel tool calls run their PostToolUse hooks concurrently, and a lost
// read-modify-write could drop the update that quarantines a tab. mkdir is
// atomic, so it doubles as the lock; one left by a killed hook goes stale.
function withLock(lockPath, fn) {
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the session state lock");
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

/**
 * Copy (never move) a screenshot into the evidence directory. Re-checks on
 * disk what screenshotSourceProblem checked on paper: the directory really is
 * under the temp root, is ours and 0700 (as Claude Code creates it), and the
 * file is a regular file of ours, opened without following symlinks. Returns
 * the destination path.
 */
export function copyEvidence(src, evidenceDir, { tmpRoots = defaultTmpRoots() } = {}) {
  const problem = screenshotSourceProblem(src, { tmpRoots });
  if (problem) throw new Error(`screenshot path rejected: ${problem}`);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const dir = path.dirname(src);
  const realDir = realpathSync(dir);
  const realRoots = tmpRoots.flatMap((r) => {
    try {
      return [realpathSync(r)];
    } catch {
      return [];
    }
  });
  if (!realRoots.some((root) => isStrictlyUnder(realDir, root))) {
    throw new Error("screenshot directory resolves outside the temp directory");
  }
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory()) throw new Error("screenshot directory is not a directory");
  if ((uid !== null && dirStat.uid !== uid) || (dirStat.mode & 0o777) !== 0o700) {
    throw new Error("screenshot directory is not a private directory of this user");
  }
  const fd = openSync(src, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let data;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("screenshot is not a regular file");
    if (uid !== null && st.uid !== uid) throw new Error("screenshot is not owned by this user");
    if (st.size > MAX_SCREENSHOT_BYTES) throw new Error("screenshot is too large");
    data = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  ensureDir(evidenceDir);
  const ext = path.extname(src);
  const stem = path.basename(src, ext);
  for (let n = 0; n < 100; n += 1) {
    const dest = path.join(evidenceDir, n === 0 ? `${stem}${ext}` : `${stem}-${n}${ext}`);
    try {
      writeFileSync(dest, data, { mode: 0o600, flag: "wx" });
      return dest;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
  throw new Error("too many screenshots with the same name");
}

// ── Hooks ───────────────────────────────────────────────────────────────────

// Fixed message on purpose: JSON.parse errors quote the input, and the input
// holds tool_input (a form_input value can be a password).
function parsePayload(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("the hook payload is not valid JSON");
  }
  if (!isPlainObject(payload)) throw new Error("the hook payload is not a JSON object");
  return payload;
}

function logFields(payload) {
  const input = isPlainObject(payload.tool_input) ? payload.tool_input : {};
  const tool = typeof payload.tool_name === "string" ? payload.tool_name.slice(0, 200) : null;
  const fields = { tool };
  if (isTabId(input.tabId)) fields.tabId = input.tabId;
  if (tool === fullToolName("navigate")) fields.url = redactUrl(input.url);
  if (tool === fullToolName("file_upload") && Array.isArray(input.paths)) {
    fields.files = input.paths.map((p) => path.basename(String(p)).slice(0, 80)).slice(0, 10);
  }
  if (tool === fullToolName("javascript_tool") && typeof input.text === "string") {
    fields.code = input.text.slice(0, 2000);
  }
  if (tool === "Bash" && typeof input.command === "string") {
    fields.command = input.command.slice(0, 300);
  }
  return fields;
}

/** PreToolUse: {code: 0} allows, {code: 2, stderr} blocks. Never throws. */
export function runPreHook({ configPath, stdin, now = new Date().toISOString() }) {
  try {
    if (Buffer.byteLength(stdin ?? "") > MAX_PRE_PAYLOAD_BYTES) {
      throw new Error("the hook payload is too large");
    }
    const config = loadConfig(configPath);
    const payload = parsePayload(stdin);
    const paths = sessionPaths(config, payload.session_id);
    let decision;
    if (existsSync(paths.poison)) {
      decision = deny(
        "the guard lost track of this session's tabs after a failed post-call update; " +
          "the browser is off for the rest of this run",
      );
    } else if (inflightPosts(config, payload.session_id).length > 0) {
      // A post that is running, or that died before it recorded what its call
      // did (fact (b) in the header comment).
      decision = deny(INFLIGHT_REASON);
    } else {
      decision = decidePre({
        tool: payload.tool_name,
        input: payload.tool_input,
        config,
        state: readState(paths.state),
      });
    }
    // An unlogged decision is a failed decision.
    appendLog(paths.log, {
      at: now,
      event: "pre",
      ...logFields(payload),
      allow: decision.allow,
      reason: decision.reason,
    });
    if (decision.allow) return { code: 0, stderr: "" };
    return { code: 2, stderr: `Blocked by the factory browser guard: ${decision.reason}.\n` };
  } catch (err) {
    return {
      code: 2,
      stderr: `Blocked: the factory browser guard could not evaluate this call (${err.message}).\n`,
    };
  }
}

/** SessionStart: the canary record bash checks with `verify`. Always exit 0. */
export function runSessionStartHook({ configPath, stdin, now = new Date().toISOString() }) {
  try {
    const config = loadConfig(configPath);
    const payload = parsePayload(stdin);
    const paths = sessionPaths(config, payload.session_id);
    const source =
      typeof payload.source === "string" && /^[a-z_]{1,32}$/.test(payload.source)
        ? payload.source
        : "unknown";
    // A fresh session starts with nothing selected, no tabs, no poison and no
    // in-flight posts. A resume or compaction keeps what the session had.
    if (source === "startup") {
      writeFileAtomic(paths.state, `${JSON.stringify({ ...emptyState(), updatedAt: now })}\n`);
      rmSync(paths.poison, { force: true });
      for (const name of inflightPosts(config, payload.session_id)) {
        rmSync(path.join(config.stateDir, name), { force: true });
      }
    }
    appendLog(paths.log, {
      at: now,
      event: "session-start",
      tool: null,
      allow: null,
      reason: `source=${source}`,
    });
    return { code: 0, stderr: "" };
  } catch (err) {
    return { code: 0, stderr: `browser-guard session-start: ${err.message}\n` };
  }
}

const FRONT_SKIPPED = new Set(["not-found", "chrome-not-running"]);
const FRONT_FAILED = new Set(["automation-denied", "timeout", "osascript-failed"]);

/**
 * Carry out one {front: tabId} event and return its log record: {fronted},
 * {frontSkipped, tabId} or {frontFailed, tabId}. Never throws: a helper that
 * throws or answers in an unexpected shape counts as osascript-failed.
 */
function frontTab(bringTabToFront, tabId) {
  let r;
  try {
    r = bringTabToFront(tabId);
  } catch {
    r = null;
  }
  if (r?.ok === true && r.result === "fronted") return { fronted: tabId };
  if (r?.ok === true && FRONT_SKIPPED.has(r.result)) return { frontSkipped: r.result, tabId };
  const reason = r?.ok === false && FRONT_FAILED.has(r.reason) ? r.reason : "osascript-failed";
  return { frontFailed: reason, tabId };
}

/**
 * PostToolUse: update the session state under its lock, then copy any
 * screenshot into the evidence dir and bring a resized tab to the front of
 * its window (bringTabToFront is injectable so tests never run osascript).
 * Always exit 0 — the call already ran. If the state could not be updated,
 * the session is poisoned so every later pre denies: a quarantine the guard
 * failed to record must not be lost. The in-flight marker covers the case
 * where this process never gets to the catch at all (killed by its timeout):
 * it is left behind, and pre denies. Copies and fronting run only once the
 * state is written and the marker removed, so neither holds pre's in-flight
 * gate, and neither one's failure touches the state or the session.
 */
export function runPostHook({
  configPath,
  stdin,
  now = new Date().toISOString(),
  tmpRoots,
  bringTabToFront = defaultBringTabToFront,
}) {
  let config;
  let payload;
  let paths;
  try {
    config = loadConfig(configPath);
    payload = parsePayload(stdin);
    paths = sessionPaths(config, payload.session_id);
  } catch (err) {
    return { code: 0, stderr: `browser-guard post: ${err.message}\n` };
  }
  const record = { at: now, event: "post", ...logFields(payload), allow: null, reason: "ok" };
  let stderr = "";
  let events = [];
  let inflight = null;
  try {
    // First, before anything can fail or hang: mark this post in flight.
    inflight = paths.inflight(payload.tool_use_id);
    ensureDir(path.dirname(inflight));
    writeFileSync(inflight, `${now} ${record.tool ?? "?"}\n`, { mode: 0o600 });
    withLock(paths.lock, () => {
      const result = applyPost({
        tool: payload.tool_name,
        input: payload.tool_input,
        responseBlocks: payload.tool_response,
        config,
        state: readState(paths.state),
        now,
        tmpRoots,
      });
      writeFileAtomic(paths.state, `${JSON.stringify(result.state)}\n`);
      events = result.events;
    });
  } catch (err) {
    record.reason = `state update failed, session poisoned: ${err.message}`;
    try {
      writeFileSync(paths.poison, `${now} ${err.message}\n`, { mode: 0o600 });
    } catch (poisonErr) {
      // Leave the in-flight marker in place: with no poison written it is the
      // only thing that still stops the session.
      inflight = null;
      stderr += `browser-guard post: could not poison the session: ${poisonErr.message}\n`;
    }
  } finally {
    if (inflight) rmSync(inflight, { force: true });
  }
  const logged = [];
  for (const e of events) {
    if (Object.hasOwn(e, "front")) {
      logged.push(frontTab(bringTabToFront, e.front));
      continue;
    }
    if (!e.copy) {
      logged.push(e);
      continue;
    }
    try {
      logged.push({
        copied: path.basename(copyEvidence(e.copy, config.evidenceDir, { tmpRoots })),
        onOrigin: e.onOrigin === true,
      });
    } catch (err) {
      logged.push({ copyFailed: err.message });
    }
  }
  if (logged.length) record.events = logged;
  try {
    appendLog(paths.log, record);
  } catch (err) {
    stderr += `browser-guard post: could not write the decision log: ${err.message}\n`;
  }
  return { code: 0, stderr };
}

/**
 * The tab ids the session's state file still owns; none when there is no
 * file or it can't be read. Lenient on purpose: it only feeds a warning, and
 * a poisoned session's state may not validate.
 */
function ownedTabIds(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return isPlainObject(raw?.tabs) ? Object.keys(raw.tabs) : [];
  } catch {
    return [];
  }
}

const FRONT_REASON_RE = /^[a-z][a-z-]{0,39}$/;

/**
 * Counts from a session's decision log and state file. sessionStart false =
 * hooks never loaded. openTabs: tabs the session still owns at the end.
 * droppedTabs: tabs that left the group other than by their own
 * tabs_close_mcp (a `gone` in any other call's record), not counting one the
 * session got back or closed later. Both counts are tabs the run didn't
 * close, and neither is checked against Chrome: a `gone` means closed or
 * moved out (applyPost), and the runner has no way to close a tab but
 * tabs_close_mcp, so a dropped tab is still open unless something outside the
 * run (a person, a page's own window.close(), a crash) closed it. The
 * warning they feed says "may have left" for that reason. frontFailed: the
 * times bringTabToFront failed, and frontFailedReason the first failure's
 * reason (null when none failed).
 */
export function verifySession({ configPath, session }) {
  const config = loadConfig(configPath);
  const paths = sessionPaths(config, session);
  let text = "";
  try {
    text = readFileSync(paths.log, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const counts = {
    sessionStart: false,
    pre: 0,
    denied: 0,
    post: 0,
    openTabs: 0,
    droppedTabs: 0,
    frontFailed: 0,
    frontFailedReason: null,
  };
  const dropped = new Set();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.event === "session-start") counts.sessionStart = true;
    else if (r?.event === "pre") {
      counts.pre += 1;
      if (r.allow === false) counts.denied += 1;
    } else if (r?.event === "post") {
      counts.post += 1;
      const closing =
        r.tool === fullToolName("tabs_close_mcp") && isTabId(r.tabId) ? r.tabId : null;
      for (const e of Array.isArray(r.events) ? r.events : []) {
        if (!isPlainObject(e)) continue;
        if (isTabId(e.gone)) {
          if (e.gone === closing) dropped.delete(e.gone);
          else dropped.add(e.gone);
        }
        if (isTabId(e.closed)) dropped.delete(e.closed);
        if (Object.hasOwn(e, "frontFailed")) {
          counts.frontFailed += 1;
          if (counts.frontFailedReason === null) {
            const why = e.frontFailed;
            counts.frontFailedReason =
              typeof why === "string" && FRONT_REASON_RE.test(why) ? why : "unknown";
          }
        }
      }
    }
  }
  const open = ownedTabIds(paths.state);
  counts.openTabs = open.length;
  for (const id of open) dropped.delete(Number(id));
  counts.droppedTabs = dropped.size;
  return counts;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  browser-guard.mjs config --out <cfg.json> --device <uuid> --allow-origin <origin> [--allow-origin …]
                           --log-dir <dir> --state-dir <dir> --evidence-dir <dir>
                           [--capability uploads|js|inspect …] [--fixtures-dir <dir>]
  browser-guard.mjs settings --config <cfg.json> --out <settings.json> [--perl <path>]
  browser-guard.mjs hook <session-start|pre|post> --config <cfg.json>   (payload on stdin)
  browser-guard.mjs verify --config <cfg.json> --session <uuid>
  browser-guard.mjs allowed-tools [--config <cfg.json>]
  browser-guard.mjs session-tools --config <cfg.json>
`;

const CLI_OPTIONS = {
  config: { type: "string" },
  out: { type: "string" },
  device: { type: "string" },
  "allow-origin": { type: "string", multiple: true },
  "allow-url": { type: "string", multiple: true },
  "log-dir": { type: "string" },
  "state-dir": { type: "string" },
  "evidence-dir": { type: "string" },
  capability: { type: "string", multiple: true },
  "fixtures-dir": { type: "string" },
  session: { type: "string" },
  perl: { type: "string" },
};

function required(values, key) {
  const v = values[key];
  if (typeof v !== "string" || v === "") throw new Error(`--${key} is required`);
  return v;
}

function assertExecutable(label, p) {
  if (!path.isAbsolute(p)) throw new Error(`${label} must be an absolute path: ${p}`);
  try {
    if (!statSync(p).isFile()) throw new Error("not a file");
    accessSync(p, fsConstants.X_OK);
  } catch {
    throw new Error(`${label} is not an executable file at ${p}`);
  }
}

function ownPath() {
  return realpathSync(fileURLToPath(import.meta.url));
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Run the CLI. Returns the exit code; output goes through the injected
 * streams. A `hook pre` invocation exits 2 on ANY failure, usage errors
 * included.
 */
export async function main(
  argv,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {},
) {
  const [cmd, ...rest] = argv;
  const isPre = cmd === "hook" && rest[0] === "pre";
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    });

    if (cmd === "config") {
      const config = validateConfig({
        deviceId: required(values, "device"),
        allowOrigins: values["allow-origin"] ?? [],
        allowUrls: values["allow-url"] ?? [],
        logDir: path.resolve(required(values, "log-dir")),
        stateDir: path.resolve(required(values, "state-dir")),
        evidenceDir: path.resolve(required(values, "evidence-dir")),
        capabilities: values.capability ?? [],
        ...(values["fixtures-dir"] ? { fixturesDir: path.resolve(values["fixtures-dir"]) } : {}),
      });
      writeFileAtomic(
        path.resolve(required(values, "out")),
        `${JSON.stringify(config, null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === "settings") {
      const configPath = path.resolve(required(values, "config"));
      const config = loadConfig(configPath); // a broken config fails here, not at hook time
      // The pre hook only fails closed on a hang through perl's alarm, so the
      // runner must not start with a settings file whose wrapper is missing.
      const perlPath = values.perl ?? DEFAULT_PERL_PATH;
      assertExecutable("perl", perlPath);
      const settings = buildGuardSettings({
        nodePath: process.execPath,
        guardPath: ownPath(),
        configPath,
        perlPath,
        config,
      });
      writeFileAtomic(
        path.resolve(required(values, "out")),
        `${JSON.stringify(settings, null, 2)}\n`,
      );
      return 0;
    }

    if (cmd === "hook") {
      const mode = positionals[0];
      const run = { pre: runPreHook, post: runPostHook, "session-start": runSessionStartHook }[
        mode
      ];
      if (!run || positionals.length !== 1)
        throw new Error("hook needs one of session-start, pre, post");
      const configPath = path.resolve(required(values, "config"));
      const result = run({ configPath, stdin: await readAll(stdin) });
      if (result.stderr) stderr.write(result.stderr);
      return result.code;
    }

    if (cmd === "verify") {
      const counts = verifySession({
        configPath: path.resolve(required(values, "config")),
        session: required(values, "session"),
      });
      stdout.write(`${JSON.stringify(counts)}\n`);
      return counts.sessionStart ? 0 : 1;
    }

    if (cmd === "allowed-tools") {
      const config = values.config ? loadConfig(path.resolve(values.config)) : null;
      stdout.write(`${allowedToolsArg(config)}\n`);
      return 0;
    }

    if (cmd === "session-tools") {
      const config = loadConfig(path.resolve(required(values, "config")));
      stdout.write(`${sessionToolsArg(config)}\n`);
      return 0;
    }

    stderr.write(USAGE);
    return isPre ? 2 : 1;
  } catch (err) {
    if (isPre) {
      stderr.write(`Blocked: the factory browser guard could not run (${err.message}).\n`);
      return 2;
    }
    stderr.write(`browser-guard: ${err.message}\n`);
    // A broken session-start/post hook must not fail the tool call; the
    // missing log records are what bash acts on.
    return cmd === "hook" ? 0 : 1;
  }
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const isPre = argv[0] === "hook" && argv[1] === "pre";
  main(argv).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`browser-guard: ${err?.message ?? err}\n`);
      process.exitCode = isPre ? 2 : 1;
    },
  );
}
