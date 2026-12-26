import type { Locale } from "./locale";
import type { TranslationOf } from "./messages/catalogue";
import { en, type MessageKey, type Messages } from "./messages/en";
import { selectPlural, type PluralMessage } from "./plural";

type PlaceholderNames<Text> = Text extends `${string}{${infer Name}}${infer Rest}`
  ? Name | PlaceholderNames<Rest>
  : never;

type MessageText<Message> = Message extends { readonly other: infer Other } ? Other : Message;

/** English texts by key: the source of a catalogue and of its keys. */
export type SourceMessages = Readonly<Record<string, string | PluralMessage>>;

type ParamIn<Source, Key extends keyof Source> =
  | PlaceholderNames<MessageText<Source[Key]>>
  | (Source[Key] extends PluralMessage ? "count" : never);

type PlainKeyIn<Source> = {
  [Key in keyof Source]: [ParamIn<Source, Key>] extends [never] ? Key : never;
}[keyof Source];

type ArgumentsIn<Source, Key extends keyof Source> = [ParamIn<Source, Key>] extends [never]
  ? []
  : [params: Record<ParamIn<Source, Key>, string | number>];

/** The `{placeholders}` of a message. A plural message always takes `count`. */
export type MessageParam<Key extends MessageKey> = ParamIn<typeof en, Key>;

export type MessageParams<Key extends MessageKey> = Record<MessageParam<Key>, string | number>;

/** A key whose message takes no parameters, for code that picks a key at run time. */
export type PlainMessageKey = PlainKeyIn<typeof en>;

/** Texts in one language. Shared copy helpers take one and default to English. */
export interface Translator {
  readonly locale: Locale;
  t<Key extends MessageKey>(key: Key, ...params: ArgumentsIn<typeof en, Key>): string;
  /** The message with its placeholders still in it, for callers that insert elements. */
  template(key: MessageKey): string;
}

/** The keys an app adds to the shared catalogue: every one of them, and those without parameters. */
export type AppMessageKey<Source> = keyof Source & string;
export type PlainAppMessageKey<Source> = PlainKeyIn<Source> & string;

/** A translator that also knows an app's own texts (`Source`). It works wherever a `Translator` does. */
export interface AppTranslator<Source> extends Translator {
  t<Key extends MessageKey>(key: Key, ...params: ArgumentsIn<typeof en, Key>): string;
  t<Key extends AppMessageKey<Source>>(key: Key, ...params: ArgumentsIn<Source, Key>): string;
  t(key: PlainMessageKey | PlainAppMessageKey<Source>): string;
  template(key: MessageKey | AppMessageKey<Source>): string;
}

type Params = Readonly<Record<string, string | number>>;

function fillPlaceholders(text: string, params: Params): string {
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder,
  );
}

/** The untyped lookup every translator shares; the exported factories type its keys. */
function createLookup(locale: Locale, messages: Partial<SourceMessages>, source: SourceMessages) {
  return {
    locale,
    t(key: string, params: Params = {}): string {
      const translated = messages[key];
      const message = translated ?? source[key];
      if (typeof message === "string") return fillPlaceholders(message, params);
      const text = selectPlural(translated ? locale : "en", message, Number(params.count));
      return fillPlaceholders(text, params);
    },
    template(key: string): string {
      const message = messages[key] ?? source[key];
      return typeof message === "string" ? message : message.other;
    },
  };
}

/**
 * A translator over one language's messages. A key the messages lack falls back to English, so
 * a page rendered by an older or newer deployment never shows a raw key.
 */
export function createTranslator(locale: Locale, messages: Partial<Messages>): Translator {
  return createLookup(locale, messages, en);
}

/** Like `createTranslator`, for an app with texts of its own on top of the shared ones. */
export function createAppTranslator<Source extends SourceMessages>(
  locale: Locale,
  messages: Partial<Messages> & Partial<TranslationOf<Source>>,
  appSource: Source,
): AppTranslator<Source> {
  return createLookup(locale, messages, { ...en, ...appSource });
}

export const englishTranslator: Translator = createTranslator("en", en);
