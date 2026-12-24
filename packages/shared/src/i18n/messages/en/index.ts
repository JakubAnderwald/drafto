import type { TranslationOf } from "../catalogue";
import { account } from "./account";
import { auth } from "./auth";
import { common } from "./common";
import { editor } from "./editor";
import { email } from "./email";
import { errors } from "./errors";
import { landing } from "./landing";
import { notes } from "./notes";
import { settings } from "./settings";
import { transfer } from "./transfer";

/** Every text in English, the source language. Its keys are the keys of every translation. */
export const en = {
  ...common,
  ...errors,
  ...auth,
  ...account,
  ...settings,
  ...notes,
  ...editor,
  ...transfer,
  ...landing,
  ...email,
} as const;

export type MessageKey = keyof typeof en;
export type Messages = TranslationOf<typeof en>;
