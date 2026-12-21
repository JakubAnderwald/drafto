# 0122 — The Browser Runner Fronts Its Tab After a Resize and Closes Its First Tab Last

- **Status**: Accepted (amends [0051](./0051-factory-browser-runner.md))
- **Date**: 2026-12-19
- **Authors**: Jakub Anderwald, with Claude Code

## Context

The factory's browser runner ([ADR-0051](./0051-factory-browser-runner.md)) drives the Mac mini's own Chrome through Claude in Chrome, under `scripts/lib/browser-guard.mjs`. Both of #986's verify runs had a scenario step that narrows the window with a note open, and both went wrong in three ways (#1002):

1. **An open tab kept its old width.** `resize_window` reported success, but the tab in use kept its viewport. Only a tab opened afterwards took the new size.
2. **The guard blocked the tab right after the resize.** Every `resize_window` post logged `{unknown}` and then `{quarantined}`. A `resize_window` response has no Tab Context block. `applyPost` treats a tab tool whose response doesn't report the tab's page as a tab whose page is unknown, and an unknown page is quarantined, because the guard moves every unknown or failed shape toward less access. #1006, filed from the second run as "browser guard loses a tab's origin after resize_window", is the same bug.
3. **Tabs dropped out of the runner's group.** Run 1 left three tabs open in Chrome. Each dropped out right after the runner closed the group's first tab, the one `tabs_context_mcp` created, while a newer tab was still open. The next `tabs_context_mcp` started a new group, and the guard refused to close a tab the session no longer owned, as it should. Run 2 kept its first tab to the end, closed the others newest-first, and left nothing open.

Measurements in the Mac mini's Chrome on 2026-12-19, with the display awake, widths read with `javascript_tool` and the window frame with AppleScript (the evidence note on #1002), explain the first:

