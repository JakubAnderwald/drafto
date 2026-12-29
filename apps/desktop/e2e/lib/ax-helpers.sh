#!/bin/bash
# Accessibility helpers for driving the Drafto macOS app from shell scripts.
# Elements are found by accessibilityLabel/description (System Events), not by
# index, and clicked at their centre with cliclick. Sourced by e2e/run-e2e.sh
# and store/screenshots/generate-macos.sh.
#
# A ScrollView is a scroll area in the accessibility tree, and its rows are
# children of that scroll area, not of the window: the sidebar's notebooks, the
# note list's notes and the trash list's notes. Window-level controls (Search,
# New notebook, Trash, Sync status, App menu, New note…) stay direct children
# of window 1. The lookups below search both.

get_element_count() {
  osascript -e '
  tell application "System Events"
    tell process "Drafto"
      return count of UI elements of window 1
    end tell
  end tell
  '
}

# "<i>:<desc>" for each described direct child of window 1, then
# "<k>.<j>:<desc>" for each described row j of scroll area k.
get_all_descs() {
  osascript -e '
  tell application "System Events"
    tell process "Drafto"
      set results to {}
      repeat with i from 1 to count of UI elements of window 1
        try
          set d to description of UI element i of window 1
          if d is not "" then
            set end of results to (i as text) & ":" & d
          end if
        end try
      end repeat
      repeat with k from 1 to count of scroll areas of window 1
        try
          set areaItems to UI elements of scroll area k of window 1
          repeat with j from 1 to count of areaItems
            try
              set d to description of item j of areaItems
              if d is not "" then
                set end of results to (k as text) & "." & (j as text) & ":" & d
              end if
            end try
          end repeat
        end try
      end repeat
      return results
    end tell
  end tell
  '
}

# Find a direct child of window 1 by its accessibility description (substring
# match) and print its index, or 0. Rows inside a scroll area are not searched:
# use find_element_center_by_desc for those.
find_element_by_desc() {
  local desc=$1
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with i from 1 to count of UI elements of window 1
        try
          set d to description of UI element i of window 1
          if d contains \"$desc\" then return i
        end try
      end repeat
      return 0
    end tell
  end tell
  " 2>/dev/null
}

# Print the centre ("x,y") of the first element whose accessibility description
# contains $1, or nothing. Searches the direct children of window 1 first, then
# the rows of each scroll area. A row scrolled out of its scroll area's visible
# frame is skipped: a click at its centre would land on whatever is drawn there.
find_element_center_by_desc() {
  local desc=$1
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with el in (UI elements of window 1)
        try
          if description of el contains \"$desc\" then
            set p to position of el
            set s to size of el
            set cx to (item 1 of p) + (item 1 of s) / 2
            set cy to (item 2 of p) + (item 2 of s) / 2
            return (cx as integer as text) & \",\" & (cy as integer as text)
          end if
        end try
      end repeat
      repeat with sa in (scroll areas of window 1)
        try
          set topEdge to item 2 of (get position of sa)
          set bottomEdge to topEdge + (item 2 of (get size of sa))
          repeat with el in (UI elements of sa)
            try
              if role of el is not \"AXScrollBar\" and description of el contains \"$desc\" then
                set p to position of el
                set s to size of el
                set cx to (item 1 of p) + (item 1 of s) / 2
                set cy to (item 2 of p) + (item 2 of s) / 2
                if cy > topEdge and cy < bottomEdge then
                  return (cx as integer as text) & \",\" & (cy as integer as text)
                end if
              end if
            end try
          end repeat
        end try
      end repeat
      return \"\"
    end tell
  end tell
  " 2>/dev/null || true
}

