#!/bin/bash
# Folds, unfolds and turns the iPhone Duo simulator (ADR-0119).
#
# simctl has no fold command, and switching the Duo's displays with
# `simctl io <udid> screenConfig --display=<n> power on|off` does not fold it:
# SpringBoard hangs on a spinner and then crashes. The posture lives in Xcode
# 27's DeviceHub.app (it replaced Simulator.app): its device toolbar has three
# buttons whose help text is "Closed", "Partially Open" and "Open". This script
# presses one of them through System Events, so the terminal running it needs
# Accessibility access (System Settings → Privacy & Security → Accessibility).
#
# The orientation is DeviceHub's Device → Orientation menu. It is the whole
# device's: held upright and unfolded (Portrait) the inner display is WIDE
# (951×669 pt, screenshots 2853×2007), and it is tall (669×951 pt, 2007×2853)
# only with the device in Landscape.
#
# Usage: duo-sim.sh posture <closed|open|partial> [device name]
#        duo-sim.sh orientation <portrait|landscape-left|landscape-right> [device name]
#   device name  the DeviceHub window to drive (default "iPhone Duo"); the
#                device must be booted and open in DeviceHub
#
# Exits 0 once the control is pressed and the device has had time to settle,
# 1 when DeviceHub, the device's window or the control can't be found.
set -euo pipefail

COMMAND="${1:-}"
VALUE="${2:-}"
DEVICE_NAME="${3:-iPhone Duo}"

usage() {
  echo "Usage: $0 posture <closed|open|partial> [device name]" >&2
  echo "       $0 orientation <portrait|landscape-left|landscape-right> [device name]" >&2
  exit 2
}

case "$COMMAND:$VALUE" in
  posture:closed) KIND=button LABEL="Closed" ;;
  posture:open) KIND=button LABEL="Open" ;;
  posture:partial) KIND=button LABEL="Partially Open" ;;
  orientation:portrait) KIND=menu LABEL="Portrait" ;;
  orientation:landscape-left) KIND=menu LABEL="Landscape Left" ;;
  orientation:landscape-right) KIND=menu LABEL="Landscape Right" ;;
  *) usage ;;
esac

DEVICEHUB="$(xcode-select -p)/../Applications/DeviceHub.app"
if ! pgrep -xq DeviceHub; then
  [ -d "$DEVICEHUB" ] || {
    echo "Error: DeviceHub.app not found at $DEVICEHUB (needs Xcode 27 or later)." >&2
    exit 1
  }
  open "$DEVICEHUB"
  sleep 5
fi

# Breadth-limited search for the button: `entire contents` on DeviceHub's
# window takes minutes. The posture buttons sit a few groups down, next to
# Rotate Right.
RESULT=$(
  osascript - "$DEVICE_NAME" "$KIND" "$LABEL" << 'APPLESCRIPT' 2>&1 || true
on findButton(el, wanted, depth)
  tell application "System Events"
    if depth > 8 then return missing value
    try
      repeat with b in (buttons of el)
        try
          if (help of b) is wanted then return b
        end try
      end repeat
    end try
    try
      repeat with c in (UI elements of el)
        try
          if (role of c) is in {"AXGroup", "AXSplitGroup", "AXToolbar", "AXScrollArea", "AXLayoutArea"} then
            set found to my findButton(c, wanted, depth + 1)
            if found is not missing value then return found
          end if
        end try
      end repeat
    end try
  end tell
  return missing value
end findButton

on run argv
  set deviceName to item 1 of argv
  set controlKind to item 2 of argv
  set wanted to item 3 of argv
  tell application "DeviceHub" to activate
  delay 0.5
  tell application "System Events" to tell process "DeviceHub"
    set target to missing value
    repeat with w in windows
      -- "<name> – iOS 27.2": the name in full, so "iPhone Duo" never picks
      -- "iPhone Duo 2".
      if (name of w) is deviceName or (name of w) starts with (deviceName & " – ") then
        set target to w
        exit repeat
      end if
    end repeat
    if target is missing value then return "no-window"
    -- Menus act on the device in the front window.
    perform action "AXRaise" of target
    if controlKind is "menu" then
      try
        click menu item wanted of menu 1 of menu item "Orientation" of menu 1 of menu bar item "Device" of menu bar 1
      on error
        return "no-control"
      end try
      return "pressed"
    end if
    set b to my findButton(target, wanted, 0)
    if b is missing value then return "no-control"
    click b
    return "pressed"
  end tell
end run
APPLESCRIPT
)

case "$RESULT" in
  pressed)
    # SpringBoard moves the app to the other display (or rotates it) and
    # re-lays it out.
    sleep 3
    echo "✓ $DEVICE_NAME: $LABEL"
    ;;
  no-window)
    echo "Error: no DeviceHub window for '$DEVICE_NAME'. Boot it and select it in DeviceHub's sidebar." >&2
    exit 1
    ;;
  no-control)
    echo "Error: DeviceHub's '$LABEL' $COMMAND control wasn't found for '$DEVICE_NAME'." >&2
    exit 1
    ;;
  *)
    echo "Error: driving DeviceHub failed: $RESULT" >&2
    echo "The terminal needs Accessibility access (System Settings → Privacy & Security → Accessibility)." >&2
    exit 1
    ;;
esac
