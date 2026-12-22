import type { Locale } from "./locale";
import { en, type MessageKey, type Messages } from "./messages/en";
import { selectPlural, type PluralMessage } from "./plural";

type PlaceholderNames<Text> = Text extends `${string}{${infer Name}}${infer Rest}`
  ? Name | PlaceholderNames<Rest>
  : never;

type MessageText<Message> = Message extends { readonly other: infer Other } ? Other : Message;

/** The `{placeholders}` of a message. A plural message always takes `count`. */
export type MessageParam<Key extends MessageKey> =
  | PlaceholderNames<MessageText<(typeof en)[Key]>>
  | ((typeof en)[Key] extends PluralMessage ? "count" : never);

export type MessageParams<Key extends MessageKey> = Record<MessageParam<Key>, string | number>;

/** A key whose message takes no parameters, for code that picks a key at run time. */
export type PlainMessageKey = {
  [Key in MessageKey]: [MessageParam<Key>] extends [never] ? Key : never;
}[MessageKey];

type TranslateArguments<Key extends MessageKey> = [MessageParam<Key>] extends [never]
  ? []
  : [params: MessageParams<Key>];

/** Texts in one language. Shared copy helpers take one and default to English. */
export interface Translator {
  readonly locale: Locale;
  t<Key extends MessageKey>(key: Key, ...params: TranslateArguments<Key>): string;
  /** The message with its placeholders still in it, for callers that insert elements. */
  template(key: MessageKey): string;
}

function fillPlaceholders(text: string, params: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder,
  );
}

/**
 * A translator over one language's messages. A key the messages lack falls back to English, so
 * a page rendered by an older or newer deployment never shows a raw key.
 */
export function createTranslator(locale: Locale, messages: Partial<Messages>): Translator {
  return {
    locale,
    t(key, ...args) {
      const params: Readonly<Record<string, string | number>> = args[0] ?? {};
      const translated = messages[key];
      const message: string | PluralMessage = translated ?? en[key];
      if (typeof message === "string") return fillPlaceholders(message, params);
      const text = selectPlural(translated ? locale : "en", message, Number(params.count));
      return fillPlaceholders(text, params);
    },
    template(key) {
      const message: string | PluralMessage = messages[key] ?? en[key];
      return typeof message === "string" ? message : message.other;
    },
  };
}

export const englishTranslator: Translator = createTranslator("en", en);
