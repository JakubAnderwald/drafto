import type { NativeTranslator } from "@drafto/shared/i18n/native";

/** Every menu and item DraftoMenuManager.mm titles, by the key it uses for it. */
const MENU_TITLE_KEYS = [
  "about",
  "services",
  "hide",
  "hideOthers",
  "showAll",
  "quit",
  "file",
  "newNote",
  "newNotebook",
  "closeWindow",
  "edit",
  "undo",
  "redo",
  "cut",
  "copy",
  "paste",
  "selectAll",
  "find",
  "findInNote",
  "findNext",
  "findPrevious",
  "view",
  "toggleSidebar",
  "search",
  "trash",
  "appearance",
  "themeLight",
  "themeDark",
  "themeSystem",
  "window",
  "minimize",
  "zoom",
  "bringAllToFront",
  "help",
  "draftoHelp",
] as const;

export type MenuTitles = Readonly<Record<(typeof MENU_TITLE_KEYS)[number], string>>;

/** The menu bar's titles in the translator's language. */
export function menuTitles({ t }: NativeTranslator): MenuTitles {
  return Object.fromEntries(
    MENU_TITLE_KEYS.map((key) => [key, t(`native.menu.${key}`)]),
  ) as MenuTitles;
}
