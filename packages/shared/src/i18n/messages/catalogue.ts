import type { PluralMessage } from "../plural";

/**
 * The shape a translation of `Source` must have: the same keys, text for text and plural forms
 * for plural forms. A missing or misspelt key fails `pnpm typecheck`.
 */
export type TranslationOf<Source> = {
  readonly [Key in keyof Source]: Source[Key] extends string ? string : PluralMessage;
};
