import type { ReactNode } from "react";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";

/** What the long public documents share around their text: the language switcher. */
export function DocumentFrame({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="relative">
      <div className="absolute top-4 right-4">
        <LanguageSwitcher />
      </div>
      {children}
    </div>
  );
}
