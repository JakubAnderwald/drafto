"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useTranslation } from "@/hooks/use-translation";

export interface SingleAddressLinkProps {
  href: string;
  className?: string;
  children: ReactNode;
}

/**
 * A link from a public page to a page with one address for every language, such as `/login`. From
 * a Polish page it loads the document anew, so the server picks the language: the visitor may
 * prefer English, and in-app navigation would keep the Polish page's language with an English
 * title.
 */
export function SingleAddressLink({ href, className, children }: Readonly<SingleAddressLinkProps>) {
  const { locale } = useTranslation();
  if (locale === "en") {
    return (
      <Link href={href} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} className={className}>
      {children}
    </a>
  );
}