- **Chrome resizes only the tab in front of a window.** A background tab keeps the size it had when it was last in front. The extension makes every tab report `document.visibilityState === "visible"`, so the page can't tell. The tell is `outerHeight === innerHeight`: a background tab reports no browser chrome in its outer size.
- **`tabs_create_mcp` and `navigate` don't bring a tab to the front**, so the runner's tab is often a background tab in a window whose front tab is someone else's. The extension has no tool that activates a tab.
- **A tab brought to the front** (AppleScript's `set active tab index`) takes the window's size at once and follows every later `resize_window`.
- **Chrome's AppleScript tab ids are the extension's `tabId`s.** They matched for both tabs measured. Neither Chrome nor the extension documents it.

## Decision

1. **The guard brings the runner's tab to the front after a resize, in PostToolUse.** After a `resize_window` on a tab the session owns that is on the allowed origin (not quarantined, and not a blank or new-tab page), `applyPost` emits a `{front: <tabId>}` event and stays pure. A read-only run ([ADR-0093](./0093-weekly-hosting-usage-readout.md)) can't resize at all. `runPostHook` carries out `front` events the way it carries out screenshot copies: after the state is written and the in-flight marker is removed, so a slow `osascript` never holds pre's in-flight gate. It calls `bringTabToFront` from `scripts/lib/chrome-tab-front.mjs`, which:
   - runs `/usr/bin/osascript` with one fixed script (`FRONT_TAB_SCRIPT`) and the tab id as its only argument (`on run argv`). The id never goes into the script text, and an id that isn't 1–16 digits is refused without running anything;
   - does nothing unless Google Chrome is already running (`application "Google Chrome" is running`), so it never launches Chrome. It never calls `activate`;
   - walks every window's tabs and sets `active tab index` on the window that holds the tab with that `id`;
   - gives up after 5 seconds (`FRONT_TIMEOUT_MS`), well inside post's 15-second hook timeout, and never throws.

   The decision log records `{fronted: <tabId>}`, `{frontSkipped: "not-found" | "chrome-not-running"}`, or `{frontFailed: <reason>}` with the tab id, where the reason is `automation-denied` (AppleScript error -1743), `timeout` or `osascript-failed`. A failure never poisons the session or changes its state. The runner's tab stays in front afterwards: the guard doesn't give the front back to the tab that had it.

   This is the guard's one side effect outside its own files (decision log, state and evidence copies). The script is fixed text. Its only input is a tab id the guard has validated as digits and seen in this session's own group on the allowed origin. It runs only in post, after a resize pre allowed, and nothing the runner writes reaches it.

2. **`resize_window` is a window-level tool.** When its response has no Tab Context, the tab keeps its last confirmed page and the log records `{resized: <tabId>}`. A response that does carry a listing is applied as before, so a listing that shows the tab off the origin still quarantines it. Every other tab tool with no Tab Context still leaves its tab's page unknown. Pre still refuses a resize on a quarantined tab.

   This relaxes "unknown shapes move toward less access" for this one tool. The residual risk stays where ADR-0051 put it, at one page call. `resize_window` reads nothing from the page and returns nothing from it. A navigation started by an earlier click, or by the page's own resize handler, shows up in the next call's Tab Context, exactly as it does without a resize, and that call's post quarantines the tab.

3. **The runner checks that its tab followed** (`scripts/factory-browser-prompt.md`, a paragraph under rule 3). After each `resize_window` it reads `[innerWidth, innerHeight, outerWidth, outerHeight]` with `javascript_tool` when `capabilities.js` is on, and otherwise judges from a screenshot's width. The tab followed when `innerWidth` matches the requested width, allowing for a scrollbar, and `outerHeight` differs from `innerHeight`. If it didn't follow, the runner calls `resize_window` once more with the same size: by then the guard has brought the tab to the front. If it still didn't, the runner does the step in a new tab and says so in the step's Evidence cell. A step that needs the resize to happen with something already open, such as a note, is then WARN, not PASS. The run notes record the requested and observed widths once.

4. **The first tab anchors the group.** The guard's state gains an optional `anchor`. It is set when `tabs_context_mcp` adopts tabs while the session has no anchor (the lowest adopted id), and cleared when that tab is gone or closed. Pre denies `tabs_close_mcp` on the anchor while the session owns any other tab. The deny reason says to close the other tabs newest-first, or to navigate the anchor back to the origin. The prompt's rule 3 gives the same order: keep the first tab open, close the others newest-first, and close the first tab last. Its rule 4 says a drifted anchor is navigated back to `target.url` while other tabs are open, not closed. A quarantined tab may still be navigated back to the origin.

5. **Leftover tabs and fronting failures reach the factory log.** `browser-guard.mjs verify` prints one line of JSON, `{sessionStart, pre, denied, post, openTabs, droppedTabs, frontFailed, frontFailedReason}`, and still exits 0 only when the SessionStart record is there. `openTabs` counts the tabs the session still owned when it ended. `droppedTabs` counts the tabs that left its group without the runner closing them. Neither count is checked against Chrome. The guard's `gone` means a tab was closed or moved out of the group, and the runner can close a tab only with `tabs_close_mcp`, so a dropped tab is still open unless something outside the run closed it (a person, a page's own `window.close()`, a crash). `frontFailed` counts fronting failures, and `frontFailedReason` is the first one's reason. `run_browser_task` in `scripts/factory-agent.sh` keeps that JSON, which still goes to the log, and logs:
   - `WARNING: the browser runner may have left <n> tab(s) open in Chrome (session <uuid>); close any still open by hand` when `openTabs + droppedTabs` is above 0. It says "may have" because neither count is checked against Chrome;
   - `WARNING: the browser guard couldn't bring the runner's tab to the front after resize_window (<reason>, session <uuid>)` when `frontFailed` is above 0. With `automation-denied`, it also points to the runbook's one-time Automation grant ([factory-runbook.md](../operations/factory-runbook.md), "Resizing and the front tab").

   Neither changes the run's result.

## Consequences