# Print the index (among window 1's scroll areas) of the list under the
# window-level control described exactly $1, or 0: the scroll area whose
# horizontal span contains that control's centre. "New notebook" gives the
# sidebar's notebook list, "New note" the note list.
scroll_area_under() {
  local anchor=$1
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      try
        set anchorX to missing value
        repeat with el in (UI elements of window 1)
          try
            if description of el is \"$anchor\" then
              set anchorX to (item 1 of (get position of el)) + (item 1 of (get size of el)) / 2
              exit repeat
            end if
          end try
        end repeat
        if anchorX is missing value then return 0
        repeat with k from 1 to count of scroll areas of window 1
          set leftEdge to item 1 of (get position of scroll area k of window 1)
          set rightEdge to leftEdge + (item 1 of (get size of scroll area k of window 1))
          if anchorX > leftEdge and anchorX < rightEdge then return k
        end repeat
      end try
      return 0
    end tell
  end tell
  " 2>/dev/null || echo 0
}

# Print the centre ("x,y") of a row in view in scroll area $1 of window 1 (an
# index from scroll_area_under), or nothing: the row described exactly $2, or,
# without $2, the first row that has a description.
scroll_row_center() {
  local area=$1 desc=${2:-}
  [ "$area" -gt 0 ] 2>/dev/null || return 0
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      try
        set sa to scroll area $area of window 1
        set topEdge to item 2 of (get position of sa)
        set bottomEdge to topEdge + (item 2 of (get size of sa))
        repeat with el in (UI elements of sa)
          try
            set d to description of el
            if role of el is not \"AXScrollBar\" and d is not \"\" and (\"$desc\" is \"\" or d is \"$desc\") then
              set p to position of el
              set s to size of el
              set cx to (item 1 of p) + (item 1 of s) / 2
              set cy to (item 2 of p) + (item 2 of s) / 2
              if cy > topEdge and cy < bottomEdge then
                return (cx as integer as text) & \",\" & (cy as integer as text)
              end if
            end if
          end try
        end repeat
      end try
      return \"\"
    end tell
  end tell
  " 2>/dev/null || true
}

# Print how many rows of scroll area $1 (an index from scroll_area_under) are
# described exactly $2. Returns 1, printing nothing, when the count can't be read
# (no such area, or System Events failed), so a failure never reads as 0.
count_rows_in_area() {
  local area=$1 desc=$2 n
  [ "$area" -gt 0 ] 2>/dev/null || return 1
  n=$(osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      set n to 0
      repeat with el in (UI elements of scroll area $area of window 1)
        -- No try: a row that can't be read fails the whole count rather than being skipped.
        if role of el is not \"AXScrollBar\" then
          if description of el is \"$desc\" then set n to n + 1
        end if
      end repeat
      return n
    end tell
  end tell
  " 2>/dev/null) || return 1
  case $n in '' | *[!0-9]*) return 1 ;; esac
  echo "$n"
}

# Print true or false: whether the first row of scroll area $1 described exactly
# $2 has keyboard focus (AXFocused), or nothing if there is no such row.
row_focused_in_area() {
  local area=$1 desc=$2
  [ "$area" -gt 0 ] 2>/dev/null || return 0
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with el in (UI elements of scroll area $area of window 1)
        try
          if description of el is \"$desc\" then return (focused of el) as text
        end try
      end repeat
      return \"\"
    end tell
  end tell
  " 2>/dev/null || true
}

# Find and click an element by its accessibility description (substring match),
# including rows in view inside a scroll area
click_element_by_desc() {
  local pos
  pos=$(find_element_center_by_desc "$1")
  [ -n "$pos" ] || return 1
  cliclick "c:$pos"
}

# Print the center ("x,y") of the direct child of window 1 described exactly $1 (not a
# substring, so "New note" never finds "New notebook"), or nothing if there is none.
find_window_element_exact() {
  local desc=$1
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with el in (UI elements of window 1)
        try
          if description of el is \"$desc\" then
            set p to position of el
            set s to size of el
            set cx to (item 1 of p) + (item 1 of s) / 2
            set cy to (item 2 of p) + (item 2 of s) / 2
            return (cx as integer as text) & \",\" & (cy as integer as text)
          end if
        end try
      end repeat
      return \"\"
    end tell
  end tell
  " 2>/dev/null || true
}

