import type { NativeTranslator, PlainNativeMessageKey } from "./native";

/** TenTap's fixed English labels, which screen readers read out. */
const LABEL_KEYS: Readonly<Record<string, PlainNativeMessageKey>> = {
  Bold: "native.toolbar.bold",
  Italic: "native.toolbar.italic",
  Link: "native.toolbar.link",
  "Task list": "native.toolbar.taskList",
  Heading: "native.toolbar.heading",
  "Close headings": "native.toolbar.closeHeadings",
  Code: "native.toolbar.code",
  Underline: "native.toolbar.underline",
  Strikethrough: "native.toolbar.strikethrough",
  Quote: "native.toolbar.quote",
  "Ordered list": "native.toolbar.orderedList",
  "Bullet list": "native.toolbar.bulletList",
  Indent: "native.toolbar.indent",
  Outdent: "native.toolbar.outdent",
  Undo: "native.toolbar.undo",
  Redo: "native.toolbar.redo",
};

/** The label in the user's language; one TenTap adds later stays as TenTap wrote it. */
export function toolbarLabel(label: string, { t }: NativeTranslator): string {
  const level = /^Heading (\d)$/.exec(label)?.[1];
  if (level) return t("native.toolbar.headingLevel", { level });
  const key = LABEL_KEYS[label];
  return key ? t(key) : label;
}

/**
 * TenTap's toolbar items with their labels in the user's language. Apply it last: code that
 * recognises an item does so by its English label.
 */
export function translateToolbarItems<Item extends { label?: string }>(
  items: Item[],
  i18n: NativeTranslator,
): Item[] {
  if (i18n.locale === "en") return items;
  return items.map((item) =>
    item.label === undefined ? item : { ...item, label: toolbarLabel(item.label, i18n) },
  );
}
