import type { Messages } from "../en";
import { account } from "./account";
import { auth } from "./auth";
import { common } from "./common";
import { editor } from "./editor";
import { errors } from "./errors";
import { notes } from "./notes";
import { settings } from "./settings";
import { transfer } from "./transfer";

/** Every text in Polish. The glossary and tone are in docs/features/localization.md. */
export const pl: Messages = {
  ...common,
  ...errors,
  ...auth,
  ...account,
  ...settings,
  ...notes,
  ...editor,
  ...transfer,
};