# Whether window 1 has a direct child described exactly $1.
has_window_element_exact() {
  [ -n "$(find_window_element_exact "$1")" ]
}

# Click the direct child of window 1 described exactly $1. Returns 1 if there is none.
click_window_element_exact() {
  local pos
  pos=$(find_window_element_exact "$1")
  [ -n "$pos" ] || return 1
  cliclick "c:$pos"
}

# Check if an element with the given description is on screen, including rows
# in view inside a scroll area
has_element() {
  [ -n "$(find_element_center_by_desc "$1")" ]
}

wait_for_ui() {
  sleep "${E2E_UI_WAIT:-1.5}"
}

# Print "<focused>,<length>" for the text field of window 1 described exactly $1 (not a
# substring match, so "Password" never finds "Show password"), or nothing if there is none.
# <focused> is true or false (AXFocused). <length> is the number of characters in the field,
# or "?" when it can't be read. A secure field hides its value but still reports its length.
text_field_state() {
  local desc=$1
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      set fld to missing value
      repeat with el in (UI elements of window 1)
        try
          if description of el is \"$desc\" then
            set fld to contents of el
            exit repeat
          end if
        end try
      end repeat
      if fld is missing value then return \"\"
      set isFocused to \"false\"
      try
        if (value of attribute \"AXFocused\" of fld) is true then set isFocused to \"true\"
      end try
      set len to \"?\"
      try
        set v to value of fld
        if v is missing value then error \"no value\"
        set len to (count of (v as text)) as text
      on error
        try
          set len to (value of attribute \"AXNumberOfCharacters\" of fld) as text
        end try
      end try
      return isFocused & \",\" & len
    end tell
  end tell
  " 2>/dev/null || true
}


# Print the help text (AXHelp) of the direct child of window 1 described exactly $1 (empty when
# it has none). A text field's help is its Input's accessibilityHint, which is its error text
# while it shows one ("Please enter your password.", "Enter a valid email address…"). Returns 1
# when the element can't be read (no such element, or Drafto is gone), so a failed lookup is
# never mistaken for "no error".
text_field_help() {
  ax_field_attr "$1" help
}

# Print the value of the direct child of window 1 described exactly $1. Returns 1 when it can't
# be read. Only for fields showing dummy text: a revealed password field's value is its text.
text_field_value() {
  ax_field_attr "$1" value
}

# ax_field_attr <desc> <help|value>: print that attribute of the direct child of window 1
# described exactly <desc>; returns 1 when the element can't be found or read.
ax_field_attr() {
  local desc=$1 attr=$2
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with el in (UI elements of window 1)
        try
          set d to description of el
        on error
          set d to \"\"
        end try
        if d is \"$desc\" then
          set h to $attr of el
          if h is missing value then return \"\"
          return h
        end if
      end repeat
      error \"no element described $desc\"
    end tell
  end tell
  " 2>/dev/null
}

# Click the text field of window 1 described exactly $1 and delete its text. Succeeds once the
# field holds focus and is empty (one retry).
clear_text_field() {
  local desc=$1 attempt
  for attempt in 1 2; do
    click_window_element_exact "$desc" || return 1
    clear_focused_field
    wait_for_ui
    [ "$(text_field_state "$desc")" = "true,0" ] && return 0
  done
  return 1
}

# Whether a Drafto process is still running (an uncaught AppKit exception terminates it).
drafto_running() {
  pgrep -xq Drafto
}

# Whether macOS's Emoji & Symbols palette is open. With "Press fn/🌐 to show Emoji & Symbols" on,
# it has opened in the middle of cliclick's typing (seen on the Mac mini, macOS 27.2.1, Polish
# Pro layout), and its search field then takes every keystroke meant for the app.
character_palette_open() {
  local n
  n=$(osascript -e 'tell application "System Events" to if exists process "CharacterPalette" then tell process "CharacterPalette" to return count of windows' 2>/dev/null || true)
  [ -n "$n" ] && [ "$n" != 0 ]
}

# Close the Emoji & Symbols palette if it is open (Escape in the palette).
close_character_palette() {
  local attempt
  for attempt in 1 2 3; do
    character_palette_open || return 0
    osascript -e 'tell application "System Events" to tell process "CharacterPalette" to key code 53' 2>/dev/null || true
    sleep 1
  done
  ! character_palette_open
}

# Dismiss a React Native error sheet (a debug build's red box, such as #878's "Module provider
# TenTapKeyboard cannot be found") if one is over window 1. The form under it still shows in the
# accessibility tree, but the sheet takes every click and keystroke.
dismiss_dev_error_sheet() {
  osascript -e '
  tell application "System Events"
    tell process "Drafto"
      if (count of sheets of window 1) is 0 then return
      try
        click (first button of sheet 1 of window 1 whose name starts with "Dismiss")
      end try
    end tell
  end tell
  ' 2>/dev/null || true
}

# Press Escape or Backspace in the frontmost app. Through System Events: cliclick's `kp:esc` and
# `kp:delete` don't reach the app's own key handlers on every Mac (text fields do get them).
press_escape() {
  osascript -e 'tell application "System Events" to key code 53' > /dev/null
}
press_backspace() {
  osascript -e 'tell application "System Events" to key code 51' > /dev/null
}

# Select everything in the focused text field and delete it.
clear_focused_field() {
  cliclick kd:cmd t:a ku:cmd kp:delete
}

# Whether the button described $1 is in the window with no scroll area under it, as when a list is
# empty and shows a message instead. Any read that fails makes this fail too, so "empty" is never
# a guess.
no_scroll_area_under() {
  local anchor=$1
  [ "$(osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      set anchorX to missing value
      repeat with el in (UI elements of window 1)
        if description of el is \"$anchor\" then
          set anchorX to (item 1 of (get position of el)) + (item 1 of (get size of el)) / 2
          exit repeat
        end if
      end repeat
      if anchorX is missing value then return false
      repeat with k from 1 to count of scroll areas of window 1
        set leftEdge to item 1 of (get position of scroll area k of window 1)
        set rightEdge to leftEdge + (item 1 of (get size of scroll area k of window 1))
        if anchorX > leftEdge and anchorX < rightEdge then return false
      end repeat
      return true
    end tell
  end tell
  " 2> /dev/null)" = true ]
}

# Print how many rows of the note list are described exactly $1. An empty list counts 0; a list
# that can't be read fails.
count_note_rows() {
  if no_scroll_area_under "New note"; then
    echo 0
  else
    count_rows_in_area "$(scroll_area_under "New note")" "$1"
  fi
}

# Print the centre ("x,y") of the button described $3 inside the row described exactly $2 of
# scroll area $1, or nothing.
row_button_center() {
  local area=$1 row=$2 button=$3
  [ "$area" -gt 0 ] 2> /dev/null || return 0
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      repeat with r in (UI elements of scroll area $area of window 1)
        if description of r is \"$row\" then
          repeat with b in (UI elements of r)
            if description of b is \"$button\" then
              set p to position of b
              set s to size of b
              set cx to (item 1 of p) + (item 1 of s) / 2
              set cy to (item 2 of p) + (item 2 of s) / 2
              return (cx as integer as text) & \",\" & (cy as integer as text)
            end if
          end repeat
        end if
      end repeat
      return \"\"
    end tell
  end tell
  " 2> /dev/null || true
}

# Press the button titled $2 in the open dialog, if the dialog's text names $1. Fails otherwise.
confirm_dialog_about() {
  local subject=$1 button=$2
  osascript -e "
  tell application \"System Events\"
    tell process \"Drafto\"
      set d to sheet 1 of window 1
      repeat with t in (static texts of d)
        if value of t contains \"$subject\" then
          click button \"$button\" of d
          return
        end if
      end repeat
      error \"no dialog about it\"
    end tell
  end tell
  " > /dev/null 2>&1
}
