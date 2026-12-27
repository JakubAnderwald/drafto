#!/bin/bash
# The scripts that drive Drafto find its elements by their English labels, and the app follows the
# Mac's language unless one is picked in its App menu. Sourced by e2e/run-e2e.sh,
# e2e/in-test/lib/app.sh and store/screenshots/generate-macos.sh.

# open_drafto_in_english <app path>: starts the app in English for this launch only. Launch
# arguments override the stored settings without changing them. An app that is already running
# just comes to the front, in the language it has.
open_drafto_in_english() {
  open -a "$1" --args -drafto_language_preference en -AppleLanguages "(en)"
}

# Whether the running app is in English, read from its menu bar. Waits up to 5 s for the menus,
# which the app builds once its JavaScript runs.
drafto_is_english() {
  local _
  for _ in 1 2 3 4 5; do
    drafto_has_file_menu && return 0
    sleep 1
  done
  return 1
}

drafto_has_file_menu() {
  [ "$(osascript -e 'tell application "System Events" to exists menu bar item "File" of menu bar 1 of process "Drafto"' 2> /dev/null)" = true ]
}

DRAFTO_ENGLISH_HINT="Drafto is not in English: pick English in its App menu (⋯ in the sidebar), or quit it and start it with: open -a Drafto --args -drafto_language_preference en -AppleLanguages '(en)'"
