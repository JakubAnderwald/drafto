import type { ReactNode } from "react";
import type { Locale } from "@drafto/shared";
import { cn } from "@/lib/cn";

/*
 * Drawn here because Windows shows a flag emoji as two letters. The colours are the flags' own,
 * the same in both themes, so the outline has to set the white half of the Polish one apart.
 */

const FLAGS: Record<Locale, ReactNode> = {
  en: (
    <>
      <path fill="#012169" d="M0 0h60v40H0z" />
      <path stroke="#fff" strokeWidth="8" d="m0 0 60 40M60 0 0 40" />
      <path stroke="#c8102e" strokeWidth="4" d="m0 0 60 40M60 0 0 40" />
      <path stroke="#fff" strokeWidth="13" d="M30 0v40M0 20h60" />
      <path stroke="#c8102e" strokeWidth="8" d="M30 0v40M0 20h60" />
    </>
  ),
  pl: (
    <>
      <path fill="#fff" d="M0 0h60v20H0z" />
      <path fill="#dc143c" d="M0 20h60v20H0z" />
    </>
  ),
};

export interface FlagIconProps {
  locale: Locale;
  className?: string;
}

/** The flag shown next to a language's name: the UK's for English. Decorative, never on its own. */
export function FlagIcon({ locale, className }: Readonly<FlagIconProps>) {
  return (
    <svg
      viewBox="0 0 60 40"
      aria-hidden="true"
      data-testid={`flag-${locale}`}
      className={cn("border-fg-subtle h-3.5 w-5 shrink-0 rounded-sm border", className)}
    >
      {FLAGS[locale]}
    </svg>
  );
}
