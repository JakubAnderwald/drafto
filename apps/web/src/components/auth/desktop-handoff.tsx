"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClassName } from "@/components/ui/button-styles";
import {
  buildDesktopDeepLink,
  type DesktopDeepLink,
  type DesktopFlow,
} from "@/lib/auth/desktop-deep-link";
import { useTranslation } from "@/hooks/use-translation";
import { isMacDesktop } from "@/lib/auth/is-mac-desktop";

// Fixed copy only: Supabase's error text is never rendered, because the URL is
// attacker-controlled and would let anyone put words on drafto.eu.

interface Handoff {
  link: DesktopDeepLink;
  onMac: boolean;
}

/**
 * Hands the result of a Supabase redirect to the macOS app.
 *
 * Runs only in the browser: the code and any error can sit in the fragment,
 * which never reaches the server. Deliberately creates no Supabase client — the
 * PKCE verifier lives in the app, and a browser client would try (and fail) to
 * exchange the code itself.
 */
export function DesktopHandoff({ flow }: { flow: DesktopFlow }) {
  const { t } = useTranslation();
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  // Strict Mode runs effects twice; the second run would read the already-cleared
  // URL and overwrite the link, so the hand-off happens exactly once.
  const handedOff = useRef(false);

  useEffect(() => {
    if (handedOff.current) return;
    handedOff.current = true;

    const link = buildDesktopDeepLink(flow, window.location.search, window.location.hash);
    const onMac = isMacDesktop(navigator.userAgent, navigator.maxTouchPoints);
    // Keep the one-time code out of the address bar and the history.
    window.history.replaceState(window.history.state, "", window.location.pathname);
    // The link only exists in the browser, so it can only be read after mount.
    setHandoff({ link, onMac });

    // Open the app on its own only where it can be installed; elsewhere the
    // custom scheme would just fail.
    if (link.code && onMac) {
      window.location.href = link.url;
    }
  }, [flow]);

  if (!handoff) {
    return (
      <div data-testid="desktop-handoff" data-state="pending" className="text-center">
        <h1 className="text-fg text-xl font-semibold">{t("handoff.pending")}</h1>
      </div>
    );
  }

  const { link, onMac } = handoff;
  const state = link.code ? (onMac ? "success" : "not-mac") : link.hasError ? "error" : "empty";

  const openButton = (
    <a
      href={link.url}
      data-testid="open-drafto-link"
      className={buttonClassName({ className: "mt-6" })}
    >
      {t("handoff.open")}
    </a>
  );

  return (
    <div data-testid="desktop-handoff" data-state={state} className="text-center">
      {state === "success" && (
        <>
          <h1 className="text-fg text-xl font-semibold">{t(`handoff.${flow}.successTitle`)}</h1>
          <p className="text-fg-muted mt-3 text-sm">{t(`handoff.${flow}.successBody`)}</p>
          {openButton}
          <p className="text-fg-subtle mt-3 text-xs">{t("handoff.fallback")}</p>
        </>
      )}
      {state === "not-mac" && (
        <>
          <h1 className="text-fg text-xl font-semibold">{t(`handoff.${flow}.notMacTitle`)}</h1>
          <p className="text-fg-muted mt-3 text-sm">{t(`handoff.${flow}.notMacBody`)}</p>
          {openButton}
        </>
      )}
      {state === "error" && (
        <>
          <h1 className="text-fg text-xl font-semibold">{t(`handoff.${flow}.errorTitle`)}</h1>
          <p className="text-error mt-3 text-sm" role="alert">
            {t(`handoff.${flow}.errorMessage`)}
          </p>
          <p className="text-fg-muted mt-2 text-sm">{t(`handoff.${flow}.errorHint`)}</p>
          {openButton}
        </>
      )}
      {state === "empty" && (
        <>
          <h1 className="text-fg text-xl font-semibold">{t(`handoff.${flow}.emptyTitle`)}</h1>
          <p className="text-fg-muted mt-3 text-sm">{t(`handoff.${flow}.emptyBody`)}</p>
        </>
      )}
    </div>
  );
}
