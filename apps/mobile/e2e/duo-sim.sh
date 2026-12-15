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
#                device must be booted
#
# DeviceHub has one window, showing the device selected in its sidebar, and it
# doesn't switch back to a device a script shut down and booted again (the store
# screenshot run reboots the Duo after the iPhone and iPad passes). When its
# window shows another device, the script selects this one's sidebar row by
# setting the row's AXSelected: no mouse click, so nothing can land on another
# control. A click by screen position once opened DeviceHub's "Remove iPhone
# Duo?" dialog.
#
# Exits 0 once the control is pressed and the device has had time to settle,
# 1 when DeviceHub, the device's sidebar row or the control can't be found.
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

-- The sidebar AXOutline, searched breadth-limited like findButton.
on findOutline(el, depth)
  tell application "System Events"
    if depth > 6 then return missing value
    try
      repeat with c in (UI elements of el)
        try
          set r to role of c
          if r is "AXOutline" then return c
          if r is in {"AXGroup", "AXSplitGroup", "AXScrollArea", "AXLayoutArea"} then
            set found to my findOutline(c, depth + 1)
            if found is not missing value then return found
          end if
        end try
      end repeat
    end try
  end tell
  return missing value
end findOutline

-- The window showing the device: "<name> – iOS 27.2". The name in full, so
-- "iPhone Duo" never picks "iPhone Duo 2".
on deviceWindow(deviceName)
  tell application "System Events" to tell process "DeviceHub"
    repeat with w in windows
      if (name of w) is deviceName or (name of w) starts with (deviceName & " – ") then return w
    end repeat
  end tell
  return missing value
end deviceWindow

-- Selects the sidebar row of the device in the DeviceHub window (AXSelected, no
-- click). Returns true once a row named exactly deviceName was selected.
on selectDevice(deviceName)
  tell application "System Events" to tell process "DeviceHub"
    if (count of windows) is 0 then return false
    set theOutline to my findOutline(window 1, 0)
    if theOutline is missing value then return false
    repeat with r in (rows of theOutline)
      try
        if (value of static text 1 of UI element 1 of r) is deviceName then
          set selected of r to true
          return true
        end if
      end try
    end repeat
  end tell
  return false
end selectDevice

on run argv
  set deviceName to item 1 of argv
  set controlKind to item 2 of argv
  set wanted to item 3 of argv
  tell application "DeviceHub" to activate
  delay 0.5
  set target to my deviceWindow(deviceName)
  if target is missing value then
    if not my selectDevice(deviceName) then return "no-window"
    repeat 10 times
      delay 0.5
      set target to my deviceWindow(deviceName)
      if target is not missing value then exit repeat
    end repeat
    if target is missing value then return "no-window"
  end if
  tell application "System Events" to tell process "DeviceHub"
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
    echo "Error: DeviceHub has no window for '$DEVICE_NAME' and its sidebar has no row of that name to select. Boot the device and open DeviceHub." >&2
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