- **Positive**:
  - A step that narrows the window with a note open can run as written, in the tab that holds the note.
  - A resize no longer quarantines the runner's tab, so the next call on it needs no navigate and no extra `tabs_context_mcp`.
  - A run that follows the close order can close every tab it opened, and the guard stops the one close that orphaned tabs.
  - Tabs left in Chrome and a missing Automation grant show up as WARNINGs in `logs/factory/factory-agent-browser-<date>.log`, not only in Chrome or a decision log.
- **Negative**:
  - **macOS Automation permission.** `osascript` sends Apple Events to Chrome, which macOS allows per app. Under launchd, the first attempt raises a prompt that nobody at the Mac mini answers. The helper's timeout ends the attempt, the decision log records `automation-denied` or `timeout`, bash logs the WARNING, and the runner falls back to a new tab. Until an operator grants it once, a resized step runs only through that fallback. The code doesn't show which process the Automation entry belongs to (node, bash or claude); the prompt names it. A Node or Claude Code upgrade may ask again.
  - **The visible tab changes in the operator's Chrome.** Fronting switches the visible tab of the window that holds the runner's group, so someone using that window during a run sees their tab switch. Chrome isn't activated, so keyboard focus stays where it was. The runner's tab stays in front until the runner closes it, and Chrome then shows a neighbouring tab.
  - **The guard has a side effect outside its own files** for the first time. It is bounded as decision 1 describes. The verification lane's guard (`scripts/lib/verify-guard.mjs`) is a separate hook and still denies `osascript`.
  - **AppleScript tab ids equal the extension's `tabId`s by observation, not by contract.** If a later Chrome or extension breaks that, the helper reports `not-found`, the log records `frontSkipped`, and the runner falls back to a new tab. At worst, an id that matches another tab brings that tab to the front, which changes only what is visible.
  - **The anchor rule rests on extension behaviour inferred from the logs,** not read in its code. If the extension's real rule differs, the refusal only constrains the close order, and the WARNING still flags anything left open.
  - One measured `resize_window` on a background tab left even the window frame unchanged, and it didn't reproduce. The runner's single retry covers it, because by then the tab is in front.
- **Neutral**:
  - `anchor` is optional in the state file. State files are per run, so a run in flight while the factory updates still validates.
  - The card that made this change can't exercise it: the runner runs from the factory checkout on `main`. The first verify run after the merge that has a resize step is the real check. Its decision log should show `{resized}` and then `{fronted}` (or a `{frontFailed}` reason) after `resize_window`, no `{unknown}`, and no tab gone without a close.
  - #1006 is a duplicate of decision 2.

## Alternatives Considered

- **A separate PreToolUse hook on `resize_window` that fronts the tab.** Rejected: hooks on the same call run in parallel, so it can't know the guard's verdict. It would front a tab for a call the guard denies, such as a resize on a quarantined tab.
- **Fronting in pre.** Rejected: pre runs under the perl alarm (`PRE_ALARM_SEC`) and only decides. A slow `osascript`, such as an Automation prompt waiting for an answer, would run into the alarm and deny the call. Pre also can't know that the resize ran. Post does, and knows where the tab is.
- **Giving the front back to the previous tab after the resize.** Rejected: the runner's tab would be a background tab again and stop following resizes, so the next resize in the run would go stale and need fronting again.
- **`activate` Chrome as well.** Rejected: it steals keyboard focus from whoever is using the Mac mini, and setting `active tab index` alone is enough for the tab to follow.
- **Keep the page for every tab tool whose response has no Tab Context.** Rejected: a tool that acts on the page and doesn't report where the tab ended up could hide a navigation. Only `resize_window` reads nothing from the page.
- **Always run a resized step in a new tab.** Rejected as the fix: a step that resizes with a note already open can't be run as written that way. It stays the fallback.
- **Let the guard adopt tabs that dropped out of the group, so the runner can close them.** Rejected: those tabs are no longer in the session's own group, and "own tabs only" is what keeps the runner away from the operator's other tabs.
